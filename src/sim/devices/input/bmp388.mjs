/**
 * [INPUT]: 依赖 core/errors 的 fail、EXIT，../define 的 address、num、inputs、observe。
 * [OUTPUT]: 对外提供 bmp388（Bosch Sensortec BMP388 气压/温度传感器，I2C 0x76 / 0x77）、bmp388Spi（四线 SPI，模式 0/3，读首字节后带 1 字节 dummy）、与 bmp388Compensate（手册附录 9 的补偿式，测试用）。
 * [POS]: sim/devices/input 的 Bosch 气压传感器；依据 BST-BMP388-DS001-07 Revision 1.7（2020-11）实现：
 *        地址（§5.2）：111011x，SDO 接地 0x76、接 VDDIO 0x77；I2C 写是“寄存器地址、数据”成对（§5.2.1），读从指针起自动递增（§5.2.2）。
 *        寄存器（§4.2 表 24 复位值、§4.3）：CHIP_ID 0x00 = 0x50；ERR_REG 0x02（cmd_err、conf_err 读清）；STATUS 0x03（cmd_rdy 位 4、drdy_press 位 5、drdy_temp 位 6，
 *        读任一个气压 / 温度数据寄存器清对应位）；DATA 0x04–0x09（气压、温度各 24 位，XLSB 在前，复位 0x800000）；EVENT 0x10（por_detected，上电与软复位后为 1，读清）；
 *        INT_STATUS 0x11（drdy 位 3，读清）；INT_CTRL 0x19（复位 0x02：推挽、高有效；drdy_en 位 6、int_latch 位 2、int_level 位 1、int_od 位 0）；
 *        PWR_CTRL 0x1B（press_en、temp_en、mode 位 5:4：00 睡眠、01/10 强制、11 正常）；OSR 0x1C（复位 0x02）；ODR 0x1D；CONFIG 0x1F（iir_filter 位 3:1）；
 *        校准 0x31–0x45（表 23，小端，有无符号按表）；CMD 0x7E（读 0；0xB6 软复位、0xB0 fifo_flush）。保留地址读 0、写不生效。
 *        测量（§3.3、§3.9.2）：时长 = 234 + press_en × (392 + 2^osr_p × 2000) + temp_en × (313 + 2^osr_t × 2000) µs；强制模式测一次后 mode 回 00；
 *        正常模式每 5 ms × 2^odr_sel（odr_sel > 17 按 17）开始一次测量。测量结束写数据寄存器、置 drdy 位与（drdy_en 时）INT_STATUS.drdy、驱动可选 int 脚
 *        （§3.7.3：非锁存时读 INT_STATUS 或 2.5 ms 后撤销，锁存时读 INT_STATUS 才撤销；int_od、int_level 决定电平）。
 *        原始码（§3.4.1 表 6/7、附录 9）：分辨率 16 + osr 位（24 位寄存器里步长 2^(8 − osr)），开 IIR 后输出全 24 位；按附录 9 的浮点补偿式在当前码格上反解，
 *        取补偿结果离设定值最近的码，温度先定，它的 t_lin 交给气压反解。IIR（§3.4.3）：data = (old × c + adc) / (c + 1)，写 CONFIG、关掉某个通道、睡眠转正常时复位，
 *        之后第一个值原样通过。校准默认值取 Bosch Sensortec 社区“BMP388 API introduction”给出的一组。
 *        0x30（落在手册“0x30 .. 0x57 calibration data”范围内、但表 23 没有列出）按 Bosch 派生驱动（Adafruit BMP3XX validate_trimming_param、PX4 bmp388）读作
 *        0x31–0x45 的 CRC-8（多项式 0x1D、初值 0xFF、结果取反）：这是依据驱动而非手册的取值，见 README 支持表说明。
 *        STATUS.cmd_rdy：表 24 复位值写 0x00，表 27 写“1：命令解码器可以接受新命令”；命令在这里瞬时完成，cmd_rdy 恒为 1（否则手册自己的软复位流程无法开始）。
 *        手册没有写、这里不编造的（计 unmodeled 并发事件）：FIFO（fifo_mode 置 1；FIFO_LENGTH 恒 0、FIFO_DATA 读 0）、0x34 extmode_en_middle、表外命令码、
 *        SENSORTIME（单位未定义，恒 0）、I2C 看门狗。SPI（§5.3）：模式 0/3，写为“控制字节(bit7=0 + 7位地址)、数据”成对，读在地址字节(bit7=1)后先回 1 字节 dummy(0x00) 再自增返回寄存器；spi3 = 1 时不驱动 MISO。不建模：上电启动时间。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { address, inputs, num, observe } from '../define.mjs';

const REG = { chipId: 0x00, err: 0x02, status: 0x03, data: 0x04, event: 0x10, intStatus: 0x11, fifoConfig1: 0x17, intCtrl: 0x19, ifConf: 0x1a, pwrCtrl: 0x1b, osr: 0x1c, odr: 0x1d, config: 0x1f, crc: 0x30, calib: 0x31, cmd: 0x7e };
const WRITABLE = new Set([0x15, 0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x1f]);
const RESET = { 0x15: 0x01, 0x17: 0x02, 0x18: 0x02, 0x19: 0x02, 0x1c: 0x02 };
const CHIP_ID = 0x50;
const IIR = [0, 1, 3, 7, 15, 31, 63, 127];
const DRDY_PRESS = 0x20; const DRDY_TEMP = 0x40; const CMD_RDY = 0x10;

/* 校准默认值：Bosch Sensortec 社区帖子“BMP388 API introduction”的一组（NVM 原值） */
export const BMP388_TRIM = { T1: 27402, T2: 18868, T3: -10, P1: -244, P2: -3254, P3: 35, P4: 0, P5: 25879, P6: 31477, P7: -13, P8: -10, P9: 16342, P10: 29, P11: -60 };
/* 表 23 的布局：[名字, 字节数, 有符号] */
const LAYOUT = [['T1', 2, false], ['T2', 2, false], ['T3', 1, true], ['P1', 2, true], ['P2', 2, true], ['P3', 1, true], ['P4', 1, true], ['P5', 2, false], ['P6', 2, false],
  ['P7', 1, true], ['P8', 1, true], ['P9', 2, true], ['P10', 1, true], ['P11', 1, true]];
const trimBytes = (t) => LAYOUT.flatMap(([k, n]) => (n === 2 ? [t[k] & 0xff, (t[k] >> 8) & 0xff] : [t[k] & 0xff]));
/* Bosch 派生驱动的 CRC-8：多项式 0x1D、初值 0xFF，结果取反 */
function trimCrc(bytes) {
  let crc = 0xff;
  for (let data of bytes) {
    for (let i = 0; i < 8; i++) {
      const bit = (crc ^ data) & 0x80;
      crc = (crc << 1) & 0xff; data = (data << 1) & 0xff;
      if (bit) crc ^= 0x1d;
    }
  }
  return crc ^ 0xff;
}

/* 附录 9.1：NVM 原值 → 浮点系数 */
const quantize = (t) => ({
  t1: t.T1 / 2 ** -8, t2: t.T2 / 2 ** 30, t3: t.T3 / 2 ** 48,
  p1: (t.P1 - 2 ** 14) / 2 ** 20, p2: (t.P2 - 2 ** 14) / 2 ** 29, p3: t.P3 / 2 ** 32, p4: t.P4 / 2 ** 37, p5: t.P5 / 2 ** -3, p6: t.P6 / 2 ** 6,
  p7: t.P7 / 2 ** 8, p8: t.P8 / 2 ** 15, p9: t.P9 / 2 ** 48, p10: t.P10 / 2 ** 48, p11: t.P11 / 2 ** 65,
});
/* 附录 9.2 / 9.3：温度 °C、气压 Pa */
export function bmp388Compensate(c, ut, up) {
  const d1 = ut - c.t1; const tLin = d1 * c.t2 + d1 * d1 * c.t3;
  const t2 = tLin * tLin; const t3 = t2 * tLin;
  const out1 = c.p5 + c.p6 * tLin + c.p7 * t2 + c.p8 * t3;
  const out2 = up * (c.p1 + c.p2 * tLin + c.p3 * t2 + c.p4 * t3);
  const u2 = up * up;
  const d4 = u2 * (c.p9 + c.p10 * tLin) + u2 * up * c.p11;
  return { temperature: tLin, tLin, pressure: out1 + out2 + d4 };
}
const MAX_CODE = 0xffffff;
const clampCode = (u) => Math.min(MAX_CODE, Math.max(0, u));
/* 在步长 step 的码格上找离目标最近的码：先用连续解定位，再比较相邻格点 */
function nearest(f, target, guess, step) {
  const base = clampCode(Math.round(guess / step) * step);
  let best = base; let err = Math.abs(f(base) - target);
  for (let k = -2; k <= 2; k++) {
    if (k === 0) continue;
    const u = clampCode(base + k * step); const e = Math.abs(f(u) - target);
    if (e < err) { best = u; err = e; }
  }
  return best;
}
function inverse(c, temperature, pa, steps) {
  const tempOf = (u) => { const d1 = u - c.t1; return d1 * c.t2 + d1 * d1 * c.t3; };
  const x = c.t3 === 0 ? temperature / c.t2 : (-c.t2 + Math.sqrt(c.t2 * c.t2 + 4 * c.t3 * temperature)) / (2 * c.t3);
  const ut = nearest(tempOf, temperature, x + c.t1, steps.t);
  const d1 = ut - c.t1;
  const tLin = d1 * c.t2 + d1 * d1 * c.t3;
  const t2 = tLin * tLin; const t3 = t2 * tLin;
  const out1 = c.p5 + c.p6 * tLin + c.p7 * t2 + c.p8 * t3;
  const pCoeff = c.p1 + c.p2 * tLin + c.p3 * t2 + c.p4 * t3;
  const p9_10 = c.p9 + c.p10 * tLin;
  const p11 = c.p11;
  const pressOf = (u) => out1 + u * (pCoeff + u * (p9_10 + u * p11));
  let u = (pa - out1) / (pressOf(1e6) - out1) * 1e6;
  for (let i = 0; i < 30; i++) {
    const f = out1 + u * (pCoeff + u * (p9_10 + u * p11)) - pa;
    const df = pCoeff + u * (2 * p9_10 + 3 * p11 * u);
    const next = u - f / df;
    if (Math.abs(next - u) < 1e-6) { u = next; break; }
    u = next;
  }
  return { ut, up: nearest(pressOf, pa, u, steps.p) };
}

const SCENE = { temperature: num(-40, 85, 25), pressure: num(300, 1250, 1013.25) };
const OBSERVATIONS = observe({
  number: 'temperature pressure osrP osrT odrSel iir conversions unmodeled rawTemperature rawPressure',
  string: 'mode', boolean: 'pressEnabled tempEnabled measuring interrupt',
}, { temperature: '°C', pressure: 'hPa' });
const SET_PARAMS = inputs(SCENE, { temperature: ['°C', 'Air temperature.'], pressure: ['hPa', 'Barometric pressure.'] });

function createBmp388(io, typeName) {
  const scene = { temperature: io.params.temperature, pressure: io.params.pressure };
  const trim = BMP388_TRIM; const calib = quantize(trim); const calibBytes = trimBytes(trim); const crc = trimCrc(calibBytes);
  const regs = new Uint8Array(0x80);
  let conversion = null; let normal = null;
  let filter = { p: null, t: null }; let conversions = 0; let unmodeled = 0; let raw = { p: 0x800000, t: 0x800000 };
  let intActive = false; let intTimer = null; let driven;
  const report = (reason, detail = {}) => { unmodeled++; io.emit('unmodeled', { reason, ...detail }); };

  const hasInt = io.has('int');
  let invMemo = null; let compMemo = null;
  const mode = () => (regs[REG.pwrCtrl] >> 4) & 3;
  const osr = () => ({ p: regs[REG.osr] & 7, t: (regs[REG.osr] >> 3) & 7 });
  const enabled = () => ({ p: Boolean(regs[REG.pwrCtrl] & 1), t: Boolean(regs[REG.pwrCtrl] & 2) });
  const durationUs = () => {
    const osrReg = regs[REG.osr]; const pwr = regs[REG.pwrCtrl];
    const op = osrReg & 7; const ot = (osrReg >> 3) & 7;
    return 234 + ((pwr & 1) ? 392 + (1 << (op < 5 ? op : 5)) * 2000 : 0) + ((pwr & 2) ? 313 + (1 << (ot < 5 ? ot : 5)) * 2000 : 0);
  };
  const periodUs = () => 5000 * 2 ** Math.min(regs[REG.odr] & 0x1f, 17);
  const coef = () => IIR[(regs[REG.config] >> 1) & 7];

  const updateInt = () => {
    if (!hasInt) return;
    const ctrl = regs[REG.intCtrl]; const high = Boolean(ctrl & 2); const od = Boolean(ctrl & 1);
    const level = intActive === high ? 1 : 0;
    const next = od && level === 1 ? null : level;
    if (next !== driven) { driven = next; io.drive('int', next); }
  };
  const setData = (base, code) => { regs[base] = code & 0xff; regs[base + 1] = (code >> 8) & 0xff; regs[base + 2] = (code >> 16) & 0xff; };
  const finish = () => {
    conversion = null;
    const osrReg = regs[REG.osr]; const pwr = regs[REG.pwrCtrl];
    const op = osrReg & 7; const ot = (osrReg >> 3) & 7;
    const ep = (pwr & 1) !== 0; const et = (pwr & 2) !== 0;
    const c = IIR[(regs[REG.config] >> 1) & 7];
    /* 码格：不开 IIR 时分辨率 16 + osr 位；开 IIR 时滤波输出全 24 位（§3.4.1 表 6/7 与注 8） */
    const sp = c ? 1 : 1 << (8 - (op < 5 ? op : 5));
    const st = c ? 1 : 1 << (8 - (ot < 5 ? ot : 5));
    const tScene = scene.temperature; const pScene = scene.pressure;
    let adc;
    if (invMemo && invMemo.t === tScene && invMemo.p === pScene && invMemo.sp === sp && invMemo.st === st) {
      adc = invMemo.adc;
    } else {
      adc = inverse(calib, tScene, pScene * 100, { p: sp, t: st });
      invMemo = { t: tScene, p: pScene, sp, st, adc };
    }
    /* IIR 作用于 ADC 码：第一个值原样通过并成为滤波器初值 */
    if (et) {
      filter.t = filter.t === null || c === 0 ? adc.ut : (filter.t * c + adc.ut) / (c + 1);
      raw.t = Math.round(filter.t);
      setData(0x07, raw.t);
    }
    if (ep) {
      filter.p = filter.p === null || c === 0 ? adc.up : (filter.p * c + adc.up) / (c + 1);
      raw.p = Math.round(filter.p);
      setData(0x04, raw.p);
    }
    regs[REG.status] |= (ep ? DRDY_PRESS : 0) | (et ? DRDY_TEMP : 0);
    conversions++;
    if (regs[REG.intCtrl] & 0x40) {
      regs[REG.intStatus] |= 0x08; intActive = true; updateInt();
      intTimer?.(); intTimer = regs[REG.intCtrl] & 0x04 ? null : io.after(2500, () => { intTimer = null; intActive = false; updateInt(); });
    }
    let result;
    if (compMemo && compMemo.rt === raw.t && compMemo.rp === raw.p) {
      result = compMemo.res;
    } else {
      result = bmp388Compensate(calib, raw.t, raw.p);
      compMemo = { rt: raw.t, rp: raw.p, res: result };
    }
    io.emit('measure', { temperature: result.temperature, pressure: result.pressure / 100, rawTemperature: raw.t, rawPressure: raw.p, conversions });
    io.mark();
    if (mode() === 1 || mode() === 2) regs[REG.pwrCtrl] &= ~0x30;
  };
  const startConversion = () => { conversion?.(); conversion = io.after(durationUs(), finish); };
  const stopNormal = () => { normal?.(); normal = null; };
  const runNormal = () => {
    stopNormal();
    const tick = () => { startConversion(); normal = io.after(periodUs(), tick); };
    tick();
  };
  const applyMode = (prev) => {
    const now = (regs[REG.pwrCtrl] >> 4) & 3; const was = (prev >> 4) & 3;
    const e = enabled();
    if ((prev & 1) && !e.p) filter.p = null;
    if ((prev & 2) && !e.t) filter.t = null;
    if (now === 3) { if (was !== 3) { if (was === 0) filter = { p: null, t: null }; runNormal(); } return; }
    stopNormal();
    if (now === 0) { conversion?.(); conversion = null; return; }
    startConversion();
  };

  const reset = () => {
    conversion?.(); conversion = null; stopNormal(); intTimer?.(); intTimer = null;
    regs.fill(0);
    for (const [a, v] of Object.entries(RESET)) regs[a] = v;
    regs[REG.chipId] = CHIP_ID; regs[REG.event] = 0x01;
    setData(0x04, 0x800000); setData(0x07, 0x800000); raw = { p: 0x800000, t: 0x800000 };
    filter = { p: null, t: null }; intActive = false; updateInt();
  };

  const command = (v) => {
    if (v === 0xb6) { reset(); io.mark(); return; }
    if (v === 0xb0) return; // fifo_flush: the FIFO is not modelled and stays empty
    if (v === 0x00) return;
    report(v === 0x34 ? 'extmode_en_middle is not described by the datasheet' : 'command code outside Table 46', { command: v });
  };
  const writeRegister = (a, v) => {
    if (a === REG.cmd) { command(v); return; }
    if (!WRITABLE.has(a)) return;
    const prev = regs[a];
    regs[a] = v;
    if (a === REG.config) filter = { p: null, t: null };
    if (a === REG.fifoConfig1 && v & 1) report('FIFO mode is not modelled; FIFO_LENGTH stays 0');
    if (a === REG.ifConf && v & 2) report('I2C watchdog is not modelled');
    if (a === REG.pwrCtrl) applyMode(prev);
    if (a === REG.intCtrl) updateInt();
    io.mark();
  };
  const peekRegister = (a) => {
    if (a === REG.status) return regs[REG.status] | CMD_RDY;
    if (a === REG.crc) return crc;
    if (a >= REG.calib && a < REG.calib + calibBytes.length) return calibBytes[a - REG.calib];
    if (a === REG.cmd) return 0;
    return regs[a];
  };
  const readRegister = (a) => {
    if (a === REG.status) return regs[REG.status] | CMD_RDY;
    if (a >= 0x04 && a <= 0x06) { const v = regs[a]; regs[REG.status] &= ~DRDY_PRESS; return v; }
    if (a >= 0x07 && a <= 0x09) { const v = regs[a]; regs[REG.status] &= ~DRDY_TEMP; return v; }
    if (a === REG.err) { const v = regs[a]; regs[a] &= 0x01; return v; }
    if (a === REG.event) { const v = regs[a]; regs[a] = 0; return v; }
    if (a === REG.intStatus) { const v = regs[a]; regs[a] = 0; intTimer?.(); intTimer = null; intActive = false; updateInt(); return v; }
    if (a === REG.crc) return crc;
    if (a >= REG.calib && a < REG.calib + calibBytes.length) return calibBytes[a - REG.calib];
    if (a === REG.cmd) return 0;
    return regs[a];
  };

  if (io.has('int')) updateInt();
  reset();

  const valid = (key, value) => {
    const spec = SCENE[key]; const v = spec.parse(value);
    if (!spec.check(v)) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (${typeName}): set ${key} = ${JSON.stringify(value)} is invalid (${spec.hint})`, { exit: EXIT.USAGE });
    return v;
  };
  return {
    regs, report, writeRegister, readRegister, peekRegister,
    device: {
      state: () => {
        const o = osr(); const e = enabled();
        return {
          ...scene, mode: ['sleep', 'forced', 'forced', 'normal'][mode()], pressEnabled: e.p, tempEnabled: e.t, osrP: 2 ** Math.min(o.p, 5), osrT: 2 ** Math.min(o.t, 5),
          odrSel: Math.min(regs[REG.odr] & 0x1f, 17), iir: coef(), measuring: conversion !== null, interrupt: intActive,
          rawTemperature: raw.t, rawPressure: raw.p, conversions, unmodeled,
        };
      },
      power: (on) => { conversion?.(); conversion = null; stopNormal(); intTimer?.(); intTimer = null; if (on) reset(); else driven = undefined; },
      actions: {
        set: (a) => {
          const next = Object.fromEntries(Object.keys(SCENE).filter((k) => a[k] !== undefined).map((k) => [k, valid(k, a[k])]));
          Object.assign(scene, next);
        },
      },
    },
  };
}

export const bmp388 = {
  type: 'bmp388', chips: ['BMP388'], needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: ['int'], actions: ['set'],
  observations: OBSERVATIONS, setParams: SET_PARAMS,
  params: { ...SCENE, address: { ...address(0x77), check: (v) => v === 0x76 || v === 0x77, hint: '0x76 (SDO to GND) | 0x77 (SDO to VDDIO)' } },
  create(io) {
    const core = createBmp388(io, 'bmp388');
    let pointer = 0; let expectAddress = true; let pending = null;
    io.i2c(io.params.address, {
      begin: (write) => { if (write) { expectAddress = true; pending = null; } },
      write(byte) {
        if (expectAddress) { pointer = byte & 0x7f; pending = pointer; expectAddress = false; return true; }
        core.writeRegister(pending, byte); expectAddress = true; return true;
      },
      read: () => { const v = core.readRegister(pointer); pointer = (pointer + 1) & 0x7f; return v; },
    });
    return core.device;
  },
};

export const bmp388Spi = {
  type: 'bmp388-spi', chips: ['BMP388'], needs: ['spi'], pins: ['mosi', 'sck', 'cs'], optionalPins: ['miso', 'int'], actions: ['set'],
  observations: OBSERVATIONS, setParams: SET_PARAMS,
  params: { ...SCENE },
  create(io) {
    const core = createBmp388(io, 'bmp388-spi');
    let selected = false; let expectAddr = true; let reading = false; let dummy = false; let pointer = 0; let lost = false;
    const misoDriven = () => (core.regs[REG.ifConf] & 1) === 0;
    io.spi({
      clock: { cpol: 'auto', cpha: 'cpol' },
      select(on) { selected = on; expectAddr = true; reading = false; dummy = false; lost = false; },
      next() {
        if (!selected || lost || expectAddr || !reading || !misoDriven()) return undefined;
        return dummy ? 0x00 : core.peekRegister(pointer);
      },
      byte(b, mode) {
        if (!selected || lost) return undefined;
        if (mode !== null && mode !== 0 && mode !== 3) { lost = true; core.report(`SPI mode ${mode}; BMP388 requires mode 0 or 3`, { mode }); return undefined; }
        if (b === null && (expectAddr || !reading)) { lost = true; core.report('no data on MOSI for BMP388 SPI header or write'); return undefined; }
        if (expectAddr) {
          reading = (b & 0x80) !== 0;
          pointer = b & 0x7f;
          expectAddr = false;
          dummy = reading;
          return undefined;
        }
        if (reading) {
          if (dummy) { dummy = false; return misoDriven() ? 0x00 : undefined; }
          const v = core.readRegister(pointer);
          pointer = (pointer + 1) & 0x7f;
          return misoDriven() ? v : undefined;
        }
        core.writeRegister(pointer, b);
        expectAddr = true;
        return undefined;
      },
    });
    const origPower = core.device.power;
    return {
      ...core.device,
      power(on) { if (!on) { selected = false; expectAddr = true; reading = false; dummy = false; lost = false; } origPower(on); },
    };
  },
};
