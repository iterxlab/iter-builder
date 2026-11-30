/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 veml7700 描述文件（Vishay VEML7700 环境光传感器，I2C），由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的“命令码 = 16 位寄存器、低字节在前”型光照传感器；依据 Vishay《VEML7700 High Accuracy Ambient Light Sensor With I2C Interface》
 *        Document Number 84286 Rev. 1.8（2024-11-28）与应用笔记《Designing the VEML7700 Into an Application》Document Number 84323（Revision 06-Mar-2025）：
 *        固定地址 0x10（Device Address 节）；写 = 命令码 + 数据低字节 + 高字节，读 = 命令码 + 重复起始 + 低字节 + 高字节（图 9）；命令码 00h..06h 可访问、03h 是省电模式（Register Addresses 节、Command Register Format 表）。
 *        ALS_CONF_0（表 1）：bit12..11 ALS_GAIN（00 ×1、01 ×2、10 ×1/8、11 ×1/4），bit9..6 ALS_IT（1100 25 ms、1000 50 ms、0000 100 ms、0001 200 ms、0010 400 ms、0011 800 ms），
 *        bit5..4 ALS_PERS，bit1 ALS_INT_EN，bit0 ALS_SD（1 关断），保留位写 0；上电默认 01h = 关断（Command Register Format 表注）。
 *        PSM（表 4）：bit2..1 模式 1..4、bit0 PSM_EN；刷新时间 = ALS_IT + 模式等待（Refresh Time 表：100 ms 时 600/1100/2100/4100 ms，即等待 500/1000/2000/4000 ms）。
 *        ALS（04h，表 5）16 位输出；ID（07h，表 8）低字节 81h、高字节 C4h（从地址选项 0x20，即 7 位 0x10）。
 *        换算（应用笔记 Resolution and Maximum Detection Range 表）：分辨率 = 0.0042 lx/ct × (800 ms / ALS_IT) × (2 / 增益)，码 = round(lux / 分辨率)，16 位饱和；
 *        开启（SD 1→0）后等 2.5 ms 再开始第一次测量（应用笔记 Command Register 节），之后每个刷新周期出一个结果；关断时保留最后一次数据，唤醒后由新测量刷新（Auto-Memorization 节）。
 *        物理量 lux 是传感器线性响应对应的照度：应用笔记写明 0.0042 lx..约 1000 lx 严格线性，更高照度要按其修正多项式换算真实照度——这里不反解修正多项式，
 *        lux > 1000 时计 unmodeled（set 或上电时各计一次）。
 *        数据手册没写的按最少假设：阈值、PSM、ALS 数据寄存器上电为 0；中断没开时 ALS_INT（06h，表 7）不置标志、读 0；改增益/积分时间从下一次测量起生效；码值四舍五入。
 *        不建模（计 unmodeled）：ALS_INT_EN = 1 的阈值中断（数据手册只给标志位含义，没有持续次数与清除规则）、WHITE 通道（05h，手册没有换算，读出计 unmodeled）、
 *        表外的 ALS_IT 码；表外命令码（08h 起）读写计 unmodeled。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const GAIN = ['r.conf', ['shr', 11], ['and', 3], ['table', { lit: [1, 2, 0.125, 0.25] }]];
/* ALS_IT 码 → ms；表外码为 0（不在表 1 里） */
const IT_MS = ['r.conf', ['shr', 6], ['and', 15], ['table', { lit: [100, 200, 400, 800, 0, 0, 0, 0, 50, 0, 0, 0, 25, 0, 0, 0] }]];
const IT_VALID = [IT_MS, ['gt', 0]];
const RESOLUTION = [0.0042, ['mul', [800, ['div', IT_MS]]], ['mul', [2, ['div', GAIN]]]];
const COUNTS = ['q.lux', ['div', RESOLUTION], ['round'], ['clamp', 0, 65535]];
const PSM_WAIT = ['r.psm', ['and', 1], ['eq', 1], ['if', ['r.psm', ['shr', 1], ['and', 3], ['table', { lit: [500000, 1000000, 2000000, 4000000] }]], 0]];
const SHUT = ['r.conf', ['and', 1], ['eq', 1]];
const NONLINEAR = { if: ['q.lux', ['gt', 1000]], then: [{ unmodeled: 'illuminance above 1000 lx: the app-note non-linear correction is not modeled (counts follow the linear resolution)' }] };

export default {
  type: 'veml7700',
  title: 'Vishay VEML7700 ambient light sensor (I2C)',
  chips: ['VEML7700'],
  datasheet: [{
    name: 'Vishay VEML7700 High Accuracy Ambient Light Sensor With I2C Interface', version: 'Document Number 84286 Rev. 1.8 (28-Nov-2024)',
    url: 'https://www.vishay.com/docs/84286/veml7700.pdf',
    sections: ['Fig. 9 (send/receive byte protocol, LSB first)', 'Register Addresses / Device Address (0x10)', 'Command Register Format (00h default 01 = shut down)',
      'Table 1 (ALS_CONF_0: gain, integration time, INT_EN, SD)', 'Table 4 (PSM)', 'Table 5 (ALS output)', 'Table 8 (ID: C4h 81h)', 'Refresh Time, IDD and Resolution Relation'],
  }, {
    name: 'Vishay Designing the VEML7700 Into an Application (application note)', version: 'Document Number 84323, Revision 06-Mar-2025',
    url: 'https://www.vishay.com/docs/84323/designingveml7700.pdf',
    sections: ['Command Register (2.5 ms wait after power-on)', 'Resolution and Maximum Detection Range (lx/ct per gain and IT)', 'Read-out of ALS Measurement Results (auto-memorization)',
      'Application-Dependent Lux Calculation (linear to about 1000 lx; correction formula above)'],
  }],
  address: { default: 0x10, allowed: [0x10], hint: '0x10 (fixed)' },
  quantities: { lux: { min: 0, max: 140000, default: 100, unit: 'lx', description: 'Illuminance as the sensor\'s linear response (linear up to about 1000 lx per the app note).' } },
  registers: { conf: { reset: 0x0001 }, wh: { reset: 0 }, wl: { reset: 0 }, psm: { reset: 0 }, als: { reset: 0 }, intStatus: { reset: 0 }, id: { reset: 0xc481 } },
  measurements: {
    first: { timeUs: [2500, ['add', [IT_MS, ['mul', 1000]]]], sample: 'end', fields: { als: COUNTS } },
    next: { timeUs: [IT_MS, ['mul', 1000], ['add', PSM_WAIT]], sample: 'end', fields: { als: COUNTS } },
  },
  programs: {
    wake: { start: 'als', measure: 'first', repeat: 'once', done: [{ reg: 'als', set: 'f.als' }], then: [{ program: 'run' }] },
    run: { start: 'als', measure: 'next', repeat: 'continuous', done: [{ reg: 'als', set: 'f.als' }] },
  },
  powerUp: [NONLINEAR],
  onSet: [NONLINEAR],
  protocol: 'register',
  pointer: { bytes: 1, increment: 'none' },
  map: [
    {
      at: 0x00, register: 'conf', bytes: 2, order: 'le', writable: 0x1bf3,
      onWrite: [
        { if: IT_VALID, else: [{ stop: 'als' }, { unmodeled: 'ALS_IT code not in Table 1' }] },
        { if: [SHUT, ['not'], ['if', IT_VALID, false]], then: [{ if: 'run.als', else: [{ program: 'wake' }] }], else: [{ stop: 'als' }] },
        { if: ['r.conf', ['and', 2], ['ne', 0]], then: [{ unmodeled: 'ALS threshold interrupt (ALS_INT_EN = 1) is not modeled' }] },
      ],
    },
    { at: 0x01, register: 'wh', bytes: 2, order: 'le' },
    { at: 0x02, register: 'wl', bytes: 2, order: 'le' },
    { at: 0x03, register: 'psm', bytes: 2, order: 'le', writable: 0x0007 },
    { at: 0x04, register: 'als', bytes: 2, order: 'le', access: 'r' },
    { at: 0x06, register: 'intStatus', bytes: 2, order: 'le', access: 'r' },
    { at: 0x07, register: 'id', bytes: 2, order: 'le', access: 'r' },
  ],
  state: {
    lux: 'q.lux', raw: 'r.als', gain: GAIN, integrationMs: IT_MS, resolution: RESOLUTION, shutdown: SHUT, measuring: 'run.als',
    measurements: 'c.measurements', writes: 'c.writes', unmodeled: 'c.unmodeled',
  },
};
