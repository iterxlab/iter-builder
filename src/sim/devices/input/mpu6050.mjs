/**
 * [INPUT]: 依赖 ../define 的 address、num，core/errors 的 fail、EXIT。
 * [OUTPUT]: 对外提供 mpu6050、mpu6500、mpu9250、icm20689（InvenSense / TDK 六轴加速度计 + 陀螺仪，I2C）与 mpu6500Spi（MPU-6500 四线 SPI，模式 0/3）设备定义。
 * [POS]: sim/devices/input 的 I2C 寄存器传感器；三种型号共用一个寄存器引擎，差异全在芯片表。依据：
 *        MPU-6050：RM-MPU-6000A-00 Rev 4.2（2013-08-19）第 3、4 章，PS-MPU-6000A-00 Rev 3.2（6.1/6.2 灵敏度、6.3 温度、9.2/9.3 I2C）；
 *        MPU-6500/MPU-9250：RM-MPU-9250A-00 Rev 1.4（加速度计与陀螺仪寄存器，即 MPU-6500 那一套），PS-MPU-6500A-01 Rev 1.0 与 PS-MPU-9250A-01 Rev 1.0（灵敏度、温度 333.87 LSB/°C、21 °C 时 0 LSB），
 *        MPU-6500 的 WHO_AM_I 0x70 按任务给定数据；RM-MPU-6500A-00 Rev 2.1 未取得（TDK 拒绝下载），6500 其余行为依 RM-MPU-9250A-00 Rev 1.4 与 PS-MPU-6500A-01。
 *        ICM-20689：DS-000114 Rev 2.2（2018-03）——第 10 章寄存器表（与 MPU-6500 同址的配置 / 数据 / 电源寄存器，另有 0x1D ACCEL_CONFIG2、0x1E LP_MODE_CFG、0x20..0x22 WOM 阈值、
 *        0x69 ACCEL_INTEL_CTRL），复位值只有 PWR_MGMT_1 = 0x40（上电睡眠）与 WHO_AM_I = 0x98 非零；温度 326.8 LSB/°C、25 °C 时 0 LSB（第 3 章温度传感器、11.25 节公式）；
 *        SMPLRT_DIV 与 FCHOICE_B / DLPF 规则同 MPU-6500（11.4–11.6 节）。它的低功耗加速度循环按 SMPLRT_DIV 定频（11.30 节 ACCEL_CYCLE），0x1E 是 LP_MODE_CFG（GYRO_CYCLE 等），
 *        与 MPU-6500 的 LP_ACCEL_ODR 语义不同：CYCLE 与 GYRO_CYCLE 置位时不采样、计 unmodeled（低功耗模式不建模）。
 *        地址 b110100X，X = AD0（0x68/0x69）；写首字节是寄存器地址，读写都自动递增。复位值除 PWR_MGMT_1（6050 为 0x40 睡眠，6500/9250 为 0x01 醒着）与 WHO_AM_I 外全为 0，
 *        DEVICE_RESET（H_RESET）立即把全部寄存器与数据寄存器恢复复位值并自清；USER_CTRL 的三个复位位自清，SIG_COND_RESET 清零传感器寄存器；6050 的 SIGNAL_PATH_RESET 只写、不清数据。
 *        采样率：6050 = 陀螺输出率 / (1 + SMPLRT_DIV)，DLPF_CFG 为 0/7 时 8 kHz、否则 1 kHz；6500/9250 的 FCHOICE_B ≠ 0 时 32 kHz，否则同一张 DLPF 表，分频只在 0 < DLPF_CFG < 7 时生效。
 *        CYCLE（且未睡眠，6500/9250 还要求 GYRO_STANDBY = 0）按 LP_WAKE_CTRL（6050）或 LP_ACCEL_ODR（6500/9250）表的频率采样；6500/9250 三轴加速度计都停用时醒来不采样。SLEEP、CLKSEL = 7 不采样。
 *        每个采样时刻写内部数据寄存器：加速度码 = round(g × 16384/8192/4096/2048)，陀螺码 = round(°/s × 131/65.5/32.8/16.4)（按 AFS_SEL / FS_SEL），
 *        温度码 6050 = round((°C − 36.53) × 340)，6500/9250 = round((°C − 21) × 333.87)，都钳在 16 位补码；大端（_H 在低地址）。停用轴（PWR_MGMT_2）、陀螺待机、TEMP_DIS/PD_PTAT 的寄存器保持上一次的值（手册未写停用后读数，属取舍）。
 *        EXT_SYNC_SET ≠ 0 时所选寄存器的最低位换成 FSYNC 锁存值；FSYNC 不建模，按手册“不用时接地”恒为 0。
 *        用户可读的数据寄存器是内部寄存器的副本，只在串口空闲时更新：从写寄存器地址开始到 STOP 之间冻结，一次突发读来自同一采样时刻。
 *        DATA_RDY_INT 在采样时刻置位（6050 要 DATA_RDY_EN，6500/9250 的 RAW_DATA_RDY_INT 不依赖使能），读 INT_STATUS 清除，INT_RD_CLEAR 时任何读都清除；
 *        可选 int 脚按 INT_PIN_CFG 输出：高/低有效、推挽/开漏，LATCH_INT_EN = 0 每次 50 µs 脉冲，= 1 保持到状态清除；只有数据就绪一种中断源。
 *        采样不排定时器：按“以进入该采样率时刻为原点的周期网格”在读写与 set 时惰性结算，只有 int 脚接线且使能时才按网格排定时器。
 *        不建模：DMP（手册未公开）、FIFO（计数恒 0，FIFO_R_W 读 0）、辅助 I2C 主机与 EXT_SENS_DATA（读 0）、MPU-9250 内的 AK8963 磁力计（总线上没有 0x0C）、
 *        自检响应、DLPF 的频响与群延迟（阶跃在下一次采样完整出现）、加速度计自身 1 kHz 采样相位、上电 30/100 ms 启动时间与零偏稳定（上电即可读写）、
 *        6500/9250 的用户偏置寄存器（XG_OFFSET、XA_OFFSET 只存不参与输出：手册文字写“减去”、公式未给符号）、I2C_IF_DIS（只有 I2C 接线）、运动/自由落体/WOM 中断。
 *        表外（保留、未公开）地址写入忽略、读 0。MPU-6500 SPI（PS-MPU-6500A-01 §7.4）：模式 0/3，头字节 bit7 = R/W（1 读），bits[6:0] = 地址，自动递增，CS 有效期间冻结数据副本。set 改加速度（g）、角速度（°/s）、温度（°C），取值与参数同一规格，非法值按用法错误失败。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { address, num, inputs, observe } from '../define.mjs';

const SMPLRT_DIV = 0x19;
const CONFIG = 0x1a;
const GYRO_CONFIG = 0x1b;
const ACCEL_CONFIG = 0x1c;
const INT_PIN_CFG = 0x37;
const INT_ENABLE = 0x38;
const INT_STATUS = 0x3a;
const DATA_FIRST = 0x3b;
const DATA_LAST = 0x48;
const USER_CTRL = 0x6a;
const PWR_MGMT_1 = 0x6b;
const PWR_MGMT_2 = 0x6c;
const WHO_AM_I = 0x75;
/* 采样网格或配置事件依赖的寄存器：写入后重算采样率 */
const TIMING_MASK = new Uint8Array(256);
for (const r of [SMPLRT_DIV, CONFIG, GYRO_CONFIG, ACCEL_CONFIG, 0x1e, PWR_MGMT_1, PWR_MGMT_2]) TIMING_MASK[r] = 1;

const SLEEP = 0x40;
const CYCLE = 0x20;
const TEMP_OFF = 0x08;
const DATA_RDY = 0x01;
const PULSE_US = 50;
const EPS_US = 0.001;

/* AFS_SEL / FS_SEL 灵敏度（LSB/g、LSB/(°/s)）；DLPF_CFG → 陀螺内部采样率；EXT_SYNC_SET → 被替换最低位的数据字（0..2 加速度、3 温度、4..6 陀螺） */
const ACCEL_LSB = [16384, 8192, 4096, 2048];
const GYRO_LSB = [131, 65.5, 32.8, 16.4];
const ACCEL_RANGE = [2, 4, 8, 16];
const GYRO_RANGE = [250, 500, 1000, 2000];
const DLPF_HZ = [8000, 1000, 1000, 1000, 1000, 1000, 1000, 8000];
const FSYNC_WORD = [null, 3, 4, 5, 6, 0, 1, 2];
const AXES = ['x', 'y', 'z'];
const WORDS = ['ax', 'ay', 'az', 'temp', 'gx', 'gy', 'gz'];

const mask = (ranges) => {
  const m = new Uint8Array(256);
  for (const [a, b] of ranges) m.fill(1, a, b + 1);
  return m;
};

/* 芯片差异是数据：ID、复位后 PWR_MGMT_1、温度式、可读写地址（6050 只写的 SIGNAL_PATH_RESET 不在表内：写入无可建模的效果、读 0）、采样率规则、低功耗循环频率表、数据就绪是否要使能 */
const MPU6500 = {
  whoAmI: 0x70, pwrMgmt1: 0x01, tempLsbPerC: 333.87, tempZeroC: 21,
  writable: mask([[0x00, 0x02], [0x0d, 0x0f], [0x13, 0x1f], [0x23, 0x34], [0x37, 0x38], [0x63, 0x6c], [0x77, 0x78], [0x7a, 0x7b], [0x7d, 0x7e]]),
  bypassHz: 32000, dividerNeedsDlpf: true, gyroStandby: 0x10,
  cycle: { reg: 0x1e, shift: 0, mask: 0x0f, hz: [0.24, 0.49, 0.98, 1.95, 3.91, 7.81, 15.63, 31.25, 62.5, 125, 250, 500], blockedBy: 0x10, needsAccel: true },
  readyNeedsEnable: false,
};
const CHIPS = {
  mpu6050: {
    whoAmI: 0x68, pwrMgmt1: 0x40, tempLsbPerC: 340, tempZeroC: 36.53,
    writable: mask([[0x0d, 0x10], [0x19, 0x1c], [0x23, 0x34], [0x37, 0x38], [0x63, 0x67], [0x6a, 0x6c]]),
    bypassHz: null, dividerNeedsDlpf: false, gyroStandby: 0,
    cycle: { reg: PWR_MGMT_2, shift: 6, mask: 0x03, hz: [1.25, 5, 20, 40], blockedBy: 0, needsAccel: false },
    readyNeedsEnable: true,
  },
  mpu6500: MPU6500,
  mpu9250: { ...MPU6500, whoAmI: 0x71 },
  /* DS-000114 Rev 2.2 第 10 章：可写地址 00–02、0D–0F、13–1E、20–23、37–38、68–6C、74、77–78、7A–7B、7D–7E；FIFO_COUNT、WHO_AM_I、数据与状态只读 */
  icm20689: {
    ...MPU6500, whoAmI: 0x98, pwrMgmt1: 0x40, tempLsbPerC: 326.8, tempZeroC: 25,
    writable: mask([[0x00, 0x02], [0x0d, 0x0f], [0x13, 0x1e], [0x20, 0x23], [0x37, 0x38], [0x68, 0x6c], [0x74, 0x74], [0x77, 0x78], [0x7a, 0x7b], [0x7d, 0x7e]]),
    cycle: null, gyroCycle: { reg: 0x1e, bit: 0x80 },
    chips: ['ICM-20689', 'ICM20689'],
  },
};

/* AD0 接地 0x68、接 VDD 0x69 */
const ad0Address = { ...address(0x68), check: (v) => v === 0x68 || v === 0x69, hint: '0x68 (AD0 low) | 0x69 (AD0 high)' };
/* 可由 set 改的物理量：电路参数与 set 共用同一份规格 */
const SCENE = {
  ax: num(-100, 100, 0), ay: num(-100, 100, 0), az: num(-100, 100, 1),
  gx: num(-10000, 10000, 0), gy: num(-10000, 10000, 0), gz: num(-10000, 10000, 0),
  temperature: num(-40, 85, 25),
};

const code = (value) => Math.min(32767, Math.max(-32768, Math.round(value))) + 0; /* +0 把 -0 归成 0，state() 与 expect 比对才一致 */

const OBSERVATIONS = observe({ number: 'ax ay az gx gy gz temperature rateHz accelRange gyroRange intStatus samples reads unmodeled', string: 'mode', object: 'raw' }, { ax: 'g', ay: 'g', az: 'g', gx: '°/s', gy: '°/s', gz: '°/s', temperature: '°C', rateHz: 'Hz', accelRange: 'g', gyroRange: '°/s' });
const SET_PARAMS = inputs(SCENE, {
  ...Object.fromEntries(AXES.flatMap((axis) => [[`a${axis}`, ['g', `Acceleration along ${axis.toUpperCase()}.`]], [`g${axis}`, ['°/s', `Angular rate around ${axis.toUpperCase()}.`]]])),
  temperature: ['°C', 'Die temperature.'],
});

function createMpuCore(io, type, baseType) {
  const chip = CHIPS[baseType];
  const scene = Object.fromEntries(Object.keys(SCENE).map((k) => [k, io.params[k]]));
  const regs = new Uint8Array(256);
  const internal = new Array(7).fill(0); let user = internal.slice();
  let busy = false; let readData = false; let sampleDirty = true;
  let run = null; let current = null; let taken = 0; let status = 0;
  let samples = 0; let reads = 0; let unmodeled = 0;
  let intActive = false; let intDriven; let intTimer = null; let pulseTimer = null;

  const timing = () => {
    const p1 = regs[PWR_MGMT_1];
    if (p1 & SLEEP) return { mode: 'sleep', hz: null };
    if ((p1 & 7) === 7) return { mode: 'stopped', hz: null };
    /* 低功耗循环语义与芯片表不符的型号（ICM-20689）：不采样，由 retime 计 unmodeled */
    if (!chip.cycle && (p1 & CYCLE || (chip.gyroCycle && regs[chip.gyroCycle.reg] & chip.gyroCycle.bit))) return { mode: 'low-power', hz: null };
    if (p1 & CYCLE && !(p1 & chip.cycle.blockedBy)) {
      const { reg, shift, mask: m, hz, needsAccel } = chip.cycle;
      const accelOff = (regs[PWR_MGMT_2] & 0x38) === 0x38;
      return { mode: 'cycle', hz: needsAccel && accelOff ? null : hz[(regs[reg] >> shift) & m] ?? null };
    }
    if (chip.bypassHz && regs[GYRO_CONFIG] & 3) return { mode: 'normal', hz: chip.bypassHz };
    const dlpf = regs[CONFIG] & 7;
    const divided = !chip.dividerNeedsDlpf || (dlpf > 0 && dlpf < 7);
    return { mode: 'normal', hz: DLPF_HZ[dlpf] / (divided ? 1 + regs[SMPLRT_DIV] : 1) };
  };

  /* 一个采样时刻：只写活动的传感器；EXT_SYNC_SET 选中的字最低位换成 FSYNC（接地 = 0）；物理量与配置未变时复用上次采样码 */
  const sample = () => {
    if (!sampleDirty) return;
    sampleDirty = false;
    const p1 = regs[PWR_MGMT_1]; const p2 = regs[PWR_MGMT_2];
    const alsb = ACCEL_LSB[(regs[ACCEL_CONFIG] >> 3) & 3];
    const glsb = GYRO_LSB[(regs[GYRO_CONFIG] >> 3) & 3];
    const fsync = FSYNC_WORD[(regs[CONFIG] >> 3) & 7];
    if (!(p2 & 0x20)) { const v = code(scene.ax * alsb); internal[0] = fsync === 0 ? v & ~1 : v; }
    if (!(p2 & 0x10)) { const v = code(scene.ay * alsb); internal[1] = fsync === 1 ? v & ~1 : v; }
    if (!(p2 & 0x08)) { const v = code(scene.az * alsb); internal[2] = fsync === 2 ? v & ~1 : v; }
    if (!(p1 & TEMP_OFF)) { const v = code((scene.temperature - chip.tempZeroC) * chip.tempLsbPerC); internal[3] = fsync === 3 ? v & ~1 : v; }
    if (!(p1 & chip.gyroStandby)) {
      if (!(p2 & 0x04)) { const v = code(scene.gx * glsb); internal[4] = fsync === 4 ? v & ~1 : v; }
      if (!(p2 & 0x02)) { const v = code(scene.gy * glsb); internal[5] = fsync === 5 ? v & ~1 : v; }
      if (!(p2 & 0x01)) { const v = code(scene.gz * glsb); internal[6] = fsync === 6 ? v & ~1 : v; }
    }
  };

  /* 惰性结算：自上次结算以来落在网格上的采样时刻只取最后一个；物理量与配置在两次结算之间不变（每次改动前先结算） */
  const sync = () => {
    if (!run) return;
    const n = Math.floor((io.nowUs() - run.anchor + EPS_US) / run.period);
    if (n <= taken) return;
    samples += n - taken; taken = n;
    sample();
    if (!chip.readyNeedsEnable || regs[INT_ENABLE] & DATA_RDY) status |= DATA_RDY;
  };

  /* ---------------- INT 脚 ---------------- */
  const hasInt = io.has('int');
  const driveInt = () => {
    if (!hasInt) return;
    const cfg = regs[INT_PIN_CFG];
    const level = intActive !== Boolean(cfg & 0x80) ? 1 : 0;
    const out = cfg & 0x40 ? (level ? null : 0) : level;
    if (out !== intDriven) { intDriven = out; io.drive('int', out); }
  };
  const latched = () => Boolean(regs[INT_PIN_CFG] & 0x20);
  const refreshInt = () => { if (latched()) intActive = Boolean(status & regs[INT_ENABLE] & DATA_RDY); driveInt(); };
  const fire = () => {
    if (latched()) return refreshInt();
    intActive = true; driveInt();
    pulseTimer?.();
    pulseTimer = io.after(PULSE_US, () => { pulseTimer = null; intActive = false; driveInt(); });
  };
  /* 只有接了 int 且使能数据就绪时才按网格排下一个采样时刻 */
  const armInt = () => {
    intTimer?.(); intTimer = null;
    if (!hasInt || !run || !(regs[INT_ENABLE] & DATA_RDY)) return;
    const due = run.anchor + (taken + 1) * run.period;
    intTimer = io.after(Math.max(0, due - io.nowUs()), () => { intTimer = null; sync(); fire(); armInt(); });
  };
  const rearmInt = () => { pulseTimer?.(); pulseTimer = null; intActive = false; refreshInt(); armInt(); };
  const clearStatus = () => { status = 0; if (latched()) refreshInt(); };

  /* 采样率或模式变了（或刚复位）才重新锚定网格；量程变化只发 config 事件 */
  const retime = (force = false) => {
    const t = timing();
    const key = { mode: t.mode, rateHz: t.hz, accelRange: ACCEL_RANGE[(regs[ACCEL_CONFIG] >> 3) & 3], gyroRange: GYRO_RANGE[(regs[GYRO_CONFIG] >> 3) & 3] };
    const restart = force || !current || key.mode !== current.mode || key.rateHz !== current.rateHz;
    if (current && (key.mode !== current.mode || key.rateHz !== current.rateHz || key.accelRange !== current.accelRange || key.gyroRange !== current.gyroRange)) io.emit('config', key);
    if (key.mode === 'low-power' && current?.mode !== 'low-power') { unmodeled++; io.emit('unmodeled', { reason: 'low-power cycle mode (ACCEL_CYCLE / GYRO_CYCLE) is not modeled for this chip' }); }
    current = key;
    if (!restart) return;
    run = t.hz ? { period: 1e6 / t.hz, anchor: io.nowUs() } : null;
    taken = 0;
    armInt();
  };

  const cancel = () => { intTimer?.(); pulseTimer?.(); intTimer = null; pulseTimer = null; };
  const reset = () => {
    cancel();
    regs.fill(0); regs[PWR_MGMT_1] = chip.pwrMgmt1;
    internal.fill(0); user = internal.slice(); sampleDirty = true;
    status = 0; run = null; taken = 0; intActive = false;
    retime(true); driveInt();
  };
  const powerUp = () => { current = null; busy = false; intDriven = undefined; reset(); };

  const store = (reg, raw) => {
    if (!chip.writable[reg]) return;
    sync();
    let value = raw;
    if (reg === PWR_MGMT_1 && value & 0x80) return reset();
    if (reg === USER_CTRL) { if (value & 1) { internal.fill(0); sampleDirty = true; } value &= ~0x07; }
    regs[reg] = value;
    if (TIMING_MASK[reg]) { sampleDirty = true; retime(); }
    if (reg === INT_PIN_CFG || reg === INT_ENABLE) rearmInt();
  };
  const peek = (reg) => {
    if (reg === INT_STATUS) { sync(); return status; }
    if (reg >= DATA_FIRST && reg <= DATA_LAST) {
      const word = user[(reg - DATA_FIRST) >> 1];
      return (reg - DATA_FIRST) & 1 ? word & 0xff : (word >> 8) & 0xff;
    }
    if (reg === WHO_AM_I) return chip.whoAmI;
    return chip.writable[reg] ? regs[reg] : 0;
  };
  const load = (reg) => {
    if (reg === INT_STATUS) { sync(); const v = status; clearStatus(); return v; }
    if (reg >= DATA_FIRST && reg <= DATA_LAST) {
      readData = true;
      const word = user[(reg - DATA_FIRST) >> 1];
      return (reg - DATA_FIRST) & 1 ? word & 0xff : (word >> 8) & 0xff;
    }
    if (reg === WHO_AM_I) return chip.whoAmI;
    return chip.writable[reg] ? regs[reg] : 0;
  };
  const words = (list) => ({ ax: list[0], ay: list[1], az: list[2], temp: list[3], gx: list[4], gy: list[5], gz: list[6] });
  const beginTxn = (refresh) => {
    if (refresh || !busy) {
      sync();
      for (let i = 0; i < 7; i++) user[i] = internal[i];
    }
    busy = true; readData = false;
  };
  const afterRead = () => { if (regs[INT_PIN_CFG] & 0x10) { sync(); clearStatus(); } };
  const endTxn = () => {
    busy = false;
    if (readData) { reads++; readData = false; io.emit('read', { raw: words(user), reads }); }
  };
  const report = (reason, detail = {}) => { unmodeled++; io.emit('unmodeled', { reason, ...detail }); };
  powerUp();

  /* set 与参数同一规格：先全部校验再生效，非法值不进时间线 */
  const quantity = (key, raw) => {
    const spec = SCENE[key];
    const value = spec.parse(raw);
    if (!spec.check(value)) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (${type}): set ${key} = ${JSON.stringify(raw)} is invalid (${spec.hint})`, { exit: EXIT.USAGE });
    return value;
  };

  return {
    store, load, peek, beginTxn, afterRead, endTxn, report,
    device: {
      state: () => { sync(); return { ...scene, ...current, raw: words(internal), intStatus: status, samples, reads, unmodeled }; },
      power: (on) => { if (on) powerUp(); else { cancel(); run = null; busy = false; intDriven = undefined; } },
      actions: {
        set: (a) => {
          const next = Object.fromEntries(Object.keys(SCENE).filter((k) => a[k] !== undefined).map((k) => [k, quantity(k, a[k])]));
          sync();
          Object.assign(scene, next);
          sampleDirty = true;
        },
      },
    },
  };
}

const define = (type) => ({
  type, ...(CHIPS[type].chips ? { chips: CHIPS[type].chips } : {}), needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: ['int'], actions: ['set'],
  observations: OBSERVATIONS, params: { address: ad0Address, ...SCENE }, setParams: SET_PARAMS,
  create(io) {
    const core = createMpuCore(io, type, type);
    let pointer = 0; let expectReg = true;
    /* 写首字节 = 寄存器地址；从写地址到 STOP 之间串口忙，用户可读的数据副本冻结 */
    io.i2c(io.params.address, {
      begin: (write) => { if (write) expectReg = true; core.beginTxn(write); },
      write(byte) {
        if (expectReg) { pointer = byte; expectReg = false; return true; }
        core.store(pointer, byte); pointer = (pointer + 1) & 0xff;
        return true;
      },
      read() {
        const byte = core.load(pointer); pointer = (pointer + 1) & 0xff;
        core.afterRead();
        return byte;
      },
      end: () => core.endTxn(),
    });
    const origPower = core.device.power;
    return { ...core.device, power(on) { pointer = 0; expectReg = true; origPower(on); } };
  },
});

const defineSpi = (type, baseType, chips) => ({
  type, chips, needs: ['spi'], pins: ['mosi', 'sck', 'cs'], optionalPins: ['miso', 'int'], actions: ['set'],
  observations: OBSERVATIONS, params: { ...SCENE }, setParams: SET_PARAMS,
  create(io) {
    const core = createMpuCore(io, type, baseType);
    let selected = false; let expectHdr = true; let reading = false; let pointer = 0; let lost = false;
    io.spi({
      clock: { cpol: 'auto', cpha: 'cpol' },
      select(on) {
        selected = on; expectHdr = true; reading = false; lost = false;
        if (on) core.beginTxn(true); else core.endTxn();
      },
      next() { return selected && !lost && !expectHdr && reading ? core.peek(pointer) : undefined; },
      byte(b, mode) {
        if (!selected || lost) return undefined;
        if (mode !== null && mode !== 0 && mode !== 3) { lost = true; core.report(`SPI mode ${mode}; ${type} requires mode 0 or 3`, { mode }); return undefined; }
        if (b === null && (expectHdr || !reading)) { lost = true; core.report(`no data on MOSI for ${type} SPI header or write`); return undefined; }
        if (expectHdr) {
          reading = (b & 0x80) !== 0;
          pointer = b & 0x7f;
          expectHdr = false;
          return undefined;
        }
        if (reading) {
          const byte = core.load(pointer);
          pointer = (pointer + 1) & 0x7f;
          core.afterRead();
          return byte;
        }
        core.store(pointer, b);
        pointer = (pointer + 1) & 0x7f;
        return undefined;
      },
    });
    const origPower = core.device.power;
    return { ...core.device, power(on) { if (!on) { selected = false; expectHdr = true; reading = false; lost = false; } origPower(on); } };
  },
});

export const mpu6050 = define('mpu6050');
export const mpu6500 = define('mpu6500');
export const mpu9250 = define('mpu9250');
export const icm20689 = define('icm20689');
export const mpu6500Spi = defineSpi('mpu6500-spi', 'mpu6500', ['MPU-6500', 'MPU6500']);
