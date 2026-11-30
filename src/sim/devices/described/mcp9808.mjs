/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 mcp9808 描述文件（Microchip MCP9808 数字温度传感器，I2C），由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的寄存器指针型温度传感器；依据 Microchip《MCP9808 ±0.5°C Maximum Accuracy Digital Temperature Sensor》DS20005095B（2018）：
 *        地址 0011 A2 A1 A0 = 0x18..0x1F（4.1.4 节）；指针只用低 4 位，0001..1000 依次是 CONFIG、TUPPER、TLOWER、TCRIT、TA、厂商 ID、器件 ID/版本、分辨率（寄存器 5-1），
 *        不支持顺序读写，每个寄存器都要写指针，重复读沿用上次的指针（4.1.1 节）；16 位寄存器先高后低。
 *        上电默认值（表 5-3）：CONFIG/TUPPER/TLOWER/TCRIT/TA 0x0000、厂商 ID 0x0054、器件 ID/版本 0x0400、分辨率 0x03。
 *        TA（寄存器 5-4、5.1.3 节）：bit12..0 是 13 位补码温度、0.0625 °C/LSB，分辨率较低时低位为 0；bit15 = TA ≥ TCRIT、bit14 = TA > TUPPER、bit13 = TA < TLOWER（5.1.3 节正文）。
 *        TUPPER/TLOWER/TCRIT（寄存器 5-3）：bit12..2 是 0.25 °C 的 11 位补码，其余位读 0。
 *        分辨率（寄存器 5-7、表 5-2）：00/01/10/11 = 0.5/0.25/0.125/0.0625 °C，tCONV 典型 30/65/130/250 ms；上电默认 11。
 *        连续转换（5.1.3 节）：TA 每 tCONV 更新一次，上电后读 0x0000 直到第一次转换完成。SHDN（CONFIG bit8、5.2.1 节）= 1 停止转换，TA 保持；清 0 恢复连续转换。
 *        CONFIG（寄存器 5-2）：Crit. Lock（bit7）/ Win. Lock（bit6）写 1 后到上电复位前一直为 1；锁住时 THYST、Alert Cnt/Pol/Mod 不能改，SHDN 不能置 1（可以清 0），
 *        Win. Lock 时 Alert Sel 不能改、TUPPER/TLOWER 不能写，Crit. Lock 时 TCRIT 不能写；Int. Clear（bit5）读回 0；Alert Stat（bit4）只读。
 *        数据手册没写的按最少假设：码值按所选分辨率四舍五入；改分辨率从下一次转换起生效；SHDN 置 1 时进行中的转换作废；TA<15:13> 与温度在同一次转换里装入。
 *        不建模（计 unmodeled）：Alert 输出与 Alert Stat（写 CONFIG 使 Alert Cnt = 1 时）、温度迟滞 THYST ≠ 0（影响 TA<15:13> 与 Alert，这里的比较不带迟滞）。
 *        地址 0x00（RFU）与 1xxx（保留的测试/校准寄存器）手册没给读出值，访问计 unmodeled。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* 分辨率（寄存器 5-7）：一个量化步长是多少个 0.0625 °C */
const RES = ['r.resolution', ['and', 3]];
const STEP = [RES, ['table', { lit: [8, 4, 2, 1] }]];
/* 13 位补码，单位 0.0625 °C，按分辨率量化 */
const CODE = ['q.temperature', ['mul', 16], ['div', STEP], ['round'], ['mul', STEP], ['clamp', -4096, 4095]];
const signed13 = (reg) => [reg, ['and', 0x1fff], ['signed', 13]];
/* 一次转换：温度码与三个比较位（5.1.3 节） */
const TA = [CODE, ['twos', 13],
  ['or', [CODE, ['ge', signed13('r.tcrit')], ['if', 0x8000, 0]]],
  ['or', [CODE, ['gt', signed13('r.tupper')], ['if', 0x4000, 0]]],
  ['or', [CODE, ['lt', signed13('r.tlower')], ['if', 0x2000, 0]]]];

const LOCKED = ['r.config', ['and', 0xc0], ['ne', 0]];
const WIN_LOCKED = ['r.config', ['and', 0x40], ['ne', 0]];
const SHDN = ['r.config', ['and', 0x0100], ['ne', 0]];
/* CONFIG 写入（寄存器 5-2）：锁位只能置 1；锁住时 THYST、Alert Cnt/Pol/Mod 保持，SHDN 只能清 0；Win. Lock 时 Alert Sel 保持；Int. Clear 与 Alert Stat 不存 */
const CONFIG_NEXT = ['r.config', ['or', 'v'], ['and', 0xc0],
  ['or', [LOCKED, ['if', 'r.config', 'v'], ['and', 0x060b]]],
  ['or', [WIN_LOCKED, ['if', 'r.config', 'v'], ['and', 0x0004]]],
  ['or', [LOCKED, ['if', ['r.config', ['and', 'v']], 'v'], ['and', 0x0100]]]];

export default {
  type: 'mcp9808',
  title: 'Microchip MCP9808 digital temperature sensor (I2C)',
  chips: ['MCP9808'],
  datasheet: [{
    name: 'Microchip MCP9808 ±0.5°C Maximum Accuracy Digital Temperature Sensor Data Sheet', version: 'DS20005095B (2018)',
    url: 'https://ww1.microchip.com/downloads/en/DeviceDoc/MCP9808-0.5C-Maximum-Accuracy-Digital-Temperature-Sensor-Data-Sheet-DS20005095B.pdf',
    sections: ['4.1.1 (data transfer: no sequential register access, pointer retained)', '4.1.4 (address 0011 A2 A1 A0)', 'Register 5-1 (pointer)', 'Register 5-2 (CONFIG, locks, SHDN)',
      'Register 5-3 (TUPPER/TLOWER/TCRIT)', '5.1.3 and Register 5-4 (TA, comparison bits)', 'Registers 5-5 and 5-6 (IDs)', 'Register 5-7 and Table 5-2 (resolution, tCONV)',
      '5.2.1 (shutdown)', 'Table 5-3 (power-on defaults)'],
  }],
  address: { default: 0x18, allowed: [0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f], hint: '0x18..0x1f (A2 A1 A0)' },
  quantities: { temperature: { min: -40, max: 125, default: 25, unit: '°C', description: 'Ambient temperature at the sensor (operating range).' } },
  registers: {
    config: { reset: 0 }, tupper: { reset: 0 }, tlower: { reset: 0 }, tcrit: { reset: 0 }, ta: { reset: 0 },
    manufacturer: { reset: 0x0054 }, device: { reset: 0x0400 }, resolution: { reset: 0x03 },
  },
  measurements: {
    conversion: { timeUs: [RES, ['table', { lit: [30000, 65000, 130000, 250000] }]], sample: 'end', fields: { ta: TA } },
  },
  programs: { convert: { start: 'adc', measure: 'conversion', repeat: 'continuous', done: [{ reg: 'ta', set: 'f.ta' }] } },
  powerUp: [{ program: 'convert' }],
  protocol: 'register',
  pointer: { bytes: 1, increment: 'none' },
  map: [
    {
      at: 0x01, register: 'config', bytes: 2, writable: 0,
      onWrite: [
        { reg: 'config', set: CONFIG_NEXT },
        { if: SHDN, then: [{ stop: 'adc' }], else: [{ if: 'run.adc', else: [{ program: 'convert' }] }] },
        { if: ['r.config', ['and', 0x0008], ['ne', 0]], then: [{ unmodeled: 'Alert output and Alert Stat (CONFIG Alert Cnt = 1) are not modeled' }] },
        { if: ['r.config', ['and', 0x0600], ['ne', 0]], then: [{ unmodeled: 'limit hysteresis THYST is not modeled (TA<15:13> compare without hysteresis)' }] },
      ],
    },
    { at: 0x02, register: 'tupper', bytes: 2, writable: 0x1ffc, writeWhen: [WIN_LOCKED, ['not']] },
    { at: 0x03, register: 'tlower', bytes: 2, writable: 0x1ffc, writeWhen: [WIN_LOCKED, ['not']] },
    { at: 0x04, register: 'tcrit', bytes: 2, writable: 0x1ffc, writeWhen: ['r.config', ['and', 0x80], ['eq', 0]] },
    { at: 0x05, register: 'ta', bytes: 2, access: 'r' },
    { at: 0x06, register: 'manufacturer', bytes: 2, access: 'r' },
    { at: 0x07, register: 'device', bytes: 2, access: 'r' },
    { at: 0x08, register: 'resolution', writable: 0x03 },
  ],
  state: {
    temperature: 'q.temperature', raw: 'r.ta', config: 'r.config', resolution: RES, shutdown: SHDN,
    tupper: 'r.tupper', tlower: 'r.tlower', tcrit: 'r.tcrit', converting: 'run.adc',
    measurements: 'c.measurements', writes: 'c.writes', ignored: 'c.ignored', unmodeled: 'c.unmodeled',
  },
};
