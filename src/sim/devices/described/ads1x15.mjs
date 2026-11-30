/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 ads1115 描述文件（TI ADS1115，16 位 ΔΣ ADC）与 ads1015 描述文件（TI ADS1015，12 位），由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的寄存器指针型 ADC 示例；两颗芯片寄存器与时序相同，只差位数与数据率表，同一个 family() 产出两份纯数据。
 *        依据 TI《ADS111x》SBAS444E（2024-12 修订）与《ADS101x》SBAS473F（2025-01 修订）：
 *        地址由 ADDR 接 GND/VDD/SDA/SCL 决定 0x48..0x4B（表 7-2）；指针 P[1:0]：00 转换、01 配置、10 Lo_thresh、11 Hi_thresh，高 6 位必须写 0（ADS1115 表 8-1 / ADS1015 表 8-2）；
 *        读事务读最近一次写入的指针所指寄存器，先高后低两个字节（7.5.3 节）。
 *        配置寄存器复位值 8583h（ADS1115 表 8-3 / ADS1015 表 8-4）：OS、MUX[14:12]、PGA[11:9]（FSR ±6.144/4.096/2.048/1.024/0.512/0.256 V）、MODE、DR[7:5]、比较器 COMP_MODE/POL/LAT/QUE。
 *        单次模式（7.4.2.1 节）：上电即掉电；掉电中写 OS = 1 约 25 µs 唤醒后做一次转换，完成后再掉电；转换中写 OS = 1 无效；读 OS：0 = 正在转换，1 = 空闲。
 *        连续模式（7.4.2.2 节）：MODE = 0 连续转换，每次完成即写转换寄存器并开始下一次；写入新配置时当前这次按旧配置做完，之后按新配置。
 *        转换时间 = 1 / DR（7.3.6 节）：ADS1115 8..860 SPS，ADS1015 128..3300 SPS。
 *        数据格式（7.5.4 节、表 7-3）：二进制补码，+FS → 7FFFh、−FS → 8000h，超出满量程钳在这两个码；ADS1015 是 12 位左对齐（D[11:0] 在 15:4，低 4 位读 0）。
 *        阈值寄存器复位值 Lo 8000h、Hi 7FFFh（ADS1015 低 4 位只读 0 / Fh）。
 *        物理量是 AIN0..AIN3 对 GND 的电压（V），差分输入 = AINP − AINN；可加电压 −0.3 V..VDD + 0.3 V（配置寄存器字段表注 1，按 VDD 最大 5.5 V 取 5.8 V）。
 *        数据手册没写的按最少假设：码值 = round(VIN / FSR × 2^(位数 − 1))（表 7-3 只给整 LSB 点）；转换结果取窗口结束时的输入（ΔΣ 的平均效果不建模）；
 *        单次转换时间 = 25 µs 唤醒 + 1 / DR；切到单次模式时正在进行的连续转换做完后停；P[7:2] 非零的指针按未定义寄存器读 FFh。
 *        不建模：ALERT/RDY 引脚与比较器（阈值寄存器照存照读），I2C General Call 复位。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* 窗口开始时捕获配置：MUX、PGA、DR 按这次转换开始时的配置算（新配置从下一次起生效） */
const CAPTURE = { mux: ['r.config', ['shr', 12], ['and', 7]], pga: ['r.config', ['shr', 9], ['and', 7]], dr: ['r.config', ['shr', 5], ['and', 7]] };
const FSR = ['w.pga', ['table', { lit: [6.144, 4.096, 2.048, 1.024, 0.512, 0.256, 0.256, 0.256] }]];
/* MUX（表 8-3）：000 AIN0−AIN1、001 AIN0−AIN3、010 AIN1−AIN3、011 AIN2−AIN3、1xx AINx−GND */
const PAIRS = [['q.ain0', 'q.ain1'], ['q.ain0', 'q.ain3'], ['q.ain1', 'q.ain3'], ['q.ain2', 'q.ain3'], ['q.ain0', 0], ['q.ain1', 0], ['q.ain2', 0], ['q.ain3', 0]];
const VIN = PAIRS.reduceRight((rest, [p, n], i) => ['w.mux', ['eq', i], ['if', [p, ['sub', n]], rest]], 0);
const MODE_SINGLE = ['r.config', ['and', 0x0100], ['bool']];

function family({ type, title, chips, datasheet, bits, rates, writableThreshold, loReset, hiReset }) {
  const full = 2 ** (bits - 1);
  /* 表 7-3：VIN / FSR × 2^(n−1)，钳在 −2^(n−1)..2^(n−1)−1，补码后左对齐进 16 位 */
  const CODE = [VIN, ['div', FSR], ['mul', full], ['round'], ['clamp', -full, full - 1], ['twos', bits], ['shl', 16 - bits]];
  const period = (wake) => [1000000, ['div', ['w.dr', ['table', { lit: rates }]]], ['add', wake]];
  return {
    type, title, chips, datasheet,
    address: { default: 0x48, allowed: [0x48, 0x49, 0x4a, 0x4b], hint: '0x48 (ADDR GND) | 0x49 (VDD) | 0x4a (SDA) | 0x4b (SCL)' },
    quantities: Object.fromEntries([0, 1, 2, 3].map((i) => [`ain${i}`, { min: -0.3, max: 5.8, default: 0, unit: 'V', description: `Single-ended voltage on analog input ${i}.` }])),
    registers: { conversion: { reset: 0x0000 }, config: { reset: 0x0583 }, lo: { reset: loReset }, hi: { reset: hiReset } },
    measurements: {
      single: { timeUs: period(25), sample: 'end', capture: CAPTURE, fields: { code: CODE } },
      continuous: { timeUs: period(0), sample: 'end', capture: CAPTURE, fields: { code: CODE } },
    },
    programs: {
      single: { start: 'adc', measure: 'single', repeat: 'once', labels: { mode: 'single' }, done: [{ reg: 'conversion', set: 'f.code' }] },
      /* 连续：每次完成后看 MODE，仍为 0 就立即开始下一次 */
      continuous: {
        start: 'adc', measure: 'continuous', repeat: 'once', labels: { mode: 'continuous' }, done: [{ reg: 'conversion', set: 'f.code' }],
        then: [{ if: MODE_SINGLE, else: [{ program: 'continuous' }] }],
      },
    },
    protocol: 'register',
    pointer: { bytes: 1, increment: 'none' },
    map: [
      { at: 0x00, register: 'conversion', bytes: 2, access: 'r' },
      {
        /* OS 不存（寄存器里是复位值 8583h 去掉 OS）：读回按“是否正在转换”给出，空闲时读 1 */
        at: 0x01, register: 'config', bytes: 2, access: 'rw', writable: 0x7fff,
        read: ['r.config', ['or', ['run.adc', ['if', 0, 0x8000]]]],
        onWrite: [{
          if: MODE_SINGLE,
          then: [{ if: ['v', ['and', 0x8000], ['bool'], ['if', ['run.adc', ['not']], false]], then: [{ program: 'single' }] }],
          else: [{ if: 'run.adc', else: [{ program: 'continuous' }] }],
        }],
      },
      { at: 0x02, register: 'lo', bytes: 2, access: 'rw', writable: writableThreshold },
      { at: 0x03, register: 'hi', bytes: 2, access: 'rw', writable: writableThreshold },
    ],
    state: {
      ain0: 'q.ain0', ain1: 'q.ain1', ain2: 'q.ain2', ain3: 'q.ain3', conversion: 'r.conversion',
      config: ['r.config', ['or', ['run.adc', ['if', 0, 0x8000]]]], converting: 'run.adc', mode: ['r.config', ['and', 0x0100], ['if', { lit: 'single' }, { lit: 'continuous' }]],
      lo: 'r.lo', hi: 'r.hi', measurements: 'c.measurements', writes: 'c.writes',
    },
  };
}

const SECTIONS = ['Table 7-2 (address)', '7.3.6 (conversion time = 1 / DR)', '7.4.2.1 (single-shot)', '7.4.2.2 (continuous conversion)', '7.5.3 (reading and writing)',
  '7.5.4 and Table 7-3 (data format, clipping)'];

export const ads1115 = family({
  type: 'ads1115',
  title: 'TI ADS1115 16-bit 4-channel ADC with PGA (I2C)',
  /* ADS1113 / ADS1114（同一手册，没有输入多路选择 / 没有比较器）不在此列 */
  chips: ['ADS1115', 'ADS1115IDGSR', 'ADS1115IDGST', 'ADS1115IRUGR', 'ADS1115IRUGT', 'ADS1115IRUGTG4', 'ADS1115IDYNR'],
  datasheet: [{ name: 'TI ADS111x Ultra-Small, Low-Power, I2C-Compatible, 860-SPS, 16-Bit ADCs', version: 'SBAS444E, revised December 2024', sections: [...SECTIONS, 'Table 8-1 (address pointer)', 'Table 8-2 (conversion register)', 'Table 8-3 (config register, reset 8583h)', 'Table 8-5 (Lo_thresh 8000h, Hi_thresh 7FFFh)', 'Package Option Addendum (orderable part numbers)'] }],
  bits: 16, rates: [8, 16, 32, 64, 128, 250, 475, 860], writableThreshold: 0xffff, loReset: 0x8000, hiReset: 0x7fff,
});

export const ads1015 = family({
  type: 'ads1015',
  title: 'TI ADS1015 12-bit 4-channel ADC with PGA (I2C)',
  /* ADS1013 / ADS1014 不在此列 */
  chips: ['ADS1015', 'ADS1015IDGSR', 'ADS1015IDGST', 'ADS1015IRUGR', 'ADS1015IRUGT', 'ADS1015IRUGTG4'],
  datasheet: [{ name: 'TI ADS101x Ultra-Small, Low-Power, I2C-Compatible, 3.3-kSPS, 12-Bit ADCs', version: 'SBAS473F, revised January 2025', sections: [...SECTIONS, 'Table 8-2 (address pointer)', 'Table 8-3 (conversion register, D[11:0] left-justified)', 'Table 8-4 (config register, reset 8583h)', 'Table 8-6 (Lo_thresh 800h, Hi_thresh 7FFh, low nibble read-only)', 'Package Option Addendum (orderable part numbers)'] }],
  bits: 12, rates: [128, 250, 490, 920, 1600, 2400, 3300, 3300], writableThreshold: 0xfff0, loReset: 0x8000, hiReset: 0x7fff,
});
