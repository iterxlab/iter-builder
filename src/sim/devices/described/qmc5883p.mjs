/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 qmc5883p 描述文件（QST QMC5883P 三轴磁传感器，I2C），由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的寄存器指针型磁力计；依据 QST《QMC5883P Datasheet》QST-PD-B002-22 Rev E：
 *        地址 0x2C（5.4 节，固定）；寄存器表 14：00H CHIPID = 80H，01H..06H X/Y/Z 低字节在前的 16 位补码（9.2.1 节，饱和于 −32768/32767），
 *        09H 状态（DRDY bit0、OVFL bit1，读状态寄存器清零，9.2.2 节；OVFL = 任一轴码超出 ±30000），0AH 控制 1（OSR2<7:6>、OSR1<5:4>、ODR<3:2>、MODE<1:0>，表 17），
 *        0BH 控制 2（SOFT_RST<7>、SELF_TEST<6>、RNG<3:2>、SET/RESET MODE<1:0>，表 18）；QMC5883L 与之寄存器表不同（ID、数据地址、控制位都不同），不能互为别名。
 *        灵敏度（表 2）：RNG 00/01/10/11 = ±30/±12/±8/±2 G → 1000/2500/3750/15000 LSB/G；码 = round(Gauss × 灵敏度)。
 *        模式（6.2 节、表 17）：00 挂起（上电与软复位后的默认，不测量，寄存器可读写）、01 正常（按 ODR 10/50/100/200 Hz 周期出数）、
 *        10 单次（测一次后回到挂起）、11 连续（不休眠，最高 ODR 1500 Hz，表 2）。软复位（SOFT_RST = 1）恢复全部寄存器默认值（表 18），可在任何模式下执行。
 *        上电复位 250 µs（表 7 PORT）。
 *        数据手册没写的按最少假设：连续与单次模式每组数据的时间取表 2 最高 ODR 的周期 1/1500 s（手册说 OSR 影响噪声与功耗，没给它对转换时间的影响）；
 *        进入正常模式后第一组数据在一个 ODR 周期后；单次测完后 MODE 位读回原值（手册只说芯片进入挂起）；新数据在旧数据未读时直接覆盖；
 *        7.1–7.3 节例程写 29H = 0x06“定义 X Y Z 轴的符号”，但表 14 没有 29H：按 0x06 的轴向约定给出数据，写 29H 照常应答、计 unmodeled。
 *        不建模：自检电流（SELF_TEST 置位只记录、数据完成后自动清零）、SET/RESET 对偏移的影响、OSR 对噪声的影响。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const MODE = ['r.ctrl1', ['and', 3]];
const LSB_PER_G = ['r.ctrl2', ['shr', 2], ['and', 3], ['table', { lit: [1000, 2500, 3750, 15000] }]];
const ODR_US = ['r.ctrl1', ['shr', 2], ['and', 3], ['table', { lit: [100000, 20000, 10000, 5000] }]];
const FAST_US = 667; // 1 / 1500 Hz（表 2 连续模式最高 ODR）
const axis = (q) => [q, ['mul', LSB_PER_G], ['round'], ['clamp', -32768, 32767]];
const FIELDS = { x: axis('q.x'), y: axis('q.y'), z: axis('q.z') };
const big = (f) => [f, ['abs'], ['gt', 30000]];
const SAMPLE = [
  { reg: 'dx', set: ['f.x', ['twos', 16]] }, { reg: 'dy', set: ['f.y', ['twos', 16]] }, { reg: 'dz', set: ['f.z', ['twos', 16]] },
  { reg: 'drdy', set: 1 },
  { if: [big('f.x'), ['or', big('f.y')], ['or', big('f.z')]], then: [{ reg: 'ovfl', set: 1 }] },
  { reg: 'ctrl2', set: ['r.ctrl2', ['andNot', 0x40]] },
];
const lo = (reg) => ({ register: reg, access: 'r', read: [`r.${reg}`, ['and', 0xff]] });
const hi = (reg) => ({ register: reg, access: 'r', read: [`r.${reg}`, ['shr', 8], ['and', 0xff]] });
/* 改模式：先停，再按新模式启动 */
const APPLY_MODE = [
  { stop: 'mag' },
  { if: [MODE, ['eq', 1]], then: [{ program: 'normal' }] },
  { if: [MODE, ['eq', 2]], then: [{ program: 'single' }] },
  { if: [MODE, ['eq', 3]], then: [{ program: 'continuous' }] },
];

export default {
  type: 'qmc5883p',
  title: 'QST QMC5883P 3-axis magnetic sensor (I2C)',
  chips: ['QMC5883P', 'QMC5883P-TR'],
  datasheet: [{
    name: 'QST QMC5883P Datasheet', version: 'QST-PD-B002-22 Rev E', url: 'https://www.qstcorp.com/upload/pdf/202512/2C939E5AA0704285BC3BE71132B8629B.pdf',
    sections: ['Table 2 (sensitivity per field range, continuous mode maximum ODR 1500 Hz)', '5.2 and Table 7 (POR 250 us)', '5.4 (I2C address 2CH)', '6.1 and 6.2 (modes)',
      '7.1-7.6 (setup examples)', 'Table 14 (register map)', '9.2.1 (output data, saturation)', '9.2.2 and Table 16 (DRDY, OVFL)', 'Tables 17 and 18 (control registers)', 'Ordering information'],
  }],
  address: { default: 0x2c, allowed: [0x2c], hint: '0x2c (fixed)' },
  quantities: {
    x: { min: -30, max: 30, default: 0.2, unit: 'G', description: 'Magnetic field along X.' },
    y: { min: -30, max: 30, default: 0, unit: 'G', description: 'Magnetic field along Y.' },
    z: { min: -30, max: 30, default: 0.4, unit: 'G', description: 'Magnetic field along Z.' },
  },
  powerUpUs: 250,
  registers: { chipId: { reset: 0x80 }, dx: { reset: 0 }, dy: { reset: 0 }, dz: { reset: 0 }, drdy: { reset: 0 }, ovfl: { reset: 0 }, ctrl1: { reset: 0 }, ctrl2: { reset: 0 }, sign: { reset: 0 } },
  measurements: {
    odr: { timeUs: ODR_US, sample: 'end', fields: FIELDS },
    fast: { timeUs: FAST_US, sample: 'end', fields: FIELDS },
  },
  programs: {
    normal: { start: 'mag', measure: 'odr', repeat: 'continuous', labels: { mode: 'normal' }, done: SAMPLE },
    continuous: { start: 'mag', measure: 'fast', repeat: 'continuous', labels: { mode: 'continuous' }, done: SAMPLE },
    single: { start: 'mag', measure: 'fast', repeat: 'once', labels: { mode: 'single' }, done: SAMPLE },
  },
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next' },
  map: [
    { at: 0x00, register: 'chipId', access: 'r' },
    { at: 0x01, ...lo('dx') }, { at: 0x02, ...hi('dx') },
    { at: 0x03, ...lo('dy') }, { at: 0x04, ...hi('dy') },
    { at: 0x05, ...lo('dz') }, { at: 0x06, ...hi('dz') },
    { at: 0x09, register: 'drdy', access: 'r', read: ['r.drdy', ['or', ['r.ovfl', ['shl', 1]]]], onRead: [{ reg: 'drdy', set: 0 }, { reg: 'ovfl', set: 0 }] },
    { at: 0x0a, register: 'ctrl1', onWrite: APPLY_MODE },
    {
      at: 0x0b, register: 'ctrl2', writable: 0xcf,
      onWrite: [{ if: ['v', ['and', 0x80]], then: [{ stop: 'mag' }, { reset: true }] }],
    },
    { at: 0x29, register: 'sign', onWrite: [{ unmodeled: 'register 29H (axis sign definition) is written by the datasheet examples but not listed in the register map' }] },
  ],
  state: {
    x: 'q.x', y: 'q.y', z: 'q.z', dataX: ['r.dx', ['signed', 16]], dataY: ['r.dy', ['signed', 16]], dataZ: ['r.dz', ['signed', 16]],
    mode: 'run.mag.mode', control1: ['r.ctrl1', ['add', 0]], control2: ['r.ctrl2', ['add', 0]], drdy: ['r.drdy', ['bool']],
    measurements: 'c.measurements', unmodeled: 'c.unmodeled',
  },
};
