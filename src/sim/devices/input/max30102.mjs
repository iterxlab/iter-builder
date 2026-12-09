/**
 * [INPUT]: 依赖 ../define 的 address、flag、int、num、inputs、observe、observeInputs、actionArgs、listOf。
 * [OUTPUT]: 对外提供 max30102、max30105 设备定义与 ppgPulse（合成脉搏波形，0..1）。
 * [POS]: sim/devices/input 的 I2C 脉搏血氧传感器；依据 Maxim MAX30102 公开数据手册（19-7065 Rev 1）：寄存器 0x00–0x21、0xFE/0xFF（PART_ID=0x15），
 *        32 深度 FIFO（写/读指针、溢出计数、满时停写或回绕、读第一个字节即弹出一个样本、每通道 3 字节左对齐 18 位），
 *        中断状态（A_FULL、PPG_RDY、DIE_TEMP_RDY 按使能置位，PWR_RDY 上电置位；读状态寄存器清除，读 FIFO_DATA 清 PPG_RDY，读 TFRAC 清 DIE_TEMP_RDY），
 *        模式（HR=Red，SpO2=Red+IR，Multi-LED 按非零槽位）、采样率与平均（Table 3/6）、脉宽对采样率的上限（Table 11/12）与分辨率（Table 7）、
 *        量程 LSB（Table 5）、LED 电流 0.2 mA/档（Table 8）、片上温度（29 ms，TINT 补码 + TFRAC 0.0625 °C）、SHDN 与 RESET。
 *        MAX30105（19-8531 Rev 1，2016-07）：同一寄存器机与时间表（表 5 量程、表 6 采样率、表 7 脉宽 / 分辨率、表 11/12 采样率上限与 MAX30102 相同，PART_ID 同为 0x15），
 *        多出 LED3（绿光）PA 0x0E、PILOT_PA 0x10 与 PROX_INT_THRESH 0x30；表 9 槽位码 011 = LED3 绿光、101/110/111 = 红 / 红外 / 绿光按 PILOT_PA 驱动（100 无 LED）；
 *        中断使能 1 多 PROX_INT_EN（位 4）。接近功能（Proximity Function 节：PROX_INT_EN = 1 时先以 PILOT_PA 驱动红外做接近检测，越过阈值后才进入正式采样）不建模：
 *        置 PROX_INT_EN 计 unmodeled，采样照常立即开始（手册：PROX_INT_EN = 0 时“particle-sensing mode begins immediately”）。
 *        绿光通道的光电流 = greenGain × LED3 电流 ×（1 − 红外的脉动深度 × 脉搏）（手册不给生理光学参数，与红外同一脉动深度是最少假设）。
 *        光电流 = 增益（nA/mA）× LED 电流 ×（1 − 脉动），脉动按心率合成，红光与红外的脉动比由 SpO2 按教科书近似 SpO2 ≈ 110 − 25·R 反推。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { actionArgs, address, flag, inputs, int, listOf, num, observe, observeInputs } from '../define.mjs';

const DEPTH = 32;
const PART_ID = 0x15;
const TEMP_US = 29_000;
const REG = { INT1: 0x00, INT2: 0x01, EN1: 0x02, EN2: 0x03, WR: 0x04, OVF: 0x05, RD: 0x06, DATA: 0x07, FIFO_CFG: 0x08, MODE: 0x09, SPO2: 0x0a, LED1: 0x0c, LED2: 0x0d, SLOT12: 0x11, SLOT34: 0x12, TINT: 0x1f, TFRAC: 0x20, TEMP_CFG: 0x21, REV: 0xfe, PART: 0xff };
const INT = { A_FULL: 0x80, PPG_RDY: 0x40, ALC_OVF: 0x20, PWR_RDY: 0x01, DIE_TEMP_RDY: 0x02 };
const MODE = { HR: 0b010, SPO2: 0b011, MULTI: 0b111 };
const SAMPLE_RATES = [50, 100, 200, 400, 800, 1000, 1600, 3200];
const AVERAGES = [1, 2, 4, 8, 16, 32, 32, 32];
const MINUTE_MS = 60_000;
const OPTICAL_FIFO_TIMING = {
  settleMs: 1000 * Math.max(...AVERAGES) / Math.min(...SAMPLE_RATES),
  settleDescription: 'Maximum interval until one newly generated sample when FIFO sampling is running. Reading queued samples and detecting a pulse depend on firmware.',
};
const PULSE_TIMING = { ...OPTICAL_FIFO_TIMING, signalPeriodMs: { numerator: MINUTE_MS, divisor: 'bpm' } };
const SIGNAL = { finger: flag(true), bpm: num(0, 250, 72), spo2: num(70, 100, 98), perfusion: num(0, 20, 0.4), temperature: num(-40, 85, 30) };
const SET = inputs(SIGNAL, {
  finger: [null, 'Finger covering the optical sensor.', OPTICAL_FIFO_TIMING],
  bpm: ['bpm', 'Heart rate of the synthetic pulse; zero means no pulsation.', PULSE_TIMING],
  spo2: ['%', 'Blood oxygen saturation; sets the ratio of red to infrared pulsation.', PULSE_TIMING],
  perfusion: ['%', 'Pulsating fraction of the infrared optical signal.', PULSE_TIMING],
  temperature: ['°C', 'Die temperature input.', { settleMs: TEMP_US / 1000, settleDescription: 'Conversion time after firmware requests a temperature measurement.' }],
});
const RANGE_NA = [2048, 4096, 8192, 16384];
const RESOLUTION_BITS = [15, 16, 17, 18];
/* Table 11 / 12：每种脉宽允许的最高采样率代码（SpO2/多 LED 与 HR 模式） */
const MAX_SR = { spo2: [6, 5, 4, 3], hr: [7, 6, 6, 5] };
/* 芯片差异是数据（表 9 槽位码 → 通道、LED → PA 寄存器、多出的可写寄存器）：MAX30102 的 3..7 是无 LED 的有效槽位（输出 3 字节，没有光）；
 * MAX30105 的 3 是绿光、5..7 是按 PILOT_PA 驱动的红 / 红外 / 绿光，4 无 LED */
const CHIPS = {
  max30102: { slots: [null, 'red', 'ir', 'none', 'none', 'none', 'none', 'none'], pa: { red: 0x0c, ir: 0x0d }, colors: ['red', 'ir'], en1: 0xe0, extraMask: {} },
  max30105: {
    chips: ['MAX30105', 'MAX30105EFD+', 'MAX30105EFD+T'],
    slots: [null, 'red', 'ir', 'green', 'none', 'red-pilot', 'ir-pilot', 'green-pilot'], pa: { red: 0x0c, ir: 0x0d, green: 0x0e, pilot: 0x10 }, colors: ['red', 'ir', 'green'], en1: 0xf0,
    extraMask: { 0x0e: 0xff, 0x10: 0xff, 0x30: 0xff },
  },
};
const PROX_INT_EN = 0x10;
const EMPTY_SAMPLE = [];
const colorOf = (slot) => slot.replace('-pilot', '');
const FULL_SCALE = (1 << 18) - 1;
/* 写入可变位（未定义位读回 0） */
const WRITE_MASK = { [REG.EN1]: 0xe0, [REG.EN2]: 0x02, [REG.WR]: 0x1f, [REG.OVF]: 0x1f, [REG.RD]: 0x1f, [REG.FIFO_CFG]: 0xff, [REG.MODE]: 0xc7, [REG.SPO2]: 0x7f, [REG.LED1]: 0xff, [REG.LED2]: 0xff, [REG.SLOT12]: 0x77, [REG.SLOT34]: 0x77, [REG.TEMP_CFG]: 0x01 };

/* 一个心动周期内的透光变化（0 = 舒张末期，1 = 收缩峰）：快速上升、指数回落、带一个小的重搏切迹 */
export function ppgPulse(phase) {
  const x = phase - Math.floor(phase);
  if (x < 0.15) return Math.sin((Math.PI * x) / 0.3) ** 2;
  const fall = Math.exp(-(x - 0.15) / 0.22);
  const notch = 0.12 * Math.exp(-(((x - 0.45) / 0.05) ** 2));
  return Math.max(0, Math.min(1, (fall + notch) * (1 - (x - 0.15) / 0.85)));
}

const toInt = (v) => (typeof v === 'string' ? parseInt(v, 16) : Number(v));
/* push 的一个样本：每个可选颜色是 18 位 ADC 码 0..0x3FFFF（数或十六进制字符串），不给为 0。十六进制范围与目录共用同一条规则。 */
const RAW_CODE = int(0, FULL_SCALE);
const HEX_CODE = /^(?:0[xX])?0*(?:[0-9a-fA-F]{1,4}|[0-3][0-9a-fA-F]{4})$/;
const isCode = (v) => v === undefined || RAW_CODE.check(v) || (typeof v === 'string' && HEX_CODE.test(v));
const codeSchema = { anyOf: [{ type: 'integer', minimum: RAW_CODE.min, maximum: RAW_CODE.max }, { type: 'string', pattern: HEX_CODE.source }] };
const pushedSample = (colors) => ({
  hint: `{${colors.map((c) => `${c}?`).join(', ')}} with 18-bit codes 0..${FULL_SCALE} (number or hex string)`,
  check: (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).every((k) => colors.includes(k)) && colors.every((c) => isCode(v[c])),
  argumentSchema: { type: 'object', properties: Object.fromEntries(colors.map((color) => [color, codeSchema])), additionalProperties: false },
});

const optical = (type) => {
  const chip = CHIPS[type];
  const writeMask = { ...WRITE_MASK, [REG.EN1]: chip.en1, ...chip.extraMask };
  const slotInfo = {};
  for (const s of chip.slots) {
    if (s && s !== 'none') {
      const color = colorOf(s);
      slotInfo[s] = { color, paReg: s.endsWith('-pilot') ? chip.pa.pilot : chip.pa[s] };
    }
  }
  return {
  type, ...(chip.chips ? { chips: chip.chips } : {}), needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: ['int'], actions: ['set', 'push'],
  validate: { push: actionArgs({ samples: listOf(pushedSample(chip.colors)) }, { describe: true }) },
  setParams: SET,
  observations: [
    ...observeInputs(SET),
    ...observe({ number: `partId mode sampleRate average produced lost popped queued unmodeled fifo.writePointer fifo.readPointer fifo.overflow fifo.count interrupts.status1 interrupts.status2 ${chip.colors.map((c) => `ledCurrentMa.${c}`).join(' ')}`, boolean: 'shutdown', array: 'channels last', object: 'ledCurrentMa fifo interrupts' },
      { sampleRate: 'samples/s', ...Object.fromEntries(chip.colors.map((c) => [`ledCurrentMa.${c}`, 'mA'])) }),
  ],
  params: {
    address: address(0x57), revision: int(0, 255, 0), ...SIGNAL, redGain: num(0, 10000, 200), irGain: num(0, 10000, 250), ...(chip.colors.includes('green') ? { greenGain: num(0, 10000, 150) } : {}),
  },
  create(io) {
    const regs = new Uint8Array(256);
    const p = io.params;
    const signal = Object.fromEntries(Object.keys(SET).map((key) => [key, p[key]]));
    const fifo = Array.from({ length: DEPTH }, () => []);
    const SLOTS_HR = ['red'];
    const SLOTS_SPO2 = ['red', 'ir'];
    const SLOTS_EMPTY = [];
    const gains = { red: p.redGain, ir: p.irGain, green: p.greenGain };
    const pulseBuf = new Float64Array(32);
    const hasInt = io.has('int');
    let injected = []; let injectedHead = 0;
    let count = 0; let sampleIndex = 0; let current = null; let byteIndex = 0;
    let pointer = 0; let got = false; let cancelSampling = null; let nextDueUs = 0; let tempTimer = null;
    let produced = 0; let lost = 0; let popped = 0; let last = null; let unmodeled = 0;

    const mode = () => regs[REG.MODE] & 0x07;
    const shutdown = () => Boolean(regs[REG.MODE] & 0x80);
    const slots = () => {
      const m = mode();
      if (m === MODE.HR) return SLOTS_HR;
      if (m === MODE.SPO2) return SLOTS_SPO2;
      if (m !== MODE.MULTI) return SLOTS_EMPTY;
      const s12 = regs[REG.SLOT12]; const s34 = regs[REG.SLOT34];
      const out = [];
      const c0 = s12 & 7; if (c0) out.push(chip.slots[c0]);
      const c1 = (s12 >> 4) & 7; if (c1) out.push(chip.slots[c1]);
      const c2 = s34 & 7; if (c2) out.push(chip.slots[c2]);
      const c3 = (s34 >> 4) & 7; if (c3) out.push(chip.slots[c3]);
      return out;
    };
    const sampleRate = () => SAMPLE_RATES[(regs[REG.SPO2] >> 2) & 7];
    const average = () => AVERAGES[regs[REG.FIFO_CFG] >> 5];
    const ledMa = (slot) => regs[slot.endsWith('-pilot') ? chip.pa.pilot : chip.pa[slot]] * 0.2;

    /* 中断：按使能置位，引脚低有效开漏，任何已置位的标志都拉低 */
    const updateInt = () => { if (hasInt) io.drive('int', regs[REG.INT1] || regs[REG.INT2] ? 0 : null); };
    const raise = (reg, bit, enableReg) => {
      if (enableReg !== undefined && !(regs[enableReg] & bit)) return;
      regs[reg] |= bit; updateInt();
    };

    /* 一个 FIFO 样本 = 每个有效槽位在 N 次转换上的平均；注入样本优先于合成波形 */
    const makeSample = (tUs) => {
      const channels = slots();
      const chLen = channels.length;
      if (injectedHead < injected.length) {
        const queued = injected[injectedHead];
        injected[injectedHead++] = undefined;
        if (injectedHead === injected.length) { injected.length = 0; injectedHead = 0; }
        else if (injectedHead >= 64 && injectedHead * 2 >= injected.length) { injected = injected.slice(injectedHead); injectedHead = 0; }
        const out = new Array(chLen);
        for (let i = 0; i < chLen; i++) {
          const led = channels[i];
          if (led === 'none') { out[i] = 0; continue; }
          const v = Math.round(queued[slotInfo[led].color] ?? 0);
          out[i] = v < 0 ? 0 : v > FULL_SCALE ? FULL_SCALE : v;
        }
        return out;
      }
      const n = average(); const stepUs = 1e6 / sampleRate();
      const out = new Array(chLen);
      if (!signal.finger) { out.fill(0); return out; }
      const spo2Reg = regs[REG.SPO2];
      const invLsb = 262144 / RANGE_NA[(spo2Reg >> 5) & 3];
      const mask = ~((1 << (18 - RESOLUTION_BITS[spo2Reg & 3])) - 1);
      const piIr = signal.perfusion / 100;
      const ratio = (110 - signal.spo2) / 25;
      const bpmFactor = signal.bpm > 0 ? signal.bpm / (MINUTE_MS * 1000) : 0;
      if (bpmFactor > 0) {
        for (let k = n - 1; k >= 0; k--) pulseBuf[k] = ppgPulse((tUs - k * stepUs) * bpmFactor);
      }
      for (let i = 0; i < chLen; i++) {
        const led = channels[i];
        if (led === 'none') { out[i] = 0; continue; }
        const info = slotInfo[led];
        const baseNa = gains[info.color] * regs[info.paReg] * 0.2;
        if (bpmFactor === 0) {
          const raw = Math.floor(baseNa * invLsb);
          const clamped = raw < 0 ? 0 : raw > FULL_SCALE ? FULL_SCALE : raw;
          out[i] = clamped & mask;
          continue;
        }
        const depth = info.color === 'red' ? piIr * ratio : piIr;
        const scale = baseNa * invLsb;
        let sum = 0;
        for (let k = n - 1; k >= 0; k--) {
          const raw = Math.floor(scale * (1 - depth * pulseBuf[k]));
          const clamped = raw < 0 ? 0 : raw > FULL_SCALE ? FULL_SCALE : raw;
          sum += clamped & mask;
        }
        out[i] = Math.floor(sum / n);
      }
      return out;
    };

    /* 写指针处存样本；满且不回绕时丢弃并计溢出，回绕时覆盖最旧的样本（读指针随之前移） */
    const push = (sample) => {
      produced++; last = sample;
      const rollover = Boolean(regs[REG.FIFO_CFG] & 0x10);
      if (count === DEPTH && !rollover) { lost++; regs[REG.OVF] = Math.min(0x1f, regs[REG.OVF] + 1); return; }
      if (count === DEPTH) { regs[REG.RD] = (regs[REG.RD] + 1) % DEPTH; regs[REG.OVF] = Math.min(0x1f, regs[REG.OVF] + 1); lost++; count--; }
      fifo[regs[REG.WR]] = sample;
      regs[REG.WR] = (regs[REG.WR] + 1) % DEPTH; count++;
      raise(REG.INT1, INT.PPG_RDY, REG.EN1);
      if (count === DEPTH - (regs[REG.FIFO_CFG] & 0x0f)) raise(REG.INT1, INT.A_FULL, REG.EN1);
      io.emit('sample', { channels: slots(), values: sample, count });
    };

    const stopSampling = () => { cancelSampling?.(); cancelSampling = null; };
    const sampling = () => !shutdown() && slots().length > 0;
    /* 配置变化即按新的采样率重新起表：样本时刻在仿真时钟上等间距 */
    const restartSampling = () => {
      stopSampling();
      if (!sampling()) return;
      const periodUs = (1e6 * average()) / sampleRate();
      nextDueUs = io.nowUs() + periodUs;
      const tick = () => {
        push(makeSample(nextDueUs));
        nextDueUs += periodUs;
        cancelSampling = io.after(Math.max(0, nextDueUs - io.nowUs()), tick);
      };
      cancelSampling = io.after(periodUs, tick);
    };

    const startTemperature = () => {
      tempTimer?.();
      tempTimer = io.after(TEMP_US, () => {
        tempTimer = null;
        const q = Math.round(signal.temperature * 16);
        regs[REG.TINT] = (q >> 4) & 0xff; regs[REG.TFRAC] = q & 0x0f;
        regs[REG.TEMP_CFG] &= ~0x01;
        raise(REG.INT2, INT.DIE_TEMP_RDY, REG.EN2);
      });
    };

    const clearFifoState = () => { count = 0; regs[REG.WR] = 0; regs[REG.RD] = 0; regs[REG.OVF] = 0; current = null; };

    const reset = (powerUp) => {
      stopSampling(); tempTimer?.(); tempTimer = null;
      regs.fill(0);
      regs[REG.PART] = PART_ID; regs[REG.REV] = p.revision;
      clearFifoState();
      if (powerUp) regs[REG.INT1] = INT.PWR_RDY;
      updateInt();
    };

    /* 读第一个字节时弹出样本（读指针前移、溢出计数清零），同一事务里随后的字节来自同一个样本 */
    const readFifoByte = () => {
      if (byteIndex === 0) {
        if (count > 0) {
          current = fifo[regs[REG.RD]];
          regs[REG.RD] = (regs[REG.RD] + 1) % DEPTH; count--; popped++;
          regs[REG.OVF] = 0;
        } else current = fifo[regs[REG.RD]];
        regs[REG.INT1] &= ~INT.PPG_RDY; updateInt();
      }
      const sample = current ?? EMPTY_SAMPLE;
      const width = (sample.length > 0 ? sample.length : 1) * 3;
      const value = sample[(byteIndex / 3) | 0] ?? 0;
      const mod = byteIndex % 3;
      const byte = mod === 0 ? (value >> 16) & 0x03 : mod === 1 ? (value >> 8) & 0xff : value & 0xff;
      byteIndex = byteIndex + 1;
      if (byteIndex >= width) byteIndex = 0;
      return byte;
    };

    const readRegister = (reg) => {
      if (reg === REG.DATA) return readFifoByte();
      const value = regs[reg];
      if (reg === REG.INT1 || reg === REG.INT2) { regs[reg] = 0; updateInt(); }
      if (reg === REG.TFRAC) { regs[REG.INT2] &= ~INT.DIE_TEMP_RDY; updateInt(); }
      return value;
    };

    const writeRegister = (reg, byte) => {
      const mask = writeMask[reg];
      if (mask === undefined) return;
      if (reg === REG.MODE && byte & 0x40) { reset(false); return; }
      regs[reg] = byte & mask;
      if (reg === REG.EN1 && regs[reg] & PROX_INT_EN & chip.en1) { unmodeled++; io.emit('unmodeled', { reason: 'proximity function (PROX_INT_EN) is not modeled; sampling starts immediately' }); }
      if (reg === REG.WR || reg === REG.RD) { count = (regs[REG.WR] - regs[REG.RD] + DEPTH) % DEPTH; byteIndex = 0; }
      if (reg === REG.SPO2) clampSampleRate();
      if (reg === REG.MODE && shutdown()) { regs[REG.INT1] = 0; regs[REG.INT2] = 0; updateInt(); }
      if (reg === REG.TEMP_CFG && byte & 0x01) startTemperature();
      if ([REG.MODE, REG.SPO2, REG.FIFO_CFG, REG.SLOT12, REG.SLOT34].includes(reg)) restartSampling();
    };

    /* 采样率超出当前脉宽允许的上限时，寄存器里写入的是允许的最高采样率 */
    const clampSampleRate = () => {
      const table = slots().length === 1 ? MAX_SR.hr : MAX_SR.spo2;
      const limit = table[regs[REG.SPO2] & 3];
      const sr = (regs[REG.SPO2] >> 2) & 7;
      if (sr > limit) regs[REG.SPO2] = (regs[REG.SPO2] & ~0x1c) | (limit << 2);
    };

    if (io.has('int')) io.wirePull('int', 1);
    reset(true);

    io.i2c(p.address, {
      begin(write) { if (write) got = false; byteIndex = 0; },
      write(byte) {
        if (!got) { pointer = byte; got = true; return true; }
        writeRegister(pointer, byte);
        if (pointer !== REG.DATA && pointer < 0xff) pointer++;
        return true;
      },
      read() {
        const value = readRegister(pointer);
        if (pointer !== REG.DATA && pointer < 0xff) pointer++;
        return value;
      },
    });

    return {
      state() {
        return {
          partId: regs[REG.PART], mode: mode(), shutdown: shutdown(), channels: slots(),
          sampleRate: sampleRate(), average: average(), ledCurrentMa: Object.fromEntries(chip.colors.map((c) => [c, +ledMa(c).toFixed(1)])),
          fifo: { writePointer: regs[REG.WR], readPointer: regs[REG.RD], overflow: regs[REG.OVF], count },
          interrupts: { status1: regs[REG.INT1], status2: regs[REG.INT2] },
          last, produced, lost, popped, queued: injected.length - injectedHead, unmodeled, ...signal,
        };
      },
      power(on) { if (on) reset(true); else { stopSampling(); tempTimer?.(); tempTimer = null; } },
      actions: {
        /* set：改变“手指”这一侧的生理量；下一个样本起生效 */
        set(a) {
          for (const key of Object.keys(SET)) if (a[key] !== undefined) signal[key] = a[key];
        },
        /* push：按顺序排入原始 18 位样本 {red, ir}，到点时取代合成波形 */
        push(a) { for (const s of a.samples) injected.push(Object.fromEntries(chip.colors.map((c) => [c, toInt(s[c] ?? 0)]))); },
      },
    };
  },
  };
};

export const max30102 = optical('max30102');
export const max30105 = optical('max30105');
