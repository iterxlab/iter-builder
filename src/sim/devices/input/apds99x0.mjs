/**
 * [INPUT]: 依赖 ../define 的 chipsByParam、num、oneOf、inputs、observe。
 * [OUTPUT]: 对外提供 apds9900、apds9930（Avago / Broadcom 数字环境光 + 接近传感器，I2C）设备定义。
 * [POS]: sim/devices/input 的 I2C 光 / 接近传感器（手写：TAOS 式命令字节协议与 Prox → Wait → ALS 状态机，同 tcs34725 一族）；依据：
 *        APDS-9900/9901 数据手册 AV02-2867EN（Register Set、Command Register、Enable…Status 各寄存器、State Diagram、图 13），
 *        APDS-9930 数据手册 AV02-3190EN（同上，另有 SAI、AGL、PDL、POFFSET、PSAT）。地址 0x39（两者都只有一个地址）。
 *        COMMAND（Command Register 节）：写事务的第一个字节，CMD 位 7 必须为 1；TYPE 位 6:5 = 00 重复字节（每次数据访问都是同一寄存器）、01 自动递增、11 特殊功能
 *        （ADD 00101/00110/00111 清接近 / ALS / 两者中断，00000 无动作，其余“Reserved — Do not write”）、10 保留；ADD 位 4:0。读事务用上一个命令的地址与 TYPE。
 *        复位值（Register Set 表）：ATIME/PTIME/WTIME = 0xFF，其余 0；ID 0x12：APDS-9900 = 0x29、APDS-9901 = 0x20、APDS-9930 = 0x39。
 *        状态机（State Diagram、图 13）：PON 置位后循环 [PEN：(9930 Prox Init 2.73 ms) → Prox Accum（PPULSE 个脉冲，9900 60 kHz、9930 62.5 kHz）→ (9930 Prox Wait 2.73 ms)
 *        → Prox ADC (256 − PTIME) × 步长] → [WEN：Wait (256 − WTIME) × 步长，WLONG 时 × 12] → [AEN：(9930 ALS Init 2.73 ms) → ALS ADC (256 − ATIME) × 步长]；
 *        步长 9900 = 2.72 ms、9930 = 2.73 ms。Prox ADC 结束置 PVALID、ALS ADC 结束置 AVALID（状态寄存器 0x13）；数据双缓冲。
 *        ALS 计数（ALS Timing Register 表“Max Count”= 1024 × 周期数 − 1，钳 65535）：输入 ch0 / ch1 是“1× 增益下每个积分周期的计数”，计数 = floor(输入 × 增益 × 周期数)；
 *        AGAIN = 1/8/16/120×；APDS-9930 的 AGL 置位时 1× 与 8× 乘 0.16。
 *        接近（推荐取法、在此声明）：proximity 直接给 10 位原始计数（0..1023）——反射计数取决于目标反射率、距离、PPULSE、PDRIVE、PGAIN，手册不给闭式换算，
 *        所以由场景按“当前设置下的读数”给出；APDS-9930 的 PSAT 在计数到 1023 时置位（手册只写“接近测量饱和”）。
 *        数据寄存器（ALS / Proximity Data Registers 节）：读低字节把高字节锁进影子寄存器，读高字节读影子。
 *        数据手册没写的按最少假设：AVALID / PVALID 只在掉电与 PON = 0 时清零；状态机的新设置从下一个周期起生效；APDS-9900 的“ALS Delay”时长未给出，按 0。
 *        Control 寄存器的 PDIODE 只有 10（Ch1 二极管）有定义，其余是 Reserved（9930 手册：“PDIODE must be set for proximity detection”）：接近转换时 PDIODE ≠ 10 计 unmodeled。
 *        不建模（计 unmodeled 并发事件）：ALS / 接近中断与 INT 脚（AIEN / PIEN 置位时计，状态里 AINT / PINT 恒 0）、SAI、POFFSET ≠ 0、TYPE = 10、保留的特殊功能码、
 *        第一个字节没有 CMD 位的写事务、保留地址的读写。写只读寄存器（ID、REV、STATUS、数据）计 ignored。REV 0x11 是参数（默认 0）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { chipsByParam, int, num, oneOf, inputs, observe } from '../define.mjs';

const CHIPS = {
  apds9900: {
    parts: { 'APDS-9900': { chips: ['APDS-9900', 'APDS9900'], id: 0x29 }, 'APDS-9901': { chips: ['APDS-9901', 'APDS9901'], id: 0x20 } },
    stepUs: 2720, pulseUs: 1e6 / 60_000, proxInit: false, regs: [0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f],
    enableMask: 0x3f, configMask: 0x02,
  },
  apds9930: {
    parts: { 'APDS-9930': { chips: ['APDS-9930', 'APDS9930'], id: 0x39 } },
    stepUs: 2730, pulseUs: 1e6 / 62_500, proxInit: true, regs: [0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x1e],
    enableMask: 0x7f, configMask: 0x07,
  },
};
const CMD = 0x80; const TYPE = { repeated: 0x00, increment: 0x20, reserved: 0x40, special: 0x60 };
const PON = 0x01; const AEN = 0x02; const PEN = 0x04; const WEN = 0x08; const AIEN = 0x10; const PIEN = 0x20; const SAI = 0x40;
const GAINS = [1, 8, 16, 120];
const SCENE = { ch0: num(0, 65535, 200), ch1: num(0, 65535, 60), proximity: num(0, 1023, 80) };

const define = (type) => {
  const chip = CHIPS[type];
  const is9930 = type === 'apds9930';
  const stepUs = chip.stepUs;
  const pulseUs = chip.pulseUs;
  const proxInit = chip.proxInit;
  const enableMask = chip.enableMask;
  const configMask = chip.configMask;
  const isWritable = (reg) => reg <= 0x0f || (is9930 && reg === 0x1e);
  return {
    type, ...chipsByParam('part', chip.parts), needs: ['i2c'], pins: ['sda', 'scl'], actions: ['set'],
    observations: observe({ number: 'ch0 ch1 proximity data0 data1 pdata status enable cycles ignored unmodeled', string: 'part' }, { ch0: 'counts/cycle', ch1: 'counts/cycle', proximity: 'counts' }),
    setParams: inputs(SCENE, {
      ch0: ['counts/cycle', 'ALS channel 0 (visible + IR) counts per integration cycle at 1x gain; the chip multiplies by gain and cycles.'],
      ch1: ['counts/cycle', 'ALS channel 1 (IR) counts per integration cycle at 1x gain.'],
      proximity: ['counts', 'Raw 10-bit proximity count at the current LED, pulse and gain settings (no closed-form reflectance model in the datasheet).'],
    }),
    params: { ...SCENE, part: oneOf(Object.keys(chip.parts), Object.keys(chip.parts)[0]), revision: int(0, 255, 0) },
    create(io) {
      const part = chip.parts[io.params.part];
      const revision = io.params.revision;
      const partId = part.id;
      const scene = { ch0: io.params.ch0, ch1: io.params.ch1, proximity: io.params.proximity };
      const regs = new Uint8Array(32);
      let command = 0; let first = true; let shadow = 0; let timer = null; let cycles = 0; let ignored = 0; let unmodeled = 0;
      let c0 = 0; let c1 = 0; let p = 0; let status = 0;
      let cycleEn = 0; let cycleWaitUs = 0; let cycleAlsN = 0; let cycleAlsUs = 0;
      const report = (reason, detail = {}) => { unmodeled++; io.emit('unmodeled', { reason, ...detail }); };
      const cancel = () => { if (timer) { timer(); timer = null; } };
      const gain = () => {
        const g = GAINS[regs[0x0f] & 3];
        return is9930 && (regs[0x0d] & 0x04) && g <= 8 ? g * 0.16 : g;
      };

      const finishCycle = () => { cycles++; io.mark(); cycle(); };
      const onAlsDone = () => {
        timer = null;
        const n = cycleAlsN;
        const max = Math.min(65535, 1024 * n - 1); const g = gain();
        c0 = Math.min(max, Math.floor(scene.ch0 * g * n + 1e-9));
        c1 = Math.min(max, Math.floor(scene.ch1 * g * n + 1e-9));
        status |= 0x01;
        finishCycle();
      };
      const onWaitDone = () => {
        timer = null;
        if (cycleEn & AEN) timer = io.after(cycleAlsUs, onAlsDone);
        else finishCycle();
      };
      const onProxDone = () => {
        timer = null;
        if (is9930 && regs[0x1e]) report('POFFSET (proximity offset) is not modeled', { value: regs[0x1e] });
        if (((regs[0x0f] >> 4) & 3) !== 2) report('PDIODE is not 10 (only the Ch1 diode is defined for proximity)', { pdiode: (regs[0x0f] >> 4) & 3 });
        p = Math.min(1023, Math.round(scene.proximity));
        status = (status & ~0x40) | 0x02 | (is9930 && p >= 1023 ? 0x40 : 0);
        if (cycleEn & WEN) timer = io.after(cycleWaitUs, onWaitDone);
        else if (cycleEn & AEN) timer = io.after(cycleAlsUs, onAlsDone);
        else finishCycle();
      };

      /* 一个状态机周期：按使能位排出各段，段末写结果；最后回到开头（零分配状态机） */
      const cycle = () => {
        cancel();
        const en = regs[0x00];
        if (!(en & PON) || !(en & (AEN | PEN | WEN))) return;
        cycleEn = en;
        if (en & WEN) cycleWaitUs = (256 - regs[0x03]) * stepUs * ((regs[0x0d] & 0x02) ? 12 : 1);
        if (en & AEN) {
          cycleAlsN = 256 - regs[0x01];
          cycleAlsUs = (proxInit ? stepUs : 0) + cycleAlsN * stepUs;
        }
        if (en & PEN) {
          const us = (proxInit ? stepUs * 2 : 0) + regs[0x0e] * pulseUs + (256 - regs[0x02]) * stepUs;
          timer = io.after(us, onProxDone);
        } else if (en & WEN) timer = io.after(cycleWaitUs, onWaitDone);
        else timer = io.after(cycleAlsUs, onAlsDone);
      };
      const reset = () => {
        cancel();
        regs.fill(0); regs[0x01] = 0xff; regs[0x02] = 0xff; regs[0x03] = 0xff;
        command = 0; c0 = 0; c1 = 0; p = 0; status = 0; shadow = 0;
      };

      const readReg = (reg) => {
        switch (reg) {
          case 0x11: return revision;
          case 0x12: return partId;
          case 0x13: return status;
          case 0x14: shadow = c0 >> 8; return c0 & 0xff;
          case 0x16: shadow = c1 >> 8; return c1 & 0xff;
          case 0x18: shadow = p >> 8; return p & 0xff;
          case 0x15: case 0x17: case 0x19: return shadow;
          default:
            if (!isWritable(reg)) { report('reserved register', { register: reg }); return 0; }
            return regs[reg];
        }
      };
      const writeReg = (reg, value) => {
        if (reg >= 0x11 && reg <= 0x19) { ignored++; return; }
        if (!isWritable(reg)) { report('reserved register', { register: reg }); return; }
        if (reg === 0x00) {
          const v = value & enableMask;
          if (v & (AIEN | PIEN)) report('ALS / proximity interrupt engine (AIEN / PIEN) is not modeled', { value: v });
          if (v & SAI) report('sleep after interrupt (SAI) is not modeled', { value: v });
          const was = regs[0x00];
          regs[0x00] = v;
          if (!(v & PON)) { cancel(); status = 0; return; }
          if ((was & (PON | AEN | PEN | WEN)) !== (v & (PON | AEN | PEN | WEN))) cycle();
          return;
        }
        regs[reg] = reg === 0x0d ? value & configMask : value;
      };
      let index = 0;

      io.i2c(0x39, {
        begin: (w) => { if (w) first = true; index = 0; },
        write(byte) {
          if (first) {
            first = false;
            if (!(byte & CMD)) { report('first byte without the CMD bit'); return true; }
            command = byte; index = 0;
            const t = byte & 0x60;
            if (t === TYPE.special) {
              const a = byte & 0x1f;
              if (a !== 0 && (a < 5 || a > 7)) report('reserved special function', { code: a });
            } else if (t === TYPE.reserved) report('TYPE = 10 (reserved)');
            return true;
          }
          const t = command & 0x60;
          if (t === TYPE.special) { report('data byte after a special function'); return true; }
          writeReg(((command & 0x1f) + (t === TYPE.increment ? index : 0)) & 0x1f, byte);
          index++;
          return true;
        },
        read() {
          const v = readReg(((command & 0x1f) + ((command & 0x60) === TYPE.increment ? index : 0)) & 0x1f);
          index++;
          return v;
        },
      });
      reset();

      return {
        state: () => ({ part: io.params.part, ...scene, data0: c0, data1: c1, pdata: p, status, enable: regs[0x00], cycles, ignored, unmodeled }),
        power: (on) => { reset(); if (!on) cancel(); },
        actions: { set: (a) => { if (a.ch0 !== undefined) scene.ch0 = Number(a.ch0); if (a.ch1 !== undefined) scene.ch1 = Number(a.ch1); if (a.proximity !== undefined) scene.proximity = Number(a.proximity); } },
      };
    },
  };
};

export const apds9900 = define('apds9900');
export const apds9930 = define('apds9930');
