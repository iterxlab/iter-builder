/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 tmp102 描述文件（TI TMP102 数字温度传感器，I2C），由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的寄存器指针型示例；依据 TI《TMP102 Low-Power Digital Temperature Sensor With SMBus and Two-Wire Serial Interface in SOT563》SBOS397I（2007-08，2024-06 修订）：
 *        地址 1001000..1001011 由 ADD0 接 GND/V+/SDA/SCL 决定（表 6-4）；指针寄存器 P1P0 选温度（只读）、配置、TLOW、THIGH（表 6-6、6-7），上电指向温度寄存器，
 *        读事务从最近写入的指针开始，寄存器先高后低两个字节，重复读同一寄存器不必再写指针（6.3.5 节）；配置寄存器按字节更新（6.5.3 节）。
 *        温度寄存器 12 位左对齐补码、0.0625 °C/LSB，EM = 1 时 13 位且 D0 = 1（6.3.1 节、表 6-2/6-8/6-9），上电或复位后读 0 °C 直到第一次转换完成；
 *        普通模式超过 127.9375 °C 饱和在 7FFh（表 6-2 中 128 °C 行），EM 模式 255.9375 °C；量程取工作范围 −55..150 °C。
 *        配置复位值 60A0h（表 6-10/6-11）：R1R0 = 11 只读、AL 只读、OS/F1F0/POL/TM/SD 与 CR1CR0/EM 可写。
 *        连续转换（6.4.1 节、表 6-5）：上电立即开始转换，典型 10 ms 出结果，然后按 CR 选的 0.25/1/4/8 Hz 周期休眠再转换；
 *        SD = 1 时当前转换完成后关断（6.4.3 节），关断中写 OS = 1 做一次 10 ms 单次转换，转换中 OS 读 0、完成后读 1（6.4.4 节），SD 回 0 恢复连续转换。
 *        AL（6.5.3.8 节）：每次转换与 TLOW/THIGH 比较，温度 ≥ THIGH 连续 F1F0 次（1/2/4/6，表 6-12）后 AL 读 0（POL = 0），低于 TLOW 连续同样次数后回 1，POL 反转读回值。
 *        不建模：ALERT 引脚与中断模式、SMBus Alert 响应、General Call 复位；P7..P2 非零的指针按未定义寄存器读 FFh；
 *        数据手册没给的细节按最少假设：转换结果按 0.0625 °C 四舍五入；改 CR 从下一次休眠起生效；连续模式下 OS 读 0。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* 6.3.1 节：除以 0.0625 °C 取整，普通模式 12 位左对齐，EM 模式 13 位左对齐且 D0 = 1；超出编码范围饱和 */
const STEPS = ['q.temperature', ['div', 0.0625], ['round']];
const NORMAL = [STEPS, ['clamp', -2048, 2047], ['twos', 12], ['shl', 4]];
const EXTENDED = [STEPS, ['clamp', -4096, 4095], ['twos', 13], ['shl', 3], ['or', 1]];
/* 比较器（6.5.3.8 节）：连续故障计数达到 F1F0 选的次数才翻转 */
const FAULTS = ['r.config', ['shr', 11], ['and', 3], ['table', { lit: [1, 2, 4, 6] }]];
const CONVERTED = [
  { reg: 'temp', set: 'f.code' },
  { reg: 'high', set: ['r.temp', ['signed', 16], ['ge', ['r.thigh', ['signed', 16]]], ['if', ['r.high', ['add', 1]], 0]] },
  { reg: 'low', set: ['r.temp', ['signed', 16], ['lt', ['r.tlow', ['signed', 16]]], ['if', ['r.low', ['add', 1]], 0]] },
  { if: ['r.high', ['ge', FAULTS]], then: [{ reg: 'alert', set: 1 }] },
  { if: ['r.low', ['ge', FAULTS]], then: [{ reg: 'alert', set: 0 }] },
];
const SHUTDOWN = ['r.config', ['and', 0x0100], ['bool']];
/* 配置读回：OS = 关断且不在转换（6.4.4 节）；AL = 比较器状态，POL = 1 时反转（6.5.3.8 节） */
const CONFIG_READ = ['r.config', ['andNot', 0x8020],
  ['or', [SHUTDOWN, ['if', ['run.adc', ['if', 0, 0x8000]], 0]]],
  ['or', ['r.alert', ['xor', ['r.config', ['shr', 10], ['and', 1]]], ['xor', 1], ['shl', 5]]]];

export default {
  type: 'tmp102',
  title: 'TI TMP102 digital temperature sensor (I2C)',
  chips: ['TMP102', 'TMP102AIDRLR'],
  datasheet: [{
    name: 'TI TMP102 Low-Power Digital Temperature Sensor (SBOS397)', version: 'SBOS397I, revised June 2024',
    sections: ['6.3.1 and Tables 6-2, 6-8, 6-9 (temperature format)', '6.3.5 (writing and reading)', 'Table 6-4 (address)', '6.4.1 and Table 6-5 (continuous conversion)',
      '6.4.2 (extended mode)', '6.4.3 (shutdown)', '6.4.4 (one-shot)', '6.5.1, Tables 6-6 and 6-7 (pointer)', '6.5.3, Tables 6-10 to 6-12 (configuration)', '6.5.3.8 (AL)', '6.5.4 (limit registers)', 'Electrical Characteristics (conversion time 10 ms typical)', 'Package Option Addendum (orderable part numbers)'],
  }],
  address: { default: 0x48, allowed: [0x48, 0x49, 0x4a, 0x4b], hint: '0x48 (ADD0 GND) | 0x49 (V+) | 0x4a (SDA) | 0x4b (SCL)' },
  quantities: { temperature: { min: -55, max: 150, default: 25, unit: '°C', description: 'Ambient temperature at the sensor.' } },
  registers: {
    temp: { reset: 0x0000 }, config: { reset: 0x60a0 }, tlow: { reset: 0x4b00 }, thigh: { reset: 0x5000 },
    /* 比较器内部状态：alert = 已越过 THIGH 尚未回到 TLOW 以下；high / low = 连续故障次数 */
    alert: { reset: 0 }, high: { reset: 0 }, low: { reset: 0 },
  },
  measurements: {
    conversion: { timeUs: 10000, sample: 'end', fields: { code: ['r.config', ['and', 0x0010], ['if', EXTENDED, NORMAL]] } },
    /* CR1CR0 选的周期减去 10 ms 转换时间就是休眠 */
    sleep: { timeUs: ['r.config', ['shr', 6], ['and', 3], ['table', { lit: [3990000, 990000, 240000, 115000] }]], sample: 'end', fields: {} },
  },
  programs: {
    convert: { start: 'adc', measure: 'conversion', repeat: 'once', labels: { phase: 'convert' }, done: CONVERTED, then: [{ if: SHUTDOWN, else: [{ program: 'sleep' }] }] },
    sleep: { start: 'adc', measure: 'sleep', repeat: 'once', labels: { phase: 'sleep' }, then: [{ program: 'convert' }] },
    oneShot: { start: 'adc', measure: 'conversion', repeat: 'once', labels: { phase: 'one-shot' }, done: CONVERTED },
  },
  powerUp: [{ program: 'convert' }],
  protocol: 'register',
  pointer: { bytes: 1, increment: 'none' },
  map: [
    { at: 0x00, register: 'temp', bytes: 2, access: 'r' },
    {
      at: 0x01, register: 'config', bytes: 2, access: 'rw', commit: 'byte', writable: 0x1fd0,
      read: CONFIG_READ,
      onWrite: [{
        if: SHUTDOWN,
        /* 关断：休眠中立即停，转换中的那次做完再停；关断且空闲时 OS = 1 启动单次转换 */
        then: [
          { if: ['run.adc.phase', ['eq', { lit: 'sleep' }]], then: [{ stop: 'adc' }] },
          { if: ['v', ['and', 0x8000], ['bool'], ['if', ['run.adc', ['not']], false]], then: [{ program: 'oneShot' }] },
        ],
        /* 退出关断：不在转换就立即开始连续转换 */
        else: [{ if: 'run.adc', else: [{ program: 'convert' }] }],
      }],
    },
    { at: 0x02, register: 'tlow', bytes: 2, access: 'rw', writable: 0xfff8 },
    { at: 0x03, register: 'thigh', bytes: 2, access: 'rw', writable: 0xfff8 },
  ],
  state: {
    temperature: 'q.temperature', raw: 'r.temp', config: CONFIG_READ,
    shutdown: SHUTDOWN, converting: ['run.adc.phase', ['eq', { lit: 'sleep' }], ['not'], ['if', 'run.adc', false]],
    extended: ['r.config', ['and', 0x0010], ['bool']], alert: ['r.alert', ['bool']], tlow: 'r.tlow', thigh: 'r.thigh',
    measurements: 'c.measurements', writes: 'c.writes',
  },
};
