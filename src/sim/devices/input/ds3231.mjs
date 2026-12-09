/**
 * [INPUT]: 依赖 ../define 的 address、any、flag、int、num，../../world/port 的 TIME_EPSILON_US。
 * [OUTPUT]: 对外提供 ds3231 设备定义与 parseRtcTime（ISO 本地时间 → 日历字段）。
 * [POS]: sim/devices/input 的 I2C 实时时钟；依据 Maxim DS3231 公开数据手册（19-5170 Rev 10）：寄存器 00h–12h、BCD 日历与 12/24 小时、
 *        读缓冲（START 与指针回绕到 00h 时快照）、写秒复位分频链、两组闹钟与屏蔽位（Table 2）、控制/状态位、老化寄存器、
 *        10 位温度（0.25 °C，上电与每 64 s 转换一次，CONV 手动转换，tCONV 取手册上限 200 ms）、INT/SQW 开漏输出（1 Hz 在秒后 500 ms 变高）。
 *        时间只随仿真时钟走；备用电池与 EOSC 决定掉电时晶振是否继续，停振置 OSF。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { TIME_EPSILON_US } from '../../world/port.mjs';
import { address, any, flag, inputs, int, num, observe } from '../define.mjs';

const SECOND_US = 1e6;
const CONVERSION_US = 200_000;
const TCXO_PERIOD_US = 64 * SECOND_US;
const MIN_YEAR = 2000; const MAX_YEAR = 2199;
const REG_COUNT = 0x13;
const R = { SEC: 0, MIN: 1, HOUR: 2, DAY: 3, DATE: 4, MONTH: 5, YEAR: 6, A1: 7, A2: 0x0b, CONTROL: 0x0e, STATUS: 0x0f, AGING: 0x10, TEMP_MSB: 0x11, TEMP_LSB: 0x12 };
const CTRL = { EOSC: 0x80, BBSQW: 0x40, CONV: 0x20, RS: 0x18, INTCN: 0x04, A2IE: 0x02, A1IE: 0x01 };
const STAT = { OSF: 0x80, EN32KHZ: 0x08, BSY: 0x04, A2F: 0x02, A1F: 0x01 };
/* 可写位（固定为 0 的位写不进去）；温度寄存器只读 */
const WRITE_MASK = [0x7f, 0x7f, 0x7f, 0x07, 0x3f, 0x9f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x8f, 0xff, 0x00, 0x00];
const POR_CONTROL = CTRL.RS | CTRL.INTCN;
const SQW_HZ = [1, 1024, 4096, 8192];

const bcd = (v) => ((((v / 10) | 0) << 4) | (v % 10));
const unbcd = (b) => (b >> 4) * 10 + (b & 0x0f);
const pad = (v, n = 2) => String(v).padStart(n, '0');
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/* 小时寄存器：bit6=1 为 12 小时制，bit5 为 PM；24 小时制时 bit5 是 20 小时位 */
function hour24(reg) {
  if (!(reg & 0x40)) return unbcd(reg & 0x3f);
  const h = unbcd(reg & 0x1f) % 12;
  return reg & 0x20 ? h + 12 : h;
}

function encodeHour(h24, twelve) {
  if (!twelve) return bcd(h24);
  return 0x40 | (h24 >= 12 ? 0x20 : 0) | bcd(h24 % 12 || 12);
}

/* 闰年补偿到 2100：年寄存器能被 4 整除即闰年（手册的计数链行为，2100 年不例外） */
const daysIn = (month, year) => (month === 2 && (year & 3) === 0 ? 29 : MONTH_DAYS[month - 1]);

/* ISO 8601 星期：周一 = 1 … 周日 = 7；星期寄存器的取值由用户约定，这里给一个可预期的默认 */
function isoWeekday(year, month, date) {
  const d = new Date(Date.UTC(year, month - 1, date)).getUTCDay();
  return d === 0 ? 7 : d;
}

export function parseRtcTime(text) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(String(text).trim());
  if (!m) return null;
  const [year, month, date, hour, minute, second = 0] = m.slice(1).map(Number);
  const ok = year >= MIN_YEAR && year <= MAX_YEAR && month >= 1 && month <= 12 && date >= 1 && date <= daysIn(month, year)
    && hour <= 23 && minute <= 59 && second <= 59;
  return ok ? { year, month, date, hour, minute, second } : null;
}

const timeSpec = (def) => ({
  ...any(def), parse: String, check: (v) => parseRtcTime(v) !== null,
  hint: `local time YYYY-MM-DDTHH:MM[:SS], years ${MIN_YEAR}..${MAX_YEAR}`,
  type: 'datetime', format: 'local', minYear: MIN_YEAR, maxYear: MAX_YEAR, leapYear: 'divisible-by-four', trim: true,
});
const PARAMS = {
  address: address(0x68), time: timeSpec('2000-01-01T00:00:00'), dayOfWeek: int(1, 7, null), hour12: flag(false),
  temperature: num(-40, 85, 25), battery: flag(true), osf: flag(false),
};

/* 闹钟屏蔽规则（Table 2）：屏蔽位为 1 的字段不参与比较；DY/DT 选择比星期还是比日期 */
function alarmMatches(regs, base, withSeconds) {
  if (withSeconds) {
    const f0 = regs[base];
    if (!(f0 & 0x80) && unbcd(f0 & 0x7f) !== unbcd(regs[R.SEC])) return false;
  } else if (unbcd(regs[R.SEC]) !== 0) {
    return false;
  }
  const off = withSeconds ? base + 1 : base;
  const f1 = regs[off];
  if (!(f1 & 0x80) && unbcd(f1 & 0x7f) !== unbcd(regs[R.MIN])) return false;
  const f2 = regs[off + 1];
  if (!(f2 & 0x80) && hour24(f2 & 0x7f) !== hour24(regs[R.HOUR])) return false;
  const dd = regs[off + 2];
  if (dd & 0x80) return true;
  return dd & 0x40 ? (dd & 0x0f) === regs[R.DAY] : unbcd(dd & 0x3f) === unbcd(regs[R.DATE]);
}

/* 计数链的一秒：逐级进位到世纪位 */
function tickSecond(regs) {
  let sec = unbcd(regs[R.SEC]) + 1;
  if (sec < 60) { regs[R.SEC] = bcd(sec); return; }
  regs[R.SEC] = 0; sec = 0;
  const min = unbcd(regs[R.MIN]) + 1;
  if (min < 60) { regs[R.MIN] = bcd(min); return; }
  regs[R.MIN] = 0;
  const twelve = Boolean(regs[R.HOUR] & 0x40);
  const h = (hour24(regs[R.HOUR]) + 1) % 24;
  regs[R.HOUR] = encodeHour(h, twelve);
  if (h !== 0) return;
  regs[R.DAY] = (regs[R.DAY] % 7) + 1;
  const year = unbcd(regs[R.YEAR]); const month = unbcd(regs[R.MONTH] & 0x1f); const date = unbcd(regs[R.DATE]) + 1;
  if (date <= daysIn(month, year)) { regs[R.DATE] = bcd(date); return; }
  regs[R.DATE] = 1;
  const century = regs[R.MONTH] & 0x80;
  if (month < 12) { regs[R.MONTH] = century | bcd(month + 1); return; }
  regs[R.MONTH] = century | 1;
  if (year < 99) { regs[R.YEAR] = bcd(year + 1); return; }
  regs[R.YEAR] = 0;
  regs[R.MONTH] ^= 0x80;
}

function loadTime(regs, t, twelve, dayOfWeek) {
  regs[R.SEC] = bcd(t.second); regs[R.MIN] = bcd(t.minute); regs[R.HOUR] = encodeHour(t.hour, twelve);
  regs[R.DAY] = dayOfWeek ?? isoWeekday(t.year, t.month, t.date);
  regs[R.DATE] = bcd(t.date); regs[R.MONTH] = (t.year >= 2100 ? 0x80 : 0) | bcd(t.month); regs[R.YEAR] = bcd(t.year % 100);
}

/* 10 位补码，0.25 °C 一档：MSB 是整数部分，LSB 的 bit7..6 是小数 */
function loadTemperature(regs, celsius) {
  const q = Math.round(celsius * 4) & 0x3ff;
  regs[R.TEMP_MSB] = q >> 2; regs[R.TEMP_LSB] = (q & 3) << 6;
}

function readTemperature(regs) {
  const q = (regs[R.TEMP_MSB] << 2) | (regs[R.TEMP_LSB] >> 6);
  return (q & 0x200 ? q - 0x400 : q) / 4;
}

function timeState(regs) {
  const year = 2000 + (regs[R.MONTH] & 0x80 ? 100 : 0) + unbcd(regs[R.YEAR]);
  const month = unbcd(regs[R.MONTH] & 0x1f); const date = unbcd(regs[R.DATE]);
  const hours = hour24(regs[R.HOUR]); const minutes = unbcd(regs[R.MIN]); const seconds = unbcd(regs[R.SEC]);
  return {
    time: `${year}-${pad(month)}-${pad(date)}T${pad(hours)}:${pad(minutes)}:${pad(seconds)}`,
    year, month, date, dayOfWeek: regs[R.DAY], hours, minutes, seconds, hour12: Boolean(regs[R.HOUR] & 0x40),
  };
}

export const ds3231 = {
  type: 'ds3231', needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: ['int'], actions: ['set'],
  observations: observe({string: 'time', boolean: 'hour12 running osf a1f a2f bsy en32khz', number: 'year month date dayOfWeek hours minutes seconds temperature ambient control status aging reads writes', array: 'registers'}, {temperature: '°C', ambient: '°C', aging: 'counts'}),
  params: PARAMS,
  setParams: inputs(PARAMS, {
    time: [null, 'Device-local calendar time, ISO 8601 without a zone or offset; no host timezone conversion.', { clockTickMs: SECOND_US / 1000 }],
    dayOfWeek: [null, 'Weekday register override; if omitted, use the date’s ISO weekday (Monday = 1).', { default: undefined, requires: ['time'] }],
    hour12: [null, 'Use 12-hour registers for this time write; if omitted, preserve the current register mode.', { default: undefined, requires: ['time'] }],
    temperature: ['°C', 'Temperature surrounding the device.', { settleMs: (TCXO_PERIOD_US + CONVERSION_US) / 1000, settleDescription: 'One automatic conversion cycle, including conversion time, while powered. Firmware may request an earlier conversion.' }],
  }),
  create(io) {
    const regs = new Uint8Array(REG_COUNT);
    const snapshot = new Uint8Array(7);
    const hasInt = io.has('int');
    const p = io.params;
    let ambient = p.temperature;
    let pointer = 0; let got = false;
    const takeSnapshot = () => { for (let i = 0; i < 7; i++) snapshot[i] = regs[i]; };
    let phaseUs = io.nowUs(); let frozenUs = null; let powered = true;
    let cancelTick = null; let cancelTcxo = null; let cancelSqw = null; let busyUntil = 0;
    let reads = 0; let writes = 0;

    const running = () => powered || (p.battery && !(regs[R.CONTROL] & CTRL.EOSC));

    /* 懒同步：把计数链推进到当前仿真时刻，每一秒检查一次闹钟 */
    const sync = () => {
      if (frozenUs !== null) return;
      const now = io.nowUs();
      while (now - phaseUs >= SECOND_US - TIME_EPSILON_US) {
        phaseUs += SECOND_US;
        tickSecond(regs);
        if (alarmMatches(regs, R.A1, true)) raise(STAT.A1F, 1);
        if (alarmMatches(regs, R.A2, false)) raise(STAT.A2F, 2);
      }
    };

    const raise = (flagBit, alarm) => {
      if (!(regs[R.STATUS] & flagBit)) io.emit('alarm', { alarm, time: timeState(regs).time });
      regs[R.STATUS] |= flagBit;
    };

    /* 晶振停/起：停振冻结分频链余量并置 OSF；起振从余量继续 */
    const updateOscillator = () => {
      if (running() && frozenUs !== null) { phaseUs = io.nowUs() - frozenUs; frozenUs = null; return; }
      if (!running() && frozenUs === null) { sync(); frozenUs = io.nowUs() - phaseUs; regs[R.STATUS] |= STAT.OSF; }
    };

    /* INT/SQW：INTCN=1 时是闹钟中断（低有效开漏），INTCN=0 时是方波 */
    const updateInt = () => {
      if (!hasInt) return;
      const ctrl = regs[R.CONTROL]; const st = regs[R.STATUS];
      if (ctrl & CTRL.INTCN) {
        cancelSqw?.(); cancelSqw = null;
        const asserted = ((st & STAT.A1F) && (ctrl & CTRL.A1IE)) || ((st & STAT.A2F) && (ctrl & CTRL.A2IE));
        io.drive('int', asserted ? 0 : null);
        return;
      }
      if (!cancelSqw) startSqw();
    };

    /* 方波相位锁在分频链上：1 Hz 时秒更新后 500 ms 变高 */
    const startSqw = () => {
      const hz = SQW_HZ[(regs[R.CONTROL] & CTRL.RS) >> 3];
      const halfUs = SECOND_US / hz / 2;
      const edge = () => {
        if (!powered || (regs[R.CONTROL] & CTRL.INTCN) || frozenUs !== null) { cancelSqw = null; return; }
        const into = (io.nowUs() - phaseUs) % (2 * halfUs);
        const high = into >= halfUs - TIME_EPSILON_US && into < 2 * halfUs - TIME_EPSILON_US;
        io.drive('int', high ? null : 0);
        const next = high ? 2 * halfUs - into : halfUs - into;
        cancelSqw = io.after(Math.max(next, TIME_EPSILON_US * 2), edge);
      };
      edge();
    };

    const scheduleTick = () => {
      cancelTick?.();
      if (!powered || frozenUs !== null) { cancelTick = null; return; }
      cancelTick = io.after(Math.max(0, phaseUs + SECOND_US - io.nowUs()), () => { sync(); updateInt(); scheduleTick(); });
    };

    /* 温度转换：BSY 期间置位，结束时更新温度寄存器并清 CONV/BSY */
    const convert = () => {
      if (busyUntil > io.nowUs()) return;
      regs[R.STATUS] |= STAT.BSY; busyUntil = io.nowUs() + CONVERSION_US;
      io.after(CONVERSION_US, () => {
        loadTemperature(regs, ambient);
        regs[R.STATUS] &= ~STAT.BSY; regs[R.CONTROL] &= ~CTRL.CONV;
      });
    };

    const scheduleTcxo = () => {
      cancelTcxo?.();
      cancelTcxo = io.after(TCXO_PERIOD_US, () => { convert(); scheduleTcxo(); });
    };

    const resetCountdown = () => { phaseUs = io.nowUs(); if (frozenUs !== null) frozenUs = 0; scheduleTick(); cancelSqw?.(); cancelSqw = null; updateInt(); };

    const writeRegister = (reg, value) => {
      writes++;
      if (reg === R.STATUS) {
        /* OSF、A1F、A2F 只能写 0；EN32kHz 可读写；BSY 只读 */
        const clearable = STAT.OSF | STAT.A2F | STAT.A1F;
        regs[reg] = (regs[reg] & ~(clearable | STAT.EN32KHZ)) | (regs[reg] & value & clearable) | (value & STAT.EN32KHZ);
        updateInt();
        return;
      }
      const pendingConv = regs[reg] & CTRL.CONV;
      regs[reg] = value & WRITE_MASK[reg];
      if (reg === R.SEC) resetCountdown();
      if (reg === R.CONTROL) {
        /* CONV 从写入保持到转换结束；转换进行中再写 CONV 不会另起一次 */
        if (value & CTRL.CONV && busyUntil <= io.nowUs()) convert();
        else if (busyUntil > io.nowUs()) regs[reg] = (regs[reg] & ~CTRL.CONV) | pendingConv | (value & CTRL.CONV);
        cancelSqw?.(); cancelSqw = null;
        updateOscillator(); updateInt();
      }
    };

    const porReset = () => {
      regs.fill(0);
      loadTime(regs, { year: 2000, month: 1, date: 1, hour: 0, minute: 0, second: 0 }, false, 1);
      regs[R.CONTROL] = POR_CONTROL; regs[R.STATUS] = STAT.OSF | STAT.EN32KHZ;
    };

    if (hasInt) io.wirePull('int', 1);
    regs[R.CONTROL] = POR_CONTROL;
    regs[R.STATUS] = STAT.EN32KHZ | (p.osf ? STAT.OSF : 0);
    loadTime(regs, parseRtcTime(p.time), p.hour12, p.dayOfWeek);
    loadTemperature(regs, ambient);
    scheduleTick(); scheduleTcxo(); updateInt();

    io.i2c(p.address, {
      /* 读缓冲在 START 时与内部计数同步 */
      begin(write) { sync(); takeSnapshot(); if (write) got = false; },
      write(byte) {
        if (!got) { pointer = byte % REG_COUNT; got = true; return true; }
        writeRegister(pointer, byte);
        pointer = (pointer + 1) % REG_COUNT;
        return true;
      },
      read() {
        reads++;
        sync();
        const value = pointer < 7 ? snapshot[pointer] : regs[pointer];
        pointer = (pointer + 1) % REG_COUNT;
        if (pointer === 0) takeSnapshot();
        return value;
      },
    });

    return {
      state() {
        sync();
        const st = regs[R.STATUS];
        return {
          ...timeState(regs),
          temperature: readTemperature(regs), ambient, running: frozenUs === null,
          osf: Boolean(st & STAT.OSF), a1f: Boolean(st & STAT.A1F), a2f: Boolean(st & STAT.A2F), bsy: Boolean(st & STAT.BSY), en32khz: Boolean(st & STAT.EN32KHZ),
          control: regs[R.CONTROL], status: st, aging: (regs[R.AGING] << 24) >> 24,
          registers: [...regs], reads, writes,
        };
      },
      /* 主电源：有电池时计数链在掉电期间继续（EOSC=1 则停振），没有电池掉电即丢失全部状态，再上电按上电复位处理 */
      power(on) {
        if (on === powered) return;
        if (!on) { sync(); powered = false; cancelTick?.(); cancelTcxo?.(); cancelSqw = null; cancelTick = null; updateOscillator(); return; }
        powered = true;
        if (!p.battery) { porReset(); phaseUs = io.nowUs(); frozenUs = null; busyUntil = 0; }
        else { sync(); updateOscillator(); }
        convert(); scheduleTick(); scheduleTcxo(); updateInt();
      },
      actions: {
        /* set：time 按写秒寄存器的语义复位分频链；temperature 改的是环境温度，寄存器在下一次转换（64 s 周期或 CONV）时更新 */
        set(a) {
          if (a.time !== undefined) {
            const t = parseRtcTime(a.time);
            sync();
            loadTime(regs, t, a.hour12 ?? Boolean(regs[R.HOUR] & 0x40), a.dayOfWeek);
            resetCountdown();
          }
          if (a.temperature !== undefined) ambient = Number(a.temperature);
        },
      },
    };
  },
};
