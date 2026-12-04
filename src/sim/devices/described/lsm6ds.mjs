/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 lsm6ds3、lsm6dso 描述文件（ST 六轴加速度计 + 陀螺仪，I2C 与四线 SPI），由 ./engine 的 describedDevice 与 describedSpiDevice（lsm6ds3-spi、lsm6dso-spi）变成设备定义；family(data) 按型号数据生成同构描述文件。
 * [POS]: sim/devices/described 的 ST MEMS 六轴族。两颗芯片的主页寄存器同构，差异（WHO_AM_I、ODR 表、温度灵敏度、复位值、各寄存器的位）都在型号数据里：
 *        LSM6DS3 依据 ST《LSM6DS3 iNEMO inertial module》DocID026899 Rev 4（2015-04）：
 *          地址 110101x，SA0 低 0x6A、高 0x6B（6.1.1 节、表 11）；CTRL3_C 的 IF_INC = 1（复位值）时多字节访问地址自增，= 0 不动（6.2 节、表 53）。
 *          寄存器表与复位值（表 16）：WHO_AM_I 69h、CTRL3_C 04h、CTRL9_XL 38h、CTRL10_C 38h，其余可写寄存器 0。
 *          ODR_XL 0001..1010 = 13/26/52/104/208/416/833/1660/3330/6660 Hz（表 47，XL_HM_MODE = 0 列），ODR_G 0001..1000 = 13..1660 Hz（表 51）；FS_XL 00/01/10/11 = ±2/±16/±4/±8 g（表 46），
 *          FS_G 00/01/10/11 = 245/500/1000/2000 dps、FS_125（表 50）；LA_So 0.061/0.122/0.244/0.488 mg/LSB，G_So 4.375/8.75/17.50/35/70 mdps/LSB（表 3）；
 *          温度 16 LSB/°C、25 °C 为 0、12 位、TODR 52 Hz（表 5）；CTRL3_C 有 BLE（bit1）。
 *        LSM6DSO 依据 ST《LSM6DSO iNEMO inertial module》DS12140 Rev 2（2019-01）：地址同上（6.1.1 节）；寄存器表与复位值（表 20）：PIN_CTRL 3Fh、WHO_AM_I 6Ch、CTRL3_C 04h、CTRL9_XL E0h、CTRL10_C 00h；
 *          ODR_XL 0001..1010 = 12.5/26/52/104/208/416/833/1660/3330/6660 Hz（表 44，XL_HM_MODE = 0 列），ODR_G 同（表 48）；FS 编码与灵敏度与 LSM6DS3 相同，陀螺 FS_G 00 = 250 dps（表 2、45、47）；
 *          温度 256 LSB/°C、25 °C 为 0、16 位、TODR 52 Hz（表 4）；CTRL1_XL bit1 是 LPF2_XL_EN、bit0 为 0，CTRL3_C bit1 为 0，CTRL9_XL bit1 是 I3C_disable（9.12、9.14、9.21 节）。
 *        两颗共同：输出 16 位补码、低字节在低地址；STATUS_REG XLDA bit0、GDA bit1、TDA bit2 有新数据置 1；CTRL3_C 的 BDU = 1 时输出寄存器在 MSB 与 LSB 都读过之前不更新；
 *        SW_RESET（bit0）复位寄存器并由硬件清 0，BOOT（bit7）重载修调后清 0。
 *        数据手册没写的按最少假设：码值 = round(物理量 / 灵敏度)，钳在 16 位补码（LSM6DS3 温度钳在 12 位）；启动测量后第一个样本在一个 ODR 周期末尾；改 ODR/量程从下一个样本起生效；
 *        温度在加速度计或陀螺仪任一工作时以 TODR 刷新；SW_RESET 与 BOOT 立即完成（手册没给时长），两位读回 0；XLDA/GDA/TDA 读该传感器任一输出字节时清 0；
 *        BDU 按寄存器对计：读了一对中的一个字节、还没读另一个字节时，新样本不写入这一对（其余寄存器对照常更新）。
 *        不建模（计 unmodeled）：FIFO、嵌入功能寄存器组（FUNC_CFG_ACCESS 非 0）、BLE = 1 的大端输出、改轴使能 / DEN（CTRL9_XL、CTRL10_C 不是复位值，I3C_disable 除外）、
 *        CTRL4_C..CTRL8_XL 的滤波/自测/舍入/触发等选项、LPF2_XL_EN、中断/单击/唤醒/自由落体/6D 配置写非 0、表外 ODR 码；
 *        低功耗/普通模式（XL_HM_MODE/G_HM_MODE = 1）也计 unmodeled（其 ODR 表与高性能列不同）；表外输出地址（传感器中枢、FIFO 数据、时间戳、计步器等）访问计 unmodeled。
 *        SPI（6.1.2 节）：支持模式 0 与模式 3（上升沿采样、下降沿移出）；首字节 bit7 = R/W（1 读、0 写）、bit6..0 = AD6..0，多字节递增由 CTRL3_C.IF_INC（bit2，复位 1）控制；
 *        CTRL3_C.SIM（bit3）= 1 选 3 线模式，SDO 不再驱动（且计 unmodeled）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* 码值钳进 n 位补码再编成 16 位 */
const code = (q, lsb, bits = 16) => [q, ['div', lsb], ['round'], ['clamp', -(2 ** (bits - 1)), 2 ** (bits - 1) - 1], ['twos', 16]];
const PAIRS = [['temp', 0x20, 4], ['gx', 0x22, 2], ['gy', 0x24, 2], ['gz', 0x26, 2], ['ax', 0x28, 1], ['ay', 0x2a, 1], ['az', 0x2c, 1]];
const BDU = ['r.ctrl3', ['and', 0x40], ['ne', 0]];
/* BDU：half_<对> 0 = 没读或两个都读了，1 = 只读了 L，2 = 只读了 H；BDU 有效且只读了一半时新样本不写入这一对 */
const store = (pair, value) => ({ if: [BDU, ['if', [`r.half_${pair}`, ['ne', 0]], false]], else: [{ reg: pair, set: value }] });
const unmodeledIf = (cond, why) => [{ if: cond, then: [{ unmodeled: why }] }];

export function family(d) {
  const XL_FS = ['r.ctrl1', ['shr', 2], ['and', 3], ['table', { lit: d.accelLsb }]];
  const G_FS = ['r.ctrl2', ['and', 0x02], ['ne', 0], ['if', d.gyroLsb125, ['r.ctrl2', ['shr', 2], ['and', 3], ['table', { lit: d.gyroLsb }]]]];
  const XL_ODR = ['r.ctrl1', ['shr', 4]];
  const G_ODR = ['r.ctrl2', ['shr', 4]];
  const XL_ON = [XL_ODR, ['ge', 1], ['if', [XL_ODR, ['le', d.accelOdr.length]], false]];
  const G_ON = [G_ODR, ['ge', 1], ['if', [G_ODR, ['le', d.gyroOdr.length]], false]];
  const period = (odr, list) => [odr, ['sub', 1], ['table', { lit: list.map((hz) => 1e6 / hz) }]];
  const axisFields = (prefix, lsb) => Object.fromEntries(['x', 'y', 'z'].map((a) => [a, code(`q.${prefix}${a.toUpperCase()}`, lsb)]));
  /* 启停：ODR 在表内就运行（周期每个样本重新取），掉电停，表外码停并计 unmodeled；温度随任一传感器工作 */
  const run = (on, odr, runner, label) => [
    { if: on, then: [{ if: `run.${runner}`, else: [{ program: runner }] }], else: [{ stop: runner }, ...unmodeledIf([odr, ['ne', 0]], `${label} ODR code not in the datasheet table`)] },
    { if: [XL_ON, ['if', true, G_ON]], then: [{ if: 'run.temp', else: [{ program: 'temp' }] }], else: [{ stop: 'temp' }] },
  ];
  /* 照存的配置寄存器：写成复位值以外的值即用到了不建模的功能 */
  const plain = (at, register, why, reset = 0) => ({ at, register, onWrite: unmodeledIf(['v', ['ne', reset]], why) });
  /* 输出寄存器对：读任一字节清该传感器的就绪位，并记 BDU 的半读状态 */
  const out = ([reg, at, bit]) => [
    { at, register: reg, access: 'r', read: [`r.${reg}`, ['and', 0xff]], onRead: [{ reg: 'status', set: ['r.status', ['andNot', bit]] }, { reg: `half_${reg}`, set: [`r.half_${reg}`, ['eq', 2], ['if', 0, 1]] }] },
    { at: at + 1, register: reg, access: 'r', read: [`r.${reg}`, ['shr', 8], ['and', 0xff]], onRead: [{ reg: 'status', set: ['r.status', ['andNot', bit]] }, { reg: `half_${reg}`, set: [`r.half_${reg}`, ['eq', 1], ['if', 0, 2]] }] },
  ];
  const registers = {
    whoami: { reset: d.whoami }, ctrl1: { reset: 0 }, ctrl2: { reset: 0 }, ctrl3: { reset: 0x04 }, ctrl4: { reset: 0 }, ctrl5: { reset: 0 }, ctrl6: { reset: 0 }, ctrl7: { reset: 0 }, ctrl8: { reset: 0 },
    ctrl9: { reset: d.ctrl9Reset }, ctrl10: { reset: d.ctrl10Reset }, status: { reset: 0 },
    ...Object.fromEntries(PAIRS.flatMap(([reg]) => [[reg, { reset: 0 }], [`half_${reg}`, { reset: 0 }]])),
    ...Object.fromEntries(d.plain.map(([, name, , reset]) => [name, { reset: reset ?? 0 }])),
    ...Object.fromEntries(d.sources.map(([, name]) => [name, { reset: 0 }])),
  };
  return {
    type: d.type,
    title: d.title,
    chips: d.chips,
    datasheet: d.datasheet,
    address: { default: 0x6a, allowed: [0x6a, 0x6b], hint: '0x6a (SDO/SA0 low) | 0x6b (SDO/SA0 high)' },
    quantities: {
      accelX: { min: -50, max: 50, default: 0, unit: 'g', description: 'Linear acceleration along X.' },
      accelY: { min: -50, max: 50, default: 0, unit: 'g', description: 'Linear acceleration along Y.' },
      accelZ: { min: -50, max: 50, default: 1, unit: 'g', description: 'Linear acceleration along Z.' },
      gyroX: { min: -5000, max: 5000, default: 0, unit: 'dps', description: 'Angular rate about X (pitch).' },
      gyroY: { min: -5000, max: 5000, default: 0, unit: 'dps', description: 'Angular rate about Y (roll).' },
      gyroZ: { min: -5000, max: 5000, default: 0, unit: 'dps', description: 'Angular rate about Z (yaw).' },
      temperature: { min: -40, max: 85, default: 25, unit: '°C', description: 'Die temperature (operating range).' },
    },
    registers,
    measurements: {
      xl: { timeUs: period(XL_ODR, d.accelOdr), sample: 'end', fields: axisFields('accel', [XL_FS, ['div', 1000]]) },
      g: { timeUs: period(G_ODR, d.gyroOdr), sample: 'end', fields: axisFields('gyro', [G_FS, ['div', 1000]]) },
      temp: { timeUs: 1e6 / d.tempOdr, sample: 'end', fields: { t: [['q.temperature', ['sub', 25]], ['mul', d.tempLsbPerC], ['round'], ['clamp', -(2 ** (d.tempBits - 1)), 2 ** (d.tempBits - 1) - 1], ['twos', 16]] } },
    },
    programs: {
      xl: { start: 'xl', measure: 'xl', repeat: 'continuous', done: [store('ax', 'f.x'), store('ay', 'f.y'), store('az', 'f.z'), { reg: 'status', set: ['r.status', ['or', 1]] }] },
      g: { start: 'g', measure: 'g', repeat: 'continuous', done: [store('gx', 'f.x'), store('gy', 'f.y'), store('gz', 'f.z'), { reg: 'status', set: ['r.status', ['or', 2]] }] },
      temp: { start: 'temp', measure: 'temp', repeat: 'continuous', done: [store('temp', 'f.t'), { reg: 'status', set: ['r.status', ['or', 4]] }] },
    },
    protocol: 'register',
    pointer: { bytes: 1, increment: 'next', incrementWhen: ['r.ctrl3', ['and', 0x04], ['ne', 0]] },
    /* SPI（6.1.2 节）：支持模式 0 与模式 3；bit7 = R/W（1 读、0 写）、bit6..0 = AD6..0；CTRL3_C.SIM（bit3）= 1 时 3 线模式，SDO 不驱动 */
    spi: {
      mode: [0, 3],
      header: { read: { mask: 0x80, match: 0x80 }, burst: 'always', address: { mask: 0x7f } },
      miso: ['r.ctrl3', ['and', 0x08], ['eq', 0]],
    },
    map: [
      ...d.plain.map(([at, name, why, reset]) => plain(at, name, why, reset)),
      ...d.sources.map(([at, register]) => ({ at, register, access: 'r' })),
      { at: 0x0f, register: 'whoami', access: 'r' },
      { at: 0x10, register: 'ctrl1', writable: d.ctrl1Writable, onWrite: [...run(XL_ON, XL_ODR, 'xl', 'accelerometer'), ...unmodeledIf(['v', ['and', d.ctrl1Unmodeled], ['ne', 0]], d.ctrl1Why)] },
      { at: 0x11, register: 'ctrl2', writable: 0xfe, onWrite: run(G_ON, G_ODR, 'g', 'gyroscope') },
      {
        at: 0x12, register: 'ctrl3', writable: d.ctrl3Writable,
        onWrite: [
          { if: ['v', ['and', 0x01]], then: [{ reset: true }] },
          ...unmodeledIf(['r.ctrl3', ['and', 0x02], ['ne', 0]], 'big-endian output (BLE = 1) is not modeled'),
          ...unmodeledIf(['r.ctrl3', ['and', 0x38], ['ne', 0]], 'interrupt pad polarity / open drain and 3-wire SPI (CTRL3_C) are not modeled'),
        ],
      },
      plain(0x13, 'ctrl4', 'CTRL4_C options (sleep, DRDY mask, I2C disable, …) are not modeled'),
      plain(0x14, 'ctrl5', 'rounding and self-test (CTRL5_C) are not modeled'),
      plain(0x15, 'ctrl6', 'CTRL6_C (triggers, XL_HM_MODE low-power/normal ODR table, …) is not modeled'),
      plain(0x16, 'ctrl7', 'CTRL7_G (G_HM_MODE low-power/normal, filters, …) is not modeled'),
      plain(0x17, 'ctrl8', 'accelerometer filters / full-scale mode (CTRL8_XL) are not modeled'),
      { at: 0x18, register: 'ctrl9', onWrite: unmodeledIf(['v', ['and', d.ctrl9Free ^ 0xff], ['ne', d.ctrl9Reset & ~d.ctrl9Free]], 'CTRL9_XL axis enables / DEN other than the reset value are not modeled') },
      { at: 0x19, register: 'ctrl10', onWrite: unmodeledIf(['v', ['ne', d.ctrl10Reset]], 'CTRL10_C (axis enables / embedded functions / timestamp) other than the reset value is not modeled') },
      { at: 0x1e, register: 'status', access: 'r' },
      ...PAIRS.flatMap(out),
    ],
    state: {
      accelX: 'q.accelX', accelY: 'q.accelY', accelZ: 'q.accelZ', gyroX: 'q.gyroX', gyroY: 'q.gyroY', gyroZ: 'q.gyroZ', temperature: 'q.temperature',
      ctrl1: 'r.ctrl1', ctrl2: 'r.ctrl2', ctrl3: 'r.ctrl3', status: 'r.status',
      accelRunning: 'run.xl', gyroRunning: 'run.g', measurements: 'c.measurements', writes: 'c.writes', unmodeled: 'c.unmodeled',
    },
  };
}

const FIFO = 'FIFO is not modeled';
const INT = 'interrupt / tap / wake-up / free-fall / 6D configuration is not modeled';

export const lsm6ds3 = family({
  type: 'lsm6ds3',
  title: 'ST LSM6DS3 6-axis accelerometer + gyroscope (I2C, 4-wire SPI)',
  chips: ['LSM6DS3'],
  datasheet: [{
    name: 'ST LSM6DS3 iNEMO inertial module: always-on 3D accelerometer and 3D gyroscope', version: 'DocID026899 Rev 4 (April 2015)',
    url: 'https://cdn.sparkfun.com/assets/learn_tutorials/4/1/6/DM00133076.pdf',
    sections: ['Table 3 (sensitivity LA_So, G_So)', 'Table 5 (temperature: TSen 16 LSB/°C, 0 LSB at 25 °C, 12-bit, TODR 52 Hz)', '5.1 (operating modes)',
      '6.1.1 and Table 11 (I2C address 110101x, SA0)', '6.1.2 (4-wire SPI modes 0 and 3, RW bit7, AD6..0, SIM 3-wire)', '6.2 (IF_INC auto-increment)', 'Table 16 (register map, defaults)', '9.11 (WHO_AM_I 69h)',
      'Tables 45–47 (CTRL1_XL, accelerometer ODR, FS_XL)', 'Tables 49–51 (CTRL2_G, gyroscope ODR, FS_G, FS_125)', 'Tables 52–53 (CTRL3_C: BOOT, BDU, IF_INC, BLE, SW_RESET)',
      'Tables 81–82 (STATUS_REG XLDA/GDA/TDA)', '9.27–9.39 (output registers, two\'s complement, L at lower address)'],
  }],
  whoami: 0x69,
  accelLsb: [0.061, 0.488, 0.122, 0.244],
  gyroLsb: [8.75, 17.5, 35, 70], gyroLsb125: 4.375,
  accelOdr: [13, 26, 52, 104, 208, 416, 833, 1660, 3330, 6660],
  gyroOdr: [13, 26, 52, 104, 208, 416, 833, 1660],
  tempOdr: 52, tempLsbPerC: 16, tempBits: 12,
  /* CTRL1_XL bit1..0 是 BW_XL（照存）；CTRL3_C bit1 是 BLE */
  ctrl1Writable: 0xff, ctrl1Unmodeled: 0, ctrl1Why: '-',
  ctrl3Writable: 0x7e,
  ctrl9Reset: 0x38, ctrl9Free: 0, ctrl10Reset: 0x38,
  plain: [
    [0x01, 'funcCfg', 'embedded functions register bank (FUNC_CFG_ACCESS) is not modeled'], [0x04, 'syncTime', 'sensor sync time frame is not modeled'],
    [0x06, 'fifo1', FIFO], [0x07, 'fifo2', FIFO], [0x08, 'fifo3', FIFO], [0x09, 'fifo4', FIFO], [0x0a, 'fifo5', FIFO],
    [0x0b, 'orient', 'gyroscope axis orientation/sign (ORIENT_CFG_G) is not modeled'], [0x0d, 'int1', INT], [0x0e, 'int2', INT],
    [0x1a, 'master', 'I2C master / sensor hub is not modeled'],
    [0x58, 'tapCfg', INT], [0x59, 'tapThs', INT], [0x5a, 'intDur2', INT], [0x5b, 'wakeThs', INT], [0x5c, 'wakeDur', INT], [0x5d, 'freeFall', INT], [0x5e, 'md1', INT], [0x5f, 'md2', INT],
  ],
  sources: [[0x1b, 'wakeSrc'], [0x1c, 'tapSrc'], [0x1d, 'd6dSrc']],
});

export const lsm6dso = family({
  type: 'lsm6dso',
  title: 'ST LSM6DSO 6-axis accelerometer + gyroscope (I2C, 4-wire SPI)',
  chips: ['LSM6DSO'],
  datasheet: [{
    name: 'ST LSM6DSO iNEMO inertial module: always-on 3D accelerometer and 3D gyroscope', version: 'DS12140 Rev 2 (January 2019)',
    url: 'https://cdn.sparkfun.com/assets/8/c/d/4/0/lsm6dso.pdf',
    sections: ['Table 2 (sensitivity LA_So, G_So)', 'Table 4 (temperature: 256 LSB/°C, 0 LSB at 25 °C, 16-bit, TODR 52 Hz)', '6.1.1 (I2C address 110101x, SA0)',
      '6.1.2 (4-wire SPI modes 0 and 3, RW bit7, AD6..0, SIM 3-wire)', '6.2 (IF_INC auto-increment)', 'Table 20 (register map, defaults)', '9.11 (WHO_AM_I 6Ch)', 'Tables 42–45 (CTRL1_XL, accelerometer ODR, FS_XL, LPF2_XL_EN)',
      'Tables 46–48 (CTRL2_G, gyroscope ODR, FS_G, FS_125)', 'Tables 49–50 (CTRL3_C: BOOT, BDU, IF_INC, SW_RESET)', '9.21 (CTRL9_XL, I3C_disable)', 'Tables 78–79 (STATUS_REG)',
      '9.28–9.40 (output registers, two\'s complement)'],
  }],
  whoami: 0x6c,
  accelLsb: [0.061, 0.488, 0.122, 0.244],
  gyroLsb: [8.75, 17.5, 35, 70], gyroLsb125: 4.375,
  accelOdr: [12.5, 26, 52, 104, 208, 416, 833, 1660, 3330, 6660],
  gyroOdr: [12.5, 26, 52, 104, 208, 416, 833, 1660, 3330, 6660],
  tempOdr: 52, tempLsbPerC: 256, tempBits: 16,
  /* CTRL1_XL bit1 LPF2_XL_EN（滤波不建模）、bit0 恒 0；CTRL3_C bit1 恒 0；CTRL9_XL bit1 I3C_disable 只照存 */
  ctrl1Writable: 0xfe, ctrl1Unmodeled: 0x02, ctrl1Why: 'accelerometer LPF2 output stage (LPF2_XL_EN) is not modeled',
  ctrl3Writable: 0x7c,
  ctrl9Reset: 0xe0, ctrl9Free: 0x02, ctrl10Reset: 0x00,
  plain: [
    [0x01, 'funcCfg', 'embedded functions / sensor hub register banks (FUNC_CFG_ACCESS) are not modeled'],
    [0x02, 'pinCtrl', 'SDO/SA0 pull-up control (PIN_CTRL) is not modeled', 0x3f],
    [0x07, 'fifo1', FIFO], [0x08, 'fifo2', FIFO], [0x09, 'fifo3', FIFO], [0x0a, 'fifo4', FIFO], [0x0b, 'counterBdr1', FIFO], [0x0c, 'counterBdr2', FIFO],
    [0x0d, 'int1', INT], [0x0e, 'int2', INT],
    [0x56, 'tapCfg0', INT], [0x57, 'tapCfg1', INT], [0x58, 'tapCfg2', INT], [0x59, 'tapThs', INT], [0x5a, 'intDur2', INT], [0x5b, 'wakeThs', INT], [0x5c, 'wakeDur', INT],
    [0x5d, 'freeFall', INT], [0x5e, 'md1', INT], [0x5f, 'md2', INT],
  ],
  sources: [[0x1a, 'allIntSrc'], [0x1b, 'wakeSrc'], [0x1c, 'tapSrc'], [0x1d, 'd6dSrc']],
});
