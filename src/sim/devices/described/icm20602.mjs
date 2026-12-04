/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 icm20602 描述文件（TDK InvenSense ICM-20602 六轴 IMU，I2C 与四线 SPI），由 ./engine 的 describedDevice（icm20602）与 describedSpiDevice（icm20602-spi）变成设备定义。
 * [POS]: sim/devices/described 的寄存器指针型六轴 IMU；依据 TDK InvenSense《ICM-20602 High Performance 6-Axis MEMS MotionTracking Device》DS-000176 Rev 1.0（2016-11）：
 *        I2C 地址 110100X，AD0/SDO 低 0x68、高 0x69（§6.4）；四线 SPI（§6.3）首字节 bit7 = 1 读 / 0 写、bits 6:0 为寄存器地址，连续时钟自动递增（burst: 'always'）；
 *        手册支持 SPI 模式 0 与模式 3（不同 CPHA），描述文件引擎单次声明须同一 CPHA，这里声明模式 0（与 MPU6500_WE / Arduino 默认 SPI_MODE0 一致），模式 3 计 unmodeled。
 *        寄存器表与复位值（§9 表 17）：WHO_AM_I(0x75) = 0x12、PWR_MGMT_1(0x6B) = 0x41（上电睡眠 SLEEP = 1、CLKSEL = 1）、CONFIG(0x1A) = 0x80，其余寄存器复位 0x00。
 *        PWR_MGMT_1：DEVICE_RESET(bit7) 恢复全部寄存器复位值并自清（回到睡眠）；SLEEP(bit6) = 0 且 CLKSEL != 7 且未进低功耗循环时连续采样；
 *        TEMP_DIS(bit3) 停止刷新温度；GYRO_STANDBY(bit4) 与 PWR_MGMT_2(0x6C) 的 STBY_XA..STBY_ZG(bits 5:0) 分别冻结对应轴输出。
 *        采样率（§10.4–10.7）：GYRO_CONFIG 的 FCHOICE_B(bits 1:0) != 0 时 32 kHz；否则 DLPF_CFG(CONFIG bits 2:0) 为 0/7 时 8 kHz，1..6 时 1 kHz / (1 + SMPLRT_DIV)。
 *        灵敏度（表 1–3、§10.24）：加速度 ACCEL_FS_SEL(ACCEL_CONFIG bits 4:3) ±2/4/8/16 g → 16384/8192/4096/2048 LSB/g；
 *        陀螺 FS_SEL(GYRO_CONFIG bits 4:3) ±250/500/1000/2000 °/s → 131/65.5/32.8/16.4 LSB/(°/s)；温度 326.8 LSB/°C、25 °C 为 0 LSB。
 *        数据寄存器 0x3B..0x48（ACCEL_X/Y/Z、TEMP、GYRO_X/Y/Z）为大端 16 位补码；每次采样置 INT_STATUS(0x3A) 的 DATA_RDY_INT(bit0)，读 INT_STATUS 清除（INT_RD_CLEAR = 1 时读数据同清）。
 *        数据手册没写的按最少假设：码值 = round(物理量 × 灵敏度) 钳在 16 位补码；唤醒或改分频/滤波配置后按新周期采样；轴停用/温度关闭时保持上一次寄存器值；
 *        DEVICE_RESET 立即完成（手册给最长 100 ms，不阻塞访问）；USER_CTRL 的 SIG_COND_RST(bit0) 清零数据寄存器并自清。
 *        不建模（计 unmodeled）：低功耗循环模式（PWR_MGMT_1 CYCLE bit5、LP_MODE_CFG GYRO_CYCLE bit7）；
 *        FIFO（FIFO_COUNT 读 0）、自检响应、偏置寄存器参与输出（XA/XG_OFFSET 照存）、WOM 运动唤醒、DLPF 频响/群延迟、INT 引脚电气输出与 SPI 模式 3 不建模。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const ACCEL_LSB = ['r.accelConfig', ['shr', 3], ['and', 3], ['table', { lit: [16384, 8192, 4096, 2048] }]];
const GYRO_LSB = ['r.gyroConfig', ['shr', 3], ['and', 3], ['table', { lit: [131, 65.5, 32.8, 16.4] }]];

const SLEEP = ['r.pwrMgmt1', ['and', 0x40], ['ne', 0]];
const CYCLE = ['r.pwrMgmt1', ['and', 0x20], ['ne', 0]];
const GYRO_CYCLE = ['r.lpModeCfg', ['and', 0x80], ['ne', 0]];
const CLK_STOP = ['r.pwrMgmt1', ['and', 7], ['eq', 7]];
const RUNNING = [SLEEP, ['if', false, [CYCLE, ['if', false, [GYRO_CYCLE, ['if', false, [CLK_STOP, ['not']]]]]]]];

const FCHOICE_B = ['r.gyroConfig', ['and', 3]];
const DLPF = ['r.config', ['and', 7]];
const DIVIDED = [DLPF, ['gt', 0], ['if', [DLPF, ['lt', 7]], false]];
const PERIOD = [
  FCHOICE_B, ['ne', 0],
  ['if', 31.25, [DIVIDED, ['if', ['r.smplrtDiv', ['add', 1], ['mul', 1000]], 125]]],
];

const code = (q, lsb) => [q, ['mul', lsb], ['round'], ['clamp', -32768, 32767], ['twos', 16]];
const tempCode = ['q.temperature', ['sub', 25], ['mul', 326.8], ['round'], ['clamp', -32768, 32767], ['twos', 16]];

const SAMPLE = [
  { if: ['r.pwrMgmt2', ['and', 0x20], ['eq', 0]], then: [{ reg: 'ax', set: 'f.ax' }] },
  { if: ['r.pwrMgmt2', ['and', 0x10], ['eq', 0]], then: [{ reg: 'ay', set: 'f.ay' }] },
  { if: ['r.pwrMgmt2', ['and', 0x08], ['eq', 0]], then: [{ reg: 'az', set: 'f.az' }] },
  { if: ['r.pwrMgmt1', ['and', 0x08], ['eq', 0]], then: [{ reg: 'temp', set: 'f.temp' }] },
  {
    if: ['r.pwrMgmt1', ['and', 0x10], ['eq', 0]],
    then: [
      { if: ['r.pwrMgmt2', ['and', 0x04], ['eq', 0]], then: [{ reg: 'gx', set: 'f.gx' }] },
      { if: ['r.pwrMgmt2', ['and', 0x02], ['eq', 0]], then: [{ reg: 'gy', set: 'f.gy' }] },
      { if: ['r.pwrMgmt2', ['and', 0x01], ['eq', 0]], then: [{ reg: 'gz', set: 'f.gz' }] },
    ],
  },
  { reg: 'intStatus', set: ['r.intStatus', ['or', 1]] },
];

const unmodeledIf = (cond, why) => [{ if: cond, then: [{ unmodeled: why }] }];
const SYNC_RUN = [{ if: RUNNING, then: [{ program: 'run' }], else: [{ stop: 'imu' }] }];
const ANY_CLEAR = [{ if: ['r.intPinCfg', ['and', 0x10], ['ne', 0]], then: [{ reg: 'intStatus', set: 0 }] }];
const hi = (reg) => ({ register: reg, access: 'r', read: [`r.${reg}`, ['shr', 8], ['and', 0xff]], onRead: ANY_CLEAR });
const lo = (reg) => ({ register: reg, access: 'r', read: [`r.${reg}`, ['and', 0xff]], onRead: ANY_CLEAR });

const PLAIN_RW = [
  [0x0d, 'stXa'], [0x0e, 'stYa'], [0x0f, 'stZa'],
  [0x13, 'xgOffH'], [0x14, 'xgOffL'], [0x15, 'ygOffH'], [0x16, 'ygOffL'], [0x17, 'zgOffH'], [0x18, 'zgOffL'],
  [0x20, 'womX'], [0x21, 'womY'], [0x22, 'womZ'], [0x23, 'fifoEn'],
  [0x37, 'intPinCfg'], [0x38, 'intEnable'],
  [0x50, 'stXg'], [0x51, 'stYg'], [0x52, 'stZg'],
  [0x68, 'sigPathRst'], [0x69, 'accelIntelCtrl'],
  [0x70, 'i2cIf'], [0x74, 'fifoRw'],
  [0x77, 'xaOffH'], [0x78, 'xaOffL'], [0x7a, 'yaOffH'], [0x7b, 'yaOffL'], [0x7d, 'zaOffH'], [0x7e, 'zaOffL'],
];

const registers = {
  whoami: { reset: 0x12 },
  smplrtDiv: { reset: 0 },
  config: { reset: 0x80 },
  gyroConfig: { reset: 0 },
  accelConfig: { reset: 0 },
  accelConfig2: { reset: 0 },
  lpModeCfg: { reset: 0 },
  fsyncInt: { reset: 0 },
  fifoWmIntStatus: { reset: 0 },
  intStatus: { reset: 0 },
  ax: { reset: 0 }, ay: { reset: 0 }, az: { reset: 0 }, temp: { reset: 0 },
  gx: { reset: 0 }, gy: { reset: 0 }, gz: { reset: 0 },
  userCtrl: { reset: 0 },
  pwrMgmt1: { reset: 0x41 },
  pwrMgmt2: { reset: 0 },
  fifoCountH: { reset: 0 }, fifoCountL: { reset: 0 },
  ...Object.fromEntries(PLAIN_RW.map(([, name]) => [name, { reset: 0 }])),
};

export default {
  type: 'icm20602',
  title: 'TDK InvenSense ICM-20602 6-axis IMU (I2C, 4-wire SPI)',
  chips: ['ICM-20602', 'ICM20602'],
  datasheet: [{
    name: 'TDK InvenSense ICM-20602 High Performance 6-Axis MEMS MotionTracking Device',
    version: 'DS-000176 Rev 1.0 (November 2016)',
    url: 'https://invensense.tdk.com/wp-content/uploads/2016/10/DS-000176-ICM-20602-v1.0.pdf',
    sections: [
      'Tables 1–3 (Gyroscope, accelerometer and temperature sensor specifications: 326.8 LSB/°C, 0 LSB at 25 °C)',
      '6.3 & 6.4 (SPI 4-wire protocol MSB R/W + 7-bit address auto-increment; I2C address 0x68/0x69)',
      'Table 17 (Register map and reset values: CONFIG 0x80, PWR_MGMT_1 0x41, WHO_AM_I 0x12)',
      '10.4–10.8 (SMPLRT_DIV, CONFIG, GYRO_CONFIG, ACCEL_CONFIG, ACCEL_CONFIG2, LP_MODE_CFG)',
      '10.18–10.27 (INT_STATUS, ACCEL_OUT, TEMP_OUT, GYRO_OUT)',
      '10.30–10.35 (USER_CTRL, PWR_MGMT_1, PWR_MGMT_2, I2C_IF, WHO_AM_I)',
    ],
  }],
  address: { default: 0x68, allowed: [0x68, 0x69], hint: '0x68 (AD0/SDO low) | 0x69 (AD0/SDO high)' },
  quantities: {
    accelX: { min: -100, max: 100, default: 0, unit: 'g', description: 'Linear acceleration along X.' },
    accelY: { min: -100, max: 100, default: 0, unit: 'g', description: 'Linear acceleration along Y.' },
    accelZ: { min: -100, max: 100, default: 1, unit: 'g', description: 'Linear acceleration along Z.' },
    gyroX: { min: -10000, max: 10000, default: 0, unit: 'dps', description: 'Angular rate about X.' },
    gyroY: { min: -10000, max: 10000, default: 0, unit: 'dps', description: 'Angular rate about Y.' },
    gyroZ: { min: -10000, max: 10000, default: 0, unit: 'dps', description: 'Angular rate about Z.' },
    temperature: { min: -40, max: 85, default: 25, unit: '°C', description: 'Die temperature.' },
  },
  registers,
  measurements: {
    sample: {
      timeUs: PERIOD,
      sample: 'end',
      fields: {
        ax: code('q.accelX', ACCEL_LSB), ay: code('q.accelY', ACCEL_LSB), az: code('q.accelZ', ACCEL_LSB),
        temp: tempCode,
        gx: code('q.gyroX', GYRO_LSB), gy: code('q.gyroY', GYRO_LSB), gz: code('q.gyroZ', GYRO_LSB),
      },
    },
  },
  programs: {
    run: { start: 'imu', measure: 'sample', repeat: 'continuous', done: SAMPLE },
  },
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next' },
  spi: {
    mode: 0,
    header: { read: { mask: 0x80, match: 0x80 }, burst: 'always', address: { mask: 0x7f } },
  },
  map: [
    ...PLAIN_RW.map(([at, register]) => ({ at, register })),
    { at: 0x19, register: 'smplrtDiv', onWrite: SYNC_RUN },
    { at: 0x1a, register: 'config', onWrite: SYNC_RUN },
    { at: 0x1b, register: 'gyroConfig', onWrite: SYNC_RUN },
    { at: 0x1c, register: 'accelConfig' },
    { at: 0x1d, register: 'accelConfig2' },
    {
      at: 0x1e, register: 'lpModeCfg',
      onWrite: [
        ...SYNC_RUN,
        ...unmodeledIf(GYRO_CYCLE, 'low-power gyroscope cycle mode (LP_MODE_CFG GYRO_CYCLE) is not modeled'),
      ],
    },
    { at: 0x36, register: 'fsyncInt', access: 'r' },
    { at: 0x39, register: 'fifoWmIntStatus', access: 'r' },
    { at: 0x3a, register: 'intStatus', access: 'r', onRead: [{ reg: 'intStatus', set: 0 }] },
    { at: 0x3b, ...hi('ax') }, { at: 0x3c, ...lo('ax') },
    { at: 0x3d, ...hi('ay') }, { at: 0x3e, ...lo('ay') },
    { at: 0x3f, ...hi('az') }, { at: 0x40, ...lo('az') },
    { at: 0x41, ...hi('temp') }, { at: 0x42, ...lo('temp') },
    { at: 0x43, ...hi('gx') }, { at: 0x44, ...lo('gx') },
    { at: 0x45, ...hi('gy') }, { at: 0x46, ...lo('gy') },
    { at: 0x47, ...hi('gz') }, { at: 0x48, ...lo('gz') },
    {
      at: 0x6a, register: 'userCtrl', writable: 0x40,
      onWrite: [
        {
          if: ['v', ['and', 0x01], ['ne', 0]],
          then: [
            { reg: 'ax', set: 0 }, { reg: 'ay', set: 0 }, { reg: 'az', set: 0 },
            { reg: 'temp', set: 0 }, { reg: 'gx', set: 0 }, { reg: 'gy', set: 0 }, { reg: 'gz', set: 0 },
          ],
        },
      ],
    },
    {
      at: 0x6b, register: 'pwrMgmt1', writable: 0x7f,
      onWrite: [
        {
          if: ['v', ['and', 0x80], ['ne', 0]],
          then: [{ reset: true }],
          else: [
            ...SYNC_RUN,
            ...unmodeledIf(CYCLE, 'low-power accelerometer cycle mode (PWR_MGMT_1 CYCLE) is not modeled'),
          ],
        },
      ],
    },
    { at: 0x6c, register: 'pwrMgmt2', writable: 0x3f },
    { at: 0x72, register: 'fifoCountH', access: 'r' },
    { at: 0x73, register: 'fifoCountL', access: 'r' },
    { at: 0x75, register: 'whoami', access: 'r' },
  ],
  state: {
    accelX: 'q.accelX', accelY: 'q.accelY', accelZ: 'q.accelZ',
    gyroX: 'q.gyroX', gyroY: 'q.gyroY', gyroZ: 'q.gyroZ', temperature: 'q.temperature',
    dataAx: ['r.ax', ['signed', 16]], dataAy: ['r.ay', ['signed', 16]], dataAz: ['r.az', ['signed', 16]],
    dataTemp: ['r.temp', ['signed', 16]],
    dataGx: ['r.gx', ['signed', 16]], dataGy: ['r.gy', ['signed', 16]], dataGz: ['r.gz', ['signed', 16]],
    pwrMgmt1: 'r.pwrMgmt1', pwrMgmt2: 'r.pwrMgmt2', accelConfig: 'r.accelConfig', gyroConfig: 'r.gyroConfig',
    config: 'r.config', smplrtDiv: 'r.smplrtDiv', intStatus: 'r.intStatus',
    measuring: 'run.imu', measurements: 'c.measurements', writes: 'c.writes', unmodeled: 'c.unmodeled',
  },
};
