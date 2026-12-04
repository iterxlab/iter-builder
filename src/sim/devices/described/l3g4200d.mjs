/**
 * [INPUT]: ./engine.mjs 的 describedSpiDevice；两份描述文件均为可 JSON 序列化的纯数据。
 * [OUTPUT]: 对外提供 l3g4200d 描述文件（ST L3G4200D 三轴陀螺仪，I2C），另导出 l3g4200dSpiDescriptor 与 l3g4200dSpi（四线 SPI，§5.2–5.2.3）。
 * [POS]: sim/devices/described 的 ST MEMS 陀螺仪；依据 ST《L3G4200D MEMS motion sensor: ultra-stable three-axis digital output gyroscope》Doc ID 17116 Rev 3（2010-12）：
 *        地址 110100x，SDO 低 0x68、高 0x69（5.1.1 节、表 13）；子地址低 7 位是寄存器地址，最高位 = 1 时多字节读写地址自增（5.1.1 节）。
 *        寄存器表（表 18）：WHO_AM_I 0x0F = D3h，CTRL_REG1 复位 0x07，CTRL_REG2..5、REFERENCE、FIFO_CTRL、INT1_* 复位 0。
 *        CTRL_REG1（表 20–23）：DR 00/01/10/11 = 100/200/400/800 Hz；PD = 0 掉电，PD = 1 且 Xen/Yen/Zen 全 0 为睡眠，否则正常模式。
 *        CTRL_REG4（表 30–31）：FS 00/01/10/11 = 250/500/2000/2000 dps；BDU、BLE、ST、SIM。灵敏度（表 4）8.75/17.50/70 mdps/digit；输出 16 位补码（7.10–7.12 节），BLE = 0 低字节在低地址。
 *        STATUS_REG（表 41–42）：XDA/YDA/ZDA/ZYXDA 有新数据置 1，XOR/YOR/ZOR/ZYXOR 新数据覆盖未读数据时置 1。
 *        地址自增用别名地址表达：同一组寄存器在 0x80 | 地址处再登记一次，写指针时以标签 inc 记下这次是否自增（onPointer），pointer.incrementWhen 读它。
 *        数据手册没写的按最少假设：码值 = round(角速度 / 灵敏度) 钳在 16 位补码；进入正常模式后第一个样本在一个 ODR 周期末尾（手册没给开机时间）；改 DR/FS 从下一个样本起生效；
 *        某轴的 DA/OR 位在读该轴任一输出字节时清 0，ZYXDA/ZYXOR 在读 OUT_Z_H 时清 0。
 *        不建模（计 unmodeled）：OUT_TEMP（手册只给 −1 °C/digit，没给零点，0x26 不在表内）、只开部分轴、BDU = 1、BLE = 1、自测 ST、SIM 三线 SPI、BOOT、
 *        FIFO_EN / FIFO 模式（FIFO_SRC 0x2F 手册没给 FIFO 关闭时的读数，不在表内）、HPen 与 Out_Sel / INT1_Sel 滤波路径、INT1/INT2 中断配置；BW（带宽）只照存，滤波不建模。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { describedSpiDevice } from './engine.mjs';

const SO = ['r.ctrl4', ['shr', 4], ['and', 3], ['table', { lit: [8.75, 17.5, 70, 70] }], ['div', 1000]];
const PERIOD = ['r.ctrl1', ['shr', 6], ['table', { lit: [10000, 5000, 2500, 1250] }]];
const PD = ['r.ctrl1', ['and', 0x08], ['ne', 0]];
const AXES = ['r.ctrl1', ['and', 0x07]];
const NORMAL = [PD, ['if', [AXES, ['eq', 7]], false]];
const code = (q) => [q, ['div', SO], ['round'], ['clamp', -32768, 32767], ['twos', 16]];

/* 一个样本：三轴数据；没读的轴置 OR，置全部 DA 与 ZYXDA（未读则 ZYXOR） */
const SAMPLE = [
  { reg: 'ox', set: 'f.x' }, { reg: 'oy', set: 'f.y' }, { reg: 'oz', set: 'f.z' },
  { reg: 'status', set: ['r.status', ['and', 0x0f], ['shl', 4], ['or', 0x0f], ['or', ['r.status', ['and', 0xf0]]]] },
];
const clear = (mask) => [{ reg: 'status', set: ['r.status', ['andNot', mask]] }];

/* 寄存器表（表 18）：地址、寄存器、写入时的效果 */
const unmodeledIf = (cond, why) => [{ if: cond, then: [{ unmodeled: why }] }];
const ctrl4Effects = (mask, reason) => unmodeledIf(['v', ['and', mask], ['ne', 0]], reason);
const ENTRIES = [
  { at: 0x0f, register: 'whoami', access: 'r' },
  {
    at: 0x20, register: 'ctrl1',
    onWrite: [
      { if: NORMAL, then: [{ if: 'run.g', else: [{ program: 'run' }] }], else: [{ stop: 'g' }] },
      ...unmodeledIf([PD, ['if', [AXES, ['ne', 7], ['if', [AXES, ['ne', 0]], false]], false]], 'only some axes enabled (Xen/Yen/Zen) is not modeled'),
    ],
  },
  { at: 0x21, register: 'ctrl2', writable: 0x3f },
  { at: 0x22, register: 'ctrl3', onWrite: unmodeledIf(['v', ['ne', 0]], 'INT1 / DRDY-INT2 pin configuration is not modeled') },
  { at: 0x23, register: 'ctrl4', onWrite: ctrl4Effects(0xc7, 'BDU, BLE, self-test and 3-wire SPI (CTRL_REG4) are not modeled') },
  { at: 0x24, register: 'ctrl5', onWrite: unmodeledIf(['v', ['ne', 0]], 'BOOT, FIFO, high-pass and output selection (CTRL_REG5) are not modeled') },
  { at: 0x25, register: 'reference' },
  { at: 0x27, register: 'status', access: 'r' },
  { at: 0x28, register: 'ox', access: 'r', read: ['r.ox', ['and', 0xff]], onRead: clear(0x11) },
  { at: 0x29, register: 'ox', access: 'r', read: ['r.ox', ['shr', 8]], onRead: clear(0x11) },
  { at: 0x2a, register: 'oy', access: 'r', read: ['r.oy', ['and', 0xff]], onRead: clear(0x22) },
  { at: 0x2b, register: 'oy', access: 'r', read: ['r.oy', ['shr', 8]], onRead: clear(0x22) },
  { at: 0x2c, register: 'oz', access: 'r', read: ['r.oz', ['and', 0xff]], onRead: clear(0x44) },
  { at: 0x2d, register: 'oz', access: 'r', read: ['r.oz', ['shr', 8]], onRead: clear(0xcc) },
  { at: 0x2e, register: 'fifoCtrl', onWrite: unmodeledIf(['v', ['ne', 0]], 'FIFO is not modeled') },
  { at: 0x30, register: 'int1Cfg', onWrite: unmodeledIf(['v', ['ne', 0]], 'interrupt generator is not modeled') },
  { at: 0x31, register: 'int1Src', access: 'r' },
  ...['thsXH', 'thsXL', 'thsYH', 'thsYL', 'thsZH', 'thsZL', 'int1Duration'].map((register, i) => ({ at: 0x32 + i, register })),
];

const l3g4200d = {
  type: 'l3g4200d',
  title: 'ST L3G4200D 3-axis gyroscope (I2C)',
  chips: ['L3G4200D'],
  datasheet: [{
    name: 'ST L3G4200D MEMS motion sensor: ultra-stable three-axis digital output gyroscope', version: 'Doc ID 17116 Rev 3 (December 2010)',
    url: 'https://www.pololu.com/file/0J491/L3G4200D.pdf',
    sections: ['Table 4 (sensitivity So 8.75/17.50/70 mdps/digit)', 'Table 6 (temperature: −1 °C/digit, no reference point)', '5.1.1 and Table 13 (I2C address 110100x, SUB MSB auto-increment)',
      'Table 18 (register map, defaults)', '7.1 (WHO_AM_I D3h)', 'Tables 20–23 (CTRL_REG1: DR, PD, axis enables, power modes)', 'Tables 30–31 (CTRL_REG4: BDU, BLE, FS, ST, SIM)',
      'Tables 33–34 (CTRL_REG5)', 'Tables 41–42 (STATUS_REG)', '7.10–7.12 (output, two\'s complement)', 'Tables 43–47 (FIFO)', 'Tables 48–65 (INT1)'],
  }],
  address: { default: 0x69, allowed: [0x69, 0x68], hint: '0x69 (SDO high) | 0x68 (SDO low)' },
  quantities: {
    x: { min: -5000, max: 5000, default: 0, unit: 'dps', description: 'Angular rate about X.' },
    y: { min: -5000, max: 5000, default: 0, unit: 'dps', description: 'Angular rate about Y.' },
    z: { min: -5000, max: 5000, default: 0, unit: 'dps', description: 'Angular rate about Z.' },
  },
  registers: {
    whoami: { reset: 0xd3 }, ctrl1: { reset: 0x07 }, ctrl2: { reset: 0 }, ctrl3: { reset: 0 }, ctrl4: { reset: 0 }, ctrl5: { reset: 0 }, reference: { reset: 0 },
    status: { reset: 0 }, ox: { reset: 0 }, oy: { reset: 0 }, oz: { reset: 0 }, fifoCtrl: { reset: 0 }, int1Cfg: { reset: 0 }, int1Src: { reset: 0 },
    thsXH: { reset: 0 }, thsXL: { reset: 0 }, thsYH: { reset: 0 }, thsYL: { reset: 0 }, thsZH: { reset: 0 }, thsZL: { reset: 0 }, int1Duration: { reset: 0 },
  },
  labels: { inc: 0 },
  measurements: { sample: { timeUs: PERIOD, sample: 'end', fields: { x: code('q.x'), y: code('q.y'), z: code('q.z') } } },
  programs: { run: { start: 'g', measure: 'sample', repeat: 'continuous', done: SAMPLE } },
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next', incrementWhen: ['l.inc', ['eq', 1]] },
  /* 每个寄存器两个地址：SUB 最高位 0（不自增）与 1（自增） */
  map: ENTRIES.flatMap((e) => [
    { ...e, onPointer: [{ label: { inc: 0 } }] },
    { ...e, at: e.at | 0x80, onPointer: [{ label: { inc: 1 } }] },
  ]),
  state: {
    x: 'q.x', y: 'q.y', z: 'q.z', dataX: 'r.ox', dataY: 'r.oy', dataZ: 'r.oz', ctrl1: 'r.ctrl1', ctrl4: 'r.ctrl4', status: 'r.status',
    measuring: 'run.g', measurements: 'c.measurements', writes: 'c.writes', unmodeled: 'c.unmodeled',
  },
};

export default l3g4200d;

const { address, labels, ...shared } = l3g4200d;
export const l3g4200dSpiDescriptor = {
  ...shared,
  type: 'l3g4200d-spi',
  title: 'ST L3G4200D 3-axis gyroscope (4-wire SPI)',
  datasheet: [{ ...shared.datasheet[0], sections: [...shared.datasheet[0].sections, '5.2–5.2.3 (SPI, MS address increment, SIM)'] }],
  pointer: { bytes: 1, increment: 'next' },
  map: ENTRIES.map((entry) => entry.register === 'ctrl4'
    ? { ...entry, onWrite: ctrl4Effects(0xc6, 'BDU, BLE and self-test (CTRL_REG4) are not modeled') }
    : entry),
  spi: {
    mode: [0, 3],
    header: { read: { mask: 0x80, match: 0x80 }, address: { mask: 0x3f }, burst: { mask: 0x40, match: 0x40 } },
    miso: ['r.ctrl4', ['and', 0x01], ['eq', 0]],
  },
  state: {
    ...shared.state,
    dataX: ['r.ox', ['and', 0xffff]], dataY: ['r.oy', ['and', 0xffff]], dataZ: ['r.oz', ['and', 0xffff]],
    ctrl1: ['r.ctrl1', ['and', 0xff]], ctrl4: ['r.ctrl4', ['and', 0xff]], status: ['r.status', ['and', 0xff]],
  },
};
export const l3g4200dSpi = describedSpiDevice(l3g4200dSpiDescriptor);
