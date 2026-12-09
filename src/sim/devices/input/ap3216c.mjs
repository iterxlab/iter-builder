/**
 * [INPUT]: 依赖 ../define 的 num、inputs、observe。
 * [OUTPUT]: 对外提供 ap3216c（LITE-ON / Dyna-Image AP3216C 三合一环境光 + 接近 + 红外 LED 模块，I2C）设备定义。
 * [POS]: sim/devices/input 的 I2C 光 / 接近传感器（手写：多模式交替转换、清零与单次模式、OBJ 迟滞不是描述文件的单一测量程序）；依据《AP3216C Rev0.86》：
 *        地址 0x1E（I2C Slave Address 节）；寄存器表（第 11 页）：0x00 系统配置、0x01 中断状态、0x02 清中断方式、0x0A–0x0F IR/ALS/PS 数据、0x10 ALS 配置、
 *        0x19 ALS 校准（默认 0x40）、0x1A–0x1D ALS 阈值（默认低 0x0000、高 0xFFFF）、0x20 PS 配置（默认 0x05）、0x21 PS LED（默认 0x13）、0x22 PS 中断方式（默认 0x01 迟滞）、
 *        0x23 PS 平均时间、0x24 PS LED 等待、0x28/0x29 PS 校准、0x2A–0x2D PS 阈值（低 / 高 = 高字节 × 4 + 低字节，默认都是 0x80 × 4 = 512）。
 *        系统模式（第 13–15 页）：000 掉电（停止工作，ALS/PS/IR 数据清零，设置保留）、001 ALS、010 PS+IR、011 ALS 与 PS+IR 交替、100 软复位（10 ms 后全部寄存器回默认值）、
 *        101/110/111 单次（约 2.5 个转换时间后得到数据并自动掉电，数据保留：ALS 250 ms、PS+IR 32 ms、全部 232 ms）。
 *        转换时间（第 14、25 页）：ALS 100 ms；PS 平均时间 = 12.5 ms × (B1B0 + 1)（0x23），PS 转换 = 平均时间 × (等待 + 1)（0x24 位 5:0）；ALS+PS 交替一轮 = (等待 + 1) × (平均时间 + 100 ms)。
 *        数据格式（第 16–17 页）：IR 10 位 = 0x0B × 4 + 0x0A[1:0]，0x0A 位 7 = IR_OF；ALS 16 位小端；PS 10 位 = 0x0F[5:0] × 16 + 0x0E[3:0]，两字节位 7 = OBJ、位 6 = IR_OF；
 *        读低字节把同通道的高字节锁进该通道的暂存（IR、ALS、PS 各自一节描述“a temporary register”），读高字节读暂存。IR_OF 时 PS 数据无效、OBJ 被强制为离开。
 *        OBJ（第 17、23 页）：迟滞——离开状态下 PS 超过高阈值变为靠近，靠近状态下 PS 低于低阈值变为离开。
 *        ALS 量程（0x10 位 5:4，第 19 页正文）：0.35 / 0.0788 / 0.0197 / 0.0049 lux/count（第 19 页正文的“Resolution”；第 4 页摘要表写 0.36 / 0.089 / 0.022 / 0.0056，两处不一致，
 *        按正文“Ambient Light (lux) = 16 bit ALS ADC data × Resolution”的那一组），码 = round(lux / 分辨率)，钳在 65535。
 *        输入的取法（推荐做法、在此声明）：ambient 用 lux（芯片按量程换算）；proximity 与 ir 直接给 10 位原始计数（0..1023）——反射计数取决于目标反射率、距离、
 *        LED 脉冲数与电流、PS 增益与积分时间，手册不给闭式换算，所以由场景按“当前设置下的读数”给出，模型不再按 PS 增益 / 积分 / LED 设置缩放；ir = 1023 视为溢出（IR_OF）。
 *        数据手册没写的按最少假设：首组数据在一个转换时间之后；单次模式结束后系统配置读回 000；新设置从下一次转换起生效。
 *        软复位：写 100 立即回到默认值；手册说 10 ms 内“不要发命令”但没写芯片怎样反应——与本目录其它“只给上限”的忙窗口同一约定，窗口内的访问照常执行、逐字节计 unmodeled
 *        （AP3216_WE 1.2.2 的 init() 复位后不等待就写 ALS+PS 模式，会落在这里）。
 *        不建模（计 unmodeled 并发事件）：ALS 校准 ≠ 0x40、PS 校准 ≠ 0、ALS/PS 中断与 INT 脚（读 0x01 计 unmodeled，读回 0）、保留地址的读写。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { num, inputs, observe } from '../define.mjs';

const ADDRESS = 0x1e;
const RESOLUTION = [0.35, 0.0788, 0.0197, 0.0049];
const ALS_US = 100_000;
const RESET_US = 10_000;
const WRITABLE_LUT = new Uint8Array(0x30);
for (const r of [0x00, 0x02, 0x10, 0x19, 0x1a, 0x1b, 0x1c, 0x1d, 0x20, 0x21, 0x22, 0x23, 0x24, 0x28, 0x29, 0x2a, 0x2b, 0x2c, 0x2d]) WRITABLE_LUT[r] = 1;
const isWritable = (reg) => reg < 0x30 && WRITABLE_LUT[reg] === 1;
const SCENE = { ambient: num(0, 20661, 120), proximity: num(0, 1023, 20), ir: num(0, 1023, 30) };

export const ap3216c = {
  type: 'ap3216c', chips: ['AP3216C', 'AP3216'], needs: ['i2c'], pins: ['sda', 'scl'], actions: ['set'],
  observations: observe({ number: 'ambient proximity ir alsRaw psRaw irRaw mode conversions unmodeled', boolean: 'near irOverflow' }, { ambient: 'lx', proximity: 'counts', ir: 'counts' }),
  setParams: inputs(SCENE, {
    ambient: ['lx', 'Ambient illuminance; the chip converts it with the selected ALS range.'],
    proximity: ['counts', 'Raw 10-bit PS count at the current PS settings (reflectance and distance have no closed form in the datasheet).'],
    ir: ['counts', 'Raw 10-bit IR count; 1023 is the IR overflow (IR_OF) that invalidates PS.'],
  }),
  params: { ...SCENE },
  create(io) {
    const scene = { ambient: io.params.ambient, proximity: io.params.proximity, ir: io.params.ir };
    const regs = new Uint8Array(0x30);
    let als = 0; let ps = 0; let irc = 0; let near = false;
    let latchIr = 0; let latchAls = 0; let latchPs = 0;
    let pointer = 0; let got = false; let timer = null; let resetUntil = -1; let conversions = 0; let unmodeled = 0;
    let singleMode = 0;
    const report = (reason, detail = {}) => { unmodeled++; io.emit('unmodeled', { reason, ...detail }); };
    const cancel = () => { if (timer) { timer(); timer = null; } };
    const meanUs = () => 12_500 * ((regs[0x23] & 3) + 1);
    const psUs = () => meanUs() * ((regs[0x24] & 0x3f) + 1);
    const word10 = (hi, lo) => regs[hi] * 4 + (regs[lo] & 3);

    const measureAls = () => {
      if (regs[0x19] !== 0x40) report('ALS calibration factor other than 0x40 (64/64) is not modeled', { value: regs[0x19] });
      als = Math.min(65535, Math.round(scene.ambient / RESOLUTION[(regs[0x10] >> 4) & 3]));
    };
    const measurePs = () => {
      if (regs[0x28] || regs[0x29]) report('PS crosstalk calibration is not modeled');
      irc = Math.round(scene.ir); ps = Math.round(scene.proximity);
      const low = word10(0x2b, 0x2a); const high = word10(0x2d, 0x2c);
      if (irc >= 1023) near = false; else if (!near && ps > high) near = true; else if (near && ps < low) near = false;
    };
    const finish = () => { conversions++; io.mark(); };
    const onAls = () => { timer = null; measureAls(); finish(); schedule(); };
    const onPs = () => { timer = null; measurePs(); finish(); schedule(); };
    const onAlsPs = () => { timer = null; measurePs(); measureAls(); finish(); schedule(); };
    const onSingle = () => {
      timer = null;
      if (singleMode !== 6) measureAls();
      if (singleMode !== 5) measurePs();
      finish();
      regs[0x00] = 0;
    };
    const schedule = () => {
      cancel();
      const mode = regs[0x00] & 7;
      if (mode === 1) timer = io.after(ALS_US, onAls);
      else if (mode === 2) timer = io.after(psUs(), onPs);
      else if (mode === 3) timer = io.after(((regs[0x24] & 0x3f) + 1) * (meanUs() + ALS_US), onAlsPs);
      else if (mode >= 5) {
        singleMode = mode;
        timer = io.after(mode === 5 ? 250_000 : mode === 6 ? 32_000 : 232_000, onSingle);
      }
    };
    const reset = () => {
      cancel();
      regs.fill(0);
      regs[0x19] = 0x40; regs[0x1c] = 0xff; regs[0x1d] = 0xff;
      regs[0x20] = 0x05; regs[0x21] = 0x13; regs[0x22] = 0x01;
      regs[0x2b] = 0x80; regs[0x2d] = 0x80;
      als = 0; ps = 0; irc = 0; near = false;
      latchIr = 0; latchAls = 0; latchPs = 0;
    };

    const read = (reg) => {
      if (reg === 0x01) { report('interrupt status is not modeled (reads 0)'); return 0; }
      switch (reg) {
        case 0x0a: latchIr = irc >> 2; return ((irc >= 1023 ? 1 : 0) << 7) | (irc & 3);
        case 0x0b: return latchIr;
        case 0x0c: latchAls = als >> 8; return als & 0xff;
        case 0x0d: return latchAls;
        case 0x0e: {
          const flags = ((near ? 1 : 0) << 7) | ((irc >= 1023 ? 1 : 0) << 6);
          latchPs = flags | ((ps >> 4) & 0x3f);
          return flags | (ps & 0x0f);
        }
        case 0x0f: return latchPs;
        default:
          if (!isWritable(reg)) { report('reserved register', { register: reg }); return 0; }
          return regs[reg];
      }
    };
    const write = (reg, value) => {
      if (!isWritable(reg)) { if (!(reg >= 0x0a && reg <= 0x0f) && reg !== 0x01) report('reserved register', { register: reg }); return; }
      if (reg === 0x00) {
        const mode = value & 7;
        if (mode === 4) { reset(); resetUntil = io.nowUs() + RESET_US; return; }
        regs[0x00] = mode;
        if (mode === 0) { cancel(); als = 0; ps = 0; irc = 0; near = false; return; }
        schedule();
        return;
      }
      regs[reg] = value;
    };
    const checkResetWindow = () => {
      if (resetUntil < 0) return;
      const now = io.nowUs();
      if (now < resetUntil) report('access during the 10 ms software reset (datasheet: do not send commands)', { atUs: now, maxUs: resetUntil });
      else resetUntil = -1;
    };

    io.i2c(ADDRESS, {
      begin: (w) => { if (w) got = false; },
      write(byte) {
        if (resetUntil >= 0) checkResetWindow();
        if (!got) { pointer = byte; got = true; return true; }
        write(pointer, byte); pointer = (pointer + 1) & 0xff;
        return true;
      },
      read() { if (resetUntil >= 0) checkResetWindow(); const v = read(pointer); pointer = (pointer + 1) & 0xff; return v; },
    });
    reset();

    return {
      state: () => ({ ...scene, alsRaw: als, psRaw: ps, irRaw: irc, near, irOverflow: irc >= 1023, mode: regs[0x00], conversions, unmodeled }),
      power: (on) => { reset(); if (!on) cancel(); },
      actions: { set: (a) => { if (a.ambient !== undefined) scene.ambient = Number(a.ambient); if (a.proximity !== undefined) scene.proximity = Number(a.proximity); if (a.ir !== undefined) scene.ir = Number(a.ir); } },
    };
  },
};
