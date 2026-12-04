/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 adxl346 描述文件（Analog Devices ADXL346 三轴加速度计，I2C 与四线 SPI），由 ./engine 的 describedDevice（adxl346）与 describedSpiDevice（adxl346-spi）变成设备定义。
 * [POS]: sim/devices/described 的寄存器指针型加速度计；依据 Analog Devices《ADXL346 Data Sheet》Rev. C（2011）：
 *        地址 ALT ADDRESS 高 0x1D、低 0x53（I2C 节）；单字节或多字节读写，多字节时地址自动递增；寄存器表与复位值见表 18（DEVID 0xE6、BW_RATE 0x0A、INT_SOURCE 0x02、ORIENT_CONF 0x25，其余 0）。
 *        上电后待机（Power Sequencing 节），POWER_CTL(0x2D) 的 Measure 位（D3）置 1 才测量；数据率 ODR = 3200 Hz / 2^(15 − Rate)（表 7）；开启测量后首个数据约在 τ + 1.1 ms 后（τ = 1/ODR）。
 *        DATA_FORMAT(0x31，表 19、20)：FULL_RES = 1 时 4 mg/LSB（3.9 mg/LSB，256 LSB/g），位数随量程 10..13 位；FULL_RES = 0 时 10 位，±2/4/8/16 g 对应 256/128/64/32 LSB/g；
 *        Justify = 0 右对齐并符号扩展，= 1 左对齐（MSB 在 bit15）；数据为补码，DATAx0 低字节、DATAx1 高字节（0x32..0x37）；3200/1600 Hz 且全分辨率或 ±2 g 10 位时数据字最低位恒 0。
 *        OFSX/OFSY/OFSZ(0x1E..0x20)：补码、15.6 mg/LSB，自动加到输出上。
 *        INT_SOURCE(0x30)：DATA_READY(bit7) 有新数据置位；旁路模式下新数据覆盖未读数据时 Overrun(bit0) 置位；两者读数据寄存器 0x32..0x37 清除；FIFO_CTL samples = 0 时 Watermark(bit1) 立即置位。
 *        相较 ADXL345 新增寄存器：TAP_SIGN(0x3A，只读)、ORIENT_CONF(0x3B，复位 0x25)、Orient(0x3C，只读)。
 *        SPI（Serial Communications: SPI 节）：模式 3（CPOL = 1, CPHA = 1）；首字节 bit7 = R/W（1 读）、bit6 = MB（多字节）、bit5..0 = 地址；DATA_FORMAT D6（SPI 位）= 1 选 3 线模式，SDO 不驱动。
 *        数据手册没写的按最少假设：码值 = round(加速度 × LSB/g)，超出编码范围按补码满量程钳位；改 Rate 从下一个采样起生效；Measure 置 0 立即停止采样，数据寄存器保持。
 *        不建模：FIFO 模式、单击/双击/活动/静止/自由落体与 2D/3D 朝向检测引擎（ORIENT_CONF 开启 INT_ORIENT 计 unmodeled，TAP_SIGN/Orient 读 0）、自测、睡眠与 AUTO_SLEEP、INT1/INT2 引脚。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const RANGE = ['r.format', ['and', 3]];
const FULL = ['r.format', ['and', 0x08], ['bool']];
const BITS = [FULL, ['if', [RANGE, ['add', 10]], 10]];
const LSB_PER_G = [FULL, ['if', 256, [256, ['shr', RANGE]]]];
const HALF = [FULL, ['if', [RANGE, ['table', { lit: [512, 1024, 2048, 4096] }]], 512]];
const RATE = ['r.bwRate', ['and', 0x0f]];
const LSB_ZERO = [RATE, ['ge', 14], ['if', [FULL, ['if', true, [RANGE, ['eq', 0]]]], false]];
const JUSTIFY = ['r.format', ['and', 0x04], ['bool']];

const axis = (q, ofs) => [
  q, ['add', [`r.${ofs}`, ['signed', 8], ['mul', 0.0156]]], ['mul', LSB_PER_G], ['round'],
  ['clamp', [HALF, ['mul', -1]], [HALF, ['sub', 1]]],
  ['twos', 16], ['andNot', [LSB_ZERO, ['if', 1, 0]]],
  ['signed', 16], ['twos', BITS],
  ['shl', [JUSTIFY, ['if', [16, ['sub', BITS]], 0]]],
  ['signed', [JUSTIFY, ['if', 16, BITS]]], ['twos', 16], ['and', 0xffff],
];

const SAMPLE = [
  { reg: 'dx', set: 'f.x' }, { reg: 'dy', set: 'f.y' }, { reg: 'dz', set: 'f.z' },
  { if: 'r.ready', then: [{ reg: 'overrun', set: 1 }] },
  { reg: 'ready', set: 1 },
];
const PERIOD = [RATE, ['table', { lit: Array.from({ length: 16 }, (_, k) => 312.5 * 2 ** (15 - k)) }]];
const FIELDS = { x: axis('q.x', 'ofsx'), y: axis('q.y', 'ofsy'), z: axis('q.z', 'ofsz') };
const CLEAR = [{ reg: 'ready', set: 0 }, { reg: 'overrun', set: 0 }];
const byte = (reg, shift) => ({ read: [`r.${reg}`, ['shr', shift], ['and', 0xff]], onRead: CLEAR });

const PLAIN = ['threshTap', 'ofsx', 'ofsy', 'ofsz', 'dur', 'latent', 'window', 'threshAct', 'threshInact', 'timeInact', 'actInactCtl', 'threshFf', 'timeFf', 'tapAxes'];
const registers = {
  devid: { reset: 0xe6 }, actTapStatus: { reset: 0 }, bwRate: { reset: 0x0a }, powerCtl: { reset: 0 }, intEnable: { reset: 0 }, intMap: { reset: 0 },
  format: { reset: 0 }, fifoCtl: { reset: 0 }, intSource: { reset: 0x02 }, fifoStatus: { reset: 0 },
  tapSign: { reset: 0 }, orientConf: { reset: 0x25 }, orient: { reset: 0 },
  dx: { reset: 0 }, dy: { reset: 0 }, dz: { reset: 0 }, ready: { reset: 0 }, overrun: { reset: 0 },
  ...Object.fromEntries(PLAIN.map((k) => [k, { reset: 0 }])),
};
const MEASURE = ['r.powerCtl', ['and', 0x08], ['bool']];
const INT_SOURCE = ['r.ready', ['shl', 7], ['or', ['r.fifoCtl', ['and', 0x1f], ['eq', 0], ['if', 2, 0]]], ['or', 'r.overrun']];

export default {
  type: 'adxl346',
  title: 'Analog Devices ADXL346 3-axis accelerometer (I2C, 4-wire SPI)',
  chips: ['ADXL346', 'ADXL346ACCZ', 'ADXL346ACCZ-RL', 'ADXL346ACCZ-RL7'],
  datasheet: [{
    name: 'Analog Devices ADXL346 Data Sheet',
    version: 'Rev. C (2011)',
    url: 'https://www.analog.com/media/en/technical-documentation/data-sheets/ADXL346.pdf',
    sections: [
      'Specifications (sensitivity, turn-on time τ + 1.1 ms)',
      'Table 7 (output data rate, rate code)',
      'Serial Communications: I2C (0x1D / 0x53) & SPI (CPOL = 1, CPHA = 1; R/W, MB, A5–A0)',
      'Table 18 (Register map and reset values: DEVID 0xE6, BW_RATE 0x0A, INT_SOURCE 0x02, ORIENT_CONF 0x25)',
      'Register 0x1E–0x20 (OFSX/Y/Z 15.6 mg/LSB), 0x2C (BW_RATE), 0x2D (POWER_CTL), 0x30 (INT_SOURCE), 0x31 (DATA_FORMAT), 0x32–0x37 (DATA), 0x3A–0x3C (TAP_SIGN, ORIENT_CONF, Orient)',
      'Ordering Guide (ADXL346ACCZ, -RL, -RL7)',
    ],
  }],
  address: { default: 0x53, allowed: [0x53, 0x1d], hint: '0x53 (ALT ADDRESS low) | 0x1d (ALT ADDRESS high)' },
  quantities: {
    x: { min: -100, max: 100, default: 0, unit: 'g', description: 'Acceleration along X.' },
    y: { min: -100, max: 100, default: 0, unit: 'g', description: 'Acceleration along Y.' },
    z: { min: -100, max: 100, default: 1, unit: 'g', description: 'Acceleration along Z.' },
  },
  registers,
  measurements: {
    first: { timeUs: [PERIOD, ['add', 1100]], sample: 'end', fields: FIELDS },
    next: { timeUs: PERIOD, sample: 'end', fields: FIELDS },
  },
  programs: {
    wake: { start: 'acc', measure: 'first', repeat: 'once', done: SAMPLE, then: [{ program: 'run' }] },
    run: { start: 'acc', measure: 'next', repeat: 'continuous', done: SAMPLE },
  },
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next' },
  spi: {
    mode: 3,
    header: { read: { mask: 0x80, match: 0x80 }, burst: { mask: 0x40, match: 0x40 }, address: { mask: 0x3f } },
    miso: ['r.format', ['and', 0x40], ['eq', 0]],
  },
  map: [
    { at: 0x00, register: 'devid', access: 'r' },
    ...PLAIN.map((register, i) => ({ at: 0x1d + i, register })),
    { at: 0x2b, register: 'actTapStatus', access: 'r' },
    { at: 0x2c, register: 'bwRate', writable: 0x1f },
    {
      at: 0x2d, register: 'powerCtl', writable: 0x3f,
      onWrite: [{ if: MEASURE, then: [{ if: 'run.acc', else: [{ program: 'wake' }] }], else: [{ stop: 'acc' }] }],
    },
    { at: 0x2e, register: 'intEnable' },
    { at: 0x2f, register: 'intMap' },
    { at: 0x30, register: 'intSource', access: 'r', read: INT_SOURCE },
    { at: 0x31, register: 'format', writable: 0xef },
    { at: 0x32, register: 'dx', access: 'r', ...byte('dx', 0) },
    { at: 0x33, register: 'dx', access: 'r', ...byte('dx', 8) },
    { at: 0x34, register: 'dy', access: 'r', ...byte('dy', 0) },
    { at: 0x35, register: 'dy', access: 'r', ...byte('dy', 8) },
    { at: 0x36, register: 'dz', access: 'r', ...byte('dz', 0) },
    { at: 0x37, register: 'dz', access: 'r', ...byte('dz', 8) },
    { at: 0x38, register: 'fifoCtl' },
    { at: 0x39, register: 'fifoStatus', access: 'r' },
    { at: 0x3a, register: 'tapSign', access: 'r' },
    {
      at: 0x3b, register: 'orientConf',
      onWrite: [{ if: ['v', ['and', 0x80], ['ne', 0]], then: [{ unmodeled: 'orientation detection engine (ORIENT_CONF INT_ORIENT) is not modeled' }] }],
    },
    { at: 0x3c, register: 'orient', access: 'r' },
  ],
  state: {
    x: 'q.x', y: 'q.y', z: 'q.z', dataX: 'r.dx', dataY: 'r.dy', dataZ: 'r.dz',
    measuring: 'run.acc', intSource: INT_SOURCE, bwRate: 'r.bwRate', format: 'r.format', powerCtl: 'r.powerCtl', orientConf: 'r.orientConf',
    measurements: 'c.measurements', writes: 'c.writes', unmodeled: 'c.unmodeled',
  },
};
