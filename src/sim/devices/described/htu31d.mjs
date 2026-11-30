/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 htu31d 描述文件（TE Connectivity HTU31D I2C 温湿度传感器），由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的一字节命令/应答型；依据 TE《HTU31D RH/T SENSOR IC》REV3（2021-01）：
 *        地址 1000'00x，IC_Add 接 GND = 0x40、接 VDD = 0x41（表 7）；每条命令是“地址 + 一个命令字节”，命令字节最低位 X 不关心（表 10）：
 *        Conversion 010[OSRRH1 OSRRH0][OSRT1 OSRT0]X（0x40..0x5F）、Read T & RH 0x00、Read RH 0x10、Reset 0x1E、Heater on 0x04、Heater off 0x02、
 *        Read serial number 0x0A、Read Diagnostic 0x08。测量顺序（表 10 后）：先 Conversion 并等转换时间，再用读命令取数；读数只由 Conversion 更新。
 *        Read T & RH 回 温度 16 位 + CRC、湿度 16 位 + CRC（图 6）；Read RH 回 湿度 16 位 + CRC（图 7）；序列号 24 位 + CRC（图 11）。
 *        CRC-8：x^8 + x^5 + x^4 + 1、初值 0x00、无终值运算、覆盖读出的数据（表 14）。
 *        换算（Conversion of signal outputs 节）：RH = 100 × S_RH / (2^16 − 1)，T = −40 + 165 × S_T / (2^16 − 1)，与 OSR 无关；反解四舍五入并钳进 0..65535。
 *        时长（表 5，典型值）：湿度 OSR 3/2/1/0 = 7.8/3.9/2.0/1.0 ms，温度 OSR 3/2/1/0 = 12.1/6.1/3.1/1.6 ms；上电只给最大 1 ms；
 *        软复位表 5 给最大 15 ms、正文 Reset 节写“less than 5ms”，取较宽的 15 ms 上限（busy bound 'max'，Adafruit HTU31D 1.1.3 复位后正好 delay(15)）。
 *        数据手册没写的按最少假设：一次 Conversion 先测温度再测湿度，总时长 = 两者之和（手册分列两项、没说可并行）；转换中收到读命令回上一次的结果；
 *        首次转换前读数为 0；序列号是参数（出厂唯一），默认 1（Adafruit 库把 0 当读失败，真片不会是 0）；加热器只记在 state.heater，不改读数（手册只给功率）。
 *        不建模：Read Diagnostic（图 12 的应答帧格式正文没写，计 unmodeled）、RST 引脚复位、软件地址（出厂选配）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const TEMPERATURE = ['q.temperature', ['sub', -40], ['div', 165], ['mul', 65535], ['round'], ['clamp', 0, 65535]];
const HUMIDITY = ['q.humidity', ['div', 100], ['mul', 65535], ['round'], ['clamp', 0, 65535]];
const CRC = { width: 8, poly: 0x31, init: 0x00 };
/* 表 5 典型转换时间（µs），下标 = OSR */
const RH_US = [1000, 2000, 3900, 7800];
const T_US = [1600, 3100, 6100, 12100];

const measurements = {};
const conversions = [];
for (let rh = 0; rh < 4; rh++) for (let t = 0; t < 4; t++) {
  const name = `osr${rh}${t}`;
  measurements[name] = { timeUs: T_US[t] + RH_US[rh], sample: 'end', fields: { temperature: TEMPERATURE, humidity: HUMIDITY } };
  conversions.push({
    mask: 0xfe, match: 0x40 | (rh << 3) | (t << 1),
    do: [{ start: 'conv', measure: name, repeat: 'once', labels: { osr: `RH${rh} T${t}` }, done: [{ reg: 'rawT', set: 'f.temperature' }, { reg: 'rawRh', set: 'f.humidity' }] }],
  });
}

export default {
  type: 'htu31d',
  title: 'TE Connectivity HTU31D humidity and temperature sensor (I2C)',
  chips: ['HTU31D'],
  datasheet: [{
    name: 'TE Connectivity HTU31D RH/T Sensor IC', version: 'REV3, January 2021', url: 'https://www.farnell.com/datasheets/3189265.pdf',
    sections: ['Table 5 (timing specifications)', 'Table 7 (I2C address by IC_Add)', 'Table 10 (user commands)', 'Table 11 (OSR)', 'Figures 6, 7, 11 (read T&RH, read RH, serial number)',
      'Reset (less than 5 ms)', 'Heater on / off', 'Table 14 (I2C CRC properties)', 'Conversion of signal outputs'],
  }],
  address: { default: 0x40, allowed: [0x40, 0x41], hint: '0x40 (IC_Add GND) | 0x41 (IC_Add VDD)' },
  quantities: {
    temperature: { min: -40, max: 125, default: 25, unit: '°C', description: 'Ambient temperature at the sensor.' },
    humidity: { min: 0, max: 100, default: 50, unit: '%RH', description: 'Ambient relative humidity at the sensor.' },
  },
  params: { serial: { min: 1, max: 0xffffff, default: 1 } },
  powerUpUs: 1000,
  registers: { rawT: { reset: 0 }, rawRh: { reset: 0 }, heater: { reset: 0 } },
  measurements,
  frames: {
    th: { fields: [{ value: 'r.rawT', bytes: 2 }, { value: 'r.rawRh', bytes: 2 }], crc: CRC, event: { kind: 'read', at: 'begin', data: { temperature: 'q.temperature', humidity: 'q.humidity', reads: 'c.reads' } } },
    rh: { fields: [{ value: 'r.rawRh', bytes: 2 }], crc: CRC },
    serial: { fields: [{ value: 'p.serial', bytes: 3 }], crc: CRC },
  },
  protocol: 'command',
  command: { bytes: 1 },
  read: { idle: null },
  commands: [
    ...conversions,
    { mask: 0xfe, match: 0x00, do: [{ slot: 'answer', frame: 'th' }] },
    { mask: 0xfe, match: 0x10, do: [{ slot: 'answer', frame: 'rh' }] },
    { mask: 0xfe, match: 0x0a, do: [{ slot: 'answer', frame: 'serial' }] },
    { mask: 0xfe, match: 0x04, do: [{ reg: 'heater', set: 1 }] },
    { mask: 0xfe, match: 0x02, do: [{ reg: 'heater', set: 0 }] },
    { mask: 0xfe, match: 0x1e, do: [{ reset: true }, { busy: 15000, bound: 'max' }] },
  ],
  state: {
    temperature: 'q.temperature', humidity: 'q.humidity', converting: 'run.conv', heater: ['r.heater', ['bool']],
    rawTemperature: ['r.rawT', ['add', 0]], rawHumidity: ['r.rawRh', ['add', 0]],
    measurements: 'c.measurements', reads: 'c.reads', ignored: 'c.ignored', unmodeled: 'c.unmodeled',
  },
};
