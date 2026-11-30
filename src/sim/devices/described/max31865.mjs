/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 max31865 描述文件（Maxim MAX31865 RTD 数字转换器，只有 SPI），由 ./engine 的 describedSpiDevice 变成设备定义（type max31865，没有 I2C 地址）。
 * [POS]: sim/devices/described 的只走 SPI 的寄存器指针型器件；依据 Maxim《MAX31865 RTD-to-Digital Converter》19-6478 Rev 3（7/15）：
 *        - Serial Interface 节、表 8、图 5–8：支持 SPI 模式 1 与 3（CPHA 必须为 1，片选有效时采样 SCLK 得出 CPOL）；片选后第一个字节是地址，A7 = 0 读、= 1 写，
 *          之后一个或多个数据字节，CS 保持低时地址在全部地址上递增，7Fh/FFh 之后回到 00h/80h；无效地址读 FFh；写只读寄存器不改内容；读时 SDO 在 8 位数据就绪前高阻。
 *        - 表 1：寄存器与上电值（配置 00h/80h = 00h，RTD MSB/LSB 01h/02h = 00h 只读，高阈值 03h/04h = FFh，低阈值 05h/06h = 00h，故障状态 07h = 00h 只读）。
 *        - 表 2 与配置寄存器各节：D7 VBIAS、D6 自动转换（连续）、D5 单次（自清零，写 1 后 CS 变高时开始一次转换）、D4 三线、D3:D2 故障检测周期（表 3）、D1 清故障状态（自清零）、D0 50/60 Hz 滤波；
 *          同一次写里 D5 与 D2 或 D3 都为 1 时两个命令都忽略；清故障要在 D5、D3、D2 写 0 时写 D1 = 1，过压/欠压仍在时 D2 立即再次置位。
 *        - 表 4/5：RTD 数据 = 15 位 R_RTD / R_REF 比值（D0 为故障位）；ADC 节：负输入为 0，超过参考为满量程；Table 9 的码按四舍五入（−175 °C：29.22 Ω / 400 Ω × 32768 = 2393.7 → 2394）。
 *        - 表 6、故障阈值节：每次转换结果 ≥ 高阈值置 D7、≤ 低阈值置 D6（三组寄存器同一格式，比较 15 位数据）；表 7：故障状态 D7..D2；故障位锁存到清除。
 *        - Fault Detection 节与图 4：过压/欠压随时检测，置 D2 并让 ADC 停止更新转换结果；主控发起的故障检测周期（自动 100X010Xb，从 CS 变高到完成典型 550、最大 600 µs；
 *          手动第一步 100X100Xb、第二步 100X110Xb，图 4 里各有两个 100 µs 延时；没做第一步就写第二步则改跑自动周期），检查 REFIN- > 0.85 × VBIAS（D5）等；D3:D2 读回表示周期进行中。
 *        - Decoding RTD and Cable Fault Conditions 节、表 10：RTD 元件开路读满量程（并在故障周期置 D5），RTD 元件短路读近 0。
 *        - DRDY 节：新转换结果就绪时 DRDY 变低，读完 RTD 数据寄存器后回高。
 *        - 电气特性表 tCONV：单次 60 Hz 典型 52 ms、50 Hz 典型 62.5 ms，连续 60 Hz 16.7 ms、50 Hz 20 ms（取典型值：Adafruit 库在单次转换后等 65 ms，取最大 66 ms 时 50 Hz 下读到的会是上一次结果，
 *          与实物的典型行为不符）。
 *        - Temperature Conversion 节：Callendar–Van Dusen R(T) = R0 (1 + aT + bT² + c (T − 100) T³)，a = 3.90830e-3、b = −5.77500e-7、c = −4.18301e-12（T < 0）、0（T ≥ 0）。
 *        物理量：RTD 温度 temperature（°C，−200..850），开关量 open（RTD 元件开路）、shorted（RTD 元件短路）、overvoltage（保护输入过压/欠压）；常量参数 r0（RTD 0 °C 电阻）与 rRef（参考电阻）。
 *        码 = round(R(T) / R_REF × 32768) 钳在 0..32767；开路满量程 7FFFh，短路 0。
 *        建模选择：自动模式写 D6 = 1 立即开始连续转换（每个周期结束取值）；单次转换的 D5 在转换完成时清零；故障周期按表 7 只能从注入的故障得出 D5（开路），
 *        线缆类故障（D4、D3：FORCE-/RTDIN- 断开或短接）没有对应的注入量，不会置位；RTD LSB 的 D0 = 故障状态 D7..D2 任一为 1。
 *        不编造、计 unmodeled 并发事件的：VBIAS 关着时完成的转换（手册只说要先开 VBIAS 并等滤波电容充电，结果不更新）、自动模式下写 1-shot、
 *        不是 100X…Xb 形状的故障周期请求、与 D5/D3/D2 同写的清故障、与手册模式（1、3）不符的 SPI 模式（整笔事务不受理）。
 *        不建模：三线补偿（D4 照存）、ADC 噪声与非线性、滤波电容的充电时间、50/60 Hz 陷波本身、自动模式下改陷波（手册“勿”）、线缆电阻。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* Callendar–Van Dusen（Temperature Conversion 节）：R0 (1 + aT + bT² + c (T − 100) T³)，c 只在 T < 0 */
const A = 3.90830e-3;
const B = -5.77500e-7;
const C = -4.18301e-12;
const T = 'q.temperature';
const RESISTANCE = [1,
  ['add', [T, ['mul', A]]],
  ['add', [T, ['mul', T], ['mul', B]]],
  ['add', [T, ['lt', 0], ['if', [T, ['sub', 100], ['mul', T], ['mul', T], ['mul', T], ['mul', C]], 0]]],
  ['mul', 'p.r0'],
];
/* 15 位比值码；开路满量程、短路近 0（表 10） */
const CODE = ['q.open', ['if', 0x7fff, ['q.shorted', ['if', 0, [RESISTANCE, ['div', 'p.rRef'], ['mul', 32768], ['round'], ['clamp', 0, 0x7fff]]]]]];

const word = (hi, lo) => [`r.${hi}`, ['shl', 8], ['or', `r.${lo}`], ['shr', 1]];
const set = (reg, value) => ({ reg, set: value });
const orFault = (bits) => set('fault', ['r.fault', ['or', bits]]);
/* 故障状态读出：过压/欠压随时检测（D2），D1:D0 无关位读 0 */
const FAULT_READ = ['r.fault', ['or', ['q.overvoltage', ['if', 4, 0]]], ['and', 0xfc]];
const CONFIG_READ = ['r.config', ['or', ['r.oneShot', ['shl', 5]]], ['or', ['r.cycle', ['shl', 2]]]];

/* 一次转换结束：过压时 ADC 不更新（置 D2）；VBIAS 关着不给结果；否则写 RTD、比较阈值、DRDY 变低 */
const CONVERT = [{
  if: 'q.overvoltage', then: [orFault(4)],
  else: [{
    if: ['r.config', ['and', 0x80], ['eq', 0]],
    then: [{ unmodeled: 'conversion completed with VBIAS off: the datasheet gives no result (enable VBIAS and let the input filter settle first)' }],
    else: [
      set('rtd', 'f.code'),
      { if: ['f.code', ['ge', word('hfth', 'hftl')]], then: [orFault(0x80)] },
      { if: ['f.code', ['le', word('lfth', 'lftl')]], then: [orFault(0x40)] },
      set('drdy', 0),
    ],
  }],
}];
const openCheck = { if: 'q.open', then: [orFault(0x20)] };

const v = (mask) => ['v', ['and', mask]];
const SHOT = [v(0x20), ['ne', 0]];
const CYCLE = [v(0x0c), ['shr', 2]];
/* 故障周期请求必须是 100X…Xb（VBIAS 开、自动转换关、单次关；表 3） */
const cycleRequest = (step) => ({
  if: [v(0xe0), ['eq', 0x80]], then: [{ label: { pendCycle: step } }],
  else: [{ unmodeled: 'fault detection cycle requested without the 100X…Xb configuration pattern' }],
});
const CONFIG_WRITE = [
  set('config', [v(0xd1)]),
  { if: [v(0x40), ['ne', 0]], then: [{ if: 'run.auto', else: [{ start: 'auto', measure: 'auto', repeat: 'continuous', done: CONVERT }] }], else: [{ stop: 'auto' }] },
  {
    /* 同一次写 D5 与 D2/D3 都为 1：两个命令都忽略 */
    if: [SHOT, ['if', [CYCLE, ['ne', 0]], false]], then: [],
    else: [
      { if: SHOT, then: [{ if: [v(0x40), ['ne', 0]], then: [{ unmodeled: '1-shot written in automatic conversion mode' }], else: [{ label: { pendShot: 1 } }, set('oneShot', 1)] }] },
      { if: [CYCLE, ['eq', 1]], then: [cycleRequest(1)] },
      { if: [CYCLE, ['eq', 2]], then: [cycleRequest(2)] },
      /* 第二步：第一步做完（D3:D2 停在 10b）才是手动第二步，否则改跑自动周期 */
      { if: [CYCLE, ['eq', 3]], then: [{ if: ['r.cycle', ['eq', 2]], then: [cycleRequest(3)], else: [cycleRequest(1)] }] },
    ],
  },
  {
    if: [v(0x02), ['ne', 0]],
    then: [{ if: [v(0x2c), ['eq', 0]], then: [set('fault', ['q.overvoltage', ['if', 4, 0]])], else: [{ unmodeled: 'fault status clear written together with 1-shot or a fault detection cycle' }] }],
  },
];
/* CS 变高时生效：单次转换、故障检测周期 */
const ON_RELEASE = [
  { if: ['l.pendShot', ['eq', 1]], then: [{ label: { pendShot: 0 } }, { start: 'shot', measure: 'shot', repeat: 'once', done: [...CONVERT, set('oneShot', 0)] }] },
  { if: ['l.pendCycle', ['eq', 1]], then: [{ label: { pendCycle: 0 } }, set('cycle', 1), { start: 'cycle', measure: 'autoCycle', repeat: 'once', done: [openCheck, set('cycle', 0)] }] },
  { if: ['l.pendCycle', ['eq', 2]], then: [{ label: { pendCycle: 0 } }, set('cycle', 2), { start: 'cycle', measure: 'manualStep', repeat: 'once', done: [openCheck] }] },
  { if: ['l.pendCycle', ['eq', 3]], then: [{ label: { pendCycle: 0 } }, set('cycle', 3), { start: 'cycle', measure: 'manualStep', repeat: 'once', done: [set('cycle', 0)] }] },
];
const FILTER_50 = ['r.config', ['and', 1], ['ne', 0]];

export default {
  type: 'max31865',
  title: 'Maxim MAX31865 RTD-to-digital converter (SPI modes 1 and 3)',
  chips: ['MAX31865', 'MAX31865ATP+', 'MAX31865ATP+T', 'MAX31865AAP+', 'MAX31865AAP+T'],
  datasheet: [{
    name: 'Maxim MAX31865 RTD-to-Digital Converter', version: '19-6478 Rev 3 (7/15)',
    sections: ['Electrical Characteristics (tCONV, automatic fault detection cycle time)', 'Temperature Conversion (Callendar-Van Dusen coefficients)', 'Analog-to-Digital Converter',
      'Fault Detection and Input Protection, Figure 4 (fault detection flowcharts)', 'Table 1 (register addresses and POR state)', 'Table 2 and Configuration Register (00h)',
      'Table 3 (fault-detection cycle control bits)', 'Tables 4–5 (RTD resistance registers)', 'Table 6 (fault threshold registers)', 'Table 7 (fault status register)',
      'Serial Interface, Table 8, Figures 5–8 (SPI modes 1 and 3, address byte, multibyte transfer)', 'DRDY', 'Table 9 (PT100 with 400 Ω RREF)', 'Decoding RTD and Cable Fault Conditions, Table 10', 'Ordering Information (MAX31865ATP+, ATP+T, AAP+, AAP+T)'],
  }],
  quantities: {
    temperature: { min: -200, max: 850, default: 25, unit: '°C', description: 'Temperature of the platinum RTD (IEC 60751 Callendar-Van Dusen range).' },
    open: { type: 'boolean', default: false, description: 'RTD element open: the conversion reads full scale and the fault detection cycle sets D5.' },
    shorted: { type: 'boolean', default: false, description: 'RTD element shorted: the conversion reads zero.' },
    overvoltage: { type: 'boolean', default: false, description: 'A protected input above VDD or below GND1: fault D2, the ADC stops updating.' },
  },
  params: {
    r0: { min: 10, max: 10000, default: 100, unit: 'Ω', description: 'RTD resistance at 0 °C (100 for PT100, 1000 for PT1000).' },
    rRef: { min: 10, max: 100000, default: 430, unit: 'Ω', description: 'Reference resistor between REFIN+ and REFIN- (430 on the Adafruit PT100 breakout).' },
  },
  registers: {
    config: { reset: 0 }, oneShot: { reset: 0 }, cycle: { reset: 0 }, rtd: { reset: 0 },
    hfth: { reset: 0xff }, hftl: { reset: 0xff }, lfth: { reset: 0 }, lftl: { reset: 0 }, fault: { reset: 0 }, drdy: { reset: 1 },
  },
  labels: { pendShot: 0, pendCycle: 0 },
  measurements: {
    shot: { timeUs: [FILTER_50, ['if', 62500, 52000]], sample: 'end', fields: { code: CODE } },
    auto: { timeUs: [FILTER_50, ['if', 20000, 16700]], sample: 'end', fields: { code: CODE } },
    autoCycle: { timeUs: 600, sample: 'end', fields: {} },
    manualStep: { timeUs: 200, sample: 'end', fields: {} },
  },
  onSet: [{ if: 'q.overvoltage', then: [orFault(4)] }],
  pins: { drdy: { kind: 'digital', drive: 'r.drdy' } },
  protocol: 'register',
  /* 无效地址读 FFh 是手册（Serial Interface 节）定义的行为，不是模型缺口：unmappedRead 'fill' 让这样的读不计 unmodeled */
  pointer: { bytes: 1, increment: 'next', wrap: 0x80, unmappedRead: 'fill' },
  spi: {
    mode: [1, 3],
    header: { read: { mask: 0x80, match: 0x00 }, burst: 'always', address: { mask: 0x7f } },
    onRelease: ON_RELEASE,
  },
  map: [
    { at: 0x00, register: 'config', read: CONFIG_READ, onWrite: CONFIG_WRITE },
    { at: 0x01, register: 'rtd', access: 'r', read: ['r.rtd', ['shr', 7], ['and', 0xff]] },
    { at: 0x02, register: 'rtd', access: 'r', read: ['r.rtd', ['and', 0x7f], ['shl', 1], ['or', [FAULT_READ, ['ne', 0], ['if', 1, 0]]]], onRead: [set('drdy', 1)] },
    { at: 0x03, register: 'hfth' },
    { at: 0x04, register: 'hftl' },
    { at: 0x05, register: 'lfth' },
    { at: 0x06, register: 'lftl' },
    { at: 0x07, register: 'fault', access: 'r', read: FAULT_READ },
  ],
  state: {
    temperature: 'q.temperature', open: 'q.open', shorted: 'q.shorted', overvoltage: 'q.overvoltage',
    config: CONFIG_READ, rtd: 'r.rtd', fault: FAULT_READ, drdy: 'r.drdy',
    converting: ['run.shot', ['if', true, 'run.auto']], faultCycle: 'r.cycle',
    measurements: 'c.measurements', writes: 'c.writes', unmodeled: 'c.unmodeled',
  },
};
