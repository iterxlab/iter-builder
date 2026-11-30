/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 sht4x 描述文件（Sensirion SHT40/SHT41/SHT43/SHT45 I2C 温湿度传感器），由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的一字节命令/应答示例；依据 Sensirion《Datasheet SHT4x》Version 7.3（2026-06，与 6.5 的命令、换算、地址相同），各型号只差精度，接口相同：
 *        地址按订货型号 0x44 / 0x45 / 0x46（表 11、表 12）；命令 1 字节（表 8）：0xFD/0xF6/0xE0 高/中/低重复性测温湿度，0x89 读序列号，0x94 软复位，
 *        0x39/0x32/0x2F/0x24/0x1E/0x15 加热器（200/110/20 mW × 1 s/0.1 s），加热到时后做一次高重复性测量再关加热器（4.9 节）。
 *        不支持时钟延展，测量或加热进行中读头回 NACK；数据只能读一次，第一次被应答的读头之后即删除（4.1 节）。
 *        应答 6 字节：温度 2 字节 + CRC、湿度 2 字节 + CRC（4.3 节）；CRC-8 多项式 0x31、初值 0xFF（表 7）；序列号是两个 16 位字各带 CRC（4.7 节）。
 *        换算（4.6 节）：T = −45 + 175 × S_T / (2^16 − 1)，RH = −6 + 125 × S_RH / (2^16 − 1)，反解后四舍五入并钳进 0..65535；传感器不裁剪 RH，0..100 %RH 落在编码范围内。
 *        时长按规格书典型值（真片在典型值附近完成；表头“Max. values are measured at -40 °C and 1.08 V supply voltage”，最大值是极端条件下的上限）。
 *          依据 Datasheet SHT4x Version 7.3（2026-06）表 5“System timing specifications”（第 10 页，Min / Typ / Max）：
 *          tPU 上电 - 0.3 1 ms；tSR 软复位 - - 1 ms（只给最大值）；tMEAS,l 低 - 1.3 1.6 ms；tMEAS,m 中 - 3.7 4.5 ms；tMEAS,h 高 - 6.9 8.3 ms；
 *          tHeater 长 0.9 1 1.1 s、短 0.09 0.1 0.11 s。取 tPU 0.3 ms、测量 6.9/3.7/1.3 ms、加热 1 s / 0.1 s（再加一次高重复性测量 6.9 ms，表 8：加热结束前做一次高精度测量）；
 *          tSR 只有最大值 1 ms（busy bound 'max'）：手册没写复位中收到命令怎么回应，真片不慢于上限（Adafruit SHT4x 1.0.5 复位后 delay(1)，ESP32 上不足 1 ms 照样能用），
 *          上限之内的命令照常执行并计 unmodeled（atUs / maxUs，HOST_CONTRACT §9.1），没人访问时复位在 1 ms 完成。手册没给读序列号 0x89 的时长，按立即可读。
 *        数据手册没写的按最少假设并与 sht3x 一致：上电（0.3 ms，有典型值）忙窗口内写头照常应答但命令丢弃；新命令取代进行中的测量与未读的应答。
 *        不建模：I2C General Call 复位（广播地址不归本设备）；加热器的升温（手册只给功率，不给温升），加热只记在 state.heater。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* 4.6 节换算的反解，运算顺序即公式顺序；表 7 的 CRC */
const TEMPERATURE = ['q.temperature', ['sub', -45], ['div', 175], ['mul', 65535], ['round'], ['clamp', 0, 65535]];
const HUMIDITY = ['q.humidity', ['sub', -6], ['div', 125], ['mul', 65535], ['round'], ['clamp', 0, 65535]];
const CRC = { width: 8, poly: 0x31, init: 0xff };
const FIELDS = { temperature: TEMPERATURE, humidity: HUMIDITY };
const TO_ANSWER = [{ slot: 'answer', frame: 'measurement' }];

/* 测量：时长取表 5 典型值；加热命令 = 加热时长 + 一次高重复性测量 */
const measure = (measurement, heater) => [{
  start: 'meas', measure: measurement, repeat: 'once', labels: { heater },
  done: TO_ANSWER,
}];

/* 型号按地址（表 11 命名第 7 位 A/B/C = 0x44/0x45/0x46；表 12 订货选项，制造商型号含卷带后缀 -R2 / -R3）：
 * 只写基本型号（SHT40 等）的列在该型号有供货的每个地址下——SHT40 三个地址都有，SHT43 0x44/0x45，SHT41、SHT45 只有 0x44。
 * 表 12 没有的组合（如 SHT41-BD1B、SHT45-CD1F）不是订货型号，不列 */
const REELS = {
  'SHT40-AD1B': ['R2', 'R3'], 'SHT40-AD1F': ['R2'], 'SHT40-AD1P': ['R2'], 'SHT41-AD1B': ['R2', 'R3'], 'SHT41-AD1F': ['R2'], 'SHT41-AD1P': ['R2'],
  'SHT43-ADCB': ['R2', 'R3'], 'SHT45-AD1B': ['R2', 'R3'], 'SHT45-AD1F': ['R2'],
  'SHT40-BD1B': ['R2', 'R3'], 'SHT40-BD1F': ['R2'], 'SHT43-BDCB': ['R3'],
  'SHT40-CD1B': ['R3'],
};
const parts = (bases, address) => {
  const codes = Object.keys(REELS).filter((code) => code[6] === address);
  return [...bases, ...codes, ...codes.flatMap((code) => REELS[code].map((reel) => `${code}-${reel}`))];
};
const ORDERED = { '0x44': parts(['SHT40', 'SHT41', 'SHT43', 'SHT45'], 'A'), '0x45': parts(['SHT40', 'SHT43'], 'B'), '0x46': parts(['SHT40'], 'C') };

export default {
  type: 'sht4x',
  title: 'Sensirion SHT40 / SHT41 / SHT43 / SHT45 humidity and temperature sensor (I2C)',
  chips: [...new Set(Object.values(ORDERED).flat())],
  chipsBy: { param: 'address', values: ORDERED },
  datasheet: [{
    name: 'Sensirion Datasheet SHT4x', version: 'Version 7.3, June 2026',
    sections: ['Table 5 (timing, typical; soft reset max only)', '4.1 (I2C, no clock stretching, NACK while busy, data read once)', '4.3 (data type & length)', 'Table 7 (CRC-8)',
      'Table 8 (commands)', '4.6 (conversion)', '4.7 (serial number)', '4.8 (reset)', '4.9 and Table 9 (heater)', 'Tables 11 and 12 (I2C address by part)', 'Table 12 (ordering options: manufacturer part numbers and their I2C address)'],
  }],
  address: { default: 0x44, allowed: [0x44, 0x45, 0x46], hint: '0x44 (SHT4x-A) | 0x45 (SHT4x-B) | 0x46 (SHT4x-C)' },
  quantities: {
    temperature: { min: -40, max: 125, default: 25, unit: '°C', description: 'Ambient temperature at the sensor.' },
    humidity: { min: 0, max: 100, default: 50, unit: '%RH', description: 'Ambient relative humidity at the sensor.' },
  },
  /* 序列号（4.7 节）：每颗传感器出厂唯一，这里是参数 */
  params: { serial: { min: 0, max: 4294967295, default: 0 } },
  powerUpUs: 300,
  measurements: {
    high: { timeUs: 6900, sample: 'end', fields: FIELDS },
    medium: { timeUs: 3700, sample: 'end', fields: FIELDS },
    low: { timeUs: 1300, sample: 'end', fields: FIELDS },
    heatLong: { timeUs: 1006900, sample: 'end', fields: FIELDS },
    heatShort: { timeUs: 106900, sample: 'end', fields: FIELDS },
  },
  frames: {
    measurement: {
      fields: [{ value: 'f.temperature', bytes: 2 }, { value: 'f.humidity', bytes: 2 }], crc: CRC,
      event: { kind: 'read', at: 'begin', data: { temperature: 'q.temperature', humidity: 'q.humidity', reads: 'c.reads' } },
    },
    serial: { fields: [{ value: ['p.serial', ['shr', 16]], bytes: 2 }, { value: ['p.serial', ['and', 0xffff]], bytes: 2 }], crc: CRC },
  },
  protocol: 'command',
  command: { bytes: 1, prelude: [{ stop: 'meas' }, { slot: 'answer', clear: true }] },
  read: { idle: null },
  commands: [
    { code: 0xfd, do: measure('high', null) },
    { code: 0xf6, do: measure('medium', null) },
    { code: 0xe0, do: measure('low', null) },
    { code: 0x39, do: measure('heatLong', '200mW-1s') },
    { code: 0x32, do: measure('heatShort', '200mW-0.1s') },
    { code: 0x2f, do: measure('heatLong', '110mW-1s') },
    { code: 0x24, do: measure('heatShort', '110mW-0.1s') },
    { code: 0x1e, do: measure('heatLong', '20mW-1s') },
    { code: 0x15, do: measure('heatShort', '20mW-0.1s') },
    { code: 0x89, do: [{ slot: 'answer', frame: 'serial' }] },
    { code: 0x94, do: [{ reset: true }, { busy: 1000, bound: 'max' }] },
  ],
  state: {
    temperature: 'q.temperature', humidity: 'q.humidity', measuring: 'run.meas', heater: 'run.meas.heater',
    measurements: 'c.measurements', reads: 'c.reads', ignored: 'c.ignored', raw: 'last',
  },
};
