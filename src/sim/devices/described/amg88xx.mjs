/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 amg8833 描述文件（Panasonic Grid-EYE AMG8833 8×8 红外阵列传感器，I2C），由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的寄存器指针型热像传感器；依据 Panasonic《SPECIFICATIONS FOR Infrared Array Sensor "Grid-EYE" AMG88**》（REFERENCE ONLY，2011-08-30）：
 *        地址 1101 000 / 1101 001（AD_SELECT 接 GND / VDD → 0x68 / 0x69，第 9 页）；上电 50 ms 后可通信（Setup Time 典型 50 ms）。
 *        寄存器（第 10–17 页）：0x00 PCTL（00 正常、10 睡眠、20/21 待机 60 s / 10 s 间歇）、0x01 RST（只写：30 标志复位，其它值初始复位）、0x02 FPSC（bit0：1 = 1 FPS，0 = 10 FPS）、
 *        0x03 INTC、0x04 STAT（只读：bit3 OVF_THS、bit2 OVF_IRS、bit1 INTF）、0x05 SCLR（只写，写 1 清对应标志，写后自动回 0）、0x07 AVE（bit5 两次滑动平均）、
 *        0x08..0x0D 中断上下限与迟滞、0x0E/0x0F 热敏电阻（12 位“符号 + 绝对值”、0.0625 °C/LSB，+25 °C = 0x190、−20 °C = 0x940）、0x10..0x17 中断像素表（只读）、
 *        0x80..0xFF 像素 1..64 的温度（低字节在前，12 位补码、0.25 °C/LSB，+25 °C = 0x064、−25 °C = 0xF9C），64 个像素按帧率一次整体更新（第 14 页补充）。
 *        测量范围（第 3 页）：被测物 −20..100 °C、热敏电阻 −20..80 °C；码 = round(温度 / LSB)，像素钳在 12 位补码范围，热敏电阻按符号 + 绝对值编码。
 *        初始复位（RST 非 30）回到全部初始值；标志复位（30）只清 STAT 与中断表（第 10 页）。
 *        数据手册没写的按最少假设：正常模式下第一帧在一个帧周期之后；首帧前数据为 0；切帧率从下一帧起生效；AVE 只存不改读数（两次滑动平均要按手册第 12 页的
 *        0x1F 解锁序列设置，0x1F 是保留地址，写它计 unmodeled）；溢出标志不置位（被测温度限定在可编码范围内）。
 *        不建模：中断引擎（INTC 置位计 unmodeled，中断表恒 0、INT 脚不驱动）、睡眠与待机（进入时计 unmodeled 并停帧；手册说睡眠中读无效）、噪声与视场。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const PIXELS = 64;
const pix = (i) => `p${i + 1}`;
const PIXEL_CODE = (q) => [q, ['div', 0.25], ['round'], ['clamp', -2048, 2047], ['twos', 12]];
/* 热敏电阻：符号位 bit11 + 11 位绝对值 */
const THERM_CODE = ['q.thermistor', ['abs'], ['div', 0.0625], ['round'], ['clamp', 0, 2047], ['or', ['q.thermistor', ['lt', 0], ['if', 0x800, 0]]]];
const FIELDS = Object.fromEntries([...Array.from({ length: PIXELS }, (_, i) => [pix(i), PIXEL_CODE(`q.${pix(i)}`)]), ['thermistor', THERM_CODE]]);
const FRAME = [...Array.from({ length: PIXELS }, (_, i) => ({ reg: pix(i), set: `f.${pix(i)}` })), { reg: 'tth', set: 'f.thermistor' }];
const PERIOD = ['r.fpsc', ['and', 1], ['if', 1_000_000, 100_000]];

const registers = {
  pctl: { reset: 0 }, fpsc: { reset: 0 }, intc: { reset: 0 }, stat: { reset: 0 }, ave: { reset: 0 }, tth: { reset: 0 },
  inthl: { reset: 0 }, inthh: { reset: 0 }, intll: { reset: 0 }, intlh: { reset: 0 }, ihysl: { reset: 0 }, ihysh: { reset: 0 }, intTable: { reset: 0 }, scratch: { reset: 0 },
  ...Object.fromEntries(Array.from({ length: PIXELS }, (_, i) => [pix(i), { reset: 0 }])),
};
const RESTART = [{ stop: 'frame' }, { if: ['r.pctl', ['eq', 0]], then: [{ program: 'frames' }] }];

export default {
  type: 'amg8833',
  title: 'Panasonic Grid-EYE AMG8833 8x8 infrared array sensor (I2C)',
  chips: ['AMG8833'],
  datasheet: [{
    name: 'Panasonic SPECIFICATIONS FOR Infrared Array Sensor "Grid-EYE" AMG88**', version: 'Reference only, August 30, 2011',
    url: 'https://cdn-learn.adafruit.com/assets/assets/000/043/261/original/Grid-EYE_SPECIFICATIONS(Reference).pdf',
    sections: ['Page 3 (frame rate, resolution 0.25 / 0.0625 C, temperature ranges, setup time 50 ms)', 'Page 9 (I2C slave address by AD_SELECT)', 'Pages 10-13 (PCTL, RST, FPSC, INTC, STAT, SCLR, AVE, INTHL..IHYSH, thermistor)',
      'Page 14 (temperature registers, two\'s complement, renewal in a lump)', 'Pages 15-17 (register map)'],
  }],
  address: { default: 0x69, allowed: [0x68, 0x69], hint: '0x68 (AD_SELECT GND) | 0x69 (AD_SELECT VDD)' },
  quantities: {
    ...Object.fromEntries(Array.from({ length: PIXELS }, (_, i) => [pix(i), { min: -20, max: 100, default: 24, unit: '°C', description: `Object temperature seen by pixel ${i + 1} (row ${Math.floor(i / 8) + 1}, column ${(i % 8) + 1}).` }])),
    thermistor: { min: -20, max: 80, default: 25, unit: '°C', description: 'Sensor body temperature (thermistor).' },
  },
  powerUpUs: 50_000,
  registers,
  measurements: { frame: { timeUs: PERIOD, sample: 'end', fields: FIELDS } },
  programs: { frames: { start: 'frame', measure: 'frame', repeat: 'continuous', done: FRAME } },
  powerUp: [{ program: 'frames' }],
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next' },
  map: [
    {
      at: 0x00, register: 'pctl',
      onWrite: [{ if: ['v', ['ne', 0]], then: [{ unmodeled: 'sleep / stand-by modes are not modeled' }] }, ...RESTART],
    },
    {
      at: 0x01, register: 'scratch', access: 'w',
      onWrite: [{ if: ['v', ['eq', 0x30]], then: [{ reg: 'stat', set: 0 }, { reg: 'intTable', set: 0 }], else: [{ reset: true }, { stop: 'frame' }, { program: 'frames' }] }],
    },
    { at: 0x02, register: 'fpsc', writable: 0x01 },
    { at: 0x03, register: 'intc', writable: 0x03, onWrite: [{ if: ['v', ['and', 1]], then: [{ unmodeled: 'interrupt engine is not modeled' }] }] },
    { at: 0x04, register: 'stat', access: 'r' },
    { at: 0x05, register: 'scratch', access: 'w', onWrite: [{ reg: 'stat', set: ['r.stat', ['andNot', ['v', ['and', 0x0e]]]] }] },
    { at: 0x07, register: 'ave', writable: 0x20 },
    { at: 0x08, register: 'inthl' }, { at: 0x09, register: 'inthh', writable: 0x0f }, { at: 0x0a, register: 'intll' }, { at: 0x0b, register: 'intlh', writable: 0x0f },
    { at: 0x0c, register: 'ihysl' }, { at: 0x0d, register: 'ihysh', writable: 0x0f },
    { at: 0x0e, register: 'tth', access: 'r', read: ['r.tth', ['and', 0xff]] }, { at: 0x0f, register: 'tth', access: 'r', read: ['r.tth', ['shr', 8]] },
    ...Array.from({ length: 8 }, (_, i) => ({ at: 0x10 + i, register: 'intTable', access: 'r', read: 0 })),
    ...Array.from({ length: PIXELS }, (_, i) => [
      { at: 0x80 + 2 * i, register: pix(i), access: 'r', read: [`r.${pix(i)}`, ['and', 0xff]] },
      { at: 0x81 + 2 * i, register: pix(i), access: 'r', read: [`r.${pix(i)}`, ['shr', 8]] },
    ]).flat(),
  ],
  state: {
    pixels: 64, frameMs: [PERIOD, ['div', 1000]], mode: ['r.pctl', ['add', 0]], thermistorRaw: ['r.tth', ['add', 0]],
    firstPixelRaw: ['r.p1', ['add', 0]], measurements: 'c.measurements', unmodeled: 'c.unmodeled',
  },
};
