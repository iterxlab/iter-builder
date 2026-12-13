/**
 * [INPUT]: 依赖 ../define 的 int。
 * [OUTPUT]: 对外提供 hc595（74HC595 / 74HCT595 移位与输出锁存），可接首片并行 Q0..7 和最末串行 Q7S。
 * [POS]: sim/devices/output 的移位输出；依据 Nexperia 74HC595/74HCT595 产品数据手册（功能描述与功能表）和 TI SN74HC595 数据手册（SCLS041）实现。
 *        引脚按 Nexperia 命名，括号内是 TI 名：SHCP（SRCLK）上升沿把 DS（SER）移入第 0 级、各级后移一位，第 7 级即 Q7S（QH'）串行输出；
 *        STCP（RCLK）上升沿把移位寄存器整体送入存储寄存器，即 Q0..Q7（QA..QH）；MR（SRCLR）低电平异步清零移位寄存器，不动存储寄存器；
 *        OE 高电平时 Q0..Q7 高阻，OE 不改变任何寄存器，也不影响 Q7S。未接的 OE 视为接地、未接的 MR 视为接 VCC；接了但悬空的低有效输入不算有效。
 *        两个时钟同一时刻上升时，存储寄存器拿到移位前的内容（时钟并接时存储寄存器总落后一拍）；DS 要在时钟沿之前建立，与时钟沿同一时刻变化的 DS 按旧电平采样，
 *        所以分开声明的两片可以经 Q7S 接下一片的 DS 级联。“同一时刻”只在有精确边沿的引擎上判断；没有精确边沿的引擎（ESP 替身）按到达顺序处理，
 *        级联请用 count（8 × count 级长移位寄存器，共用 SHCP/STCP/OE/MR，Q7S 取最后一片；状态数组下标 0 是 DS 直连 MCU 的那片）。
 *        上电内容数据手册未定义，这里取全 0。只看引脚边沿：各引擎的硬件 SPI 外设只走字节事务、不产生引脚边沿，到不了这里，固件需用 shiftOut 或按位翻转。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { int, observe } from '../define.mjs';

const STAGES = 8;
const PARALLEL = Array.from({ length: STAGES }, (_, i) => 'q' + i);
const zeros = (n) => new Array(n).fill(0);
const bitsOf = (byte, enabled) => Array.from({ length: STAGES }, (_, n) => (enabled ? (byte >> n) & 1 : null));

export const hc595 = {
  type: '74hc595', needs: ['gpio-out'], pins: ['ds', 'shcp', 'stcp'], optionalPins: ['oe', 'mr', 'q7s', ...PARALLEL],
  observations: observe({boolean: 'enabled', number: 'q7s clocks latches', array: 'latched outputs shift'}),
  params: { count: int(1, 32, 1) },
  create(io) {
    const { count } = io.params;
    const exact = io.preciseEdges;
    let bufA = new Uint8Array(count); let bufB = new Uint8Array(count);
    let shift = bufA; let before = bufB; let shiftedAt = null;
    const storage = new Uint8Array(count);
    let pubEn = null; const pubStorage = new Uint8Array(count);
    let ds = null; let on = true; let clocks = 0; let latches = 0;

    const hasOe = io.has('oe');
    const hasMr = io.has('mr');
    const hasQ7s = io.has('q7s');
    /* 低有效输入：未接按默认接法，接了只认确定的低电平 */
    const enabled = () => on && (hasOe ? io.level('oe') === 0 : true);
    const mrAsserted = () => (hasMr ? io.level('mr') === 0 : false);
    const serialOut = () => (shift[count - 1] >> (STAGES - 1)) & 1;
    const driveSerial = () => { if (hasQ7s) io.drive('q7s', on ? serialOut() : null); };
    // count > 1 时，q0..q7 只指直接接 DS 的首片，级联末端仍使用 q7s。
    const connected = PARALLEL.map((pin, bit) => ({ pin, bit })).filter(({ pin }) => io.has(pin));
    const driveParallel = (us) => {
      const en = enabled();
      for (const { pin, bit } of connected) io.drive(pin, en ? (storage[0] >> bit) & 1 : null, us);
    };

    /* DS 记下同一时刻变化前的电平：时钟沿采样的是沿之前已建立的数据 */
    const trackDs = () => { const level = io.level('ds'); ds = { now: level, before: level, at: null }; };
    trackDs();
    io.onPin('ds', (level, us) => { if (us !== ds.at) ds.before = ds.now; ds.now = level; ds.at = us; });
    const sampleDs = (us) => ((exact && us === ds.at ? ds.before : ds.now) === 1 ? 1 : 0);

    const clock = (us) => {
      if (mrAsserted()) return;
      const bit = sampleDs(us);
      const prev = shift;
      const next = prev === bufA ? bufB : bufA;
      next[0] = ((prev[0] << 1) | bit) & 0xff;
      for (let i = 1; i < count; i++) {
        next[i] = ((prev[i] << 1) | (prev[i - 1] >> (STAGES - 1))) & 0xff;
      }
      before = prev;
      shift = next;
      shiftedAt = us;
      clocks++;
      driveSerial();
    };
    const latch = (us) => {
      storage.set(exact && us === shiftedAt ? before : shift);
      latches++;
      driveParallel(us);
      io.mark();
    };
    const clear = () => { shift.fill(0); driveSerial(); };
    const reset = () => { bufA.fill(0); bufB.fill(0); storage.fill(0); shift = bufA; before = bufA; shiftedAt = null; };

    /* 上升沿：记住上一电平，悬空到高也算；STCP 先登记，两个时钟接同一只脚时先锁存后移位 */
    const rising = (key, fn) => {
      let high = io.level(key) === 1;
      io.onPin(key, (level, us) => { const was = high; high = level === 1; if (high && !was) fn(us); });
      return () => { high = io.level(key) === 1; };
    };
    const resync = [rising('stcp', latch), rising('shcp', clock)];
    if (hasMr) io.onPin('mr', (level) => { if (level === 0) clear(); });
    if (hasOe) io.onPin('oe', (_level, us) => { driveParallel(us); io.mark(); });
    driveSerial();
    driveParallel(io.nowUs());

    const state = () => {
      const en = enabled();
      const latched = Array.from(storage);
      const outputs = new Array(count);
      for (let i = 0; i < count; i++) outputs[i] = bitsOf(storage[i], en);
      return {
        enabled: en, latched, outputs,
        shift: Array.from(shift), q7s: on ? serialOut() : null, clocks, latches,
      };
    };
    return {
      state,
      publish() {
        const en = enabled();
        let same = en === pubEn;
        if (same) {
          for (let i = 0; i < count; i++) {
            if (storage[i] !== pubStorage[i]) { same = false; break; }
          }
        }
        if (same) return null;
        pubEn = en;
        pubStorage.set(storage);
        return { kind: 'outputs', data: { enabled: en, latched: Array.from(storage) } };
      },
      power: (power) => {
        on = power;
        reset();
        if (!power) return;
        for (const sync of resync) sync();
        trackDs();
        driveSerial();
        driveParallel(io.nowUs());
        io.mark();
      },
    };
  },
};
