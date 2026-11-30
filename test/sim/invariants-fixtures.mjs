/**
 * [INPUT]: 依赖 src/sim/world 的 McuPort/runPort/TIME_EPSILON_US 与 createWorld。
 * [OUTPUT]: 电源与时钟不变量测试的共用件：rng(seed)（mulberry32）、us2ms、randomStimuli(next, durationUs, {devicePower})（随机整机断电 / 上电、按键、器件供电，含 0 与 1 µs 间隔、同刻多刺激、终点前一刻与终点）、
 *           fakeMcu({sliced})（受控时钟的假 MCU：上电 500 µs 后进 setup——LED 输出高、TICK 输出低、读一次 BTN——之后每 1 ms 翻转 TICK；记录启动、执行区间与违例）、
 *           runFake(circuit, durationUs, options)、model(stimuli, durationUs) → 按 HOST_CONTRACT 推出的期望（器件供电 = 自己的开关 且 整机供电，§5.1）（电源事件、启动、关电区间、固件边沿、setup 读到的按键、探针值）、
 *           minimize(list, fails)（逐条删减到不能再删的最小失败序列）。
 * [POS]: test/sim 的辅助模块（不含 test()），被 invariants-power-clock*.test.mjs 引用。
 *        模型的同刻次序（§6 / port.mjs PHASE）：探针在该时刻的输入之前读；同刻输入按登记顺序（电路刺激先于运行中排的按键释放）；固件在同刻输入之后才执行该时刻的指令（引擎跑到截止为止、不越过截止）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { McuPort, runPort, TIME_EPSILON_US } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

export const SETUP_US = 500;
export const TICK_US = 1000;

export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const us2ms = (us) => us / 1000;
/* 与 circuit.mjs 的 atUs 同一算式：数字按毫秒 × 1000 */
const atUs = (ms) => ms * 1000;

/* 随机刺激序列（时刻非降序，同刻多条按数组顺序生效）。devicePower=false 时按键只在整机有电时按（无电时按键的语义另测） */
export function randomStimuli(next, durationUs, { devicePower = false } = {}) {
  const out = []; let t = 0; let on = true;
  const n = 6 + Math.floor(next() * 11);
  for (let k = 0; k < n; k++) {
    const r = next();
    const gap = r < 0.2 ? 0 : r < 0.35 ? 1 : r < 0.7 ? Math.floor(next() * 1500) : Math.floor(next() * durationUs / 3);
    t += gap;
    if (t > durationUs) {
      const tail = next();
      if (tail < 0.5) break;
      t = tail < 0.75 ? durationUs - 1 : durationUs;
    }
    const at = us2ms(t);
    const kind = next();
    if (devicePower && kind < 0.2) {
      out.push({ at, device: next() < 0.5 ? 'lamp' : 'btn', power: next() < 0.5 });
    } else if (kind < 0.55 || (!on && !devicePower)) {
      const same = next() < 0.07;
      if (!same) on = !on;
      out.push({ at, power: on });
    } else {
      const a = next();
      if (a < 0.35) out.push({ at, device: 'btn', action: 'press' });
      else if (a < 0.6) out.push({ at, device: 'btn', action: 'release' });
      else out.push({ at, device: 'btn', action: 'hold', ms: [0.001, 0.5, 1, 2.5][Math.floor(next() * 4)] });
    }
    if (t >= durationUs) break;
  }
  return out;
}

/* 受控时钟的假 MCU。固件：每次冷启动后 SETUP_US 进 setup（LED=1、TICK=0、读 BTN），之后每 TICK_US 翻转 TICK。
 * 引擎合同：step 跑到截止为止、不越过（截止时刻本身的指令留到下一步，即同刻输入之后），retarget 收紧截止；关电时只能 idleTo */
export function fakeMcu() {
  let t = 0; let bootAt = null; let k = -1; let end = 0;
  let inputs = new Map();
  const log = { boots: [], setups: [], steps: [], violations: [] };
  const due = () => (bootAt === null ? Infinity : bootAt + SETUP_US + (k + 1) * TICK_US);
  let port;
  const act = () => {
    if (k < 0) {
      port.drivers([['LED', 1, null], ['TICK', 0, null]]);
      log.setups.push({ at: Math.round(t), btn: inputs.get('BTN') ?? null });
      k = 0;
    } else {
      k++;
      port.driver('TICK', k & 1, null);
    }
  };
  const hw = {
    nowUs: () => t,
    input: (pin, level) => { if (!port.powered) log.violations.push(`input ${pin} while off at ${t}`); inputs.set(pin, level); },
    boot: () => { bootAt = t; k = -1; inputs = new Map(); log.boots.push(Math.round(t)); },
    halt: () => { bootAt = null; },
    idleTo: (us) => {
      if (port.powered) log.violations.push(`idleTo(${us}) while powered at ${t}`);
      if (us < t - TIME_EPSILON_US) log.violations.push(`idleTo(${us}) goes back from ${t}`);
      t = Math.max(t, us);
    },
    retarget: (us) => { end = Math.min(end, us); },
    step: (target) => {
      if (!port.powered) log.violations.push(`step(${target}) while powered off at ${t}`);
      if (target < t - TIME_EPSILON_US) log.violations.push(`step(${target}) goes back from ${t}`);
      const from = t; end = target;
      while (due() < end) { t = due(); act(); }
      t = Math.max(t, end);
      log.steps.push([from, t]);
    },
  };
  port = new McuPort({ engine: 'fake', caps: ['gpio-out', 'gpio-in'], resolve: (n) => n, hw });
  return { port, log };
}

export async function runFake(circuit, durationUs, { sliced = false, onEvent } = {}) {
  const { port, log } = fakeMcu();
  if (sliced) port.executing = () => true;
  const events = [];
  let world = null;
  world = createWorld({ circuit, port, onEvent: (e) => { events.push(e); onEvent?.(e, world); } });
  port.powerOn();
  await runPort({ port, durationUs, before: () => world.pump(), step: (us) => port.hw.step(us) });
  world.finish();
  return { events, probes: world.probes(), devices: world.report(), timeline: port.timeline, log, end: port.nowUs(), world, port };
}

/* 合同推出的期望。器件供电（HOST_CONTRACT §5.1）：器件自己的供电开关与整机供电互不干扰，器件有电 = 自己的开关开着且（外部供电或整机有电）；lamp 与 btn 都是 MCU 供电 */
export function model(stimuli, durationUs) {
  const list = stimuli.map((s, i) => ({ ...s, us: atUs(s.at), i })).sort((a, b) => a.us - b.us || a.i - b.i);
  const st = { mcu: true, bootAt: 0, sw: { lamp: true, btn: true }, pw: { lamp: true, btn: true }, pressed: false, driven: false, presses: 0, releaseAt: null };
  const snaps = [{ us: -Infinity, s: structuredClone(st) }];
  const powerEvents = []; const boots = [0]; const runs = [{ boot: 0, stop: Infinity }]; const off = []; let offSince = null;
  /* 按键是机械触点（§12）：pressed、presses、hold 到点松开与供电无关；引脚上的触点 = 按着且按键有电（断电释放，再有电时按此刻的 pressed 接上） */
  const share = () => { for (const id of ['lamp', 'btn']) st.pw[id] = st.sw[id] && st.mcu; };
  const setBtn = (down) => {
    if (down === st.pressed) return;
    st.pressed = down;
    if (down) st.presses++;
  };
  const apply = (s) => {
    if (s.power !== undefined && s.device === undefined) {
      powerEvents.push([Math.round(s.us), s.power]);
      if (s.power && !st.mcu) { st.mcu = true; st.bootAt = s.us; boots.push(Math.round(s.us)); runs.push({ boot: s.us, stop: Infinity }); off.push({ from: offSince, to: s.us }); offSince = null; }
      if (!s.power && st.mcu) { st.mcu = false; st.bootAt = null; offSince = s.us; runs.at(-1).stop = s.us; }
      share();
    } else if (s.power !== undefined) {
      st.sw[s.device] = s.power;
      share();
    } else if (s.action === 'press') { st.releaseAt = null; setBtn(true); }
    else if (s.action === 'release') { st.releaseAt = null; setBtn(false); }
    else if (s.action === 'hold') { st.releaseAt = null; setBtn(true); st.releaseAt = s.us + s.ms * 1000; }
    else if (s.action === 'released') setBtn(false);
    st.driven = st.pressed && st.pw.btn;
  };
  /* 输入按 (时刻, 登记顺序)：电路刺激在建世界时登记，按键释放定时器在运行中登记，同刻排在刺激之后 */
  let i = 0;
  for (;;) {
    const s = list[i];
    const rel = st.releaseAt;
    if (rel !== null && (!s || rel < s.us) && rel <= durationUs + TIME_EPSILON_US) {
      st.releaseAt = null; apply({ action: 'released', us: rel }); snaps.push({ us: rel, s: structuredClone(st) }); continue;
    }
    if (!s || s.us > durationUs + TIME_EPSILON_US) break;
    apply(s); i++;
    snaps.push({ us: s.us, s: structuredClone(st) });
  }
  if (offSince !== null) off.push({ from: offSince, to: durationUs });
  const before = (t) => snaps.filter((x) => x.us < t - TIME_EPSILON_US).at(-1).s;
  const after = (t) => snaps.filter((x) => x.us <= t + TIME_EPSILON_US).at(-1).s;
  /* 每段有电区间里固件做了什么：动作时刻 < min(下一次断电, 终点) */
  const timeline = []; const setups = [];
  const ms = (us) => +(us / 1000).toFixed(3);
  for (const { boot: bUs, stop: cut } of runs) {
    const stop = Math.min(durationUs, cut);
    const S = bUs + SETUP_US;
    if (!(S < stop)) continue;
    timeline.push({ ms: ms(S), pin: 'LED', level: 1 }, { ms: ms(S), pin: 'TICK', level: 0 });
    setups.push({ at: Math.round(S), btn: after(S).driven ? 0 : 1 });
    for (let k = 1; S + k * TICK_US < stop; k++) timeline.push({ ms: ms(S + k * TICK_US), pin: 'TICK', level: k & 1 });
  }
  const pinAt = (pin, t) => {
    const s = before(t);
    if (pin === 'BTN') return s.driven ? 0 : 1;
    if (!s.mcu) return null;
    const S = s.bootAt + SETUP_US;
    if (!(S < t - TIME_EPSILON_US)) return null;
    if (pin === 'LED') return 1;
    let k = 0; while (S + (k + 1) * TICK_US < t - TIME_EPSILON_US) k++;
    return k & 1;
  };
  const probe = (p, tUs) => {
    const t = atUs(us2ms(tUs));
    if (p.target === 'pin') return pinAt(p.id, t);
    if (p.id === 'lamp') return before(t).pw.lamp && pinAt('LED', t) === 1;
    if (p.id === 'btn' && p.path === 'pressed') return before(t).pressed;
    throw new Error(`no model for ${p.id}.${p.path}`);
  };
  return { powerEvents, boots, off, timeline, setups, probe };
}

/* 逐条删减：删掉某条后仍失败就保留删减，直到一条都删不掉 */
export async function minimize(list, fails) {
  let cur = list;
  for (let changed = true; changed;) {
    changed = false;
    for (let i = 0; i < cur.length; i++) {
      const cand = cur.filter((_, k) => k !== i);
      if (await fails(cand)) { cur = cand; changed = true; break; }
    }
  }
  return cur;
}
