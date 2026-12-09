/**
 * [INPUT]: 依赖 core/errors 的 fail、EXIT，../define 的 num。
 * [OUTPUT]: 对外提供 hmc5883l（Honeywell HMC5883L 三轴磁力计，I2C 0x1E）设备定义。
 * [POS]: sim/devices/input 的 I2C 寄存器传感器（GY-271 模块上的一种芯片，另一种见 qmc5883l）；依据 Honeywell《3-Axis Digital Compass IC HMC5883L》Form #900405 Rev E（2013-02）实现：
 *        地址 0x1E；00 CRA、01 CRB、02 模式、03–08 数据（X、Z、Y 顺序，每轴 MSB 在前，16 位补码）、09 状态、10–12 识别码 'H' '4' '3'（表 2、表 18–20）。
 *        上电 CRA 0x10、CRB 0x20、模式 0x01（表 3、7、10）；未定义位（CRA7、CRB4..0、MR6..2）、只读与无效地址的写入忽略，无效地址读 0（Register Access）。
 *        指针：每读一个寄存器加 1，读完 08 指回 03（Operational Examples：六个数据字节读完后下一次读自动从 03 开始）；
 *        写入数据字节后同样加 1（单次测量例题写 02 后不重设指针直接读 6 字节，即指针已到 03）；
 *        Rev E 没有 HMC5843 手册“12 以上回 00”的规则，本模型照 Rev E 一直加 1，越过 12 的地址读 0。
 *        CRA：MA 平均 1/2/4/8 次（无噪声模型读数不变），DO 选 0.75–75 Hz（表 5，111 保留不出数据），MS 选正常/正偏置/负偏置（表 6，11 保留不出数据）。
 *        CRB：GN 选 1370/1090/820/660/440/390/330/230 LSb/Gauss（表 9）；改增益后的第一次测量仍用旧增益，第二次起才生效。
 *        码 = round(Gauss × 增益)，超出 −2048..2047 该轴读 −4096，下一次有效测量即恢复；偏置自检 = 码(外场 + 偏置场) − 码(外场)，
 *        偏置场取规格表典型值 X/Y ±1.16、Z ±1.08 Gauss（SELF TEST OPERATION 的 452/421 LSb 例题），任一次测量或差值越界读 −4096。
 *        模式：00 连续（写模式或 CRA 后 2/fDO 出第一组，之后每 1/fDO，表 12；表 12 的“configuration register”按 CRA 理解，写 CRB 不重新计时）、
 *        01 单次（6 ms 出数，随后 MD 位置 1 回空闲，模式寄存器读回 0x03）、10/11 空闲。
 *        上电默认单次：模拟电路 50 ms 就绪（Turn-on Time）后再 6 ms，即第 56 ms 出第一组（Operational Examples）；50 ms 内收到的测量命令推迟到就绪后再计 6 ms。
 *        出数前 250 µs RDY 清零、DRDY 拉低（可选 drdy 脚，芯片内部上拉），数据放入时 RDY 置位、DRDY 释放；六个数据寄存器全部读完 RDY 清零（表 12 单次模式说明）。
 *        LOCK（表 17、Data Output Register Operation）：读了部分数据寄存器或读了模式寄存器即置位；六个全读完、写模式寄存器、写 CRA 或重新上电解锁。
 *        LOCK 只在两个时刻检查：开始写入时已锁则不开始（RDY、DRDY 不动）；放入时刻仍锁（主机的读跨过放入时刻）则放弃，
 *        数据寄存器保留旧组、RDY 维持清零、DRDY 照常释放；两种都丢弃这组（state.dropped 计数），下一次测量照常放入。
 *        set 以 Gauss 为单位改三轴磁场，取值与参数同一规格，非法值按用法错误失败。
 *        不建模：噪声与平均带来的降噪、交叉轴与线性度误差、HS 位（只存不用）、200 µs 的 I2C 就绪时间（仿真里 MCU 与传感器同刻上电，真实板子的启动远长于此）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { num, inputs, observe } from '../define.mjs';

const ADDRESS = 0x1e;
const CRA = 0x00;
const CRB = 0x01;
const MODE = 0x02;
const DATA_FIRST = 0x03;
const DATA_LAST = 0x08;
const STATUS = 0x09;
/* 表 3、7、10 的默认值；只有定义过的位可写：CRA7 保留、CRB4..0 须为 0、MR6..2 未定义 */
const DEFAULTS = [0x10, 0x20, 0x01];
const WRITABLE = [0x7f, 0xe0, 0x83];

/* 表 4/5：MA → 平均次数，DO → Hz（null = 保留）；表 9：GN → [LSb/Gauss, 推荐量程 ±Gauss] */
const AVERAGES = [1, 2, 4, 8];
const RATE_HZ = [0.75, 1.5, 3, 7.5, 15, 30, 75, null];
const GAINS = [[1370, 0.88], [1090, 1.3], [820, 1.9], [660, 2.5], [440, 4.0], [390, 4.7], [330, 5.6], [230, 8.1]];
/* 表 6：MS → 测量配置；偏置场（Gauss，X/Y/Z）取规格表自检典型值；保留配置不出数据 */
const CONFIGS = [
  { name: 'normal', bias: null },
  { name: 'positive-bias', bias: [1.16, 1.16, 1.08] },
  { name: 'negative-bias', bias: [-1.16, -1.16, -1.08] },
  { name: 'reserved', reserved: true },
];
/* 表 12：MD → 模式 */
const MODES = ['continuous', 'single', 'idle', 'idle'];
const IDLE_BITS = 0x03;

const AXES = ['x', 'y', 'z'];
const CODE_MIN = -2048;
const CODE_MAX = 2047;
const OVERFLOW = -4096;

const MEASURE_US = 6_000;
const WRITE_US = 250;
const ANALOG_READY_US = 50_000;

/* 磁场分量：单位 Gauss（1 Gauss = 100 µT） */
const gauss = (def) => ({ ...num(-100, 100, def), hint: 'gauss -100..100' });

const FIELD = { x: gauss(0.2), y: gauss(0), z: gauss(0.4) };

export const hmc5883l = {
  type: 'hmc5883l', needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: ['drdy'], actions: ['set'],
  observations: observe({number: 'x y z rateHz averaging gain rangeGauss measurements dropped reads', boolean: 'rdy lock', string: 'mode measurement', object: 'raw'}, {x: 'G', y: 'G', z: 'G', rateHz: 'Hz', rangeGauss: 'G'}),
  params: FIELD,
  setParams: inputs(FIELD, Object.fromEntries(AXES.map((axis) => [axis, ['G', `Magnetic field along ${axis.toUpperCase()}.`]]))),
  create(io) {
    const field = { x: io.params.x, y: io.params.y, z: io.params.z };
    const regs = new Uint8Array(DEFAULTS);
    let outX = 0; let outY = 0; let outZ = 0;
    let seenMask = 0;
    let pointer = 0; let expectPointer = false;
    let rdy = false; let lock = false; let applied = 0;
    let hasPending = false; let pendX = 0; let pendY = 0; let pendZ = 0;
    let readyAt = 0; let anchor = 0; let ticks = 0; let contPeriodUs = 0;
    let measureTimer = null; let writeTimer = null;
    let measurements = 0; let dropped = 0; let reads = 0;

    const mode = () => MODES[regs[MODE] & 3];
    const rate = () => RATE_HZ[(regs[CRA] >> 2) & 7];
    const gain = () => GAINS[regs[CRB] >> 5];
    const hasDrdy = io.has('drdy');
    const drdy = (low) => { if (hasDrdy) io.drive('drdy', low ? 0 : null); };
    if (hasDrdy) io.wirePull('drdy', 1);

    /* 一次 ADC 读数：越界返回 null */
    const code = (g, lsb) => { const c = Math.round(g * lsb); return c < CODE_MIN || c > CODE_MAX ? null : c; };
    const sampleAxis = (v, lsb, b) => {
      const m1 = code(v, lsb);
      if (b === undefined) return m1 ?? OVERFLOW;
      const m2 = code(v + b, lsb);
      if (m1 === null || m2 === null) return OVERFLOW;
      const net = m2 - m1;
      return net < CODE_MIN || net > CODE_MAX ? OVERFLOW : net;
    };

    const unlock = () => { lock = false; seenMask = 0; };
    const cancel = () => {
      measureTimer?.(); writeTimer?.(); measureTimer = null; writeTimer = null;
      if (hasPending) { hasPending = false; drdy(false); }
    };

    /* 出数前 250 µs：测量用上一次测量时生效的增益；锁定或保留配置则丢弃，否则 RDY 清零、DRDY 拉低，250 µs 后放入。
       放入时刻再查 LOCK：这 250 µs 里主机开始读数据或读了模式寄存器，则放弃这组——数据寄存器保留主机正在读的旧组，
       RDY 维持清零（只在六个寄存器写入后置位），DRDY 照常释放。LOCK 为假时 seenMask 必为 0，放入无需再解锁 */
    const finish = (single) => {
      writeTimer = null;
      if (hasPending) {
        if (lock) dropped++;
        else { outX = pendX; outY = pendY; outZ = pendZ; rdy = true; }
        hasPending = false; drdy(false);
      }
      if (single) regs[MODE] |= IDLE_BITS;
    };
    const finishCont = () => finish(false);
    const finishSingle = () => finish(true);
    const measure = (single) => {
      const lsb = applied; applied = gain()[0]; measurements++;
      const config = CONFIGS[regs[CRA] & 3];
      if (lock || config.reserved) dropped++;
      else {
        const bias = config.bias;
        pendX = sampleAxis(field.x, lsb, bias ? bias[0] : undefined);
        pendY = sampleAxis(field.y, lsb, bias ? bias[1] : undefined);
        pendZ = sampleAxis(field.z, lsb, bias ? bias[2] : undefined);
        hasPending = true; rdy = false; drdy(true);
      }
      writeTimer = io.after(WRITE_US, single ? finishSingle : finishCont);
    };

    /* 出数时刻按绝对时刻排程，测量在其前 250 µs */
    const before = (readyUs, fn) => io.after(Math.max(0, readyUs - WRITE_US - io.nowUs()), fn);
    const onContTick = () => { measure(false); tick(); };
    const onSingleMeasure = () => { measureTimer = null; measure(true); };
    const tick = () => {
      ticks++;
      measureTimer = before(anchor + ticks * contPeriodUs, onContTick);
    };
    const start = () => {
      cancel();
      const now = io.nowUs();
      const m = regs[MODE] & 3;
      if (m === 1) { measureTimer = before(Math.max(now, readyAt) + MEASURE_US, onSingleMeasure); return; }
      const r = rate();
      if (m !== 0 || !r) return;
      contPeriodUs = 1e6 / r;
      anchor = Math.max(now + 2 * contPeriodUs, readyAt + MEASURE_US) - contPeriodUs; ticks = 0;
      tick();
    };

    const reset = () => {
      cancel();
      regs[0] = DEFAULTS[0]; regs[1] = DEFAULTS[1]; regs[2] = DEFAULTS[2];
      outX = 0; outY = 0; outZ = 0;
      rdy = false; unlock(); applied = gain()[0]; pointer = 0; expectPointer = false;
      readyAt = io.nowUs() + ANALOG_READY_US;
      drdy(false);
      start();
    };

    /* 写 CRB 只改增益；写 CRA、模式寄存器解锁；写模式寄存器重新开始测量，连续模式下写 CRA 也重新计时 */
    const store = (reg, value) => {
      if (reg > MODE) return;
      regs[reg] = value & WRITABLE[reg];
      if (reg === CRB) return;
      unlock();
      if (reg === MODE || (regs[MODE] & 3) === 0) start();
    };

    const raw = () => ({ x: outX, y: outY, z: outZ });
    const readData = (reg) => {
      const k = reg - DATA_FIRST;
      const axis = k >> 1;
      const word = (axis === 0 ? outX : axis === 1 ? outZ : outY) & 0xffff;
      seenMask |= 1 << k;
      if (seenMask === 0x3f) { unlock(); rdy = false; reads++; io.emit('read', { raw: { x: outX, y: outY, z: outZ }, reads }); } else lock = true;
      return k & 1 ? word & 0xff : word >> 8;
    };
    const readRegister = (reg) => {
      if (reg >= DATA_FIRST && reg <= DATA_LAST) return readData(reg);
      if (reg === STATUS) return (lock ? 2 : 0) | (rdy ? 1 : 0);
      if (reg === MODE) lock = true;
      if (reg <= MODE) return regs[reg];
      if (reg === 0x0a) return 0x48;
      if (reg === 0x0b) return 0x34;
      if (reg === 0x0c) return 0x33;
      return 0;
    };

    io.i2c(ADDRESS, {
      begin: (write) => { if (write) expectPointer = true; },
      write(byte) {
        if (expectPointer) { pointer = byte; expectPointer = false; return true; }
        store(pointer, byte); pointer = (pointer + 1) & 0xff;
        return true;
      },
      read() { const reg = pointer; pointer = reg === DATA_LAST ? DATA_FIRST : (reg + 1) & 0xff; return readRegister(reg); },
    });
    reset();

    /* set 与参数同一规格：先全部校验再生效 */
    const value = (key, input) => {
      const spec = hmc5883l.params[key];
      const v = spec.parse(input);
      if (!spec.check(v)) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (hmc5883l): set ${key} = ${JSON.stringify(input)} is invalid (${spec.hint})`, { exit: EXIT.USAGE });
      return v;
    };

    return {
      state: () => ({
        ...field, mode: mode(), rateHz: rate(), averaging: AVERAGES[(regs[CRA] >> 5) & 3], measurement: CONFIGS[regs[CRA] & 3].name,
        gain: gain()[0], rangeGauss: gain()[1], raw: raw(), rdy, lock, measurements, dropped, reads,
      }),
      power: (on) => { if (on) reset(); else cancel(); },
      actions: {
        set: (a) => Object.assign(field, Object.fromEntries(AXES.filter((k) => a[k] !== undefined).map((k) => [k, value(k, a[k])]))),
      },
    };
  },
};
