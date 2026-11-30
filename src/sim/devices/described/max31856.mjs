/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 max31856 描述文件（Maxim MAX31856 热电偶数字转换器，只走 SPI），由 ./engine 的 describedSpiDevice 变成设备定义（type max31856）。
 * [POS]: sim/devices/described 的 SPI 寄存器型热电偶转换器；依据 Maxim《MAX31856 Precision Thermocouple to Digital Converter with Linearization》19-7534 Rev 0（2/15）：
 *        SPI（Serial Interface 节、表 5、图 3–6）：CPHA = 1，CPOL 在 CS 变低时按 SCLK 电平自动判断（模式 1 与 3）；首字节 A7 = 0 读、1 写，之后连续字节地址自增，
 *        7Fh/FFh 回到 00h/80h；无效地址读 FFh；写只读寄存器不改内容。寄存器与缺省值见各寄存器节（表 6 的文字抽取错位，以各节 Default Value 为准）：
 *        CR0 00h、CR1 03h、MASK FFh、CJHF 7Fh、CJLF C0h、LTHFTH 7Fh、LTHFTL FFh、LTLFTH 80h、LTLFTL 00h、CJTO/CJTH/CJTL/LTCBH/LTCBM/LTCBL/SR 00h。
 *        CR0（寄存器 00h 节）：CMODE（bit7）= 1 自动连续转换；1SHOT（bit6）在 CMODE = 0 时写 1，CS 变高后开始一次转换，完成后自清；OCFAULT（bit5:4）开路检测；
 *        CJ（bit3）= 1 关冷端传感器，冷端寄存器变成可写、保留最后一次值，整次转换缩短 25 ms；FAULT（bit2）比较器 / 中断模式；FAULTCLR（bit1）中断模式下清全部故障位、自清；
 *        bit0 选 50/60 Hz 陷波（只应在常关模式下改）。CR1（寄存器 01h 节）：AVGSEL 1/2/4/8/16 次平均，TC TYPE 0000..0111 = B/E/J/K/N/R/S/T，1xxx 电压模式。
 *        转换时间（电特性表 tCONV 典型值）：单次或自动模式第一次 143 ms（60 Hz）/ 169 ms（50 Hz），自动模式第 2..n 次 82 / 98 ms；
 *        平均（CR1 节）：第一次加 (n − 1) × 33.33 / 40 ms，之后加 (n − 1) × 16.67 / 20 ms；CJ 关闭减 25 ms；开路检测（表 4）另加故障测试时间：
 *        CJ 开 13.3 / 33.4 / 113.4 ms、CJ 关 40 / 60 / 140 ms（OCFAULT 01/10/11，典型值），单次模式每次都测，自动模式每 16 次测一次。
 *        冷端（Cold-Junction 节、表 2）：14 位补码 0.015625 °C 左对齐在 0Ah:0Bh，等于测得值 + CJTO（0.0625 °C/LSB 补码），钳在 −64..128 °C（满码 127.984375）；
 *        热电偶（表 3）：19 位补码 0.0078125 °C 左对齐在 0Ch..0Eh；超出表 1 该型号范围时报告值钳在范围端点并置 SR D6，冷端超出该型号冷端范围置 D7（SR 节）。
 *        阈值（03h..08h 节）：CJHF/CJLF 1 °C 补码，LTHFT/LTLFT 0.0625 °C 补码；高于高阈值 / 低于低阈值置 CJHIGH/CJLOW/TCHIGH/TCLOW；
 *        比较器模式随条件置清并带 2 °C 迟滞（CR0 FAULT 位节），中断模式置位后保持到 FAULTCLR（条件仍在则立即重新置位）。
 *        OVUV（SR D1）随时检测，存在期间转换暂停、恢复后继续；开路（D0）由开路检测置位。DRDY（DRDY 节）：新结果装入 LTC 时变低，读完 LTC 或（冷端传感器开时）冷端寄存器后变高。
 *        物理量：temperature 热端温度、coldJunction 芯片测到的冷端温度、开关量 open（热电偶断线）、ovuv（输入过压/欠压）。芯片内部经查表做冷端补偿与线性化，模型直接报告热端温度。
 *        数据手册没写的按最少假设：比较器迟滞理解为“越过阈值置位、回到阈值 2 °C 以内之外才清”；自动模式的开路检测落在第 1 次及之后每第 16 次；
 *        CMODE 由 1 改 0 时进行中的转换作废；保留位按写入保存；读 CR0 的 1SHOT 在转换进行或待开始时为 1。
 *        不建模（计 unmodeled）：CJTO ≠ 0 或冷端传感器关闭且写入的冷端值与实际冷端不同时的热电偶结果（查表补偿是非线性的，结果不写 LTC）、
 *        电压模式（TC TYPE 1xxx）、热电偶断线时的转换结果（不写 LTC）、自动模式下 1SHOT 写 1、自动模式下改陷波频率、自动模式下的按需开路检测；
 *        FAULT 引脚（极性只在引脚名上划线里，文字版无法核对）不接出。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const set = (reg, value) => ({ reg, set: value });
const CR0 = (mask) => ['r.cr0', ['and', mask], ['ne', 0]];
const F50 = CR0(0x01);
const INT = CR0(0x04);
const CJ_ON = ['r.cr0', ['and', 0x08], ['eq', 0]];
const OC = ['r.cr0', ['shr', 4], ['and', 3]];
const TYPE = ['r.cr1', ['and', 7]];
const VOLTAGE_MODE = ['r.cr1', ['and', 0x08], ['ne', 0]];
const SAMPLES = ['r.cr1', ['shr', 4], ['and', 7], ['table', { lit: [1, 2, 4, 8, 16, 16, 16, 16] }]];
/* 表 1：B E J K N R S T 的热端范围；SR D7 节：冷端范围 */
const TC_LO = [TYPE, ['table', { lit: [250, -200, -210, -200, -200, -50, -50, -200] }]];
const TC_HI = [TYPE, ['table', { lit: [1820, 1000, 1200, 1372, 1300, 1768, 1768, 400] }]];
const CJ_LO = [TYPE, ['table', { lit: [0, -55, -55, -55, -55, -50, -50, -55] }]];

/* 转换时间（µs）：基础 + 平均 − CJ 关闭 + 本次开路检测 */
const ocTime = ['r.ocNow', ['ne', 0], ['if', [OC, ['table', { lit: [0, 13300, 33400, 113400] }]], 0]];
const ocTimeCjOff = ['r.ocNow', ['ne', 0], ['if', [OC, ['table', { lit: [0, 40000, 60000, 140000] }]], 0]];
const time = (base60, base50, per60, per50) => [F50, ['if', base50, base60],
  ['add', [SAMPLES, ['sub', 1], ['mul', [F50, ['if', per50, per60]]]]],
  ['sub', [CJ_ON, ['if', 0, 25000]]],
  ['add', [CJ_ON, ['if', ocTime, ocTimeCjOff]]]];

/* 冷端：测得值 + CJTO，钳在 −64..127.984375 °C，14 位补码左移 2 位 */
const CJ_CODE = ['q.coldJunction', ['add', ['r.cjto', ['signed', 8], ['mul', 0.0625]]], ['div', 0.015625], ['round'], ['clamp', -4096, 8191], ['twos', 14], ['shl', 2]];
const CJ_REG = [CJ_ON, ['if', CJ_CODE, 'r.cj']];
const CJ_C = [CJ_REG, ['signed', 16], ['div', 256]];
/* 热端：钳在该型号范围，19 位补码左移 5 位 */
const TC_CLAMPED = ['q.temperature', ['clamp', TC_LO, TC_HI]];
const TC_STEPS = [TC_CLAMPED, ['div', 0.0078125], ['round']];
const LTC = [TC_STEPS, ['twos', 19], ['shl', 5]];
const TC_C = [TC_STEPS, ['mul', 0.0078125]];
const s16 = (hi) => [`r.${hi}`, ['signed', 16], ['mul', 0.0625]];

/* 本次转换的条件位（不带迟滞、不带锁存）：D7 CJ 范围、D6 TC 范围、D5..D2 阈值 */
const COND = [['q.coldJunction', ['lt', CJ_LO]], ['if', 0x80, ['q.coldJunction', ['gt', 125], ['if', 0x80, 0]]],
  ['or', ['q.temperature', ['lt', TC_LO], ['if', 0x40, ['q.temperature', ['gt', TC_HI], ['if', 0x40, 0]]]]],
  ['or', [CJ_C, ['gt', ['r.cjhf', ['signed', 8]]], ['if', 0x20, 0]]],
  ['or', [CJ_C, ['lt', ['r.cjlf', ['signed', 8]]], ['if', 0x10, 0]]],
  ['or', [TC_C, ['gt', s16('lthf')], ['if', 0x08, 0]]],
  ['or', [TC_C, ['lt', s16('ltlf')], ['if', 0x04, 0]]]];
/* 比较器模式迟滞：已置位的阈值位，回到阈值 2 °C 以外才清 */
const holds = (bit, cond) => ['r.sr', ['and', bit], ['ne', 0], ['if', [cond, ['if', bit, 0]], 0]];
const HOLD = [holds(0x20, [CJ_C, ['gt', ['r.cjhf', ['signed', 8], ['sub', 2]]]]),
  ['or', holds(0x10, [CJ_C, ['lt', ['r.cjlf', ['signed', 8], ['add', 2]]]])],
  ['or', holds(0x08, [TC_C, ['gt', [s16('lthf'), ['sub', 2]]]])],
  ['or', holds(0x04, [TC_C, ['lt', [s16('ltlf'), ['add', 2]]]])]];

/* 一次转换完成 */
const EXACT = [['r.cjto', ['eq', 0]], ['if', [CJ_ON, ['if', true, ['r.cj', ['eq', ['q.coldJunction', ['div', 0.015625], ['round'], ['clamp', -4096, 8191], ['twos', 14], ['shl', 2]]]]]], false]];
const CONVERTED = [
  set('cj', 'f.cj'),
  {
    if: VOLTAGE_MODE, then: [{ unmodeled: 'voltage mode (TC TYPE 1xxx) result is not modeled' }],
    else: [{
      if: 'q.open', then: [{ unmodeled: 'thermocouple reading with an open input is not given by the datasheet' }],
      else: [{
        if: EXACT, then: [set('ltc', 'f.ltc'), set('drdy', 0)],
        else: [{ unmodeled: 'linearized result with a cold-junction offset or an external cold-junction value is not modeled (nonlinear LUT compensation)' }],
      }],
    }],
  },
  set('cond', 'f.cond'),
  { if: INT, then: [set('sr', ['r.sr', ['or', 'f.cond']])], else: [set('sr', ['r.sr', ['and', 0x03], ['or', 'f.cond'], ['or', 'f.hold']])] },
  { if: ['r.ocNow', ['ne', 0]], then: [{ if: 'q.open', then: [set('sr', ['r.sr', ['or', 1]])], else: [{ if: INT, else: [set('sr', ['r.sr', ['andNot', 1]])] }] }] },
];
const FIELDS = { cj: CJ_REG, ltc: LTC, cond: COND, hold: HOLD };
/* 自动模式：每次转换完成后数一次，第 1 次与之后每第 16 次做开路检测（下一次转换的时间里加上测试时间） */
const AUTO_TICK = [set('autoCount', ['r.autoCount', ['add', 1], ['and', 15]]), set('ocNow', [OC, ['ne', 0], ['if', ['r.autoCount', ['eq', 0], ['if', 1, 0]], 0]])];
/* OVUV 期间转换暂停：到点不出结果，原样再等一轮 */
const suspended = (program) => ({ if: 'q.ovuv', then: [{ program }], else: [] });

export default {
  type: 'max31856',
  title: 'Maxim MAX31856 thermocouple-to-digital converter (SPI modes 1 and 3)',
  chips: ['MAX31856'],
  datasheet: [{
    name: 'Maxim MAX31856 Precision Thermocouple to Digital Converter with Linearization', version: '19-7534 Rev 0 (2/15)',
    url: 'https://www.analog.com/media/en/technical-documentation/data-sheets/MAX31856.pdf',
    sections: ['Electrical Characteristics (tCONV typical)', 'Temperature Conversion', 'Table 1 (thermocouple ranges)', 'Cold-Junction Temperature Sensing and Table 2', 'Table 3 (linearized format)',
      'Over-/Undertemperature Fault Detection', 'Integrated Input Protection (OVUV suspends conversions)', 'Open-Circuit Fault Detection and Table 4', 'Cold-Junction and Thermocouple Out-of-Range Detection',
      'Serial Interface, Table 5, Figures 3–6 (CPHA = 1, CPOL auto, A7 read/write, auto-increment, 7Fh wrap, invalid address FFh)', 'DRDY and Figure 7',
      'Registers 00h–0Fh (CR0, CR1, MASK, thresholds, CJTO, CJ, LTC, SR; default values)'],
  }],
  quantities: {
    temperature: { min: -270, max: 1820, default: 25, unit: '°C', description: 'Hot-junction (measurement junction) temperature.' },
    coldJunction: { min: -70, max: 150, default: 25, unit: '°C', description: 'Cold-junction temperature the on-chip sensor measures.' },
    open: { type: 'boolean', default: false, description: 'Thermocouple open (broken wire): the open-circuit test sets SR D0.' },
    ovuv: { type: 'boolean', default: false, description: 'T+ or T- negative or above VDD: SR D1, conversions suspended.' },
  },
  registers: {
    cr0: { reset: 0 }, cr1: { reset: 0x03 }, mask: { reset: 0xff }, cjhf: { reset: 0x7f }, cjlf: { reset: 0xc0 }, lthf: { reset: 0x7fff }, ltlf: { reset: 0x8000 },
    cjto: { reset: 0 }, cj: { reset: 0 }, ltc: { reset: 0 }, sr: { reset: 0 },
    /* 内部：1SHOT 待开始或进行中、本次是否做开路检测、自动模式计数、上次转换的条件位、DRDY 电平 */
    oneShot: { reset: 0 }, ocNow: { reset: 0 }, autoCount: { reset: 0 }, cond: { reset: 0 }, drdy: { reset: 1 },
  },
  labels: { pendShot: 0 },
  measurements: {
    first: { timeUs: time(143000, 169000, 33330, 40000), sample: 'end', fields: FIELDS },
    next: { timeUs: time(82000, 98000, 16670, 20000), sample: 'end', fields: FIELDS },
  },
  programs: {
    shot: { start: 'adc', measure: 'first', repeat: 'once', labels: { mode: 'shot' }, done: [{ if: 'q.ovuv', else: [...CONVERTED, set('oneShot', 0)] }], then: [suspended('shot')] },
    autoFirst: { start: 'adc', measure: 'first', repeat: 'once', labels: { mode: 'auto' }, done: [{ if: 'q.ovuv', else: [...CONVERTED, ...AUTO_TICK] }], then: [{ if: 'q.ovuv', then: [{ program: 'autoFirst' }], else: [{ program: 'autoNext' }] }] },
    autoNext: {
      start: 'adc', measure: 'next', repeat: 'continuous', labels: { mode: 'auto' },
      done: [{ if: 'q.ovuv', else: [...CONVERTED, ...AUTO_TICK] }],
    },
  },
  onSet: [{ if: 'q.ovuv', then: [set('sr', ['r.sr', ['or', 2]])], else: [{ if: INT, else: [set('sr', ['r.sr', ['andNot', 2]])] }] }],
  pins: { drdy: { kind: 'digital', drive: 'r.drdy' } },
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next', wrap: 0x80, unmappedRead: 'fill' },
  spi: {
    mode: [1, 3],
    header: { read: { mask: 0x80, match: 0x00 }, burst: 'always', address: { mask: 0x7f } },
    onRelease: [{
      if: ['l.pendShot', ['eq', 1]],
      then: [{ label: { pendShot: 0 } }, set('ocNow', [OC, ['ne', 0], ['if', 1, 0]]), { program: 'shot' }],
    }],
  },
  map: [
    {
      at: 0x00, register: 'cr0', writable: 0, read: ['r.cr0', ['or', ['r.oneShot', ['shl', 6]]]],
      onWrite: [
        { if: [['r.cr0', ['xor', 'v'], ['and', 0x01], ['ne', 0]], ['if', CR0(0x80), false]], then: [{ unmodeled: 'notch filter changed in automatic conversion mode' }] },
        { if: [['r.cr0', ['and', 0x30], ['eq', 0]], ['if', ['v', ['and', 0x80], ['ne', 0], ['if', ['v', ['and', 0x30], ['ne', 0]], false]], false]], then: [{ unmodeled: 'on-demand open-circuit detection in automatic mode is not modeled' }] },
        set('cr0', ['v', ['and', 0xbd]]),
        {
          if: CR0(0x80),
          then: [{ if: ['run.adc.mode', ['eq', { lit: 'auto' }]], else: [set('oneShot', 0), set('autoCount', 0), set('ocNow', [OC, ['ne', 0], ['if', 1, 0]]), { program: 'autoFirst' }] }],
          else: [{ if: ['run.adc.mode', ['eq', { lit: 'auto' }]], then: [{ stop: 'adc' }] }],
        },
        {
          if: ['v', ['and', 0x40], ['ne', 0]],
          then: [{ if: CR0(0x80), then: [{ unmodeled: '1SHOT written in automatic conversion mode' }], else: [{ label: { pendShot: 1 } }, set('oneShot', 1)] }],
        },
        { if: [['v', ['and', 0x02], ['ne', 0]], ['if', INT, false]], then: [set('sr', ['r.cond', ['or', ['q.ovuv', ['if', 2, 0]]]])] },
      ],
    },
    { at: 0x01, register: 'cr1', writable: 0x7f },
    { at: 0x02, register: 'mask' },
    { at: 0x03, register: 'cjhf' },
    { at: 0x04, register: 'cjlf' },
    { at: 0x05, register: 'lthf', bytes: 2, commit: 'byte' },
    { at: 0x06, register: 'lthf', writable: 0x00ff, read: ['r.lthf', ['and', 0xff]] },
    { at: 0x07, register: 'ltlf', bytes: 2, commit: 'byte' },
    { at: 0x08, register: 'ltlf', writable: 0x00ff, read: ['r.ltlf', ['and', 0xff]] },
    { at: 0x09, register: 'cjto' },
    /* 冷端传感器开着时只读，读它让 DRDY 回高；关掉后可写外部冷端值 */
    { at: 0x0a, register: 'cj', bytes: 2, commit: 'byte', writable: 0xfffc, writeWhen: [CJ_ON, ['not']], onRead: [{ if: CJ_ON, then: [set('drdy', 1)] }] },
    { at: 0x0b, register: 'cj', writable: 0x00fc, writeWhen: [CJ_ON, ['not']], read: ['r.cj', ['and', 0xff]], onRead: [{ if: CJ_ON, then: [set('drdy', 1)] }] },
    { at: 0x0c, register: 'ltc', bytes: 3, access: 'r', onRead: [set('drdy', 1)] },
    { at: 0x0d, register: 'ltc', access: 'r', read: ['r.ltc', ['shr', 8], ['and', 0xff]], onRead: [set('drdy', 1)] },
    { at: 0x0e, register: 'ltc', access: 'r', read: ['r.ltc', ['and', 0xff]], onRead: [set('drdy', 1)] },
    { at: 0x0f, register: 'sr', access: 'r' },
  ],
  state: {
    temperature: 'q.temperature', coldJunction: 'q.coldJunction', open: 'q.open', ovuv: 'q.ovuv',
    cr0: ['r.cr0', ['or', ['r.oneShot', ['shl', 6]]]], cr1: 'r.cr1', cj: 'r.cj', ltc: 'r.ltc', fault: 'r.sr', drdy: 'r.drdy',
    converting: 'run.adc', mode: 'run.adc.mode',
    measurements: 'c.measurements', writes: 'c.writes', ignored: 'c.ignored', unmodeled: 'c.unmodeled',
  },
};
