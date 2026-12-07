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
const PAIR_LEADER_MARK = [MARK, NEC.leaderMark * T_US];
const PAIR_LEADER_SPACE = [SPACE, NEC.leaderSpace * T_US];
const PAIR_BIT_MARK = [MARK, NEC.bitMark * T_US];
const PAIR_ZERO_SPACE = [SPACE, NEC.zeroSpace * T_US];
const PAIR_ONE_SPACE = [SPACE, NEC.oneSpace * T_US];
const PAIR_STOP_MARK = [MARK, NEC.stopMark * T_US];
const PAIR_REPEAT_SPACE = [SPACE, NEC.repeatSpace * T_US];
const FRAME_PERIOD_US = NEC.framePeriod * T_US;
const BASE_US = (NEC.leaderMark + NEC.leaderSpace + NEC.stopMark + 32 * NEC.bitMark) * T_US;
const ZERO_US = NEC.zeroSpace * T_US;
const ONE_US = NEC.oneSpace * T_US;
const PAIR_REPEAT_PAD = [SPACE, FRAME_PERIOD_US - (NEC.leaderMark + NEC.repeatSpace + NEC.stopMark) * T_US];

/** 一次按键的 OUT 电平序列 [[电平, 微秒], …]（含重复码，最后回到空闲）；参数不合规时返回问题描述。 */
export function necFrame(args) {
  const address = args.address;
  if (address === undefined) return 'address is required';
  if (!ARGS.address.check(address)) return `address must be ${ARGS.address.hint}`;
  const command = args.command;
  if (command === undefined) return 'command is required';
  if (!ARGS.command.check(command)) return `command must be ${ARGS.command.hint}`;
  const repeats = args.repeats ?? 0;
  if (!ARGS.repeats.check(repeats)) return `repeats must be ${ARGS.repeats.hint}`;

  const b0 = address > 0xff ? (address & 0xff) : address;
  const b1 = address > 0xff ? (address >> 8) : (~address & 0xff);
  const b2 = command;
  const b3 = ~command & 0xff;
  const steps = new Array(68 + repeats * 4);
  steps[0] = PAIR_LEADER_MARK;
  steps[1] = PAIR_LEADER_SPACE;
  let k = 2;
  let ones = 0;
  for (let i = 0; i < 4; i++) {
    const byte = i === 0 ? b0 : i === 1 ? b1 : i === 2 ? b2 : b3;
    for (let bit = 0; bit < 8; bit++) {
      steps[k++] = PAIR_BIT_MARK;
      if ((byte >> bit) & 1) { steps[k++] = PAIR_ONE_SPACE; ones++; }
      else steps[k++] = PAIR_ZERO_SPACE;
    }
  }
  steps[k++] = PAIR_STOP_MARK;
  steps[k++] = [SPACE, FRAME_PERIOD_US - (BASE_US + ones * ONE_US + (32 - ones) * ZERO_US)];
  for (let i = 0; i < repeats; i++) {
    steps[k++] = PAIR_LEADER_MARK;
    steps[k++] = PAIR_REPEAT_SPACE;
    steps[k++] = PAIR_STOP_MARK;
    steps[k++] = PAIR_REPEAT_PAD;
  }
  return steps;
}

export const irReceiver = {
  type: 'ir-receiver', needs: ['gpio-in'], pins: ['out'], actions: ['send'],
  observations: observe({ number: 'presses repeatsSent', boolean: 'busy', object: 'last' }),
  validate: { send: (args) => { const steps = necFrame(args); return Array.isArray(steps) ? null : steps; } },
  create(io) {
    let presses = 0; let repeatsSent = 0; let last = null;
    let queueEndUs = 0;
    let queue = []; let qHead = 0;
    let activeCancel = null;
    let airMarking = false;

    const idle = () => io.drive('out', SPACE);
    const irRx = io.rfAir?.ir?.rx({
      onMark(active, us) {
        airMarking = active;
        if (activeCancel === null && qHead >= queue.length) io.drive('out', active ? MARK : SPACE, us ?? io.nowUs());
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
      if (qHead >= queue.length) { activeCancel = null; return; }
      const { first, steps, args } = queue[qHead];
      queue[qHead++] = undefined;
      if (qHead === queue.length) { queue.length = 0; qHead = 0; }
      else if (qHead >= 32 && qHead * 2 >= queue.length) { queue = queue.slice(qHead); qHead = 0; }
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
      state: () => ({ presses, repeatsSent, busy: activeCancel !== null || qHead < queue.length || airMarking, last }),
      power(on) {
        activeCancel?.(); activeCancel = null;
        queue.length = 0; qHead = 0; queueEndUs = 0;
        airMarking = false;
        irRx?.reset();
        if (on) idle();
      },
      actions: { send(args) { schedule(necFrame(args), args); } },
    };
  },
};
