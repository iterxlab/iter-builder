/**
 * [INPUT]: ./engine.mjs 的 describedSpiDevice；两份描述文件均为可 JSON 序列化的纯数据。
 * [OUTPUT]: 对外提供 bmp580 描述文件（Bosch BMP580 气压/温度传感器，I2C），另导出 bmp580SpiDescriptor 与 bmp580Spi（四线 SPI，§5.4–5.5）。
 * [POS]: sim/devices/described 的寄存器指针型气压计，片上已补偿输出（不需要反解）；依据 Bosch Sensortec《BMP580 Datasheet》BST-BMP580-DS004-02（文档修订 1.2）：
 *        I2C 地址 0x46（SDO 低）/ 0x47（SDO 高）（5.6 节）；读写都按字节自动递增，寄存器地址只用低 7 位（5.4、5.6.1 节）。
 *        复位值（7.1–7.35 节）：CHIP_ID 0x50、REV_ID 0x32、DRIVE_CONFIG 0x30、INT_CONFIG 0x30、DSP_CONFIG 0x03、ODR_CONFIG 0x70、数据寄存器 0x7F7F7F，其余 0；
 *        上电或软复位完成后 INT_STATUS = 0x10（por，4.3.9 节）、STATUS 的 nvm_rdy = 1、nvm_err = 0；INT_STATUS 读清（7.21 节）。
 *        数据（4.5 节、7.11–7.16 节）：温度 24 位补码 /2^16 °C，气压 24 位 /2^6 Pa，小端 XLSB/LSB/MSB。量程：气压 30..125 kPa（表 1）、温度 −40..85 °C（表 2）。
 *        电源模式（4.3 节、7.34 节）：pwr_mode 0 STANDBY、1 NORMAL（按 ODR 表的频率）、2 FORCED（一次后回 STANDBY，pwr_mode 读 0）、3 CONTINUOUS（连续不停）；
 *        进入测量模式后先经 t_startup 3 ms（从 DEEP STANDBY 4 ms，表 4），一次测量 tconv_t(osr_t) + tconv_p(osr_p)（表 4 典型值；press_en = 0 只测温度，4.4.1 节）；
 *        NORMAL/CONTINUOUS 中改 osr/press_en/odr 后经 treconf 3 ms 重新开始（4.4.3 节）；模式之间必须先回 STANDBY（4.3 节）。
 *        DEEP STANDBY（4.3.2 节）：deep_dis = 0、odr < 5 Hz、FIFO 关、两路 IIR 旁路时才进入；复位后处于其中。
 *        IIR（4.4.4 节、表 10、7.28 节）：x = (x₋₁ × c + x_in) / (c + 1)，c = 0/1/3/7/15/31/63/127；进入 NORMAL/CONTINUOUS 时复位（首个值即初值），FORCED 由 iir_flush_forced_en 复位；
 *        DSP_CONFIG 的 shdw_sel_iir_t/p 选择数据寄存器给滤波后还是滤波前的值（4.5 节、7.27 节）；IIR 与 FIFO 配置只能在 STANDBY 写，非 STANDBY 时的写丢失（4.3.8 节）。
 *        影子寄存器（4.5.1 节）：读突发进行中到来的新结果先进影子，突发结束后一并更新。
 *        中断（7.5、7.6、7.21 节）：INT_SOURCE 的 drdy 使能后，新数据置 INT_STATUS.drdy；INT 引脚 int_en = 1 时按极性与推挽/开漏输出“已使能的状态位或 por”是否置位（锁存模式）。
 *        数据手册没写的按最少假设：码值四舍五入；IIR 以实数递推、输出时量化；press_en = 0 时气压寄存器保持；NORMAL 第 k 个结果在 起点 + t_startup + k/ODR + 测量时间 完成；
 *        软复位与上电期间（tsoft_res 2 ms、t_powup 2 ms）的总线应答不建模（库按手册等待）；从 STANDBY 切模式立即生效；I2C 影子窗口从写数据寄存器指针到这次事务的 STOP。
 *        不建模（计 unmodeled）：FIFO（fifo_frame_sel ≠ 0、FIFO 中断）、超量程（OOR）中断、脉冲模式 INT、NVM 命令（CMD 非 0xB6）、不经 STANDBY 直接换模式；
 *        OSR/ODR 不合法时的缺省 OSR（只影响噪声与时间，OSR_EFF 0x38 不映射）、NVM 与 FIFO 数据寄存器（0x29、0x2B..0x2D）与其余保留地址不映射，访问计 unmodeled。
 *        四线 SPI 模式 0/3；电路类型决定接口。仿真约定连续写数据字节地址自增（手册 5.5.2 的突发写逐字节携带地址）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { describedSpiDevice } from './engine.mjs';

const MODE = ['r.odrConfig', ['and', 3]];
const STANDBY = [MODE, ['eq', 0]];
const OSR_T = ['r.osrConfig', ['and', 7]];
const OSR_P = ['r.osrConfig', ['shr', 3], ['and', 7]];
const PRESS_EN = ['r.osrConfig', ['and', 0x40], ['ne', 0]];
/* 表 4 典型转换时间（µs） */
const TCONV_T = [OSR_T, ['table', { lit: [1000, 1100, 1500, 2100, 3300, 5800, 10800, 20800] }]];
const TCONV_P = [OSR_P, ['table', { lit: [1000, 1700, 2900, 5400, 10400, 20400, 40400, 80400] }]];
const CONV = [TCONV_T, ['add', [PRESS_EN, ['if', TCONV_P, 0]]]];
/* 7.34 节 ODR 表（Hz），码 0x00..0x1F */
const ODR_HZ = [240, 218.537, 199.111, 179.2, 160, 149.333, 140, 129.855, 120, 110.164, 100.299, 89.6, 80, 70, 60, 50.056, 45.025, 40, 35, 30, 25.005, 20, 15, 10,
  5, 4, 3, 2, 1, 0.5, 0.25, 0.125];
const ODR = ['r.odrConfig', ['shr', 2], ['and', 0x1f]];
/* DEEP STANDBY 条件（4.3.2 节）：按写入前的寄存器判断上一状态 */
const DEEP = ['r.odrConfig', ['and', 0x80], ['eq', 0],
  ['if', [ODR, ['gt', 0x18], ['if', ['r.dspIir', ['eq', 0], ['if', ['r.fifoSel', ['and', 3], ['eq', 0]], false]], false]], false]];
const COEF = (shift) => ['r.dspIir', ['shr', shift], ['and', 7], ['table', { lit: [0, 1, 3, 7, 15, 31, 63, 127] }]];
const IIR = (state, input, shift) => [state, ['mul', COEF(shift)], ['add', input], ['div', [COEF(shift), ['add', 1]]]];
const TCODE = (t) => [t, ['mul', 65536], ['round'], ['clamp', -8388608, 8388607], ['twos', 24]];
const PCODE = (p) => [p, ['mul', 64], ['round'], ['clamp', 0, 0xffffff]];

/* 一次测量完成：IIR 递推（或复位）、选择滤波前后的值、影子或直接装入、drdy */
const SAMPLE = [
  { if: 'r.iirReset', then: [{ reg: 'fT', set: 'f.t' }, { reg: 'fP', set: 'f.p' }, { reg: 'iirReset', set: 0 }],
    else: [{ reg: 'fT', set: IIR('r.fT', 'f.t', 0) }, { if: PRESS_EN, then: [{ reg: 'fP', set: IIR('r.fP', 'f.p', 3) }] }] },
  { reg: 'nT', set: TCODE(['r.dspConfig', ['and', 0x08], ['ne', 0], ['if', 'r.fT', 'f.t']]) },
  { reg: 'nP', set: [PRESS_EN, ['if', PCODE(['r.dspConfig', ['and', 0x20], ['ne', 0], ['if', 'r.fP', 'f.p']]), 'r.nP']] },
  { if: 'r.burst', then: [{ reg: 'pending', set: 1 }], else: [{ reg: 'temp', set: 'r.nT' }, { reg: 'press', set: 'r.nP' }] },
  { if: ['r.intSource', ['and', 1], ['ne', 0]], then: [{ reg: 'intStatus', set: ['r.intStatus', ['or', 1]] }] },
];

const NORMAL_PROGRAMS = Object.fromEntries(ODR_HZ.map((hz, k) => [`normal${k}`,
  { start: 'meas', measure: 'first', repeat: 'periodic', periodUs: 1e6 / hz, done: SAMPLE }]));
const START_NORMAL = ODR_HZ.map((_, k) => ({ if: [ODR, ['eq', k]], then: [{ program: `normal${k}` }] }));
/* 开始请求的模式；startup 已按上一状态写好 */
const START = [
  { if: [MODE, ['eq', 1]], then: [{ reg: 'iirReset', set: 1 }, ...START_NORMAL] },
  { if: [MODE, ['eq', 2]], then: [{ if: ['r.dspConfig', ['and', 0x04], ['ne', 0]], then: [{ reg: 'iirReset', set: 1 }] }, { program: 'forced' }] },
  { if: [MODE, ['eq', 3]], then: [{ reg: 'iirReset', set: 1 }, { program: 'contFirst' }] },
];
/* 运行中改 OSR / ODR：treconf 3 ms 后按新设置重新开始，滤波状态保留 */
const RECONF = [{ if: [MODE, ['eq', 1]], then: [{ reg: 'startup', set: 3000 }, ...START_NORMAL] },
  { if: [MODE, ['eq', 3]], then: [{ reg: 'startup', set: 3000 }, { program: 'contFirst' }] }];

const ODR_WRITE = [
  { reg: 'prev', set: 'r.odrConfig' },
  { reg: 'startup', set: [DEEP, ['if', 4000, 3000]] },
  {
    if: ['r.prev', ['and', 3], ['eq', 0]],
    then: [{ reg: 'odrConfig', set: 'v' }, { if: STANDBY, else: START }],
    else: [{
      if: ['v', ['and', 3], ['eq', 0]],
      then: [{ reg: 'odrConfig', set: 'v' }, { stop: 'meas' }],
      else: [{
        if: ['v', ['and', 3], ['eq', ['r.prev', ['and', 3]]]],
        then: [{ reg: 'odrConfig', set: 'v' }, { if: ['v', ['xor', 'r.prev'], ['and', 0x7c], ['ne', 0]], then: RECONF }],
        else: [{ unmodeled: 'power mode change without going through STANDBY (Section 4.3)' }],
      }],
    }],
  },
];

const ASSERTED = ['r.intStatus', ['and', ['r.intSource', ['and', 0x0f], ['or', 0x10]]], ['ne', 0]];
const INT_LEVEL = [ASSERTED, ['if', ['r.intConfig', ['and', 2], ['ne', 0], ['if', 1, 0]], ['r.intConfig', ['and', 2], ['ne', 0], ['if', 0, 1]]]];
const INT_DRIVE = ['r.intConfig', ['and', 0x08], ['ne', 0],
  ['if', [INT_LEVEL, ['eq', 1], ['if', ['r.intConfig', ['and', 0x04], ['ne', 0], ['if', null, 1]], 0]], null]];

const dataByte = (at, reg, shift) => ({ at, register: reg, access: 'r', read: [`r.${reg}`, ['shr', shift], ['and', 0xff]], onPointer: [{ reg: 'burst', set: 1 }] });
const constant = (at, register) => ({ at, register, access: 'r' });

const bmp580 = {
  type: 'bmp580',
  title: 'Bosch BMP580 barometric pressure and temperature sensor (I2C)',
  chips: ['BMP580'],
  datasheet: [{
    name: 'Bosch Sensortec BMP580 Datasheet', version: 'BST-BMP580-DS004-02 (document revision 1.2)',
    url: 'https://cdn-shop.adafruit.com/product-files/6411/BMP580.pdf',
    sections: ['Table 1 (pressure range 30..125 kPa)', 'Table 2 (temperature range, resolution 1/65536)', 'Table 4 (t_powup, t_startup, treconf, tstandby, tsoft_res, tconv_p, tconv_t)',
      '4.3 and 4.3.1-4.3.10 (power modes, deep standby, mode transitions, write restrictions, post-power-up, soft reset)', '4.4.1-4.4.4 and Table 10 (measurement enable, OSR, reconfiguration, IIR filter)',
      '4.5 and 4.5.1 (data registers, shadowing)', '5.4 and 5.6 (address increment, I2C address 0x46/0x47, 7-bit register address)',
      '7.1-7.9 (IDs, interface, interrupt config/source, FIFO)', '7.11-7.16 (data registers)', '7.21-7.22 (INT_STATUS clear-on-read, STATUS)', '7.27-7.28 (DSP_CONFIG, DSP_IIR)',
      '7.29-7.32 (OOR)', '7.33-7.34 (OSR_CONFIG, ODR_CONFIG and ODR table)'],
  }],
  address: { default: 0x46, allowed: [0x46, 0x47], hint: '0x46 (SDO low) | 0x47 (SDO high)' },
  quantities: {
    pressure: { min: 30000, max: 125000, default: 101325, unit: 'Pa', description: 'Absolute pressure at the sensor (Table 1 range).' },
    temperature: { min: -40, max: 85, default: 25, unit: '°C', description: 'Temperature at the sensor.' },
  },
  registers: {
    chipId: { reset: 0x50 }, revId: { reset: 0x32 }, chipStatus: { reset: 0 }, driveConfig: { reset: 0x30 }, intConfig: { reset: 0x30 }, intSource: { reset: 0 },
    fifoConfig: { reset: 0 }, fifoCount: { reset: 0 }, fifoSel: { reset: 0 }, zero: { reset: 0 }, intStatus: { reset: 0x10 }, status: { reset: 0x02 },
    dspConfig: { reset: 0x03 }, dspIir: { reset: 0 }, oorThrL: { reset: 0 }, oorThrH: { reset: 0 }, oorRange: { reset: 0 }, oorConfig: { reset: 0 },
    osrConfig: { reset: 0 }, odrConfig: { reset: 0x70 }, cmd: { reset: 0 },
    temp: { reset: 0x7f7f7f }, press: { reset: 0x7f7f7f }, nT: { reset: 0x7f7f7f }, nP: { reset: 0x7f7f7f }, fT: { reset: 0 }, fP: { reset: 0 },
    iirReset: { reset: 1 }, burst: { reset: 0 }, pending: { reset: 0 }, prev: { reset: 0 }, startup: { reset: 3000 },
  },
  measurements: {
    first: { timeUs: ['r.startup', ['add', CONV]], sample: 'end', fields: { t: 'q.temperature', p: 'q.pressure' } },
    next: { timeUs: CONV, sample: 'end', fields: { t: 'q.temperature', p: 'q.pressure' } },
  },
  programs: {
    ...NORMAL_PROGRAMS,
    forced: { start: 'meas', measure: 'first', repeat: 'once', done: [...SAMPLE, { reg: 'odrConfig', set: ['r.odrConfig', ['andNot', 3]] }] },
    contFirst: { start: 'meas', measure: 'first', repeat: 'once', done: SAMPLE, then: [{ program: 'contRun' }] },
    contRun: { start: 'meas', measure: 'next', repeat: 'continuous', done: SAMPLE },
  },
  pins: { int: { kind: 'digital', drive: INT_DRIVE } },
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next', wrap: 0x80 },
  /* 影子：突发结束（STOP）时把突发期间到来的结果装进数据寄存器 */
  onStop: [{ if: 'r.pending', then: [{ reg: 'temp', set: 'r.nT' }, { reg: 'press', set: 'r.nP' }, { reg: 'pending', set: 0 }] }, { reg: 'burst', set: 0 }],
  map: [
    constant(0x01, 'chipId'), constant(0x02, 'revId'), constant(0x11, 'chipStatus'),
    { at: 0x13, register: 'driveConfig', writable: 0xfb },
    { at: 0x14, register: 'intConfig', onWrite: [{ if: ['r.intConfig', ['and', 0x09], ['eq', 0x08]], then: [{ unmodeled: 'pulsed INT mode is not modeled' }] }] },
    { at: 0x15, register: 'intSource', writable: 0x0f, onWrite: [{ if: ['r.intSource', ['and', 0x0e], ['ne', 0]], then: [{ unmodeled: 'FIFO and out-of-range interrupts are not modeled' }] }] },
    { at: 0x16, register: 'fifoConfig', writable: 0x3f, writeWhen: STANDBY },
    constant(0x17, 'fifoCount'),
    { at: 0x18, register: 'fifoSel', writable: 0x1f, writeWhen: STANDBY, onWrite: [{ if: ['r.fifoSel', ['and', 3], ['ne', 0]], then: [{ unmodeled: 'FIFO is not modeled' }] }] },
    constant(0x1c, 'zero'),
    dataByte(0x1d, 'temp', 0), dataByte(0x1e, 'temp', 8), dataByte(0x1f, 'temp', 16),
    dataByte(0x20, 'press', 0), dataByte(0x21, 'press', 8), dataByte(0x22, 'press', 16),
    constant(0x23, 'zero'), constant(0x24, 'zero'), constant(0x25, 'zero'), constant(0x26, 'zero'),
    { at: 0x27, register: 'intStatus', access: 'r', onRead: [{ reg: 'intStatus', set: 0 }] },
    constant(0x28, 'status'),
    { at: 0x30, register: 'dspConfig', writable: 0xfc, writeWhen: STANDBY },
    { at: 0x31, register: 'dspIir', writable: 0x3f, writeWhen: STANDBY },
    { at: 0x32, register: 'oorThrL' }, { at: 0x33, register: 'oorThrH' }, { at: 0x34, register: 'oorRange' }, { at: 0x35, register: 'oorConfig', writable: 0xc1 },
    { at: 0x36, register: 'osrConfig', writable: 0x7f, onWrite: [{ if: [STANDBY, ['not']], then: RECONF }] },
    { at: 0x37, register: 'odrConfig', writable: 0, onWrite: ODR_WRITE },
    {
      at: 0x7e, register: 'cmd', access: 'w',
      onWrite: [{ if: ['v', ['eq', 0xb6]], then: [{ reset: true }], else: [{ unmodeled: 'CMD other than soft reset (NVM commands) is not modeled' }] }],
    },
  ],
  state: {
    pressure: 'q.pressure', temperature: 'q.temperature', mode: MODE, odr: ODR, osrConfig: 'r.osrConfig', dspIir: 'r.dspIir',
    temp: 'r.temp', press: 'r.press', intStatus: 'r.intStatus', measuring: 'run.meas',
    measurements: 'c.measurements', writes: 'c.writes', ignored: 'c.ignored', unmodeled: 'c.unmodeled',
  },
};

export default bmp580;

const { address, onStop, ...shared } = bmp580;
export const bmp580SpiDescriptor = {
  ...shared,
  type: 'bmp580-spi',
  title: 'Bosch BMP580 barometric pressure and temperature sensor (4-wire SPI)',
  datasheet: [{ ...shared.datasheet[0], sections: [...shared.datasheet[0].sections, '5.4–5.5 (SPI addressing, read and write transactions)'] }],
  // The engine preloads the first byte at the header. Its first SPI read effect runs
  // after that data byte, so shadowing starts there and lasts until CS rises.
  map: shared.map.map(({ onPointer, ...entry }) => onPointer ? { ...entry, onRead: onPointer } : entry),
  spi: {
    mode: [0, 3],
    header: { read: { mask: 0x80, match: 0x80 }, address: { mask: 0x7f }, burst: 'always' },
    onRelease: onStop,
  },
  state: {
    ...shared.state,
    osrConfig: ['r.osrConfig', ['and', 0xff]], dspIir: ['r.dspIir', ['and', 0xff]],
    temp: ['r.temp', ['and', 0xffffff]], press: ['r.press', ['and', 0xffffff]], intStatus: ['r.intStatus', ['and', 0xff]],
  },
};
export const bmp580Spi = describedSpiDevice(bmp580SpiDescriptor);
