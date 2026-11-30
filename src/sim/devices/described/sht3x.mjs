/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 sht3x 描述文件（Sensirion SHT30/SHT31/SHT35 I2C 温湿度传感器），由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的命令/应答型示例；依据 Sensirion《Datasheet SHT3x-DIS》Version 7（2022-12），三个型号只差精度，接口相同：
 *        地址 0x44（ADDR 接低）/ 0x45（ADDR 接高）（表 8）；命令 16 位、MSB 先，第二字节被应答即执行（4.2 节）。
 *        单次测量（表 9）：0x2C06/0D/10 带时钟延展、0x2400/0B/16 不带；不带延展时测量未完成或没有数据，读头回 NACK（4.4 节）。
 *        周期测量 0.5/1/2/4/10 mps（表 10）与 ART 0x2B32（4 Hz，表 12，重复性手册未写，按高重复性计时）；Fetch Data 0xE000 取最近一组并清空，无数据读头回 NACK（4.6 节）；
 *        Break 0x3093 停止周期并回单次模式，耗时 1 ms（4.8 节）。软复位 0x30A2（tSR 1.5 ms）与上电（tPU 1 ms）期间不处理命令（4.9 节、表 4）。
 *        可选 rst 脚即 nRESET（3.6、4.9 节：内部上拉，低 ≥ 1 µs 产生类似硬复位的复位）：低满 1 µs 即进入复位并保持到释放，期间地址头（读写）全部 NACK，释放后再经 tPU。
 *        加热器 0x306D/0x3066（表 16，复位后关）；状态寄存器 0xF32D（表 18：bit15 告警挂起、bit13 加热器、bit4 复位、bit1 上条命令未执行；复位值 0x8010）与清除 0x3041（表 19，清 15、11、10、4）。
 *        数据每 16 位后跟 CRC-8（多项式 0x31、初值 0xFF，表 20）；S_T = (T + 45) / 175 × 65535，S_RH = RH / 100 × 65535（4.13 节），超出编码范围钳位。
 *        时长取表 4（VDD 2.4–5.5 V）最大值。总线事务同步完成，时钟延展不占仿真时间：延展读头早到时测量当场完成。
 *        数据手册未定义的情形按确定规则处理：tPU、tSR 与 Break 后 1 ms 内写头照常应答但命令丢弃（仿真里 MCU 与传感器同刻上电、固件没有启动延时，
 *        这时拒绝地址头会让开机探测失败，而真实板子的启动时间远长于 tPU）；新命令取代未读的应答与进行中的单次测量；单次结果读出即消耗。
 *        告警限值与 ALERT 引脚由另一份应用笔记定义，不建模；加热器只改状态位，升温幅度数据手册未给出。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* 4.13 节换算，表 20 的 CRC；运算顺序即手册公式的顺序 */
const TEMPERATURE = ['q.temperature', ['sub', -45], ['div', 175], ['mul', 65535], ['round'], ['clamp', 0, 65535]];
const HUMIDITY = ['q.humidity', ['sub', 0], ['div', 100], ['mul', 65535], ['round'], ['clamp', 0, 65535]];
const CRC = { width: 8, poly: 0x31, init: 0xff };
const FIELDS = { temperature: TEMPERATURE, humidity: HUMIDITY };

/* 表 9 单次测量：先停周期测量，测完装进 answer；带延展的读头早到时当场完成 */
const STOP_PERIODIC = [{ stop: 'periodic' }, { slot: 'memory', clear: true }];
const TO_ANSWER = [{ slot: 'answer', frame: 'measurement' }];
/* 表 10 / 表 12 周期测量：以命令时刻为原点的网格，第 k 次在 k 个周期后开始、一个测量时长后完成，结果进 memory 等 Fetch Data */
const TO_MEMORY = [{ slot: 'memory', frame: 'measurement' }];

export default {
  type: 'sht3x',
  title: 'Sensirion SHT30 / SHT31 / SHT35 humidity and temperature sensor (I2C)',
  chips: ['SHT30', 'SHT31', 'SHT35', 'SHT30-DIS-B', 'SHT31-DIS-B', 'SHT35-DIS-B', 'SHT30-DIS-B2.5kS', 'SHT30-DIS-B10kS', 'SHT31-DIS-B2.5kS', 'SHT31-DIS-B10kS', 'SHT35-DIS-B2.5kS', 'SHT35-DIS-B10kS', 'GXHT30'],
  datasheet: [{
    name: 'Sensirion Datasheet SHT3x-DIS', version: 'Version 7, 2022-12',
    sections: ['Table 4 (timing, max)', 'Table 8 (I2C address)', '3.6 / 4.9 (nRESET)', '4.2 (command)', '4.3–4.4, Table 9 (single shot)', '4.5–4.6, Tables 10 and 12 (periodic, ART, fetch)',
      '4.8 (break)', '4.9 (soft reset)', '4.10, Table 16 (heater)', '4.11, Tables 17–19 (status register)', '4.12, Table 20 (CRC-8)', '4.13 (conversion)', 'Table 23 (ordering information: SHT3x-DIS-B2.5kS / -B10kS)'],
  }, {
    /* GXHT30：同一套命令（表 9–18：单次 0x2C06/0D/10、0x2400/0B/16，周期、Fetch 0xE000、Break 0x3093、软复位 0x30A2、加热器、状态 0xF32D / 0x3041）、
     * 同一 CRC-8（0x31，初值 0xFF）与地址（ADDR 低 0x44 / 高 0x45），测量时间最大值 4.5 / 6.5 / 15.5 ms 与 SHT3x-DIS 表 4 相同。
     * 与本模型的差别：tPU 最大 1.5 ms（SHT3x 1 ms，模型按 1 ms），命令表里没有 ART 0x2B32（模型照 SHT3x 受理） */
    name: 'GXCAS GXHT30 datasheet (中科银河芯 GXHT30 温湿度传感器)', version: 'Datasheet_V4.2',
    url: 'https://www.unikeyic.com/media/datasheet/6e/b2/31fc/6eb231fcfb7054dc87549682a72177b0.pdf',
    sections: ['Table 5 (timing: tPU max 1.5 ms, tMEAS max 4.5 / 6.5 / 15.5 ms)', '7.2 (I2C address 0x44 / 0x45)', 'Tables 9–18 (commands)', 'Table 19 (CRC-8)', '7.12 (conversion)'],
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
  },
  protocol: 'command',
  command: {
    bytes: 2,
    /* 每条已知命令：读状态汇报的是上一条命令，自己不改“未执行”位；新命令取代进行中的单次测量与未读的应答 */
    prelude: [
      { if: ['cmd', ['ne', 0xf32d]], then: [{ reg: 'status', set: ['r.status', ['andNot', 0x0002]] }] },
      { stop: 'single' }, { slot: 'answer', clear: true },
    ],
    /* 未知命令：状态寄存器 bit1 置位，其余不变 */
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
    { code: 0x2b32, do: [...STOP_PERIODIC, { start: 'periodic', measure: 'high', repeat: 'periodic', periodUs: 250000, labels: { mps: 4 }, done: TO_MEMORY }] },
    { code: 0xe000, do: [{ slot: 'answer', from: 'memory' }] },
    { code: 0x3093, do: [{ stop: 'periodic' }, { slot: 'memory', clear: true }, { busy: 1000 }] },
    { code: 0x30a2, do: [{ reset: true }, { busy: 1500 }] },
    { code: 0x306d, do: [{ reg: 'status', set: ['r.status', ['or', 0x2000]] }] },
    { code: 0x3066, do: [{ reg: 'status', set: ['r.status', ['andNot', 0x2000]] }] },
    { code: 0xf32d, do: [{ slot: 'answer', frame: 'status' }] },
    { code: 0x3041, do: [{ reg: 'status', set: ['r.status', ['andNot', 0x8c10]] }] },
  ],
  state: {
    temperature: 'q.temperature', humidity: 'q.humidity',
    heater: ['r.status', ['and', 0x2000], ['bool']], status: 'r.status',
    mode: ['run.periodic', ['if', { lit: 'periodic' }, { lit: 'single' }]], mps: 'run.periodic.mps',
    measuring: 'run.single', resetHeld: 'reset.held',
    measurements: 'c.measurements', reads: 'c.reads', raw: 'last',
  },
};
