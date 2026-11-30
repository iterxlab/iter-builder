/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 mpl3115a2 描述文件（NXP/Freescale MPL3115A2 气压计/高度计，I2C），由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的寄存器指针型气压计；依据 Freescale《MPL3115A2 I2C Precision Altimeter》Rev 3.0（12/2013）：
 *        地址固定 0x60（I2C Addressing 节、6.9.1 节）；寄存器表与复位值见表 9（WHO_AM_I 0xC4、BAR_IN 0xC5E7 = 101326 Pa / 2，其余 0）。
 *        数据（7.1.3 节）：气压模式 OUT_P 为 Q18.2 无符号 20 位帕斯卡、高度模式为 Q16.4 补码 20 位米，左对齐在 OUT_P_MSB..LSB 的 bit23..4；OUT_T 为 Q8.4 补码 12 位，左对齐在 16 位。
 *        高度（5.3 节）：h = 44330.77 × (1 − (p / p0)^0.1902632) + OFF_H，p0 = BAR_IN × 2 Pa（7.8 节，缺省 101326 Pa）。
 *        偏移（7.18 节）：OFF_P 4 Pa/LSB、OFF_T 0.0625 °C/LSB、OFF_H 1 m/LSB，均为 8 位补码。
 *        CTRL_REG1（表 57、58）：SBYB = 1 进入 ACTIVE，按 CTRL_REG2 ST 每 2^ST 秒采一次（表 61）；STANDBY 下 OST = 1 做一次测量，完成后自动清 OST 回到 STANDBY；
 *        ACTIVE 下 OST 置 1 立即测一次、OST 不自清；RST = 1 软复位全部寄存器、读 0；除 SBYB/OST/RST 外的位与 CTRL_REG2..5 只能在 STANDBY 改（表 9 注 4）。
 *        测量时间：表 59 按过采样 OS 给出的“数据之间最短时间”6/10/18/34/66/130/258/512 ms（手册没有别的转换时间），作为一次测量的完成时间。
 *        DR_STATUS（表 12、13，F_MODE = 0 时 0x00 是它的别名，表 11）：PDR/POW 需 PDEFE、TDR/TOW 需 TDEFE、PTDR/PTOW 需 DREM（PT_DATA_CFG，表 38）；
 *        读 OUT_P_MSB 清 PDR/POW/PTDR/PTOW，读 OUT_T_MSB 清 TDR/TOW/PTDR/PTOW；上一组没读又来新数据置对应的 OW 位。STANDBY → ACTIVE 复位数据与状态（表 9 注 2）。
 *        SYSMOD（表 34）：ACTIVE 读 1；STANDBY 下的 OST 测量期间按 OST 描述“进入 ACTIVE”同样读 1。
 *        指针：0x00..0x05 顺序读出状态 + 20 位气压 + 12 位温度（7.1.3.1 节）。
 *        数据手册没写的按最少假设：码值四舍五入；OFF_P 加在气压上、高度由加了偏移的气压算出；DREM 的“状态变化”按位表“新数据即置位”理解；上电与软复位立即完成（手册没给时间）；
 *        ACTIVE 下首个采样在 SBYB 置 1 后经表 59 时间完成，之后每 2^ST 秒一个；进入 STANDBY 时进行中的测量作废。
 *        不建模（计 unmodeled）：RAW 输出（CTRL_REG1 RAW）、FIFO（F_SETUP F_MODE ≠ 0）、中断（CTRL_REG4 ≠ 0，INT_SOURCE 读 0）；
 *        表外的 0x06..0x0B（DR_STATUS 本址与差值寄存器）、0x0E（F_DATA）、0x10（TIME_DLY）、0x1C..0x25（最小/最大值）不映射，访问计 unmodeled
 *        ——表 9 的自增在 0x05 后回到 0x00、0x0B 后回到 0x06，引擎的指针回绕是全局的表达不了，0x06 起不映射使越过 0x05 的连读如实计 unmodeled。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const bit = (reg, mask) => [`r.${reg}`, ['and', mask], ['ne', 0]];
const STANDBY = ['r.ctrl1', ['and', 0x01], ['eq', 0]];
/* 7.18 节：OFF_P 4 Pa/LSB；5.3 节高度公式，p0 = BAR_IN × 2 Pa */
const PRESSURE = ['q.pressure', ['add', ['r.offP', ['signed', 8], ['mul', 4]]]];
const P0 = ['r.barMsb', ['shl', 8], ['or', 'r.barLsb'], ['mul', 2]];
const PCODE = [PRESSURE, ['mul', 4], ['round'], ['clamp', 0, 0xfffff]];
const HCODE = [PRESSURE, ['div', P0], ['pow', 0.1902632], ['mul', -1], ['add', 1], ['mul', 44330.77], ['add', ['r.offH', ['signed', 8]]],
  ['mul', 16], ['round'], ['clamp', -524288, 524287], ['twos', 20]];
const OUT_P = [bit('ctrl1', 0x80), ['if', HCODE, PCODE], ['shl', 4]];
const OUT_T = ['q.temperature', ['add', ['r.offT', ['signed', 8], ['mul', 0.0625]]], ['mul', 16], ['round'], ['clamp', -2048, 2047], ['twos', 12], ['shl', 4]];
/* 表 59：OS = 0..7 的最短采样间隔 */
const TIME = ['r.ctrl1', ['shr', 3], ['and', 7], ['table', { lit: [6000, 10000, 18000, 34000, 66000, 130000, 258000, 512000] }]];

/* 一次测量完成：OW 位先看上一组是否读过，再置 DR 位、装数据（表 13、38） */
const flag = (enable, dr, ow) => ({ if: enable, then: [{ if: `r.${dr}`, then: [{ reg: ow, set: 1 }] }, { reg: dr, set: 1 }] });
const SAMPLE = [
  flag(bit('ptcfg', 0x02), 'pdr', 'pow'),
  flag(bit('ptcfg', 0x01), 'tdr', 'tow'),
  flag(['r.ptcfg', ['and', 0x04], ['ne', 0], ['if', ['r.ptcfg', ['and', 0x03], ['ne', 0]], false]], 'ptdr', 'ptow'),
  { reg: 'outP', set: 'f.p' }, { reg: 'outT', set: 'f.t' },
];
const DR_STATUS = ['r.ptow', ['shl', 7], ['or', ['r.pow', ['shl', 6]]], ['or', ['r.tow', ['shl', 5]]], ['or', ['r.ptdr', ['shl', 3]]], ['or', ['r.pdr', ['shl', 2]]], ['or', ['r.tdr', ['shl', 1]]]];
const clear = (...regs) => regs.map((reg) => ({ reg, set: 0 }));
const DATA_RESET = [...clear('outP', 'outT', 'pdr', 'tdr', 'ptdr', 'pow', 'tow', 'ptow')];

/* ACTIVE 的自动采集：ST = 0..15 → 每 2^ST 秒（表 61）；周期运行器的周期是常数，按 ST 各一个程序 */
const ST = ['r.ctrl2', ['and', 0x0f]];
const ACTIVE_PROGRAMS = Object.fromEntries(Array.from({ length: 16 }, (_, k) => [`active${k}`,
  { start: 'acq', measure: 'sample', repeat: 'periodic', periodUs: 2 ** k * 1e6, done: SAMPLE }]));
const START_ACTIVE = Array.from({ length: 16 }, (_, k) => ({ if: [ST, ['eq', k]], then: [{ program: `active${k}` }] }));

/* CTRL_REG1 写入：RST 软复位；ACTIVE 时只有 SBYB/OST 能改；SBYB 与 OST 的上升沿启动测量 */
const WAS = (mask) => ['r.prev', ['and', mask], ['ne', 0]];
const NOW = (mask) => ['r.ctrl1', ['and', mask], ['ne', 0]];
const CTRL1_WRITE = [
  {
    if: ['v', ['and', 0x04], ['ne', 0]],
    then: [{ reset: true }],
    else: [
      { reg: 'prev', set: 'r.ctrl1' },
      { reg: 'ctrl1', set: [WAS(0x01), ['if', ['r.prev', ['and', 0xf8], ['or', ['v', ['and', 0x03]]]], ['v', ['and', 0xfb]]]] },
      { if: NOW(0x40), then: [{ unmodeled: 'RAW output mode (CTRL_REG1 RAW) is not modeled' }] },
      { if: [WAS(0x01), ['if', false, NOW(0x01)]], then: [...DATA_RESET, ...START_ACTIVE] },
      { if: [WAS(0x01), ['if', [NOW(0x01), ['not']], false]], then: [{ stop: 'acq' }, { stop: 'ost' }] },
      { if: [WAS(0x02), ['if', false, NOW(0x02)]], then: [{ if: NOW(0x01), then: [{ program: 'oneShotActive' }], else: [{ program: 'oneShot' }] }] },
    ],
  },
];

const byteReg = (at, register, extra = {}) => ({ at, register, ...extra });

export default {
  type: 'mpl3115a2',
  title: 'NXP (Freescale) MPL3115A2 barometer / altimeter (I2C)',
  chips: ['MPL3115A2'],
  datasheet: [{
    name: 'Freescale MPL3115A2 I2C Precision Altimeter Data Sheet', version: 'Rev 3.0, 12/2013',
    url: 'https://cdn-shop.adafruit.com/datasheets/1893_datasheet.pdf',
    sections: ['I2C Addressing and 6.9.1 (address 0x60, repeated start reads)', '5.3 (altitude equation)', 'Table 9 (register map, reset values, notes 1-4)',
      'Tables 11-13 (STATUS alias, DR_STATUS)', '7.1.3 (OUT_P Q18.2 / Q16.4, OUT_T Q8.4)', '7.1.3.1 (0x00..0x05 auto-increment)', 'Table 24 (WHO_AM_I 0xC4)',
      'Tables 33-34 (SYSMOD)', 'Tables 37-38 (PT_DATA_CFG)', '7.8 (BAR_IN, 2 Pa units, default 101326 Pa)', 'Tables 57-59 (CTRL_REG1, OST, RST, oversample times)',
      'Tables 60-61 (CTRL_REG2 ST)', '7.18 (OFF_P / OFF_T / OFF_H)', 'Table 2 (operational range 20..110 kPa, -40..85 °C)'],
  }],
  address: { default: 0x60, allowed: [0x60], hint: '0x60 (fixed)' },
  quantities: {
    pressure: { min: 20000, max: 110000, default: 101325, unit: 'Pa', description: 'Absolute pressure at the sensor (operational range).' },
    temperature: { min: -40, max: 85, default: 25, unit: '°C', description: 'Temperature at the sensor.' },
  },
  registers: {
    ctrl1: { reset: 0 }, ctrl2: { reset: 0 }, ctrl3: { reset: 0 }, ctrl4: { reset: 0 }, ctrl5: { reset: 0 }, prev: { reset: 0 },
    ptcfg: { reset: 0 }, fsetup: { reset: 0 }, whoami: { reset: 0xc4 }, fstatus: { reset: 0 }, intSource: { reset: 0 },
    barMsb: { reset: 0xc5 }, barLsb: { reset: 0xe7 }, pTgtMsb: { reset: 0 }, pTgtLsb: { reset: 0 }, tTgt: { reset: 0 }, pWndMsb: { reset: 0 }, pWndLsb: { reset: 0 }, tWnd: { reset: 0 },
    offP: { reset: 0 }, offT: { reset: 0 }, offH: { reset: 0 },
    outP: { reset: 0 }, outT: { reset: 0 }, pdr: { reset: 0 }, tdr: { reset: 0 }, ptdr: { reset: 0 }, pow: { reset: 0 }, tow: { reset: 0 }, ptow: { reset: 0 },
  },
  measurements: { sample: { timeUs: TIME, sample: 'end', fields: { p: OUT_P, t: OUT_T } } },
  programs: {
    ...ACTIVE_PROGRAMS,
    oneShot: { start: 'ost', measure: 'sample', repeat: 'once', done: [...SAMPLE, { reg: 'ctrl1', set: ['r.ctrl1', ['and', 0xfd]] }] },
    oneShotActive: { start: 'ost', measure: 'sample', repeat: 'once', done: SAMPLE },
  },
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next' },
  map: [
    byteReg(0x00, 'ptdr', { access: 'r', read: DR_STATUS }),
    byteReg(0x01, 'outP', { access: 'r', read: ['r.outP', ['shr', 16], ['and', 0xff]], onRead: clear('pdr', 'pow', 'ptdr', 'ptow') }),
    byteReg(0x02, 'outP', { access: 'r', read: ['r.outP', ['shr', 8], ['and', 0xff]] }),
    byteReg(0x03, 'outP', { access: 'r', read: ['r.outP', ['and', 0xf0]] }),
    byteReg(0x04, 'outT', { access: 'r', read: ['r.outT', ['shr', 8], ['and', 0xff]], onRead: clear('tdr', 'tow', 'ptdr', 'ptow') }),
    byteReg(0x05, 'outT', { access: 'r', read: ['r.outT', ['and', 0xf0]] }),
    byteReg(0x0c, 'whoami', { access: 'r' }),
    byteReg(0x0d, 'fstatus', { access: 'r' }),
    byteReg(0x0f, 'fsetup', { onWrite: [{ if: ['r.fsetup', ['and', 0xc0], ['ne', 0]], then: [{ unmodeled: 'FIFO (F_SETUP F_MODE != 0) is not modeled' }] }] }),
    byteReg(0x11, 'ctrl1', { access: 'r', read: [STANDBY, ['if', ['run.ost', ['if', 1, 0]], 1]] }),
    byteReg(0x12, 'intSource', { access: 'r' }),
    byteReg(0x13, 'ptcfg', { writable: 0x07 }),
    byteReg(0x14, 'barMsb'), byteReg(0x15, 'barLsb'),
    byteReg(0x16, 'pTgtMsb'), byteReg(0x17, 'pTgtLsb'), byteReg(0x18, 'tTgt'), byteReg(0x19, 'pWndMsb'), byteReg(0x1a, 'pWndLsb'), byteReg(0x1b, 'tWnd'),
    byteReg(0x26, 'ctrl1', { writable: 0, read: ['r.ctrl1', ['and', 0xfb]], onWrite: CTRL1_WRITE }),
    byteReg(0x27, 'ctrl2', { writable: 0x3f, writeWhen: STANDBY }),
    byteReg(0x28, 'ctrl3', { writable: 0x33, writeWhen: STANDBY }),
    byteReg(0x29, 'ctrl4', { writeWhen: STANDBY, onWrite: [{ if: ['r.ctrl4', ['ne', 0]], then: [{ unmodeled: 'interrupt engine (CTRL_REG4 enables) is not modeled' }] }] }),
    byteReg(0x2a, 'ctrl5', { writeWhen: STANDBY }),
    byteReg(0x2b, 'offP'), byteReg(0x2c, 'offT'), byteReg(0x2d, 'offH'),
  ],
  state: {
    pressure: 'q.pressure', temperature: 'q.temperature', altimeter: bit('ctrl1', 0x80), active: [STANDBY, ['not']], measuring: ['run.ost', ['if', true, 'run.acq']],
    outP: 'r.outP', outT: 'r.outT', drStatus: DR_STATUS, ctrl1: 'r.ctrl1', seaLevelPa: P0,
    measurements: 'c.measurements', writes: 'c.writes', ignored: 'c.ignored', unmodeled: 'c.unmodeled',
  },
};
