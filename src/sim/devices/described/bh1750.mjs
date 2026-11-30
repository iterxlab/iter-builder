/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 bh1750 描述文件（ROHM BH1750FVI 环境光传感器，I2C），由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的一字节操作码示例；依据 ROHM BH1750FVI Technical Note（No.10046ECT01，Rev.C 2010.04）的指令集、测量模式、读写格式与“光学窗口补偿”各节：
 *        上电（异步复位）后掉电、数据寄存器 0、MTreg 69；一个写事务只受理一个操作码：0x00 掉电、0x01 上电待命、0x07 清数据寄存器（掉电时不受理），
 *        0x1x 连续、0x2x 单次测量，低位 0/1/3 选 H/H2/L（掉电时可直接下测量命令），01000_MT[7:5] 与 011_MT[4:0] 分两次改 MTreg。
 *        读事务先高后低两个字节，测量途中与掉电后都读回上一次结果；单次测量结束自动掉电；连续测量首个结果在一个测量时间后出现，之后每个测量时间更新。
 *        测量是积分：计数 = 窗口内照度均值 × S/A（典型 1.2）× MTreg/69，H2 再 ×2（每计数 0.5 lx），向下取整；L 的 4 lx 分辨率按 H 的“1 lx = 1 计数”类推为 4 计数一级，满量程钳在 65535（超量程饱和）。
 *        测量时间典型 H/H2 120 ms、L 16 ms，随 MTreg/69 等比伸缩。开始测量时取当时的 MTreg 并钳进手册可调范围 31..254，作为本窗口的时间与灵敏度
 *        （寄存器照写不改；手册没有定义范围外的值，钳位也让分两次写入途中出现的 0 这类中间值不会产生零长窗口）。set 改照度。
 *        手册没有写的行为按最少假设处理并记在 state：测量途中下 0x01 回到待命，其余操作码与同一事务里的后续字节一律不受理（计入 ignored，照常应答），读满两字节后再读得 0xFF。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* 窗口开始时捕获的 MTreg：钳进手册可调范围；测量时间按它等比伸缩 */
const CAPTURE = { mt: ['r.mtreg', ['clamp', 31, 254]] };
const H_TIME = [120000, ['mul', 'w.mt'], ['div', 69]];
const L_TIME = [16000, ['mul', 'w.mt'], ['div', 69]];
/* 测完写数据寄存器；单次测量之后自动掉电 */
const DONE = [{ reg: 'data', set: 'f.counts' }];
const POWER_DOWN = [{ reg: 'down', set: 1 }];

export default {
  type: 'bh1750',
  title: 'ROHM BH1750FVI ambient light sensor (I2C)',
  chips: ['BH1750FVI', 'BH1750FVI-TR'],
  datasheet: [{
    name: 'ROHM BH1750FVI Technical Note', version: 'No.10046ECT01 Rev.C, 2010.04',
    sections: ['Instruction Set Architecture', 'Measurement mode explanation', 'Write / read format', 'Adjust measurement result for influence of optical window (MTreg)', 'Electrical characteristics (S/A, measurement time)', 'Ordering information (BH1750FVI-TR: WSOF6I, embossed tape and reel)'],
  }],
  address: { default: 0x23, allowed: [0x23, 0x5c], hint: '0x23 (ADDR low) | 0x5c (ADDR high)' },
  quantities: { lux: { min: 0, max: 1000000, default: 100, unit: 'lx', description: 'Illuminance at the sensor.' } },
  params: { accuracy: { min: 0.96, max: 1.44, default: 1.2 } },
  registers: { data: { reset: 0 }, mtreg: { reset: 69 }, down: { reset: 1 }, continuous: { reset: 0 } },
  labels: { mode: null },
  /* 计数 = 均值照度 × S/A × MTreg × 每 lx 计数 / 69 / 量化步长，向下取整（积分换算可能落在 119.99999… 这类浮点边上，取整前加 1e-6 余量）再乘回步长，钳在 0..65535 */
  measurements: {
    H: {
      timeUs: H_TIME, sample: 'mean', capture: CAPTURE,
      fields: { counts: ['q.lux', ['mul', 'p.accuracy'], ['mul', 'w.mt'], ['mul', 1], ['div', 69], ['div', 1], ['add', 1e-6], ['floor'], ['mul', 1], ['max', 0], ['min', 65535]] },
    },
    H2: {
      timeUs: H_TIME, sample: 'mean', capture: CAPTURE,
      fields: { counts: ['q.lux', ['mul', 'p.accuracy'], ['mul', 'w.mt'], ['mul', 2], ['div', 69], ['div', 1], ['add', 1e-6], ['floor'], ['mul', 1], ['max', 0], ['min', 65535]] },
    },
    L: {
      timeUs: L_TIME, sample: 'mean', capture: CAPTURE,
      fields: { counts: ['q.lux', ['mul', 'p.accuracy'], ['mul', 'w.mt'], ['mul', 1], ['div', 69], ['div', 4], ['add', 1e-6], ['floor'], ['mul', 4], ['max', 0], ['min', 65535]] },
    },
  },
  frames: {
    /* 读事务开始时锁存数据寄存器，先高后低；读满两字节算一次读取 */
    data: {
      fields: [{ name: 'raw', value: 'r.data', bytes: 2 }],
      event: { kind: 'read', at: 'complete', data: { lux: 'q.lux', raw: 'f.raw', mode: 'l.mode', mtreg: 'r.mtreg', reads: 'c.reads' } },
    },
  },
  protocol: 'command',
  command: { bytes: 1 },
  read: { idle: 'data' },
  commands: [
    { code: 0x00, do: [{ stop: 'meter' }, { reg: 'down', set: 1 }] },
    { code: 0x01, do: [{ stop: 'meter' }, { reg: 'down', set: 0 }] },
    { code: 0x07, do: [{ if: 'r.down', then: [{ refuse: true }], else: [{ reg: 'data', set: 0 }] }] },
    { code: 0x10, do: [{ reg: 'continuous', set: 1 }, { start: 'meter', measure: 'H', repeat: 'continuous', onStart: [{ reg: 'down', set: 0 }, { label: { mode: 'H' } }], done: DONE }] },
    { code: 0x11, do: [{ reg: 'continuous', set: 1 }, { start: 'meter', measure: 'H2', repeat: 'continuous', onStart: [{ reg: 'down', set: 0 }, { label: { mode: 'H2' } }], done: DONE }] },
    { code: 0x13, do: [{ reg: 'continuous', set: 1 }, { start: 'meter', measure: 'L', repeat: 'continuous', onStart: [{ reg: 'down', set: 0 }, { label: { mode: 'L' } }], done: DONE }] },
    { code: 0x20, do: [{ reg: 'continuous', set: 0 }, { start: 'meter', measure: 'H', repeat: 'once', onStart: [{ reg: 'down', set: 0 }, { label: { mode: 'H' } }], done: DONE, then: POWER_DOWN }] },
    { code: 0x21, do: [{ reg: 'continuous', set: 0 }, { start: 'meter', measure: 'H2', repeat: 'once', onStart: [{ reg: 'down', set: 0 }, { label: { mode: 'H2' } }], done: DONE, then: POWER_DOWN }] },
    { code: 0x23, do: [{ reg: 'continuous', set: 0 }, { start: 'meter', measure: 'L', repeat: 'once', onStart: [{ reg: 'down', set: 0 }, { label: { mode: 'L' } }], done: DONE, then: POWER_DOWN }] },
    /* MTreg 高 3 位：01000_MT[7:5]；低 5 位：011_MT[4:0] */
    { mask: 0xf8, match: 0x40, do: [{ reg: 'mtreg', set: ['r.mtreg', ['andNot', 0xe0], ['or', ['cmd', ['shl', 5], ['and', 0xe0]]]] }] },
    { mask: 0xe0, match: 0x60, do: [{ reg: 'mtreg', set: ['r.mtreg', ['andNot', 0x1f], ['or', ['cmd', ['shl', 0], ['and', 0x1f]]]] }] },
  ],
  state: {
    lux: 'q.lux', raw: 'r.data', poweredDown: ['r.down', ['bool']], measuring: 'run.meter', mode: 'l.mode',
    continuous: ['r.continuous', ['bool']], mtreg: 'r.mtreg', measurements: 'c.measurements', reads: 'c.reads', ignored: 'c.ignored',
  },
};
