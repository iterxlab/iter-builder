/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 lsm303dlhcAccel（加速度计，I2C 0x19）与 lsm303dlhcMag（磁力计，I2C 0x1E）两份描述文件（ST LSM303DLHC 组合器件），由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的 ST LSM303DLHC 电子罗盘组合器件（GY-511 等模块）；依据 ST《LSM303DLHC Ultra-compact high-performance e-compass module》DocID018771 Rev 2（2013-11）：
 *        器件内部两个独立 I2C 从机地址：线性加速度计固定 0x19（0011001b，§5.1.2），三轴磁力计固定 0x1E（0011110b，§5.1.3）。
 *        加速度计（lsm303dlhc-accel，0x19）：
 *          子地址 bit7 = 1 时多字节读写自动递增（与 l3g4200d 相同，用 0x80|地址 别名 + onPointer 标签 inc 表达）。
 *          CTRL_REG1_A(0x20) 复位 0x07（ODR = 0 掉电，XYZ 使能）；ODR 0001..0111 = 1/10/25/50/100/200/400 Hz，1000 = 低功耗 1620 Hz，1001 = 正常 1344 Hz / 低功耗 5376 Hz（表 20）。
 *          CTRL_REG4_A(0x23) 复位 0x00：BDU(bit7) 按轴对冻结、BLE(bit6)、FS<5:4> = ±2/4/8/16 g、HR(bit3)；灵敏度（表 3，12 位左对齐）1/2/4/12 mg/LSB（低功耗 8 位左对齐 16/32/64/192 mg/LSB）。
 *          OUT_X_L_A..OUT_Z_H_A(0x28..0x2D) 低字节在低地址，12 位（低功耗 8 位）补码左对齐在 16 位字中；STATUS_REG_A(0x27) 置 xDA/ZYXDA 与 xOR/ZYXOR，读高字节清该轴，三轴均读后清 ZYXDA/ZYXOR。
 *          WHO_AM_I_A(0x0F) 读 0x33（同源 LIS3DH 硅片实测值，供 Adafruit LSM303 Accel 兼容；Adafruit LSM303DLHC 与 Pololu LSM303 均用 CTRL_REG1_A 回读探测）。
 *        磁力计（lsm303dlhc-mag，0x1E）：
 *          无子地址 bit7 递增位，顺序读始终递增；读完 OUT_Y_L_M(0x08) 指针回绕至 OUT_X_H_M(0x03)，读完 IRC_REG_M(0x0C) 回绕至 CRA_REG_M(0x00)（§5.1.3，由 map.next 表达）。
 *          CRA_REG_M(0x00) 复位 0x10（TEMP_EN = 0，DO<4:2> = 100 即 15 Hz；表 72 ODR = 0.75/1.5/3.0/7.5/15/30/75/220 Hz）。
 *          CRB_REG_M(0x01) 复位 0x20（GN<7:5> = 001 即 ±1.3 G；表 75 灵敏度 XY = 1100/855/670/450/400/330/230 LSB/G，Z = 980/760/600/400/355/295/205 LSB/G）。
 *          MR_REG_M(0x02) 复位 0x03（睡眠；00 = 连续转换、01 = 单次转换完成后回到睡眠 0x03、10/11 = 睡眠）。
 *          OUT_X_H_M..OUT_Y_L_M(0x03..0x08) 按 X、Z、Y 顺序、大端 16 位补码，有效范围 −2048..2047，溢出编码 −4096（0xF000）；SR_REG_M(0x09) 含 LOCK(bit1) 与 DRDY(bit0)；
 *          IRA/IRB/IRC_REG_M(0x0A..0x0C) = 'H' '4' '3'（0x48, 0x34, 0x33）；WHO_AM_I_M(0x0F) = 0x3C（供 Pololu LSM303 自动识别 DLHC）。
 *        数据手册没写的按最少假设：加速度码 = round(g × 1000 / So) 钳进有效位补码后左对齐；磁力码 = round(Gauss × Gain) 超出 −2048..2047 写 0xF000；
 *        进入测量模式后首个样本在一个 ODR 周期（磁力计单次模式取 1/220 s ≈ 4545 µs）后产生；改量程/速率从下一个样本起生效。
 *        不建模（计 unmodeled）：加速度计 BLE = 1 大端、FIFO/高通滤波/自测/中断/单击引擎、表外 ODR 码；磁力计片内温度（手册未给零点，TEMP_EN = 1 计 unmodeled）、GN = 000 保留码。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const unmodeledIf = (cond, why) => [{ if: cond, then: [{ unmodeled: why }] }];

/* ============================= 加速度计（0x19） ============================= */
const A_ODR = ['r.ctrl1', ['shr', 4]];
const A_LPEN = ['r.ctrl1', ['and', 0x08], ['ne', 0]];
const A_AXES = ['r.ctrl1', ['and', 0x07]];
const A_FS = ['r.ctrl4', ['shr', 4], ['and', 3]];
const A_BDU = ['r.ctrl4', ['and', 0x80], ['ne', 0]];
/* 表 20 ODR（Hz）：0 = 掉电；1..7 相同；8 仅 LPen = 1 (1620 Hz)；9 = 1344 Hz (Normal) / 5376 Hz (LPen) */
const A_HZ_NORM = [0, 1, 10, 25, 50, 100, 200, 400, 0, 1344, 0, 0, 0, 0, 0, 0];
const A_HZ_LP = [0, 1, 10, 25, 50, 100, 200, 400, 1620, 5376, 0, 0, 0, 0, 0, 0];
const A_HZ = [A_LPEN, ['if', [A_ODR, ['table', { lit: A_HZ_LP }]], [A_ODR, ['table', { lit: A_HZ_NORM }]]]];
const A_ON = [A_HZ, ['gt', 0], ['if', [A_AXES, ['ne', 0]], false]];
const A_PERIOD = [1e6, ['div', [A_HZ, ['max', 1]]]];

/* 表 3 灵敏度（mg/LSB）：正常/高分辨率 12 位左对齐 1/2/4/12；低功耗 8 位左对齐 16/32/64/192 */
const A_SO = [A_LPEN, ['if', [A_FS, ['table', { lit: [16, 32, 64, 192] }]], [A_FS, ['table', { lit: [1, 2, 4, 12] }]]]];
const A_SHIFT = [A_LPEN, ['if', 8, 4]];
const A_MIN = [A_LPEN, ['if', -128, -2048]];
const A_MAX = [A_LPEN, ['if', 127, 2047]];

const accelCode = (q, bit) => [
  A_AXES, ['and', bit], ['ne', 0],
  ['if', [q, ['mul', 1000], ['div', A_SO], ['round'], ['clamp', A_MIN, A_MAX], ['twos', 16], ['shl', A_SHIFT], ['and', 0xffff]], 0],
];

const aStore = (reg, field) => ({ if: [A_BDU, ['if', [`r.half_${reg}`, ['ne', 0]], false]], else: [{ reg, set: field }] });
const A_SAMPLE = [
  aStore('ox', 'f.x'), aStore('oy', 'f.y'), aStore('oz', 'f.z'),
  { reg: 'status', set: ['r.status', ['and', 0x0f], ['shl', 4], ['or', [A_AXES, ['or', 0x08]]], ['or', ['r.status', ['and', 0xf0]]]] },
];

const aOut = (reg, at, mask) => [
  {
    at, register: reg, access: 'r', read: [`r.${reg}`, ['and', 0xff]],
    onRead: [{ reg: `half_${reg}`, set: [`r.half_${reg}`, ['eq', 2], ['if', 0, 1]] }],
  },
  {
    at: at + 1, register: reg, access: 'r', read: [`r.${reg}`, ['shr', 8], ['and', 0xff]],
    onRead: [
      { reg: 'status', set: ['r.status', ['andNot', mask]] },
      { if: ['r.status', ['and', A_AXES], ['eq', 0]], then: [{ reg: 'status', set: ['r.status', ['andNot', 0x88]] }] },
      { reg: `half_${reg}`, set: [`r.half_${reg}`, ['eq', 1], ['if', 0, 2]] },
    ],
  },
];

const A_SYNC = [
  { if: A_ON, then: [{ program: 'run' }], else: [{ stop: 'acc' }] },
  ...unmodeledIf([A_ODR, ['ne', 0], ['if', [A_HZ, ['eq', 0]], false]], 'CTRL_REG1_A ODR/LPen combination is reserved'),
];

const A_PLAIN = [
  [0x21, 'ctrl2', 'high-pass filter (CTRL_REG2_A) is not modeled'],
  [0x22, 'ctrl3', 'interrupt routing (CTRL_REG3_A) is not modeled'],
  [0x25, 'ctrl6', 'INT2/CLICK pin config (CTRL_REG6_A) is not modeled'],
  [0x26, 'reference', 'high-pass reference (REFERENCE_A) is not modeled'],
  [0x2e, 'fifoCtrl', 'FIFO (FIFO_CTRL_REG_A) is not modeled'],
  [0x30, 'int1Cfg', 'INT1 generator is not modeled'],
  [0x32, 'int1Ths', 'INT1 threshold is not modeled'],
  [0x33, 'int1Dur', 'INT1 duration is not modeled'],
  [0x34, 'int2Cfg', 'INT2 generator is not modeled'],
  [0x36, 'int2Ths', 'INT2 threshold is not modeled'],
  [0x37, 'int2Dur', 'INT2 duration is not modeled'],
  [0x38, 'clickCfg', 'CLICK detection is not modeled'],
  [0x3a, 'clickThs', 'CLICK threshold is not modeled'],
  [0x3b, 'timeLimit', 'CLICK time limit is not modeled'],
  [0x3c, 'timeLatency', 'CLICK time latency is not modeled'],
  [0x3d, 'timeWindow', 'CLICK time window is not modeled'],
];

const A_ENTRIES = [
  { at: 0x0f, register: 'whoami', access: 'r' },
  { at: 0x20, register: 'ctrl1', onWrite: A_SYNC },
  ...A_PLAIN.map(([at, register, why]) => ({ at, register, onWrite: unmodeledIf(['v', ['ne', 0]], why) })),
  {
    at: 0x23, register: 'ctrl4',
    onWrite: [
      { if: [A_BDU, ['not']], then: [{ reg: 'half_ox', set: 0 }, { reg: 'half_oy', set: 0 }, { reg: 'half_oz', set: 0 }] },
      ...unmodeledIf(['v', ['and', 0x40], ['ne', 0]], 'big-endian output (BLE = 1) is not modeled'),
      ...unmodeledIf(['v', ['and', 0x01], ['ne', 0]], '3-wire SPI (SIM = 1) is not modeled'),
    ],
  },
  {
    at: 0x24, register: 'ctrl5', writable: 0x7f,
    onWrite: [{ if: ['v', ['and', 0x80], ['ne', 0]], then: [{ reset: true }] }],
  },
  { at: 0x27, register: 'status', access: 'r' },
  ...aOut('ox', 0x28, 0x11),
  ...aOut('oy', 0x2a, 0x22),
  ...aOut('oz', 0x2c, 0x44),
  { at: 0x2f, register: 'fifoSrc', access: 'r' },
  { at: 0x31, register: 'int1Src', access: 'r' },
  { at: 0x35, register: 'int2Src', access: 'r' },
  { at: 0x39, register: 'clickSrc', access: 'r' },
];

export const lsm303dlhcAccel = {
  type: 'lsm303dlhc-accel',
  title: 'ST LSM303DLHC 3-axis accelerometer (I2C 0x19)',
  chips: ['LSM303DLHC', 'LSM303DLHC-ACCEL'],
  datasheet: [{
    name: 'ST LSM303DLHC Ultra-compact high-performance e-compass module: 3D accelerometer and 3D magnetometer',
    version: 'DocID018771 Rev 2 (November 2013)',
    url: 'https://www.st.com/resource/en/datasheet/lsm303dlhc.pdf',
    sections: [
      'Table 3 (Linear acceleration sensitivity 1/2/4/12 mg/LSB, 12-bit representation)',
      '5.1.2 (Accelerometer I2C address 0011001b = 0x19, SUB MSB auto-increment)',
      'Table 17 (Register mapping)',
      '7.1.1–7.1.9 (CTRL_REG1_A..CTRL_REG5_A, STATUS_REG_A, OUT_X_L_A..OUT_Z_H_A)',
    ],
  }],
  address: { default: 0x19, allowed: [0x19], hint: '0x19 (fixed)' },
  quantities: {
    x: { min: -50, max: 50, default: 0, unit: 'g', description: 'Linear acceleration along X.' },
    y: { min: -50, max: 50, default: 0, unit: 'g', description: 'Linear acceleration along Y.' },
    z: { min: -50, max: 50, default: 1, unit: 'g', description: 'Linear acceleration along Z.' },
  },
  registers: {
    whoami: { reset: 0x33 }, ctrl1: { reset: 0x07 }, ctrl4: { reset: 0 }, ctrl5: { reset: 0 },
    status: { reset: 0 }, fifoSrc: { reset: 0x20 }, int1Src: { reset: 0 }, int2Src: { reset: 0 }, clickSrc: { reset: 0 },
    ox: { reset: 0 }, oy: { reset: 0 }, oz: { reset: 0 }, half_ox: { reset: 0 }, half_oy: { reset: 0 }, half_oz: { reset: 0 },
    ...Object.fromEntries(A_PLAIN.map(([, name]) => [name, { reset: 0 }])),
  },
  labels: { inc: 0 },
  measurements: {
    sample: {
      timeUs: A_PERIOD,
      sample: 'end',
      fields: { x: accelCode('q.x', 1), y: accelCode('q.y', 2), z: accelCode('q.z', 4) },
    },
  },
  programs: {
    run: { start: 'acc', measure: 'sample', repeat: 'continuous', done: A_SAMPLE },
  },
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next', incrementWhen: ['l.inc', ['eq', 1]] },
  map: A_ENTRIES.flatMap((e) => [
    { ...e, onPointer: [{ label: { inc: 0 } }] },
    { ...e, at: e.at | 0x80, onPointer: [{ label: { inc: 1 } }] },
  ]),
  state: {
    x: 'q.x', y: 'q.y', z: 'q.z',
    dataX: ['r.ox', ['signed', 16]], dataY: ['r.oy', ['signed', 16]], dataZ: ['r.oz', ['signed', 16]],
    ctrl1: 'r.ctrl1', ctrl4: 'r.ctrl4', status: 'r.status',
    measuring: 'run.acc', measurements: 'c.measurements', writes: 'c.writes', unmodeled: 'c.unmodeled',
  },
};

/* ============================= 磁力计（0x1E） ============================= */
const M_DO = ['r.cra', ['shr', 2], ['and', 7]];
const M_GN = ['r.crb', ['shr', 5], ['and', 7]];
const M_MD = ['r.mr', ['and', 3]];
/* 表 72 磁力计 ODR（Hz）：0.75, 1.5, 3.0, 7.5, 15, 30, 75, 220 */
const M_PERIOD = [M_DO, ['table', { lit: [1e6 / 0.75, 1e6 / 1.5, 1e6 / 3, 1e6 / 7.5, 1e6 / 15, 1e6 / 30, 1e6 / 75, 1e6 / 220] }]];
const M_SINGLE_US = Math.round(1e6 / 220);
/* 表 75 增益（LSB/Gauss）：GN 000 保留（按默认 1100/980 兜底并计 unmodeled） */
const M_GAIN_XY = [M_GN, ['table', { lit: [1100, 1100, 855, 670, 450, 400, 330, 230] }]];
const M_GAIN_Z = [M_GN, ['table', { lit: [980, 980, 760, 600, 400, 355, 295, 205] }]];

const magCode = (q, gain) => {
  const raw = [q, ['mul', gain], ['round']];
  return [raw, ['lt', -2048], ['if', 0xf000, [raw, ['gt', 2047], ['if', 0xf000, [raw, ['twos', 16]]]]]];
};

const M_FIELDS = { x: magCode('q.x', M_GAIN_XY), y: magCode('q.y', M_GAIN_XY), z: magCode('q.z', M_GAIN_Z) };
const M_STORE = [
  {
    if: ['r.lock', ['eq', 0]],
    then: [
      { reg: 'ox', set: 'f.x' }, { reg: 'oy', set: 'f.y' }, { reg: 'oz', set: 'f.z' },
      { reg: 'drdy', set: 1 },
    ],
  },
];
const M_SR = ['r.lock', ['shl', 1], ['or', 'r.drdy']];
const M_APPLY_MODE = [
  { stop: 'mag' },
  { reg: 'lock', set: 0 },
  { if: [M_MD, ['eq', 0]], then: [{ program: 'continuous' }] },
  { if: [M_MD, ['eq', 1]], then: [{ program: 'single' }] },
];

export const lsm303dlhcMag = {
  type: 'lsm303dlhc-mag',
  title: 'ST LSM303DLHC 3-axis magnetometer (I2C 0x1E)',
  chips: ['LSM303DLHC-MAG'],
  datasheet: [{
    name: 'ST LSM303DLHC Ultra-compact high-performance e-compass module: 3D accelerometer and 3D magnetometer',
    version: 'DocID018771 Rev 2 (November 2013)',
    url: 'https://www.st.com/resource/en/datasheet/lsm303dlhc.pdf',
    sections: [
      '5.1.3 (Magnetometer I2C address 0011110b = 0x1E, pointer rollover 08h -> 03h and 0Ch -> 00h)',
      'Table 17 (Register mapping: CRA 0x10, CRB 0x20, MR 0x03)',
      '7.2.1–7.2.11 (CRA_REG_M Table 72, CRB_REG_M Table 75 gain XY/Z, MR_REG_M, OUT_X/Z/Y_M, SR_REG_M, IRA/B/C_REG_M)',
    ],
  }],
  address: { default: 0x1e, allowed: [0x1e], hint: '0x1e (fixed)' },
  quantities: {
    x: { min: -100, max: 100, default: 0.2, unit: 'G', description: 'Magnetic field along X.' },
    y: { min: -100, max: 100, default: 0, unit: 'G', description: 'Magnetic field along Y.' },
    z: { min: -100, max: 100, default: 0.4, unit: 'G', description: 'Magnetic field along Z.' },
  },
  registers: {
    cra: { reset: 0x10 }, crb: { reset: 0x20 }, mr: { reset: 0x03 },
    ox: { reset: 0 }, oy: { reset: 0 }, oz: { reset: 0 },
    drdy: { reset: 0 }, lock: { reset: 0 },
    ira: { reset: 0x48 }, irb: { reset: 0x34 }, irc: { reset: 0x33 }, whoamiM: { reset: 0x3c },
  },
  measurements: {
    odr: { timeUs: M_PERIOD, sample: 'end', fields: M_FIELDS },
    single: { timeUs: M_SINGLE_US, sample: 'end', fields: M_FIELDS },
  },
  programs: {
    continuous: { start: 'mag', measure: 'odr', repeat: 'continuous', labels: { mode: 'continuous' }, done: M_STORE },
    single: { start: 'mag', measure: 'single', repeat: 'once', labels: { mode: 'single' }, done: [...M_STORE, { reg: 'mr', set: 0x03 }] },
  },
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next' },
  map: [
    {
      at: 0x00, register: 'cra', writable: 0x9c,
      onWrite: [
        { reg: 'lock', set: 0 },
        { if: [M_MD, ['eq', 0]], then: [{ program: 'continuous' }] },
        ...unmodeledIf(['v', ['and', 0x80], ['ne', 0]], 'magnetometer temperature sensor (TEMP_EN; no datasheet zero point) is not modeled'),
      ],
    },
    {
      at: 0x01, register: 'crb', writable: 0xe0,
      onWrite: unmodeledIf([M_GN, ['eq', 0]], 'CRB_REG_M GN = 000 is reserved'),
    },
    { at: 0x02, register: 'mr', writable: 0x03, onWrite: M_APPLY_MODE },
    /* X, Z, Y 顺序、大端；读部分字节置 LOCK，读满到 0x08 清 LOCK 与 DRDY 并回绕指针至 0x03 */
    { at: 0x03, register: 'ox', access: 'r', read: ['r.ox', ['shr', 8], ['and', 0xff]], onRead: [{ reg: 'lock', set: 1 }] },
    { at: 0x04, register: 'ox', access: 'r', read: ['r.ox', ['and', 0xff]], onRead: [{ reg: 'lock', set: 1 }] },
    { at: 0x05, register: 'oz', access: 'r', read: ['r.oz', ['shr', 8], ['and', 0xff]], onRead: [{ reg: 'lock', set: 1 }] },
    { at: 0x06, register: 'oz', access: 'r', read: ['r.oz', ['and', 0xff]], onRead: [{ reg: 'lock', set: 1 }] },
    { at: 0x07, register: 'oy', access: 'r', read: ['r.oy', ['shr', 8], ['and', 0xff]], onRead: [{ reg: 'lock', set: 1 }] },
    { at: 0x08, register: 'oy', access: 'r', read: ['r.oy', ['and', 0xff]], next: 0x03, onRead: [{ reg: 'lock', set: 0 }, { reg: 'drdy', set: 0 }] },
    { at: 0x09, register: 'drdy', access: 'r', read: M_SR },
    { at: 0x0a, register: 'ira', access: 'r' },
    { at: 0x0b, register: 'irb', access: 'r' },
    { at: 0x0c, register: 'irc', access: 'r', next: 0x00 },
    { at: 0x0f, register: 'whoamiM', access: 'r' },
  ],
  state: {
    x: 'q.x', y: 'q.y', z: 'q.z',
    dataX: ['r.ox', ['signed', 16]], dataY: ['r.oy', ['signed', 16]], dataZ: ['r.oz', ['signed', 16]],
    cra: 'r.cra', crb: 'r.crb', mr: 'r.mr', status: M_SR,
    mode: ['run.mag.mode', ['else', { lit: 'sleep' }]],
    measuring: 'run.mag', measurements: 'c.measurements', writes: 'c.writes', unmodeled: 'c.unmodeled',
  },
};
