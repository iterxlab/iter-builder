/**
 * [INPUT]: 依赖 core/errors 的 fail、EXIT，../define 的 num、oneOf、inputs、observe。
 * [OUTPUT]: 对外提供 as5600（ams AS5600 12 位磁旋转位置传感器，I2C 0x36）设备定义。
 * [POS]: sim/devices/input 的 I2C 磁编码器；依据 ams《AS5600 12-Bit Programmable Contactless Potentiometer》Datasheet [v1-06] 2018-Jun-20 实现：
 *        地址与总线（I²C Interface、I²C Modes 两节）：0x36；字地址装进地址指针，每传一个字节加 1，8 位回绕（“including address overflow”）；
 *        无效字地址与写到无效地址的数据字节 NACK、数据不存，读无效地址得 0，指针照常递增；RAW ANGLE（0x0C）、ANGLE（0x0E）、MAGNITUDE（0x1B）
 *        在指针指向其高字节时抑制自增：读完低字节指针回到高字节，再读无需重写指针。
 *        寄存器（Figure 21）：ZMCO 0x00（只读）、ZPOS 0x01–0x02、MPOS 0x03–0x04、MANG 0x05–0x06（各 12 位）、CONF 0x07–0x08（14 位：WD、FTH、SF | PWMF、OUTS、HYST、PM）、
 *        STATUS 0x0B（MD 位 5、ML 位 4、MH 位 3）、RAW ANGLE、ANGLE（12 位）、AGC 0x1A、MAGNITUDE 0x1B–0x1C（12 位）、BURN 0xFF（只写）；上电时配置寄存器为 OTP 值，未编程为 0。
 *        物理量：angle（磁铁角度，度，按 DIR 接地时的顺时针方向给出；DIR 脚不建模）、field（芯片表面正交磁场，mT）、agc（AGC 增益计数）、magnitude（CORDIC 幅值）。
 *        RAW ANGLE = floor(angle / 360 × 4096)；MD = field ≥ Bz_ERROR 8 mT（Figure 11、Magnet Detection）；AGC 范围 5 V 0–255、3.3 V 0–128（AGC Register），
 *        MH = AGC 处于最小增益（0，磁铁太强），ML = AGC 处于最大增益（磁铁太弱）——手册只写“增益溢出”，没有给 mT 门限，所以 agc 单独注入。
 *        ANGLE（Angle Programming、Figure 28）：d = (RAW − ZPOS) mod 4096，范围 = MPOS 非 0 时 (MPOS − ZPOS) mod 4096，否则 MANG 非 0 时 MANG，否则 4096；
 *        范围内 ANGLE = floor(d × 4096 / 范围)（钳到 4095），范围外按 Figure 28 在被排除区间的中点分界，前半为 4095、后半为 0。HYST（1–3 LSB）：新值与上次输出差不超过它时保持。
 *        PM 低功耗模式按 Figure 6 的轮询时间 5 / 20 / 100 ms 刷新角度，NOM 每次读都是当前角度。
 *        手册没有写清、这里不编造的（计 unmodeled 并发事件）：范围不大于 18°（204 LSB）时的 ANGLE（照公式给出）、无磁铁（MD = 0）时读角度/幅值寄存器（给最后一次有磁铁时的值）、
 *        BURN 命令（OTP 烧写不持久化，寄存器不变）、WD 看门狗（不进 LPM3）。不建模：慢/快滤波与稳定时间、360° 边界的 10 LSB 回差、OUT 脚模拟/PWM 输出、上电时间 T_PU。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { inputs, num, observe, oneOf } from '../define.mjs';

const ADDRESS = 0x36;
const R = { zmco: 0x00, zpos: 0x01, mpos: 0x03, mang: 0x05, conf: 0x07, status: 0x0b, raw: 0x0c, angle: 0x0e, agc: 0x1a, magnitude: 0x1b, burn: 0xff };
/* 可写寄存器（高字节地址 → 可写位） */
const WORDS = { [R.zpos]: 0x0fff, [R.mpos]: 0x0fff, [R.mang]: 0x0fff, [R.conf]: 0x3fff };
/* 有效地址：配置、输出、状态、烧写 */
const VALID = new Set([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x1a, 0x1b, 0x1c, 0xff]);
/* 抑制自增的寄存器高字节 */
const NO_INCREMENT = new Set([0x0c, 0x0e, 0x1b]);
const POLL_US = [0, 5000, 20000, 100000];
const POWER_MODES = ['NOM', 'LPM1', 'LPM2', 'LPM3'];
/* 两字节寄存器：地址 → 高字节地址 */
const PAIRS = Object.fromEntries([R.zpos, R.mpos, R.mang, R.conf, R.raw, R.angle, R.magnitude].flatMap((hi) => [[hi, hi], [hi + 1, hi]]));
const BZ_ERROR = 8;
const MIN_RANGE = 204;

const SCENE = { angle: num(0, 360, 0), field: num(0, 200, 60), agc: num(0, 255, 128), magnitude: num(0, 4095, 2048) };

export const as5600 = {
  type: 'as5600', chips: ['AS5600'], needs: ['i2c'], pins: ['sda', 'scl'], actions: ['set'],
  observations: observe({
    number: 'angle field agc magnitude zpos mpos mang conf rawAngle outAngle status zmco burns ignored unmodeled',
    boolean: 'md ml mh', string: 'supply powerMode',
  }, { angle: '°', field: 'mT' }),
  setParams: inputs(SCENE, {
    angle: ['°', 'Magnet angle, increasing clockwise (DIR tied to GND).'],
    field: ['mT', 'Orthogonal magnetic field at the die surface; below 8 mT the magnet is not detected (MD = 0).'],
    agc: ['counts', 'Automatic gain control value; 0 = minimum gain overflow (MH), the supply maximum = maximum gain overflow (ML).'],
    magnitude: ['counts', 'CORDIC magnitude reported in the MAGNITUDE register.'],
  }),
  params: { ...SCENE, supply: oneOf(['5V', '3.3V'], '5V') },
  create(io) {
    const scene = Object.fromEntries(Object.keys(SCENE).map((k) => [k, io.params[k]]));
    const agcMax = io.params.supply === '5V' ? 255 : 128;
    let words = {}; let zmco = 0; let pointer = 0; let got = false; let burns = 0; let ignored = 0; let unmodeled = 0;
    let sample = null; let out = 0; let poll = null; let lastMagnet = { raw: 0, magnitude: 0 };
    const report = (reason, detail = {}) => { unmodeled++; io.emit('unmodeled', { reason, ...detail }); };

    const md = () => scene.field >= BZ_ERROR;
    const agcReg = () => Math.round(Math.min(scene.agc, agcMax));
    const statusReg = () => (md() ? 0x20 : 0) | (md() && agcReg() >= agcMax ? 0x10 : 0) | (md() && agcReg() === 0 ? 0x08 : 0);
    const measuredRaw = () => Math.floor((scene.angle % 360) / 360 * 4096) & 0x0fff;
    /* 低功耗模式：角度按轮询时间刷新；NOM 时 sample 为 null，读的就是当前角度 */
    const currentRaw = () => (sample ?? measuredRaw());
    const range = () => {
      const z = words[R.zpos]; const m = words[R.mpos]; const g = words[R.mang];
      if (m) return (m - z + 4096) % 4096 || 4096;
      return g || 4096;
    };
    const scaled = (raw) => {
      const span = range(); const d = (raw - words[R.zpos] + 4096) % 4096;
      if (span === 4096) return d;
      if (d <= span) return Math.min(4095, Math.floor(d * 4096 / span));
      return d - span < (4096 - span) / 2 ? 4095 : 0;
    };
    const angleOut = () => {
      const next = scaled(currentRaw()); const hyst = (words[R.conf] >> 2) & 3;
      if (Math.abs(next - out) > hyst) out = next;
      return out;
    };
    const restartPoll = () => {
      poll?.(); poll = null; sample = null;
      const period = POLL_US[words[R.conf] & 3];
      if (!period) return;
      const tick = () => { sample = measuredRaw(); poll = io.after(period, tick); };
      tick();
    };

    const reported = new Set(); let special = null;
    const once = (key, reason, detail) => { if (!reported.has(key)) { reported.add(key); report(reason, detail); } };
    const word = (hi) => {
      if (hi in WORDS) return words[hi];
      if (!md()) {
        once(hi, 'no magnet (MD = 0): the datasheet does not define the angle and magnitude registers', { register: hi });
        return hi === R.magnitude ? lastMagnet.magnitude : lastMagnet.raw;
      }
      if (hi === R.magnitude) return (lastMagnet.magnitude = Math.round(scene.magnitude));
      lastMagnet.raw = currentRaw();
      if (hi === R.raw) return currentRaw();
      if (range() <= MIN_RANGE) once('range', 'angular range not greater than 18 degrees', { range: range() });
      return angleOut();
    };
    const readByte = (a) => {
      if (!VALID.has(a)) return 0;
      if (a === R.zmco) return zmco;
      if (a === R.status) return statusReg();
      if (a === R.agc) return agcReg();
      if (a === R.burn) return 0;
      const hi = PAIRS[a];
      return a === hi ? word(hi) >> 8 : word(hi) & 0xff;
    };
    const writeByte = (a, v) => {
      if (!VALID.has(a)) return false;
      if (a === R.burn) {
        if (v === 0x80 || v === 0x40) { burns++; report(v === 0x80 ? 'BURN_ANGLE: OTP programming is not persisted' : 'BURN_SETTING: OTP programming is not persisted', { command: v }); }
        else report('unknown BURN command', { command: v });
        return true;
      }
      const hi = PAIRS[a];
      if (!(hi in WORDS)) { ignored++; return true; }
      const shift = a === hi ? 8 : 0;
      words[hi] = ((words[hi] & ~(0xff << shift)) | (v << shift)) & WORDS[hi];
      if (hi === R.conf) {
        restartPoll();
        if (words[R.conf] & 0x2000) report('watchdog (WD) is not modelled; the chip stays in the selected power mode');
      }
      io.mark();
      return true;
    };
    /* 指针在 RAW ANGLE / ANGLE / MAGNITUDE 的高字节时：读完低字节回到高字节；从低字节开始读则照常递增 */
    const advance = () => {
      const a = pointer;
      if (NO_INCREMENT.has(a)) { special = a; pointer = a + 1; }
      else if (special === a - 1) pointer = a - 1;
      else { special = null; pointer = (a + 1) & 0xff; }
      return a;
    };

    const reset = () => {
      words = { [R.zpos]: 0, [R.mpos]: 0, [R.mang]: 0, [R.conf]: 0 }; zmco = 0; pointer = 0; got = false; special = null; out = 0;
      lastMagnet = { raw: 0, magnitude: 0 };
      restartPoll();
    };

    io.i2c(ADDRESS, {
      begin: (write) => { got = !write; if (reported.size) reported.clear(); },
      write(byte) {
        if (!got) { got = true; pointer = byte; special = null; return VALID.has(pointer); }
        const a = pointer; pointer = (pointer + 1) & 0xff;
        return writeByte(a, byte);
      },
      read: () => readByte(advance()),
      end: () => { got = false; },
    });
    reset();

    const valid = (key, raw) => {
      const spec = SCENE[key]; const value = spec.parse(raw);
      if (!spec.check(value)) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (as5600): set ${key} = ${JSON.stringify(raw)} is invalid (${spec.hint})`, { exit: EXIT.USAGE });
      return value;
    };
    return {
      state: () => {
        const raw = currentRaw();
        const st = statusReg();
        return {
          ...scene, supply: io.params.supply, zpos: words[R.zpos], mpos: words[R.mpos], mang: words[R.mang], conf: words[R.conf],
          powerMode: POWER_MODES[words[R.conf] & 3],
          rawAngle: raw, outAngle: scaled(raw), status: st, md: (st & 0x20) !== 0, ml: (st & 0x10) !== 0, mh: (st & 0x08) !== 0,
          zmco, burns, ignored, unmodeled,
        };
      },
      power: (on) => { poll?.(); poll = null; if (on) reset(); },
      actions: {
        set: (a) => {
          const next = Object.fromEntries(Object.keys(SCENE).filter((k) => a[k] !== undefined).map((k) => [k, valid(k, a[k])]));
          Object.assign(scene, next);
          io.mark();
        },
      },
    };
  },
};
