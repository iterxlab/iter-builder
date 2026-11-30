/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 opt3001（TI OPT3001 / OPT3004 环境光传感器）与 opt3002（TI OPT3002 光功率传感器）描述文件，同一 family() 两份数据，由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的“指数 + 尾数”结果寄存器型光传感器；依据 TI《OPT3001 Ambient Light Sensor (ALS)》SBOS681C（2014-07，2017-11 修订）、
 *        《OPT3004 Digital Ambient Light Sensor (ALS) With High-Precision Human-Eye Response》SBOS929A（2018-12，2021-12 修订）、《OPT3002 Light-to-Digital Sensor》SBOS745A（2016-06 修订）：
 *        地址 1000100..1000111 = 0x44..0x47 由 ADDR 接 GND/VDD/SDA/SCL 决定（表 1）；寄存器都是 16 位、先高后低，写指针后读写（7.5.1 节），寄存器表（表 6）：
 *        00h 结果、01h 配置、02h 下限、03h 上限、7Eh 厂商 ID 5449h、7Fh 器件 ID 3001h（OPT3002 没有器件 ID 寄存器）。
 *        结果（表 7、8，式 1–3）：E[3:0] 指数、R[11:0] 尾数，值 = LSB × 2^E × R，OPT3001/3004 LSB 0.01 lx，OPT3002 LSB 1.2 nW/cm²（505 nm）；12 个量程 E = 0..11。
 *        配置（表 10，复位 C810h）：RN[3:0]（1100b 自动量程，1101b..1111b 保留）、CT（0 = 100 ms、1 = 800 ms）、M[1:0]（00 关断、01 单次、10/11 连续）、OVF、CRF、FH、FL 只读，L、POL、ME、FC 可写；
 *        写配置时进行中的转换立即中止，新配置要转换就重新开始；单次转换期间 M 读 01，完成后自动回 00（关断）。
 *        转换时间 = 积分时间 + 3 ms（电气特性注 5），积分时间典型 100 / 800 ms；自动量程下第一次测量前先做 10 ms 量程评估（7.4.1 节）。
 *        CRF：转换完成置 1，读配置或写非关断配置清 0（表 2 注 4）；OVF 每次测量重新判断，自动量程只在超过整片满量程时置位（表 10）；ME = 1 且手动量程时结果的 E 读 0（表 10）。
 *        FH / FL（7.4.2 节，表 2、3）：结果大于上限 / 小于下限连续 FC（1/2/4/8）次置位；锁存窗口模式（L = 1）读配置或写非关断配置清 0、另一标志不变；
 *        透明滞回模式（L = 0）置一个清另一个、读写配置不变；比较按换算后的值（7.6.1.1.3 节注）。下限 02h 复位按表 11 为 0000h（节标题的“C0000h”与表 11 不一致，取表 11），上限 BFFFh。
 *        数据手册没写的按最少假设：自动量程给出“恰好装得下”的量程，即 round(值 / LSB / 2^E) ≤ 4095 的最小 E（手册只说逐次升降、选最优量程，收敛步骤不建模）；
 *        尾数四舍五入；连续故障计数在写配置时清零；读配置的 CRF/FH/FL 清除发生在两个字节读完之后。
 *        不建模（计 unmodeled）：CT = 0 且量程 E ≤ 0101b 时手册所说“有效分辨率最多降低三位”（第一次出现时计一次，写配置后重新计）、
 *        下限 LE[3:2] = 11b 的转换结束模式、INT 引脚与 SMBus Alert Response、General-Call 复位、高速模式；表外地址读写。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* 配置字段（表 10） */
const RN = ['r.config', ['shr', 12], ['and', 15]];
const AUTO = [RN, ['eq', 12]];
const IT_US = ['r.config', ['and', 0x0800], ['ne', 0], ['if', 800000, 100000]];
const MODE = ['r.config', ['shr', 9], ['and', 3]];
const LATCHED = ['r.config', ['and', 0x10], ['ne', 0]];
const FAULTS = ['r.config', ['and', 3], ['table', { lit: [1, 2, 4, 8] }]];
/* 换算到 LSB 个数（未量化）；自动量程：满足 round(n / 2^E) ≤ 4095 的最小 E，即 n / 4095.5 < 2^E */
const steps = (q, lsb) => [`q.${q}`, ['div', lsb]];
const E_AUTO = (q, lsb) => [steps(q, lsb), ['div', 4095.5], ['log2'], ['floor'], ['add', 1], ['clamp', 0, 11]];
const E = (q, lsb) => [AUTO, ['if', E_AUTO(q, lsb), RN]];
const R_EXACT = (q, lsb) => [steps(q, lsb), ['div', ['f.e', ['table', { lit: Array.from({ length: 12 }, (_, k) => 2 ** k) }]]]];
/* 寄存器值换算成 LSB 个数（比较用）：尾数 × 2^指数 */
const lsbCount = (ref) => [ref, ['and', 0x0fff], ['mul', [2, ['pow', [ref, ['shr', 12], ['and', 15]]]]]];

const FIELDS = (q, lsb) => ({
  e: E(q, lsb),
  ovf: [R_EXACT(q, lsb), ['round'], ['gt', 4095]],
  r: [R_EXACT(q, lsb), ['round'], ['clamp', 0, 4095]],
  /* ME = 1 且手动量程时结果的指数读 0 */
  result: ['r.config', ['and', 0x04], ['ne', 0], ['if', [AUTO, ['if', ['f.e', ['shl', 12]], 0]], ['f.e', ['shl', 12]]], ['or', 'f.r']],
  value: ['f.r', ['mul', [2, ['pow', 'f.e']]]],
});

/* 一次转换完成：结果、OVF、CRF，连续故障计数与 FH/FL，单次转换回到关断 */
const DONE = [
  { reg: 'result', set: 'f.result' },
  { reg: 'ovf', set: ['f.ovf', ['if', 1, 0]] },
  { reg: 'crf', set: 1 },
  { reg: 'hiCount', set: ['f.value', ['gt', lsbCount('r.high')], ['if', ['r.hiCount', ['add', 1]], 0]] },
  { reg: 'loCount', set: ['f.value', ['lt', lsbCount('r.low')], ['if', ['r.loCount', ['add', 1]], 0]] },
  { if: ['r.hiCount', ['ge', FAULTS]], then: [{ reg: 'fh', set: 1 }, { if: LATCHED, else: [{ reg: 'fl', set: 0 }] }] },
  { if: ['r.loCount', ['ge', FAULTS]], then: [{ reg: 'fl', set: 1 }, { if: LATCHED, else: [{ reg: 'fh', set: 0 }] }] },
  { if: ['r.config', ['and', 0x0800], ['eq', 0], ['if', ['f.e', ['le', 5]], false], ['if', ['r.ctWarned', ['eq', 0]], false]], then: [
    { reg: 'ctWarned', set: 1 },
    { unmodeled: '100-ms conversion at range <= 0101b: the datasheet\'s reduced effective resolution (up to three bits) is not modeled' }] },
  { if: [MODE, ['eq', 1]], then: [{ reg: 'config', set: ['r.config', ['andNot', 0x0600]] }] },
];
const CONFIG_READ = ['r.config', ['andNot', 0x01e0], ['or', ['r.ovf', ['shl', 8]]], ['or', ['r.crf', ['shl', 7]]], ['or', ['r.fh', ['shl', 6]]], ['or', ['r.fl', ['shl', 5]]]];

function family({ type, title, chips, datasheet, lsb, unit, quantity, max, deviceId }) {
  const q = quantity.name;
  return {
    type, title, chips, datasheet,
    address: { default: 0x44, allowed: [0x44, 0x45, 0x46, 0x47], hint: '0x44 (ADDR GND) | 0x45 (VDD) | 0x46 (SDA) | 0x47 (SCL)' },
    quantities: { [q]: { min: 0, max, default: quantity.default, unit, description: quantity.description } },
    registers: {
      result: { reset: 0 }, config: { reset: 0xc810 }, low: { reset: 0x0000 }, high: { reset: 0xbfff }, manufacturer: { reset: 0x5449 },
      ...(deviceId ? { device: { reset: deviceId } } : {}),
      ovf: { reset: 0 }, crf: { reset: 0 }, fh: { reset: 0 }, fl: { reset: 0 }, hiCount: { reset: 0 }, loCount: { reset: 0 }, ctWarned: { reset: 0 },
    },
    measurements: {
      /* 自动量程的第一次：10 ms 量程评估 + 积分 + 3 ms */
      first: { timeUs: [AUTO, ['if', 10000, 0], ['add', IT_US], ['add', 3000]], sample: 'end', fields: FIELDS(q, lsb) },
      next: { timeUs: [IT_US, ['add', 3000]], sample: 'end', fields: FIELDS(q, lsb) },
    },
    programs: {
      start: { start: 'adc', measure: 'first', repeat: 'once', done: DONE, then: [{ if: [MODE, ['ge', 2]], then: [{ program: 'run' }] }] },
      run: { start: 'adc', measure: 'next', repeat: 'continuous', done: DONE },
    },
    protocol: 'register',
    pointer: { bytes: 1, increment: 'none' },
    map: [
      { at: 0x00, register: 'result', bytes: 2, access: 'r' },
      {
        at: 0x01, register: 'config', bytes: 2, writable: 0xfe1f, read: CONFIG_READ,
        /* 读配置：CRF 清 0，锁存模式下 FH/FL 清 0 */
        onRead: [{ reg: 'crf', set: 0 }, { if: LATCHED, then: [{ reg: 'fh', set: 0 }, { reg: 'fl', set: 0 }] }],
        onWrite: [
          { stop: 'adc' },
          { reg: 'hiCount', set: 0 }, { reg: 'loCount', set: 0 }, { reg: 'ctWarned', set: 0 },
          { if: [RN, ['gt', 12]], then: [{ unmodeled: 'RN[3:0] 1101b..1111b are reserved' }] },
          { if: [MODE, ['ne', 0], ['if', [RN, ['le', 12]], false]], then: [
            { reg: 'crf', set: 0 },
            { if: LATCHED, then: [{ reg: 'fh', set: 0 }, { reg: 'fl', set: 0 }] },
            { program: 'start' },
          ] },
        ],
      },
      { at: 0x02, register: 'low', bytes: 2, onWrite: [{ if: ['r.low', ['shr', 14], ['eq', 3]], then: [{ unmodeled: 'end-of-conversion mode (LE[3:2] = 11b) is not modeled' }] }] },
      { at: 0x03, register: 'high', bytes: 2 },
      { at: 0x7e, register: 'manufacturer', bytes: 2, access: 'r' },
      ...(deviceId ? [{ at: 0x7f, register: 'device', bytes: 2, access: 'r' }] : []),
    ],
    state: {
      [q]: `q.${q}`, raw: 'r.result', config: CONFIG_READ, auto: AUTO, mode: MODE, converting: 'run.adc',
      exponent: ['r.result', ['shr', 12]], mantissa: ['r.result', ['and', 0x0fff]],
      measurements: 'c.measurements', writes: 'c.writes', unmodeled: 'c.unmodeled',
    },
  };
}

const SECTIONS = ['Table 1 (I2C address by ADDR pin)', '7.5.1 (writing and reading)', 'Table 6 (register map)', 'Tables 7–8 and Equations 1–3 (result: exponent, mantissa, LSB)',
  'Table 10 (configuration: RN, CT, M, OVF, CRF, FH, FL, L, POL, ME, FC; reset C810h)', '7.4.1 (automatic full-scale setting mode, 10-ms range assessment)',
  '7.4.2 and Tables 2–3 (latched / transparent comparison flags)', 'Table 11 (low limit reset 0000h), high limit reset BFFFh', 'Electrical Characteristics note 5 (conversion time = integration time + 3 ms)'];

export const opt3001 = family({
  type: 'opt3001', title: 'TI OPT3001 / OPT3004 ambient light sensor (I2C)', chips: ['OPT3001', 'OPT3004'],
  datasheet: [
    { name: 'TI OPT3001 Ambient Light Sensor (ALS)', version: 'SBOS681C, revised November 2017', url: 'https://www.ti.com/lit/ds/symlink/opt3001.pdf',
      sections: [...SECTIONS, 'Manufacturer ID 5449h, Device ID 3001h (7.6.1.1.5–6)'] },
    { name: 'TI OPT3004 Digital Ambient Light Sensor (ALS) With High-Precision Human-Eye Response', version: 'SBOS929A, revised December 2021', url: 'https://www.ti.com/lit/ds/symlink/opt3004.pdf',
      sections: ['8.6 register map identical to OPT3001 (Table 8-8 full-scale ranges, configuration reset C810h, Device ID 3001h)', '8.4.1 (10-ms range assessment)', 'Electrical Characteristics note 5'] },
  ],
  lsb: 0.01, unit: 'lx', max: 200000, deviceId: 0x3001,
  quantity: { name: 'lux', default: 100, description: 'Illuminance at the sensor (lux; above 83865.6 lx the result saturates with OVF).' },
});

export const opt3002 = family({
  type: 'opt3002', title: 'TI OPT3002 light-to-digital (optical power) sensor (I2C)', chips: ['OPT3002'],
  datasheet: [{ name: 'TI OPT3002 Light-to-Digital Sensor', version: 'SBOS745A, revised June 2016', url: 'https://www.ti.com/lit/ds/symlink/opt3002.pdf',
    sections: [...SECTIONS.map((s) => s.replace('Tables 7–8 and Equations 1–3 (result: exponent, mantissa, LSB)', 'Tables 7–8 and Equations 1–2 (optical power = 2^E × R × 1.2 nW/cm² at 505 nm)')), 'Manufacturer ID 5449h (7.6.1.1.5; no device ID register)'] }],
  lsb: 1.2, unit: 'nW/cm²', max: 20000000, deviceId: null,
  quantity: { name: 'irradiance', default: 10000, description: 'Optical power density at 505 nm equivalent (nW/cm²; other wavelengths scale by the spectral response, not modeled).' },
});
