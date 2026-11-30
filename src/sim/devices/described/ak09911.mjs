/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 ak09911 描述文件（AKM AK09911/AK09911C 三轴电子罗盘，I2C），由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的寄存器指针型磁力计；依据 AKM《AK09911 3-axis Electronic Compass》MS1526-E-01（2014-07）：
 *        地址 0001 10 CAD → 0x0C / 0x0D（表 7.1）；WIA1 = 48H、WIA2 = 05H（8.3.1 节）；INFO1/INFO2 是 AKM 器件信息（8.3.2 节，值未公开，按 0）；
 *        ST1（10H）：DRDY bit0、DOR bit1，读任一测量数据寄存器（HXL..TMPS）或 ST2 即清零（8.3.3 节）；HXL..HZH（11H..16H）小端补码，范围 −8190..8190，
 *        0.6 µT/LSB（表 8.3、5.3.3 节）；TMPS（17H）是读 0 的哑寄存器；ST2（18H）HOFL bit3（8.3.6 节）；CNTL1（30H）哑寄存器；CNTL2（31H）MODE[4:0]；
 *        CNTL3（32H）SRST 置 1 复位全部寄存器并自动清零（8.3.9 节）；ASAX/Y/Z（60H..62H）灵敏度调整值，只在熔丝 ROM 访问模式可读（8.1 节）。
 *        自增（8.1 节）：00H→01H→02H→03H→10H→…→18H→00H，30H..32H 回到 30H，60H..62H 回到 60H。
 *        模式（6.3 节、8.3.8 节）：00000 掉电、00001 单次（测一次后自动回到掉电，MODE 读回 00000，DRDY 置 1，6.4.2 节）、
 *        00010/00100/00110/01000 连续 1..4（10/20/50/100 Hz）、10000 自检、11111 熔丝 ROM 访问；从非掉电模式直接换到另一模式是手册禁止的，其他码也禁止。
 *        单次测量时间典型 7.2 ms（5.3.3 节 TSM）。连续模式的读保护（6.4.3 节）：读任一数据寄存器即“开始读数”，读 ST2 即“读完”，
 *        读数期间新测量不写入数据寄存器、该组被跳过并置 DOR；上一组没读又来新一组也置 DOR（数据更新）；DOR 在下次开始读数时清零。
 *        溢出（6.4.3.7 节）：|X|+|Y|+|Z| ≥ 4912 µT 时 HOFL = 1、数据不正确，下次测量开始回 0。
 *        灵敏度调整（8.3.11 节）：Hadj = H × (ASA/128 + 1)；本模型按场景磁场反解 H = round(B / 0.6 µT / (ASA/128 + 1))，钳进 ±8190。
 *        数据手册没写的按最少假设：INFO1/INFO2 读 0；ASA 是参数（出厂各片不同，默认 128 = 调整系数 1.5 是任意取值，宿主可设）；连续模式第一组数据在 TSM 后、之后按周期；
 *        HOFL 时数据寄存器给钳位后的码（手册只说“不正确”）。
 *        不建模：自检模式的内部磁源（只给判定范围，没给生成的磁场值）→ 设自检计 unmodeled 且不出数；禁止的模式切换与禁止码 → 计 unmodeled、不执行；
 *        非熔丝模式读 ASA（手册说读数不正确）→ 计 unmodeled；掉电后 Twat 100 µs 的等待；TS1（33H，禁止访问）不在表里（访问计 unmodeled）；Hs 模式 HSM 位。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const MODE = ['r.active', ['and', 0x1f]];
const code = (q, asa) => [q, ['div', 0.6], ['div', [`p.${asa}`, ['div', 128], ['add', 1]]], ['round'], ['clamp', -8190, 8190]];
const FIELDS = { x: code('q.x', 'asax'), y: code('q.y', 'asay'), z: code('q.z', 'asaz') };
const OVERFLOW = ['q.x', ['abs'], ['add', ['q.y', ['abs']]], ['add', ['q.z', ['abs']]], ['ge', 4912]];
/* 一组测量结束：读数期间跳过（DOR）；否则写入，上一组没读则 DOR；HOFL 按本组 */
const SAMPLE = [
  { if: 'r.reading', then: [{ reg: 'dor', set: 1 }], else: [
    { if: 'r.drdy', then: [{ reg: 'dor', set: 1 }] },
    { reg: 'hx', set: ['f.x', ['twos', 16]] }, { reg: 'hy', set: ['f.y', ['twos', 16]] }, { reg: 'hz', set: ['f.z', ['twos', 16]] },
    { reg: 'hofl', set: [OVERFLOW, ['if', 1, 0]] },
    { reg: 'drdy', set: 1 },
  ] },
];
const START_READ = [{ reg: 'reading', set: 1 }, { reg: 'drdy', set: 0 }, { reg: 'dor', set: 0 }];
const lo = (reg) => ({ register: reg, access: 'r', read: [`r.${reg}`, ['and', 0xff]], onRead: START_READ });
const hi = (reg) => ({ register: reg, access: 'r', read: [`r.${reg}`, ['shr', 8], ['and', 0xff]], onRead: START_READ });
const PERIOD = [MODE, ['table', { lit: [0, 0, 100000, 0, 50000, 0, 20000, 0, 10000] }]];
const CONTINUOUS = [MODE, ['eq', 2], ['or', [MODE, ['eq', 4]]], ['or', [MODE, ['eq', 6]]], ['or', [MODE, ['eq', 8]]]];
const notFuse = (asa) => ({ register: asa, access: 'r', onRead: [{ if: [MODE, ['ne', 0x1f]], then: [{ unmodeled: 'ASA read outside Fuse ROM access mode (datasheet: read data is not correct)' }] }] });

export default {
  type: 'ak09911',
  title: 'AKM AK09911 3-axis electronic compass (I2C)',
  chips: ['AK09911', 'AK09911C'],
  datasheet: [{
    name: 'AKM AK09911 3-axis Electronic Compass', version: 'MS1526-E-01, July 2014', url: 'https://in.rxelectronics.com/datasheet/b7/AK09911C.pdf',
    sections: ['5.3.3 (sensitivity 0.6 uT/LSB, TSM 7.2 ms typ)', '6.2 (reset functions)', '6.3 and Figure 6.1 (operation modes)', '6.4.2 (single measurement)', '6.4.3 (continuous mode, read protection, data skip, DOR)',
      '6.4.3.7 (overflow |X|+|Y|+|Z| < 4912 uT)', '7.1.4 and Table 7.1 (slave address)', '8.1 and Table 8.1 (register table, auto increment)', '8.3.1-8.3.11 (register descriptions, Hadj = H x (ASA/128 + 1))'],
  }],
  address: { default: 0x0c, allowed: [0x0c, 0x0d], hint: '0x0c (CAD VSS) | 0x0d (CAD VDD)' },
  quantities: {
    x: { min: -4912, max: 4912, default: 20, unit: 'µT', description: 'Magnetic flux density along X.' },
    y: { min: -4912, max: 4912, default: 0, unit: 'µT', description: 'Magnetic flux density along Y.' },
    z: { min: -4912, max: 4912, default: -40, unit: 'µT', description: 'Magnetic flux density along Z.' },
  },
  params: { asax: { min: 0, max: 255, default: 128 }, asay: { min: 0, max: 255, default: 128 }, asaz: { min: 0, max: 255, default: 128 } },
  registers: {
    wia1: { reset: 0x48 }, wia2: { reset: 0x05 }, info1: { reset: 0 }, info2: { reset: 0 },
    drdy: { reset: 0 }, dor: { reset: 0 }, reading: { reset: 0 }, hx: { reset: 0 }, hy: { reset: 0 }, hz: { reset: 0 }, tmps: { reset: 0 }, hofl: { reset: 0 },
    cntl1: { reset: 0 }, cntl2: { reset: 0 }, active: { reset: 0 }, cntl3: { reset: 0 }, asax: { reset: 0 }, asay: { reset: 0 }, asaz: { reset: 0 },
  },
  measurements: {
    tsm: { timeUs: 7200, sample: 'end', fields: FIELDS },
    period: { timeUs: PERIOD, sample: 'end', fields: FIELDS },
  },
  programs: {
    single: { start: 'mag', measure: 'tsm', repeat: 'once', labels: { mode: 'single' }, done: [...SAMPLE, { reg: 'active', set: 0 }] },
    first: { start: 'mag', measure: 'tsm', repeat: 'once', labels: { mode: 'continuous' }, done: SAMPLE, then: [{ program: 'cont' }] },
    cont: { start: 'mag', measure: 'period', repeat: 'continuous', labels: { mode: 'continuous' }, done: SAMPLE },
  },
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next' },
  map: [
    { at: 0x00, register: 'wia1', access: 'r' }, { at: 0x01, register: 'wia2', access: 'r' },
    { at: 0x02, register: 'info1', access: 'r' }, { at: 0x03, register: 'info2', access: 'r', next: 0x10 },
    { at: 0x10, register: 'drdy', access: 'r', read: ['r.drdy', ['or', ['r.dor', ['shl', 1]]]] },
    { at: 0x11, ...lo('hx') }, { at: 0x12, ...hi('hx') }, { at: 0x13, ...lo('hy') }, { at: 0x14, ...hi('hy') }, { at: 0x15, ...lo('hz') }, { at: 0x16, ...hi('hz') },
    { at: 0x17, register: 'tmps', access: 'r', onRead: START_READ },
    { at: 0x18, register: 'hofl', access: 'r', read: ['r.hofl', ['shl', 3]], onRead: [{ reg: 'reading', set: 0 }, { reg: 'drdy', set: 0 }, { reg: 'dor', set: 0 }], next: 0x00 },
    { at: 0x30, register: 'cntl1' },
    {
      /* active = 实际所处模式（CNTL2 读回它）；cntl2 只是最近写入的原值。非掉电时只允许写掉电（6.3 节），其余写入是手册禁止的：计 unmodeled、不切换 */
      at: 0x31, register: 'cntl2', writable: 0x1f, read: 'r.active',
      onWrite: [{
        if: ['r.active', ['ne', 0], ['and', ['v', ['and', 0x1f], ['ne', 0]]]],
        then: [{ unmodeled: 'mode change without passing through Power-down mode (prohibited)' }],
        else: [
          { reg: 'active', set: ['v', ['and', 0x1f]] },
          { stop: 'mag' },
          { if: [MODE, ['eq', 1]], then: [{ program: 'single' }] },
          { if: CONTINUOUS, then: [{ program: 'first' }] },
          { if: [MODE, ['eq', 0x10]], then: [{ unmodeled: 'self-test mode: the internal magnetic source value is not given by the datasheet' }, { reg: 'active', set: 0 }] },
          { if: [MODE, ['ne', 0], ['and', [MODE, ['ne', 1]]], ['and', [CONTINUOUS, ['not']]], ['and', [MODE, ['ne', 0x10]]], ['and', [MODE, ['ne', 0x1f]]]],
            then: [{ unmodeled: 'prohibited MODE code' }, { reg: 'active', set: 0 }] },
        ],
      }],
    },
    { at: 0x32, register: 'cntl3', writable: 0x01, onWrite: [{ if: ['v', ['and', 1]], then: [{ stop: 'mag' }, { reset: true }] }], next: 0x30 },
    { at: 0x60, register: 'asax', read: 'p.asax', ...notFuse('asax') }, { at: 0x61, register: 'asay', read: 'p.asay', ...notFuse('asay') },
    { at: 0x62, register: 'asaz', read: 'p.asaz', ...notFuse('asaz'), next: 0x60 },
  ],
  state: {
    x: 'q.x', y: 'q.y', z: 'q.z', dataX: ['r.hx', ['signed', 16]], dataY: ['r.hy', ['signed', 16]], dataZ: ['r.hz', ['signed', 16]],
    mode: ['r.active', ['add', 0]], drdy: ['r.drdy', ['bool']], dor: ['r.dor', ['bool']], overflow: ['r.hofl', ['bool']], reading: ['r.reading', ['bool']],
    measurements: 'c.measurements', ignored: 'c.ignored', unmodeled: 'c.unmodeled',
  },
};
