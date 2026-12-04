/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 itg3205 描述文件（InvenSense ITG-3205 / ITG-3200 三轴数字陀螺仪，I2C），由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的寄存器指针型三轴陀螺仪；依据 InvenSense《ITG-3200 Product Specification》PS-ITG-3200A-00-01.4 Rev 1.4（2010-03；ITG-3205 为同寄存器同标度 OEM 型号）：
 *        地址 110100X，AD0 低 0x68、高 0x69（§6.2）；单字节寄存器指针，多字节读写地址递增（§6.5）。
 *        寄存器表（§4）：WHO_AM_I(0x00) 复位 0x68（bits 6:1 为 I2C 地址高 6 位）；SMPLRT_DIV(0x15) 采样分频；DLPF_FS(0x16) 的 FS_SEL<4:3> 须为 3（±2000 °/s，灵敏度 14.375 LSB/(°/s)）、
 *        DLPF_CFG<2:0> 选内部速率（0 = 8 kHz，1..6 = 1 kHz，采样周期 = (1 + SMPLRT_DIV) / F_internal）；INT_CFG(0x17) 含 INT_ANYRD_2CLEAR(bit4)；
 *        INT_STATUS(0x1A) 含 ITG_RDY(bit2) 与 RAW_DATA_RDY(bit0)；TEMP_OUT_H/L(0x1B..0x1C) 与 GYRO_XOUT_H/L..ZOUT_H/L(0x1D..0x22) 为大端 16 位补码；
 *        PWR_MGM(0x3E) 复位 0x00（上电即唤醒使用内部振荡器），H_RESET(bit7) 复位全部寄存器并自清，SLEEP(bit6) 停采，STBY_XG/YG/ZG(bits 5:3) 各自冻结对应陀螺轴，CLK_SEL(bits 2:0) 6/7 保留。
 *        换算公式（§3.1、§4.6）：角速度码 = round(dps × 14.375)，温度码 = round((°C − 35) × 280 − 13200)，均钳在 16 位补码（−32768..32767）。
 *        数据手册没写的按最少假设：上电与 H_RESET 后即按当前周期运行（不阻塞 I2C 读写，驱动自带 50–70 ms 启动等待）；改 SMPLRT_DIV/DLPF_FS 立即按新周期重新排样；
 *        轴待机（STBY_xG）时保持该轴上一次数据寄存器值；INT_STATUS 读清（INT_ANYRD_2CLEAR = 1 时读任一数据寄存器同清）。
 *        不建模（计 unmodeled）：通过 WHO_AM_I 改 I2C 从机地址、DLPF_FS 的保留 FS_SEL 码（0/1/2）与保留 DLPF_CFG = 7、PWR_MGM 保留时钟源 CLK_SEL = 6/7；
 *        DLPF 频响/群延迟、INT 物理引脚电平、外部时钟精度差异不建模（INT_CFG 与有效 CLK_SEL 照存）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const DLPF_CFG = ['r.dlpfFs', ['and', 7]];
const FS_SEL = ['r.dlpfFs', ['shr', 3], ['and', 3]];
const CLK_SEL = ['r.pwrMgm', ['and', 7]];
const SLEEP = ['r.pwrMgm', ['and', 0x40], ['ne', 0]];
const AWAKE = [SLEEP, ['if', false, [CLK_SEL, ['lt', 6]]]];
/* 内部采样率：DLPF_CFG = 0（或保留 7）为 8 kHz（125 µs），1..6 为 1 kHz（1000 µs）；F_sample = F_internal / (SMPLRT_DIV + 1) */
const BASE_US = [DLPF_CFG, ['eq', 0], ['if', 125, [DLPF_CFG, ['eq', 7], ['if', 125, 1000]]]];
const PERIOD = [BASE_US, ['mul', ['r.smplrtDiv', ['add', 1]]]];

const gyroCode = (q) => [q, ['mul', 14.375], ['round'], ['clamp', -32768, 32767], ['twos', 16]];
const tempCode = ['q.temperature', ['sub', 35], ['mul', 280], ['sub', 13200], ['round'], ['clamp', -32768, 32767], ['twos', 16]];

const SAMPLE = [
  { reg: 'temp', set: 'f.t' },
  { if: ['r.pwrMgm', ['and', 0x20], ['eq', 0]], then: [{ reg: 'gx', set: 'f.x' }] },
  { if: ['r.pwrMgm', ['and', 0x10], ['eq', 0]], then: [{ reg: 'gy', set: 'f.y' }] },
  { if: ['r.pwrMgm', ['and', 0x08], ['eq', 0]], then: [{ reg: 'gz', set: 'f.z' }] },
  { reg: 'intStatus', set: ['r.intStatus', ['or', 0x05]] },
];

const unmodeledIf = (cond, why) => [{ if: cond, then: [{ unmodeled: why }] }];
const ANY_CLEAR = [{ if: ['r.intCfg', ['and', 0x10], ['ne', 0]], then: [{ reg: 'intStatus', set: 0 }] }];
const hi = (reg) => ({ register: reg, access: 'r', read: [`r.${reg}`, ['shr', 8], ['and', 0xff]], onRead: ANY_CLEAR });
const lo = (reg) => ({ register: reg, access: 'r', read: [`r.${reg}`, ['and', 0xff]], onRead: ANY_CLEAR });
const SYNC_RUN = [{ if: AWAKE, then: [{ program: 'run' }], else: [{ stop: 'g' }] }];

export default {
  type: 'itg3205',
  title: 'InvenSense ITG-3205 / ITG-3200 3-axis digital gyroscope (I2C)',
  chips: ['ITG3205', 'ITG-3205', 'ITG3200', 'ITG-3200'],
  datasheet: [{
    name: 'InvenSense ITG-3200 / ITG-3205 Product Specification',
    version: 'PS-ITG-3200A-00-01.4 Rev 1.4 (March 2010)',
    url: 'https://invensense.tdk.com/wp-content/uploads/2015/02/ITG-3200-Datasheet.pdf',
    sections: [
      '3.1 (Gyroscope specifications: ±2000 °/s, 14.375 LSB/(°/s); temperature 280 LSB/°C, -13200 LSB at 35 °C)',
      '4.1–4.7 (Register map: WHO_AM_I 0x00, SMPLRT_DIV 0x15, DLPF_FS 0x16, INT_CFG 0x17, INT_STATUS 0x1A, TEMP_OUT/GYRO_OUT 0x1B..0x22, PWR_MGM 0x3E)',
      '6.2 & 6.5 (I2C address 110100X: 0x68/0x69, burst register read/write)',
    ],
  }],
  address: { default: 0x68, allowed: [0x68, 0x69], hint: '0x68 (AD0 low) | 0x69 (AD0 high)' },
  quantities: {
    x: { min: -5000, max: 5000, default: 0, unit: 'dps', description: 'Angular rate about X.' },
    y: { min: -5000, max: 5000, default: 0, unit: 'dps', description: 'Angular rate about Y.' },
    z: { min: -5000, max: 5000, default: 0, unit: 'dps', description: 'Angular rate about Z.' },
    temperature: { min: -40, max: 85, default: 25, unit: '°C', description: 'Die temperature.' },
  },
  registers: {
    whoami: { reset: 0x68 },
    smplrtDiv: { reset: 0 },
    dlpfFs: { reset: 0 },
    intCfg: { reset: 0 },
    intStatus: { reset: 0x04 },
    temp: { reset: 0 },
    gx: { reset: 0 },
    gy: { reset: 0 },
    gz: { reset: 0 },
    pwrMgm: { reset: 0 },
  },
  measurements: {
    sample: {
      timeUs: PERIOD,
      sample: 'end',
      fields: { t: tempCode, x: gyroCode('q.x'), y: gyroCode('q.y'), z: gyroCode('q.z') },
    },
  },
  programs: {
    run: { start: 'g', measure: 'sample', repeat: 'continuous', done: SAMPLE },
  },
  powerUp: [{ program: 'run' }],
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next' },
  map: [
    {
      at: 0x00, register: 'whoami', writable: 0x7e,
      onWrite: unmodeledIf(['v', ['and', 0x7e], ['ne', 0x68]], 'changing I2C slave address via WHO_AM_I is not modeled'),
    },
    { at: 0x15, register: 'smplrtDiv', onWrite: SYNC_RUN },
    {
      at: 0x16, register: 'dlpfFs', writable: 0x1f,
      onWrite: [
        ...SYNC_RUN,
        ...unmodeledIf([FS_SEL, ['ne', 3]], 'DLPF_FS FS_SEL values other than 3 (±2000 dps) are reserved'),
        ...unmodeledIf([DLPF_CFG, ['eq', 7]], 'DLPF_FS DLPF_CFG = 7 is reserved'),
      ],
    },
    { at: 0x17, register: 'intCfg', writable: 0xf5 },
    { at: 0x1a, register: 'intStatus', access: 'r', onRead: [{ reg: 'intStatus', set: 0 }] },
    { at: 0x1b, ...hi('temp') }, { at: 0x1c, ...lo('temp') },
    { at: 0x1d, ...hi('gx') }, { at: 0x1e, ...lo('gx') },
    { at: 0x1f, ...hi('gy') }, { at: 0x20, ...lo('gy') },
    { at: 0x21, ...hi('gz') }, { at: 0x22, ...lo('gz') },
    {
      at: 0x3e, register: 'pwrMgm', writable: 0x7f,
      onWrite: [
        {
          if: ['v', ['and', 0x80], ['ne', 0]],
          then: [{ reset: true }, { program: 'run' }],
          else: [
            ...SYNC_RUN,
            ...unmodeledIf([CLK_SEL, ['ge', 6]], 'PWR_MGM CLK_SEL = 6 or 7 is reserved'),
          ],
        },
      ],
    },
  ],
  state: {
    x: 'q.x', y: 'q.y', z: 'q.z', temperature: 'q.temperature',
    dataX: ['r.gx', ['signed', 16]], dataY: ['r.gy', ['signed', 16]], dataZ: ['r.gz', ['signed', 16]], dataTemp: ['r.temp', ['signed', 16]],
    smplrtDiv: 'r.smplrtDiv', dlpfFs: 'r.dlpfFs', intCfg: 'r.intCfg', intStatus: 'r.intStatus', pwrMgm: 'r.pwrMgm',
    measuring: 'run.g', measurements: 'c.measurements', writes: 'c.writes', unmodeled: 'c.unmodeled',
  },
};
