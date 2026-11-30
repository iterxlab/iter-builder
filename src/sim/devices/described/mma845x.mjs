/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 mma8451、mma8452 两份描述文件（NXP/Freescale MMA8451Q 14 位 / MMA8452Q 12 位三轴加速度计，I2C），同一 family() 生成，
 *           由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的寄存器指针型加速度计；依据 Freescale《MMA8451Q》Rev. 8.1（10/2013）与《MMA8452Q》Rev. 8.1（10/2013）两份数据手册：
 *        chips 另收不带封装后缀的写法 MMA8451 / MMA8452：两份手册的器件只有 Q（QFN 封装）一种订货型号，商品与模块丝印常省略 Q，不是另一颗芯片。
 *        地址 SA0 = 1 → 0x1D（出厂缺省）、SA0 = 0 → 0x1C（8451 表 10 / 8452 “slave address”节）；WHO_AM_I（0x0D）8451 = 0x1A、8452 = 0x2A。
 *        寄存器表与缺省值（8451 表 12 / 8452 表 11）：PL_CFG 0x80、PL_BF_ZCOMP 0x44、P_L_THS 0x84，其余 0；标“读回 0x00”的保留地址（0x07–0x08、0x19–0x1C、0x40–0x7F）读 0；
 *        8452 没有 FIFO（没有 F_SETUP 0x09、TRIG_CFG 0x0A），PL_BF_ZCOMP / P_L_THS 只读。
 *        自增（表 12 / 表 11）：06h → 00h，31h → 0Dh；CTRL_REG1 的 F_READ = 1 时 01h → 03h → 05h → 00h，跳过低字节；其余加一。
 *        数据（Data Registers 节）：补码，8451 14 位放在 bit15..2、8452 12 位放在 bit15..4；灵敏度 FS = 00/01/10 → 8451 4096/2048/1024、8452 1024/512/256 counts/g，FS = 11 保留（表 21）；
 *        量程 −FS..+FS − 1 LSB，超出钳位；LSB 只能紧跟它的 MSB 读，MSB 读出时锁住这一对（同一采样）。
 *        STATUS（表 13）：新采样置 xDR 与 ZYXDR，上一组没读完又来新采样置 xOW / ZYXOW；读 OUT_x_MSB 清 xDR、xOW，三个 MSB 都读过后清 ZYXDR、ZYXOW。
 *        CTRL_REG1（表 61–63）：DR 选 ODR 800/400/200/100/50/12.5/6.25/1.56 Hz（周期 1.25/2.5/5/10/20/80/160/640 ms）；LNOISE = 1 时最大可测 ±4 g；ACTIVE 进入测量。
 *        STANDBY → ACTIVE 时注 (2) 的寄存器清零（STATUS、OUT、SYSMOD、INT_SOURCE、各事件源）；首个采样在 Ton1 = 2/ODR + 1 ms，之后每个周期一个（电气特性表）。
 *        注 (4) 的寄存器只能在 STANDBY 改（CTRL_REG1 的 ACTIVE 位与 CTRL_REG2 的 RST 位除外），ACTIVE 时写入被忽略。
 *        CTRL_REG2：RST 写 1 立即复位全部寄存器，引导结束 RST 读回 0；引导时间取 Tbt 典型 350 µs。上电同样 Tbt 后 I2C 才就绪（这期间地址头 NACK）。
 *        SYSMOD（表 18）：00 STANDBY、01 WAKE。INT_SOURCE（表 19）：SRC_DRDY = (ZYXDR | ZYXOW) 且 INT_EN_DRDY，读 X/Y/Z 数据清除。
 *        INT1/INT2 脚（CTRL_REG3 表 68、CTRL_REG4 表 69、CTRL_REG5 表 70）：DRDY 按 INT_CFG_DRDY 送 INT1 或 INT2；IPOL = 0 低有效；PP_OD = 0 推挽、1 开漏（开漏只拉低）。
 *        OFF_X/Y/Z（6.9 节）：补码、2 mg/LSB。
 *        数据手册没写的按最少假设：码值 = round((加速度 + 偏移) × counts/g)，LNOISE 时先钳在 ±4 g；取每个采样周期结束时的输入；RST 引导期间 I2C 照常应答、RST 位读 1。
 *        不建模（写入使能时计 unmodeled，相关源寄存器读 0）：FIFO（F_SETUP F_MODE ≠ 0，8451）、横竖屏检测（PL_CFG PL_EN）、自由落体/运动、瞬态、单击/双击（各 CFG 的轴使能位）、
 *        DRDY 以外的中断使能、自动睡眠（CTRL_REG2 SLPE）、自测（ST）、高通输出（XYZ_DATA_CFG HPF_OUT）、保留量程 FS = 11（不落）；
 *        MODS/SMODS 只影响噪声与电流（表 66–67），照存不改数据；不按 MSB 直接读 LSB 计 unmodeled。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const PERIOD = ['r.ctrl1', ['shr', 3], ['and', 7], ['table', { lit: [1250, 2500, 5000, 10000, 20000, 80000, 160000, 640000] }]];
const ACTIVE = ['r.ctrl1', ['and', 1], ['ne', 0]];
const STANDBY = [ACTIVE, ['not']];
const F_READ = ['r.ctrl1', ['and', 2], ['ne', 0]];
const LNOISE = ['r.ctrl1', ['and', 4], ['ne', 0]];
/* SRC_DRDY（表 19）：ZYXDR 或 ZYXOW 且 INT_EN_DRDY */
const DRDY = ['r.status', ['and', 0x88], ['ne', 0], ['if', ['r.ctrl4', ['and', 1], ['ne', 0]], false]];
const intPin = (one) => {
  const routed = ['r.ctrl5', ['and', 1], ['eq', one ? 1 : 0]];
  const asserted = [DRDY, ['if', routed, false]];
  /* 有效电平 = IPOL；推挽驱动电平，开漏只在低时拉低 */
  const level = [asserted, ['if', ['r.ctrl3', ['shr', 1], ['and', 1]], ['r.ctrl3', ['shr', 1], ['and', 1], ['xor', 1]]]];
  return { kind: 'digital', drive: ['r.ctrl3', ['and', 1], ['eq', 1], ['if', [level, ['eq', 0], ['if', 0, null]], level]] };
};
const CLEAR_LSB = { reg: 'lsbNext', set: 0 };

function family({ type, chip, alias, who, bits, countsPerG, fifo, plReadOnly, anytime, sheet }) {
  const shift = 16 - bits; const half = 2 ** (bits - 1);
  const CPG = ['r.xyzcfg', ['and', 3], ['table', { lit: countsPerG }]];
  const axis = (q, ofs) => [
    q, ['add', [`r.${ofs}`, ['signed', 8], ['mul', 0.002]]], ['clamp', [LNOISE, ['if', -4, -1e9]], [LNOISE, ['if', 4, 1e9]]],
    ['mul', CPG], ['round'], ['clamp', -half, half - 1], ['twos', bits], ['shl', shift], ['and', 0xffff],
  ];
  const FIELDS = { x: axis('q.x', 'offx'), y: axis('q.y', 'offy'), z: axis('q.z', 'offz') };
  /* 新采样：上一组还没读的轴置 xOW，ZYXDR 仍在置 ZYXOW；再置 xDR 与 ZYXDR */
  const SAMPLE = [
    { reg: 'status', set: ['r.status', ['and', 0x07], ['shl', 4], ['or', ['r.status', ['and', 0x08], ['shl', 4]]], ['or', 'r.status'], ['or', 0x0f]] },
    { reg: 'dx', set: 'f.x' }, { reg: 'dy', set: 'f.y' }, { reg: 'dz', set: 'f.z' },
  ];
  /* 读 OUT_x_MSB：锁住这一对的低字节，清该轴 DR/OW；三个 DR 都清了再清 ZYXDR/ZYXOW */
  const msb = (at, reg, bit) => ({
    at, register: reg, access: 'r', read: [`r.${reg}`, ['shr', 8]],
    next: at === 0x01 ? [F_READ, ['if', 0x03, 0x02]] : at === 0x03 ? [F_READ, ['if', 0x05, 0x04]] : [F_READ, ['if', 0x00, 0x06]],
    onRead: [
      { reg: 'lx', set: [`r.${reg}`, ['and', 0xff]] }, { reg: 'lsbNext', set: at + 1 },
      { reg: 'status', set: ['r.status', ['andNot', bit | (bit << 4)]] },
      { if: ['r.status', ['and', 0x07], ['eq', 0]], then: [{ reg: 'status', set: ['r.status', ['andNot', 0x88]] }] },
    ],
  });
  const lsb = (at) => ({
    at, register: 'lx', access: 'r', ...(at === 0x06 ? { next: 0x00 } : {}),
    onRead: [{ if: ['r.lsbNext', ['ne', at]], then: [{ unmodeled: 'OUT_x_LSB read without its MSB right before (random LSB access is not possible)' }] }, CLEAR_LSB],
  });
  const plain = (at, register, extra = {}) => ({ at, register, onRead: [CLEAR_LSB], ...(anytime.includes(at) ? {} : { writeWhen: STANDBY }), ...extra });
  const engineCfg = (at, register, mask, what) => plain(at, register, { onWrite: [{ if: ['v', ['and', mask], ['ne', 0]], then: [{ unmodeled: `${what} is not modeled` }] }] });
  const reserved = (at) => ({ at, register: 'zero', access: 'r', onRead: [CLEAR_LSB] });
  /* STANDBY → ACTIVE：注 (2) 的寄存器清零，首个采样在 2/ODR + 1 ms */
  const ACTIVATE = [{ reg: 'status', set: 0 }, { reg: 'dx', set: 0 }, { reg: 'dy', set: 0 }, { reg: 'dz', set: 0 }, { reg: 'lx', set: 0 }, CLEAR_LSB, { program: 'wake' }];
  const registers = {
    status: { reset: 0 }, dx: { reset: 0 }, dy: { reset: 0 }, dz: { reset: 0 }, lx: { reset: 0 }, lsbNext: { reset: 0 }, zero: { reset: 0 },
    xyzcfg: { reset: 0 }, hpf: { reset: 0 }, plcfg: { reset: 0x80 }, plcount: { reset: 0 }, plbf: { reset: 0x44 }, plths: { reset: 0x84 },
    ffmtcfg: { reset: 0 }, ffmtths: { reset: 0 }, ffmtcount: { reset: 0 }, trcfg: { reset: 0 }, trths: { reset: 0 }, trcount: { reset: 0 },
    pulsecfg: { reset: 0 }, pthsx: { reset: 0 }, pthsy: { reset: 0 }, pthsz: { reset: 0 }, tmlt: { reset: 0 }, ltcy: { reset: 0 }, wind: { reset: 0 }, aslp: { reset: 0 },
    ctrl1: { reset: 0 }, ctrl2: { reset: 0 }, ctrl3: { reset: 0 }, ctrl4: { reset: 0 }, ctrl5: { reset: 0 }, offx: { reset: 0 }, offy: { reset: 0 }, offz: { reset: 0 },
    wasActive: { reset: 0 }, ...(fifo ? { fsetup: { reset: 0 }, trigcfg: { reset: 0 } } : {}),
  };
  return {
    type,
    title: `NXP ${chip} ${bits}-bit 3-axis accelerometer (I2C)`,
    chips: [chip, alias],
    datasheet: [{
      name: `Freescale ${chip} Data Sheet: Technical Data`, version: 'Rev. 8.1, 10/2013', url: sheet.url,
      sections: [`${sheet.address} (address 0x1D / 0x1C)`, `${sheet.map} (register map, defaults, auto-increment, notes on STANDBY/ACTIVE)`, sheet.status,
        'Data Registers 0x01–0x06 (left-justified two\'s complement, LSB only after MSB)', 'Mechanical characteristics (sensitivity counts/g per FS)', 'Electrical characteristics (Tbt boot time, Ton1 = 2/ODR + 1 ms)',
        '0x0B SYSMOD', '0x0C INT_SOURCE (SRC_DRDY)', '0x0D WHO_AM_I', '0x0E XYZ_DATA_CFG (FS, HPF_OUT)', '0x11 PL_CFG', '0x2A CTRL_REG1 (DR, LNOISE ±4 g, F_READ, ACTIVE)',
        '0x2B CTRL_REG2 (ST, RST, SMODS, SLPE, MODS)', '0x2C–0x2E CTRL_REG3–5 (IPOL, PP_OD, interrupt enable and routing)', '6.9 user offset registers 0x2F–0x31 (2 mg/LSB)'],
    }],
    address: { default: 0x1d, allowed: [0x1d, 0x1c], hint: '0x1d (SA0 high, factory default) | 0x1c (SA0 low)' },
    quantities: {
      x: { min: -16, max: 16, default: 0, unit: 'g', description: 'Acceleration along X.' },
      y: { min: -16, max: 16, default: 0, unit: 'g', description: 'Acceleration along Y.' },
      z: { min: -16, max: 16, default: 1, unit: 'g', description: 'Acceleration along Z.' },
    },
    registers,
    labels: { booting: false },
    measurements: {
      first: { timeUs: [PERIOD, ['mul', 2], ['add', 1000]], sample: 'end', fields: FIELDS },
      next: { timeUs: PERIOD, sample: 'end', fields: FIELDS },
      boot: { timeUs: 350, sample: 'end', fields: {} },
    },
    programs: {
      wake: { start: 'acc', measure: 'first', repeat: 'once', done: SAMPLE, then: [{ program: 'run' }] },
      run: { start: 'acc', measure: 'next', repeat: 'continuous', done: SAMPLE },
      powerBoot: { start: 'boot', measure: 'boot', repeat: 'once', done: [{ label: { booting: false } }] },
      rstBoot: { start: 'boot', measure: 'boot', repeat: 'once', done: [{ reg: 'ctrl2', set: 0 }] },
    },
    powerUp: [{ label: { booting: true } }, { program: 'powerBoot' }],
    nack: { read: 'l.booting', write: 'l.booting' },
    pins: { int1: intPin(true), int2: intPin(false) },
    protocol: 'register',
    pointer: { bytes: 1, increment: 'next' },
    map: [
      { at: 0x00, register: 'status', access: 'r', onRead: [CLEAR_LSB] },
      msb(0x01, 'dx', 1), lsb(0x02), msb(0x03, 'dy', 2), lsb(0x04), msb(0x05, 'dz', 4), lsb(0x06),
      reserved(0x07), reserved(0x08),
      ...(fifo ? [
        engineCfg(0x09, 'fsetup', 0xc0, 'FIFO (F_SETUP F_MODE != 0)'),
        plain(0x0a, 'trigcfg'),
      ] : []),
      { at: 0x0b, register: 'zero', access: 'r', read: [ACTIVE, ['if', 1, 0]], onRead: [CLEAR_LSB] },
      { at: 0x0c, register: 'zero', access: 'r', read: [DRDY, ['if', 1, 0]], onRead: [CLEAR_LSB] },
      { at: 0x0d, register: 'zero', access: 'r', read: who, onRead: [CLEAR_LSB] },
      plain(0x0e, 'xyzcfg', {
        writable: 0,
        onWrite: [
          { if: ['v', ['and', 3], ['eq', 3]], then: [{ unmodeled: 'reserved full-scale FS = 11 (not stored)' }], else: [{ reg: 'xyzcfg', set: ['v', ['and', 0x13]] }] },
          { if: ['v', ['and', 0x10], ['ne', 0]], then: [{ unmodeled: 'high-pass filtered output (HPF_OUT) is not modeled' }] },
        ],
      }),
      plain(0x0f, 'hpf', { writable: 0x33 }),
      { at: 0x10, register: 'zero', access: 'r', onRead: [CLEAR_LSB] },
      engineCfg(0x11, 'plcfg', 0x40, 'portrait/landscape detection (PL_EN)'),
      plain(0x12, 'plcount'),
      plain(0x13, 'plbf', plReadOnly ? { access: 'r' } : {}),
      plain(0x14, 'plths', plReadOnly ? { access: 'r' } : {}),
      engineCfg(0x15, 'ffmtcfg', 0x38, 'freefall/motion detection'),
      { at: 0x16, register: 'zero', access: 'r', onRead: [CLEAR_LSB] },
      plain(0x17, 'ffmtths'), plain(0x18, 'ffmtcount'),
      reserved(0x19), reserved(0x1a), reserved(0x1b), reserved(0x1c),
      engineCfg(0x1d, 'trcfg', 0x0e, 'transient detection'),
      { at: 0x1e, register: 'zero', access: 'r', onRead: [CLEAR_LSB] },
      plain(0x1f, 'trths'), plain(0x20, 'trcount'),
      engineCfg(0x21, 'pulsecfg', 0x3f, 'single/double pulse (tap) detection'),
      { at: 0x22, register: 'zero', access: 'r', onRead: [CLEAR_LSB] },
      plain(0x23, 'pthsx'), plain(0x24, 'pthsy'), plain(0x25, 'pthsz'), plain(0x26, 'tmlt'), plain(0x27, 'ltcy'), plain(0x28, 'wind'), plain(0x29, 'aslp'),
      {
        /* ACTIVE 时只有 ACTIVE 位能改；进入 ACTIVE 清注 (2) 的寄存器并开始采样，回 STANDBY 停止 */
        at: 0x2a, register: 'ctrl1', writable: 0, onRead: [CLEAR_LSB],
        onWrite: [
          { reg: 'wasActive', set: ['r.ctrl1', ['and', 1]] },
          { reg: 'ctrl1', set: [ACTIVE, ['if', ['r.ctrl1', ['andNot', 1], ['or', ['v', ['and', 1]]]], 'v']] },
          { if: [ACTIVE, ['if', ['r.wasActive', ['eq', 0]], false]], then: ACTIVATE },
          { if: [STANDBY, ['if', ['r.wasActive', ['eq', 1]], false]], then: [{ stop: 'acc' }] },
        ],
      },
      {
        at: 0x2b, register: 'ctrl2', writable: 0, onRead: [CLEAR_LSB],
        onWrite: [{
          if: ['v', ['and', 0x40], ['ne', 0]],
          then: [{ reset: true }, { reg: 'ctrl2', set: 0x40 }, { program: 'rstBoot' }],
          else: [{
            if: STANDBY,
            then: [
              { reg: 'ctrl2', set: ['v', ['and', 0x9f]] },
              { if: ['v', ['and', 0x80], ['ne', 0]], then: [{ unmodeled: 'self-test (ST) is not modeled' }] },
              { if: ['v', ['and', 0x04], ['ne', 0]], then: [{ unmodeled: 'auto-SLEEP (SLPE) is not modeled' }] },
            ],
          }],
        }],
      },
      plain(0x2c, 'ctrl3', { writable: 0xfb }),
      engineCfg(0x2d, 'ctrl4', 0xfc, 'interrupt sources other than data-ready'),
      plain(0x2e, 'ctrl5', { writable: 0xfd }),
      plain(0x2f, 'offx'), plain(0x30, 'offy'), plain(0x31, 'offz', { next: 0x0d }),
      ...Array.from({ length: 0x40 }, (_, i) => reserved(0x40 + i)),
    ],
    state: {
      x: 'q.x', y: 'q.y', z: 'q.z', dataX: 'r.dx', dataY: 'r.dy', dataZ: 'r.dz', status: 'r.status', active: ACTIVE, ctrl1: 'r.ctrl1', xyzcfg: 'r.xyzcfg',
      measurements: 'c.measurements', writes: 'c.writes', ignored: 'c.ignored', unmodeled: 'c.unmodeled',
    },
  };
}

export const mma8451 = family({
  type: 'mma8451', chip: 'MMA8451Q', alias: 'MMA8451', who: 0x1a, bits: 14, countsPerG: [4096, 2048, 1024], fifo: true, plReadOnly: false,
  anytime: [0x09, 0x12, 0x17, 0x18, 0x1f, 0x20, 0x23, 0x24],
  sheet: { url: 'https://cdn-shop.adafruit.com/datasheets/MMA8451Q-1.pdf', address: 'Table 10', map: 'Table 12', status: 'Table 13 (STATUS, F_MODE = 00)' },
});
export const mma8452 = family({
  type: 'mma8452', chip: 'MMA8452Q', alias: 'MMA8452', who: 0x2a, bits: 12, countsPerG: [1024, 512, 256], fifo: false, plReadOnly: true,
  anytime: [0x1d],
  sheet: { url: 'https://cdn.sparkfun.com/datasheets/Sensors/Accelerometers/MMA8452Q-rev8.1.pdf', address: 'I2C slave address section', map: 'Table 11', status: 'Table 12 (STATUS)' },
});
