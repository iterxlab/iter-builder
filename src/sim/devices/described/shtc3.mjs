/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 shtc3 描述文件（Sensirion SHTC3 温湿度传感器，I2C），由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的命令/应答型温湿度传感器；依据 Sensirion《Datasheet SHTC3》Version 4（December 2022）：
 *        地址固定 0x70（表 8）；16 位命令（5 节）：睡眠 0xB098（表 9）、唤醒 0x3517（表 10）、测量 0x7CA2/0x5C24/0x7866/0x58E0（普通）与 0x6458/0x44DE/0x609C/0x401A（低功耗）
 *        四种组合是“时钟延展 / 不延展 × 先温度 / 先湿度”（表 11），软复位 0x805D（表 12），读 ID 0xEFC8（表 14）；
 *        测量中不应答任何地址头，延展命令的读头应答并拉低 SCL 到测量结束（5.5 节）；结果是两个 16 位字，各带 CRC-8（多项式 0x31、初值 0xFF，表 16）；
 *        换算（5.11 节）RH = 100 × SRH / 2^16，T = −45 + 175 × ST / 2^16，这里按反解四舍五入并钳进 16 位；
 *        时序取表 5 典型值：上电 tPU 180 µs、软复位 tSR 180 µs、测量 tMEAS 普通 10.8 ms、低功耗 0.7 ms；唤醒时间按图 7 指向的表 5 取 tPU 180 µs。
 *        ID（表 15）：bit11 与 bit5..0 是产品码 1 / 000111，其余位“不定、因片而异”，这里是常量参数 idInfo（缺省 0）填进这些位。
 *        数据手册没写的按最少假设：睡眠中除唤醒以外的命令手册说要先唤醒，模型不执行并计 unmodeled；空闲时收到唤醒命令没有动作；
 *        测量结果读出一次后清掉（再读读头 NACK）；新命令丢弃未读结果。
 *        不建模：I2C 广播复位（General Call 0x0006，5.8 节；地址 0x00 不在本设备）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* 5.11 节换算的反解 */
const ST = ['q.temperature', ['sub', -45], ['div', 175], ['mul', 65536], ['round'], ['clamp', 0, 65535]];
const SRH = ['q.humidity', ['div', 100], ['mul', 65536], ['round'], ['clamp', 0, 65535]];
const CRC = { poly: 0x31, init: 0xff };
const FIELDS = { t: ST, rh: SRH };
const EVENT = { kind: 'read', at: 'begin', data: { temperature: 'q.temperature', humidity: 'q.humidity', reads: 'c.reads' } };

/* 测量：普通 / 低功耗 × 延展 / 不延展 × 先温度 / 先湿度（表 11） */
const measure = (code, mode, stretch, first) => ({
  code,
  do: [{
    if: 'l.sleeping', then: [{ unmodeled: 'command while asleep (the datasheet requires the wakeup command first)' }],
    else: [{ start: 'meas', measure: mode, repeat: 'once', stretch, labels: { mode, first }, done: [{ slot: 'answer', frame: first }] }],
  }],
});
const awake = (effects) => [{ if: 'l.sleeping', then: [{ unmodeled: 'command while asleep (the datasheet requires the wakeup command first)' }], else: effects }];

export default {
  type: 'shtc3',
  title: 'Sensirion SHTC3 humidity and temperature sensor (I2C)',
  chips: ['SHTC3'],
  datasheet: [{
    name: 'Sensirion Datasheet SHTC3', version: 'Version 4, December 2022',
    url: 'https://sensirion.com/media/documents/643F9C8E/63A5A436/Datasheet_SHTC3.pdf',
    sections: ['Table 5 (tPU, tSR, tMEAS typical)', 'Table 8 (address 0x70)', '5.2 and Tables 9–10 (sleep, wakeup)', '5.3 and Table 11 (measurement commands)', '5.4 and Figure 7 (sequence, wakeup time)',
      '5.5 (NACK while measuring, clock stretching)', '5.6 (read-out, two words with CRC)', '5.7 and Table 12 (soft reset)', '5.9 and Tables 14–15 (ID register)', '5.10 and Table 16 (CRC-8)', '5.11 (conversion)'],
  }],
  address: { default: 0x70, allowed: [0x70], hint: '0x70 (fixed)' },
  quantities: {
    temperature: { min: -40, max: 125, default: 25, unit: '°C', description: 'Ambient temperature at the sensor.' },
    humidity: { min: 0, max: 100, default: 50, unit: '%RH', description: 'Ambient relative humidity at the sensor.' },
  },
  /* 表 15：ID 的 bit15..12、bit10..6 因片而异 */
  params: { idInfo: { min: 0, max: 65535, default: 0 } },
  labels: { sleeping: false },
  powerUpUs: 180,
  measurements: {
    normal: { timeUs: 10800, sample: 'end', fields: FIELDS },
    lowPower: { timeUs: 700, sample: 'end', fields: FIELDS },
  },
  frames: {
    tFirst: { fields: [{ value: 'f.t', bytes: 2 }, { value: 'f.rh', bytes: 2 }], crc: CRC, event: EVENT },
    rhFirst: { fields: [{ value: 'f.rh', bytes: 2 }, { value: 'f.t', bytes: 2 }], crc: CRC, event: EVENT },
    id: { fields: [{ value: ['p.idInfo', ['and', 0xf7c0], ['or', 0x0807]], bytes: 2 }], crc: CRC },
  },
  /* 5.5 节：测量中写头一律 NACK；不延展的测量中读头没有应答可读，同样 NACK */
  nack: { write: 'run.meas' },
  protocol: 'command',
  command: { bytes: 2, prelude: [{ slot: 'answer', clear: true }] },
  read: { idle: null },
  commands: [
    measure(0x7ca2, 'normal', true, 'tFirst'), measure(0x5c24, 'normal', true, 'rhFirst'),
    measure(0x7866, 'normal', false, 'tFirst'), measure(0x58e0, 'normal', false, 'rhFirst'),
    measure(0x6458, 'lowPower', true, 'tFirst'), measure(0x44de, 'lowPower', true, 'rhFirst'),
    measure(0x609c, 'lowPower', false, 'tFirst'), measure(0x401a, 'lowPower', false, 'rhFirst'),
    { code: 0xb098, do: awake([{ label: { sleeping: true } }]) },
    { code: 0x3517, do: [{ if: 'l.sleeping', then: [{ label: { sleeping: false } }, { busy: 180 }] }] },
    { code: 0x805d, do: awake([{ reset: true }, { busy: 180 }]) },
    { code: 0xefc8, do: awake([{ slot: 'answer', frame: 'id' }]) },
  ],
  state: {
    temperature: 'q.temperature', humidity: 'q.humidity', sleeping: 'l.sleeping', measuring: 'run.meas', mode: 'run.meas.mode',
    measurements: 'c.measurements', reads: 'c.reads', ignored: 'c.ignored', raw: 'last',
  },
};
