/**
 * [INPUT]: 依赖 src/sim/world 的 McuPort/runPort/PHASE、createWorld、loadCircuit，src/sim/engines/espemu 的 createEmuPort（脚本化的假模拟器）；不需要固件与工具链。
 * [OUTPUT]: 电源与时钟的不变量（HOST_CONTRACT §2 lifecycle、§4 clock、§5.1 定时刺激、§6 同一时刻次序、§18 深睡快进），用固定种子的随机刺激序列撞：
 *           受控时钟的假 MCU（固件 = 上电 500 µs 后进 setup、点亮 LED、读按键，之后每 1 ms 翻转 TICK）上：
 *             同一序列两次运行逐项相同；引擎时钟单调、事件 us 不倒退、结束时刻 = 请求时长；关电期间 CPU 一步也不执行、没有固件边沿；
 *             每次关→开电冷启动一次（任意间隔：0、1 µs、跨定时器、终点前 1 µs、正好在终点），探针在每个时刻读到的值与按合同推出的模型逐项相同；
 *             关电快进与逐片推进、以及多加一批无关观测定时器，可观测结果逐项相同；
 *           脚本化的 esp-emu 端口（真实的 createEmuPort / DeepSleep / BootFacts，S3 由主机接管深睡、C3 由脚本化模拟器自己睡：z 回 [0]、到点请求复位）上：随机的整机断电 / 上电与定时深睡交错，
 *             boot.starts = 上电次数 + 唤醒次数、每次睡眠的唤醒时刻 = 入睡 + 定时（期间断电则在断电时刻以 power-off 结束且不再唤醒）、sleptUs + awakeUs = 终点、
 *             CPU 执行的周期不超过醒着的时间，快进与逐片推进逐项相同；批网格：主机回复写回的周期、入睡与唤醒时刻只由固件自己的周期数决定，加观测定时器逐项相同。
 *           失败时打印能复现的最小刺激序列（按条删减直到不能再删）。
 * [POS]: test/sim 的世界层不变量回归，npm test 必跑。随机序列含器件单独供电与无电时按键（合同模型：器件供电 = 开关 且 整机供电，按键是机械触点）；最小复现与保持输入的逐设备用例另见 invariants-power-clock.known.test.mjs。
 *        固件级证据在 invariants-power-clock.firmware.test.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createEmuPort } from '../../src/sim/engines/espemu.mjs';
import { WAKE_KINDS } from '../../src/sim/esp/sleep.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort, runPort, TIME_EPSILON_US } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';
import { fakeMcu, minimize, model, randomStimuli, rng, runFake, us2ms } from './invariants-fixtures.mjs';

/* ================================================================== *
 *  假 MCU：整机电源 + 按键 + 探针
 * ================================================================== */

const SEEDS = Array.from({ length: 40 }, (_, i) => 0x5eed0000 + i);
const DURATION_US = 12_000;

/* 一次运行的全部可观测结果与引擎侧的违例记录 */
function observable(r) {
  return { events: r.events, probes: r.probes, devices: r.devices, timeline: r.timeline, boots: r.log.boots, setups: r.log.setups, end: r.end };
}

/* 不变量：返回第一条违反的描述，全部满足返回 null */
function violations(stimuli, probes, r) {
  const want = model(stimuli, DURATION_US);
  if (r.log.violations.length) return `engine contract: ${r.log.violations[0]}`;
  if (Math.abs(r.end - DURATION_US) > TIME_EPSILON_US) return `run ended at ${r.end} us, asked for ${DURATION_US}`;
  for (let i = 1; i < r.events.length; i++) if (r.events[i].us < r.events[i - 1].us) return `event ${i} goes back in time: ${r.events[i - 1].us} -> ${r.events[i].us}`;
  const power = r.events.filter((e) => e.kind === 'power').map((e) => [e.us, e.data.on]);
  if (JSON.stringify(power) !== JSON.stringify(want.powerEvents)) return `power events ${JSON.stringify(power)} != ${JSON.stringify(want.powerEvents)}`;
  if (JSON.stringify(r.log.boots) !== JSON.stringify(want.boots)) return `boots at ${JSON.stringify(r.log.boots)} != ${JSON.stringify(want.boots)}`;
  const started = r.events.filter((e) => e.kind === 'runtime-started').map((e) => e.us);
  if (JSON.stringify(started) !== JSON.stringify(want.boots)) return `runtime-started at ${JSON.stringify(started)} != boots ${JSON.stringify(want.boots)}`;
  for (const { from, to } of want.off) {
    const ran = r.log.steps.find(([a, b]) => b > from + TIME_EPSILON_US && a < to - TIME_EPSILON_US);
    if (ran) return `CPU executed ${JSON.stringify(ran)} while powered off [${from}, ${to})`;
    const edge = r.timeline.find((e) => e.ms * 1000 >= from && e.ms * 1000 < to);
    if (edge) return `firmware edge ${JSON.stringify(edge)} while powered off [${from}, ${to})`;
  }
  if (JSON.stringify(r.timeline) !== JSON.stringify(want.timeline)) {
    const i = r.timeline.findIndex((e, k) => JSON.stringify(e) !== JSON.stringify(want.timeline[k]));
    return `timeline differs at ${i}: ${JSON.stringify(r.timeline[i])} != ${JSON.stringify(want.timeline[i])}`;
  }
  if (JSON.stringify(r.log.setups) !== JSON.stringify(want.setups)) return `setup reads ${JSON.stringify(r.log.setups)} != ${JSON.stringify(want.setups)}`;
  for (const [i, p] of probes.entries()) {
    const got = r.probes[i].values.map((v) => v.value);
    const exp = p.times.map((t) => want.probe(p, t));
    if (JSON.stringify(got) !== JSON.stringify(exp)) return `probe ${p.target}.${p.path} at ${JSON.stringify(p.times)}: ${JSON.stringify(got)} != model ${JSON.stringify(exp)}`;
  }
  return null;
}

/* 探针：随机时刻 + 每个刺激时刻本身（同刻次序：观测先于输入） */
function randomProbes(next, stimuli) {
  const edges = stimuli.filter((s) => s.power === true && s.device === undefined).flatMap((s) => [500, 501, 1500, 1501].map((d) => Math.round(s.at * 1000) + d)).filter((t) => t <= DURATION_US);
  const times = [...new Set([...edges, ...stimuli.map((s) => Math.round(s.at * 1000)), ...Array.from({ length: 12 }, () => Math.floor(next() * DURATION_US)), DURATION_US])].sort((a, b) => a - b);
  return [
    { target: 'pin', id: 'LED', path: 'level', times },
    { target: 'pin', id: 'TICK', path: 'level', times },
    { target: 'pin', id: 'BTN', path: 'level', times },
    { target: 'device', id: 'lamp', path: 'on', times },
    { target: 'device', id: 'btn', path: 'pressed', times },
  ];
}

const circuitOf = (stimuli, probes, extra = []) => ({
  devices: [
    { id: 'lamp', type: 'led', pins: { pin: 'LED' } },
    { id: 'btn', type: 'button', pins: { pin: 'BTN' }, to: 'gnd', pull: 'up' },
  ],
  stimuli,
  probes: [...probes.flatMap((p) => p.times.map((t) => ({ [p.target]: p.id, path: p.path, at: us2ms(t) }))), ...extra],
});

/* 每个探针时刻一条 at 探针：结果按 probes 的展开顺序折回 */
async function runCase(stimuli, probes, options = {}) {
  const r = await runFake(await loadCircuit(circuitOf(stimuli, probes, options.extraProbes ?? [])), DURATION_US, options);
  let at = 0;
  const folded = probes.map((p) => { const values = r.probes.slice(at, at + p.times.length).flatMap((x) => x.values); at += p.times.length; return { values }; });
  return { ...r, probes: folded };
}

async function check(stimuli, probes) {
  return violations(stimuli, probes, await runCase(stimuli, probes));
}

test('invariants (fake MCU, random MCU power, device power and button sequences, presses while unpowered included): monotonic time, exact end, no execution while off, one cold boot per off→on, probes equal the contract model', async () => {
  for (const seed of SEEDS) {
    const next = rng(seed);
    const stimuli = randomStimuli(next, DURATION_US, { devicePower: true });
    const probes = randomProbes(next, stimuli);
    const problem = await check(stimuli, probes);
    if (problem) {
      const small = await minimize(stimuli, async (s) => (await check(s, randomProbes(rng(seed), s))) !== null);
      assert.fail(`seed 0x${seed.toString(16)}: ${problem}\nminimal stimuli: ${JSON.stringify(small)}\nmodel/actual for minimal: ${await check(small, randomProbes(rng(seed), small))}`);
    }
  }
});

test('invariants (fake MCU): the same stimuli and seed give identical results run after run', async () => {
  for (const seed of SEEDS.slice(0, 10)) {
    const next = rng(seed);
    const stimuli = randomStimuli(next, DURATION_US, { devicePower: true });
    const probes = randomProbes(next, stimuli);
    const a = observable(await runCase(stimuli, probes));
    const b = observable(await runCase(stimuli, probes));
    assert.deepEqual(b, a, `seed 0x${seed.toString(16)}: ${JSON.stringify(stimuli)}`);
  }
});

/* 关电快进与逐片推进：把“CPU 不执行”这一事实藏起来（与 sleep.test.mjs 同法），运行循环照旧按 3 ms 切片；
 * 再加一批落在关电区间里的无关观测定时器（另一只脚的探针）：关电快进的步子因此被切碎，其余结果不应有任何不同 */
test('invariants (fake MCU): power-off fast-forward, slice-by-slice stepping and extra unrelated observation timers give identical observable results', async () => {
  for (const seed of SEEDS.slice(0, 20)) {
    const next = rng(seed);
    const stimuli = randomStimuli(next, DURATION_US, { devicePower: true });
    const probes = randomProbes(next, stimuli);
    const fast = observable(await runCase(stimuli, probes));
    const sliced = observable(await runCase(stimuli, probes, { sliced: true }));
    assert.deepEqual(sliced, fast, `seed 0x${seed.toString(16)} sliced: ${JSON.stringify(stimuli)}`);
    const extraProbes = Array.from({ length: 30 }, () => ({ pin: 'SPARE', path: 'level', at: us2ms(Math.floor(next() * DURATION_US)) }));
    const crowded = observable(await runCase(stimuli, probes, { extraProbes }));
    assert.deepEqual({ ...crowded, probes: crowded.probes }, fast, `seed 0x${seed.toString(16)} with extra timers: ${JSON.stringify(stimuli)}`);
  }
});

/* 关→开的间隔逐一列出：0（同一 at 的两条刺激）、1 µs、跨一个观测定时器、终点前 1 µs、正好在终点 */
test('invariants (fake MCU): power-off → power-on takes effect for every gap: 0, 1 us, across a timer, 1 us before the end, at the end', async () => {
  const cases = {
    zero: [{ at: 5, power: false }, { at: 5, power: true }],
    oneMicro: [{ at: 5, power: false }, { at: 5.001, power: true }],
    acrossTimer: [{ at: 4, power: false }, { at: 7, power: true }],
    beforeEnd: [{ at: 5, power: false }, { at: us2ms(DURATION_US - 1), power: true }],
    atEnd: [{ at: 5, power: false }, { at: us2ms(DURATION_US), power: true }],
    twiceSameInstant: [{ at: 5, power: false }, { at: 5, power: true }, { at: 5, power: false }, { at: 5, power: true }],
  };
  for (const [name, stimuli] of Object.entries(cases)) {
    const probes = [{ target: 'pin', id: 'TICK', path: 'level', times: [4999, 5000, 5001, 5500, 5501, 6000, 6501, 7000, 7501, DURATION_US] }];
    const problem = await check(stimuli, probes);
    assert.equal(problem, null, `${name}: ${JSON.stringify(stimuli)}`);
  }
});

/* ================================================================== *
 *  脚本化 esp-emu：整机断电 / 上电与定时深睡交错
 * ================================================================== */

const PER_US = 160;
const hex = (bytes) => Buffer.from(bytes).toString('hex');
const frame = (op, bytes = []) => `\x1e${op}${hex(bytes)}\n`;
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return [...b]; };
const sleepFrame = (timerUs) => frame('z', [...u64(timerUs), ...u64(0), ...u64(0), 1, WAKE_KINDS.indexOf('timer'), 4, ...u64(0), ...u64(0), 0, 0]);
/* 两条睡眠路径，同一份合同：S3 由主机接管（模拟器停住），C3 只配定时唤醒时由模拟器自己睡（esp-emu 1.2.0 原生睡眠：z 帧回 [0]，RTC 定时器到点请求复位） */
const SLEEP_CHIPS = ['esp32s3', 'esp32c3'];

/* 模拟器的原生睡眠：吐出 z 帧之后主机若回复，固件就真的入睡——之后不执行、不吐文字，回复那一刻 + timerUs 时请求复位（run_until 停在那一周期） */
function nativeSleeper(timerUs) {
  let zSent = false; let alarmAt = null;
  return {
    reset() { zSent = false; alarmAt = null; },
    asleep: () => alarmAt !== null,
    sent(out) { if (out.includes('\x1ez')) zSent = true; },
    replied(cycles) { if (zSent) { alarmAt = cycles + timerUs * PER_US; zSent = false; } },
    clamp: (cycles, n) => Math.min(cycles + n, alarmAt),
    due: (cycles) => alarmAt !== null && cycles >= alarmAt,
  };
}

/* 每次启动（上电或唤醒）：10 µs 进 setup（Z 帧），awakeUs 后按 timerUs 入睡；模拟器记录执行过的周期 */
function scriptedEsp({ awakeUs, timerUs }) {
  const log = { executed: 0, boots: 0, restarts: 0 };
  let cycles = 0;
  const script = [{ at: 10 * PER_US, out: frame('b') + frame('Z', [1]) }, { at: awakeUs * PER_US, out: sleepFrame(timerUs) }];
  const sleeper = nativeSleeper(timerUs);
  const fresh = () => { cycles = 0; log.boots++; sleeper.reset(); };
  const makeEmulator = () => {
    fresh();
    return {
      cycles_per_us: () => PER_US, num_harts: () => 1, cycles: () => cycles,
      run_until: (n) => {
        if (sleeper.asleep()) { cycles = sleeper.clamp(cycles, n); return ''; }
        const from = cycles; cycles += n; log.executed += n;
        const out = script.filter((s) => s.at >= from && s.at < cycles).map((s) => s.out).join('');
        sleeper.sent(out);
        return out;
      },
      faulted: () => false, fault_report: () => '', needs_restart: () => sleeper.due(cycles), restart: () => { log.restarts++; fresh(); },
      wifi_tx_drain: () => null, uart_input: () => sleeper.replied(cycles), gpio_set_input: () => {}, set_wifi_auth: () => {}, flash_state: () => new Uint8Array(4), free: () => {},
    };
  };
  return { makeEmulator, log };
}

async function runEsp(stimuli, durationUs, { slices = false, awakeUs, timerUs, chip }) {
  const esp = scriptedEsp({ awakeUs, timerUs });
  const { port, free } = createEmuPort({ makeEmulator: esp.makeEmulator, emit: () => {}, chip, aliases: new Map() });
  if (slices) port.executing = () => true;
  const events = [];
  const world = createWorld({ circuit: await loadCircuit({ devices: [], stimuli }), port, onEvent: (e) => events.push(e) });
  port.powerOn();
  await runPort({ port, durationUs, before: () => world.pump(), step: (us) => port.hw.step(us) });
  world.finish(); free();
  return { events, sleep: port.sleep.report(), boot: port.boot.report(), log: esp.log, end: port.nowUs() };
}

/* 按合同逐段核对实际的睡眠记录：每次启动后 awakeUs（至多晚一批 = 25 µs，入睡时刻是那一批的末尾）入睡；入睡 + timerUs 唤醒（= 一次新启动）；
 * 睡眠中、或在唤醒的同一时刻整机断电（刺激定时器先于入睡时排的唤醒登记）→ 这次睡眠在断电时刻以 power-off 结束、不再唤醒；断电后上电是一次新启动。返回第一处不符或 null */
const BATCH_US = 25;
function walkEsp(stimuli, durationUs, { awakeUs, timerUs }, r) {
  const flips = []; let on = true;
  for (const s of stimuli.map((x, i) => ({ us: Math.round(x.at * 1000), on: x.power, i })).sort((x, y) => x.us - y.us || x.i - y.i)) {
    if (s.on !== on && s.us <= durationUs) { flips.push(s); on = s.on; }
  }
  const sleeps = r.sleep.deepSleeps; let j = 0; let f = 0; let starts = 1; let wakes = 0; let bootAt = 0;
  for (;;) {
    const off = flips[f]?.on === false ? flips[f].us : Infinity;
    const due = bootAt + awakeUs;
    const s = sleeps[j];
    if (s && s.fromUs >= bootAt && s.fromUs < off + (s.fromUs === off ? 1 : 0) && s.fromUs <= durationUs) {
      if (s.fromUs < due || s.fromUs > due + BATCH_US) return `sleep ${j} entered at ${s.fromUs}, boot at ${bootAt} + awake ${awakeUs} (+${BATCH_US})`;
      j++;
      const wakeAt = s.fromUs + timerUs;
      if (off <= wakeAt && off <= durationUs) {
        if (s.toUs !== off || s.wake?.source !== 'power-off') return `sleep ${j - 1} ${JSON.stringify(s)}: power cut at ${off} must end it with power-off`;
      } else if (wakeAt <= durationUs) {
        if (s.toUs !== wakeAt || s.wake?.source !== 'timer') return `sleep ${j - 1} ${JSON.stringify(s)}: timer wake due at ${wakeAt}`;
        bootAt = wakeAt; starts++; wakes++; continue;
      } else {
        if (s.toUs !== null || s.wake !== null) return `sleep ${j - 1} ${JSON.stringify(s)}: still asleep at the end`;
        break;
      }
    } else if (due + BATCH_US < Math.min(off, durationUs)) {
      return `boot at ${bootAt} should have gone to sleep near ${due} (next power-off ${off}), next recorded sleep ${JSON.stringify(s ?? null)}`;
    }
    if (off === Infinity) break;
    f++;
    const up = flips[f]?.on === true ? flips[f].us : Infinity;
    if (up === Infinity) break;
    f++; bootAt = up; starts++;
  }
  if (j !== sleeps.length) return `unexpected extra sleeps from index ${j}: ${JSON.stringify(sleeps.slice(j))}`;
  if (r.boot.starts !== starts) return `boot.starts ${r.boot.starts} != expected ${starts}`;
  if (r.boot.restarts.length !== wakes) return `restarts ${r.boot.restarts.length} != timer wakes ${wakes}`;
  return null;
}

function randomPowerOnly(next, durationUs) {
  const out = []; let on = true; let t = 0;
  const n = 2 + Math.floor(next() * 6);
  for (let k = 0; k < n; k++) {
    const r = next();
    t += r < 0.2 ? 0 : r < 0.35 ? 1 : Math.floor(next() * durationUs / 3);
    if (t > durationUs) break;
    on = !on;
    out.push({ at: us2ms(t), power: on });
  }
  return out;
}

test('invariants (scripted esp-emu, random power cycles across timer deep sleeps, host-held on S3 and native on C3): starts, sleep entries and wake instants follow the contract; slept + awake = end; the CPU runs only while awake; fast-forward = slice stepping', async () => {
  const durationUs = 20_000;
  for (const chip of SLEEP_CHIPS) for (const seed of SEEDS) {
    const shape = { awakeUs: 400, timerUs: 2_500, chip };
    const next = rng(seed);
    const stimuli = randomPowerOnly(next, durationUs);
    const fails = async (s) => {
      const r = await runEsp(s, durationUs, shape);
      const walked = walkEsp(s, durationUs, shape, r);
      if (walked) return walked;
      if (Math.round(r.end) !== durationUs) return `ended at ${r.end}`;
      if (r.sleep.sleptUs + r.sleep.awakeUs !== durationUs) return `slept ${r.sleep.sleptUs} + awake ${r.sleep.awakeUs} != ${durationUs}`;
      const powered = r.events.filter((e) => e.kind === 'power').map((e) => [e.us, e.data.on]);
      const asked = s.map((x) => [Math.round(x.at * 1000), x.power]);
      if (JSON.stringify(powered) !== JSON.stringify(asked)) return `power events ${JSON.stringify(powered)} != stimuli ${JSON.stringify(asked)}`;
      /* 执行过的周期 ≤ 醒着且上电的时间（每次启动最多多跑一批） */
      const offUs = offTime(s, durationUs);
      const awakePowered = r.sleep.awakeUs - offUs;
      if (r.log.executed / PER_US > awakePowered + 25 * (r.boot.starts + 1)) return `executed ${r.log.executed / PER_US} us of CPU, awake and powered ${awakePowered} us`;
      const sliced = await runEsp(s, durationUs, { ...shape, slices: true });
      const strip = (x) => ({ events: x.events, sleep: x.sleep, boot: x.boot });
      if (JSON.stringify(strip(sliced)) !== JSON.stringify(strip(r))) return 'fast-forward and slice stepping differ';
      return null;
    };
    const problem = await fails(stimuli);
    if (problem) {
      const small = await minimize(stimuli, async (s) => (await fails(s)) !== null);
      assert.fail(`${chip} seed 0x${seed.toString(16)}: ${problem}\nstimuli: ${JSON.stringify(stimuli)}\nminimal: ${JSON.stringify(small)} -> ${await fails(small)}`);
    }
  }
});

/* 批网格（HOST_CONTRACT §4.1 clock）：固件的请求落在批中间（不在 4000 周期的整数倍上），主机回复写回固件的周期、入睡与唤醒时刻只由固件自己的周期数决定，
 * 与运行中有多少观测定时器（探针把批切成几段）无关。脚本化模拟器：每次启动在第 10 123 周期问一次时间（T 帧），第 70 001 周期按 2 ms 定时入睡；记录每次 uart_input 发生在哪个周期 */
function gridEsp() {
  const log = { replies: [] };
  let cycles = 0; let boot = 0;
  const script = [{ at: 10_123, out: frame('T') }, { at: 20_000, out: frame('b') + frame('Z', [1]) }, { at: 70_001, out: sleepFrame(2_000) }];
  const sleeper = nativeSleeper(2_000);
  const makeEmulator = () => {
    cycles = 0; boot++; sleeper.reset();
    return {
      cycles_per_us: () => PER_US, num_harts: () => 1, cycles: () => cycles,
      run_until: (n) => {
        if (sleeper.asleep()) { cycles = sleeper.clamp(cycles, n); return ''; }
        const from = cycles; cycles += n;
        const out = script.filter((x) => x.at >= from && x.at < cycles).map((x) => x.out).join('');
        sleeper.sent(out);
        return out;
      },
      faulted: () => false, fault_report: () => '', needs_restart: () => sleeper.due(cycles), restart: () => { cycles = 0; boot++; sleeper.reset(); },
      wifi_tx_drain: () => null,
      uart_input: (bytes) => { log.replies.push([boot, cycles, Buffer.from(bytes).toString('ascii')]); sleeper.replied(cycles); },
      gpio_set_input: () => {}, set_wifi_auth: () => {}, flash_state: () => new Uint8Array(4), free: () => {},
    };
  };
  return { makeEmulator, log };
}

async function runGridEsp(probesAt, durationUs, chip) {
  const esp = gridEsp();
  const { port, flush, free } = createEmuPort({ makeEmulator: esp.makeEmulator, emit: () => {}, chip, aliases: new Map() });
  const world = createWorld({ circuit: await loadCircuit({ devices: [], probes: probesAt.map((at) => ({ pin: 'GPIO3', path: 'level', at: us2ms(at) })) }), port, onEvent: () => {} });
  port.powerOn();
  await runPort({ port, durationUs, before: () => world.pump(), step: (us) => port.hw.step(us) });
  flush(); world.finish(); free();
  return { replies: esp.log.replies, sleeps: port.sleep.report().deepSleeps.map((x) => [x.fromUs, x.toUs, x.wake?.source]), starts: port.boot.report().starts };
}

test('invariants (scripted esp-emu, batch grid, host-held on S3 and native on C3): host replies, sleep entry and wake land on the firmware\'s own cycle grid; extra observation timers that split the batches change nothing the firmware sees', async () => {
  const durationUs = 6_000;
  for (const chip of SLEEP_CHIPS) {
    const base = await runGridEsp([], durationUs, chip);
    /* 请求在第 10 123 周期（第 3 批中间），回复在这一批的网格点 12 000 写回；入睡请求在第 70 001 周期，入睡时刻是网格点 72 000 周期 = 450 µs，定时 2 ms 唤醒 */
    assert.equal(base.replies[0][1], 12_000, JSON.stringify(base.replies));
    assert.deepEqual(base.sleeps[0], [450, 2_450, 'timer']);
    /* 原生睡眠：每次启动的 z 帧的 [0] 回复同样在入睡那一批的网格点（72 000 周期）写回；主机接管时不回复 */
    assert.deepEqual(base.replies.filter(([, at]) => at === 72_000).map(([b, , text]) => [b, text]), chip === 'esp32c3' ? [1, 2, 3].map((b) => [b, '\x1e00\n']) : [], `${chip}: ${JSON.stringify(base.replies)}`);
    for (const seed of SEEDS.slice(0, 10)) {
      const next = rng(seed);
      const probes = Array.from({ length: 25 }, () => Math.floor(next() * durationUs * 1000) / 1000);
      const crowded = await runGridEsp(probes, durationUs, chip);
      assert.deepEqual(crowded, base, `${chip} seed 0x${seed.toString(16)} probes at ${JSON.stringify(probes)}`);
    }
  }
});

/* 关电时间总和：awakeUs 把关电也算作“没睡”（关电不是睡眠），执行周期的上界要扣掉它 */
function offTime(stimuli, durationUs) {
  let on = true; let since = 0; let off = 0;
  for (const s of [...stimuli].sort((a, b) => a.at - b.at)) {
    const t = Math.round(s.at * 1000);
    if (on && !s.power) { on = false; since = t; } else if (!on && s.power) { on = true; off += t - since; }
  }
  if (!on) off += durationUs - since;
  return off;
}

/* 端口本身：一个只会把时钟推到目标的假引擎，单调与终点不依赖任何设备 */
test('invariants (bare port): runPort never moves the clock backwards and stops exactly at the requested duration, with and without timers', async () => {
  for (const seed of SEEDS.slice(0, 10)) {
    const next = rng(seed);
    let t = 0; const seen = [];
    const hw = { nowUs: () => t, input: () => {}, boot: () => {}, halt: () => {}, idleTo: (us) => { seen.push(us); t = Math.max(t, us); }, step: (us) => { seen.push(us); t = us; } };
    const port = new McuPort({ engine: 'fake', caps: [], resolve: (n) => n, hw });
    port.powerOn();
    const fired = [];
    for (let k = 0; k < 20; k++) { const due = Math.floor(next() * 50_000); port.at(due, () => fired.push([due, t])); }
    port.at(10_000, () => port.powerOff()); port.at(30_000, () => port.powerOn());
    await runPort({ port, durationUs: 40_000, step: (us) => hw.step(us) });
    for (let k = 1; k < seen.length; k++) assert.ok(seen[k] >= seen[k - 1], `clock target went back: ${seen[k - 1]} -> ${seen[k]}`);
    assert.equal(t, 40_000);
    for (const [due, at] of fired) assert.equal(at, due, 'each timer fires at its own instant');
    assert.deepEqual(fired.map(([d]) => d), fired.map(([d]) => d).sort((a, b) => a - b));
    assert.ok(fired.every(([d]) => d <= 40_000));
  }
});
