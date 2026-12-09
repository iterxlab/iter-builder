/**
 * [INPUT]: 依赖 core/errors 的 fail、EXIT，../define 的 int、num。
 * [OUTPUT]: 对外提供 qmc5883l（QST QMC5883L 三轴磁力计，I2C 0x0D）设备定义。
 * [POS]: sim/devices/input 的 I2C 寄存器传感器（GY-271 模块上的另一种芯片，寄存器表与 hmc5883l 完全不同）；依据 QST《QMC5883L 3-Axis Magnetic Sensor》Datasheet 1.0（2016-02）实现：
 *        地址 0x0D（5.4 节）；00–05 数据 X、Y、Z 各 16 位补码、LSB 在低地址，06 状态 DRDY/OVL/DOR，07–08 温度，09 控制 1，0A 控制 2，0B SET/RESET 周期，0C 保留，0D 芯片 ID 0xFF（表 13–21）。
 *        上电（POR）与软复位把全部寄存器恢复默认并进入待机（5.2、6.1、9.2.4 节；手册没给默认值的寄存器取 0）；只读与表外地址写入忽略，0C 与表外地址读 0。
 *        控制 1（表 18）：MODE 00 待机、01 连续（10/11 保留，按待机处理）；ODR 10/50/100/200 Hz；RNG 2 G、8 G，灵敏度 12000、3000 LSB/G（表 2；10/11 保留，测量不出数据）；
 *        OSR 512/256/128/64 只改内部滤波带宽，无噪声模型读数不变。待机不测量（6.2.2 节）。
 *        连续模式按 ODR 周期出数，网格以进入连续模式或改 ODR 的时刻为原点（手册没给第一组的时刻，取一个周期）；码 = round(Gauss × 灵敏度)，饱和于 −32768/32767（9.2.1 节）。
 *        DRDY：新数据放入置 1，读任一数据寄存器（00–05）清 0。OVL：放入的数据任一轴越界置 1，下一次放入不越界清 0（9.2.2 节）。
 *        DOR：上一组一个字节没读（DRDY 仍为 1）又来新数据，或数据保护挡住新数据，置 1；读任一数据寄存器或读 06H 清 0（9.2.2、6.2.1.3、6.2.1.4 节）。
 *        数据保护：读任一数据寄存器即开始，读到 05H 解除；保护期间完成的测量不放入、DRDY 不置位（6.2.1.1、6.2.1.2、6.2.1.4 节）。
 *        温度（9.2.3 节）：07–08 为 16 位补码，手册只给约 100 LSB/℃ 的灵敏度，偏移未补偿、只有相对值准确：TOUT = round(100 × ℃) + toutOffset（电路参数，默认 0）；
 *        每次连续测量更新，不属于受保护的六个数据寄存器。
 *        控制 2（表 19）：SOFT_RST 写 1 软复位（全部寄存器回默认，含本位）、ROL_PNT 指针回卷（读从 00–06 开始时读完 06 回 00，8.2.5 节）、
 *        INT_ENB = 0 时可选 drdy 脚输出 DRDY 位（默认低、有数据为高直到读数据，表 5、6.2.1.5 节），= 1 时保持低；其余位只读为 0。
 *        指针（8.2.4 节）：每个读事务从最近一次写事务给出的寄存器地址开始，之后每字节加 1；多字节写入同样加 1（手册只示例单字节写，属取舍）。
 *        0B 的 SET/RESET 周期只存不用（9.2.5 节只建议写 0x01）。set 以 Gauss 为单位改三轴磁场、以 ℃ 改温度，取值与参数同一规格，非法值按用法错误失败。
 *        不建模：噪声、高场下灵敏度的轻微下降（表 2 注 1）、350 µs 的 POR 时间（仿真里 MCU 与传感器同刻上电，真实板子的启动远长于此）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { int, num, inputs, observe } from '../define.mjs';

const ADDRESS = 0x0d;
const DATA_LAST = 0x05;
const STATUS = 0x06;
const TOUT_L = 0x07;
const TOUT_H = 0x08;
const CTRL1 = 0x09;
const CTRL2 = 0x0a;
const SET_RESET = 0x0b;
const CHIP_ID = 0x0d;
const ROLL_LAST = 0x06;

/* 状态寄存器 06H 与控制寄存器 2 的位 */
const DRDY = 0x01;
const OVL = 0x02;
const DOR = 0x04;
const SOFT_RST = 0x80;
const ROL_PNT = 0x40;
const INT_ENB = 0x01;

/* 表 18：控制 1 各字段 → 取值；null = 保留 */
const MODES = ['standby', 'continuous', null, null];
const ODR_HZ = [10, 50, 100, 200];
const RANGES = [{ gauss: 2, lsbPerGauss: 12000 }, { gauss: 8, lsbPerGauss: 3000 }, null, null];
const OSR = [512, 256, 128, 64];
const TOUT_PER_C = 100;

const AXES = ['x', 'y', 'z'];
const CODE_MIN = -32768;
const CODE_MAX = 32767;

/* 磁场分量：单位 Gauss（1 Gauss = 100 µT）；温度单位 ℃（工作范围 −40..85） */
const gauss = (def) => ({ ...num(-100, 100, def), hint: 'gauss -100..100' });
const SCENE = { x: gauss(0.2), y: gauss(0), z: gauss(0.4), temperature: { ...num(-40, 85, 25), hint: '°C -40..85' } };

const clamp16 = (v) => Math.min(CODE_MAX, Math.max(CODE_MIN, v));

export const qmc5883l = {
  type: 'qmc5883l', needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: ['drdy'], actions: ['set'],
  observations: observe({number: 'x y z temperature odrHz rangeGauss osr tout setResetPeriod measurements dropped reads', string: 'mode', object: 'raw', boolean: 'drdy ovl dor locked rollPointer interrupt'}, {x: 'G', y: 'G', z: 'G', temperature: '°C', odrHz: 'Hz', rangeGauss: 'G'}),
  params: { ...SCENE, toutOffset: int(CODE_MIN, CODE_MAX, 0) },
  setParams: inputs(SCENE, { ...Object.fromEntries(AXES.map((axis) => [axis, ['G', `Magnetic field along ${axis.toUpperCase()}.`]])), temperature: ['°C', 'Ambient temperature used to generate the relative temperature code.'] }),
  create(io) {
    const scene = Object.fromEntries(Object.keys(SCENE).map((k) => [k, io.params[k]]));
    const { toutOffset } = io.params;
    const out = new Int16Array(3);
    let tout = 0; let status = 0; let ctrl1 = 0; let ctrl2 = 0; let setReset = 0; let locked = false;
    let start = 0; let pointer = 0; let roll = false; let expectAddress = false;
    let timer = null; let current = null; let anchor = 0; let ticks = 0; let periodUs = 0;
    let measurements = 0; let dropped = 0; let reads = 0; let drdyLevel = -1;

    const hasDrdy = io.has('drdy');
    const settings = () => ({ mode: MODES[ctrl1 & 3], odr: ODR_HZ[(ctrl1 >> 2) & 3], range: RANGES[(ctrl1 >> 4) & 3], osr: OSR[ctrl1 >> 6] });
    /* DRDY 脚推挽输出：中断使能（INT_ENB = 0）时跟随 DRDY 位，否则保持低；按电平缓存去重 */
    const pin = () => {
      if (!hasDrdy) return;
      const next = !(ctrl2 & INT_ENB) && (status & DRDY) ? 1 : 0;
      if (next !== drdyLevel) { drdyLevel = next; io.drive('drdy', next); }
    };
    const raw = () => ({ x: out[0], y: out[1], z: out[2] });

    /* 一次连续测量结束：温度总会更新；保留量程不出数据，保护期间数据被挡（置 DOR），否则放入并按手册置 DRDY/OVL/DOR */
    const measure = () => {
      measurements++;
      tout = clamp16(Math.round(TOUT_PER_C * scene.temperature) + toutOffset);
      const range = RANGES[(ctrl1 >> 4) & 3];
      if (!range) { dropped++; return; }
      if (locked) { status |= DOR; dropped++; return; }
      const lsb = range.lsbPerGauss;
      const cx = Math.round(scene.x * lsb);
      const cy = Math.round(scene.y * lsb);
      const cz = Math.round(scene.z * lsb);
      if (status & DRDY) status |= DOR;
      out[0] = clamp16(cx);
      out[1] = clamp16(cy);
      out[2] = clamp16(cz);
      const ovl = cx < CODE_MIN || cx > CODE_MAX || cy < CODE_MIN || cy > CODE_MAX || cz < CODE_MIN || cz > CODE_MAX;
      status = (status & ~OVL) | DRDY | (ovl ? OVL : 0);
      pin();
    };

    const cancel = () => { if (timer) { timer(); timer = null; } };
    const onTick = () => { measure(); schedule(); };
    /* 数据落在以进入连续模式（或改 ODR）时刻为原点的周期网格上 */
    const schedule = () => {
      ticks++;
      timer = io.after(Math.max(0, anchor + ticks * periodUs - io.nowUs()), onTick);
    };
    const retime = () => {
      const key = (ctrl1 & 3) === 1 ? ODR_HZ[(ctrl1 >> 2) & 3] : null;
      if (key === current) return;
      current = key; cancel();
      if (key === null) return;
      anchor = io.nowUs(); ticks = 0; periodUs = 1e6 / key;
      schedule();
    };

    const reset = () => {
      cancel(); current = null;
      out[0] = 0; out[1] = 0; out[2] = 0; tout = 0; status = 0; ctrl1 = 0; ctrl2 = 0; setReset = 0; locked = false;
      pin();
    };

    const store = (reg, value) => {
      if (reg === CTRL1) { ctrl1 = value; retime(); return; }
      if (reg === CTRL2) { if (value & SOFT_RST) reset(); else { ctrl2 = value & (ROL_PNT | INT_ENB); pin(); } return; }
      if (reg === SET_RESET) setReset = value;
    };

    /* 读任一数据寄存器：开始数据保护、清 DRDY 与 DOR；读到 05H 解除保护 */
    const readData = (reg) => {
      locked = reg !== DATA_LAST;
      if (status & (DRDY | DOR)) { status &= ~(DRDY | DOR); pin(); }
      const word = out[reg >> 1] & 0xffff;
      if (reg === DATA_LAST) { reads++; io.emit('read', { raw: { x: out[0], y: out[1], z: out[2] }, reads }); }
      return reg & 1 ? word >> 8 : word & 0xff;
    };
    const readRegister = (reg) => {
      if (reg <= DATA_LAST) return readData(reg);
      if (reg === STATUS) { const s = status; status &= ~DOR; return s; }
      if (reg === TOUT_L) return tout & 0xff;
      if (reg === TOUT_H) return (tout >> 8) & 0xff;
      if (reg === CTRL1) return ctrl1;
      if (reg === CTRL2) return ctrl2;
      if (reg === SET_RESET) return setReset;
      return reg === CHIP_ID ? 0xff : 0;
    };

    io.i2c(ADDRESS, {
      begin: (write) => {
        if (write) { expectAddress = true; return; }
        pointer = start; roll = Boolean(ctrl2 & ROL_PNT) && start <= ROLL_LAST;
      },
      write(byte) {
        if (expectAddress) { start = byte; pointer = byte; expectAddress = false; return true; }
        store(pointer, byte); pointer = (pointer + 1) & 0xff;
        return true;
      },
      read() { const reg = pointer; pointer = roll && reg === ROLL_LAST ? 0 : (reg + 1) & 0xff; return readRegister(reg); },
    });
    reset();

    /* set 与参数同一规格：先全部校验再生效 */
    const value = (key, input) => {
      const spec = SCENE[key];
      const v = spec.parse(input);
      if (!spec.check(v)) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (qmc5883l): set ${key} = ${JSON.stringify(input)} is invalid (${spec.hint})`, { exit: EXIT.USAGE });
      return v;
    };

    return {
      state: () => {
        const s = settings();
        return {
          ...scene, mode: s.mode ?? 'reserved', odrHz: s.odr, rangeGauss: s.range?.gauss ?? null, osr: s.osr, raw: raw(), tout,
          drdy: Boolean(status & DRDY), ovl: Boolean(status & OVL), dor: Boolean(status & DOR), locked,
          rollPointer: Boolean(ctrl2 & ROL_PNT), interrupt: !(ctrl2 & INT_ENB), setResetPeriod: setReset, measurements, dropped, reads,
        };
      },
      power: (on) => { if (on) { reset(); start = 0; pointer = 0; } else { drdyLevel = -1; cancel(); } },
      actions: {
        set: (a) => Object.assign(scene, Object.fromEntries(Object.keys(SCENE).filter((k) => a[k] !== undefined).map((k) => [k, value(k, a[k])]))),
      },
    };
  },
};
