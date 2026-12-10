/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 adxl345 描述文件（Analog Devices ADXL345 三轴加速度计，I2C 与四线 SPI），由 ./engine 的 describedDevice（adxl345）与 describedSpiDevice（adxl345-spi）变成设备定义。
 * [POS]: sim/devices/described 的寄存器指针型加速度计示例；依据 Analog Devices《ADXL345 Data Sheet》Rev. G：
 *        地址 ALT ADDRESS 高 0x1D、低 0x53（I2C 节）；单字节或多字节读写，多字节时地址自动递增；寄存器表与复位值见表 19（DEVID 0xE5、BW_RATE 0x0A、INT_SOURCE 0x02，其余 0）。
 *        上电后待机（Power Sequencing 节），POWER_CTL 的 Measure 位置 1 才测量；数据率 ODR = 3200 Hz / 2^(15 − Rate)（表 7）；开启测量后首个数据约在 τ + 1.1 ms 后（τ = 1/ODR，规格表注 7）。
 *        DATA_FORMAT（表 34、35）：FULL_RES = 1 时 4 mg/LSB（3.9 mg/LSB，256 LSB/g），位数随量程 10..13 位；FULL_RES = 0 时 10 位，±2/4/8/16 g 对应 256/128/64/32 LSB/g；
 *        Justify = 0 右对齐并符号扩展，= 1 左对齐（MSB 在 bit15）；数据为补码，DATAx0 低字节、DATAx1 高字节（寄存器 0x32..0x37 节）。
 *        3200/1600 Hz 且全分辨率或 ±2 g 10 位时数据字最低位恒为 0（Data Formatting of Upper Data Rates 节）。
 *        OFSX/OFSY/OFSZ（0x1E..0x20）：补码、15.6 mg/LSB，自动加到输出上。
 *        INT_SOURCE（0x30）：DATA_READY 有新数据置位；旁路模式下新数据覆盖未读数据时 Overrun 置位；两者读数据寄存器 0x32..0x37 清除（Interrupts 节、INT_SOURCE 节）；
 *        FIFO_CTL samples = 0 时 Watermark 立即置位（Samples Bits 节），复位值 0x02 即此。
 *        物理量是三轴加速度 x、y、z（g）；超出编码范围按补码满量程钳位（手册写“除 ±16 g 外的数据须钳位”，±16 g 是否回绕没有说明，这里同样钳位）。
 *        数据手册没写的按最少假设：码值 = round(加速度 × LSB/g)，取每个采样周期结束时的输入；改 Rate 从下一个采样起生效；Measure 置 0 立即停止采样，数据寄存器保持。
 *        INT1/INT2（可选引脚 int / int2）：按 INT_ENABLE、INT_MAP（0 → INT1，1 → INT2）、INT_SOURCE 与 DATA_FORMAT.INT_INVERT（D5=0 高有效、D5=1 低有效）驱动。
 *        不建模：FIFO / Stream / Trigger 模式（FIFO_CTL 照存，FIFO_STATUS 读 0）、单击/双击/活动/静止/自由落体检测（阈值寄存器照存，ACT_TAP_STATUS 读 0）、
 *        自测、睡眠与 AUTO_SLEEP、LOW_POWER 的噪声差异；保留地址 0x01..0x1C（手册“勿访问”）读 FFh。
 *        SPI（Serial Communications: SPI 节与图 37–39）：CPOL = 1、CPHA = 1（模式 3）；首字节 bit7 = R/W（1 读）、bit6 = MB（多字节）、bit5..0 = 地址；
 *        MB = 1 时每 8 个时钟指向下一个寄存器，直到 CS 释放；图中头字节期间与写数据期间 SDO 为 X，这里不驱动；
 *        DATA_FORMAT 的 SPI 位（D6）= 1 选 3 线模式，芯片改从 SDIO 输出、SDO 不再驱动，四线接法下 MCU 的 MISO 读到总线空闲电平。
 *        SPI 不建模：MB = 0 时多于一个数据字节的时钟（手册只说多字节需置 MB）、与模式 3 不符的时钟（手册只给模式 3）、3 线模式下 SDIO 与 MCU MOSI 的电气冲突、
 *        时钟速率与 ODR 的推荐关系（时序不在事务层）、CS 高时 SPI 流量被当成 I2C 起始的情况（Preventing Bus Traffic Errors 节）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* 数据格式：全分辨率位数 = 10 + Range，LSB/g 恒 256；10 位模式 LSB/g = 256 >> Range */
const RANGE = ['r.format', ['and', 3]];
const FULL = ['r.format', ['and', 0x08], ['bool']];
const BITS = [FULL, ['if', [RANGE, ['add', 10]], 10]];
const LSB_PER_G = [FULL, ['if', 256, [256, ['shr', RANGE]]]];
const HALF = [FULL, ['if', [RANGE, ['table', { lit: [512, 1024, 2048, 4096] }]], 512]];
const RATE = ['r.bwRate', ['and', 0x0f]];
/* 3200/1600 Hz 且（全分辨率或 ±2 g 10 位）：最低位恒 0 */
const LSB_ZERO = [RATE, ['ge', 14], ['if', [FULL, ['if', true, [RANGE, ['eq', 0]]]], false]];
/* 左对齐移位：16 − 位数；右对齐直接 16 位补码（符号扩展） */
const JUSTIFY = ['r.format', ['and', 0x04], ['bool']];

const axis = (q, ofs) => [
  /* 加速度 + 偏移寄存器（补码 × 15.6 mg）→ 码值，钳进满量程 */
  q, ['add', [`r.${ofs}`, ['signed', 8], ['mul', 0.0156]]], ['mul', LSB_PER_G], ['round'],
  ['clamp', [HALF, ['mul', -1]], [HALF, ['sub', 1]]],
  ['twos', 16], ['andNot', [LSB_ZERO, ['if', 1, 0]]],
  ['signed', 16], ['twos', BITS],
  ['shl', [JUSTIFY, ['if', [16, ['sub', BITS]], 0]]],
  ['signed', [JUSTIFY, ['if', 16, BITS]]], ['twos', 16], ['and', 0xffff],
];

/* 一个采样：写三轴数据；上一个没读又来了新的，旁路模式置 Overrun（bit0）；置 DATA_READY */
const SAMPLE = [
  { reg: 'dx', set: 'f.x' }, { reg: 'dy', set: 'f.y' }, { reg: 'dz', set: 'f.z' },
  { if: 'r.ready', then: [{ reg: 'overrun', set: 1 }] },
  { reg: 'ready', set: 1 },
];
const PERIOD = [RATE, ['table', { lit: Array.from({ length: 16 }, (_, k) => 312.5 * 2 ** (15 - k)) }]];
const FIELDS = { x: axis('q.x', 'ofsx'), y: axis('q.y', 'ofsy'), z: axis('q.z', 'ofsz') };
/* 读任何数据寄存器清 DATA_READY 与 Overrun */
const CLEAR = [{ reg: 'ready', set: 0 }, { reg: 'overrun', set: 0 }];
const byte = (reg, shift) => ({ read: [`r.${reg}`, ['shr', shift], ['and', 0xff]], onRead: CLEAR });

const PLAIN = ['threshTap', 'ofsx', 'ofsy', 'ofsz', 'dur', 'latent', 'window', 'threshAct', 'threshInact', 'timeInact', 'actInactCtl', 'threshFf', 'timeFf', 'tapAxes'];
const registers = {
  devid: { reset: 0xe5 }, actTapStatus: { reset: 0 }, bwRate: { reset: 0x0a }, powerCtl: { reset: 0 }, intEnable: { reset: 0 }, intMap: { reset: 0 },
  format: { reset: 0 }, fifoCtl: { reset: 0 }, intSource: { reset: 0x02 }, fifoStatus: { reset: 0 }, dx: { reset: 0 }, dy: { reset: 0 }, dz: { reset: 0 }, ready: { reset: 0 }, overrun: { reset: 0 },
  ...Object.fromEntries(PLAIN.map((k) => [k, { reset: 0 }])),
};
const MEASURE = ['r.powerCtl', ['and', 0x08], ['bool']];
/* INT_SOURCE：DATA_READY(bit7) | Watermark(bit1，samples = 0 时置位) | Overrun(bit0) */
const INT_SOURCE = ['r.ready', ['shl', 7], ['or', ['r.fifoCtl', ['and', 0x1f], ['eq', 0], ['if', 2, 0]]], ['or', 'r.overrun']];
/* INT1/INT2 输出：INT_ENABLE 选通后按 INT_MAP 分流（0 → int / INT1，1 → int2 / INT2），DATA_FORMAT D5（INT_INVERT）控制高/低有效 */
const INT_ACTIVE = [INT_SOURCE, ['and', 'r.intEnable']];
const INT1_ASSERTED = [INT_ACTIVE, ['and', ['r.intMap', ['xor', 0xff]]], ['ne', 0]];
const INT2_ASSERTED = [INT_ACTIVE, ['and', 'r.intMap'], ['ne', 0]];
const INT_INVERT = ['r.format', ['and', 0x20], ['ne', 0]];
const INT1_DRIVE = [INT1_ASSERTED, ['if', [INT_INVERT, ['if', 0, 1]], [INT_INVERT, ['if', 1, 0]]]];
const INT2_DRIVE = [INT2_ASSERTED, ['if', [INT_INVERT, ['if', 0, 1]], [INT_INVERT, ['if', 1, 0]]]];

export default {
  type: 'adxl345',
  title: 'Analog Devices ADXL345 3-axis accelerometer (I2C, 4-wire SPI)',
  chips: ['ADXL345', 'ADXL345BCCZ', 'ADXL345BCCZ-RL', 'ADXL345BCCZ-RL7'],
  datasheet: [{
    name: 'Analog Devices ADXL345 Data Sheet', version: 'Rev. G',
    sections: ['Specifications (sensitivity, turn-on time note 7)', 'Power Sequencing', 'Table 7 (output data rate, rate code)', 'Serial Communications: I2C (address 0x1D / 0x53, multiple-byte)',
      'Serial Communications: SPI (CPOL = 1, CPHA = 1; Figures 37–39: R/W, MB, A5–A0; SDO X during the header and writes)',
      'Interrupts (DATA_READY, Overrun)', 'Table 19 (register map, reset values)', 'Register 0x1E–0x20 (offset 15.6 mg/LSB)', 'Register 0x2C (BW_RATE)', 'Register 0x2D (POWER_CTL, Measure)',
      'Register 0x30 (INT_SOURCE)', 'Register 0x31 and Tables 34–35 (DATA_FORMAT; SPI bit: 3-wire mode)', 'Register 0x32–0x37 (data)', 'Register 0x38 (FIFO_CTL samples bits)', 'Data Formatting of Upper Data Rates', 'Ordering Guide (ADXL345BCCZ, -RL, -RL7; the ADXL345-EP has its own data sheet)'],
  }],
  address: { default: 0x53, allowed: [0x53, 0x1d], hint: '0x53 (ALT ADDRESS low) | 0x1d (ALT ADDRESS high)' },
  quantities: {
    x: { min: -100, max: 100, default: 0, unit: 'g', description: 'Acceleration along X.' },
    y: { min: -100, max: 100, default: 0, unit: 'g', description: 'Acceleration along Y.' },
    z: { min: -100, max: 100, default: 1, unit: 'g', description: 'Acceleration along Z.' },
  },
  registers,
  pins: {
    int: { kind: 'digital', drive: INT1_DRIVE },
    int2: { kind: 'digital', drive: INT2_DRIVE },
  },
  measurements: {
    /* 开启测量后的第一个采样：τ + 1.1 ms */
    first: { timeUs: [PERIOD, ['add', 1100]], sample: 'end', fields: FIELDS },
    next: { timeUs: PERIOD, sample: 'end', fields: FIELDS },
  },
  programs: {
    wake: { start: 'acc', measure: 'first', repeat: 'once', done: SAMPLE, then: [{ program: 'run' }] },
    run: { start: 'acc', measure: 'next', repeat: 'continuous', done: SAMPLE },
  },
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next' },
  /* SPI：模式 3；R/W = bit7（1 读）、MB = bit6、A5..A0；SPI 位（DATA_FORMAT D6）= 1 是 3 线模式，SDO 不驱动 */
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
  ],
  state: {
    x: 'q.x', y: 'q.y', z: 'q.z', dataX: 'r.dx', dataY: 'r.dy', dataZ: 'r.dz',
    measuring: 'run.acc', intSource: INT_SOURCE, bwRate: 'r.bwRate', format: 'r.format', powerCtl: 'r.powerCtl',
    measurements: 'c.measurements', writes: 'c.writes', unmodeled: 'c.unmodeled',
  },
};
