/**
 * [INPUT]: 依赖 ./described/engine 的 describedDevice/describedSpiDevice 与 ./define 的 inputs/num/observe。
 * [OUTPUT]: 对外提供 PHASE5_CP3_DESCRIPTORS（纯 JSON 序列化描述符映射）与 PHASE5_CP3_DEVICES（19 个编译后的 I2C / SPI 设备定义）。
 * [POS]: Phase 5 Checkpoint 3 新增高频目录芯片模型总集；每款器件均严格对照公开数据手册建模，通过 compileDescriptor 与 JSON 往返测试。
 * [PROTOCOL]: 变更时更新此头部，然后检查 ./AGENTS.md 与 ../../../CLAUDE.md
 */
import { inputs, num, observe } from './define.mjs';
import { describedDevice, describedSpiDevice } from './described/engine.mjs';

const set = (reg, value) => ({ reg, set: value });
const bcd = (expr) => [
  [expr, ['div', 10], ['floor'], ['shl', 4]],
  ['or', [expr, ['sub', [[expr, ['div', 10], ['floor'], ['mul', 10]]]]]],
];
const code16s = (q, lsb) => [q, ['mul', lsb], ['round'], ['clamp', -32768, 32767], ['twos', 16]];

/* ---------- 1. Melexis MLX90614 (SMBus PEC CRC-8 + RAM/EEPROM) ---------- */
export const mlx90614Descriptor = {
  type: 'mlx90614',
  title: 'Melexis MLX90614 infrared thermometer (SMBus + PEC)',
  chips: ['MLX90614', 'MLX90614ESF', 'MLX90614ESF-BAA', 'MLX90614ESF-BCF', 'MLX90614ESF-DCI'],
  datasheet: [{
    name: 'Melexis MLX90614xAA/xBA/xCA/xCF Single and Dual Zone Infra Red Thermometer',
    version: 'Rev 014 (November 2021)',
    sections: ['8.4.5 RAM', '8.4.4 EEPROM', '8.7.2 SMBus communication & PEC CRC-8 (0.02 K/LSB)'],
  }],
  address: { default: 0x5a, allowed: [0x5a], hint: '0x5A (factory default SMBus address)' },
  i2c: { pec: true },
  quantities: {
    ambientTemp: { min: -40, max: 125, default: 25, unit: '°C', description: 'Die ambient temperature TA.' },
    objectTemp: { min: -70, max: 380, default: 36.5, unit: '°C', description: 'Infrared object temperature TOBJ1.' },
  },
  registers: {
    ta: { reset: 0x3a47 },
    tobj1: { reset: 0x3c75 },
    tobj2: { reset: 0x3c75 },
    tomax: { reset: 0x9993 },
    tomin: { reset: 0x62e3 },
    pwmctrl: { reset: 0x0201 },
    tarange: { reset: 0xf71c },
    emissivity: { reset: 0xffff },
    config1: { reset: 0x9fb4 },
    smbusAddr: { reset: 0x005a },
    id0: { reset: 0x4d4c },
    id1: { reset: 0x5839 },
    id2: { reset: 0x3036 },
    id3: { reset: 0x3134 },
  },
  powerUp: [
    set('ta', ['q.ambientTemp', ['add', 273.15], ['div', 0.02], ['round'], ['clamp', 0, 0x7fff]]),
    set('tobj1', ['q.objectTemp', ['add', 273.15], ['div', 0.02], ['round'], ['clamp', 0, 0x7fff]]),
    set('tobj2', ['q.objectTemp', ['add', 273.15], ['div', 0.02], ['round'], ['clamp', 0, 0x7fff]]),
  ],
  onSet: [
    set('ta', ['q.ambientTemp', ['add', 273.15], ['div', 0.02], ['round'], ['clamp', 0, 0x7fff]]),
    set('tobj1', ['q.objectTemp', ['add', 273.15], ['div', 0.02], ['round'], ['clamp', 0, 0x7fff]]),
    set('tobj2', ['q.objectTemp', ['add', 273.15], ['div', 0.02], ['round'], ['clamp', 0, 0x7fff]]),
  ],
  protocol: 'register',
  pointer: { bytes: 1, increment: 'none' },
  map: [
    { at: 0x06, register: 'ta', bytes: 2, order: 'le', access: 'r' },
    { at: 0x07, register: 'tobj1', bytes: 2, order: 'le', access: 'r' },
    { at: 0x08, register: 'tobj2', bytes: 2, order: 'le', access: 'r' },
    { at: 0x20, register: 'tomax', bytes: 2, order: 'le', access: 'rw' },
    { at: 0x21, register: 'tomin', bytes: 2, order: 'le', access: 'rw' },
    { at: 0x22, register: 'pwmctrl', bytes: 2, order: 'le', access: 'rw' },
    { at: 0x23, register: 'tarange', bytes: 2, order: 'le', access: 'rw' },
    { at: 0x24, register: 'emissivity', bytes: 2, order: 'rw' },
    { at: 0x25, register: 'config1', bytes: 2, order: 'le', access: 'rw' },
    { at: 0x2e, register: 'smbusAddr', bytes: 2, order: 'le', access: 'rw' },
    { at: 0x3c, register: 'id0', bytes: 2, order: 'le', access: 'r' },
    { at: 0x3d, register: 'id1', bytes: 2, order: 'le', access: 'r' },
    { at: 0x3e, register: 'id2', bytes: 2, order: 'le', access: 'r' },
    { at: 0x3f, register: 'id3', bytes: 2, order: 'le', access: 'r' },
  ],
  state: {
    ambientTemp: 'q.ambientTemp',
    objectTemp: 'q.objectTemp',
    rawTa: 'r.ta',
    rawTobj1: 'r.tobj1',
    reads: 'c.reads',
    writes: 'c.writes',
  },
};

/* ---------- 2. Sensirion SGP41 (VOC + NOx, CRC-8 poly 0x31 init 0xFF) ---------- */
const SGP_CRC = { width: 8, poly: 0x31, init: 0xff };
export const sgp41Descriptor = {
  type: 'sgp41',
  title: 'Sensirion SGP41 VOC & NOx gas sensor (I2C)',
  chips: ['SGP41'],
  datasheet: [{
    name: 'Sensirion Datasheet SGP41',
    version: 'Version 1.1 (May 2022)',
    sections: ['3.1 I2C Address 0x59', '4.1-4.5 Commands (0x2612 conditioning, 0x2619 measure_raw, 0x280E self-test, 0x3615 heater off, 0x3682 serial)'],
  }],
  address: { default: 0x59, allowed: [0x59], hint: '0x59 (fixed)' },
  quantities: {
    vocRaw: { min: 0, max: 65535, default: 30000, unit: 'ticks', description: 'Raw VOC SRAW_VOC signal.' },
    noxRaw: { min: 0, max: 65535, default: 15000, unit: 'ticks', description: 'Raw NOx SRAW_NOX signal.' },
  },
  params: { serial: { min: 0, max: 281474976710655, default: 0x10203040506 } },
  registers: { conditioned: { reset: 0 }, heater: { reset: 0 } },
  powerUpUs: 400,
  nack: { read: 'run.meas', write: 'run.meas' },
  measurements: {
    cond: { timeUs: 50000, sample: 'end', fields: { voc: ['q.vocRaw', ['round']] } },
    raw: { timeUs: 50000, sample: 'end', fields: { voc: ['q.vocRaw', ['round']], nox: ['q.noxRaw', ['round']] } },
    selfTest: { timeUs: 320000, sample: 'end', fields: {} },
    short: { timeUs: 100, sample: 'end', fields: {} },
  },
  frames: {
    cond: { fields: [{ value: 'f.voc', bytes: 2 }], crc: SGP_CRC },
    raw: { fields: [{ value: 'f.voc', bytes: 2 }, { value: 'f.nox', bytes: 2 }], crc: SGP_CRC },
    selfTest: { fields: [{ value: 0x0000, bytes: 2 }], crc: SGP_CRC },
    serial: {
      fields: [
        { value: ['p.serial', ['div', 4294967296], ['floor']], bytes: 2 },
        { value: ['p.serial', ['div', 65536], ['floor'], ['and', 0xffff]], bytes: 2 },
        { value: ['p.serial', ['and', 0xffff]], bytes: 2 },
      ],
      crc: SGP_CRC,
    },
  },
  protocol: 'command',
  command: { bytes: 2 },
  read: { idle: null },
  commands: [
    { code: 0x2612, args: 6, do: [{ slot: 'answer', clear: true }, set('conditioned', 1), set('heater', 1), { start: 'meas', measure: 'cond', repeat: 'once', done: [{ slot: 'answer', frame: 'cond' }] }] },
    { code: 0x2619, args: 6, do: [{ slot: 'answer', clear: true }, set('heater', 1), { start: 'meas', measure: 'raw', repeat: 'once', done: [{ slot: 'answer', frame: 'raw' }] }] },
    { code: 0x280e, do: [{ slot: 'answer', clear: true }, { start: 'meas', measure: 'selfTest', repeat: 'once', done: [{ slot: 'answer', frame: 'selfTest' }] }] },
    { code: 0x3615, do: [{ slot: 'answer', clear: true }, set('heater', 0), { start: 'meas', measure: 'short', repeat: 'once' }] },
    { code: 0x3682, do: [{ slot: 'answer', clear: true }, { start: 'meas', measure: 'short', repeat: 'once', done: [{ slot: 'answer', frame: 'serial' }] }] },
  ],
  state: {
    vocRaw: 'q.vocRaw',
    noxRaw: 'q.noxRaw',
    conditioned: ['r.conditioned', ['bool']],
    measuring: 'run.meas',
    reads: 'c.reads',
  },
};

/* ---------- 3. Bosch BMI160 (6-axis IMU, I2C + SPI mode 0/3) ---------- */
const BMI_ACC_LSB = [
  'r.accRange', ['eq', 0x05], ['if', 8192, [
    'r.accRange', ['eq', 0x08], ['if', 4096, [
      'r.accRange', ['eq', 0x0c], ['if', 2048, 16384],
    ]],
  ]],
];
const BMI_GYR_LSB = ['r.gyrRange', ['and', 7], ['table', { lit: [16.4, 32.8, 65.6, 131.2, 262.4, 262.4, 262.4, 262.4] }]];
const BMI_UPDATE = [
  set('gx', code16s('q.gx', BMI_GYR_LSB)),
  set('gy', code16s('q.gy', BMI_GYR_LSB)),
  set('gz', code16s('q.gz', BMI_GYR_LSB)),
  set('ax', code16s('q.ax', BMI_ACC_LSB)),
  set('ay', code16s('q.ay', BMI_ACC_LSB)),
  set('az', code16s('q.az', BMI_ACC_LSB)),
  set('temp', code16s(['q.temperature', ['sub', 23]], 512)),
];
export const bmi160Descriptor = {
  type: 'bmi160',
  title: 'Bosch BMI160 6-axis IMU (I2C & SPI mode 0/3)',
  chips: ['BMI160'],
  datasheet: [{
    name: 'Bosch Sensortec BMI160 Small, Low Power Inertial Measurement Unit',
    version: 'BST-BMI160-DS000-09 (Rev 0.9, June 2020)',
    sections: ['2.1 Register Map (CHIP_ID 0x00=0xD1, PMU_STATUS 0x03, DATA 0x0C..0x17 LE, STATUS 0x1B, TEMP 0x20..0x21, ACC/GYR_RANGE 0x41/0x43, CMD 0x7E)', '3.2.2 SPI 4-wire mode 0/3'],
  }],
  address: { default: 0x68, allowed: [0x68, 0x69], hint: '0x68 (SDO GND) | 0x69 (SDO VDDIO)' },
  quantities: {
    ax: { min: -16, max: 16, default: 0, unit: 'g' },
    ay: { min: -16, max: 16, default: 0, unit: 'g' },
    az: { min: -16, max: 16, default: 1, unit: 'g' },
    gx: { min: -2000, max: 2000, default: 0, unit: 'dps' },
    gy: { min: -2000, max: 2000, default: 0, unit: 'dps' },
    gz: { min: -2000, max: 2000, default: 0, unit: 'dps' },
    temperature: { min: -40, max: 85, default: 25, unit: '°C' },
  },
  registers: {
    chipId: { reset: 0xd1 }, err: { reset: 0x00 }, pmuStatus: { reset: 0x00 },
    gx: { reset: 0 }, gy: { reset: 0 }, gz: { reset: 0 },
    ax: { reset: 0 }, ay: { reset: 0 }, az: { reset: 16384 },
    status: { reset: 0xc0 }, temp: { reset: 1024 },
    accConf: { reset: 0x28 }, accRange: { reset: 0x03 },
    gyrConf: { reset: 0x28 }, gyrRange: { reset: 0x00 },
    cmd: { reset: 0x00 },
  },
  powerUp: BMI_UPDATE,
  onSet: BMI_UPDATE,
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next', unmappedRead: 'fill' },
  spi: { mode: [0, 3], header: { read: { mask: 0x80, match: 0x80 }, burst: 'always', address: { mask: 0x7f } } },
  map: [
    { at: 0x00, register: 'chipId', access: 'r' },
    { at: 0x02, register: 'err', access: 'r' },
    { at: 0x03, register: 'pmuStatus', access: 'r' },
    { at: 0x0c, register: 'gx', bytes: 2, order: 'le', access: 'r' },
    { at: 0x0e, register: 'gy', bytes: 2, order: 'le', access: 'r' },
    { at: 0x10, register: 'gz', bytes: 2, order: 'le', access: 'r' },
    { at: 0x12, register: 'ax', bytes: 2, order: 'le', access: 'r' },
    { at: 0x14, register: 'ay', bytes: 2, order: 'le', access: 'r' },
    { at: 0x16, register: 'az', bytes: 2, order: 'le', access: 'r' },
    { at: 0x1b, register: 'status', access: 'r' },
    { at: 0x20, register: 'temp', bytes: 2, order: 'le', access: 'r' },
    { at: 0x40, register: 'accConf', access: 'rw' },
    { at: 0x41, register: 'accRange', access: 'rw', onWrite: BMI_UPDATE },
    { at: 0x42, register: 'gyrConf', access: 'rw' },
    { at: 0x43, register: 'gyrRange', access: 'rw', onWrite: BMI_UPDATE },
    {
      at: 0x7e, register: 'cmd', access: 'w',
      onWrite: [
        { if: ['v', ['eq', 0xb6]], then: [{ reset: true }] },
        { if: ['v', ['eq', 0x11]], then: [set('pmuStatus', ['r.pmuStatus', ['andNot', 0x30], ['or', 0x10]])] },
        { if: ['v', ['eq', 0x15]], then: [set('pmuStatus', ['r.pmuStatus', ['andNot', 0x0c], ['or', 0x04]])] },
      ],
    },
  ],
  state: {
    ax: 'q.ax', ay: 'q.ay', az: 'q.az', gx: 'q.gx', gy: 'q.gy', gz: 'q.gz',
    temperature: 'q.temperature', pmuStatus: 'r.pmuStatus', reads: 'c.reads', writes: 'c.writes',
  },
};

/* ---------- 4. QST QMI8658 (6-axis IMU, I2C + SPI mode 0/3) ---------- */
const QMI_ACC_LSB = ['r.ctrl2', ['shr', 4], ['and', 3], ['table', { lit: [16384, 8192, 4096, 2048] }]];
const QMI_GYR_LSB = ['r.ctrl3', ['shr', 4], ['and', 7], ['table', { lit: [2048, 1024, 512, 256, 128, 64, 32, 16] }]];
const QMI_UPDATE = [
  set('temp', code16s('q.temperature', 256)),
  set('ax', code16s('q.ax', QMI_ACC_LSB)),
  set('ay', code16s('q.ay', QMI_ACC_LSB)),
  set('az', code16s('q.az', QMI_ACC_LSB)),
  set('gx', code16s('q.gx', QMI_GYR_LSB)),
  set('gy', code16s('q.gy', QMI_GYR_LSB)),
  set('gz', code16s('q.gz', QMI_GYR_LSB)),
];
export const qmi8658Descriptor = {
  type: 'qmi8658',
  title: 'QST QMI8658A/C 6-axis IMU (I2C & SPI mode 0/3)',
  chips: ['QMI8658', 'QMI8658A', 'QMI8658C'],
  datasheet: [{
    name: 'QST QMI8658C 6-Axis MEMS Inertial Measurement Unit',
    version: 'Rev 0.9 (April 2022)',
    sections: ['Table 12 Register Map (WHO_AM_I 0x00=0x05, REV_ID 0x01=0x7C, CTRL1..7 0x02..0x08, STATUS0 0x2E, TEMP 0x33..0x34, AX..GZ 0x35..0x40 LE, RESET 0x60=0xB0)'],
  }],
  address: { default: 0x6b, allowed: [0x6a, 0x6b], hint: '0x6B (SA0 high) | 0x6A (SA0 low)' },
  quantities: {
    ax: { min: -16, max: 16, default: 0, unit: 'g' },
    ay: { min: -16, max: 16, default: 0, unit: 'g' },
    az: { min: -16, max: 16, default: 1, unit: 'g' },
    gx: { min: -2048, max: 2048, default: 0, unit: 'dps' },
    gy: { min: -2048, max: 2048, default: 0, unit: 'dps' },
    gz: { min: -2048, max: 2048, default: 0, unit: 'dps' },
    temperature: { min: -40, max: 85, default: 25, unit: '°C' },
  },
  registers: {
    whoami: { reset: 0x05 }, revid: { reset: 0x7c },
    ctrl1: { reset: 0x20 }, ctrl2: { reset: 0x05 }, ctrl3: { reset: 0x55 },
    ctrl5: { reset: 0x00 }, ctrl7: { reset: 0x00 }, statusInt: { reset: 0x00 }, status0: { reset: 0x03 },
    temp: { reset: 6400 }, ax: { reset: 0 }, ay: { reset: 0 }, az: { reset: 8192 },
    gx: { reset: 0 }, gy: { reset: 0 }, gz: { reset: 0 }, resetReg: { reset: 0 },
  },
  powerUp: QMI_UPDATE,
  onSet: QMI_UPDATE,
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next', unmappedRead: 'fill' },
  spi: { mode: [0, 3], header: { read: { mask: 0x80, match: 0x80 }, burst: 'always', address: { mask: 0x7f } } },
  map: [
    { at: 0x00, register: 'whoami', access: 'r' },
    { at: 0x01, register: 'revid', access: 'r' },
    { at: 0x02, register: 'ctrl1', access: 'rw' },
    { at: 0x03, register: 'ctrl2', access: 'rw', onWrite: QMI_UPDATE },
    { at: 0x04, register: 'ctrl3', access: 'rw', onWrite: QMI_UPDATE },
    { at: 0x06, register: 'ctrl5', access: 'rw' },
    { at: 0x08, register: 'ctrl7', access: 'rw' },
    { at: 0x2d, register: 'statusInt', access: 'r' },
    { at: 0x2e, register: 'status0', access: 'r' },
    { at: 0x33, register: 'temp', bytes: 2, order: 'le', access: 'r' },
    { at: 0x35, register: 'ax', bytes: 2, order: 'le', access: 'r' },
    { at: 0x37, register: 'ay', bytes: 2, order: 'le', access: 'r' },
    { at: 0x39, register: 'az', bytes: 2, order: 'le', access: 'r' },
    { at: 0x3b, register: 'gx', bytes: 2, order: 'le', access: 'r' },
    { at: 0x3d, register: 'gy', bytes: 2, order: 'le', access: 'r' },
    { at: 0x3f, register: 'gz', bytes: 2, order: 'le', access: 'r' },
    { at: 0x60, register: 'resetReg', access: 'w', onWrite: [{ if: ['v', ['eq', 0xb0]], then: [{ reset: true }] }] },
  ],
  state: { ax: 'q.ax', ay: 'q.ay', az: 'q.az', gx: 'q.gx', gy: 'q.gy', gz: 'q.gz', temperature: 'q.temperature', reads: 'c.reads' },
};

/* ---------- 5. TI PCF8575 (16-bit quasi-bidirectional I/O expander, stream 2 bytes LE) ---------- */
const PCF16_LO_PORT = [0, ...Array.from({ length: 8 }, (_, n) => ['or', [`pin.p0${n}`, ['bool'], ['if', 1 << n, 0]]])];
const PCF16_HI_PORT = [0, ...Array.from({ length: 8 }, (_, n) => ['or', [`pin.p1${n}`, ['bool'], ['if', 1 << n, 0]]])];
const PCF16_INT = [[PCF16_LO_PORT, ['xor', 'r.baseLo'], ['and', 'r.latchLo'], ['bool']], ['if', true, [PCF16_HI_PORT, ['xor', 'r.baseHi'], ['and', 'r.latchHi'], ['bool']]]];
export const pcf8575Descriptor = {
  type: 'pcf8575',
  title: 'TI/NXP PCF8575 16-bit quasi-bidirectional I/O expander (I2C)',
  chips: ['PCF8575', 'PCF8575C', 'PCF8575TS'],
  datasheet: [{
    name: 'TI PCF8575 Remote 16-Bit I2C and SMBus I/O Expander With Interrupt Output',
    version: 'SCPS121H (March 2021)',
    sections: ['8.3 I2C Interface & Address 0x20..0x27', '8.4 Reading/Writing Two-Byte Port Data (P07..P00, P17..P10)'],
  }],
  address: { default: 0x20, allowed: Array.from({ length: 8 }, (_, i) => 0x20 + i) },
  registers: { latchLo: { reset: 255 }, latchHi: { reset: 255 }, baseLo: { reset: 255 }, baseHi: { reset: 255 }, phase: { reset: 0 } },
  pins: {
    ...Object.fromEntries(Array.from({ length: 8 }, (_, n) => [`p0${n}`, { kind: 'digital', drive: [['r.latchLo', ['shr', n], ['and', 1]], ['if', null, 0]], pull: 1 }])),
    ...Object.fromEntries(Array.from({ length: 8 }, (_, n) => [`p1${n}`, { kind: 'digital', drive: [['r.latchHi', ['shr', n], ['and', 1]], ['if', null, 0]], pull: 1 }])),
    int: { kind: 'digital', drive: [PCF16_INT, ['if', 0, null]] },
  },
  protocol: 'stream',
  stream: {
    read: ['r.phase', ['eq', 0], ['if', PCF16_LO_PORT, PCF16_HI_PORT]],
    onWrite: [
      { if: ['r.phase', ['eq', 0]], then: [set('latchLo', 'v'), set('baseLo', PCF16_LO_PORT), set('phase', 1)], else: [set('latchHi', 'v'), set('baseHi', PCF16_HI_PORT), set('phase', 0)] },
    ],
    onRead: [
      { if: ['r.phase', ['eq', 0]], then: [set('baseLo', 'v'), set('phase', 1)], else: [set('baseHi', 'v'), set('phase', 0)] },
    ],
  },
  onStop: [set('phase', 0)],
  powerUp: [set('baseLo', PCF16_LO_PORT), set('baseHi', PCF16_HI_PORT)],
  state: {
    latch: ['r.latchLo', ['or', ['r.latchHi', ['shl', 8]]]],
    port: [PCF16_LO_PORT, ['or', [PCF16_HI_PORT, ['shl', 8]]]],
    interrupt: ['pin.int', ['eq', 0]],
    writes: 'c.writes', reads: 'c.reads',
  },
};

/* ---------- 6. NXP PCF8563 / BM8563 (RTC, I2C 0x51) ---------- */
const RTC_LOAD = [
  set('sec', bcd('q.sec')), set('min', bcd('q.min')), set('hour', bcd('q.hour')),
  set('day', bcd('q.day')), set('weekday', 'q.weekday'), set('month', bcd('q.month')), set('year', bcd('q.year')),
];
export const pcf8563Descriptor = {
  type: 'pcf8563',
  title: 'NXP PCF8563 / BM8563 real-time clock (I2C)',
  chips: ['PCF8563', 'PCF8563T', 'BM8563'],
  datasheet: [{
    name: 'NXP PCF8563 Real-time clock/calendar',
    version: 'Rev. 11 (26 October 2015)',
    sections: ['8.3 Register Overview (0x00..0x0F)', '8.4 BCD Time & Calendar (0x02..0x08)'],
  }],
  address: { default: 0x51, allowed: [0x51], hint: '0x51 (fixed)' },
  quantities: {
    sec: { min: 0, max: 59, default: 0 }, min: { min: 0, max: 59, default: 0 }, hour: { min: 0, max: 23, default: 12 },
    day: { min: 1, max: 31, default: 1 }, weekday: { min: 0, max: 6, default: 4 }, month: { min: 1, max: 12, default: 1 }, year: { min: 0, max: 99, default: 26 },
  },
  registers: { cs1: { reset: 0 }, cs2: { reset: 0 }, sec: { reset: 0 }, min: { reset: 0 }, hour: { reset: 0x12 }, day: { reset: 1 }, weekday: { reset: 4 }, month: { reset: 1 }, year: { reset: 0x26 }, minAlarm: { reset: 0x80 }, hourAlarm: { reset: 0x80 }, dayAlarm: { reset: 0x80 }, wkAlarm: { reset: 0x80 }, clkout: { reset: 0x80 }, timerCtl: { reset: 0 }, timer: { reset: 0 } },
  powerUp: RTC_LOAD,
  onSet: RTC_LOAD,
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next', wrap: 0x10 },
  map: [
    { at: 0x00, register: 'cs1', access: 'rw' }, { at: 0x01, register: 'cs2', access: 'rw' },
    { at: 0x02, register: 'sec', access: 'rw', writable: 0x7f },
    { at: 0x03, register: 'min', access: 'rw', writable: 0x7f },
    { at: 0x04, register: 'hour', access: 'rw', writable: 0x3f },
    { at: 0x05, register: 'day', access: 'rw', writable: 0x3f },
    { at: 0x06, register: 'weekday', access: 'rw', writable: 0x07 },
    { at: 0x07, register: 'month', access: 'rw', writable: 0x9f },
    { at: 0x08, register: 'year', access: 'rw' },
    { at: 0x09, register: 'minAlarm', access: 'rw' }, { at: 0x0a, register: 'hourAlarm', access: 'rw' },
    { at: 0x0b, register: 'dayAlarm', access: 'rw' }, { at: 0x0c, register: 'wkAlarm', access: 'rw' },
    { at: 0x0d, register: 'clkout', access: 'rw' }, { at: 0x0e, register: 'timerCtl', access: 'rw' },
    { at: 0x0f, register: 'timer', access: 'rw' },
  ],
  state: { sec: 'r.sec', min: 'r.min', hour: 'r.hour', day: 'r.day', month: 'r.month', year: 'r.year', reads: 'c.reads', writes: 'c.writes' },
};

/* ---------- 7. WAVE SD3078 (RTC + temp sensor, I2C 0x32) ---------- */
const SD_LOAD = [
  set('sec', bcd('q.sec')), set('min', bcd('q.min')), set('hour', [bcd('q.hour'), ['or', 0x80]]),
  set('weekday', 'q.weekday'), set('day', bcd('q.day')), set('month', bcd('q.month')), set('year', bcd('q.year')),
  set('temp', ['q.temperature', ['round'], ['clamp', -128, 127], ['twos', 8]]),
];
export const sd3078Descriptor = {
  type: 'sd3078',
  title: 'Whwave SD3078 high-precision RTC with temperature sensor (I2C)',
  chips: ['SD3078'],
  datasheet: [{
    name: 'WHWAVE SD3078 Real-Time Clock Datasheet',
    version: 'Rev 2.3',
    sections: ['4. I2C Address 0x32', '5. Register Map (0x00..0x06 BCD time, 0x0F..0x11 CTR1..3 write protect, 0x16 Temperature °C)'],
  }],
  address: { default: 0x32, allowed: [0x32], hint: '0x32 (fixed)' },
  quantities: {
    sec: { min: 0, max: 59, default: 0 }, min: { min: 0, max: 59, default: 0 }, hour: { min: 0, max: 23, default: 12 },
    weekday: { min: 0, max: 6, default: 4 }, day: { min: 1, max: 31, default: 1 }, month: { min: 1, max: 12, default: 1 },
    year: { min: 0, max: 99, default: 26 }, temperature: { min: -40, max: 85, default: 25, unit: '°C' },
  },
  registers: { sec: { reset: 0 }, min: { reset: 0 }, hour: { reset: 0x92 }, weekday: { reset: 4 }, day: { reset: 1 }, month: { reset: 1 }, year: { reset: 0x26 }, ctr1: { reset: 0 }, ctr2: { reset: 0 }, ctr3: { reset: 0 }, temp: { reset: 25 }, batL: { reset: 0x2c }, batH: { reset: 0x01 } },
  powerUp: SD_LOAD,
  onSet: SD_LOAD,
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next', unmappedRead: 'fill' },
  map: [
    { at: 0x00, register: 'sec', access: 'rw' }, { at: 0x01, register: 'min', access: 'rw' },
    { at: 0x02, register: 'hour', access: 'rw' }, { at: 0x03, register: 'weekday', access: 'rw' },
    { at: 0x04, register: 'day', access: 'rw' }, { at: 0x05, register: 'month', access: 'rw' },
    { at: 0x06, register: 'year', access: 'rw' }, { at: 0x0f, register: 'ctr1', access: 'rw' },
    { at: 0x10, register: 'ctr2', access: 'rw' }, { at: 0x11, register: 'ctr3', access: 'rw' },
    { at: 0x16, register: 'temp', access: 'r' }, { at: 0x1a, register: 'batH', access: 'r' },
    { at: 0x1b, register: 'batL', access: 'r' },
  ],
  state: { sec: 'r.sec', min: 'r.min', hour: 'r.hour', temperature: 'q.temperature', reads: 'c.reads', writes: 'c.writes' },
};

/* ---------- 8. Microchip MCP3421 (18-bit Delta-Sigma ADC, stream) ---------- */
const MCP3421_RATE_BITS = ['r.config', ['shr', 2], ['and', 3]];
const MCP3421_PGA = ['r.config', ['and', 3], ['table', { lit: [1, 2, 4, 8] }]];
const MCP3421_LSB_V = [MCP3421_RATE_BITS, ['table', { lit: [0.001, 0.00025, 0.0000625, 0.000015625] }]];
const MCP3421_CODE = [
  'q.voltage', ['mul', MCP3421_PGA], ['div', MCP3421_LSB_V], ['round'],
  ['clamp', [MCP3421_RATE_BITS, ['table', { lit: [-2048, -8192, -32768, -131072] }]], [MCP3421_RATE_BITS, ['table', { lit: [2047, 8191, 32767, 131071] }]]],
  ['twos', [MCP3421_RATE_BITS, ['table', { lit: [12, 14, 16, 18] }]]],
];
export const mcp3421Descriptor = {
  type: 'mcp3421',
  title: 'Microchip MCP3421 18-bit Delta-Sigma ADC (I2C stream)',
  chips: ['MCP3421', 'MCP3421A0', 'MCP3421A0T-E/CH'],
  datasheet: [{
    name: 'Microchip MCP3421 DS22003E',
    version: 'Rev. E (2009)',
    sections: ['5.1-5.3 I2C Address 0x68..0x6F, Configuration Register, 12/14/16/18-bit Data Output'],
  }],
  address: { default: 0x68, allowed: Array.from({ length: 8 }, (_, i) => 0x68 + i) },
  quantities: { voltage: { min: -2.048, max: 2.048, default: 0.5, unit: 'V', description: 'Differential VIN+ - VIN- voltage.' } },
  registers: { config: { reset: 0x90 }, raw: { reset: 0 }, phase: { reset: 0 } },
  powerUp: [set('raw', MCP3421_CODE)],
  onSet: [set('raw', MCP3421_CODE)],
  protocol: 'stream',
  stream: {
    read: [
      MCP3421_RATE_BITS, ['eq', 3],
      ['if',
        ['r.phase', ['eq', 0], ['if', ['r.raw', ['shr', 16], ['and', 0x03]], ['r.phase', ['eq', 1], ['if', ['r.raw', ['shr', 8], ['and', 0xff]], ['r.phase', ['eq', 2], ['if', ['r.raw', ['and', 0xff]], ['r.config', ['and', 0x7f]]]]]]]],
        ['r.phase', ['eq', 0], ['if', ['r.raw', ['shr', 8], ['and', 0xff]], ['r.phase', ['eq', 1], ['if', ['r.raw', ['and', 0xff]], ['r.config', ['and', 0x7f]]]]]],
      ],
    ],
    onWrite: [set('config', ['v', ['and', 0x9f]]), set('raw', MCP3421_CODE), set('phase', 0)],
    onRead: [set('phase', [MCP3421_RATE_BITS, ['eq', 3], ['if', [['r.phase', ['add', 1]], ['and', 3]], ['r.phase', ['eq', 2], ['if', 0, ['r.phase', ['add', 1]]]]]])],
  },
  onStop: [set('phase', 0)],
  state: { voltage: 'q.voltage', raw: 'r.raw', config: 'r.config', reads: 'c.reads', writes: 'c.writes' },
};

/* ---------- 9. TI ADS1110 (16-bit self-calibrating ADC, stream) ---------- */
const ADS1110_PGA = ['r.config', ['and', 3], ['table', { lit: [1, 2, 4, 8] }]];
const ADS1110_BITS = ['r.config', ['shr', 2], ['and', 3], ['table', { lit: [12, 14, 15, 16] }]];
const ADS1110_MAX = ['r.config', ['shr', 2], ['and', 3], ['table', { lit: [2048, 8192, 16384, 32768] }]];
const ADS1110_CODE = ['q.voltage', ['mul', ADS1110_PGA], ['div', 2.048], ['mul', ADS1110_MAX], ['round'], ['clamp', [ADS1110_MAX, ['mul', -1]], [ADS1110_MAX, ['sub', 1]]], ['twos', ADS1110_BITS]];
export const ads1110Descriptor = {
  type: 'ads1110',
  title: 'TI ADS1110 16-bit self-calibrating ADC (I2C stream)',
  chips: ['ADS1110', 'ADS1110A0', 'ADS1110A1'],
  datasheet: [{
    name: 'TI ADS1110 Self-Calibrating 16-Bit Analog-to-Digital Converter',
    version: 'SBAS276B (December 2003)',
    sections: ['Table 1 Ordering/Addresses 0x48..0x4F', 'Configuration Register 0x8C', '3-byte Read Sequence (MSB, LSB, Config)'],
  }],
  address: { default: 0x48, allowed: Array.from({ length: 8 }, (_, i) => 0x48 + i) },
  quantities: { voltage: { min: -2.048, max: 2.048, default: 0.5, unit: 'V' } },
  registers: { config: { reset: 0x0c }, raw: { reset: 0 }, phase: { reset: 0 } },
  powerUp: [set('raw', ADS1110_CODE)],
  onSet: [set('raw', ADS1110_CODE)],
  protocol: 'stream',
  stream: {
    read: ['r.phase', ['eq', 0], ['if', ['r.raw', ['shr', 8], ['and', 0xff]], ['r.phase', ['eq', 1], ['if', ['r.raw', ['and', 0xff]], ['r.config', ['and', 0x7f]]]]]],
    onWrite: [set('config', ['v', ['and', 0x9f]]), set('raw', ADS1110_CODE), set('phase', 0)],
    onRead: [set('phase', ['r.phase', ['eq', 2], ['if', 0, ['r.phase', ['add', 1]]]])],
  },
  onStop: [set('phase', 0)],
  state: { voltage: 'q.voltage', raw: 'r.raw', config: 'r.config', reads: 'c.reads', writes: 'c.writes' },
};

/* ---------- 10. Bosch BMA250E (10-bit 3-axis accelerometer, I2C) ---------- */
const BMA_LSB = [
  'r.range', ['eq', 0x05], ['if', 128, [
    'r.range', ['eq', 0x08], ['if', 64, [
      'r.range', ['eq', 0x0c], ['if', 32, 256],
    ]],
  ]],
];
const bmaWord = (q) => [[q, ['mul', BMA_LSB], ['round'], ['clamp', -512, 511], ['twos', 10], ['shl', 6]], ['or', 1]];
const BMA_UPDATE = [
  set('ax', bmaWord('q.ax')), set('ay', bmaWord('q.ay')), set('az', bmaWord('q.az')),
  set('temp', ['q.temperature', ['sub', 23], ['mul', 2], ['round'], ['clamp', -128, 127], ['twos', 8]]),
];
export const bma250eDescriptor = {
  type: 'bma250e',
  title: 'Bosch BMA250E 10-bit triaxial accelerometer (I2C)',
  chips: ['BMA250E'],
  datasheet: [{
    name: 'Bosch Sensortec BMA250E Digital, triaxial acceleration sensor',
    version: 'BST-BMA250E-DS004-06',
    sections: ['Table 12 Register Map (BGW_CHIPID 0x00=0xF9, ACCD 0x02..0x07, TEMP 0x08, PMU_RANGE 0x0F, BGW_SOFTRESET 0x14=0xB6)'],
  }],
  address: { default: 0x18, allowed: [0x18, 0x19] },
  quantities: { ax: { min: -16, max: 16, default: 0, unit: 'g' }, ay: { min: -16, max: 16, default: 0, unit: 'g' }, az: { min: -16, max: 16, default: 1, unit: 'g' }, temperature: { min: -40, max: 85, default: 25, unit: '°C' } },
  registers: { chipid: { reset: 0xf9 }, ax: { reset: 0 }, ay: { reset: 0 }, az: { reset: 0x4001 }, temp: { reset: 4 }, range: { reset: 0x03 }, bw: { reset: 0x0f }, lpw: { reset: 0 }, resetReg: { reset: 0 } },
  powerUp: BMA_UPDATE,
  onSet: BMA_UPDATE,
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next', unmappedRead: 'fill' },
  map: [
    { at: 0x00, register: 'chipid', access: 'r' },
    { at: 0x02, register: 'ax', bytes: 2, order: 'le', access: 'r' },
    { at: 0x04, register: 'ay', bytes: 2, order: 'le', access: 'r' },
    { at: 0x06, register: 'az', bytes: 2, order: 'le', access: 'r' },
    { at: 0x08, register: 'temp', access: 'r' },
    { at: 0x0f, register: 'range', access: 'rw', onWrite: BMA_UPDATE },
    { at: 0x10, register: 'bw', access: 'rw' },
    { at: 0x11, register: 'lpw', access: 'rw' },
    { at: 0x14, register: 'resetReg', access: 'w', onWrite: [{ if: ['v', ['eq', 0xb6]], then: [{ reset: true }] }] },
  ],
  state: { ax: 'q.ax', ay: 'q.ay', az: 'q.az', temperature: 'q.temperature', reads: 'c.reads' },
};

/* ---------- 11. ST STHS34PF80 (IR presence/motion sensor, I2C 0x5A) ---------- */
const STHS_UPDATE = [
  set('tobj', code16s('q.objectTemp', 2000)),
  set('tamb', code16s('q.ambientTemp', 100)),
  set('tpres', code16s('q.presenceTemp', 200)),
  set('tmot', code16s('q.motionTemp', 200)),
  set('funcStatus', [['q.presence', ['if', 0x04, 0]], ['or', ['q.motion', ['if', 0x02, 0]]]]),
];
export const sths34pf80Descriptor = {
  type: 'sths34pf80',
  title: 'ST STHS34PF80 low-power IR presence & motion sensor (I2C)',
  chips: ['STHS34PF80'],
  datasheet: [{
    name: 'ST STHS34PF80 Low-power infrared sensor for presence and motion detection',
    version: 'DS14163 Rev 2 (2023)',
    sections: ['Table 18 Register Map (WHO_AM_I 0x0F=0xD3, CTRL1..3 0x20..0x22, STATUS 0x23, FUNC_STATUS 0x25, TOBJECT 0x26..0x27, TAMBIENT 0x28..0x29)'],
  }],
  address: { default: 0x5a, allowed: [0x5a], hint: '0x5A (fixed)' },
  quantities: {
    objectTemp: { min: -40, max: 85, default: 28, unit: '°C' },
    ambientTemp: { min: -40, max: 85, default: 25, unit: '°C' },
    presenceTemp: { min: -40, max: 40, default: 0, unit: '°C' },
    motionTemp: { min: -40, max: 40, default: 0, unit: '°C' },
    presence: { type: 'boolean', default: false },
    motion: { type: 'boolean', default: false },
  },
  registers: {
    lpf1: { reset: 0x04 }, lpf2: { reset: 0x22 }, whoami: { reset: 0xd3 }, avgTrim: { reset: 0x03 },
    ctrl0: { reset: 0x01 }, ctrl1: { reset: 0x00 }, ctrl2: { reset: 0x00 }, ctrl3: { reset: 0x00 },
    status: { reset: 0x04 }, funcStatus: { reset: 0 },
    tobj: { reset: 0 }, tamb: { reset: 2500 }, tcomp: { reset: 0 }, tpres: { reset: 0 }, tmot: { reset: 0 }, tshock: { reset: 0 },
  },
  powerUp: STHS_UPDATE,
  onSet: STHS_UPDATE,
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next', unmappedRead: 'fill' },
  map: [
    { at: 0x0c, register: 'lpf1', access: 'rw' },
    { at: 0x0d, register: 'lpf2', access: 'rw' },
    { at: 0x0f, register: 'whoami', access: 'r' },
    { at: 0x10, register: 'avgTrim', access: 'rw' },
    { at: 0x17, register: 'ctrl0', access: 'rw' },
    { at: 0x20, register: 'ctrl1', access: 'rw' },
    { at: 0x21, register: 'ctrl2', access: 'rw' },
    { at: 0x22, register: 'ctrl3', access: 'rw' },
    { at: 0x23, register: 'status', access: 'r' },
    { at: 0x25, register: 'funcStatus', access: 'r' },
    { at: 0x26, register: 'tobj', bytes: 2, order: 'le', access: 'r' },
    { at: 0x28, register: 'tamb', bytes: 2, order: 'le', access: 'r' },
    { at: 0x38, register: 'tcomp', bytes: 2, order: 'le', access: 'rw' },
    { at: 0x3a, register: 'tpres', bytes: 2, order: 'le', access: 'r' },
    { at: 0x3c, register: 'tmot', bytes: 2, order: 'le', access: 'r' },
    { at: 0x3e, register: 'tshock', bytes: 2, order: 'le', access: 'r' },
  ],
  state: { objectTemp: 'q.objectTemp', ambientTemp: 'q.ambientTemp', presence: 'q.presence', motion: 'q.motion', funcStatus: 'r.funcStatus', reads: 'c.reads' },
};

/* ---------- 12. AMS/TAOS TSL2584TSV (ambient light, I2C COMMAND|0x80/0xA0) ---------- */
const TSL_UPDATE = [
  set('ch0', ['q.lux', ['mul', 4], ['round'], ['clamp', 0, 65535]]),
  set('ch1', ['q.lux', ['round'], ['clamp', 0, 65535]]),
];
const tslMap = (reg, name, extra = {}) => [
  { at: reg, register: name, ...extra, onPointer: [set('inc', 0)] },
  { at: 0x80 | reg, register: name, ...extra, onPointer: [set('inc', 0)] },
  { at: 0xa0 | reg, register: name, ...extra, onPointer: [set('inc', 1)], next: 0xa0 | (reg + (extra.bytes ?? 1)) },
];
export const tsl2584Descriptor = {
  type: 'tsl2584',
  title: 'ams TSL2584TSV ambient light-to-digital converter (I2C)',
  chips: ['TSL2584', 'TSL2584TSV'],
  datasheet: [{
    name: 'ams TSL2584TSV Very Low-Voltage Light-to-Digital Converter',
    version: 'Rev 1.0',
    sections: ['Command Register (0x80 CMD + 0x20 BLOCK auto-inc)', 'Register Set (0x00 CONTROL, 0x01 TIMING, 0x12 ID=0xB0, 0x14..0x17 DATA0/DATA1 LE)'],
  }],
  address: { default: 0x39, allowed: [0x29, 0x39, 0x49], hint: '0x29 (GND) | 0x39 (Float) | 0x49 (VDD)' },
  quantities: { lux: { min: 0, max: 65000, default: 300, unit: 'lx' } },
  registers: { control: { reset: 0x00 }, timing: { reset: 0x00 }, id: { reset: 0xb0 }, ch0: { reset: 1200 }, ch1: { reset: 300 }, inc: { reset: 0 } },
  powerUp: TSL_UPDATE,
  onSet: TSL_UPDATE,
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next', incrementWhen: ['r.inc', ['ne', 0]], unmappedRead: 'fill' },
  map: [
    ...tslMap(0x00, 'control', { access: 'rw' }),
    ...tslMap(0x01, 'timing', { access: 'rw' }),
    ...tslMap(0x12, 'id', { access: 'r' }),
    ...tslMap(0x14, 'ch0', { bytes: 2, order: 'le', access: 'r' }),
    ...tslMap(0x16, 'ch1', { bytes: 2, order: 'le', access: 'r' }),
  ],
  state: { lux: 'q.lux', control: 'r.control', ch0: 'r.ch0', ch1: 'r.ch1', reads: 'c.reads' },
};

/* ---------- 13. PNI RM3100 (3-axis geomagnetic sensor, I2C + SPI mode 0/3) ---------- */
const rmMag = (q, ccReg) => [q, ['mul', ['r.' + ccReg, ['mul', 0.375]]], ['round'], ['clamp', -8388608, 8388607], ['twos', 24]];
const RM_UPDATE = [
  set('mx', rmMag('q.mx', 'ccx')),
  set('my', rmMag('q.my', 'ccy')),
  set('mz', rmMag('q.mz', 'ccz')),
];
export const rm3100Descriptor = {
  type: 'rm3100',
  title: 'PNI RM3100 3-axis geomagnetic sensor (I2C & SPI mode 0/3)',
  chips: ['RM3100', 'PNI13156'],
  datasheet: [{
    name: 'PNI RM3100 Geomagnetic Sensor User Manual',
    version: 'Rev 2.3 (June 2019)',
    sections: ['3.1 I2C Address 0x20..0x23', '3.2 SPI Mode 0/3', '5. Register Map (POLL 0x00, CMM 0x01, CCX..Z 0x04..0x09, TMRC 0x0B, MX..Z 0x24..0x2C 24-bit BE, STATUS 0x34=0x80, REVID 0x36=0x22)'],
  }],
  address: { default: 0x20, allowed: [0x20, 0x21, 0x22, 0x23] },
  quantities: {
    mx: { min: -800, max: 800, default: 25, unit: 'µT' },
    my: { min: -800, max: 800, default: 0, unit: 'µT' },
    mz: { min: -800, max: 800, default: -40, unit: 'µT' },
  },
  registers: { poll: { reset: 0 }, cmm: { reset: 0 }, ccx: { reset: 200 }, ccy: { reset: 200 }, ccz: { reset: 200 }, tmrc: { reset: 0x96 }, mx: { reset: 0 }, my: { reset: 0 }, mz: { reset: 0 }, bist: { reset: 0 }, status: { reset: 0x80 }, hshake: { reset: 0x1b }, revid: { reset: 0x22 } },
  powerUp: RM_UPDATE,
  onSet: RM_UPDATE,
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next', unmappedRead: 'fill' },
  spi: { mode: [0, 3], header: { read: { mask: 0x80, match: 0x80 }, burst: 'always', address: { mask: 0x7f } } },
  map: [
    { at: 0x00, register: 'poll', access: 'rw' },
    { at: 0x01, register: 'cmm', access: 'rw' },
    { at: 0x04, register: 'ccx', bytes: 2, order: 'be', access: 'rw', onWrite: RM_UPDATE },
    { at: 0x06, register: 'ccy', bytes: 2, order: 'be', access: 'rw', onWrite: RM_UPDATE },
    { at: 0x08, register: 'ccz', bytes: 2, order: 'be', access: 'rw', onWrite: RM_UPDATE },
    { at: 0x0b, register: 'tmrc', access: 'rw' },
    { at: 0x24, register: 'mx', bytes: 3, order: 'be', access: 'r' },
    { at: 0x27, register: 'my', bytes: 3, order: 'be', access: 'r' },
    { at: 0x2a, register: 'mz', bytes: 3, order: 'be', access: 'r' },
    { at: 0x33, register: 'bist', access: 'rw' },
    { at: 0x34, register: 'status', access: 'r' },
    { at: 0x35, register: 'hshake', access: 'rw' },
    { at: 0x36, register: 'revid', access: 'r' },
  ],
  state: { mx: 'q.mx', my: 'q.my', mz: 'q.mz', revid: 'r.revid', reads: 'c.reads', writes: 'c.writes' },
};

/* ---------- 14. Silicon Labs Si5351A (I2C Programmable Clock Generator, AN619) ---------- */
const siRegNames = {};
const siMap = [
  { at: 0x00, register: 'devStatus', access: 'r' },
  { at: 0x01, register: 'intSticky', access: 'rw' },
  { at: 0x02, register: 'intMask', access: 'rw' },
  { at: 0x03, register: 'oe', access: 'rw' },
];
for (let a = 0x04; a <= 0x95; a++) {
  const rn = `r_${a.toString(16)}`;
  siRegNames[rn] = { reset: 0 };
  siMap.push({ at: a, register: rn, access: 'rw' });
}
siMap.push({ at: 0xb1, register: 'pllReset', access: 'w' });
siMap.push({ at: 0xb7, register: 'xtalCl', access: 'rw' });
export const si5351Descriptor = {
  type: 'si5351',
  title: 'Silicon Labs Si5351A I2C clock generator (AN619)',
  chips: ['Si5351', 'Si5351A', 'SI5351', 'SI5351A'],
  datasheet: [{
    name: 'Silicon Labs AN619 Manually Generating an Si5351 Register Map',
    version: 'Rev 0.8 (2017)',
    sections: ['Register Map (0x00 Device Status=0x00, 0x03 Output Enable, 0x10..0x5B Synth/CLK regs, 0xB1 PLL Reset, 0xB7 Crystal Load Capacitance)'],
  }],
  address: { default: 0x60, allowed: [0x60, 0x61], hint: '0x60 (default) | 0x61 (A0 high on MSOP-10/QFN)' },
  registers: { devStatus: { reset: 0x00 }, intSticky: { reset: 0 }, intMask: { reset: 0 }, oe: { reset: 0xff }, pllReset: { reset: 0 }, xtalCl: { reset: 0xd2 }, ...siRegNames },
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next', unmappedRead: 'fill' },
  map: siMap,
  state: { outputEnable: 'r.oe', clk0Ctrl: 'r.r_10', xtalCl: 'r.xtalCl', reads: 'c.reads', writes: 'c.writes' },
};

/* ---------- 15. Silan SC7A20H (I2C + SPI mode 0/3, HR at 0x1F) ---------- */
const SC7H_LSB = ['r.ctrl1', ['and', 0x08], ['if', 16, ['r.ctrl0', ['and', 0x08], ['if', 4, ['r.ctrl4', ['shr', 4], ['and', 3], ['table', { lit: [1000, 500, 250, 125] }]]]]]];
const SC7H_UPDATE = [
  set('ax', ['q.ax', ['mul', SC7H_LSB], ['round'], ['clamp', -32768, 32767], ['twos', 16]]),
  set('ay', ['q.ay', ['mul', SC7H_LSB], ['round'], ['clamp', -32768, 32767], ['twos', 16]]),
  set('az', ['q.az', ['mul', SC7H_LSB], ['round'], ['clamp', -32768, 32767], ['twos', 16]]),
];
const sc7hSpiRegs = [
  { at: 0x0f, register: 'whoami', access: 'r' },
  { at: 0x1f, register: 'ctrl0', access: 'rw' },
  { at: 0x20, register: 'ctrl1', access: 'rw', onWrite: SC7H_UPDATE },
  { at: 0x21, register: 'ctrl2', access: 'rw' },
  { at: 0x22, register: 'ctrl3', access: 'rw' },
  { at: 0x23, register: 'ctrl4', access: 'rw', onWrite: SC7H_UPDATE },
  { at: 0x27, register: 'status', access: 'r' },
  { at: 0x28, register: 'ax', bytes: 2, order: 'le', access: 'r' },
  { at: 0x2a, register: 'ay', bytes: 2, order: 'le', access: 'r' },
  { at: 0x2c, register: 'az', bytes: 2, order: 'le', access: 'r' },
];
const sc7hMap = (reg, name, extra = {}) => [
  { at: reg, register: name, ...extra, onPointer: [set('inc', 0)] },
  { at: 0x80 | reg, register: name, ...extra, onPointer: [set('inc', 1)], next: 0x80 | (reg + (extra.bytes ?? 1)) },
];
export const sc7a20hDescriptor = {
  type: 'sc7a20h',
  title: 'Silan SC7A20H 3-axis accelerometer (I2C)',
  chips: ['SC7A20H'],
  datasheet: [{
    name: 'Silan SC7A20H 3-Axis Accelerometer Datasheet',
    version: 'Rev 0.7',
    sections: ['11. Register Map (WHO_AM_I 0x0F=0x11, CTRL_REG0 0x1F, CTRL_REG1..4 0x20..0x23, STATUS 0x27, OUT_X..Z 0x28..0x2D LE)'],
  }],
  address: { default: 0x19, allowed: [0x18, 0x19] },
  quantities: { ax: { min: -16, max: 16, default: 0, unit: 'g' }, ay: { min: -16, max: 16, default: 0, unit: 'g' }, az: { min: -16, max: 16, default: 1, unit: 'g' } },
  registers: { whoami: { reset: 0x11 }, ctrl0: { reset: 0x00 }, ctrl1: { reset: 0x07 }, ctrl2: { reset: 0x00 }, ctrl3: { reset: 0x00 }, ctrl4: { reset: 0x00 }, status: { reset: 0x0f }, ax: { reset: 0 }, ay: { reset: 0 }, az: { reset: 16384 }, inc: { reset: 0 } },
  powerUp: SC7H_UPDATE,
  onSet: SC7H_UPDATE,
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next', incrementWhen: ['r.inc', ['ne', 0]], unmappedRead: 'fill' },
  map: [
    ...sc7hMap(0x0f, 'whoami', { access: 'r' }),
    ...sc7hMap(0x1f, 'ctrl0', { access: 'rw' }),
    ...sc7hMap(0x20, 'ctrl1', { access: 'rw', onWrite: SC7H_UPDATE }),
    ...sc7hMap(0x21, 'ctrl2', { access: 'rw' }),
    ...sc7hMap(0x22, 'ctrl3', { access: 'rw' }),
    ...sc7hMap(0x23, 'ctrl4', { access: 'rw', onWrite: SC7H_UPDATE }),
    ...sc7hMap(0x27, 'status', { access: 'r' }),
    ...sc7hMap(0x28, 'ax', { bytes: 2, order: 'le', access: 'r' }),
    ...sc7hMap(0x2a, 'ay', { bytes: 2, order: 'le', access: 'r' }),
    ...sc7hMap(0x2c, 'az', { bytes: 2, order: 'le', access: 'r' }),
  ],
  state: { ax: 'q.ax', ay: 'q.ay', az: 'q.az', reads: 'c.reads', writes: 'c.writes' },
};
export const sc7a20hSpiDescriptor = {
  type: 'sc7a20h-spi',
  title: 'Silan SC7A20H 3-axis accelerometer (SPI mode 0/3)',
  chips: ['SC7A20H'],
  datasheet: sc7a20hDescriptor.datasheet,
  quantities: sc7a20hDescriptor.quantities,
  registers: { whoami: { reset: 0x11 }, ctrl0: { reset: 0x00 }, ctrl1: { reset: 0x07 }, ctrl2: { reset: 0x00 }, ctrl3: { reset: 0x00 }, ctrl4: { reset: 0x00 }, status: { reset: 0x0f }, ax: { reset: 0 }, ay: { reset: 0 }, az: { reset: 16384 } },
  powerUp: SC7H_UPDATE,
  onSet: SC7H_UPDATE,
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next', unmappedRead: 'fill' },
  spi: { mode: [0, 3], header: { read: { mask: 0x80, match: 0x80 }, burst: { mask: 0x40, match: 0x40 }, address: { mask: 0x3f } } },
  map: sc7hSpiRegs,
  state: sc7a20hDescriptor.state,
};

/* ---------- 16a. MagnTek MT6826S (15-bit SPI Mode 3, 16-bit header addrBytes=2) ---------- */
const MT26_UPDATE = [
  set('code', ['q.angle', ['div', 360], ['mul', 32768], ['floor'], ['and', 0x7fff]]),
  set('r03', ['r.code', ['shr', 7], ['and', 0xff]]),
  set('r04', ['r.code', ['and', 0x7f], ['shl', 1]]),
  set('r05', ['q.noMag', ['if', 0x02, 0]]),
  set('r06', 0x00),
];
export const mt6826sDescriptor = {
  type: 'mt6826s',
  title: 'MagnTek MT6826S 15-bit magnetic angle encoder (SPI mode 3, 16-bit cmd)',
  chips: ['MT6826S'],
  datasheet: [{
    name: 'MagnTek MT6826S 15-bit Magnetic Angle Encoder',
    version: 'Rev 1.4 (2022)',
    sections: ['SPI 16-bit Header (0x3 read, 0x6 write, 0xA burst read)', 'Angle Registers 0x003..0x006 (Angle[14:7], Angle[6:0], Status, CRC)'],
  }],
  quantities: {
    angle: { min: 0, max: 360, default: 0, unit: '°' },
    noMag: { type: 'boolean', default: false },
  },
  registers: { code: { reset: 0 }, r03: { reset: 0 }, r04: { reset: 0 }, r05: { reset: 0 }, r06: { reset: 0 }, userId: { reset: 0x00 } },
  powerUp: MT26_UPDATE,
  onSet: MT26_UPDATE,
  protocol: 'register',
  pointer: { bytes: 2, increment: 'next', wrap: 0x1000 },
  spi: {
    mode: 3, addrBytes: 2, addrOrder: 'be',
    header: { read: { mask: 0x4000, match: 0x0000 }, burst: { mask: 0x8000, match: 0x8000 }, address: { mask: 0x0fff } },
  },
  map: [
    { at: 0x001, register: 'userId', access: 'rw' },
    { at: 0x003, register: 'r03', access: 'r' },
    { at: 0x004, register: 'r04', access: 'r' },
    { at: 0x005, register: 'r05', access: 'r' },
    { at: 0x006, register: 'r06', access: 'r' },
  ],
  state: { angle: 'q.angle', noMag: 'q.noMag', code: 'r.code', reads: 'c.reads' },
};

/* ---------- 16b. MagnTek MT6835 (21-bit SPI Mode 3, 16-bit header addrBytes=2) ---------- */
const MT35_UPDATE = [
  set('code', ['q.angle', ['div', 360], ['mul', 2097152], ['floor'], ['and', 0x1fffff]]),
  set('r03', ['r.code', ['shr', 13], ['and', 0xff]]),
  set('r04', ['r.code', ['shr', 5], ['and', 0xff]]),
  set('r05', [['r.code', ['and', 0x1f], ['shl', 3]], ['or', ['q.noMag', ['if', 0x02, 0]]]]),
  set('r06', 0x00),
];
export const mt6835Descriptor = {
  type: 'mt6835',
  title: 'MagnTek MT6835 21-bit magnetic angle encoder (SPI mode 3, 16-bit cmd)',
  chips: ['MT6835'],
  datasheet: [{
    name: 'MagnTek MT6835 21-bit Magnetic Angle Encoder',
    version: 'Rev 1.4 (2022)',
    sections: ['SPI 16-bit Header (0x3 read, 0x6 write, 0xA burst read)', 'Angle Registers 0x003..0x006 (Angle[20:13], Angle[12:5], Angle[4:0]+Status, CRC)'],
  }],
  quantities: {
    angle: { min: 0, max: 360, default: 0, unit: '°' },
    noMag: { type: 'boolean', default: false },
  },
  registers: { code: { reset: 0 }, r03: { reset: 0 }, r04: { reset: 0 }, r05: { reset: 0 }, r06: { reset: 0 }, userId: { reset: 0x00 } },
  powerUp: MT35_UPDATE,
  onSet: MT35_UPDATE,
  protocol: 'register',
  pointer: { bytes: 2, increment: 'next', wrap: 0x1000 },
  spi: {
    mode: 3, addrBytes: 2, addrOrder: 'be',
    header: { read: { mask: 0x4000, match: 0x0000 }, burst: { mask: 0x8000, match: 0x8000 }, address: { mask: 0x0fff } },
  },
  map: [
    { at: 0x001, register: 'userId', access: 'rw' },
    { at: 0x003, register: 'r03', access: 'r' },
    { at: 0x004, register: 'r04', access: 'r' },
    { at: 0x005, register: 'r05', access: 'r' },
    { at: 0x006, register: 'r06', access: 'r' },
  ],
  state: { angle: 'q.angle', noMag: 'q.noMag', code: 'r.code', reads: 'c.reads' },
};

/* ---------- 17. TI TPL0501 (256-tap SPI Digital Potentiometer, SLIS144) ---------- */
export const tpl0501 = {
  type: 'tpl0501',
  chips: ['TPL0501', 'TPL0501-100'],
  needs: ['spi'],
  pins: ['mosi', 'sck', 'cs'],
  optionalPins: [],
  params: { rTotalOhm: num(1000, 1000000, 100000) },
  actions: ['set'],
  setParams: inputs({ wiper: num(0, 255, 128) }, { wiper: ['step', 'Current wiper step 0..255.'] }),
  observations: observe({ number: 'wiper ratio resistanceOhm writes unmodeled' }, { resistanceOhm: 'ohm' }),
  create(io) {
    let wiper = 128;
    let selected = false;
    let lastByte = null;
    let writes = 0;
    let unmodeled = 0;
    const rTotal = io.params.rTotalOhm;

    io.spi({
      clock: { cpol: 'auto', cpha: 'cpol' },
      select(on) {
        if (!on && selected && lastByte !== null) {
          wiper = lastByte;
          writes++;
          io.mark();
        }
        selected = on;
        lastByte = null;
      },
      next() { return undefined; },
      byte(b, mode) {
        if (!selected) return undefined;
        if (mode !== null && mode !== 0 && mode !== 3) {
          unmodeled++;
          io.emit('unmodeled', { reason: `SPI mode ${mode}; TPL0501 requires mode 0 or 3`, mode });
          return undefined;
        }
        if (b !== null) lastByte = b & 0xff;
        return undefined;
      },
    });

    return {
      state: () => ({
        wiper,
        ratio: Math.round((wiper / 256) * 10000) / 10000,
        resistanceOhm: Math.round((rTotal * wiper / 256) * 10) / 10,
        writes,
        unmodeled,
      }),
      power(on) { if (on) { wiper = 128; selected = false; lastByte = null; } },
      actions: { set(a) { if (a.wiper !== undefined) wiper = Math.max(0, Math.min(255, Math.round(Number(a.wiper)))); } },
    };
  },
};

export const PHASE5_CP3_I2C_AND_DUAL_DESCRIPTORS = [
  mlx90614Descriptor,
  sgp41Descriptor,
  bmi160Descriptor,
  qmi8658Descriptor,
  pcf8575Descriptor,
  pcf8563Descriptor,
  sd3078Descriptor,
  mcp3421Descriptor,
  ads1110Descriptor,
  bma250eDescriptor,
  sths34pf80Descriptor,
  tsl2584Descriptor,
  rm3100Descriptor,
  si5351Descriptor,
  sc7a20hDescriptor,
];

export const PHASE5_CP3_SPI_ONLY_DESCRIPTORS = [
  mt6826sDescriptor,
  mt6835Descriptor,
  sc7a20hSpiDescriptor,
];

export const PHASE5_CP3_DEVICES = [
  ...PHASE5_CP3_I2C_AND_DUAL_DESCRIPTORS.map((d) => describedDevice(d)),
  ...PHASE5_CP3_I2C_AND_DUAL_DESCRIPTORS.filter((d) => d.spi).map((d) => describedSpiDevice(d)),
  ...PHASE5_CP3_SPI_ONLY_DESCRIPTORS.map((d) => describedSpiDevice(d)),
  tpl0501,
];
