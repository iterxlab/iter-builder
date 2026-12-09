/**
 * [INPUT]: 依赖 ../define 的 flag、num，core/errors 的 fail、EXIT。
 * [OUTPUT]: 对外提供 ds1307（I2C 实时时钟）设备定义。
 * [POS]: sim/devices/input 的 I2C 实时时钟；依据 Maxim DS1307 公开数据手册（REV 3/15）实现：
 *        地址 1101000；写事务首字节是寄存器指针，此后每读写一字节指针加一，过 3Fh 回到 00h；00h–07h 是时钟与控制，08h–3Fh 是 56 字节 RAM；
 *        时间日期寄存器是 BCD，跟仿真时间（io.nowUs）每秒进位：月末、闰年（年寄存器能被 4 整除）、星期 1–7 循环；
 *        小时寄存器第 6 位选 12 小时制，此时第 5 位是 PM；读时间走副本，START 时从内部寄存器同步；写秒寄存器复位分频链。
 *        CH 位停振；首次上电按手册：01/01/00 星期 1 00:00:00，CH=1；VCC 跌落时复位地址指针。
 *        SQW/OUT 是开漏（模块板自带上拉）：SQWE 开方波（1 Hz、4.096/8.192/32.768 kHz），以分频链为相位原点，先低后高，1 Hz 时时间寄存器随下降沿更新、写秒后 500 ms 变高；SQWE=0 时输出 OUT 位。
 *        与手册不同之处（来自仿真世界的供电门控：设备掉电即 MCU 关电或 device-power 时不应答、引脚释放、定时器停发）：
 *        SQW/OUT 手册写明 VCC 或 VBAT 下都工作，这里只靠电池时引脚释放、方波停发，VCC 回来按分频链相位续上；掉电不应答与手册一致。晶振起振时间按 0 计。
 *        芯片差异是 CHIPS 表的数据（时钟引擎另支持闹钟、温度、世纪位、只在电池下生效的停振位与停振标志这些字段，目前没有芯片行用到；DS3231 由 ds3231.mjs 提供）；
 *        battery 表示有后备电池：MCU 掉电时照常走时并保留寄存器与 RAM，没有电池则重新上电回到首次上电状态。
 *        set 改时间，取值与参数同一规格，先全部校验再生效，非法值按用法错误失败。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { flag, inputs, num, observe } from '../define.mjs';

const ADDRESS = 0x68;
const SECOND_US = 1_000_000;
const MIN_YEAR = 2000; const MAX_YEAR = 2099;
/* 比端口的到时容差大：恰好落在秒边界上的定时器算“已到”，不会原地重排 */
const EPS_US = 0.001;
const SEC = 0; const MIN = 1; const HOUR = 2; const DAY = 3; const DATE = 4; const MONTH = 5; const YEAR = 6;
const TIME_REGS = 7;
const HOUR12 = 0x40; const PM = 0x20; const CENTURY = 0x80; const MASK_BIT = 0x80; const DY_DT = 0x40;

const bcd = (v) => (v >> 4) * 10 + (v & 0x0f);
const toBcd = (n) => (((n / 10) | 0) << 4) | (n % 10);
const DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const DS1307_RATES = [1, 4096, 8192, 32768];
/* 两颗芯片的闰年补偿都只到 2100 年：年寄存器能被 4 整除就是闰年 */
const monthDays = (month, yy) => (month === 2 && yy % 4 === 0 ? 29 : DAYS[month - 1] ?? 31);
const hour24 = (v) => (v & HOUR12 ? (bcd(v & 0x1f) % 12) + (v & PM ? 12 : 0) : bcd(v & 0x3f));
const encodeHour = (h, twelve) => (twelve ? HOUR12 | (h >= 12 ? PM : 0) | toBcd(h % 12 || 12) : toBcd(h));

const CHIPS = {
  ds1307: {
    size: 0x40, // 00h–07h 时钟与控制，08h–3Fh 是 56 字节 RAM
    writable: [0xff, 0x7f, 0x7f, 0x07, 0x3f, 0x1f, 0xff, 0x93], // 手册表中的 0 位恒读 0；RAM 全部可写
    clearOnly: {},
    por: { 0x00: 0x80, 0x03: 0x01, 0x04: 0x01, 0x05: 0x01, 0x07: 0x03 }, // CH=1；OUT=0、SQWE=0、RS=11
    halt: { reg: 0x00, bit: 0x80, batteryOnly: false }, // CH：任何供电下都停振
    lost: { reg: 0x00, bit: 0x80, afterStopUs: null }, // 时间不可信的标志就是 CH 本身
    century: false,
    resyncOnWrap: false,
    pointerResetOnPowerFail: true, // VCC 跌到 1.25 × VBAT 以下复位地址计数器
    square: { enabled: (r) => r[0x07] & 0x10, rate: (r) => DS1307_RATES[r[0x07] & 0x03], idle: (r) => (r[0x07] & 0x80 ? 1 : 0) },
    alarms: [],
    thermometer: null,
    flags: { ch: [0x00, 0x80], out: [0x07, 0x80], sqwe: [0x07, 0x10] },
  },
};

/* ---------------- 日历：BCD 寄存器原地进位，保留 CH、12/24 小时制与世纪位 ---------------- */
function tick(r, century) {
  const s = bcd(r[SEC] & 0x7f) + 1;
  r[SEC] = (r[SEC] & 0x80) | (s < 60 ? toBcd(s) : 0);
  if (s < 60) return;
  const m = bcd(r[MIN] & 0x7f) + 1;
  r[MIN] = m < 60 ? toBcd(m) : 0;
  if (m < 60) return;
  const h = hour24(r[HOUR]) + 1;
  r[HOUR] = encodeHour(h % 24, r[HOUR] & HOUR12);
  if (h < 24) return;
  r[DAY] = ((r[DAY] & 0x07) % 7) + 1;
  const yy = bcd(r[YEAR]); const month = bcd(r[MONTH] & 0x1f); const d = bcd(r[DATE] & 0x3f) + 1;
  if (d <= monthDays(month, yy)) { r[DATE] = toBcd(d); return; }
  r[DATE] = 0x01;
  if (month < 12) { r[MONTH] = (r[MONTH] & CENTURY) | toBcd(month + 1); return; }
  r[MONTH] = (r[MONTH] & CENTURY) | 0x01;
  r[YEAR] = yy < 99 ? toBcd(yy + 1) : 0;
  if (yy >= 99 && century) r[MONTH] ^= CENTURY;
}

/* 屏蔽位为 1 的字段不参与比较；DY/DT=1 比星期，否则比日期 */
function alarmMatch(r, a) {
  const sec = a.seconds === null ? (r[SEC] & 0x7f) === 0 : (r[a.seconds] & MASK_BIT) !== 0 || (r[a.seconds] & 0x7f) === (r[SEC] & 0x7f);
  if (!sec) return false;
  if ((r[a.minutes] & MASK_BIT) === 0 && (r[a.minutes] & 0x7f) !== (r[MIN] & 0x7f)) return false;
  if ((r[a.hours] & MASK_BIT) === 0 && hour24(r[a.hours] & 0x7f) !== hour24(r[HOUR])) return false;
  const rd = r[a.day];
  if ((rd & MASK_BIT) !== 0) return true;
  return rd & DY_DT ? (rd & 0x0f) === (r[DAY] & 0x07) : (rd & 0x3f) === (r[DATE] & 0x3f);
}

const pad = (n) => String(n).padStart(2, '0');
const timeText = (r, century) => `${2000 + bcd(r[YEAR]) + (century && r[MONTH] & CENTURY ? 100 : 0)}-${pad(bcd(r[MONTH] & 0x1f))}-${pad(bcd(r[DATE] & 0x3f))}`
  + `T${pad(hour24(r[HOUR]))}:${pad(bcd(r[MIN] & 0x7f))}:${pad(bcd(r[SEC] & 0x7f))}`;

/* 本地时间 YYYY-MM-DDTHH:MM[:SS]，不带时区；星期按 ISO 8601 记 1 = 周一 … 7 = 周日 */
const ISO = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/;
function parseTime(text) {
  const m = ISO.exec(String(text));
  if (!m) return null;
  const [year, month, date, hour, minute, second] = m.slice(1).map((v) => Number(v ?? 0));
  if (year < MIN_YEAR || year > MAX_YEAR || month < 1 || month > 12 || date < 1 || date > monthDays(month, year % 100) || hour > 23 || minute > 59 || second > 59) return null;
  const weekday = ((new Date(Date.UTC(year, month - 1, date)).getUTCDay() + 6) % 7) + 1;
  return { year, month, date, hour, minute, second, weekday };
}
const TIME_HINT = `local date-time YYYY-MM-DDTHH:MM[:SS], ${MIN_YEAR}..${MAX_YEAR}`;
const dateTime = () => ({
  default: null, required: false, parse: String, check: (v) => parseTime(v) !== null, hint: TIME_HINT,
  type: 'datetime', format: 'local', minYear: MIN_YEAR, maxYear: MAX_YEAR, leapYear: 'divisible-by-four',
});

/* 10 位补码，0.25 °C 一档：整数在高字节，小数在低字节的 7:6 位 */
const tempCode = (c) => Math.max(-512, Math.min(511, Math.round(c * 4)));
const tempValue = (msb, lsb) => (msb << 24 >> 24) + (lsb >> 6) * 0.25;

function createRtc(io, type, chip, params) {
  const { battery } = io.params;
  const therm = chip.thermometer;
  const hasSqw = io.has('sqw');
  const hasAlarms = chip.alarms.length > 0;
  const regs = new Uint8Array(chip.size);
  const user = new Uint8Array(TIME_REGS);
  let celsius = io.params.celsius ?? null;
  let vcc = true; let chainAt = 0; let stoppedAt = null;
  let pointer = 0; let addressing = false; let pending = null;
  let reads = 0; let writes = 0; let alarms = 0;
  let pinTimer = null; let tickTimer = null; let sqw = null;
  /* 温度转换是惰性的事件序列：进行中的转换 { busyAt, doneAt, busy } 与下一次 64 s 转换的起点 */
  let conv = null; let cycleNext = Infinity;

  const running = () => (vcc || battery) && !((regs[chip.halt.reg] & chip.halt.bit) && (!chip.halt.batteryOnly || !vcc));
  const noteStop = (now) => {
    const { reg, bit, afterStopUs } = chip.lost;
    if (afterStopUs !== null && stoppedAt !== null && now - stoppedAt + EPS_US >= afterStopUs) regs[reg] |= bit;
  };
  const checkAlarms = () => {
    for (const a of chip.alarms) {
      if (!alarmMatch(regs, a)) continue;
      if (!(regs[chip.alarmStatus] & a.flag)) { alarms++; io.emit('alarm', { alarm: a.number, time: timeText(regs, chip.century) }); }
      regs[chip.alarmStatus] |= a.flag;
    }
  };
  /* ---------------- 温度：按时间顺序处理 BSY 上升、转换完成与 64 s 转换起点；CONV 请求遇到进行中的转换就随它完成 ---------------- */
  const sample = () => { const code = tempCode(celsius); regs[therm.msb] = (code >> 2) & 0xff; regs[therm.lsb] = (code & 0x03) << 6; };
  const startConversion = (at, busyAt) => { conv ??= { busyAt, doneAt: at + therm.convUs, busy: false }; };
  const thermTo = (now) => {
    for (;;) {
      const at = Math.min(conv ? (conv.busy ? conv.doneAt : conv.busyAt) : Infinity, cycleNext);
      if (at > now + EPS_US) return;
      if (conv && !conv.busy && at === conv.busyAt) { conv.busy = true; regs[therm.status] |= therm.busy; }
      else if (conv && conv.busy && at === conv.doneAt) {
        sample(); regs[therm.status] &= ~therm.busy; regs[therm.control] &= ~therm.conv; conv = null;
      } else { cycleNext += therm.periodUs; startConversion(at, at); }
    }
  };
  /* 停振期间寄存器全部静止：64 s 计时与进行中的转换整体顺延 */
  const delayThermometer = (us) => {
    cycleNext += us;
    if (conv) { conv.busyAt += us; conv.doneAt += us; }
  };

  /* 惰性走时：任何观察点先把整秒与温度转换补齐；停振时寄存器静止 */
  const advance = () => {
    const now = io.nowUs();
    if (!running()) { noteStop(now); return; }
    const n = Math.floor((now - chainAt + EPS_US) / SECOND_US);
    for (let i = 0; i < n; i++) { tick(regs, chip.century); checkAlarms(); }
    chainAt += n * SECOND_US;
    if (therm) thermTo(now);
  };
  /* 会改变振荡器启停的操作：先补齐，停下记时刻，重新起振时分频链从此刻开始、温度计时顺延停振时长 */
  const transition = (fn) => {
    advance();
    const was = running();
    fn();
    const now = io.nowUs();
    if (was && !running()) stoppedAt = now;
    if (!was && running()) {
      noteStop(now);
      if (therm && stoppedAt !== null) delayThermometer(now - stoppedAt);
      stoppedAt = null; chainAt = now;
    }
  };
  const syncUser = () => { advance(); for (let i = 0; i < TIME_REGS; i++) user[i] = regs[i]; };

  /* ---------------- SQW/OUT、INT/SQW：开漏，0 = 拉低，1 = 释放 ---------------- */
  const output = (level) => { sqw = level; io.drive('sqw', level === 0 ? 0 : null); };
  /* 每秒更新时比较闹钟：按时置标志、发事件，INTCN=1 时同步 INT/SQW */
  const armTick = () => {
    tickTimer?.(); tickTimer = null;
    if (!hasAlarms || !vcc || !running()) return;
    tickTimer = io.after(Math.max(0, chainAt + SECOND_US - io.nowUs()), () => {
      tickTimer = null;
      advance();
      if (hasSqw && !chip.square.enabled(regs)) output(chip.square.idle(regs));
      armTick();
    });
  };
  const refreshPin = (skipAdvance = false) => {
    pinTimer?.(); pinTimer = null;
    if (!vcc) return;
    if (!skipAdvance) advance();
    armTick();
    if (!hasSqw) return;
    const now = io.nowUs();
    if (chip.square.enabled(regs)) {
      if (!running()) { output(sqw ?? 1); return; } // 停振：方波停在当前电平
      const half = SECOND_US / chip.square.rate(regs) / 2; const origin = chainAt;
      const edge = (n) => {
        output(n % 2);
        pinTimer = io.after(Math.max(0, origin + (n + 1) * half - io.nowUs()), () => { advance(); edge(n + 1); });
      };
      edge(Math.floor((now - origin + EPS_US) / half));
      return;
    }
    output(chip.square.idle(regs));
  };

  /* ---------------- 寄存器写：只写可写位，只能清零的位只接受 0；写秒复位分频链 ---------------- */
  const store = (r, v) => {
    const mask = chip.writable[r] ?? 0xff; const clear = chip.clearOnly[r] ?? 0;
    regs[r] = (regs[r] & ~mask & ~clear) | (v & mask) | (regs[r] & v & clear);
    if (r === SEC) chainAt = io.nowUs();
    if (therm && r === therm.control && v & therm.conv) {
      const now = io.nowUs();
      regs[r] |= therm.conv; startConversion(now, now + therm.userBusyUs);
    }
  };
  const step = () => {
    pointer = (pointer + 1) % chip.size;
    if (pointer === 0 && chip.resyncOnWrap) syncUser();
  };
  const flushWrite = () => {
    if (pending) io.emit('write', { ...pending, time: timeText(regs, chip.century) });
    pending = null;
  };

  io.i2c(ADDRESS, {
    begin(write) { flushWrite(); syncUser(); addressing = write; },
    write(byte) {
      if (addressing) { pointer = byte % chip.size; addressing = false; return true; }
      pending ??= { register: pointer, length: 0 };
      pending.length++; writes++;
      advance();
      const was = running();
      store(pointer, byte);
      const isRunning = running();
      if (was && !isRunning) stoppedAt = io.nowUs();
      else if (!was && isRunning) {
        const now = io.nowUs();
        noteStop(now);
        if (therm && stoppedAt !== null) delayThermometer(now - stoppedAt);
        stoppedAt = null; chainAt = now;
      }
      step();
      refreshPin(true);
      return true;
    },
    read() {
      reads++;
      const value = pointer < TIME_REGS ? user[pointer] : regs[pointer];
      step();
      return value;
    },
    end: flushWrite,
  });

  /* 首次上电：寄存器回到手册默认值，温度清零并开始第一次转换，64 s 相位从此刻起算；
     给了 time 就当作早已校准、靠电池一直走着（温度寄存器也留着电池期间的读数），64 s 相位同样取仿真开始时刻 */
  const firstPower = (start) => {
    regs.fill(0);
    for (const [r, v] of Object.entries(chip.por)) regs[r] = v;
    const now = io.nowUs();
    pointer = 0; stoppedAt = null; chainAt = now; sqw = null;
    if (therm) { conv = null; startConversion(now, now); cycleNext = now + therm.periodUs; }
    if (!start) return;
    regs[chip.lost.reg] &= ~chip.lost.bit;
    if (therm) sample();
    loadTime(start);
  };
  /* 外部校时：只改日历并复位分频链，不动 CH/OSF 与 12/24 小时制 */
  const loadTime = (t) => {
    regs[SEC] = (regs[SEC] & 0x80) | toBcd(t.second);
    regs[MIN] = toBcd(t.minute);
    regs[HOUR] = encodeHour(t.hour, regs[HOUR] & HOUR12);
    regs[DAY] = t.weekday;
    regs[DATE] = toBcd(t.date);
    regs[MONTH] = toBcd(t.month);
    regs[YEAR] = toBcd(t.year % 100);
    chainAt = io.nowUs();
  };

  /* set 与参数同一规格：先全部校验再生效，非法值按用法错误失败 */
  const checked = (key, raw) => {
    const spec = params[key];
    const value = spec.parse(raw);
    if (!spec.check(value)) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (${type}): set ${key} = ${JSON.stringify(raw)} is invalid (${spec.hint})`, { exit: EXIT.USAGE });
    return value;
  };

  if (hasSqw) io.wirePull('sqw', 1); // 模块板上的上拉电阻
  firstPower(io.params.time === null ? null : parseTime(io.params.time));
  refreshPin();

  return {
    state: () => {
      advance();
      return {
        time: timeText(regs, chip.century), weekday: regs[DAY] & 0x07, hour12: Boolean(regs[HOUR] & HOUR12), running: running(),
        flags: Object.fromEntries(Object.entries(chip.flags).map(([name, [r, bit]]) => [name, Boolean(regs[r] & bit)])),
        ...(therm ? { celsius, temperature: tempValue(regs[therm.msb], regs[therm.lsb]) } : {}),
        sqw, registers: [...regs], reads, writes, alarms,
      };
    },
    power: (on) => {
      if (!on) {
        /* 定时器全部取消；有电池且振荡器在跑时走时与温度转换照常，下一次观察时补齐 */
        transition(() => { vcc = false; });
        pinTimer?.(); pinTimer = null; tickTimer?.(); tickTimer = null;
        if (chip.pointerResetOnPowerFail) pointer = 0;
        return;
      }
      if (battery) transition(() => { vcc = true; });
      else { vcc = true; firstPower(null); }
      refreshPin();
    },
    actions: {
      set: (a) => {
        const time = a.time === undefined ? undefined : parseTime(checked('time', a.time));
        const c = a.celsius === undefined || !therm ? undefined : checked('celsius', a.celsius);
        if (time) {
          transition(() => loadTime(time));
          refreshPin();
        }
        if (c !== undefined) {
          advance(); // 已经完成的转换用旧温度
          celsius = c;
        }
      },
    },
  };
}

const rtcType = (type) => {
  const params = { time: dateTime(), battery: flag(true), ...(CHIPS[type].thermometer ? { celsius: num(-40, 85, 25) } : {}) };
  return {
    type, needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: ['sqw'], actions: ['set'], params,
    observations: observe({ string: 'time', number: 'weekday sqw reads writes alarms', boolean: 'hour12 running flags.ch flags.out flags.sqwe', object: 'flags', array: 'registers' }),
    setParams: inputs(params, {
      time: [null, 'Device-local calendar time, ISO 8601 without a zone or offset; no host timezone conversion. Setting time does not start a halted oscillator.', { default: undefined, clockTickMs: SECOND_US / 1000 }],
      ...(CHIPS[type].thermometer ? { celsius: ['°C', 'Temperature surrounding the device.'] } : {}),
    }),
    create: (io) => createRtc(io, type, CHIPS[type], params),
  };
};

export const ds1307 = rtcType('ds1307');
