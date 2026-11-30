/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 sht2x 描述文件（Sensirion SHT20/SHT21/SHT25）与 htu21d 描述文件（TE HTU21D(F)），由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的“一字节命令 + 带参数命令”示例。两颗芯片接口相同，只差测量时间，同一个 family() 产出两份纯数据：
 *        依据 Sensirion《Datasheet SHT21》《Datasheet SHT20》Version 5（2022-10）与 TE《HTU21D(F) Sensor Datasheet》HPC199_3（2013-10）、《HTU20D(F) RH/T Sensor IC》HPC202（2018-04，与 HTU21D 同一协议与时间表）：
 *        地址固定 0x40（5.3 节）；命令（表 6）：0xE3/0xE5 测温/湿（hold master：时钟延展到测完），0xF3/0xF5（no hold master：测完前读头 NACK），
 *        0xE6 + 1 字节写用户寄存器，0xE7 读用户寄存器（只回 1 字节，图 18），0xFE 软复位（< 15 ms，复位到默认值但保留加热器位，5.5 节）；上电到空闲 ≤ 15 ms（5.1 节）。
 *        用户寄存器（表 8）：bit7、bit0 选分辨率 00 = RH12/T14、01 = RH8/T12、10 = RH10/T13、11 = RH11/T11；bit6 电池低（只读，仿真里电源正常读 0）；
 *        bit5..3 保留（不可改）；bit2 加热器；bit1 = 1 关闭 OTP 重载（默认 1，图 18 读回 0x02）。bit1 = 0 时每次测量前重载默认值（加热器位除外），测量时间多约 2.5 ms（5.8 节第 4 条）。
 *        测量值 MSB 先、左对齐，16 位里最低两位是状态位：bit1 = 0 温度、1 湿度（5.4 节）；后跟 CRC-8（x^8 + x^5 + x^4 + 1 = 0x31，初值 0，5.7 节；HTU21D 手册给出例题）。
 *        换算（第 6 节，与分辨率无关）：RH = −6 + 125 × S_RH / 2^16，T = −46.85 + 175.72 × S_T / 2^16；反解后按分辨率的步长（2^(16 − 位数)）四舍五入、钳进编码范围。
 *        测量在规格书典型执行时间完成（真片在典型值附近完成；最大值是给 MCU 排等待用的上限，手册原话见下）：
 *          SHT21 / SHT20 Version 5 表 7（第 9 页，列 RH typ / RH max / T typ / T max）：14 bit — — 66 85；13 bit — — 33 43；12 bit 22 29 17 22；11 bit 12 15 9 11；10 bit 7 9；8 bit 3 4（ms），
 *            表注“Typical values are recommended for calculating energy consumption while maximum values shall be applied for calculating waiting times in communication.”；
 *          HTU21D(F) HPC199_3 RH 表（第 3 页，Typ / Max）：12 bits 14 16；11 bits 7 8；10 bits 4 5；8 bits 2 3（ms），温度表（第 5 页）：14 bit 44 50；13 bit 22 25；12 bit 11 13；11 bit 6 7（ms），脚注同上。
 *          软复位与上电只给上限（SHT2x 5.5 节“The soft reset takes less than 15 ms”、5.1 节“at most 15 ms”；HTU21D 第 12 页“less than 15ms”、第 10 页“at most 15ms”），没有典型值，按 15 ms。
 *        数据手册没写的按最少假设：新的测量命令取代进行中的测量与未读的结果；结果读出即消耗；E7 的应答与测量结果共用一个应答槽；
 *        上电后的忙窗口里写头照常应答但命令丢弃（与 sht3x 一致；手册 5.1 节只说 15 ms 内还不能“accepting commands”，没写是 NACK 还是收下丢弃）。
 *        软复位的 15 ms 是上限（busy bound 'max'）：真片不慢于它，上限之内来的命令照常执行并计 unmodeled（atUs / maxUs，HOST_CONTRACT §9.1）。
 *        SHT2x 0.5.6（Rob Tillaart）begin() 软复位后不等待就发测量，这条命令 atUs = 0 计 unmodeled：库没按 5.5 节等待，读数没有手册依据，由 unmodeled 告诉宿主，不靠让它失败来表达；
 *        Adafruit HTU21DF 1.1.2 复位后 delay(15)（ESP32 上是 15 个节拍、可能不足 15 ms）同样计 unmodeled。测量值不随加热器变化（手册只给“约 0.5–1.5 °C”）。
 *        不建模：电子识别码（序列号）——读法在另一份应用笔记里，不在数据手册中；电池低状态位。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* 用户寄存器 bit7、bit0 拼成分辨率下标 0..3（00、01、10、11） */
const RES = ['r.user', ['shr', 6], ['and', 2], ['or', ['r.user', ['and', 1]]]];
/* 每个分辨率下标的有效位数对应的步长 2^(16 − 位数) */
const T_STEP = ['w.res', ['table', { lit: [4, 16, 8, 32] }]];
const RH_STEP = ['w.res', ['table', { lit: [16, 256, 64, 32] }]];
const encode = (steps, step) => [...steps, ['div', step], ['round'], ['mul', step], ['clamp', 0, [65536, ['sub', step]]]];
/* 第 6 节公式的反解；湿度带状态位 bit1 = 1 */
const T_CODE = encode(['q.temperature', ['sub', -46.85], ['div', 175.72], ['mul', 65536]], T_STEP);
const RH_CODE = [encode(['q.humidity', ['sub', -6], ['div', 125], ['mul', 65536]], RH_STEP), ['or', 2]];
const CRC = { width: 8, poly: 0x31, init: 0x00 };

/* 测量命令：先取代进行中的测量与未读结果；bit1 = 0（OTP 重载开）时把用户寄存器重载为默认值 0x02（保留加热器位）并记下多出的时间 */
const measure = (measurement, stretch, what) => [
  { stop: 'meas' }, { slot: 'answer', clear: true },
  { reg: 'otp', set: ['r.user', ['and', 2], ['xor', 2], ['shr', 1]] },
  { if: 'r.otp', then: [{ reg: 'user', set: ['r.user', ['and', 4], ['or', 2]] }] },
  { start: 'meas', measure: measurement, repeat: 'once', stretch, onStart: [{ label: { what } }], done: [{ slot: 'answer', frame: 'result' }] },
];

function family({ type, title, chips, datasheet, tTimes, rhTimes }) {
  return {
    type, title, chips, datasheet,
    address: { default: 0x40, allowed: [0x40], hint: '0x40 (fixed)' },
    quantities: {
      temperature: { min: -40, max: 125, default: 25, unit: '°C', description: 'Ambient temperature at the sensor.' },
      humidity: { min: 0, max: 100, default: 50, unit: '%RH', description: 'Ambient relative humidity at the sensor.' },
    },
    registers: { user: { reset: 0x02 }, otp: { reset: 0 } },
    labels: { what: null },
    powerUpUs: 15000,
    measurements: {
      T: { timeUs: ['w.res', ['table', { lit: tTimes }], ['add', ['r.otp', ['mul', 2500]]]], sample: 'end', capture: { res: RES }, fields: { code: T_CODE } },
      RH: { timeUs: ['w.res', ['table', { lit: rhTimes }], ['add', ['r.otp', ['mul', 2500]]]], sample: 'end', capture: { res: RES }, fields: { code: RH_CODE } },
    },
    frames: {
      result: {
        fields: [{ name: 'raw', value: 'f.code', bytes: 2 }], crc: CRC,
        event: { kind: 'read', at: 'begin', data: { what: 'l.what', temperature: 'q.temperature', humidity: 'q.humidity', raw: 'f.raw', reads: 'c.reads' } },
      },
      user: { fields: [{ value: 'r.user', bytes: 1 }] },
    },
    protocol: 'command',
    command: { bytes: 1 },
    read: { idle: null },
    commands: [
      { code: 0xe3, do: measure('T', true, 'temperature') },
      { code: 0xe5, do: measure('RH', true, 'humidity') },
      { code: 0xf3, do: measure('T', false, 'temperature') },
      { code: 0xf5, do: measure('RH', false, 'humidity') },
      /* 写用户寄存器：只改 bit7、bit2、bit1、bit0；bit6 只读，bit5..3 保留 */
      { code: 0xe6, args: 1, do: [{ reg: 'user', set: ['r.user', ['andNot', 0x87], ['or', ['arg', ['and', 0x87]]]] }] },
      { code: 0xe7, do: [{ slot: 'answer', frame: 'user' }] },
      /* 软复位：回到默认值，加热器位保留（5.5 节） */
      {
        code: 0xfe,
        do: [{ if: ['r.user', ['and', 4]], then: [{ reset: true }, { reg: 'user', set: ['r.user', ['or', 4]] }], else: [{ reset: true }] }, { busy: 15000, bound: 'max' }],
      },
    ],
    state: {
      temperature: 'q.temperature', humidity: 'q.humidity', user: 'r.user',
      resolution: [RES, ['table', { lit: ['RH12/T14', 'RH8/T12', 'RH10/T13', 'RH11/T11'] }]],
      heater: ['r.user', ['and', 4], ['bool']], measuring: 'run.meas', what: 'l.what',
      measurements: 'c.measurements', reads: 'c.reads', ignored: 'c.ignored', raw: 'last',
    },
  };
}

const COMMON = ['5.1 (start up, 15 ms)', '5.3 (address 0x40)', 'Table 6 (commands)', '5.4 (hold / no hold master, status bits)', '5.5 (soft reset)',
  '5.6 and Table 8 (user register, Figure 18)', '5.7 (CRC-8)', '5.8 item 4 (OTP reload, about 2.5 ms)', '6.1 / 6.2 (conversion)'];

export const sht2x = family({
  type: 'sht2x',
  title: 'Sensirion SHT20 / SHT21 / SHT25 humidity and temperature sensor (I2C)',
  /* SHT21S（SDM 数字输出，不是 I2C）与 Si70xx 不在此列 */
  chips: ['SHT20', 'SHT21', 'SHT25'],
  datasheet: [
    { name: 'Sensirion Datasheet SHT21', version: 'Version 5, October 2022', sections: [...COMMON, 'Table 7 (measurement time, typical)'] },
    { name: 'Sensirion Datasheet SHT20', version: 'Version 5, October 2022', sections: ['Table 6 (commands)', 'Table 7 (measurement time, typical: same as SHT21)', 'Table 8 (user register)'] },
  ],
  /* 表 7 典型值，按分辨率下标 RH12/T14、RH8/T12、RH10/T13、RH11/T11 */
  tTimes: [66000, 17000, 33000, 9000],
  rhTimes: [22000, 3000, 7000, 12000],
});

export const htu21d = family({
  type: 'htu21d',
  title: 'TE Connectivity (MEAS) HTU21D(F) humidity and temperature sensor (I2C)',
  chips: ['HTU21D', 'HTU21DF', 'HTU20D', 'HTU20DF'],
  datasheet: [{
    name: 'TE Connectivity HTU21D(F) Sensor Datasheet', version: 'HPC199_3, October 2013',
    sections: ['Performance specs (measuring time, typical)', 'I2C communication (address 0x40, commands, hold / no hold master)', 'Soft reset (less than 15 ms, upper bound only)', 'User register', 'CRC checksum (examples)', 'Conversion of signal outputs'],
  },
  /* HTU20D(F) 手册与 HTU21D(F) 同一协议：地址 0x40、命令表 E3/E5/F3/F5/E6/E7/FE、用户寄存器位、CRC x^8+x^5+x^4+1、上电与软复位“至多 15 ms”，
   * 测量时间表（典型 / 最大）RH 12/11/10/8 位 14/16、7/8、4/5、2/3 ms，温度 14/13/12/11 位 44/50、22/25、11/13、6/7 ms 与 HTU21D 逐项相同；只是供电 1.5–3.6 V */
  {
    name: 'TE Connectivity HTU20D(F) RH/T Sensor IC', version: 'HPC202, April 2018', url: 'http://www.amsys.de/sheets/amsys.de.htu20d.pdf',
    sections: ['Sensor performance (relative humidity and temperature measuring time)', 'Start-up sensor (at most 15 ms)', 'Sensor communication and commands table', 'Soft reset', 'User register', 'CRC checksum', 'Conversion of signal outputs'],
  }],
  /* 性能表典型值，按分辨率下标 RH12/T14、RH8/T12、RH10/T13、RH11/T11 */
  tTimes: [44000, 11000, 22000, 6000],
  rhTimes: [14000, 2000, 4000, 7000],
});
