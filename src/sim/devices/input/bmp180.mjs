/**
 * [INPUT]: 依赖 ../define 的 num。
 * [OUTPUT]: 对外提供 bmp180（BMP180 / BMP085 数字气压计，I2C）设备定义。
 * [POS]: sim/devices/input 的 I2C 补偿型传感器；依据 Bosch Sensortec BMP180 数据手册 BST-BMP180-DS000-09（Rev. 2.5，2013-04-05）实现：
 *        地址 0x77（5.2 节）；0xD0 芯片 ID 0x55；0xE0 写 0xB6 软复位，等同上电复位；0xAA–0xBF 为 11 个大端 16 位校准字（表 5），取 3.5 节例题芯片的系数；
 *        0xF4 ctrl_meas = oss<7:6> | sco<5> | 测量码<4:0>，0x2E 测温度、0x34 | oss<<6 测气压（表 8），sco 在转换期间读回 1，
 *        到表 8 最大转换时间（温度 4.5 ms，气压 4.5/7.5/13.5/25.5 ms）清零并填 0xF6–0xF8；结果寄存器复位值 80 00 00（图 6 存储器映射）。
 *        UT = MSB<<8 | LSB，UP = (MSB<<16 | LSB<<8 | XLSB) >> (8 − oss)；原始码由设定温度、气压按图 4 补偿算法反解，2 的幂除法按例题向下取整（即右移，
 *        例题 −7357·p / 2^16 = −7859）。唯一的非 2 次幂除法 X2 = MC·2^11 / (X1 + MD) 有两种读法：例题向下取整（−2344），C 主机的“/”向零截断。
 *        温度码取例题读法下 T 正好等于设定值（0.1 °C）的码段里、两种读法分歧（T 与各 oss 的 B3/B4）最少且离中点最近的码，15.0 °C 得例题的 UT 27898；
 *        气压码取 C 截断读法补偿后正好等于设定值（1 Pa）的码段里、例题读法也最接近的码，取不到时取最近的码：oss 0/1 每码约 3/1.5 Pa，最多差 3/2 Pa；
 *        中间值 p 每跨 256 的整数倍结果跳一级，oss 2/3 也有约 0.6% 的整数气压到不了，最多差 2 Pa。0.1 °C 网格上有 8 个温度（−36.5、−23.7、−20.6、
 *        −20.1、−19.9、−17.7、−15.5、−15.0 °C）找不到分歧为零的码：C 主机照样读最近值，例题读法的主机气压最多差 7 Pa。state().reading 按 C 主机读法。
 *        把 2 的幂除法写成“/”的主机偏离例题读法，不在保证之内。转换在结束时刻采样设定值，气压反解用当前温度对应的 B5。
 *        未定义的测量码只存值不转换；转换中再写 0xF4 以新命令重新开始；10 ms 启动时间不建模（上电即应答）；未列出的保留寄存器读 0。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { num, inputs, observe } from '../define.mjs';

const ADDRESS = 0x77;
const CHIP_ID = 0x55;
const SOFT_RESET = 0xb6;
const REG = { calib: 0xaa, id: 0xd0, reset: 0xe0, ctrl: 0xf4, out: 0xf6 };
const OUT_RESET = 0x800000;
const SCO = 0x20;
const OSS = [0, 1, 2, 3];

/* 表 5 的顺序（0xAA 起每字两字节，高字节在前）；数值是 3.5 节例题芯片 */
const CAL = { AC1: 408, AC2: -72, AC3: -14383, AC4: 32741, AC5: 32757, AC6: 23153, B1: 6190, B2: 4, MB: -32768, MC: -8711, MD: 2868 };
const EEPROM = Object.values(CAL).flatMap((v) => [(v >> 8) & 0xff, v & 0xff]);

/* ---------------- 图 4 补偿算法（2 的幂按例题向下取整，即算术右移；无符号量按 32 位） ---------------- */
const floorDiv = (a, b) => Math.floor(a / b);
const truncDiv = (a, b) => Math.trunc(a / b);
const u32 = (v) => v >>> 0;
/* X2 = MC·2^11 / (X1 + MD) 的两种读法：HOST 是 C 主机“/”的向零截断（固件实际算的），EXAMPLE 是 3.5 节例题的向下取整 */
const HOST = truncDiv;
const EXAMPLE = floorDiv;

/* 温度段：返回 B5 与以 0.1 °C 为单位的 T；div 是 X2 的取整读法 */
function compensateTemperature(ut, div) {
  const x1 = floorDiv((ut - CAL.AC6) * CAL.AC5, 2 ** 15);
  const b5 = x1 + div(CAL.MC * 2 ** 11, x1 + CAL.MD);
  return { b5, t: floorDiv(b5 + 8, 2 ** 4) };
}

/* 气压段里只依赖 B5 与 oss 的系数 */
function pressureTerms(b5, oss) {
  const b6 = b5 - 4000; const square = floorDiv(b6 * b6, 2 ** 12);
  const x3 = floorDiv(CAL.B2 * square, 2 ** 11) + floorDiv(CAL.AC2 * b6, 2 ** 11);
  const b3 = floorDiv((CAL.AC1 * 4 + x3) * 2 ** oss + 2, 4);
  const y3 = floorDiv(floorDiv(CAL.AC3 * b6, 2 ** 13) + floorDiv(CAL.B1 * square, 2 ** 16) + 2, 2 ** 2);
  return { b3, b4: floorDiv(u32(CAL.AC4 * u32(y3 + 32768)), 2 ** 15) };
}

function compensatePressure({ b3, b4 }, up, oss) {
  const b7 = u32(u32(up - b3) * (50000 >> oss));
  const p = b7 < 0x80000000 ? floorDiv(b7 * 2, b4) : floorDiv(b7, b4) * 2;
  const x1 = floorDiv(floorDiv(p, 2 ** 8) ** 2 * 3038, 2 ** 16);
  const x2 = floorDiv(-7357 * p, 2 ** 16);
  return p + floorDiv(x1 + x2 + 3791, 2 ** 4);
}

/* ---------------- 反解：设定值 → 原始码 ---------------- */
/* f 在 [lo, hi] 上单调不减：最小的 f(x) ≥ y 的 x，没有则 hi + 1 */
function firstAtLeast(lo, hi, f, y) {
  let a = lo; let b = hi + 1;
  while (a < b) { const m = Math.floor((a + b) / 2); if (f(m) >= y) b = m; else a = m + 1; }
  return a;
}

/* 补偿值正好为 y 的整段码，按离中点由近到远（等距取较小码）找 score 最小的码，score === 0 立即返回；y 落在两码之间取更近者，超出量程钳在端点 */
function pickBestCode(lo, hi, f, y, score) {
  const first = firstAtLeast(lo, hi, f, y);
  if (first > hi) return hi;
  if (f(first) !== y) return first > lo && y - f(first - 1) <= f(first) - y ? first - 1 : first;
  const last = firstAtLeast(first, hi, f, y + 1) - 1;
  if (first === last) return first;
  /* 与 Array.from(first..last).sort(|a - mid| - |b - mid|) 同序：偶数长度先 (m, m+1, m-1, m+2, ...)，奇数长度先 (m, m-1, m+1, m-2, ...) */
  const len = last - first + 1;
  const midLo = (first + last) >> 1;
  let best = midLo;
  let bestScore = score(midLo);
  if (bestScore === 0) return best;
  if ((len & 1) === 0) {
    let right = midLo + 1;
    let left = midLo - 1;
    while (right <= last) {
      const sr = score(right);
      if (sr < bestScore) { best = right; bestScore = sr; if (sr === 0) return best; }
      right++;
      if (left >= first) {
        const sl = score(left);
        if (sl < bestScore) { best = left; bestScore = sl; if (sl === 0) return best; }
        left--;
      }
    }
  } else {
    let left = midLo - 1;
    let right = midLo + 1;
    while (left >= first) {
      const sl = score(left);
      if (sl < bestScore) { best = left; bestScore = sl; if (sl === 0) return best; }
      left--;
      const sr = score(right);
      if (sr < bestScore) { best = right; bestScore = sr; if (sr === 0) return best; }
      right++;
    }
  }
  return best;
}

/* X1 + MD > 0 以上 T 随 UT 单调 */
const UT_MIN = firstAtLeast(0, 0xffff, (ut) => floorDiv((ut - CAL.AC6) * CAL.AC5, 2 ** 15) + CAL.MD, 1);

/* 两种读法在这个温度码上的分歧：T 不同记 100，每个 oss 的 B3、B4 各不同一处记 1；0 即两类主机读回同一数值 */
const split = (ut) => {
  const a = compensateTemperature(ut, HOST); const b = compensateTemperature(ut, EXAMPLE);
  let diff = a.t !== b.t ? 100 : 0;
  for (let oss = 0; oss < 4; oss++) {
    const x = pressureTerms(a.b5, oss); const y = pressureTerms(b.b5, oss);
    if (x.b3 !== y.b3) diff++;
    if (x.b4 !== y.b4) diff++;
  }
  return diff;
};

/* 例题读法下 T 正好等于设定值的码段，从中点往外取分歧最少的码（15.0 °C 得例题的 UT 27898） */
let tempMemo = null;
function rawTemperature(celsius) {
  if (tempMemo && tempMemo.celsius === celsius) return tempMemo.ut;
  const ut = pickBestCode(UT_MIN, 0xffff, (u) => compensateTemperature(u, EXAMPLE).t, Math.round(celsius * 10), split);
  tempMemo = { celsius, ut };
  return ut;
}

/* 主读法补偿后正好等于设定值的码段里，取例题读法也最接近设定值的码，再取靠中点的；取不到时取主读法最近的码 */
let pressMemo = null;
function rawPressure(pa, celsius, oss) {
  if (pressMemo && pressMemo.pa === pa && pressMemo.celsius === celsius && pressMemo.oss === oss) return pressMemo.up;
  const ut = rawTemperature(celsius); const target = Math.round(pa);
  const host = pressureTerms(compensateTemperature(ut, HOST).b5, oss);
  const example = pressureTerms(compensateTemperature(ut, EXAMPLE).b5, oss);
  const up = pickBestCode(
    Math.max(0, host.b3),
    (1 << (16 + oss)) - 1,
    (u) => compensatePressure(host, u, oss),
    target,
    (u) => Math.abs(compensatePressure(example, u, oss) - target),
  );
  pressMemo = { pa, celsius, oss, up };
  return up;
}

/* 表 8：测量码 → 按 oss 索引的最大转换时间（µs）与结果位数；结果左对齐放进 0xF6–0xF8 的 24 位 */
const MEASUREMENTS = {
  0x0e: { kind: 'temperature', us: [4500, 4500, 4500, 4500], bits: [16, 16, 16, 16], raw: (q) => rawTemperature(q.temperature) },
  0x14: { kind: 'pressure', us: [4500, 7500, 13500, 25500], bits: [16, 17, 18, 19], raw: (q, oss) => rawPressure(q.pressure, q.temperature, oss) },
};

const ENV = { temperature: num(-40, 85, 25), pressure: num(30000, 110000, 101325) };

export const bmp180 = {
  type: 'bmp180', needs: ['i2c'], pins: ['sda', 'scl'], actions: ['set'],
  observations: observe({number: 'temperature pressure ut up oss resets', string: 'converting', object: 'reading conversions'}, {temperature: '°C', pressure: 'Pa'}),
  params: ENV,
  setParams: inputs(ENV, { temperature: ['°C', 'Ambient air temperature.'], pressure: ['Pa', 'Ambient air pressure.'] }),
  create(io) {
    const q = { temperature: io.params.temperature, pressure: io.params.pressure };
    const last = { temperature: null, pressure: null };
    const conversions = { temperature: 0, pressure: 0 };
    let ctrl = 0; let out = OUT_RESET; let pointer = 0; let got = 0; let resets = 0;
    let pending = null; let converting = null;

    const cancel = () => { pending?.(); pending = null; converting = null; };
    const reset = () => { cancel(); ctrl = 0; out = OUT_RESET; };

    const finish = (m, oss) => {
      pending = null; converting = null;
      const raw = m.raw(q, oss);
      out = raw << (24 - m.bits[oss]);
      ctrl &= ~SCO;
      last[m.kind] = { raw, oss };
      conversions[m.kind]++;
      io.emit('conversion', { kind: m.kind, oss, raw, ...q });
    };
    const startOrStore = (byte) => {
      cancel();
      const m = MEASUREMENTS[byte & 0x1f];
      if (!(byte & SCO) || !m) { ctrl = byte & ~SCO; return; }
      ctrl = byte; converting = m.kind;
      const oss = byte >> 6;
      pending = io.after(m.us[oss], () => finish(m, oss));
    };
    const store = (reg, byte) => {
      if (reg === REG.ctrl) startOrStore(byte);
      if (reg === REG.reset && byte === SOFT_RESET) { resets++; reset(); io.emit('reset', { resets }); }
    };
    const load = (reg) => {
      if (reg >= REG.calib && reg < REG.calib + EEPROM.length) return EEPROM[reg - REG.calib];
      if (reg >= REG.out && reg < REG.out + 3) return (out >> (8 * (REG.out + 2 - reg))) & 0xff;
      if (reg === REG.id) return CHIP_ID;
      return reg === REG.ctrl ? ctrl : 0;
    };

    /* 写：首字节是寄存器地址，之后逐字节写入并自增；读：从地址起自增 */
    io.i2c(ADDRESS, {
      begin: (write) => { if (write) got = 0; },
      write(byte) {
        if (got++ === 0) pointer = byte; else { store(pointer, byte); pointer = (pointer + 1) & 0xff; }
        return true;
      },
      read() { const byte = load(pointer); pointer = (pointer + 1) & 0xff; return byte; },
    });

    /* C 主机按图 4 从最近一次 UT/UP 算出的读数 */
    const reading = () => {
      if (!last.temperature) return null;
      const { b5, t } = compensateTemperature(last.temperature.raw, HOST);
      const p = last.pressure && compensatePressure(pressureTerms(b5, last.pressure.oss), last.pressure.raw, last.pressure.oss);
      return { temperature: t / 10, pressure: p ?? null };
    };

    return {
      state: () => ({
        ...q, ut: last.temperature?.raw ?? null, up: last.pressure?.raw ?? null, oss: last.pressure?.oss ?? null,
        reading: reading(), converting, conversions: { ...conversions }, resets,
      }),
      power: (on) => { if (on) reset(); else cancel(); },
      actions: {
        set: (a) => {
          if (a.temperature !== undefined) q.temperature = Number(a.temperature);
          if (a.pressure !== undefined) q.pressure = Number(a.pressure);
        },
      },
    };
  },
};
