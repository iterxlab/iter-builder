/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 ad7793 描述文件（Analog Devices AD7793 24 位低噪声三通道 Σ-Δ SPI ADC，只走 SPI），由 ./engine 的 describedSpiDevice 变成设备定义（type ad7793）。
 * [POS]: sim/devices/described 的通信寄存器型 SPI ADC；依据 Analog Devices《AD7792/AD7793 3-Channel, Low Noise, Low Power, 16-/24-Bit Sigma-Delta ADC》Rev. B：
 *        - Serial Interface（图 2–3、Reset 节）：SPI 模式 3（CPOL = 1，CPHA = 1，SCLK 空闲高、上升沿采样 DIN、下降沿移出 DOUT）；
 *          每笔寄存器访问都以 8 位通信寄存器（WEN = bit7 必须为 0、R/W = bit6、RS2..RS0 = bit5..3）开始，紧跟该寄存器固定字节数（1/2/3 字节大端），
 *          同一 CS 低电平内可背靠背发起多次读写；连续写入 32 个 1（4 字节 0xFF）复位全部片上寄存器到上电缺省值。
 *        - 寄存器表与复位值（表 11）：
 *          0（STATUS，8 位只读，复位 0x88）：bit7 RDY（0 = 新数据就绪、1 = 转换中或已读走）、bit6 ERR（过量程钳位）、bit5 NOXREF、bit3 SR3 = 1（AD7793 标识）、bit2..0 CH2..0；
 *          1（MODE，16 位大端，复位 0x000A）：MD2..0（000 连续转换、001 单次转换后转空闲 010、010 空闲、011 掉电、100..111 校准）、CLK1..0、FS3..0（表 16 更新率 4.17..470 Hz）；
 *          2（CONFIG，16 位大端，复位 0x0710）：VBIAS、BO、U/B（1 单极性、0 双极性）、BOOST、G2..0（增益 1..128）、REFSEL（bit7：0 外部参考 p.vref、1 内部 1.17 V）、BUF、CH2..0；
 *          3（DATA，24 位大端只读，复位 0x000000）：读完后置 RDY = 1；
 *          4（ID，8 位只读，复位 0x4B，满足手册 0xXB / 低 4 位 0xB）；
 *          5（IO，8 位，复位 0x00）；6（OFFSET，24 位大端，复位 0x800000）；7（FULLSCALE，24 位大端，复位 0x500000）。
 *        - 编码公式（Data Output Coding 节）：
 *          单极性（U/B = 1）：Code = round(2^24 × AIN × Gain / VREF)，钳在 0..0xFFFFFF；
 *          双极性（U/B = 0）：Code = round(2^23 × (AIN × Gain / VREF + 1))，钳在 0..0xFFFFFF；
 *          超量程钳位时置 STATUS.ERR = 1。内部温度传感器（CH = 6，0.81 mV/K）与 AVDD 监视（CH = 7，AVDD / 6）按表 18 自动使用增益 1 与内部 1.17 V 参考。
 *        - 不建模（计 unmodeled）：连续读模式（CREAD = 1）、保留更新率 FS = 0、保留通道 CH = 4/5 转换、DOUT/RDY 复用引脚的独立电平轮询（由 STATUS.RDY 轮询）、烧断电流与激励电流源（IO 照存）、外部时钟源差异。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const set = (reg, value) => ({ reg, set: value });

const MD = ['r.mode', ['shr', 13], ['and', 7]];
const FS = ['r.mode', ['and', 0x0f]];
const CH = ['r.config', ['and', 7]];
const UB = ['r.config', ['and', 0x1000], ['ne', 0]];
const REF_INT = ['r.config', ['and', 0x0080], ['ne', 0]];
const GAIN = ['r.config', ['shr', 8], ['and', 7], ['table', { lit: [1, 2, 4, 8, 16, 32, 64, 128] }]];
const IS_INTERNAL_CH = [CH, ['ge', 6]];
const EFF_GAIN = [IS_INTERNAL_CH, ['if', 1, GAIN]];
const EFF_VREF = [IS_INTERNAL_CH, ['if', 1.17, [REF_INT, ['if', 1.17, 'p.vref']]]];

/* 表 18：通道多路选择器；CH 0..2 为三路差分输入，CH 3 短接 AIN1(-)，CH 6 内部温度（0.81 mV/K），CH 7 AVDD/6 */
const TEMP_V = ['q.temperature', ['add', 273.15], ['mul', 0.00081]];
const AVDD_V = ['q.avdd', ['div', 6]];
const VIN = [
  CH, ['eq', 0], ['if', 'q.ain1', [
    CH, ['eq', 1], ['if', 'q.ain2', [
      CH, ['eq', 2], ['if', 'q.ain3', [
        CH, ['eq', 6], ['if', TEMP_V, [
          CH, ['eq', 7], ['if', AVDD_V, 0],
        ]],
      ]],
    ]],
  ]],
];

const UNI_RAW = [VIN, ['mul', EFF_GAIN], ['div', EFF_VREF], ['mul', 16777216], ['round']];
const BI_RAW = [VIN, ['mul', EFF_GAIN], ['div', EFF_VREF], ['add', 1], ['mul', 8388608], ['round']];
const RAW = [UB, ['if', UNI_RAW, BI_RAW]];
const CLAMPED = [RAW, ['clamp', 0, 0xffffff]];
const OVERRANGE = [RAW, ['lt', 0], ['if', 1, [RAW, ['gt', 0xffffff], ['if', 1, 0]]]];

/* 表 16：FS[3:0] 对应的连续转换周期（1/fADC，µs）与单次建立时间（tSETTLE，µs） */
const CONT_US = [0, 2128, 4132, 8130, 16129, 20000, 25641, 30120, 51020, 60000, 60000, 80000, 100000, 120000, 160000, 240000];
const SETTLE_US = [0, 4000, 8000, 16000, 32000, 40000, 48000, 60000, 101000, 120000, 120000, 160000, 200000, 240000, 320000, 480000];

const STATUS_READ = ['r.rdy', ['shl', 7], ['or', ['r.err', ['shl', 6]]], ['or', 0x08], ['or', ['r.convCh', ['and', 7]]]];

const FINISH_CONV = [
  {
    if: [CH, ['eq', 4], ['if', true, [CH, ['eq', 5]]]],
    then: [{ unmodeled: 'reserved channel selection CH = 4 or 5 on AD7793 (Table 18)' }],
  },
  set('data', 'f.code'),
  set('err', 'f.err'),
  set('convCh', CH),
  set('rdy', 0),
];

const START_MODE = [
  { stop: 'adc' },
  set('rdy', 1),
  {
    if: [MD, ['eq', 0]],
    then: [{ if: [FS, ['eq', 0]], then: [{ unmodeled: 'reserved filter update rate FS = 0 (Table 16)' }], else: [{ program: 'cont' }] }],
    else: [{
      if: [MD, ['eq', 1]],
      then: [{ if: [FS, ['eq', 0]], then: [{ unmodeled: 'reserved filter update rate FS = 0 (Table 16)' }], else: [{ program: 'single' }] }],
      else: [{
        if: [MD, ['ge', 4]],
        then: [{ if: [FS, ['eq', 0]], then: [{ unmodeled: 'reserved filter update rate FS = 0 (Table 16)' }], else: [{ program: 'calibrate' }] }],
      }],
    }],
  },
];

export default {
  type: 'ad7793',
  title: 'Analog Devices AD7793 24-bit 3-channel sigma-delta ADC (SPI mode 3)',
  chips: ['AD7793'],
  datasheet: [{
    name: 'Analog Devices AD7792/AD7793 3-Channel, Low Noise, Low Power, 16-/24-Bit Sigma-Delta ADC with On-Chip In-Amp and Reference',
    version: 'Rev. B',
    url: 'https://www.analog.com/media/en/technical-documentation/data-sheets/AD7792_7793.pdf',
    sections: [
      'Serial Interface, Figures 2-3, Reset (SPI mode 3, 32 consecutive 1s reset)',
      'Table 11 (on-chip register summary and reset defaults: STATUS 0x88, MODE 0x000A, CONFIG 0x0710, ID 0xXB)',
      'Table 12-13 (Communications Register WEN/R-W/RS2..0, Status Register RDY/ERR/SR3/CH2..0)',
      'Table 14-16 (Mode Register MD2..0, CLK1..0, FS3..0 update rates and settling times)',
      'Table 17-18 (Configuration Register U/B, Gain, REFSEL, BUF, CH2..0 incl. Temp Sensor and AVDD Monitor)',
      'Data Output Coding (unipolar straight binary, bipolar offset binary)',
    ],
  }],
  quantities: {
    ain1: { min: -5.5, max: 5.5, default: 0, unit: 'V', description: 'Differential voltage AIN1(+) - AIN1(-).' },
    ain2: { min: -5.5, max: 5.5, default: 0, unit: 'V', description: 'Differential voltage AIN2(+) - AIN2(-).' },
    ain3: { min: -5.5, max: 5.5, default: 0, unit: 'V', description: 'Differential voltage AIN3(+) - AIN3(-).' },
    temperature: { min: -40, max: 105, default: 25, unit: '°C', description: 'On-chip die temperature for internal temperature sensor (CH = 6).' },
    avdd: { min: 2.7, max: 5.25, default: 3.3, unit: 'V', description: 'Analog supply voltage AVDD for internal AVDD/6 monitor (CH = 7).' },
  },
  params: {
    vref: { min: 0.1, max: 5.25, default: 2.5, unit: 'V', description: 'External reference voltage REFIN(+) - REFIN(-) used when CONFIG.REFSEL = 0.' },
  },
  registers: {
    status: { reset: 0x88 }, mode: { reset: 0x000a }, config: { reset: 0x0710 }, data: { reset: 0 },
    id: { reset: 0x4b }, io: { reset: 0x00 }, offset: { reset: 0x800000 }, fullScale: { reset: 0x500000 },
    rdy: { reset: 1 }, err: { reset: 0 }, convCh: { reset: 0 },
  },
  measurements: {
    cont: { timeUs: [FS, ['table', { lit: CONT_US }]], sample: 'end', fields: { code: CLAMPED, err: OVERRANGE } },
    single: { timeUs: [FS, ['table', { lit: SETTLE_US }]], sample: 'end', fields: { code: CLAMPED, err: OVERRANGE } },
    cal: { timeUs: [FS, ['table', { lit: SETTLE_US }]], sample: 'end', fields: {} },
  },
  programs: {
    cont: { start: 'adc', measure: 'cont', repeat: 'continuous', done: FINISH_CONV },
    single: {
      start: 'adc', measure: 'single', repeat: 'once',
      done: [...FINISH_CONV, set('mode', ['r.mode', ['and', 0x1fff], ['or', 0x4000]])],
    },
    calibrate: {
      start: 'adc', measure: 'cal', repeat: 'once',
      done: [set('rdy', 0), set('mode', ['r.mode', ['and', 0x1fff], ['or', 0x4000]])],
    },
  },
  powerUp: [{ program: 'cont' }],
  protocol: 'register',
  pointer: { bytes: 1, increment: 'none' },
  spi: {
    mode: 3,
    header: {
      valid: { mask: 0x80, match: 0x00 },
      read: { mask: 0x40, match: 0x40 },
      burst: 'none',
      address: { mask: 0x38, shift: 3 },
    },
    framed: true,
    resetBytes: { byte: 0xff, count: 4 },
  },
  map: [
    { at: 0x00, register: 'status', access: 'r', bytes: 1, read: STATUS_READ },
    { at: 0x01, register: 'mode', bytes: 2, order: 'be', writable: 0xe0cf, onWrite: START_MODE },
    {
      at: 0x02, register: 'config', bytes: 2, order: 'be', writable: 0xffd7,
      onWrite: [{ if: [MD, ['eq', 0]], then: START_MODE }],
    },
    { at: 0x03, register: 'data', access: 'r', bytes: 3, order: 'be', onRead: [set('rdy', 1)] },
    { at: 0x04, register: 'id', access: 'r', bytes: 1 },
    { at: 0x05, register: 'io', bytes: 1, writable: 0x0f },
    { at: 0x06, register: 'offset', bytes: 3, order: 'be' },
    { at: 0x07, register: 'fullScale', bytes: 3, order: 'be' },
  ],
  state: {
    ain1: 'q.ain1', ain2: 'q.ain2', ain3: 'q.ain3', temperature: 'q.temperature', avdd: 'q.avdd',
    status: STATUS_READ, rdy: ['r.rdy', ['eq', 0]], mode: 'r.mode', config: 'r.config', data: 'r.data', id: 'r.id',
    channel: CH, gain: GAIN, unipolar: UB, converting: 'run.adc',
    measurements: 'c.measurements', writes: 'c.writes', ignored: 'c.ignored', unmodeled: 'c.unmodeled',
  },
};
