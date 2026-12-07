/**
 * [INPUT]: 依赖 ../define 的 int、observe；可选 io.rfAir（红外闭环空口）。
 * [OUTPUT]: 对外提供 irReceiver（一体化红外接收头 + NEC 遥控器，ir-receiver 设备定义；支持 port.rfAir.ir 实时闭环解调与 NEC 帧遥测）、NEC（时序常量）与 necFrame(args) → 电平序列 | 问题描述。
 * [POS]: sim/devices/input 的红外接收：设备代表“遥控器发出、接收头解调后的 OUT 波形”，固件看到的只有 OUT 脚的电平。
 *        NEC 格式依据 NEC μPD6121G 数据手册与 Vishay《Data Formats for IR Remote Control》（文档 80071）：时间单位 T = 562.5 µs；
 *        引导码 16T 载波 + 8T 空闲；数据 32 位 LSB 在前（地址、地址反码、命令、命令反码），每位 1T 载波，“0”后空 1T、“1”后空 3T；
 *        末尾 1T 载波作结束位；按住不放时每 192T（108 ms，从上一帧开头算）发一次重复码：16T 载波 + 4T 空闲 + 1T 载波。
 *        扩展 NEC：地址 > 0xFF 时 16 位地址低字节在前、取代“地址 + 反码”。
 *        接收头（VS1838B、TSOP382xx 等）收到 38 kHz 载波时 OUT 输出低、空闲时高（片内上拉），这里按理想解调建模：
 *        OUT 的低电平与载波段等长，不建模接收头的脉宽失真、AGC 与环境光干扰。
 *        send 动作 { address, command, repeats }：address 0..0xFFFF、command 0..0xFF、repeats 0..（按住期间的重复码数）；
 *        每次按键（含重复码）占满整数个 192T 帧周期；上一组还没发完时再 send，新的一组从下一个周期开始；断电取消未发的波形并释放 OUT。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { int, observe } from '../define.mjs';

const T_US = 562.5;
export const NEC = Object.freeze({
  tUs: T_US, leaderMark: 16, leaderSpace: 8, bitMark: 1, zeroSpace: 1, oneSpace: 3, stopMark: 1,
  repeatSpace: 4, framePeriod: 192, bits: 32,
});

const ARGS = { address: int(0, 0xffff), command: int(0, 0xff), repeats: int(0, 1000, 0) };

/* 接收头 OUT：载波段为低（0），空闲为高（1） */
const MARK = 0; const SPACE = 1;

/** 一次按键的 OUT 电平序列 [[电平, 微秒], …]（含重复码，最后回到空闲）；参数不合规时返回问题描述。 */
export function necFrame(args) {
  for (const [key, spec] of Object.entries(ARGS)) {
    const value = args[key] ?? spec.default;
    if (value === undefined) return `${key} is required`;
    if (!spec.check(value)) return `${key} must be ${spec.hint}`;
  }
  const address = args.address; const command = args.command; const repeats = args.repeats ?? 0;
  const addressBytes = address > 0xff ? [address & 0xff, address >> 8] : [address, ~address & 0xff];
  const bytes = [...addressBytes, command, ~command & 0xff];
  const t = (n) => n * T_US;
  const frame = [[MARK, t(NEC.leaderMark)], [SPACE, t(NEC.leaderSpace)]];
  for (const byte of bytes) {
    for (let bit = 0; bit < 8; bit++) {
      frame.push([MARK, t(NEC.bitMark)], [SPACE, t((byte >> bit) & 1 ? NEC.oneSpace : NEC.zeroSpace)]);
    }
  }
  frame.push([MARK, t(NEC.stopMark)]);
  const steps = [...frame];
  /* 每一段（数据帧或重复码）都从自己的 192T 网格开头算起，余下的时间是空闲 */
  const pad = (segment) => [SPACE, t(NEC.framePeriod) - segment.reduce((sum, [, us]) => sum + us, 0)];
  const repeat = [[MARK, t(NEC.leaderMark)], [SPACE, t(NEC.repeatSpace)], [MARK, t(NEC.stopMark)]];
  /* 最后一段也补满它的 192T：遥控器的下一次发码不会早于一个帧周期，紧接着排队的按键因此落在下一格上 */
  steps.push(pad(frame));
  for (let i = 0; i < repeats; i++) steps.push(...repeat, pad(repeat));
  return steps;
}

export const irReceiver = {
  type: 'ir-receiver', needs: ['gpio-in'], pins: ['out'], actions: ['send'],
  observations: observe({ number: 'presses repeatsSent', boolean: 'busy', object: 'last' }),
  validate: { send: (args) => { const steps = necFrame(args); return Array.isArray(steps) ? null : steps; } },
  create(io) {
    let presses = 0; let repeatsSent = 0; let last = null;
    let queueEndUs = 0;
    const queue = [];
    let activeCancel = null;
    let airMarking = false;

    const idle = () => io.drive('out', SPACE);
    const irRx = io.rfAir?.ir?.rx({
      onMark(active, us) {
        airMarking = active;
        if (activeCancel === null && queue.length === 0) io.drive('out', active ? MARK : SPACE, us ?? io.nowUs());
      },
      onFrame(frame) {
        if (frame.repeat) {
          repeatsSent++;
          if (last) last = { ...last, repeats: (last.repeats ?? 0) + 1 };
          io.emit('ir', { protocol: 'nec', repeat: true });
          io.mark();
          return;
        }
        presses++;
        last = { protocol: 'nec', address: frame.address, command: frame.command, repeats: 0, startedAtMs: frame.startedAtMs };
        io.emit('ir', last);
        io.mark();
      },
    });
    /* 按绝对时刻单闭包链式排电平：一组波形排在上一组结束之后，堆里始终只占 1 条定时器 */
    const startNext = () => {
      if (!queue.length) { activeCancel = null; return; }
      const { first, steps, args } = queue.shift();
      let at = first;
      let i = 0;
      const lastIdx = steps.length - 1;
      const step = () => {
        const [level, us] = steps[i];
        io.drive('out', level);
        if (i < lastIdx) {
          i++;
          at += us;
          activeCancel = io.at(at, step);
        } else {
          /* 最后一个载波段结束即按键发完；其后的空闲只占住帧周期，不算按键的一部分 */
          presses++; repeatsSent += args.repeats ?? 0;
          last = { protocol: 'nec', address: args.address, command: args.command, repeats: args.repeats ?? 0, startedAtMs: first / 1000 };
          io.emit('ir', last);
          io.mark();
          startNext();
        }
      };
      activeCancel = io.at(first, step);
    };
    const schedule = (steps, args) => {
      const first = Math.max(io.nowUs(), queueEndUs);
      let total = 0;
      for (let i = 0; i < steps.length; i++) total += steps[i][1];
      queueEndUs = first + total;
      queue.push({ first, steps, args });
      if (activeCancel === null) startNext();
    };
    idle();

    return {
      state: () => ({ presses, repeatsSent, busy: activeCancel !== null || queue.length > 0 || airMarking, last }),
      power(on) {
        activeCancel?.(); activeCancel = null;
        queue.length = 0; queueEndUs = 0;
        airMarking = false;
        irRx?.reset();
        if (on) idle();
      },
      actions: { send(args) { schedule(necFrame(args), args); } },
    };
  },
};
