/**
 * [INPUT]: 依赖 ../define 的 int、num、observe、publishes、publisher；../input/ir-receiver 的 NEC 时序常量；可选 io.rfAir（空口闭环）。
 * [OUTPUT]: 对外提供 RC_PROTOCOLS（rc-switch 2.6.4 的 12 种协议表）、rcWaveform(args) → 电平序列 | 问题描述、createRcDecoder(onFrame)、
 *           rfTransmitter（315/433 MHz OOK 发射模块：FS1000A，支持 freqMhz 参数与 port.rfAir.ook 实时载波耦合）、irTransmitter（红外发射管：固件的 38 kHz 载波 → NEC 码，支持 port.rfAir.ir 载波包络与解码帧闭环耦合）设备定义。
 * [POS]: sim/devices/output 的“发出去的码”：设备看固件驱动的 DATA / IR 引脚边沿，按公开的编码规则解出码值作为可观测状态；同电路存在 rf-receiver / ir-receiver 时通过 io.rfAir 零轮询闭环耦合，无接收端时保持原行为。
 *        RF（rc-switch 2.6.4，RCSwitch.cpp，Arduino 最常用的 OOK 遥控库；它的协议表就是这些编码的公开文档）：
 *        - 协议表 proto[]：{脉宽 µs, 同步 {高, 低}, 0 {高, 低}, 1 {高, 低}, 反相} × 12（1–6 是 PT2262/EV1527 一类与 HT6P20B，7–12 见表注释）。
 *        - 发送 RCSwitch::send：每遍从最高位起发 length 位（1 = one 脉冲对，0 = zero），再发同步；重复 nRepeatTransmit 遍（缺省 10），最后把引脚拉低。
 *          反相协议先低后高。rf-receiver 的注入波形按这个规则生成。
 *        - 解码 RCSwitch::handleInterrupt / receiveProtocol：每次电平变化记一个时长；长于 nSeparationLimit = 4300 µs 的时长是帧间隔，它开始下一帧的 timings[0]；
 *          延时 = timings[0] / 同步里较长的那个系数，容差 = 延时 × 60 %（nReceiveTolerance）；数据从 timings[1]（反相协议 timings[2]）起两两成对比 zero / one；
 *          变化数大于 7 才算（库里的去噪）；按协议 1..12 的顺序取第一个解得出的。库要求同样的间隔出现两次才解码（repeatCount）；
 *          这里每一帧都按 receiveProtocol 解，判据与库相同：帧之后的间隔与帧之前的间隔（timings[0]）相差不到 200 µs 才解（库只报其中每第二个），
 *          所以第一遍（前面是任意长的空闲）、换协议时的过渡段与最后一遍（之后没有间隔）不出码；10 遍的发送普通协议解出 8 帧、反相协议（长低电平在同步开头）9 帧。空闲比帧间隔长出 200 µs 即这次发送结束。
 *          连续解得的同一个码合成一次发送（frames 计数）。protocol / code 是库会报的（第一个解得出的协议）；几种协议都解得出时全部列在 candidates（5 与 2、7 与 1、12 与 11、9 与 8，后者码值也不同）。
 *          协议 4 的同步低电平 6 × 380 = 2280 µs 短于分隔限，库分不出帧、解不出，这里同样解不出。
 *        IR（发射管 + 固件的载波；时序按 NEC μPD6121G / Vishay 80071，见 ir-receiver）：
 *        - 载波段 = 引脚上一串周期性的边沿（IRremote 4.x 在 AVR 上缺省软件产生载波，任意引脚）；载波周期取段内相邻上升沿间隔，载波缺两个自身周期即段结束
 *          （NEC 最短的空闲 1T = 562.5 µs，约 21 个 38 kHz 周期，不会被误合并）。不带载波直接驱动的电平（USE_NO_SEND_PWM）不当作红外。
 *        - NEC：引导 16T 载波 + 8T 空闲、32 位 LSB 在前（地址、地址反码或扩展地址高字节、命令、命令反码）、1T 结束；重复码 16T + 4T + 1T。
 *          匹配容差 25 %（IRremote 4.7.1 TOLERANCE_FOR_DECODERS_MARK_OR_SPACE_MATCHING_PERCENT）；命令反码不符的帧不算 NEC，记 raw。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { int, num, observe, publishes, publisher } from '../define.mjs';
import { NEC } from '../input/ir-receiver.mjs';

/* rc-switch 2.6.4 RCSwitch.cpp proto[]：{pulseLength, syncFactor, zero, one, invertedSignal} */
export const RC_PROTOCOLS = [
  { pulse: 350, sync: [1, 31], zero: [1, 3], one: [3, 1], inverted: false },
  { pulse: 650, sync: [1, 10], zero: [1, 2], one: [2, 1], inverted: false },
  { pulse: 100, sync: [30, 71], zero: [4, 11], one: [9, 6], inverted: false },
  { pulse: 380, sync: [1, 6], zero: [1, 3], one: [3, 1], inverted: false },
  { pulse: 500, sync: [6, 14], zero: [1, 2], one: [2, 1], inverted: false },
  { pulse: 450, sync: [23, 1], zero: [1, 2], one: [2, 1], inverted: true },
  { pulse: 150, sync: [2, 62], zero: [1, 6], one: [6, 1], inverted: false },
  { pulse: 200, sync: [3, 130], zero: [7, 16], one: [3, 16], inverted: false },
  { pulse: 200, sync: [130, 7], zero: [16, 7], one: [16, 3], inverted: true },
  { pulse: 365, sync: [18, 1], zero: [3, 1], one: [1, 3], inverted: true },
  { pulse: 270, sync: [36, 1], zero: [1, 2], one: [2, 1], inverted: true },
  { pulse: 320, sync: [36, 1], zero: [1, 2], one: [2, 1], inverted: true },
];
const SEPARATION_US = 4300; // RCSwitch::nSeparationLimit
const TOLERANCE_PCT = 60; // RCSwitch::nReceiveTolerance
const MIN_CHANGES = 7; // receiveProtocol: changeCount > 7
const SAME_GAP_US = 200; // handleInterrupt: diff(duration, timings[0]) < 200
const DEFAULT_REPEATS = 10; // RCSwitch 构造函数 setRepeatTransmit(10)

const RC_ARGS = { code: int(0, 2 ** 32 - 1), bits: int(1, 32, 24), protocol: int(1, RC_PROTOCOLS.length, 1), repeats: int(1, 100, DEFAULT_REPEATS), pulse: int(1, 100_000, 0) };
const RC_ARG_ENTRIES = Object.entries(RC_ARGS);
const ZERO_STEP = [0, 0];

/** RCSwitch::send 的电平序列 [[电平, µs], …]（结尾拉低、时长 0）；参数不合规时返回问题描述 */
export function rcWaveform(args) {
  for (let i = 0; i < RC_ARG_ENTRIES.length; i++) {
    const [key, spec] = RC_ARG_ENTRIES[i];
    const value = args[key] ?? spec.default;
    if (value === undefined) return `${key} is required`;
    if (!spec.check(value) && !(key === 'pulse' && value === 0)) return `${key} must be ${spec.hint}`;
  }
  const { code, bits = 24, protocol = 1, repeats = DEFAULT_REPEATS } = args;
  if (bits < 32 && code >= 2 ** bits) return `code ${code} does not fit in ${bits} bits`;
  const p = RC_PROTOCOLS[protocol - 1]; const T = args.pulse || p.pulse;
  const first = p.inverted ? 0 : 1; const second = p.inverted ? 1 : 0;
  const z0 = [first, T * p.zero[0]]; const z1 = [second, T * p.zero[1]];
  const o0 = [first, T * p.one[0]]; const o1 = [second, T * p.one[1]];
  const s0 = [first, T * p.sync[0]]; const s1 = [second, T * p.sync[1]];
  const steps = new Array(repeats * (bits + 1) * 2 + 1);
  let k = 0;
  for (let r = 0; r < repeats; r++) {
    for (let i = bits - 1; i >= 0; i--) {
      if ((code >>> i) & 1) {
        steps[k++] = o0;
        steps[k++] = o1;
      } else {
        steps[k++] = z0;
        steps[k++] = z1;
      }
    }
    steps[k++] = s0;
    steps[k++] = s1;
  }
  steps[k] = ZERO_STEP;
  return steps;
}

/* receiveProtocol：timings[0] 是帧前的间隔 */
function receiveProtocol(p, timings) {
  const n = timings.length;
  if (n <= MIN_CHANGES) return null;
  const pro = RC_PROTOCOLS[p - 1];
  const syncLen = pro.sync[0] > pro.sync[1] ? pro.sync[0] : pro.sync[1];
  const delay = Math.floor(timings[0] / syncLen);
  const tol = Math.floor((delay * TOLERANCE_PCT) / 100);
  const z0 = delay * pro.zero[0]; const z1 = delay * pro.zero[1];
  const o0 = delay * pro.one[0]; const o1 = delay * pro.one[1];
  let code = 0;
  for (let i = pro.inverted ? 2 : 1; i < n - 1; i += 2) {
    const t0 = timings[i]; const t1 = timings[i + 1];
    if (Math.abs(t0 - z0) < tol && Math.abs(t1 - z1) < tol) {
      code = (code << 1) >>> 0;
      continue;
    }
    if (Math.abs(t0 - o0) < tol && Math.abs(t1 - o1) < tol) {
      code = ((code << 1) | 1) >>> 0;
      continue;
    }
    return null;
  }
  return { protocol: p, code, bits: (n - 1) >> 1, pulseUs: delay };
}

/** 边沿时长流 → 帧：edge(us) 每次电平变化调用；idle() 在空闲超过分隔限时调用（解最后一帧）。onFrame({protocol, code, bits, pulseUs} | null) */
export function createRcDecoder(onFrame) {
  let timings = null; let last = null;
  /* nextGap：这一帧之后的间隔；库只在它与这一帧前面的间隔（timings[0]）相差不到 200 µs 时解码（handleInterrupt 的重复判据）。
   * 第一遍前面是任意长的空闲、换协议时的过渡段、以及最后一遍（之后再没有间隔）都因此不出码 */
  const decode = (nextGap) => {
    if (!timings) return;
    const t = timings; timings = null;
    if (nextGap === null || Math.abs(nextGap - t[0]) >= SAME_GAP_US) return;
    /* 变化数不大于 7 的片段库当噪声丢掉（反相协议发完后那半个同步也是这样），不算一帧 */
    if (t.length <= MIN_CHANGES) return;
    /* 库按协议 1..12 取第一个解得出的；同一串时长能被几种协议解出时（5 与 2、7 与 1、12 与 11、9 与 8）全部列在 candidates 里 */
    const candidates = [];
    for (let p = 1; p <= RC_PROTOCOLS.length; p++) { const r = receiveProtocol(p, t); if (r) candidates.push(r); }
    onFrame(candidates.length ? { ...candidates[0], candidates: candidates.map(({ protocol, code, bits }) => ({ protocol, code, bits })) } : null);
  };
  return {
    edge(us) {
      if (last === null) { last = us; return; }
      const d = us - last; last = us;
      if (d > SEPARATION_US) { decode(d); timings = [d]; return; }
      timings?.push(d);
    },
    /* 空闲：没有下一个间隔，未完的帧丢掉（库同样解不出最后一遍） */
    idle: () => decode(null),
    reset() { timings = null; last = null; },
    /* 当前帧前面的间隔（下一帧应在同样长的间隔之后开始） */
    gap: () => timings?.[0] ?? null,
  };
}

const TX_OUTPUTS = publishes('rf', {
  sends: ['number', 'Transmissions decoded so far (back-to-back frames with the same code count once).'],
  last: ['object', 'Last decoded transmission {protocol, code, bits, pulseUs, frames, startedAtMs}; null before the first.'],
});

export const rfTransmitter = {
  type: 'rf-transmitter', chips: ['FS1000A'], needs: ['pulses'], pins: ['data'],
  params: { freqMhz: { ...num(300, 928, 433), unit: 'MHz', hint: 'OOK carrier frequency in MHz (commonly 433 or 315)' } },
  observations: [...observe({ number: 'frames undecoded', array: 'transmissions' }), ...TX_OUTPUTS],
  create(io) {
    const transmissions = []; let frames = 0; let undecoded = 0; let open = null;
    let idleTimer = null; let idleDue = 0; let idleArmedDue = 0;
    const armIdle = (due) => {
      idleDue = due;
      if (idleTimer && due >= idleArmedDue) return;
      idleTimer?.();
      idleArmedDue = due;
      idleTimer = io.at(due, () => {
        idleTimer = null;
        if (idleDue > due) { armIdle(idleDue); return; }
        decoder.idle(); open = null; io.mark();
      });
    };
    const ookTx = io.rfAir?.ook?.tx(io.params.freqMhz ?? 433);
    const decoder = createRcDecoder((f) => {
      if (!f) { undecoded++; io.mark(); return; }
      frames++;
      if (open && open.protocol === f.protocol && open.code === f.code && open.bits === f.bits) { open.frames++; io.mark(); return; }
      open = { ...f, frames: 1, startedAtMs: Math.round(io.nowUs()) / 1000 };
      transmissions.push(open);
      io.emit('rf', { ...open }); io.mark();
    });
    io.onPin('data', (level, us) => {
      const t = us ?? io.nowUs();
      ookTx?.setCarrier(level === 1 ? 1 : 0, t);
      decoder.edge(t);
      /* 下一帧该在同样长的间隔之后开始（库认“同一个发送”的判据：间隔相差不到 200 µs）；空闲更久就是这次发送结束，最后一帧在这时解 */
      armIdle(io.nowUs() + (decoder.gap() ?? SEPARATION_US) + SAME_GAP_US + 1);
    });
    const pubState = () => ({ sends: transmissions.length, last: transmissions.length ? { ...transmissions[transmissions.length - 1] } : null });
    const state = () => ({ sends: transmissions.length, last: transmissions.at(-1) ? { ...transmissions.at(-1) } : null, frames, undecoded, transmissions: transmissions.map((t) => ({ ...t })) });
    return {
      state,
      publish: publisher(TX_OUTPUTS, pubState),
      power: (on) => {
        if (!on) {
          idleTimer?.(); idleTimer = null; idleDue = 0; idleArmedDue = 0;
          decoder.reset(); open = null;
          ookTx?.setCarrier(0, io.nowUs());
        } else {
          ookTx?.setCarrier(io.level('data') === 1 ? 1 : 0, io.nowUs());
        }
      },
    };
  },
};

/* ------------------------------------------------------------------ IR ------------------------------------------------------------------ */
const IR_TOLERANCE = 0.25; // IRremote 4.7.1 TOLERANCE_FOR_DECODERS_MARK_OR_SPACE_MATCHING_PERCENT
const near = (us, units) => Math.abs(us - units * NEC.tUs) <= units * NEC.tUs * IR_TOLERANCE;

/** 载波段序列 [[mark µs, space µs], …]（最后一段 space 为 null）→ NEC 帧 | 重复码 | null */
export function decodeNec(segments) {
  if (!segments.length || !near(segments[0][0], NEC.leaderMark)) return null;
  if (segments.length === 2 && near(segments[0][1], NEC.repeatSpace) && near(segments[1][0], NEC.stopMark)) return { repeat: true };
  if (segments.length !== 34 || !near(segments[0][1], NEC.leaderSpace)) return null;
  let value = 0;
  for (let i = 0; i < 32; i++) {
    const seg = segments[1 + i];
    if (!near(seg[0], NEC.bitMark)) return null;
    if (near(seg[1], NEC.oneSpace)) value = (value | (1 << i)) >>> 0;
    else if (!near(seg[1], NEC.zeroSpace)) return null;
  }
  if (!near(segments[33][0], NEC.stopMark)) return null;
  const b0 = value & 0xff;
  const b1 = (value >>> 8) & 0xff;
  const b2 = (value >>> 16) & 0xff;
  const b3 = (value >>> 24) & 0xff;
  if ((b2 ^ b3) !== 0xff) return null;
  return { address: (b0 ^ b1) === 0xff ? b0 : b0 | (b1 << 8), command: b2 };
}

const IR_OUTPUTS = publishes('ir', {
  presses: ['number', 'NEC frames decoded from the IR LED drive (a press; repeat codes counted separately).'],
  last: ['object', 'Last decoded NEC press {protocol, address, command, repeats, carrierHz, startedAtMs}; null before the first.'],
});

export const irTransmitter = {
  type: 'ir-transmitter', needs: ['pulses'], pins: ['in'],
  observations: [...observe({ number: 'repeats bursts', array: 'codes raw' }), ...IR_OUTPUTS],
  create(io) {
    const codes = []; const raw = []; let repeats = 0; let bursts = 0;
    const irTx = io.rfAir?.ir?.tx();
    let markStart = null; let lastRise = null; let lastEdge = null; let period = null; let rises = 0; let carrierHz = null; let segments = []; let pendingSpaceFrom = null; let endTimer = null; let frameStart = null; let markActive = false;
    const finishFrame = () => {
      if (!segments.length) return;
      const segs = segments; segments = [];
      const r = decodeNec(segs);
      if (r?.repeat) {
        repeats++; if (codes.length) codes.at(-1).repeats++;
        io.emit('ir', { protocol: 'nec', repeat: true });
        irTx?.emitFrame({ protocol: 'nec', repeat: true });
      } else if (r) {
        const code = { protocol: 'nec', ...r, repeats: 0, carrierHz, startedAtMs: Math.round(frameStart) / 1000 };
        codes.push(code); io.emit('ir', { ...code });
        irTx?.emitFrame({ ...code });
      } else { raw.push({ marks: segs.map(([m, s]) => [Math.round(m), s === null ? null : Math.round(s)]), startedAtMs: Math.round(frameStart) / 1000 }); if (raw.length > 50) raw.shift(); }
      io.mark();
    };
    const endMark = () => {
      if (markStart === null) return;
      if (markActive) { markActive = false; irTx?.setMark(false, lastEdge); }
      bursts++;
      /* 载波频率：这一段里上升沿的个数减一个周期，除以首末上升沿的间隔 */
      if (rises > 1) carrierHz = Math.round(((rises - 1) * 1e6) / (lastRise - markStart));
      const markUs = lastEdge - markStart;
      if (pendingSpaceFrom !== null && segments.length) segments.at(-1)[1] = markStart - pendingSpaceFrom;
      if (!segments.length) frameStart = markStart;
      segments.push([markUs, null]);
      pendingSpaceFrom = lastEdge; markStart = null; lastRise = null; rises = 0;
      /* 帧结束：NEC 最长的空闲是引导后的 8T；空闲再长就是帧外（重复周期 192T 之内的空白） */
      endTimer?.();
      endTimer = io.after(NEC.leaderSpace * NEC.tUs * (1 + IR_TOLERANCE) + 1, () => { endTimer = null; finishFrame(); pendingSpaceFrom = null; });
    };
    let gapTimer = null; let gapDue = 0; let gapArmedDue = 0;
    const armGap = (due) => {
      gapDue = due;
      if (gapTimer && due >= gapArmedDue) return;
      gapTimer?.();
      gapArmedDue = due;
      gapTimer = io.at(due, () => {
        gapTimer = null;
        if (gapDue > due) { armGap(gapDue); return; }
        endMark();
      });
    };
    io.onPin('in', (level, us) => {
      const t = us ?? io.nowUs();
      if (level === 1) {
        if (lastRise !== null) period = period === null ? t - lastRise : period;
        if (markStart === null) { markStart = t; period = null; endTimer?.(); endTimer = null; }
        lastRise = t; rises++;
        /* 至少两个载波上升沿才确认为红外载波段（排除无载波直流高电平） */
        if (rises === 2 && !markActive) { markActive = true; irTx?.setMark(true, markStart); }
      }
      lastEdge = t;
      /* 载波缺两个周期：这一段结束（第一个周期还没测出来时按 NEC 的 1T 的一半等）；懒重排避免 38 kHz 每边沿反复入堆取消 */
      armGap(io.nowUs() + (period ? 2 * period : NEC.tUs / 2));
    });
    const pubState = () => ({ presses: codes.length, last: codes.length ? { ...codes[codes.length - 1] } : null });
    const state = () => ({ presses: codes.length, last: codes.at(-1) ? { ...codes.at(-1) } : null, repeats, bursts, codes: codes.map((c) => ({ ...c })), raw: raw.map((r) => ({ ...r })) });
    return {
      state,
      publish: publisher(IR_OUTPUTS, pubState),
      power: (on) => {
        if (!on) {
          gapTimer?.(); gapTimer = null; gapDue = 0; gapArmedDue = 0;
          endTimer?.(); endTimer = null;
          if (markActive) { markActive = false; irTx?.setMark(false, io.nowUs()); }
          segments = []; markStart = null; lastRise = null; rises = 0; pendingSpaceFrom = null;
        }
      },
    };
  },
};
