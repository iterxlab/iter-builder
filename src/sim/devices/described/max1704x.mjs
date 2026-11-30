/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 max17043、max17044 两份描述文件（Maxim MAX17043 单节 / MAX17044 双节 ModelGauge 电量计，I2C），同一 family() 生成，
 *           由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的寄存器指针型电量计；依据 Maxim《MAX17043/MAX17044 1-Cell/2-Cell Fuel Gauge with ModelGauge and Low-Battery Alert》19-4811 Rev 7（1/17）：
 *        7 位地址固定 0110110 = 0x36（Slave Address 节）；16 位寄存器（表 1）：VCELL 02h、SOC 04h、MODE 06h（写）、VERSION 08h、CONFIG 0Ch（缺省 971Ch）、COMMAND FEh（写）；
 *        地址按字节自动递增，写必须两字节都到才生效、写只读地址被忽略、读过 FFh 给 FFh、保留地址读出未定义（Write/Read Data Protocol 节）。
 *        VCELL（图 3）：12 位放在 bit15..4，MAX17043 1.25 mV/LSB（0..5 V）、MAX17044 2.50 mV/LSB（0..10 V）；POR 后先对 125 ms 求平均，之后每 500 ms 一次，周期结束时装入（VCELL Register 节）。
 *        SOC（图 4）：高字节 1 %、低字节 1/256 %，超出寄存器范围钳位（SOC Register 节）；POR 后 250 ms 内第一次更新。
 *        CONFIG（图 5）：RCOMP 高字节；低字节 SLEEP(bit7)、X(bit6，不可写)、ALRT(bit5，IC 置位、软件清除)、ATHD(bit4..0，32 − ATHD %，缺省 1Ch = 4 %)。
 *        报警（ALERT Interrupt 节）：SOC 低于阈值时置 ALRT 并拉低 ALRT 脚，直到软件把 ALRT 写 0；低于阈值时清 ALRT 不会再报，SOC 须先回到阈值以上；上电第一次 SOC 就低于阈值也报。
 *        MODE 4000h 快速启动 = 像上电一样重新开始计算（Quick-Start 节）；COMMAND 0054h = 完全复位，像掉电一样（POR 节）。
 *        SLEEP 置 1 停止一切运算，清 0 后 VCELL 要 500 ms 才更新，运算从停下的地方继续（Sleep Mode 节）。
 *        物理量：cell 是 CELL 脚电压；soc 是 ModelGauge 算法给出的荷电状态——算法是 Maxim 的电池模型，手册不给公式，所以这里把它的输出当作场景量直接注入。
 *        数据手册没写的按最少假设：首个 SOC 取“250 ms 内”的上限 250 ms，之后每 500 ms 取一次当时的 soc（手册说“按应用条件不定间隔”，这里取与 VCELL 同样的周期）；
 *        报警比较用整个 SOC 寄存器（含小数）与阈值百分比；MODE/COMMAND 读出 FFh（只写）。
 *        不建模（计 unmodeled）：VERSION 的值（手册只说是“生产版本”，没有给值）；COMMAND 0054h 之后芯片不应答最后一个字节（引擎写字节总是应答）；
 *        POR 之前与 SLEEP 之后第一次转换之前读 VCELL/SOC（表 1 没有缺省值）；SLEEP = 1 时的快速启动；MODE/COMMAND 的保留值；SDA、SCL 同时拉低 2.5 s 进睡眠与 QSTRT 脚上升沿。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const ALERT_ARMED_SOC_BELOW = ['r.soc', ['div', 256], ['lt', [32, ['sub', ['r.config', ['and', 0x1f]]]]]];
/* SOC 更新：钳进 16 位；跌破阈值且已武装时置 ALRT；回到阈值以上重新武装 */
const SOC_UPDATE = [
  { reg: 'soc', set: 'f.soc' }, { reg: 'socValid', set: 1 },
  { if: ALERT_ARMED_SOC_BELOW, then: [{ if: 'r.armed', then: [{ reg: 'config', set: ['r.config', ['or', 0x20]] }, { reg: 'armed', set: 0 }] }], else: [{ reg: 'armed', set: 1 }] },
];
const SOC_CODE = ['q.soc', ['mul', 256], ['round'], ['clamp', 0, 65535]];
const SLEEP = ['r.config', ['and', 0x80], ['ne', 0]];
const START = [{ reg: 'vValid', set: 0 }, { reg: 'socValid', set: 0 }, { program: 'firstAverage' }, { program: 'firstSoc' }];
const undefinedUntil = (flag, what) => [{ if: [`r.${flag}`, ['eq', 0]], then: [{ unmodeled: `${what} read before its first update (Table 1 gives no default)` }] }];

function family({ type, chip, lsbMv, fullScale, cells }) {
  const vcell = ['q.cell', ['div', lsbMv / 1000], ['round'], ['clamp', 0, 4095], ['shl', 4]];
  const VCELL_DONE = [{ reg: 'vcell', set: 'f.vcell' }, { reg: 'vValid', set: 1 }];
  return {
    type,
    title: `Maxim ${chip} ${cells}-cell ModelGauge fuel gauge (I2C)`,
    chips: [chip],
    datasheet: [{
      name: 'Maxim MAX17043/MAX17044 1-Cell/2-Cell Fuel Gauge with ModelGauge and Low-Battery Alert', version: '19-4811 Rev 7 (1/17)',
      url: 'https://www.analog.com/media/en/technical-documentation/data-sheets/MAX17043-MAX17044.pdf',
      sections: ['Slave Address (0110110)', 'Table 1 (register summary, CONFIG default 971Ch)', 'VCELL Register and Figure 3 (12-bit, 1.25 mV / 2.50 mV, 125 ms then 500 ms)',
        'SOC Register and Figure 4 (1/256 %, first update within 250 ms, clamped)', 'CONFIG Register and Figure 5 (RCOMP, SLEEP, X, ALRT, ATHD)', 'ALERT Interrupt', 'Quick-Start and Table 2 (MODE 4000h)',
        'Power-On Reset (POR) and Table 3 (COMMAND 0054h, no ACK)', 'Sleep Mode', 'Write Data Protocol / Read Data Protocol (auto-increment, both bytes, FFh past FFh)'],
    }],
    address: { default: 0x36, allowed: [0x36], hint: '0x36 (fixed)' },
    quantities: {
      cell: { min: 0, max: fullScale, default: cells * 3.7, unit: 'V', description: `Voltage at the CELL pin (${cells}-cell pack).` },
      soc: { min: 0, max: 100, default: 50, unit: '%', description: 'State of charge as the ModelGauge algorithm reports it (the algorithm is not published; injected directly).' },
    },
    registers: {
      vcell: { reset: 0 }, soc: { reset: 0 }, config: { reset: 0x971c }, mode: { reset: 0 }, command: { reset: 0 }, version: { reset: 0 },
      /* 内部：VCELL / SOC 已有第一次结果；报警是否已武装（上电时武装，ALERT Interrupt 节） */
      vValid: { reset: 0 }, socValid: { reset: 0 }, armed: { reset: 1 },
    },
    measurements: {
      first: { timeUs: 125000, sample: 'mean', fields: { vcell } },
      period: { timeUs: 500000, sample: 'mean', fields: { vcell } },
      socFirst: { timeUs: 250000, sample: 'end', fields: { soc: SOC_CODE } },
      socNext: { timeUs: 500000, sample: 'end', fields: { soc: SOC_CODE } },
    },
    programs: {
      firstAverage: { start: 'adc', measure: 'first', repeat: 'once', done: VCELL_DONE, then: [{ program: 'average' }] },
      average: { start: 'adc', measure: 'period', repeat: 'continuous', done: VCELL_DONE },
      firstSoc: { start: 'gauge', measure: 'socFirst', repeat: 'once', done: SOC_UPDATE, then: [{ program: 'socEvery' }] },
      socEvery: { start: 'gauge', measure: 'socNext', repeat: 'continuous', done: SOC_UPDATE },
    },
    powerUp: START,
    pins: { alrt: { kind: 'digital', drive: ['r.config', ['and', 0x20], ['ne', 0], ['if', 0, null]] } },
    protocol: 'register',
    pointer: { bytes: 1, increment: 'next' },
    map: [
      { at: 0x02, register: 'vcell', bytes: 2, access: 'r', onRead: undefinedUntil('vValid', 'VCELL') },
      { at: 0x04, register: 'soc', bytes: 2, access: 'r', onRead: undefinedUntil('socValid', 'SOC') },
      {
        at: 0x06, register: 'mode', bytes: 2, access: 'w',
        onWrite: [{ if: ['v', ['eq', 0x4000]], then: [{ if: SLEEP, then: [{ unmodeled: 'quick-start while SLEEP = 1 (not described)' }], else: START }], else: [{ unmodeled: 'reserved MODE value (Table 2 lists 4000h only)' }] }],
      },
      { at: 0x08, register: 'version', bytes: 2, access: 'r', read: 0xffff, onRead: [{ unmodeled: 'VERSION value is not given in the datasheet' }] },
      {
        /* X（bit6）不可写；ALRT（bit5）只能被软件清 0 */
        at: 0x0c, register: 'config', bytes: 2, writable: 0xff9f,
        onWrite: [
          { reg: 'config', set: ['r.config', ['andNot', ['v', ['xor', 0xffff], ['and', 0x20]]]] },
          { if: SLEEP, then: [{ stop: 'adc' }, { stop: 'gauge' }], else: [{ if: 'run.adc', else: [{ program: 'average' }, { if: 'r.socValid', then: [{ program: 'socEvery' }], else: [{ program: 'firstSoc' }] }] }] },
        ],
      },
      {
        at: 0xfe, register: 'command', bytes: 2, access: 'w',
        onWrite: [{ if: ['v', ['eq', 0x0054]], then: [{ reset: true }, { unmodeled: 'POR command: the IC does not ACK the last byte (not modeled)' }, ...START], else: [{ unmodeled: 'reserved COMMAND value (Table 3 lists 0054h only)' }] }],
      },
    ],
    state: {
      cell: 'q.cell', soc: 'q.soc', vcell: 'r.vcell', socRegister: 'r.soc', config: 'r.config', sleeping: SLEEP, alert: ['r.config', ['and', 0x20], ['ne', 0]],
      measurements: 'c.measurements', writes: 'c.writes', ignored: 'c.ignored', unmodeled: 'c.unmodeled',
    },
  };
}

export const max17043 = family({ type: 'max17043', chip: 'MAX17043', lsbMv: 1.25, fullScale: 5, cells: 1 });
export const max17044 = family({ type: 'max17044', chip: 'MAX17044', lsbMv: 2.5, fullScale: 10, cells: 2 });
