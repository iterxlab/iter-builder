/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 icm20948 描述文件（TDK InvenSense ICM-20948 9 轴 IMU，I2C 与四线 SPI），由 ./engine 的 describedDevice（icm20948）与 describedSpiDevice（icm20948-spi）变成设备定义。
 * [POS]: sim/devices/described 的多银行寄存器指针型 9 轴 IMU（6 轴 MEMS + 片内 AK09916 磁力计）；依据 TDK InvenSense《ICM-20948 World's Lowest Power 9-Axis MEMS MotionTracking Device》DS-000189 Rev 1.3：
 *        - 接口：I2C 地址 0x69（AD0 高，默认）/ 0x68（AD0 低）（§6.4）；四线 SPI 模式 0/3，头字节 bit7 = 1 读 / 0 写、bits 6:0 = 寄存器地址，连续时钟自动递增（§6.3）。
 *        - 寄存器银行切换（REG_BANK_SEL 0x7F，bits [5:4] = USER_BANK 0..3，所有 Bank 均可见）：
 *          * Bank 0：WHO_AM_I(0x00) = 0xEA、USER_CTRL(0x03)、LP_CONFIG(0x05 = 0x40)、PWR_MGMT_1(0x06 = 0x41，上电睡眠 SLEEP=1、CLKSEL=1；bit7 DEVICE_RESET 复位并自清)、
 *            PWR_MGMT_2(0x07)、INT_PIN_CFG(0x0F)、INT_ENABLE..3(0x10..0x13)、I2C_MST_STATUS(0x17)、INT_STATUS..3(0x19..0x1C，读清)、
 *            ACCEL_X/Y/ZOUT(0x2D..0x32)、GYRO_X/Y/ZOUT(0x33..0x38)、TEMP_OUT(0x39..0x3A，均大端 16 位补码)、
 *            EXT_SLV_SENS_DATA_00..07(0x3B..0x42，片内 AK09916 磁力计数据映射，支持按 Bank 3 I2C_SLV0 读 WIA1/WIA2 0x48/0x09 或 ST1+HXL..HZH+ST2)、
 *            FIFO 计数/控制(0x66..0x69, 0x70..0x72, 0x76)、DATA_RDY_STATUS(0x74)。
 *          * Bank 1：SELF_TEST 寄存器(0x02..0x04, 0x0E..0x10)、XA/YA/ZA_OFFS(0x14..0x1B)、TIMEBASE_CORRECTION_PLL(0x28 = 0x18)。
 *          * Bank 2：GYRO_SMPLRT_DIV(0x00)、GYRO_CONFIG_1(0x01 = 0x01，FS_SEL bits [2:1])、GYRO_CONFIG_2(0x02)、XG/YG/ZG_OFFS_USR(0x03..0x08)、ODR_ALIGN_EN(0x09)、
 *            ACCEL_SMPLRT_DIV_1/2(0x10..0x11)、ACCEL_INTEL_CTRL(0x12)、ACCEL_WOM_THR(0x13)、ACCEL_CONFIG(0x14 = 0x01，FS_SEL bits [2:1])、ACCEL_CONFIG_2(0x15)、
 *            FSYNC_CONFIG(0x52)、TEMP_CONFIG(0x53)、MOD_CTRL_USR(0x54)。
 *          * Bank 3：I2C_MST_ODR_CONFIG(0x00)、I2C_MST_CTRL(0x01)、I2C_MST_DELAY_CTRL(0x02)、I2C_SLV0..1 寄存器(0x03..0x0A)。
 *        - 换算（§3.1–§3.4，AK09916 §3.3）：
 *          * 加速度（ACCEL_FS_SEL bits[2:1]）：±2/4/8/16 g → 16384/8192/4096/2048 LSB/g；
 *          * 陀螺仪（GYRO_FS_SEL bits[2:1]）：±250/500/1000/2000 dps → 131/65.5/32.8/16.4 LSB/dps；
 *          * 温度：333.87 LSB/°C，21 °C 为 0 LSB；
 *          * 片内磁力计 AK09916：0.15 µT/LSB（小端 16 位补码，钳位 ±32752）。
 *        - 采样率：默认 1125 Hz / (1 + GYRO_SMPLRT_DIV)（888.89 µs × (1 + div)）；SLEEP = 0 且 CLKSEL != 7 时连续采样。
 *        - 不建模：DMP、FIFO 缓冲内容、自检响应、偏置寄存器参与输出、独立 I2C 旁路模式在总线上新增 0x0C 端点、WOM/LP 占空比循环与 INT 电气脚。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const BANK = ['r.regBankSel', ['shr', 4], ['and', 3]];
const ACCEL_LSB = ['r.b2AccelConfig', ['shr', 1], ['and', 3], ['table', { lit: [16384, 8192, 4096, 2048] }]];
const GYRO_LSB = ['r.b2GyroConfig1', ['shr', 1], ['and', 3], ['table', { lit: [131, 65.5, 32.8, 16.4] }]];

const SLEEP = ['r.b0PwrMgmt1', ['and', 0x40], ['ne', 0]];
const CLK_STOP = ['r.b0PwrMgmt1', ['and', 7], ['eq', 7]];
const RUNNING = [SLEEP, ['if', false, [CLK_STOP, ['not']]]];

const PERIOD = ['r.b2GyroSmplrtDiv', ['add', 1], ['mul', 1000000 / 1125]];

const code16 = (q, lsb) => [q, ['mul', lsb], ['round'], ['clamp', -32768, 32767], ['twos', 16]];
const tempCode = ['q.temperature', ['sub', 21], ['mul', 333.87], ['round'], ['clamp', -32768, 32767], ['twos', 16]];
const magCode = (q) => [q, ['div', 0.15], ['round'], ['clamp', -32752, 32752], ['twos', 16]];

const SAMPLE = [
  { if: ['r.b0PwrMgmt2', ['and', 0x20], ['eq', 0]], then: [{ reg: 'ax', set: 'f.ax' }] },
  { if: ['r.b0PwrMgmt2', ['and', 0x10], ['eq', 0]], then: [{ reg: 'ay', set: 'f.ay' }] },
  { if: ['r.b0PwrMgmt2', ['and', 0x08], ['eq', 0]], then: [{ reg: 'az', set: 'f.az' }] },
  { if: ['r.b0PwrMgmt2', ['and', 0x04], ['eq', 0]], then: [{ reg: 'gx', set: 'f.gx' }] },
  { if: ['r.b0PwrMgmt2', ['and', 0x02], ['eq', 0]], then: [{ reg: 'gy', set: 'f.gy' }] },
  { if: ['r.b0PwrMgmt2', ['and', 0x01], ['eq', 0]], then: [{ reg: 'gz', set: 'f.gz' }] },
  { if: ['r.b0PwrMgmt1', ['and', 0x08], ['eq', 0]], then: [{ reg: 'temp', set: 'f.temp' }] },
  { reg: 'mx', set: 'f.mx' },
  { reg: 'my', set: 'f.my' },
  { reg: 'mz', set: 'f.mz' },
  { reg: 'b0IntStatus1', set: ['r.b0IntStatus1', ['or', 1]] },
  { reg: 'b0DataRdyStatus', set: 0x0f },
];

const SYNC_RUN = [{ if: RUNNING, then: [{ program: 'run' }], else: [{ stop: 'imu' }] }];
const ANY_CLEAR = [{ if: ['r.b0IntPinCfg', ['and', 0x10], ['ne', 0]], then: [{ reg: 'b0IntStatus', set: 0 }, { reg: 'b0IntStatus1', set: 0 }] }];

const bankRead = (b0, b1 = 0, b2 = 0, b3 = 0) => [
  BANK, ['eq', 0], ['if', b0, [
    BANK, ['eq', 1], ['if', b1, [
      BANK, ['eq', 2], ['if', b2, b3],
    ]],
  ]],
];

const bankWrite = (handlers) => {
  const step = (b) => {
    const body = handlers[b] ?? [];
    if (b === 3) return body;
    return [{ if: [BANK, ['eq', b]], then: body, else: step(b + 1) }];
  };
  return step(0);
};

const wr = (reg, mask = 0xff, extra = []) => [{ reg, set: mask === 0xff ? 'v' : ['v', ['and', mask]] }, ...extra];
const banked = (at, reads, writes, onRead = []) => ({
  at, register: 'scratch', writable: 0,
  read: bankRead(reads[0] ?? 0, reads[1] ?? 0, reads[2] ?? 0, reads[3] ?? 0),
  onWrite: bankWrite(writes),
  ...(onRead.length ? { onRead } : {}),
});

/* EXT_SLV_SENS_DATA_00..07：依据 Bank 3 I2C_SLV0_ADDR / I2C_SLV0_REG 反映片内 AK09916 磁力计 */
const IS_MAG_READ = ['r.b3Slv0Addr', ['eq', 0x8c]];
const SLV0_WIA2 = [IS_MAG_READ, ['if', ['r.b3Slv0Reg', ['eq', 0x01]], false]];
const SLV0_WIA1 = [IS_MAG_READ, ['if', ['r.b3Slv0Reg', ['eq', 0x00]], false]];
const SLV0_HXL = [IS_MAG_READ, ['if', ['r.b3Slv0Reg', ['eq', 0x11]], false]];

const hiByte = (reg) => [`r.${reg}`, ['shr', 8], ['and', 0xff]];
const loByte = (reg) => [`r.${reg}`, ['and', 0xff]];

const extRead = [
  /* 00 */ [SLV0_WIA2, ['if', 0x09, [SLV0_WIA1, ['if', 0x48, [SLV0_HXL, ['if', loByte('mx'), 0x01]]]]]],
  /* 01 */ [SLV0_WIA1, ['if', 0x09, [SLV0_HXL, ['if', hiByte('mx'), loByte('mx')]]]],
  /* 02 */ [SLV0_HXL, ['if', loByte('my'), hiByte('mx')]],
  /* 03 */ [SLV0_HXL, ['if', hiByte('my'), loByte('my')]],
  /* 04 */ [SLV0_HXL, ['if', loByte('mz'), hiByte('my')]],
  /* 05 */ [SLV0_HXL, ['if', hiByte('mz'), loByte('mz')]],
  /* 06 */ [SLV0_HXL, ['if', 0x00, hiByte('mz')]],
  /* 07 */ 0x00,
];

const dataByte = (at, reg, shift) => ({
  at, register: reg, access: 'r',
  read: [BANK, ['eq', 0], ['if', [`r.${reg}`, ['shr', shift], ['and', 0xff]], 0]],
  onRead: [{ if: [BANK, ['eq', 0]], then: ANY_CLEAR }],
});

const registers = {
  scratch: { reset: 0 },
  regBankSel: { reset: 0x00 },
  /* Bank 0 */
  b0WhoAmI: { reset: 0xea },
  b0UserCtrl: { reset: 0x00 },
  b0LpConfig: { reset: 0x40 },
  b0PwrMgmt1: { reset: 0x41 },
  b0PwrMgmt2: { reset: 0x00 },
  b0IntPinCfg: { reset: 0x00 },
  b0IntEnable: { reset: 0x00 },
  b0IntEnable1: { reset: 0x00 },
  b0IntEnable2: { reset: 0x00 },
  b0IntEnable3: { reset: 0x00 },
  b0I2cMstStatus: { reset: 0x00 },
  b0IntStatus: { reset: 0x00 },
  b0IntStatus1: { reset: 0x00 },
  b0IntStatus2: { reset: 0x00 },
  b0IntStatus3: { reset: 0x00 },
  ax: { reset: 0 }, ay: { reset: 0 }, az: { reset: 0 },
  gx: { reset: 0 }, gy: { reset: 0 }, gz: { reset: 0 },
  temp: { reset: 0 },
  mx: { reset: 0 }, my: { reset: 0 }, mz: { reset: 0 },
  b0FifoEn1: { reset: 0 }, b0FifoEn2: { reset: 0 }, b0FifoRst: { reset: 0 }, b0FifoMode: { reset: 0 },
  b0FifoCountH: { reset: 0 }, b0FifoCountL: { reset: 0 }, b0FifoRw: { reset: 0 },
  b0DataRdyStatus: { reset: 0 }, b0FifoCfg: { reset: 0 },
  /* Bank 1 */
  b1StXg: { reset: 0 }, b1StYg: { reset: 0 }, b1StZg: { reset: 0 },
  b1StXa: { reset: 0 }, b1StYa: { reset: 0 }, b1StZa: { reset: 0 },
  b1XaOffH: { reset: 0 }, b1XaOffL: { reset: 0 },
  b1YaOffH: { reset: 0 }, b1YaOffL: { reset: 0 },
  b1ZaOffH: { reset: 0 }, b1ZaOffL: { reset: 0 },
  b1TimebasePll: { reset: 0x18 },
  /* Bank 2 */
  b2GyroSmplrtDiv: { reset: 0x00 },
  b2GyroConfig1: { reset: 0x01 },
  b2GyroConfig2: { reset: 0x00 },
  b2XgOffH: { reset: 0 }, b2XgOffL: { reset: 0 },
  b2YgOffH: { reset: 0 }, b2YgOffL: { reset: 0 },
  b2ZgOffH: { reset: 0 }, b2ZgOffL: { reset: 0 },
  b2OdrAlignEn: { reset: 0 },
  b2AccelSmplrtDiv1: { reset: 0 }, b2AccelSmplrtDiv2: { reset: 0 },
  b2AccelIntelCtrl: { reset: 0 }, b2AccelWomThr: { reset: 0 },
  b2AccelConfig: { reset: 0x01 }, b2AccelConfig2: { reset: 0x00 },
  b2FsyncConfig: { reset: 0 }, b2TempConfig: { reset: 0 }, b2ModCtrlUsr: { reset: 0 },
  /* Bank 3 */
  b3I2cMstOdrCfg: { reset: 0 }, b3I2cMstCtrl: { reset: 0 }, b3I2cMstDelayCtrl: { reset: 0 },
  b3Slv0Addr: { reset: 0 }, b3Slv0Reg: { reset: 0 }, b3Slv0Ctrl: { reset: 0 }, b3Slv0Do: { reset: 0 },
  b3Slv1Addr: { reset: 0 }, b3Slv1Reg: { reset: 0 }, b3Slv1Ctrl: { reset: 0 }, b3Slv1Do: { reset: 0 },
};

export default {
  type: 'icm20948',
  title: 'TDK InvenSense ICM-20948 9-axis IMU (I2C, 4-wire SPI)',
  chips: ['ICM-20948', 'ICM20948'],
  datasheet: [{
    name: 'TDK InvenSense ICM-20948 World\'s Lowest Power 9-Axis MEMS MotionTracking Device',
    version: 'DS-000189 Rev 1.3 (June 2017)',
    url: 'https://invensense.tdk.com/wp-content/uploads/2016/06/DS-000189-ICM-20948-v1.3.pdf',
    sections: [
      '3.1–3.4 (Gyroscope, accelerometer, AK09916 magnetometer 0.15 µT/LSB and temperature sensor 333.87 LSB/°C @ 21 °C)',
      '6.3–6.4 (SPI 4-wire modes 0/3 MSB R/W + 7-bit address; I2C address 0x68/0x69)',
      '8.1–8.4 (Register maps for User Banks 0..3 and REG_BANK_SEL at 0x7F)',
      '9–12 (WHO_AM_I 0xEA, PWR_MGMT_1 0x41, GYRO_CONFIG_1 0x01, ACCEL_CONFIG 0x01, EXT_SLV_SENS_DATA, I2C_SLV0)',
    ],
  }],
  address: { default: 0x69, allowed: [0x68, 0x69], hint: '0x68 (AD0 low) | 0x69 (AD0 high)' },
  quantities: {
    accelX: { min: -100, max: 100, default: 0, unit: 'g', description: 'Linear acceleration along X.' },
    accelY: { min: -100, max: 100, default: 0, unit: 'g', description: 'Linear acceleration along Y.' },
    accelZ: { min: -100, max: 100, default: 1, unit: 'g', description: 'Linear acceleration along Z.' },
    gyroX: { min: -10000, max: 10000, default: 0, unit: 'dps', description: 'Angular rate about X.' },
    gyroY: { min: -10000, max: 10000, default: 0, unit: 'dps', description: 'Angular rate about Y.' },
    gyroZ: { min: -10000, max: 10000, default: 0, unit: 'dps', description: 'Angular rate about Z.' },
    magX: { min: -4912, max: 4912, default: 0, unit: 'µT', description: 'Magnetic flux density along X (integrated AK09916).' },
    magY: { min: -4912, max: 4912, default: 0, unit: 'µT', description: 'Magnetic flux density along Y (integrated AK09916).' },
    magZ: { min: -4912, max: 4912, default: 0, unit: 'µT', description: 'Magnetic flux density along Z (integrated AK09916).' },
    temperature: { min: -40, max: 85, default: 25, unit: '°C', description: 'Die temperature.' },
  },
  registers,
  measurements: {
    sample: {
      timeUs: PERIOD,
      sample: 'end',
      fields: {
        ax: code16('q.accelX', ACCEL_LSB), ay: code16('q.accelY', ACCEL_LSB), az: code16('q.accelZ', ACCEL_LSB),
        gx: code16('q.gyroX', GYRO_LSB), gy: code16('q.gyroY', GYRO_LSB), gz: code16('q.gyroZ', GYRO_LSB),
        temp: tempCode,
        mx: magCode('q.magX'), my: magCode('q.magY'), mz: magCode('q.magZ'),
      },
    },
  },
  programs: {
    run: { start: 'imu', measure: 'sample', repeat: 'continuous', done: SAMPLE },
  },
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next', wrap: 0x80 },
  spi: {
    mode: [0, 3],
    header: { read: { mask: 0x80, match: 0x80 }, burst: 'always', address: { mask: 0x7f } },
  },
  map: [
    banked(0x00, ['r.b0WhoAmI', 0, 'r.b2GyroSmplrtDiv', 'r.b3I2cMstOdrCfg'], { 2: wr('b2GyroSmplrtDiv', 0xff, SYNC_RUN), 3: wr('b3I2cMstOdrCfg', 0x0f) }),
    banked(0x01, [0, 0, 'r.b2GyroConfig1', 'r.b3I2cMstCtrl'], { 2: wr('b2GyroConfig1', 0x3f, SYNC_RUN), 3: wr('b3I2cMstCtrl', 0x9f) }),
    banked(0x02, [0, 'r.b1StXg', 'r.b2GyroConfig2', 'r.b3I2cMstDelayCtrl'], { 1: wr('b1StXg'), 2: wr('b2GyroConfig2', 0x3f), 3: wr('b3I2cMstDelayCtrl', 0x9f) }),
    banked(0x03, ['r.b0UserCtrl', 'r.b1StYg', 'r.b2XgOffH', 'r.b3Slv0Addr'], { 0: wr('b0UserCtrl', 0xf0), 1: wr('b1StYg'), 2: wr('b2XgOffH'), 3: wr('b3Slv0Addr') }),
    banked(0x04, [0, 'r.b1StZg', 'r.b2XgOffL', 'r.b3Slv0Reg'], { 1: wr('b1StZg'), 2: wr('b2XgOffL'), 3: wr('b3Slv0Reg') }),
    banked(0x05, ['r.b0LpConfig', 0, 'r.b2YgOffH', 'r.b3Slv0Ctrl'], { 0: wr('b0LpConfig', 0x70), 2: wr('b2YgOffH'), 3: wr('b3Slv0Ctrl') }),
    banked(0x06, ['r.b0PwrMgmt1', 0, 'r.b2YgOffL', 'r.b3Slv0Do'], {
      0: [{ if: ['v', ['and', 0x80], ['ne', 0]], then: [{ reset: true }], else: wr('b0PwrMgmt1', 0x7f, SYNC_RUN) }],
      2: wr('b2YgOffL'), 3: wr('b3Slv0Do'),
    }),
    banked(0x07, ['r.b0PwrMgmt2', 0, 'r.b2ZgOffH', 'r.b3Slv1Addr'], { 0: wr('b0PwrMgmt2', 0x3f), 2: wr('b2ZgOffH'), 3: wr('b3Slv1Addr') }),
    banked(0x08, [0, 0, 'r.b2ZgOffL', 'r.b3Slv1Reg'], { 2: wr('b2ZgOffL'), 3: wr('b3Slv1Reg') }),
    banked(0x09, [0, 0, 'r.b2OdrAlignEn', 'r.b3Slv1Ctrl'], { 2: wr('b2OdrAlignEn', 0x01), 3: wr('b3Slv1Ctrl') }),
    banked(0x0a, [0, 0, 0, 'r.b3Slv1Do'], { 3: wr('b3Slv1Do') }),
    banked(0x0e, [0, 'r.b1StXa', 0, 0], { 1: wr('b1StXa') }),
    banked(0x0f, ['r.b0IntPinCfg', 'r.b1StYa', 0, 0], { 0: wr('b0IntPinCfg', 0xfe), 1: wr('b1StYa') }),
    banked(0x10, ['r.b0IntEnable', 'r.b1StZa', 'r.b2AccelSmplrtDiv1', 0], { 0: wr('b0IntEnable'), 1: wr('b1StZa'), 2: wr('b2AccelSmplrtDiv1', 0x0f, SYNC_RUN) }),
    banked(0x11, ['r.b0IntEnable1', 0, 'r.b2AccelSmplrtDiv2', 0], { 0: wr('b0IntEnable1', 0x01), 2: wr('b2AccelSmplrtDiv2', 0xff, SYNC_RUN) }),
    banked(0x12, ['r.b0IntEnable2', 0, 'r.b2AccelIntelCtrl', 0], { 0: wr('b0IntEnable2', 0x1f), 2: wr('b2AccelIntelCtrl', 0x03) }),
    banked(0x13, ['r.b0IntEnable3', 0, 'r.b2AccelWomThr', 0], { 0: wr('b0IntEnable3', 0x1f), 2: wr('b2AccelWomThr') }),
    banked(0x14, [0, 'r.b1XaOffH', 'r.b2AccelConfig', 0], { 1: wr('b1XaOffH'), 2: wr('b2AccelConfig', 0x3f, SYNC_RUN) }),
    banked(0x15, [0, 'r.b1XaOffL', 'r.b2AccelConfig2', 0], { 1: wr('b1XaOffL'), 2: wr('b2AccelConfig2', 0x1f) }),
    banked(0x17, ['r.b0I2cMstStatus', 'r.b1YaOffH', 0, 0], { 1: wr('b1YaOffH') }),
    banked(0x18, [0, 'r.b1YaOffL', 0, 0], { 1: wr('b1YaOffL') }),
    banked(0x19, ['r.b0IntStatus', 0, 0, 0], {}, [{ if: [BANK, ['eq', 0]], then: [{ reg: 'b0IntStatus', set: 0 }] }]),
    banked(0x1a, ['r.b0IntStatus1', 'r.b1ZaOffH', 0, 0], { 1: wr('b1ZaOffH') }, [{ if: [BANK, ['eq', 0]], then: [{ reg: 'b0IntStatus1', set: 0 }] }]),
    banked(0x1b, ['r.b0IntStatus2', 'r.b1ZaOffL', 0, 0], { 1: wr('b1ZaOffL') }, [{ if: [BANK, ['eq', 0]], then: [{ reg: 'b0IntStatus2', set: 0 }] }]),
    banked(0x1c, ['r.b0IntStatus3', 0, 0, 0], {}, [{ if: [BANK, ['eq', 0]], then: [{ reg: 'b0IntStatus3', set: 0 }] }]),
    banked(0x28, [0, 'r.b1TimebasePll', 0, 0], {}),
    dataByte(0x2d, 'ax', 8), dataByte(0x2e, 'ax', 0),
    dataByte(0x2f, 'ay', 8), dataByte(0x30, 'ay', 0),
    dataByte(0x31, 'az', 8), dataByte(0x32, 'az', 0),
    dataByte(0x33, 'gx', 8), dataByte(0x34, 'gx', 0),
    dataByte(0x35, 'gy', 8), dataByte(0x36, 'gy', 0),
    dataByte(0x37, 'gz', 8), dataByte(0x38, 'gz', 0),
    dataByte(0x39, 'temp', 8), dataByte(0x3a, 'temp', 0),
    ...extRead.map((expr, i) => ({
      at: 0x3b + i, register: 'scratch', access: 'r',
      read: [BANK, ['eq', 0], ['if', expr, 0]],
      onRead: [{ if: [BANK, ['eq', 0]], then: ANY_CLEAR }],
    })),
    banked(0x52, [0, 0, 'r.b2FsyncConfig', 0], { 2: wr('b2FsyncConfig') }),
    banked(0x53, [0, 0, 'r.b2TempConfig', 0], { 2: wr('b2TempConfig', 0x07) }),
    banked(0x54, [0, 0, 'r.b2ModCtrlUsr', 0], { 2: wr('b2ModCtrlUsr', 0x01) }),
    banked(0x66, ['r.b0FifoEn1', 0, 0, 0], { 0: wr('b0FifoEn1', 0x0f) }),
    banked(0x67, ['r.b0FifoEn2', 0, 0, 0], { 0: wr('b0FifoEn2', 0x1f) }),
    banked(0x68, ['r.b0FifoRst', 0, 0, 0], { 0: wr('b0FifoRst', 0x1f) }),
    banked(0x69, ['r.b0FifoMode', 0, 0, 0], { 0: wr('b0FifoMode', 0x1f) }),
    banked(0x70, ['r.b0FifoCountH', 0, 0, 0], {}),
    banked(0x71, ['r.b0FifoCountL', 0, 0, 0], {}),
    banked(0x72, ['r.b0FifoRw', 0, 0, 0], {}),
    banked(0x74, ['r.b0DataRdyStatus', 0, 0, 0], {}),
    banked(0x76, ['r.b0FifoCfg', 0, 0, 0], { 0: wr('b0FifoCfg', 0x01) }),
    { at: 0x7f, register: 'regBankSel', writable: 0x30 },
  ],
  state: {
    accelX: 'q.accelX', accelY: 'q.accelY', accelZ: 'q.accelZ',
    gyroX: 'q.gyroX', gyroY: 'q.gyroY', gyroZ: 'q.gyroZ',
    magX: 'q.magX', magY: 'q.magY', magZ: 'q.magZ',
    temperature: 'q.temperature',
    bank: BANK,
    dataAx: ['r.ax', ['signed', 16]], dataAy: ['r.ay', ['signed', 16]], dataAz: ['r.az', ['signed', 16]],
    dataGx: ['r.gx', ['signed', 16]], dataGy: ['r.gy', ['signed', 16]], dataGz: ['r.gz', ['signed', 16]],
    dataTemp: ['r.temp', ['signed', 16]],
    dataMx: ['r.mx', ['signed', 16]], dataMy: ['r.my', ['signed', 16]], dataMz: ['r.mz', ['signed', 16]],
    pwrMgmt1: 'r.b0PwrMgmt1', pwrMgmt2: 'r.b0PwrMgmt2',
    accelConfig: 'r.b2AccelConfig', gyroConfig1: 'r.b2GyroConfig1', gyroSmplrtDiv: 'r.b2GyroSmplrtDiv',
    intStatus1: 'r.b0IntStatus1',
    measuring: 'run.imu', measurements: 'c.measurements', writes: 'c.writes', unmodeled: 'c.unmodeled',
  },
};
