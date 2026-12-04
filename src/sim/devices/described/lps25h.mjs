/**
 * [INPUT]: ./engine.mjs 的 describedSpiDevice；两份描述文件均为可 JSON 序列化的纯数据。
 * [OUTPUT]: 对外提供 lps25h 描述文件（ST LPS25H 气压计，I2C），另导出 lps25hSpiDescriptor 与 lps25hSpi（四线 SPI，§5.3–5.3.3）。
 * [POS]: sim/devices/described 的寄存器指针型气压计，片上已补偿输出；依据 ST《LPS25H MEMS pressure sensor: 260-1260 hPa absolute digital output barometer》DocID023722 Rev 3（2014-01）：
 *        地址 101110 SA0 = 0x5C / 0x5D（5.2.1 节、表 10）；子地址低 7 位是寄存器、最高位为 1 时多字节读写自动递增（5.2.1 节），不置位则地址不变。
 *        寄存器与复位值（表 15、第 7 章）：WHO_AM_I 0xBD、RES_CONF 0x05，其余配置 0。
 *        数据（7.13–7.17 节、表 3）：Pout(hPa) = PRESS_OUT / 4096（24 位补码，等于测得气压减 REF_P，图 12）、T(°C) = 42.5 + TEMP_OUT / 480（16 位补码）；
 *        气压超出工作范围 260..1260 hPa 时截断（7.13 节），故 set 的范围即工作范围；PRESS_OUT 缺省 760 hPa（7.13 节写作 0x2F800，760 × 4096 = 0x2F8000，按 760 hPa 取值）。
 *        CTRL_REG1（7.6 节、表 18）：PD = 1 开机；ODR 000 单次、001 1 Hz、010 7 Hz、011 12.5 Hz、100 25 Hz，101..111 保留；BDU、DIFF_EN、RESET_AZ、SIM。
 *        CTRL_REG2（7.7 节）：SWRESET 软复位回到上电配置、自清；ONE_SHOT 在 ODR = 000 时启动一次测量，完成后自清、数据与 STATUS_REG 更新。
 *        STATUS_REG（7.12 节）：新样本置 P_DA/T_DA，读 PRESS_OUT_H 清 P_DA/P_OR、读 TEMP_OUT_H 清 T_DA/T_OR；上一个 DA 没清又来新样本置 OR。
 *        数据手册没写的按最少假设：码值四舍五入；连续模式首个样本在 PD 置 1（或 ODR 改变）后一个 ODR 周期完成，之后每周期一个；
 *        7.7 节正文说 SWRESET 与 BOOT 同时为 1 才复位，位表只写“1: software reset”，这里按位表 SWRESET 即复位（Adafruit LPS2X 只写 SWRESET）；
 *        TEMP_OUT 在第一次转换前的值手册没给，读它计 unmodeled。
 *        不建模（计 unmodeled）：单次测量的转换时间（手册没给，结果立即给出并计数）、BOOT、BDU = 1 的锁存、差分/阈值中断（DIFF_EN、INTERRUPT_CFG、CTRL_REG3/4 非 0）、
 *        AUTO_ZERO 与 RESET_AZ、RPDS 非 0、FIFO（FIFO_EN、FIFO_CTRL）、保留的 ODR 101..111；表外与保留地址不映射，访问计 unmodeled。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { describedSpiDevice } from './engine.mjs';

const ODR = ['r.ctrl1', ['shr', 4], ['and', 7]];
const ACTIVE = ['r.ctrl1', ['and', 0x80], ['ne', 0]];
/* 表 18：ODR 码 1..4 的周期（µs） */
const PERIOD_US = [0, 1e6, 1e6 / 7, 1e6 / 12.5, 1e6 / 25];
const REF = ['r.refH', ['shl', 16], ['or', ['r.refL', ['shl', 8]]], ['or', 'r.refXl'], ['signed', 24]];
const PRESS = ['q.pressure', ['mul', 4096], ['round'], ['sub', REF], ['clamp', -8388608, 8388607], ['twos', 24]];
const TEMP = ['q.temperature', ['sub', 42.5], ['mul', 480], ['round'], ['clamp', -32768, 32767], ['twos', 16]];

const SAMPLE = [
  { if: 'r.pda', then: [{ reg: 'por', set: 1 }] }, { if: 'r.tda', then: [{ reg: 'tor', set: 1 }] },
  { reg: 'pda', set: 1 }, { reg: 'tda', set: 1 }, { reg: 'press', set: 'f.p' }, { reg: 'temp', set: 'f.t' }, { reg: 'fresh', set: 0 },
];
const CONTINUOUS = Object.fromEntries([1, 2, 3, 4].map((k) => [`odr${k}`, { start: 'conv', measure: 'sample', repeat: 'periodic', periodUs: PERIOD_US[k], done: SAMPLE }]));
/* 开机或改 ODR 后：按 ODR 启动连续测量，单次模式与关机停下 */
const RESTART = [
  { stop: 'conv' },
  { if: ACTIVE, then: [
    ...[1, 2, 3, 4].map((k) => ({ if: [ODR, ['eq', k]], then: [{ program: `odr${k}` }] })),
    { if: [ODR, ['ge', 5]], then: [{ unmodeled: 'reserved ODR setting (Table 18)' }] },
  ] },
];
const nonzero = (reg, reason) => ({ if: [`r.${reg}`, ['ne', 0]], then: [{ unmodeled: reason }] });

/* 子地址最高位 = 自动递增（5.2.1 节）：每个寄存器在 A 与 A | 0x80 各映射一次，写指针时记下是否递增 */
const regs = [
  [0x08, 'refXl'], [0x09, 'refL'], [0x0a, 'refH'],
  [0x0f, 'whoami', { access: 'r' }],
  [0x10, 'resConf', { writable: 0x0f }],
  [0x20, 'ctrl1', {
    onWrite: [
      { if: ['r.ctrl1', ['and', 0x04], ['ne', 0]], then: [{ unmodeled: 'BDU block data update is not modeled' }] },
      { if: ['r.ctrl1', ['and', 0x08], ['ne', 0]], then: [{ unmodeled: 'differential pressure interrupt circuit (DIFF_EN) is not modeled' }] },
      { if: ['r.ctrl1', ['and', 0x02], ['ne', 0]], then: [{ unmodeled: 'RESET_AZ is not modeled' }, { reg: 'ctrl1', set: ['r.ctrl1', ['andNot', 0x02]] }] },
      { if: ['v', ['xor', 'r.prevCtrl1'], ['and', 0xf0], ['ne', 0]], then: RESTART },
      { reg: 'prevCtrl1', set: 'r.ctrl1' },
    ],
  }],
  [0x21, 'ctrl2', {
    writable: 0x7f,
    onWrite: [
      { if: ['v', ['and', 0x04], ['ne', 0]], then: [{ reset: true }] },
      { if: ['v', ['and', 0x80], ['ne', 0]], then: [{ unmodeled: 'BOOT (trimming reload) is not modeled' }] },
      { if: ['r.ctrl2', ['and', 0x70], ['ne', 0]], then: [{ unmodeled: 'FIFO is not modeled' }] },
      { if: ['r.ctrl2', ['and', 0x02], ['ne', 0]], then: [{ unmodeled: 'AUTO_ZERO is not modeled' }] },
      { if: ['r.ctrl2', ['and', 0x01], ['ne', 0], ['if', [ACTIVE, ['if', [ODR, ['eq', 0]], false]], false]], then: [
        { unmodeled: 'one-shot conversion time is not given by the datasheet' }, { program: 'oneShot' },
      ] },
    ],
  }],
  [0x22, 'ctrl3', { writable: 0xc3, onWrite: [nonzero('ctrl3', 'INT1 pin configuration (CTRL_REG3) is not modeled')] }],
  [0x23, 'ctrl4', { writable: 0x0f, onWrite: [nonzero('ctrl4', 'INT1 signal routing (CTRL_REG4) is not modeled')] }],
  [0x24, 'intCfg', { writable: 0x07, onWrite: [nonzero('intCfg', 'differential pressure interrupts are not modeled')] }],
  [0x25, 'intSource', { access: 'r' }],
  [0x27, 'pda', { access: 'r', read: ['r.por', ['shl', 5], ['or', ['r.tor', ['shl', 4]]], ['or', ['r.pda', ['shl', 1]]], ['or', 'r.tda']] }],
  [0x28, 'press', { access: 'r', read: ['r.press', ['and', 0xff]] }],
  [0x29, 'press', { access: 'r', read: ['r.press', ['shr', 8], ['and', 0xff]] }],
  [0x2a, 'press', { access: 'r', read: ['r.press', ['shr', 16], ['and', 0xff]], onRead: [{ reg: 'pda', set: 0 }, { reg: 'por', set: 0 }] }],
  [0x2b, 'temp', { access: 'r', read: ['r.temp', ['and', 0xff]], onRead: [{ if: 'r.fresh', then: [{ unmodeled: 'TEMP_OUT before the first conversion is not given by the datasheet' }] }] }],
  [0x2c, 'temp', { access: 'r', read: ['r.temp', ['shr', 8], ['and', 0xff]], onRead: [{ reg: 'tda', set: 0 }, { reg: 'tor', set: 0 }] }],
  [0x2e, 'fifoCtrl', { onWrite: [nonzero('fifoCtrl', 'FIFO is not modeled')] }],
  [0x2f, 'fifoStatus', { access: 'r' }],
  [0x30, 'thsL'], [0x31, 'thsH'],
  [0x39, 'rpdsL', { onWrite: [nonzero('rpdsL', 'RPDS pressure offset is not modeled')] }],
  [0x3a, 'rpdsH', { onWrite: [nonzero('rpdsH', 'RPDS pressure offset is not modeled')] }],
];
const map = regs.flatMap(([at, register, extra = {}]) => [false, true].map((inc) => ({
  at: inc ? at | 0x80 : at, register, ...extra, onPointer: [{ reg: 'inc', set: inc ? 1 : 0 }],
})));

const lps25h = {
  type: 'lps25h',
  title: 'ST LPS25H barometric pressure sensor (I2C)',
  chips: ['LPS25H'],
  datasheet: [{
    name: 'ST LPS25H MEMS pressure sensor: 260-1260 hPa absolute digital output barometer', version: 'DocID023722 Rev 3 (January 2014)',
    url: 'https://www.pololu.com/file/0J761/LPS25H.pdf',
    sections: ['Table 3 (operating range, 4096 LSB/hPa, 480 LSB/°C)', '5.2.1 and Table 10 (I2C address 101110x, SUB MSB auto-increment)', 'Table 15 (register map, defaults)',
      '7.1-7.3 (REF_P)', '7.4 (WHO_AM_I 0xBD)', '7.5 (RES_CONF)', '7.6 and Table 18 (CTRL_REG1, ODR)', '7.7 (CTRL_REG2: SWRESET, ONE_SHOT)', '7.8-7.11 (interrupts)',
      '7.12 (STATUS_REG)', '7.13-7.17 (PRESS_OUT, TEMP_OUT formulas, clipping, 760 hPa default)', '7.18-7.23 (FIFO, THS_P, RPDS)', 'Figure 12 (output = sensor - reference)'],
  }],
  address: { default: 0x5d, allowed: [0x5c, 0x5d], hint: '0x5c (SA0 low) | 0x5d (SA0 high)' },
  quantities: {
    pressure: { min: 260, max: 1260, default: 1013.25, unit: 'hPa', description: 'Absolute pressure at the sensor (operating range).' },
    temperature: { min: -30, max: 105, default: 25, unit: '°C', description: 'Temperature at the sensor (operating range).' },
  },
  registers: {
    refXl: { reset: 0 }, refL: { reset: 0 }, refH: { reset: 0 }, whoami: { reset: 0xbd }, resConf: { reset: 0x05 },
    ctrl1: { reset: 0 }, prevCtrl1: { reset: 0 }, ctrl2: { reset: 0 }, ctrl3: { reset: 0 }, ctrl4: { reset: 0 }, intCfg: { reset: 0 }, intSource: { reset: 0 },
    pda: { reset: 0 }, tda: { reset: 0 }, por: { reset: 0 }, tor: { reset: 0 }, press: { reset: 760 * 4096 }, temp: { reset: 0 }, fresh: { reset: 1 },
    fifoCtrl: { reset: 0 }, fifoStatus: { reset: 0 }, thsL: { reset: 0 }, thsH: { reset: 0 }, rpdsL: { reset: 0 }, rpdsH: { reset: 0 }, inc: { reset: 0 },
  },
  measurements: {
    sample: { timeUs: [ODR, ['table', { lit: PERIOD_US.concat([0, 0, 0]) }]], sample: 'end', fields: { p: PRESS, t: TEMP } },
    now: { timeUs: 0, sample: 'end', fields: { p: PRESS, t: TEMP } },
  },
  programs: {
    ...CONTINUOUS,
    oneShot: { start: 'conv', measure: 'now', repeat: 'once', done: [...SAMPLE, { reg: 'ctrl2', set: ['r.ctrl2', ['andNot', 0x01]] }] },
  },
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next', incrementWhen: 'r.inc' },
  map,
  state: {
    pressure: 'q.pressure', temperature: 'q.temperature', active: ACTIVE, odr: ODR, press: 'r.press', temp: 'r.temp',
    status: ['r.por', ['shl', 5], ['or', ['r.tor', ['shl', 4]]], ['or', ['r.pda', ['shl', 1]]], ['or', 'r.tda']],
    measurements: 'c.measurements', writes: 'c.writes', ignored: 'c.ignored', unmodeled: 'c.unmodeled',
  },
};

export default lps25h;

const { address, ...shared } = lps25h;
const { inc, ...spiRegisters } = shared.registers;
export const lps25hSpiDescriptor = {
  ...shared,
  type: 'lps25h-spi',
  title: 'ST LPS25H barometric pressure sensor (4-wire SPI)',
  datasheet: [{ ...shared.datasheet[0], sections: [...shared.datasheet[0].sections, '5.3–5.3.3 (SPI, MS address increment, SIM)'] }],
  registers: spiRegisters,
  pointer: { bytes: 1, increment: 'next' },
  map: regs.map(([at, register, extra]) => ({ at, register, ...extra })),
  spi: {
    mode: [0, 3],
    header: { read: { mask: 0x80, match: 0x80 }, address: { mask: 0x3f }, burst: { mask: 0x40, match: 0x40 } },
    miso: ['r.ctrl1', ['and', 0x01], ['eq', 0]],
  },
  state: { ...shared.state, press: ['r.press', ['and', 0xffffff]], temp: ['r.temp', ['and', 0xffff]] },
};
export const lps25hSpi = describedSpiDevice(lps25hSpiDescriptor);
