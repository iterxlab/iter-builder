/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 mcp9600 描述文件（Microchip MCP9600 热电偶 EMF 数字转换器，I2C），由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的寄存器指针型热电偶转换器；依据 Microchip《MCP960X/L0X/RL0X Thermocouple EMF to Temperature Converter》DS20005426G（2015–2021）：
 *        地址 1100 A2 A1 A0 = 0x60..0x67，由 ADDR 脚电平选（4.1.4 节、I2C Address Selection Levels 表）；寄存器指针 P[5:0]（寄存器 5-1）：
 *        00h TH、01h ΔT、02h TC、03h 原始 ADC、04h STATUS、05h 传感器配置、06h 器件配置、08h..0Bh 报警配置、0Ch..0Fh 迟滞、10h..13h 报警限、20h 器件 ID/版本；
 *        读保留上次指针，顺序读按表 5-1 的寄存器依次输出（4.1.8 节），不支持顺序写。
 *        TH / ΔT（寄存器 5-2、5-3）：16 位补码、0.0625 °C/LSB；TH = ΔT + TC（5.1.1 节）。TC（寄存器 5-4、表 5-2）：16 位补码 0.0625 °C，
 *        分辨率 0.0625 °C 时每 250 ms、0.25 °C 时每 63 ms 更新（低两位为 0）。ADC（表 5-3、电特性 tCONV）：18/16/14/12 位转换 320/80/20/5 ms，每次转换后更新 TH、ΔT 并置 TH Update。
 *        STATUS（寄存器 5-6）：bit7 Burst Complete、bit6 TH Update（软件写 0 清，写 1 无效），bit4 Input Range、bit3..0 报警状态。
 *        传感器配置（寄存器 5-7）：类型 K/J/T/N/S/E/B/R、滤波系数 n；滤波（式 5-4）Y = k·X + (1 − k)·Y₋₁，k = 2 / (2ⁿ + 1)，写这个寄存器复位滤波器。
 *        器件配置（寄存器 5-8）：bit7 冷端分辨率、bit6:5 ADC 分辨率、bit4:2 突发次数 1..128、bit1:0 00 正常 / 01 关断 / 10 突发 / 11 无效果；改分辨率从下一个测量周期起生效。
 *        器件 ID（5.3.4 节、寄存器 5-12）：0x40 + 版本字节，初版 0x10（0x4010），之后的版本见勘误 DS80000741，所以版本是常量参数 revision（缺省 0x10）。
 *        上电时间 tPOR 典型 20 ms（电特性 Power-on Reset 行），之后开始转换。物理量：hot 热端温度、coldJunction 器件环境（冷端）温度。
 *        数据手册没写的按最少假设：TH 报告理想的热端温度（按 0.0625 °C 四舍五入后滤波），ΔT 取 TH − TC 的寄存器差，使 TH = ΔT + TC 精确成立；
 *        关断时进行中的转换作废、寄存器保持；突发模式做完 N 次 ADC 转换后置 Burst Complete 并停止转换。
 *        不建模（计 unmodeled）：原始 ADC 寄存器（热电偶 EMF 需要 NIST ITS-90 多项式）、ADC 分辨率低于 18 位时 EMF 量化对 TH 的影响（写入时计一次）、
 *        热端超出该型号规格温度范围（电特性表）时的 Input Range 判断（手册按 EMF 判，需要 NIST 表；此时 TH/ΔT 不更新）、四路报警（比较符号与方向只在原版图形里，
 *        STATUS 的报警位读 0 并计 unmodeled；写报警配置使能时计 unmodeled）、顺序写。MCP9601（STATUS 的开路/短路位依赖 VSENSE 接法）不在本描述文件内。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const set = (reg, value) => ({ reg, set: value });
const TYPE = ['r.sensor', ['shr', 4], ['and', 7]];
/* 电特性表：K J T N S E B R 的规格温度范围 */
const LO = [TYPE, ['table', { lit: [-200, -150, -200, -150, 250, -200, 1000, 250] }]];
const HI = [TYPE, ['table', { lit: [1372, 1200, 400, 1300, 1664, 1000, 1800, 1664] }]];
const MODE = ['r.device', ['and', 3]];
const ADC_RES = ['r.device', ['shr', 5], ['and', 3]];
const CJ_COARSE = ['r.device', ['and', 0x80], ['ne', 0]];
const N = ['r.sensor', ['and', 7]];
const K = [2, ['div', [2, ['pow', N], ['add', 1]]]];
const s16 = (reg) => [`r.${reg}`, ['signed', 16]];

/* TC：0.0625 或 0.25 °C 量化，16 位补码 */
const TC = ['q.coldJunction', ['div', ['w.coarse', ['if', 0.25, 0.0625]]], ['round'], ['mul', ['w.coarse', ['if', 4, 1]]], ['twos', 16]];
/* 一次 ADC 转换：在型号范围内时滤波、更新 TH 与 ΔT、置 TH Update；否则不更新并计 unmodeled */
const FILTERED = ['r.fvalid', ['ne', 0], ['if', ['f.x', ['mul', K], ['add', ['r.fy', ['mul', [1, ['sub', K]]]]]], 'f.x']];
const CONVERTED = [{
  if: ['f.x', ['ge', LO], ['if', ['f.x', ['le', HI]], false]],
  then: [
    set('fy', FILTERED), set('fvalid', 1),
    set('th', ['r.fy', ['div', 0.0625], ['round'], ['clamp', -32768, 32767], ['twos', 16]]),
    set('dt', [s16('th'), ['sub', s16('tc')], ['clamp', -32768, 32767], ['twos', 16]]),
    set('status', ['r.status', ['or', 0x40]]),
  ],
  else: [{ unmodeled: 'hot junction outside the type\'s specified range: the Input Range decision is made on EMF (NIST tables, not modeled)' }],
}];
const FIELDS = { x: 'q.hot' };
const ADC_US = [ADC_RES, ['table', { lit: [320000, 80000, 20000, 5000] }]];
const START = [{ program: 'cj' }, { if: [MODE, ['eq', 2]], then: [set('burstLeft', ['r.device', ['shr', 2], ['and', 7], ['table', { lit: [1, 2, 4, 8, 16, 32, 64, 128] }]]), { program: 'burst' }], else: [{ program: 'adc' }] }];

export default {
  type: 'mcp9600',
  title: 'Microchip MCP9600 thermocouple EMF-to-temperature converter (I2C)',
  chips: ['MCP9600'],
  datasheet: [{
    name: 'Microchip MCP960X/L0X/RL0X Thermocouple EMF to Temperature Converter Data Sheet', version: 'DS20005426G (2021)',
    url: 'https://ww1.microchip.com/downloads/en/DeviceDoc/MCP960X-Data-Sheet-20005426.pdf',
    sections: ['Electrical Characteristics (type ranges, tCONV 320/80/20/5 ms, tPOR 20 ms)', 'I2C Address Selection Levels', '4.1.1–4.1.8 (receive protocol, sequential read, no sequential write)',
      'Register 5-1 and Table 5-1 (pointer, register summary)', '5.1.1–5.1.3 and Registers 5-2..5-4 (TH, ΔT, TC; Table 5-2)', '5.1.4, Table 5-3, Register 5-5 (ADC)', 'Register 5-6 (STATUS)',
      '5.2.2, Equation 5-4, Register 5-7 (sensor configuration, filter)', '5.2.3 and Register 5-8 (device configuration, burst, shutdown)', '5.3 (alerts)', '5.3.4 and Register 5-12 (Device ID 0x40, revision 0x10)'],
  }],
  address: { default: 0x67, allowed: [0x60, 0x61, 0x62, 0x63, 0x64, 0x65, 0x66, 0x67], hint: '0x60..0x67 (ADDR pin level; 0x67 with ADDR at VDD)' },
  quantities: {
    hot: { min: -200, max: 1800, default: 25, unit: '°C', description: 'Thermocouple hot-junction temperature.' },
    coldJunction: { min: -40, max: 125, default: 25, unit: '°C', description: 'Device ambient (cold-junction) temperature.' },
  },
  params: { revision: { min: 0, max: 255, default: 0x10 } },
  registers: {
    th: { reset: 0 }, dt: { reset: 0 }, tc: { reset: 0 }, status: { reset: 0 }, sensor: { reset: 0 }, device: { reset: 0 },
    alert1: { reset: 0 }, alert2: { reset: 0 }, alert3: { reset: 0 }, alert4: { reset: 0 }, hyst1: { reset: 0 }, hyst2: { reset: 0 }, hyst3: { reset: 0 }, hyst4: { reset: 0 },
    limit1: { reset: 0 }, limit2: { reset: 0 }, limit3: { reset: 0 }, limit4: { reset: 0 },
    /* 内部：滤波器状态、突发剩余次数 */
    fy: { reset: 0 }, fvalid: { reset: 0 }, burstLeft: { reset: 0 },
  },
  measurements: {
    boot: { timeUs: 20000, sample: 'end', fields: {} },
    /* 分辨率在测量周期开始时取定（5.2.3 节：改分辨率从下一个测量周期起生效） */
    cj: { timeUs: ['w.coarse', ['if', 63000, 250000]], sample: 'end', capture: { coarse: CJ_COARSE }, fields: { tc: TC } },
    adc: { timeUs: ADC_US, sample: 'end', fields: FIELDS },
  },
  programs: {
    boot: { start: 'adc', measure: 'boot', repeat: 'once', then: START },
    cj: { start: 'cj', measure: 'cj', repeat: 'continuous', done: [set('tc', 'f.tc')] },
    adc: { start: 'adc', measure: 'adc', repeat: 'continuous', labels: { mode: 'normal' }, done: CONVERTED },
    burst: {
      start: 'adc', measure: 'adc', repeat: 'once', labels: { mode: 'burst' },
      done: [...CONVERTED, set('burstLeft', ['r.burstLeft', ['sub', 1]])],
      then: [{ if: ['r.burstLeft', ['gt', 0]], then: [{ program: 'burst' }], else: [set('status', ['r.status', ['or', 0x80]]), { stop: 'cj' }] }],
    },
  },
  powerUp: [{ program: 'boot' }],
  protocol: 'register',
  pointer: { bytes: 1, increment: 'register' },
  map: [
    { at: 0x00, register: 'th', bytes: 2, access: 'r' },
    { at: 0x01, register: 'dt', bytes: 2, access: 'r' },
    { at: 0x02, register: 'tc', bytes: 2, access: 'r' },
    { at: 0x03, register: 'th', bytes: 3, access: 'r', read: 0xffffff, onRead: [{ unmodeled: 'raw ADC (thermocouple EMF) needs the NIST ITS-90 polynomials; not modeled' }] },
    {
      /* bit7、bit6 只能被软件写 0 清（写 1 无效）；bit4..0 只读 */
      at: 0x04, register: 'status', writable: 0, read: ['r.status', ['and', 0xd0]],
      onRead: [{ unmodeled: 'alert status bits 3..0 are not modeled (read as 0)' }],
      onWrite: [set('status', ['r.status', ['andNot', ['v', ['xor', 0xff], ['and', 0xc0]]]])],
    },
    { at: 0x05, register: 'sensor', writable: 0x77, onWrite: [set('fvalid', 0)] },
    {
      at: 0x06, register: 'device', next: 0x08,
      onWrite: [
        { if: [ADC_RES, ['ne', 0]], then: [{ unmodeled: 'ADC resolution below 18 bits: EMF quantization of TH is not modeled' }] },
        { if: [MODE, ['eq', 1]], then: [{ stop: 'adc' }, { stop: 'cj' }] },
        { if: [MODE, ['eq', 0]], then: [{ if: ['run.adc.mode', ['eq', { lit: 'normal' }]], else: [{ program: 'cj' }, { program: 'adc' }] }] },
        { if: [MODE, ['eq', 2]], then: [set('status', ['r.status', ['andNot', 0x80]]), ...START] },
      ],
    },
    ...[1, 2, 3, 4].map((n) => ({ at: 0x07 + n, register: `alert${n}`, ...(n === 4 ? { next: 0x0c } : {}), onWrite: [{ if: ['v', ['and', 1], ['ne', 0]], then: [{ unmodeled: 'alert outputs are not modeled' }] }] })),
    ...[1, 2, 3, 4].map((n) => ({ at: 0x0b + n, register: `hyst${n}` })),
    ...[1, 2, 3, 4].map((n) => ({ at: 0x0f + n, register: `limit${n}`, bytes: 2, writable: 0xfffc, ...(n === 4 ? { next: 0x20 } : {}) })),
    { at: 0x20, register: 'th', bytes: 2, access: 'r', read: ['p.revision', ['or', 0x4000]] },
  ],
  state: {
    hot: 'q.hot', coldJunction: 'q.coldJunction', th: 'r.th', dt: 'r.dt', tc: 'r.tc', status: 'r.status', sensor: 'r.sensor', device: 'r.device',
    converting: 'run.adc', measurements: 'c.measurements', writes: 'c.writes', ignored: 'c.ignored', unmodeled: 'c.unmodeled',
  },
};
