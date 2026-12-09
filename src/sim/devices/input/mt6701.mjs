/**
 * [INPUT]: 依赖 core/errors 的 fail、EXIT，../define 的 address、flag、inputs、num、observe、observeInputs、oneOf。
 * [OUTPUT]: 对外提供 mt6701（I2C）与 mt6701Ssi（SSI，三线只读）设备定义。
 * [POS]: sim/devices/input 的磁旋转编码器；依据 MagnTek《MT6701 Hall Based Angle Position Encoder Sensor》Rev.1.8 2022.12 实现：
 *        I2C（7.7 节）：缺省 7 位从机地址 0x06（可编程为 0x46）；14 位角度在 0x03（Angle[13:6]）与 0x04（bit7..2 = Angle[5:0]，bit1..0 NA，读作 0）；
 *        图 20 只画了单字节读，并注明“先读 0x03 再读 0x04”——模型在读 0x03 时锁存当前角度，0x04 给出同一次采样的低 6 位；
 *        没有先读 0x03 就读 0x04、或在一次读事务里连读多个字节（手册没有写地址自增，按自增给出下一个寄存器）计 unmodeled。
 *        EEPROM 寄存器（8.1 节表）：0x25、0x29、0x30–0x34、0x38、0x3E–0x40 可读写；出厂内容手册没有给出（只有型号表的功能描述），
 *        没写过的字节读作 0 并计 unmodeled；写入照存。8.2 节编程：0x09 写 0xB3 后 0x0A 写 0x05 把当前 EEPROM 寄存器写入非易失存储，
 *        之后 >600 ms 不许操作（期间的访问计 unmodeled）；掉电再上电时 EEPROM 寄存器回到最近一次编程的内容（没编程过的写入丢失）。
 *        DIR（0x29[1]）、ZERO（0x32[3:0]、0x33）手册只说是“输出方向”“零位”，没有说是否作用于 I2C/SSI 的数字角度：写过它们之后再读角度计 unmodeled，
 *        角度照原值给出。其余地址（含主流库写的 0x28）不在手册寄存器表里，读写计 unmodeled（读作 0，写入不存）。
 *        SSI（7.8 节、图 24/25）：CSN 低开始，CLK 空闲为高，DO 在 CLK 上升沿驱动、下降沿采样；一帧 24 位：D13..D0、Mg[3:0]、CRC[5:0]，
 *        Mg[1:0] 0 正常 / 1 磁场太强 / 2 磁场太弱，Mg[2] 按键，Mg[3] 失跟踪；CRC 多项式 x^6 + x + 1、MSB 先进，覆盖 D[13:0] 与 Mg[3:0] 共 18 位
 *        （手册没写初值，按 0）。CSN 下降时锁存角度与状态；第 24 位之后的时钟计 unmodeled、不驱动。硬件 SPI 采样沿在下降沿的模式 1、2 相符，0、3 计 unmodeled。
 *        物理量：angle（磁铁角度，度，按型号表“CCW Rotate Angle Increase”的方向）→ 码 = floor(angle / 360 × 16384) mod 16384；
 *        field（normal / strong / weak）、push、trackLoss 只出现在 SSI 状态位里。
 *        不建模：ABZ/UVW/PWM/模拟输出与 PUSH 引脚、迟滞滤波、上电时间、按键检测算法（push 由场景直接给出）、EEPROM 编程的 VDD > 4.5 V 条件。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { flag, inputs, num, observe, observeInputs, oneOf } from '../define.mjs';

const ANGLE_HI = 0x03; const ANGLE_LO = 0x04;
const EEPROM = new Set([0x25, 0x29, 0x30, 0x31, 0x32, 0x33, 0x34, 0x38, 0x3e, 0x3f, 0x40]);
/* 写过就可能改变“输出”的配置：DIR 0x29、ZERO 0x32[3:0] / 0x33 */
const OUTPUT_CONFIG = new Set([0x29, 0x32, 0x33]);
const KEY = [[0x09, 0xb3], [0x0a, 0x05]];
const PROGRAM_BUSY_US = 600_000;
const FIELD = { normal: 0, strong: 1, weak: 2 };
const COUNTS = 16384;

const SCENE = {
  angle: { ...num(0, 360, 0), hint: 'magnet angle, degrees (CCW increasing, 360 = 0)' },
  field: oneOf(Object.keys(FIELD), 'normal'),
  push: flag(false),
  trackLoss: flag(false),
};
const SET = inputs(SCENE, {
  angle: ['°', 'Magnet angle; the 14-bit code is floor(angle / 360 x 16384) mod 16384.'],
  field: [null, 'Magnetic field status reported in SSI Mg[1:0]: normal, strong (too strong) or weak (too weak).'],
  push: [null, 'Push-button detected (SSI Mg[2]).'],
  trackLoss: [null, 'Loss of track (SSI Mg[3]).'],
});

const code = (angle) => Math.floor((angle / 360) * COUNTS) % COUNTS;

/* CRC-6，多项式 x^6 + x + 1（0x03），MSB 先进，初值 0，6 位查表分 3 步覆盖 18 位数据 */
const CRC6_LUT = new Uint8Array(64);
for (let i = 0; i < 64; i++) {
  let c = i;
  for (let b = 0; b < 6; b++) {
    const top = c & 0x20;
    c = (c << 1) & 0x3f;
    if (top) c ^= 0x03;
  }
  CRC6_LUT[i] = c;
}
export function mt6701Crc(data18) {
  let crc = CRC6_LUT[(data18 >> 12) & 0x3f];
  crc = CRC6_LUT[crc ^ ((data18 >> 6) & 0x3f)];
  return CRC6_LUT[crc ^ (data18 & 0x3f)];
}

function createCore(io, type) {
  const scene = Object.fromEntries(Object.keys(SCENE).map((k) => [k, io.params[k]]));
  let image = new Map(); let saved = new Map();
  let unmodeled = 0; let ignored = 0; let programs = 0; let busyUntil = -1; let keyStep = 0;
  let configWritten = false; let configReported = false;
  const report = (reason, detail = {}) => { unmodeled++; io.emit('unmodeled', { reason, ...detail }); };
  const busy = () => {
    if (busyUntil < 0) return false;
    if (io.nowUs() >= busyUntil) { busyUntil = -1; return false; }
    report('access within 600 ms after the EEPROM programming command (8.2: "waiting >600ms without any operation")');
    return true;
  };
  const angleRead = () => {
    if (configWritten && !configReported) { configReported = true; report('angle read after DIR / ZERO were written: the datasheet does not say whether they act on the digital angle'); }
    return code(scene.angle);
  };
  /* 角度寄存器之外的读：EEPROM 寄存器或表外地址 */
  const readReg = (reg) => {
    if (EEPROM.has(reg)) {
      if (!image.has(reg)) { report('EEPROM register never written: factory content is not given in the datasheet', { register: reg }); return 0; }
      return image.get(reg);
    }
    report('register not in the datasheet register map', { register: reg });
    return 0;
  };
  const writeReg = (reg, value) => {
    if (busy()) return;
    const [keyReg, keyValue] = KEY[keyStep];
    if (reg === keyReg && value === keyValue) {
      keyStep++;
      if (keyStep === KEY.length) { keyStep = 0; saved = new Map(image); programs++; busyUntil = io.nowUs() + PROGRAM_BUSY_US; io.emit('eeprom', { programs }); }
      return;
    }
    keyStep = 0;
    if (EEPROM.has(reg)) { image.set(reg, value); if (OUTPUT_CONFIG.has(reg)) { configWritten = true; configReported = false; } return; }
    report('register not in the datasheet register map', { register: reg, value });
  };
  const set = (a) => {
    const next = {};
    for (const [n, spec] of Object.entries(SCENE)) {
      if (a[n] === undefined) continue;
      const value = spec.parse(a[n]);
      if (!spec.check(value)) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (${type}): set ${n} = ${JSON.stringify(a[n])} is invalid (${spec.hint})`, { exit: EXIT.USAGE });
      next[n] = value;
    }
    Object.assign(scene, next);
  };
  const status = () => FIELD[scene.field] | (scene.push ? 4 : 0) | (scene.trackLoss ? 8 : 0);
  return {
    scene, angleRead, readReg, writeReg, busy, report, status, set,
    ignore: () => { ignored++; },
    state: (extra) => ({
      ...scene, code: code(scene.angle), eeprom: Object.fromEntries([...image].map(([k, v]) => [`0x${k.toString(16)}`, v])),
      programs, ignored, unmodeled, ...extra,
    }),
    power(on) { if (on) { image = new Map(saved); keyStep = 0; busyUntil = -1; configWritten = [...image.keys()].some((k) => OUTPUT_CONFIG.has(k)); configReported = false; } },
  };
}

const ssiAddress = { ...oneOf(['0x06', '0x46'], '0x06'), parse: (v) => (typeof v === 'number' ? `0x${v.toString(16).padStart(2, '0')}` : String(v).toLowerCase()), hint: '0x06 (default) | 0x46 (programmed alternative)' };

const OBSERVATIONS = [
  ...observeInputs(SET),
  ...observe({ number: 'code programs ignored unmodeled', object: 'eeprom' }),
];

export const mt6701 = {
  type: 'mt6701', chips: ['MT6701'], needs: ['i2c'], pins: ['sda', 'scl'], actions: ['set'],
  params: { address: ssiAddress, ...SCENE },
  setParams: SET,
  observations: [...OBSERVATIONS, ...observe({ number: 'latched reads' })],
  create(io) {
    const m = createCore(io, 'mt6701');
    let pointer = 0; let expectAddress = true; let latched = null; let reads = 0; let inRead = 0;
    io.i2c(parseInt(io.params.address, 16), {
      begin: (write) => { expectAddress = write; inRead = 0; if (!write) m.busy(); },
      write(byte) {
        if (expectAddress) { pointer = byte; expectAddress = false; return true; }
        m.writeReg(pointer, byte);
        pointer = (pointer + 1) & 0xff;
        return true;
      },
      read() {
        if (inRead++ === 1) m.report('multi-byte read: Figure-20 only shows single-byte reads; the next register is given (address auto-increment assumed)', { register: pointer });
        const reg = pointer; pointer = (pointer + 1) & 0xff;
        if (reg === ANGLE_HI) { reads++; latched = m.angleRead(); return latched >> 6; }
        if (reg === ANGLE_LO) {
          if (latched === null) { m.report('0x04 read without a preceding 0x03 read ("read Register 0x03 first")'); return (m.angleRead() & 0x3f) << 2; }
          const lo = (latched & 0x3f) << 2; latched = null; return lo;
        }
        return m.readReg(reg);
      },
    });
    return {
      state: () => m.state({ latched, reads }),
      power: m.power,
      actions: { set: m.set },
    };
  },
};

/* SSI：CSN 下降锁存 24 位帧，按字节移出；硬件 SPI 的采样沿在下降沿（模式 1、2）才与手册相符 */
export const mt6701Ssi = {
  type: 'mt6701-ssi', chips: ['MT6701'], needs: ['spi'], pins: ['sck', 'cs', 'miso'], actions: ['set'],
  params: SCENE,
  setParams: SET,
  observations: [...OBSERVATIONS, ...observe({ number: 'frames lastFrame' })],
  create(io) {
    const m = createCore(io, 'mt6701-ssi');
    let frame = null; let sent = 0; let frames = 0; let lastFrame = null; let modeChecked = false;
    const latch = () => {
      const data = (m.angleRead() << 4) | m.status();
      frame = data * 64 + mt6701Crc(data); sent = 0; frames++; lastFrame = frame; modeChecked = false;
    };
    /* 只预看，不改状态（位翻转时 next() 与随后的 byte() 必须给同一个值） */
    const peek = () => (frame === null || sent >= 3 ? undefined : (frame >> ((2 - sent) << 3)) & 0xff);
    io.spi({
      clock: { cpha: 0, cpol: 1 },
      select(on) { if (on) latch(); else frame = null; },
      next: peek,
      byte(_, mode) {
        if (!modeChecked && mode !== null && mode !== undefined) {
          modeChecked = true;
          if (mode !== 1 && mode !== 2) m.report(`SPI mode ${mode}: MT6701 DO is captured on CLK falling edges (modes 1 and 2)`, { mode });
        }
        const value = peek();
        if (frame !== null && sent === 3) m.report('clocks beyond the 24-bit SSI frame');
        if (frame !== null) sent++;
        return value;
      },
    });
    return {
      state: () => m.state({ frames, lastFrame }),
      power: m.power,
      actions: { set: m.set },
    };
  },
};
