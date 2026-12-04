/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 nsht30 描述文件（纳芯微 NOVOSENSE NSHT30 I2C 温湿度传感器），由 ./engine 的 describedDevice 变成设备定义（type nsht30）。
 * [POS]: sim/devices/described 的命令/应答型温湿度传感器；依据纳芯微电子《NSHT30 Digital Relative Humidity and Temperature Sensor Datasheet》Rev 1.1：
 *        I2C 地址 0x44（ADDR 低，默认）/ 0x45（ADDR 高）；命令 16 位大端，CRC-8 多项式 0x31、初值 0xFF（0xBEEF → 0x92）。
 *        单次测量：带时钟延展 0x2C06/0D/10（高/中/低重复性）、不带延展 0x2400/0B/16（测量未完成读头 NACK）；测量耗时高 15 ms / 中 6 ms / 低 4 ms。
 *        周期测量：0.5/1/2/4/10 mps × 高/中/低重复性，Fetch Data 0xE000 读取并清空缓存，Break 0x3093 停止周期（1 ms 恢复）；
 *        软复位 0x30A2（tSR 1.5 ms）、上电 tPU 1 ms、可选 nRESET 引脚（低 ≥ 1 µs 复位）；
 *        加热器 0x306D/0x3066、读状态寄存器 0xF32D（复位 0x8010）、清状态寄存器 0x3041、读 32 位序列号 0x3780 / 0x3682（两字各带 CRC-8）。
 *        换算：S_T = round((T + 45) / 175 × 65535)，S_RH = round(RH / 100 × 65535)，钳位 0..65535。
 *        不建模：报警限值与 ALERT 引脚、加热器温升物理效应。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const TEMPERATURE = ['q.temperature', ['sub', -45], ['div', 175], ['mul', 65535], ['round'], ['clamp', 0, 65535]];
const HUMIDITY = ['q.humidity', ['sub', 0], ['div', 100], ['mul', 65535], ['round'], ['clamp', 0, 65535]];
const CRC = { width: 8, poly: 0x31, init: 0xff };
const FIELDS = { temperature: TEMPERATURE, humidity: HUMIDITY };

const STOP_PERIODIC = [{ stop: 'periodic' }, { slot: 'memory', clear: true }];
const TO_ANSWER = [{ slot: 'answer', frame: 'measurement' }];
const TO_MEMORY = [{ slot: 'memory', frame: 'measurement' }];

export default {
  type: 'nsht30',
  title: 'NOVOSENSE NSHT30 humidity and temperature sensor (I2C, CRC-8)',
  chips: ['NSHT30', 'NSHT30-DSPR', 'NSHT30-DSNR'],
  datasheet: [{
    name: 'NOVOSENSE NSHT30 Digital Relative Humidity and Temperature Sensor Datasheet',
    version: 'Rev 1.1',
    url: 'https://www.novosns.com/en/nsht30',
    sections: [
      'Electrical & Timing Specifications (tPU 1 ms, tSR 1.5 ms, tMEAS low 4 ms / med 6 ms / high 15 ms)',
      'I2C Interface & Address Selection (0x44 ADDR low / 0x45 ADDR high)',
      'Single-Shot & Periodic Measurement Commands (0x2Cxx / 0x24xx / 0x20xx-0x27xx, Fetch 0xE000, Break 0x3093)',
      'Soft Reset (0x30A2), Heater (0x306D/0x3066), Status Register (0xF32D/0x3041), Serial Number (0x3780/0x3682)',
      'CRC-8 Checksum (poly 0x31, init 0xFF) and T/RH Conversion Equations',
    ],
  }],
  address: { default: 0x44, allowed: [0x44, 0x45], hint: '0x44 (ADDR low) | 0x45 (ADDR high)' },
  quantities: {
    temperature: { min: -40, max: 125, default: 25, unit: '°C', description: 'Ambient temperature at the sensor.' },
    humidity: { min: 0, max: 100, default: 50, unit: '%RH', description: 'Ambient relative humidity at the sensor.' },
  },
  registers: { status: { reset: 0x8010 } },
  powerUpUs: 1000,
  resetPin: { pin: 'rst', active: 0, pull: 1, minActiveUs: 1, recoverUs: 1000 },
  measurements: {
    high: { timeUs: 15000, sample: 'end', fields: FIELDS },
    medium: { timeUs: 6000, sample: 'end', fields: FIELDS },
    low: { timeUs: 4000, sample: 'end', fields: FIELDS },
  },
  frames: {
    measurement: {
      fields: [{ value: 'f.temperature', bytes: 2 }, { value: 'f.humidity', bytes: 2 }], crc: CRC,
      event: { kind: 'read', at: 'begin', data: { temperature: 'q.temperature', humidity: 'q.humidity', reads: 'c.reads' } },
    },
    status: { fields: [{ value: 'r.status', bytes: 2 }], crc: CRC },
    serial: { fields: [{ value: 0x0300, bytes: 2 }, { value: 0x5430, bytes: 2 }], crc: CRC },
  },
  protocol: 'command',
  command: {
    bytes: 2,
    prelude: [
      { if: ['cmd', ['ne', 0xf32d]], then: [{ reg: 'status', set: ['r.status', ['andNot', 0x0002]] }] },
      { stop: 'single' }, { slot: 'answer', clear: true },
    ],
    unknown: [{ reg: 'status', set: ['r.status', ['or', 0x0002]] }],
  },
  read: { idle: null },
  commands: [
    { code: 0x2c06, do: [...STOP_PERIODIC, { start: 'single', measure: 'high', repeat: 'once', stretch: true, done: TO_ANSWER }] },
    { code: 0x2c0d, do: [...STOP_PERIODIC, { start: 'single', measure: 'medium', repeat: 'once', stretch: true, done: TO_ANSWER }] },
    { code: 0x2c10, do: [...STOP_PERIODIC, { start: 'single', measure: 'low', repeat: 'once', stretch: true, done: TO_ANSWER }] },
    { code: 0x2400, do: [...STOP_PERIODIC, { start: 'single', measure: 'high', repeat: 'once', stretch: false, done: TO_ANSWER }] },
    { code: 0x240b, do: [...STOP_PERIODIC, { start: 'single', measure: 'medium', repeat: 'once', stretch: false, done: TO_ANSWER }] },
    { code: 0x2416, do: [...STOP_PERIODIC, { start: 'single', measure: 'low', repeat: 'once', stretch: false, done: TO_ANSWER }] },
    { code: 0x2032, do: [...STOP_PERIODIC, { start: 'periodic', measure: 'high', repeat: 'periodic', periodUs: 2000000, labels: { mps: 0.5 }, done: TO_MEMORY }] },
    { code: 0x2024, do: [...STOP_PERIODIC, { start: 'periodic', measure: 'medium', repeat: 'periodic', periodUs: 2000000, labels: { mps: 0.5 }, done: TO_MEMORY }] },
    { code: 0x202f, do: [...STOP_PERIODIC, { start: 'periodic', measure: 'low', repeat: 'periodic', periodUs: 2000000, labels: { mps: 0.5 }, done: TO_MEMORY }] },
    { code: 0x2130, do: [...STOP_PERIODIC, { start: 'periodic', measure: 'high', repeat: 'periodic', periodUs: 1000000, labels: { mps: 1 }, done: TO_MEMORY }] },
    { code: 0x2126, do: [...STOP_PERIODIC, { start: 'periodic', measure: 'medium', repeat: 'periodic', periodUs: 1000000, labels: { mps: 1 }, done: TO_MEMORY }] },
    { code: 0x212d, do: [...STOP_PERIODIC, { start: 'periodic', measure: 'low', repeat: 'periodic', periodUs: 1000000, labels: { mps: 1 }, done: TO_MEMORY }] },
    { code: 0x2236, do: [...STOP_PERIODIC, { start: 'periodic', measure: 'high', repeat: 'periodic', periodUs: 500000, labels: { mps: 2 }, done: TO_MEMORY }] },
    { code: 0x2220, do: [...STOP_PERIODIC, { start: 'periodic', measure: 'medium', repeat: 'periodic', periodUs: 500000, labels: { mps: 2 }, done: TO_MEMORY }] },
    { code: 0x222b, do: [...STOP_PERIODIC, { start: 'periodic', measure: 'low', repeat: 'periodic', periodUs: 500000, labels: { mps: 2 }, done: TO_MEMORY }] },
    { code: 0x2334, do: [...STOP_PERIODIC, { start: 'periodic', measure: 'high', repeat: 'periodic', periodUs: 250000, labels: { mps: 4 }, done: TO_MEMORY }] },
    { code: 0x2322, do: [...STOP_PERIODIC, { start: 'periodic', measure: 'medium', repeat: 'periodic', periodUs: 250000, labels: { mps: 4 }, done: TO_MEMORY }] },
    { code: 0x2329, do: [...STOP_PERIODIC, { start: 'periodic', measure: 'low', repeat: 'periodic', periodUs: 250000, labels: { mps: 4 }, done: TO_MEMORY }] },
    { code: 0x2737, do: [...STOP_PERIODIC, { start: 'periodic', measure: 'high', repeat: 'periodic', periodUs: 100000, labels: { mps: 10 }, done: TO_MEMORY }] },
    { code: 0x2721, do: [...STOP_PERIODIC, { start: 'periodic', measure: 'medium', repeat: 'periodic', periodUs: 100000, labels: { mps: 10 }, done: TO_MEMORY }] },
    { code: 0x272a, do: [...STOP_PERIODIC, { start: 'periodic', measure: 'low', repeat: 'periodic', periodUs: 100000, labels: { mps: 10 }, done: TO_MEMORY }] },
    { code: 0xe000, do: [{ slot: 'answer', from: 'memory' }] },
    { code: 0x3093, do: [{ stop: 'periodic' }, { slot: 'memory', clear: true }, { busy: 1000 }] },
    { code: 0x30a2, do: [{ reset: true }, { busy: 1500 }] },
    { code: 0x306d, do: [{ reg: 'status', set: ['r.status', ['or', 0x2000]] }] },
    { code: 0x3066, do: [{ reg: 'status', set: ['r.status', ['andNot', 0x2000]] }] },
    { code: 0xf32d, do: [{ slot: 'answer', frame: 'status' }] },
    { code: 0x3041, do: [{ reg: 'status', set: ['r.status', ['andNot', 0x8c10]] }] },
    { code: 0x3780, do: [{ slot: 'answer', frame: 'serial' }] },
    { code: 0x3682, do: [{ slot: 'answer', frame: 'serial' }] },
  ],
  state: {
    temperature: 'q.temperature', humidity: 'q.humidity',
    heater: ['r.status', ['and', 0x2000], ['bool']], status: 'r.status',
    mode: ['run.periodic', ['if', { lit: 'periodic' }, { lit: 'single' }]], mps: 'run.periodic.mps',
    measuring: 'run.single', resetHeld: 'reset.held',
    measurements: 'c.measurements', reads: 'c.reads', raw: 'last',
  },
};
