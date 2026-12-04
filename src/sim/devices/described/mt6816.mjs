/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 mt6816 描述文件（MagnTek MT6816 14 位磁旋转编码器，只走四线 SPI），由 ./engine 的 describedSpiDevice 变成设备定义（type mt6816）。
 * [POS]: sim/devices/described 的 SPI 磁编码器；依据 MagnTek《MT6816 Magnetic Angle Encoder IC》Datasheet Rev. 2.1（2019）：
 *        - SPI 接口（SPI Interface 节）：模式 3（CPOL = 1，CPHA = 1），MSB 在前，CSN 低有效；头字节 bit7 = R/W（1 读、0 写），bit6..0 = 寄存器地址，
 *          头字节期间 SDO 驱动低电平 0x00（支持 16 位单寄存器读 0x8300 / 0x8400 / 0x8500 与 CSN 保持低的连续突发读）。
 *        - 角度与诊断寄存器（Register Map 节）：
 *          0x03：Angle[13:6]；
 *          0x04：bit7..2 = Angle[5:0]，bit1 = No_Mag_Warning（磁场过弱/无磁置 1），bit0 = PC（偶校验位，使 0x03[7:0] 与 0x04[7:0] 共 16 位中 1 的个数为偶数）；
 *          0x05：bit3 = Over_Speed（超速报警标志，其余保留位读 0）。
 *        - 物理量：angle（磁铁角度 0..360°，14 位码 = floor(angle / 360 × 16384) mod 16384）、noMag（无磁/弱磁标志）、overSpeed（超速标志）。
 *        - 一致性：读 0x03 时锁存对应的 0x04 字节，确保两笔独立 16 位 SPI 事务读出的 14 位角度与偶校验位属于同一次采样。
 *        - 不建模（计 unmodeled）：OTP 配置与编程（ABZ/UVW/PWM 输出、零位、方向、3 线 SPI 切换等），访问 0x03..0x05 之外的地址计 unmodeled；写只读角度寄存器计 ignored。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const set = (reg, value) => ({ reg, set: value });
const ANGLE_CODE = ['q.angle', ['div', 360], ['mul', 16384], ['floor'], ['and', 0x3fff]];

/* 偶校验（PC）：0x03[7:0] + 0x04[7:1] 共 15 位按位异或折叠，奇数个 1 时 PC = 1，使整 16 位字含偶数个 1 */
const UPDATE = [
  set('angleCode', ANGLE_CODE),
  set('word15', ['r.angleCode', ['shl', 1], ['or', ['q.noMag', ['if', 1, 0]]]]),
  set('p1', ['r.word15', ['xor', ['r.word15', ['shr', 8]]]]),
  set('p2', ['r.p1', ['xor', ['r.p1', ['shr', 4]]]]),
  set('p3', ['r.p2', ['xor', ['r.p2', ['shr', 2]]]]),
  set('parity', ['r.p3', ['xor', ['r.p3', ['shr', 1]]], ['and', 1]]),
  set('reg03', ['r.angleCode', ['shr', 6], ['and', 0xff]]),
  set('reg04', ['r.angleCode', ['and', 0x3f], ['shl', 2], ['or', ['q.noMag', ['if', 2, 0]]], ['or', 'r.parity']]),
  set('reg05', ['q.overSpeed', ['if', 0x08, 0]]),
];

export default {
  type: 'mt6816',
  title: 'MagnTek MT6816 14-bit magnetic angle encoder (4-wire SPI mode 3)',
  chips: ['MT6816'],
  datasheet: [{
    name: 'MagnTek MT6816 Magnetic Angle Encoder IC',
    version: 'Rev. 2.1 (2019)',
    url: 'https://www.magntek.com.cn/upload/MT6816_Datasheet.pdf',
    sections: [
      'SPI Interface (4-wire SPI mode 3, CPOL = 1, CPHA = 1, bit7 R/W, bit6..0 register address, 16-bit and burst read)',
      'Register Map (0x03 Angle[13:6], 0x04 Angle[5:0] / No_Mag_Warning / PC even parity, 0x05 Over_Speed)',
    ],
  }],
  quantities: {
    angle: { min: 0, max: 360, default: 0, unit: '°', description: 'Magnet angle (0..360°); 14-bit code = floor(angle / 360 * 16384) mod 16384.' },
    noMag: { type: 'boolean', default: false, description: 'Weak or missing magnetic field warning flag (register 0x04 bit 1, No_Mag_Warning).' },
    overSpeed: { type: 'boolean', default: false, description: 'Rotational over-speed warning flag (register 0x05 bit 3, Over_Speed).' },
  },
  registers: {
    angleCode: { reset: 0 }, word15: { reset: 0 }, p1: { reset: 0 }, p2: { reset: 0 }, p3: { reset: 0 }, parity: { reset: 0 },
    reg03: { reset: 0 }, reg04: { reset: 0 }, latched04: { reset: 0 }, hasLatch: { reset: 0 }, reg05: { reset: 0 },
  },
  powerUp: UPDATE,
  onSet: UPDATE,
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next', wrap: 0x80 },
  spi: {
    mode: 3,
    header: { read: { mask: 0x80, match: 0x80 }, burst: 'always', address: { mask: 0x7f } },
    headerMiso: 0x00,
  },
  map: [
    { at: 0x03, register: 'reg03', access: 'r', onRead: [set('latched04', 'r.reg04'), set('hasLatch', 1)] },
    { at: 0x04, register: 'reg04', access: 'r', read: ['r.hasLatch', ['ne', 0], ['if', 'r.latched04', 'r.reg04']], onRead: [set('hasLatch', 0)] },
    { at: 0x05, register: 'reg05', access: 'r' },
  ],
  state: {
    angle: 'q.angle', noMag: 'q.noMag', overSpeed: 'q.overSpeed',
    code: 'r.angleCode', parity: 'r.parity', reg03: 'r.reg03', reg04: 'r.reg04', reg05: 'r.reg05',
    writes: 'c.writes', ignored: 'c.ignored', unmodeled: 'c.unmodeled',
  },
};
