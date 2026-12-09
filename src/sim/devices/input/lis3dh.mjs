/**
 * [INPUT]: 依赖 ../define 的 address、num，core/errors 的 fail、EXIT。
 * [OUTPUT]: 对外提供 lis3dh（ST LIS3DH，I2C）、lis3dhSpi（ST LIS3DH / LIS2DH12，四线 SPI 模式 0/3）与 sc7a20（士兰微 Silan SC7A20，I2C）三轴加速度计设备定义。
 * [POS]: sim/devices/input 的 I2C 寄存器加速度计族；两颗芯片共用一个寄存器与出数引擎，型号差异全在 CHIPS 表。
 *        LIS3DH 依据 ST LIS3DH 公开数据手册（DocID17530 Rev 2，2016-12）与应用笔记 AN3308（Doc ID 18198 Rev 1）；
 *        SC7A20 依据杭州士兰微电子 SC7A20 数据手册（英文 SC7A20_Datasheet Rev 1.3；中文《SC7A20 说明书》版本 0.4，LCSC C5126709），
 *        12 位数据在 OUT 寄存器里左对齐的格式参照同系列《SC7A20H 说明书》版本 0.7 第 12.13 节的拼接示例（OUT_X_H:OUT_X_L = 4000h → 12 位 1024）。
 *        共同部分：从地址 0011000b / 0011001b 由 SA0（SC7A20 为 SDO 脚）选；子地址最高位为 1 时读写自动递增，为 0 时反复读写同一寄存器；读写寄存器按芯片表默认值上电，保留与只读地址写入忽略。
 *        CTRL_REG1 的 ODR[3:0] 查芯片的数据率表（0000 掉电），LPen 与 CTRL_REG4 的 HR 选模式；码 = round(加速度 mg / So)，So 按模式与 FS 查芯片表，钳在该位数的补码范围内，左对齐写进 16 位 OUT 寄存器；BLE 交换高低字节（LIS3DH 只在高分辨率模式）。
 *        芯片表里没有的模式或数据率组合不出数据（odr 报 null）。每个 ODR 周期出一组数据：使能轴置 xDA 与 ZYXDA，未使能轴输出 0；旧数据没读完又来新数据置 xOR / ZYXOR；读 29h/2Bh/2Dh 清该轴，使能轴全部读过清 ZYXDA 与 ZYXOR。
 *        BDU = 1 时一对 L/H 开始读就冻结这一对，另一半读完再换成最新数据。掉电（ODR = 0000）保持输出寄存器；断电后寄存器回默认值。
 *        LIS3DH：WHO_AM_I(0Fh) = 33h，1Eh 是 CTRL_REG0（默认 10h），FIFO_SRC 恒为空（20h）；Table 31 数据率 1–400 Hz、低功耗 1.6 kHz、1001 为 1.344 kHz / 低功耗 5.376 kHz；
 *        低功耗 8 位 / 普通 10 位 / 高分辨率 12 位（Table 4），LPen 与 HR 同为 1 不允许；BOOT 在 5 ms 引导时间后自清。
 *        LIS3DH / LIS2DH12 四线 SPI（§6.2）：模式 0/3，头字节 bit7 = R/W（1 读），bit6 = M/S（1 自增），bits[5:0] = 6 位地址，SIM(CTRL_REG4 bit0) = 1 时不驱动 MISO。
 *        SC7A20：WHO_AM_I(0Fh) = 11h；SDO 悬空或接高（内部上拉）为 0x19，接低为 0x18，默认 0x19；1Eh 是 NVM_WR（默认 00h），USER_CAL(13h–1Ah) 与 OUT_TEMP 不建模（读 0、写忽略）；
 *        数据率表 1–400 Hz、低功耗 1.6 kHz、1001 为普通 1.25 kHz / 低功耗 5 kHz；手册只给出 HR 模式的灵敏度 1/2/4/8 mg/digit（±2/4/8/16 g，12 位有效数据），
 *        普通与低功耗模式的分辨率与灵敏度手册未给出，LPen 与 HR 同为 1 手册未定义，这三种组合本模型都不出数据。手册没有给 BOOT 的引导时间与自清，BOOT 位按普通读写位保存。
 *        TEMP_CFG(1Fh)、ACT_THS/ACT_DURATION(3Eh/3Fh) 手册默认值未给出数值，本模型上电为 00h；STATUS_REG 手册类型标 rw 但只定义了置位含义，写入忽略，清除沿用上面的读 xH 规则；FIFO_SRC 位定义手册未给出，读 0。
 *        同系列 SC7A20H 的 HR 位移到 1Fh（另有 OSR 降频），23h 第 3 位改为数字低通，数据率表也不同，不是本表的一行，未建模。
 *        set 改三轴加速度（g），取值与参数同一规格，非法值按用法错误失败。
 *        不建模：辅助 ADC 与温度传感器（读 0）、FIFO、高通滤波、自检、中断/单击/活动引擎与 INT 引脚、模式切换的建立时间（数据立即稳定）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { address, num, inputs, observe } from '../define.mjs';

const CTRL_REG1 = 0x20;
const CTRL_REG4 = 0x23;
const CTRL_REG5 = 0x24;
const STATUS_REG = 0x27;
const OUT_X_L = 0x28;
const OUT_Z_H = 0x2d;
const AXES = ['x', 'y', 'z'];
const FULL_SCALE = [2, 4, 8, 16];

/* 1Fh..3Fh 的读写寄存器两颗芯片同址（LIS3DH Table 21，SC7A20 第 11 节）：CTRL_REG1 07h，其余 00h（SC7A20 的 1Fh、3Eh、3Fh 手册没给数值，取 00h）。表外地址（保留、只读、输出）写入一律忽略 */
const SHARED_RW = {
  0x1f: 0x00, 0x20: 0x07, 0x21: 0x00, 0x22: 0x00, 0x23: 0x00, 0x24: 0x00, 0x25: 0x00, 0x26: 0x00, 0x2e: 0x00,
  0x30: 0x00, 0x32: 0x00, 0x33: 0x00, 0x34: 0x00, 0x36: 0x00, 0x37: 0x00, 0x38: 0x00, 0x3a: 0x00, 0x3b: 0x00, 0x3c: 0x00, 0x3d: 0x00, 0x3e: 0x00, 0x3f: 0x00,
};

/* 型号差异是数据。
   defaults：读写寄存器与上电值；fixed：只读寄存器里给出固定内容的（其余只读寄存器读 0）。
   modes：模式 → 位数与 So（按 FS = ±2/4/8/16 g，mg/digit）；modeSelect[LPen][HR] → 模式名，modes 里没有的模式不出数据。
   odrHz：ODR[3:0] → [LPen = 0 Hz, LPen = 1 Hz]；0 = 掉电，null = 表中没有这一组合。
   bleModes：BLE 生效的模式（null = 不限）；bootUs：BOOT 自清前的引导时间（null = 手册未给，按普通位保存） */
const CHIPS = {
  lis3dh: {
    address: { def: 0x18, hint: '0x18 (SA0 low) | 0x19 (SA0 high)' },
    defaults: { ...SHARED_RW, 0x1e: 0x10 },
    fixed: { 0x0f: 0x33, 0x2f: 0x20 },
    modes: {
      'low-power': { bits: 8, so: [16, 32, 64, 192] },
      normal: { bits: 10, so: [4, 8, 16, 48] },
      'high-resolution': { bits: 12, so: [1, 2, 4, 12] },
    },
    modeSelect: [['normal', 'high-resolution'], ['low-power', 'not-allowed']],
    odrHz: [[0, 0], [1, 1], [10, 10], [25, 25], [50, 50], [100, 100], [200, 200], [400, 400], [null, 1600], [1344, 5376]],
    bleModes: ['high-resolution'],
    bootUs: 5000,
  },
  sc7a20: {
    address: { def: 0x19, hint: '0x19 (SDO floating/high) | 0x18 (SDO low)' },
    defaults: { ...SHARED_RW, 0x1e: 0x00 },
    fixed: { 0x0f: 0x11 },
    modes: { 'high-resolution': { bits: 12, so: [1, 2, 4, 8] } },
    modeSelect: [['normal', 'high-resolution'], ['low-power', 'undocumented']],
    odrHz: [[0, 0], [1, 1], [10, 10], [25, 25], [50, 50], [100, 100], [200, 200], [400, 400], [null, 1600], [1250, 5000]],
    bleModes: null,
    bootUs: null,
  },
};

for (const c of Object.values(CHIPS)) {
  const wm = new Uint8Array(0x80);
  for (const reg of Object.keys(c.defaults)) wm[Number(reg)] = 1;
  c.writableMask = wm;
  const fm = new Int16Array(0x80).fill(-1);
  for (const [reg, val] of Object.entries(c.fixed)) fm[Number(reg)] = val;
  c.fixedRegs = fm;
}

const toCode = (g, so, bits) => {
  const max = 2 ** (bits - 1);
  return Math.min(max - 1, Math.max(-max, Math.round((g * 1000) / so)));
};
const signed16 = (word) => (word & 0x8000 ? word - 0x10000 : word);

const AXES_PARAMS = { x: num(-100, 100, 0), y: num(-100, 100, 0), z: num(-100, 100, 1) };
const AXES_SET_PARAMS = inputs(AXES_PARAMS, Object.fromEntries(AXES.map((axis) => [axis, ['g', `Acceleration along ${axis.toUpperCase()}.`]])));

function createAccelCore(io, type, chip, { trackUnmodeled = false } = {}) {
  const accel = { x: io.params.x, y: io.params.y, z: io.params.z };
  const regs = new Uint8Array(0x80);
  const writableMask = chip.writableMask;
  const fixedRegs = chip.fixedRegs;
  const out = [0, 0, 0]; const latest = [0, 0, 0]; const half = [null, null, null];
  let status = 0; let current = null; let timer = null; let bootTimer = null; let anchorUs = 0; let ticks = 0;
  let samples = 0; let reads = 0; let unmodeled = 0;
  let sampleDirty = true; let cachedX = 0; let cachedY = 0; let cachedZ = 0; let cachedModeSpec = null;

  const settings = () => {
    const ctrl1 = regs[CTRL_REG1]; const ctrl4 = regs[CTRL_REG4];
    const lowPower = (ctrl1 >> 3) & 1;
    const mode = chip.modeSelect[lowPower][(ctrl4 >> 3) & 1];
    const code = ctrl1 >> 4;
    const odr = code === 0 ? 0 : (chip.modes[mode] ? chip.odrHz[code]?.[lowPower] ?? null : null);
    const swap = Boolean(ctrl4 & 0x40) && (chip.bleModes === null || chip.bleModes.includes(mode));
    return { mode, odr, fs: (ctrl4 >> 4) & 3, axes: ctrl1 & 7, bdu: Boolean(ctrl4 & 0x80), swap };
  };
  let cfg = settings();

  /* 一组转换：未使能轴为 0；BDU 冻结中的一对只更新 latest；加速度与配置未变时复用缓存码 */
  const convert = () => {
    const s = cfg;
    const axes = s.axes;
    if (!axes || !cachedModeSpec) return;
    if (sampleDirty) {
      const { bits, so } = cachedModeSpec;
      const shift = 16 - bits;
      const scale = so[s.fs];
      cachedX = (axes & 1) ? (toCode(accel.x, scale, bits) << shift) & 0xffff : 0;
      cachedY = (axes & 2) ? (toCode(accel.y, scale, bits) << shift) & 0xffff : 0;
      cachedZ = (axes & 4) ? (toCode(accel.z, scale, bits) << shift) & 0xffff : 0;
      sampleDirty = false;
    }
    const bdu = s.bdu;
    latest[0] = cachedX;
    if (!(bdu && half[0] !== null)) out[0] = cachedX;
    if (axes & 1) { if (status & 1) status |= 0x10; status |= 1; }
    latest[1] = cachedY;
    if (!(bdu && half[1] !== null)) out[1] = cachedY;
    if (axes & 2) { if (status & 2) status |= 0x20; status |= 2; }
    latest[2] = cachedZ;
    if (!(bdu && half[2] !== null)) out[2] = cachedZ;
    if (axes & 4) { if (status & 4) status |= 0x40; status |= 4; }
    if (status & 0x08) status |= 0x80;
    status |= 0x08;
    samples++;
  };

  const cancel = () => { timer?.(); bootTimer?.(); timer = null; bootTimer = null; };
  /* 数据落在以进入该数据率时刻为原点的周期网格上，绝对时刻排程不累积漂移 */
  const schedule = (periodUs) => {
    ticks++;
    timer = io.after(Math.max(0, anchorUs + ticks * periodUs - io.nowUs()), () => { convert(); schedule(periodUs); });
  };
  const retime = () => {
    const s = cfg = settings();
    cachedModeSpec = chip.modes[s.mode] ?? null;
    sampleDirty = true;
    const key = { mode: s.mode, odr: s.odr, range: FULL_SCALE[s.fs] };
    const rateChanged = s.odr !== current?.odr;
    if (current && (key.mode !== current.mode || key.range !== current.range || rateChanged)) io.emit('config', key);
    current = key;
    if (!rateChanged) return;
    timer?.(); timer = null;
    if (!s.odr) return;
    anchorUs = io.nowUs(); ticks = 0;
    schedule(1e6 / s.odr);
  };

  const reset = () => {
    cancel();
    regs.fill(0);
    for (const [reg, value] of Object.entries(chip.defaults)) regs[reg] = value;
    out.fill(0); latest.fill(0); half.fill(null);
    status = 0; current = null;
    retime();
  };

  const store = (reg, value) => {
    if (!writableMask[reg]) return;
    regs[reg] = value;
    if (reg === CTRL_REG5 && value & 0x80 && chip.bootUs !== null && !bootTimer) bootTimer = io.after(chip.bootUs, () => { bootTimer = null; regs[CTRL_REG5] &= 0x7f; });
    if (reg === CTRL_REG4 && !(value & 0x80)) for (let i = 0; i < 3; i++) { half[i] = null; out[i] = latest[i]; }
    if (reg === CTRL_REG1 || reg === CTRL_REG4) retime();
  };

  const rawOut = () => ({ x: signed16(out[0]), y: signed16(out[1]), z: signed16(out[2]) });
  const peekOut = (reg) => {
    const i = (reg - OUT_X_L) >> 1; const high = reg & 1;
    return (high ^ Number(cfg.swap)) ? out[i] >> 8 : out[i] & 0xff;
  };
  /* 读 xH（29h/2Bh/2Dh）清该轴 DA/OR；使能轴全部读过清 ZYXDA/ZYXOR。BDU 下读另一半时这一对换成最新数据 */
  const readOut = (reg) => {
    const s = cfg;
    const i = (reg - OUT_X_L) >> 1; const high = reg & 1;
    const byte = (high ^ Number(s.swap)) ? out[i] >> 8 : out[i] & 0xff;
    if (s.bdu) {
      if (half[i] === null) half[i] = high;
      else if (half[i] !== high) { half[i] = null; out[i] = latest[i]; }
    }
    if (high) {
      status &= ~(0x11 << i);
      if (status & 0x08 && !(status & s.axes & 7)) {
        status &= ~0x88; reads++;
        io.emit('read', { raw: rawOut(), reads });
      }
    }
    return byte;
  };
  const peekRegister = (reg) => {
    if (reg === STATUS_REG) return status;
    if (reg >= OUT_X_L && reg <= OUT_Z_H) return peekOut(reg);
    const fx = fixedRegs[reg];
    return fx >= 0 ? fx : regs[reg];
  };
  const readRegister = (reg) => {
    if (reg === STATUS_REG) return status;
    if (reg >= OUT_X_L && reg <= OUT_Z_H) return readOut(reg);
    const fx = fixedRegs[reg];
    return fx >= 0 ? fx : regs[reg];
  };
  const report = (reason, detail = {}) => { unmodeled++; io.emit('unmodeled', { reason, ...detail }); };

  /* set 与参数同一规格：先全部校验再生效，NaN 与越界值进不了数据 */
  const acceleration = (axis, raw) => {
    const spec = AXES_PARAMS[axis];
    const value = spec.parse(raw);
    if (!spec.check(value)) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (${type}): set ${axis} = ${JSON.stringify(raw)} is invalid (${spec.hint} g)`, { exit: EXIT.USAGE });
    return value;
  };
  reset();

  return {
    regs, store, readRegister, peekRegister, reset, cancel, report,
    device: {
      state: () => ({ ...accel, mode: current.mode, odr: current.odr, range: current.range, raw: rawOut(), status, samples, reads, ...(trackUnmodeled ? { unmodeled } : {}) }),
      power: (on) => { if (on) reset(); else cancel(); },
      actions: { set: (a) => { Object.assign(accel, Object.fromEntries(AXES.filter((axis) => a[axis] !== undefined).map((axis) => [axis, acceleration(axis, a[axis])]))); sampleDirty = true; } },
    },
  };
}

function accelerometer(type, chip) {
  const params = {
    address: { ...address(chip.address.def), check: (v) => v === 0x18 || v === 0x19, hint: chip.address.hint },
    ...AXES_PARAMS,
  };
  return {
    type, needs: ['i2c'], pins: ['sda', 'scl'], actions: ['set'], params,
    observations: observe({ number: 'x y z odr range status samples reads', string: 'mode', object: 'raw' }, { x: 'g', y: 'g', z: 'g', odr: 'Hz', range: 'g' }),
    setParams: AXES_SET_PARAMS,
    create(io) {
      const core = createAccelCore(io, type, chip);
      let pointer = 0; let increment = false; let expectSub = true;
      const advance = () => { if (increment) pointer = (pointer + 1) & 0x7f; };
      io.i2c(io.params.address, {
        begin: (write) => { if (write) expectSub = true; },
        write(byte) {
          if (expectSub) { pointer = byte & 0x7f; increment = Boolean(byte & 0x80); expectSub = false; return true; }
          core.store(pointer, byte); advance();
          return true;
        },
        read() { const byte = core.readRegister(pointer); advance(); return byte; },
      });
      const origPower = core.device.power;
      return {
        ...core.device,
        power(on) { pointer = 0; increment = false; expectSub = true; origPower(on); },
      };
    },
  };
}

function accelerometerSpi(type, chip, chips) {
  return {
    type, chips, needs: ['spi'], pins: ['mosi', 'sck', 'cs'], optionalPins: ['miso'], actions: ['set'],
    params: { ...AXES_PARAMS },
    observations: observe({ number: 'x y z odr range status samples reads unmodeled', string: 'mode', object: 'raw' }, { x: 'g', y: 'g', z: 'g', odr: 'Hz', range: 'g' }),
    setParams: AXES_SET_PARAMS,
    create(io) {
      const core = createAccelCore(io, type, chip, { trackUnmodeled: true });
      let selected = false; let expectHdr = true; let reading = false; let increment = false; let pointer = 0; let lost = false;
      const misoDriven = () => (core.regs[CTRL_REG4] & 0x01) === 0;
      const advance = () => { if (increment) pointer = (pointer + 1) & 0x3f; };
      io.spi({
        clock: { cpol: 'auto', cpha: 'cpol' },
        select(on) { selected = on; expectHdr = true; reading = false; increment = false; lost = false; },
        next() { return selected && !lost && !expectHdr && reading && misoDriven() ? core.peekRegister(pointer) : undefined; },
        byte(b, mode) {
          if (!selected || lost) return undefined;
          if (mode !== null && mode !== 0 && mode !== 3) { lost = true; core.report(`SPI mode ${mode}; LIS3DH requires mode 0 or 3`, { mode }); return undefined; }
          if (b === null && (expectHdr || !reading)) { lost = true; core.report('no data on MOSI for LIS3DH SPI header or write'); return undefined; }
          if (expectHdr) {
            reading = (b & 0x80) !== 0;
            increment = (b & 0x40) !== 0;
            pointer = b & 0x3f;
            expectHdr = false;
            return undefined;
          }
          if (reading) {
            const v = core.readRegister(pointer);
            advance();
            return misoDriven() ? v : undefined;
          }
          core.store(pointer, b);
          advance();
          return undefined;
        },
      });
      const origPower = core.device.power;
      return {
        ...core.device,
        power(on) { if (!on) { selected = false; expectHdr = true; reading = false; increment = false; lost = false; } origPower(on); },
      };
    },
  };
}

export const lis3dh = accelerometer('lis3dh', CHIPS.lis3dh);
export const sc7a20 = accelerometer('sc7a20', CHIPS.sc7a20);
export const lis3dhSpi = accelerometerSpi('lis3dh-spi', CHIPS.lis3dh, ['LIS3DH', 'LIS2DH12']);
