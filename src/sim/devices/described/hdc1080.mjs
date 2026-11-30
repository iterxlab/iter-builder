/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 hdc1080 描述文件（TI HDC1080 温湿度传感器，I2C），由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的“写指针触发测量 + 未完成读头 NACK”示例；依据 TI《HDC1080 Low Power, High Accuracy Digital Humidity Sensor with Temperature Sensor》SNAS672A（2016-01 修订）：
 *        地址固定 0x40（8.5.1.1 节）；指针 8 位，读事务读最近一次写入的指针，寄存器先高后低（8.5.1.2 节）；寄存器表与复位值（表 1）：00h 温度、01h 湿度、02h 配置 1000h、
 *        FBh..FDh 序列号、FEh 厂商 ID 5449h、FFh 器件 ID 1050h；上电指针为 00h（8.6 节）。
 *        触发（8.5.1.3 节）：写指针 00h 开始测量——配置 MODE = 1 时先温度后湿度连续测两项，MODE = 0 时只测温度；写指针 01h 只测湿度；测量中再写 00h/01h 中止并重新开始。
 *        结果未更新时读头回 NACK（图 13）；MODE = 1 时在一个读事务里从 00h 连读 4 字节得到温度和湿度。
 *        结果总是 14 位、左对齐、D1..D0 = 0（8.6.1、8.6.2 节）：T = 码 / 2^16 × 165 − 40 °C，RH = 码 / 2^16 × 100 %RH；分辨率位只影响转换时间。
 *        配置（表 4）：RST（bit15，软复位，自清零）、HEAT（bit13）、MODE（bit12）、BTST（bit11，只读，电源正常读 0）、TRES（bit10：0 = 14 位、1 = 11 位）、HRES（bit9:8：00 = 14、01 = 11、10 = 8 位）。
 *        转换时间（电气特性表，典型值，手册未给最大值）：温度 14/11 位 6.35/3.65 ms，湿度 14/11/8 位 6.50/3.85/2.50 ms。
 *        序列号是 41 位参数（FBh = bit40..25，FCh = bit24..9，FDh 的 bit15..7 = bit8..0、低 7 位读 0，表 5–7）。
 *        数据手册没写的按最少假设：MODE = 1 时写指针 01h 只测湿度；HRES = 11（保留）按 14 位计时；两项都在整次测量结束时一起更新；反解按 LSB（4）四舍五入、钳进编码范围；
 *        “测量中可以读输出寄存器”与“结果未更新时读头 NACK”在手册里并存，这里按后者（测量中读头 NACK）。
 *        不建模：上电 15 ms 内只能读序列号寄存器（8.5.1 节）；写只读寄存器与访问未用地址时数据字节 / 指针字节的 NACK（引擎照常应答；写只读寄存器计 ignored，访问未用地址计 unmodeled 并发事件）；加热器升温；电池电压检测。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const T_CODE = ['q.temperature', ['add', 40], ['div', 165], ['mul', 65536], ['div', 4], ['round'], ['mul', 4], ['clamp', 0, 65532]];
const RH_CODE = ['q.humidity', ['div', 100], ['mul', 65536], ['div', 4], ['round'], ['mul', 4], ['clamp', 0, 65532]];
const T_TIME = ['w.cfg', ['shr', 10], ['and', 1], ['table', { lit: [6350, 3650] }]];
const RH_TIME = ['w.cfg', ['shr', 8], ['and', 3], ['table', { lit: [6500, 3850, 2500, 6500] }]];
const SEQUENCE = ['r.config', ['and', 0x1000], ['bool']];

export default {
  type: 'hdc1080',
  title: 'TI HDC1080 humidity and temperature sensor (I2C)',
  chips: ['HDC1080', 'HDC1080DMBR'],
  datasheet: [{
    name: 'TI HDC1080 Low Power, High Accuracy Digital Humidity Sensor with Temperature Sensor', version: 'SNAS672A, revised January 2016',
    sections: ['Electrical Characteristics (conversion time)', '8.5.1.1 (address 0x40)', '8.5.1.2 (pointer, read and write)', '8.5.1.3 (measurement trigger, NACK until updated, Figure 13)',
      '8.6 and Table 1 (register map, reset values, pointer POR 00h)', '8.6.1 and 8.6.2 (temperature and humidity format)', '8.6.3 and Table 4 (configuration)', '8.6.4 to 8.6.6 and Tables 5 to 9 (serial, manufacturer and device ID)', 'Package Option Addendum (orderable part numbers)'],
  }],
  address: { default: 0x40, allowed: [0x40], hint: '0x40 (fixed)' },
  quantities: {
    temperature: { min: -40, max: 125, default: 25, unit: '°C', description: 'Ambient temperature at the sensor.' },
    humidity: { min: 0, max: 100, default: 50, unit: '%RH', description: 'Ambient relative humidity at the sensor.' },
  },
  params: { serial: { min: 0, max: 2199023255551, default: 0 } },
  registers: { temp: { reset: 0 }, hum: { reset: 0 }, config: { reset: 0x1000 }, serial: { reset: 0 }, manufacturer: { reset: 0x5449 }, device: { reset: 0x1050 } },
  measurements: {
    both: { timeUs: [T_TIME, ['add', RH_TIME]], sample: 'end', capture: { cfg: 'r.config' }, fields: { t: T_CODE, rh: RH_CODE } },
    temperature: { timeUs: T_TIME, sample: 'end', capture: { cfg: 'r.config' }, fields: { t: T_CODE } },
    humidity: { timeUs: RH_TIME, sample: 'end', capture: { cfg: 'r.config' }, fields: { rh: RH_CODE } },
  },
  programs: {
    both: { start: 'meas', measure: 'both', repeat: 'once', labels: { what: 'both' }, done: [{ reg: 'temp', set: 'f.t' }, { reg: 'hum', set: 'f.rh' }] },
    temperature: { start: 'meas', measure: 'temperature', repeat: 'once', labels: { what: 'temperature' }, done: [{ reg: 'temp', set: 'f.t' }] },
    humidity: { start: 'meas', measure: 'humidity', repeat: 'once', labels: { what: 'humidity' }, done: [{ reg: 'hum', set: 'f.rh' }] },
  },
  /* 图 13：结果未更新（测量进行中）时读头 NACK */
  nack: { read: 'run.meas' },
  protocol: 'register',
  pointer: { bytes: 1, increment: 'register' },
  map: [
    { at: 0x00, register: 'temp', bytes: 2, access: 'r', onPointer: [{ if: SEQUENCE, then: [{ program: 'both' }], else: [{ program: 'temperature' }] }] },
    { at: 0x01, register: 'hum', bytes: 2, access: 'r', onPointer: [{ program: 'humidity' }] },
    {
      at: 0x02, register: 'config', bytes: 2, access: 'rw', writable: 0x3700,
      /* RST：软复位，寄存器回到复位值、自清零 */
      onWrite: [{ if: ['v', ['and', 0x8000]], then: [{ reset: true }] }],
    },
    { at: 0xfb, register: 'serial', bytes: 2, access: 'r', read: ['p.serial', ['div', 33554432], ['floor'], ['and', 0xffff]] },
    { at: 0xfc, register: 'serial', bytes: 2, access: 'r', read: ['p.serial', ['div', 512], ['floor'], ['and', 0xffff]] },
    { at: 0xfd, register: 'serial', bytes: 2, access: 'r', read: ['p.serial', ['and', 0x1ff], ['shl', 7]] },
    { at: 0xfe, register: 'manufacturer', bytes: 2, access: 'r' },
    { at: 0xff, register: 'device', bytes: 2, access: 'r' },
  ],
  state: {
    temperature: 'q.temperature', humidity: 'q.humidity', rawTemperature: 'r.temp', rawHumidity: 'r.hum', config: 'r.config',
    measuring: 'run.meas', what: 'run.meas.what', heater: ['r.config', ['and', 0x2000], ['bool']], measurements: 'c.measurements', writes: 'c.writes',
  },
};
