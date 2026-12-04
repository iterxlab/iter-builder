/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 lps35hw 描述文件（ST LPS35HW 防水气压计，I2C 与四线 SPI），由 ./engine 的 describedDevice（lps35hw）与 describedSpiDevice（lps35hw-spi）变成设备定义。
 * [POS]: sim/devices/described 的寄存器指针型气压计，片上已补偿输出；依据 ST《LPS35HW MEMS pressure sensor: 260-1260 hPa absolute digital output barometer
 *        with water-resistant package》DocID029129 Rev 1（2016-07；从 datasheet4u 的镜像取得，与 st.com 同一文档号与版本）：
 *        地址 101110 SA0 = 0x5C / 0x5D（6.3 节、表 10）；子地址低 7 位是寄存器、最高位无意义，CTRL_REG2 的 IF_ADD_INC（缺省 1）决定多字节访问是否递增（6.3 节、8.6 节）。
 *        寄存器与复位值（表 15）：WHO_AM_I 0xB1、CTRL_REG2 0x10，其余配置 0。
 *        数据（3.4 节、表 3、8.17–8.22 节）：PRESS_OUT 24 位补码 / 4096 = hPa，等于测得气压减 RPDS × 256（8.12 节，DIFF_EN/AUTOZERO/AUTORIFP 为 0 时）；
 *        TEMP_OUT 16 位补码，100 LSB/°C（表 3）。量程：260..1260 hPa、−40..85 °C（表 3）。
 *        CTRL_REG1（表 18、19）：ODR 000 掉电/单次、001 1 Hz、010 10 Hz、011 25 Hz、100 50 Hz、101 75 Hz；掉电时输出寄存器保持；
 *        BDU = 1 时输出寄存器在读到 PRESS_OUT_H 之前不更新（8.5 节，注 b：PRESS_OUT_H 必须最后读）。
 *        CTRL_REG2（8.6 节）：ONE_SHOT 只在掉电（ODR = 000）时有效，完成后自清；SWRESET 把 INTERRUPT_CFG、THS_P、CTRL_REG1..3、FIFO_CTRL、REF_P 恢复缺省并自清。
 *        STATUS（8.17 节）：每个 ODR 周期更新，新样本置 P_DA/T_DA，上一个没取走又来新样本置 OR。
 *        数据手册没写的按最少假设：码值四舍五入；连续模式首个样本在设 ODR 后一个周期完成，之后每周期一个；SWRESET 立即完成；BDU 的锁从读任一输出寄存器（PRESS_OUT_H 除外）开始。
 *        不建模（计 unmodeled）：单次测量的转换时间（手册没给，结果立即给出并计数）、DA/OR 位何时清除（手册没写，读 STATUS 计数）、第一次转换前读输出寄存器（缺省值手册没给）、
 *        低通滤波 EN_LPFP（手册只给带宽）、中断（INTERRUPT_CFG 的 DIFF_EN/AUTOZERO/AUTORIFP 等、CTRL_REG3 非 0）、FIFO、BOOT、I2C_DIS、保留的 ODR 110/111；
 *        表外与保留地址（含 LPFP_RES 0x33）不映射，访问计 unmodeled。
 *        SPI（6.2 节）：支持模式 0 与模式 3（上升沿采样、下降沿移出）；首字节 bit7 = R/W（1 读、0 写）、bit6..0 = AD6..0，多字节递增由 CTRL_REG2.IF_ADD_INC（缺省 1）控制；
 *        CTRL_REG1.SIM（bit0）= 1 选 3 线模式，SDO 不再驱动。3 线模式下 SDIO 复用与 SPI 模式 1/2 不建模。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const ODR = ['r.ctrl1', ['shr', 4], ['and', 7]];
/* 表 19：ODR 码 1..5 的周期（µs） */
const PERIOD_US = [0, 1e6, 1e5, 4e4, 2e4, 1e6 / 75];
const RPDS = ['r.rpdsH', ['shl', 8], ['or', 'r.rpdsL'], ['signed', 16], ['mul', 256]];
const PRESS = ['q.pressure', ['mul', 4096], ['round'], ['sub', RPDS], ['clamp', -8388608, 8388607], ['twos', 24]];
const TEMP = ['q.temperature', ['mul', 100], ['round'], ['clamp', -32768, 32767], ['twos', 16]];
const BDU = ['r.ctrl1', ['and', 0x02], ['ne', 0]];

/* 新样本：状态位；BDU 锁住时先放进待装，读 PRESS_OUT_H 后装入 */
const SAMPLE = [
  { if: 'r.pda', then: [{ reg: 'por', set: 1 }] }, { if: 'r.tda', then: [{ reg: 'tor', set: 1 }] },
  { reg: 'pda', set: 1 }, { reg: 'tda', set: 1 }, { reg: 'nP', set: 'f.p' }, { reg: 'nT', set: 'f.t' },
  { if: ['r.locked', ['if', BDU, false]], then: [{ reg: 'pending', set: 1 }], else: [{ reg: 'press', set: 'f.p' }, { reg: 'temp', set: 'f.t' }, { reg: 'fresh', set: 0 }] },
];
const APPLY = [{ if: 'r.pending', then: [{ reg: 'press', set: 'r.nP' }, { reg: 'temp', set: 'r.nT' }, { reg: 'pending', set: 0 }, { reg: 'fresh', set: 0 }] }];
const CONTINUOUS = Object.fromEntries([1, 2, 3, 4, 5].map((k) => [`odr${k}`, { start: 'conv', measure: 'sample', repeat: 'periodic', periodUs: PERIOD_US[k], done: SAMPLE }]));
const RESTART = [
  { stop: 'conv' },
  ...[1, 2, 3, 4, 5].map((k) => ({ if: [ODR, ['eq', k]], then: [{ program: `odr${k}` }] })),
  { if: [ODR, ['ge', 6]], then: [{ unmodeled: 'reserved ODR setting (Table 19)' }] },
];
const nonzero = (expr, reason) => ({ if: [expr, ['ne', 0]], then: [{ unmodeled: reason }] });
const FRESH_READ = { if: 'r.fresh', then: [{ unmodeled: 'output registers before the first conversion are not given by the datasheet' }] };
const LOCK = { if: BDU, then: [{ reg: 'locked', set: 1 }] };
/* 8.6 节：SWRESET 恢复的寄存器 */
const SWRESET = [
  ...['intCfg', 'thsL', 'thsH', 'ctrl1', 'ctrl3', 'fifoCtrl', 'refXl', 'refL', 'refH'].map((reg) => ({ reg, set: 0 })),
  { reg: 'ctrl2', set: 0x10 }, { stop: 'conv' }, { reg: 'locked', set: 0 },
];

const regs = [
  [0x0b, 'intCfg', { onWrite: [nonzero('r.intCfg', 'INTERRUPT_CFG functions (interrupts, AUTOZERO, AUTORIFP) are not modeled')] }],
  [0x0c, 'thsL'], [0x0d, 'thsH'],
  [0x0f, 'whoami', { access: 'r' }],
  [0x10, 'ctrl1', {
    writable: 0x7f,
    onWrite: [
      { if: ['v', ['xor', 'r.prevCtrl1'], ['and', 0x70], ['ne', 0]], then: RESTART },
      nonzero(['r.ctrl1', ['and', 0x08]], 'pressure low-pass filter (EN_LPFP) is not modeled'),
      { reg: 'prevCtrl1', set: 'r.ctrl1' },
    ],
  }],
  [0x11, 'ctrl2', {
    writable: 0x7b,
    onWrite: [
      { if: ['v', ['and', 0x04], ['ne', 0]], then: [...SWRESET, { reg: 'prevCtrl1', set: 0 }] },
      nonzero(['v', ['and', 0x80]], 'BOOT (trimming reload) is not modeled'),
      nonzero(['r.ctrl2', ['and', 0x60]], 'FIFO is not modeled'),
      nonzero(['r.ctrl2', ['and', 0x08]], 'I2C_DIS is not modeled'),
      { if: ['r.ctrl2', ['and', 0x01], ['ne', 0], ['if', [ODR, ['eq', 0]], false]], then: [
        { unmodeled: 'one-shot conversion time is not given by the datasheet' }, { program: 'oneShot' },
      ] },
    ],
  }],
  [0x12, 'ctrl3', { onWrite: [nonzero('r.ctrl3', 'INT_DRDY pin (CTRL_REG3) is not modeled')] }],
  [0x14, 'fifoCtrl', { onWrite: [nonzero('r.fifoCtrl', 'FIFO is not modeled')] }],
  [0x15, 'refXl'], [0x16, 'refL'], [0x17, 'refH'],
  [0x18, 'rpdsL'], [0x19, 'rpdsH'],
  [0x1a, 'resConf', { writable: 0x01 }],
  [0x25, 'intSource', { access: 'r' }],
  [0x26, 'fifoStatus', { access: 'r' }],
  [0x27, 'pda', { access: 'r', read: ['r.tor', ['shl', 5], ['or', ['r.por', ['shl', 4]]], ['or', ['r.tda', ['shl', 1]]], ['or', 'r.pda']],
    onRead: [{ unmodeled: 'when STATUS DA/OR bits clear is not given by the datasheet' }] }],
  [0x28, 'press', { access: 'r', read: ['r.press', ['and', 0xff]], onRead: [FRESH_READ, LOCK] }],
  [0x29, 'press', { access: 'r', read: ['r.press', ['shr', 8], ['and', 0xff]], onRead: [LOCK] }],
  [0x2a, 'press', { access: 'r', read: ['r.press', ['shr', 16], ['and', 0xff]], onRead: [{ reg: 'locked', set: 0 }, ...APPLY] }],
  [0x2b, 'temp', { access: 'r', read: ['r.temp', ['and', 0xff]], onRead: [FRESH_READ, LOCK] }],
  [0x2c, 'temp', { access: 'r', read: ['r.temp', ['shr', 8], ['and', 0xff]], onRead: [LOCK] }],
];
/* 子地址最高位无意义（6.3 节）：A 与 A | 0x80 是同一个寄存器 */
const map = regs.flatMap(([at, register, extra = {}]) => [at, at | 0x80].map((a) => ({ at: a, register, ...extra })));

export default {
  type: 'lps35hw',
  title: 'ST LPS35HW water-resistant barometric pressure sensor (I2C, 4-wire SPI)',
  chips: ['LPS35HW'],
  datasheet: [{
    name: 'ST LPS35HW MEMS pressure sensor: 260-1260 hPa absolute digital output barometer with water-resistant package', version: 'DocID029129 Rev 1 (July 2016)',
    url: 'https://www.st.com/resource/en/datasheet/lps35hw.pdf',
    sections: ['Table 3 (260..1260 hPa, -40..85 °C, 4096 LSB/hPa, 100 LSB/°C)', '3.4 (pressure readings)', '6.2 (4-wire SPI modes 0 and 3, RW bit7, AD6..0, SIM 3-wire)', '6.3 and Table 10 (I2C address, SUB MSB, IF_ADD_INC)',
      'Table 15 (register map, defaults)', '8.1 (INTERRUPT_CFG)', '8.4 (WHO_AM_I 0xB1)', '8.5 and Tables 18-20 (CTRL_REG1, ODR, LPF, BDU)', '8.6 (CTRL_REG2: SWRESET list, ONE_SHOT)',
      '8.7-8.8 (CTRL_REG3, FIFO_CTRL)', '8.12-8.13 (RPDS subtraction)', '8.17 (STATUS)', '8.18-8.22 (PRESS_OUT, TEMP_OUT)'],
  }],
  address: { default: 0x5d, allowed: [0x5c, 0x5d], hint: '0x5c (SA0 low) | 0x5d (SA0 high)' },
  quantities: {
    pressure: { min: 260, max: 1260, default: 1013.25, unit: 'hPa', description: 'Absolute pressure at the sensor (operating range).' },
    temperature: { min: -40, max: 85, default: 25, unit: '°C', description: 'Temperature at the sensor (operating range).' },
  },
  registers: {
    intCfg: { reset: 0 }, thsL: { reset: 0 }, thsH: { reset: 0 }, whoami: { reset: 0xb1 }, ctrl1: { reset: 0 }, prevCtrl1: { reset: 0 }, ctrl2: { reset: 0x10 }, ctrl3: { reset: 0 },
    fifoCtrl: { reset: 0 }, refXl: { reset: 0 }, refL: { reset: 0 }, refH: { reset: 0 }, rpdsL: { reset: 0 }, rpdsH: { reset: 0 }, resConf: { reset: 0 },
    intSource: { reset: 0 }, fifoStatus: { reset: 0 }, pda: { reset: 0 }, tda: { reset: 0 }, por: { reset: 0 }, tor: { reset: 0 },
    press: { reset: 0 }, temp: { reset: 0 }, nP: { reset: 0 }, nT: { reset: 0 }, fresh: { reset: 1 }, locked: { reset: 0 }, pending: { reset: 0 },
  },
  measurements: {
    sample: { timeUs: [ODR, ['table', { lit: PERIOD_US.concat([0, 0]) }]], sample: 'end', fields: { p: PRESS, t: TEMP } },
    now: { timeUs: 0, sample: 'end', fields: { p: PRESS, t: TEMP } },
  },
  programs: {
    ...CONTINUOUS,
    oneShot: { start: 'conv', measure: 'now', repeat: 'once', done: [...SAMPLE, { reg: 'ctrl2', set: ['r.ctrl2', ['andNot', 0x01]] }] },
  },
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next', incrementWhen: ['r.ctrl2', ['and', 0x10], ['ne', 0]] },
  /* SPI（6.2 节）：支持模式 0 与模式 3；bit7 = R/W（1 读、0 写）、bit6..0 = AD6..0；CTRL_REG1.SIM（bit0）= 1 时 3 线模式，SDO 不驱动 */
  spi: {
    mode: [0, 3],
    header: { read: { mask: 0x80, match: 0x80 }, burst: 'always', address: { mask: 0x7f } },
    miso: ['r.ctrl1', ['and', 0x01], ['eq', 0]],
  },
  map,
  state: {
    pressure: 'q.pressure', temperature: 'q.temperature', odr: ODR, bdu: BDU, press: 'r.press', temp: 'r.temp', locked: 'r.locked',
    measurements: 'c.measurements', writes: 'c.writes', ignored: 'c.ignored', unmodeled: 'c.unmodeled',
  },
};
