/**
 * [INPUT]: 依赖 src/sim/engines/espemu 的 createEmuPort（脚本化的假模拟器）、src/sim/esp/port 的 createEspPort、src/sim/esp/sleep 的 WAKE_KINDS、src/sim/world 的 runPort/createWorld/loadCircuit。
 * [OUTPUT]: 深度睡眠快进与固件重启事实的离线回归：主机接管（S3；C3 的 GPIO 唤醒与 esp_deep_sleep_try*）时定时唤醒的时刻、睡着时模拟器一条指令也不执行、唤醒后每批不越过下一个截止（执行周期 = 醒着时间）、唤醒复位后的 b 帧回复与 RTC 段按块取回；
 *           原生睡眠（C3 只配定时唤醒）：z 帧回 [0]、模拟器请求复位的那一刻是唤醒、b 帧回 0（唤醒事实在模拟的硬件里）、不取 RTC 段、睡眠中每次请求停在 SLEEP_BATCH 网格上、刺激与观测快进与逐片相同、入睡路径 panic 是固件重启；
 *           睡眠中到期的刺激、时间窗断言、探针与设备事件，快进与逐片推进逐项相同；GPIO 电平唤醒（之后变化 / 入睡时已满足 / 浮空不满足）、ULP 让运行停在入睡时刻、触摸 inert；
 *           引脚保持（保持期间写不进、深睡中只留保持的脚、唤醒后只留仍保持的脚）；关电期间同样快进（与逐片推进逐项相同，断电 60 s 与 1 s 的运行步数只差其间的定时器）；panic 之后的重启原因、esp_restart 是预期的重启；不接管深睡的端口（QEMU）对 z、b 回 [0]；关电结束睡眠并丢掉 RTC 段。
 *           esp-emu 上的 Coprocessor exception 不论调度器是否已启动都是固件 panic（1.1.0 起 CPENABLE 复位与硅片相同，引擎不再另作判定）；J 帧（GPIO 中断服务装不上）→ warnings driver 'gpio-isr'。
 *           浅睡（l / e 帧）：C3 只配定时时 l 回 [0]、e 帧在它的时刻结束记录、睡眠算进 sleptUs、快进窗口里按 SLEEP_BATCH 请求且不越过窗口终点、快进与逐片推进逐项相同且引脚不释放；
 *           S3（芯片）、C3 配了 GPIO / UART / Wi-Fi（唤醒源）、主机 PWM 还在跑（波形）时不回复、运行停在入睡时刻；唤醒落在快进窗口里如实停下；关电（power-off）与固件重启（restart）结束浅睡；QEMU 对 l 回 [0]。
 * [POS]: test/sim 的离线回归；手动时钟与假模拟器，不需要固件与工具链。固件级证据在 sleep.firmware.test.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createEmuPort } from '../../src/sim/engines/espemu.mjs';
import { createEspPort } from '../../src/sim/esp/port.mjs';
import { WAKE_KINDS } from '../../src/sim/esp/sleep.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { runPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const PER_US = 160;
const hex = (bytes) => Buffer.from(bytes).toString('hex');
const frame = (op, bytes = []) => `\x1e${op}${hex(bytes)}\n`;
const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return [...b]; };
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return [...b]; };
const mask = (pins) => pins.reduce((m, n) => m | (1n << BigInt(n)), 0n);
const CODES = { timer: 4, ext0: 2, ext1: 3, gpio: 7, touch: 5, ulp: 6 };

/* 与替身 deepSleepNow 同一布局的 z 帧（mayReturn：入口是 esp_deep_sleep_try*） */
function sleepFrame({ timerUs = null, sleepHeld = [], wakeHeld = [], sources = [], mayReturn = false }) {
  const all = [...(timerUs === null ? [] : [{ kind: 'timer' }]), ...sources];
  const body = [...u64(timerUs === null ? 0xffffffffffffffffn : timerUs), ...u64(mask(sleepHeld)), ...u64(mask(wakeHeld)), all.length];
  for (const s of all) body.push(WAKE_KINDS.indexOf(s.kind), CODES[s.kind], ...u64(mask(s.high ?? [])), ...u64(mask(s.low ?? [])), s.all ? 1 : 0);
  body.push(mayReturn ? 1 : 0);
  return frame('z', body);
}

/* 脚本化的模拟器：每次启动（上电或 restart）从 0 周期起，按 script(boot) 在给定周期吐出串口文字；记录执行过的周期、每次 run_until 的请求与主机写给固件的字节。
 * 原生睡眠（esp-emu 1.2.0 的 C3）：吐出 z 帧之后主机若回复（[0]），固件就真的入睡——之后不再执行指令、不再吐文字，RTC 定时器在回复那一刻 + 定时到点时请求复位（run_until 停在那一周期） */
/* gpioWake {pin, level}：模拟器自己判的电平唤醒（esp-emu 1.3.0 的 C3）——睡着时那只脚被置成该电平，模拟器在那一刻请求复位 */
function scriptedEsp(script, { gpioWake = null } = {}) {
  const log = { executed: 0, boots: 0, restarts: 0, written: [], requests: [] };
  let cycles = 0; let boot = -1; let restartAt = Infinity; let zTimerUs; let alarmAt = null;
  const fresh = () => { cycles = 0; boot++; log.boots++; zTimerUs = undefined; alarmAt = null; };
  const makeEmulator = () => {
    fresh();
    return {
      cycles_per_us: () => PER_US, num_harts: () => 1, cycles: () => cycles,
      run_until: (n) => {
        log.requests.push(n);
        if (alarmAt !== null) { cycles = Math.min(cycles + n, alarmAt); return ''; }
        const from = cycles; cycles += n; log.executed += n;
        const out = (script(boot) ?? []).filter((s) => s.at >= from && s.at < cycles).map((s) => (typeof s.out === 'function' ? s.out() : s.out)).join('');
        const z = /\x1ez([0-9a-f]{16})/.exec(out);
        if (z) { const t = Buffer.from(z[1], 'hex').readBigUInt64LE(0); zTimerUs = t === 0xffffffffffffffffn ? null : Number(t); }
        return out;
      },
      faulted: () => false, fault_report: () => '', needs_restart: () => cycles >= restartAt || (alarmAt !== null && cycles >= alarmAt),
      restart: () => { restartAt = Infinity; log.restarts++; fresh(); },
      wifi_tx_drain: () => null,
      uart_input: (b) => {
        log.written.push(Buffer.from(b).toString('latin1'));
        if (zTimerUs !== undefined) { alarmAt = zTimerUs === null ? Infinity : cycles + zTimerUs * PER_US; zTimerUs = undefined; }
      },
      gpio_set_input: (pin, level) => { if (alarmAt !== null && gpioWake && pin === gpioWake.pin && Boolean(level) === Boolean(gpioWake.level)) alarmAt = cycles; },
      set_wifi_auth: () => {}, flash_state: () => new Uint8Array(4), free: () => {},
    };
  };
  return { makeEmulator, log, restartAfter: (c) => { restartAt = c; } };
}

/* 主机写给固件的回复行（去掉标记与行尾）按顺序 */
const replies = (log) => log.written.join('').split('\n').filter(Boolean).map((l) => Buffer.from(l.replace('\x1e', ''), 'hex'));

/* 缺省芯片 S3：esp-emu 在 S3 上不能原生深睡（1.2.0 实测），所有唤醒源由主机接管；chip 'esp32c3' 时只配定时 / GPIO 唤醒、入口不返回的睡眠交给模拟器（原生睡眠） */
async function bench(script, circuit = { devices: [] }, { slices = false, chip = 'esp32s3', gpioWake = null, esp = scriptedEsp(script, { gpioWake }) } = {}) {
  const { port, free } = createEmuPort({ makeEmulator: esp.makeEmulator, emit: () => {}, chip, aliases: new Map() });
  /* slices：把 CPU 不执行（深睡、关电）这一事实藏起来，运行循环照旧按 3 ms 时间片逐片推进——与快进逐项对照用 */
  if (slices) port.executing = () => true;
  const events = [];
  const world = createWorld({ circuit: await loadCircuit(circuit), port, onEvent: (e) => events.push(e) });
  /* iterations：运行循环走了几步（每步调用一次 before），快进的工作量用它衡量，不比墙钟 */
  const loop = { iterations: 0 };
  const run = async (durationUs) => {
    port.powerOn();
    await runPort({ port, durationUs, before: () => { loop.iterations++; world.pump(); }, step: (us) => port.hw.step(us) });
    world.finish(); free();
  };
  return { port, world, events, esp, free, loop, run };
}

/* 一次启动：问唤醒（b）、进 setup（Z，复位原因）、上传一块 RTC（y）、入睡（z） */
const bootScript = (sleep, { rtc = [1, 0, 0, 0], reason = 1 } = {}) => [
  { at: 0, out: frame('b') },
  { at: 1600, out: frame('Z', [reason]) },
  { at: 16_000, out: frame('y', [...u32(0x50000000), ...rtc]) + sleep },
];

test('deep sleep (host-held, S3): a timer wake lands exactly on entry + timer, the CPU executes nothing while asleep, and the wake is a reset with the RTC block and the wake cause', async () => {
  const b = await bench((boot) => bootScript(sleepFrame({ timerUs: 2_000_000 }), { rtc: [boot + 1, 0, 0, 0], reason: boot ? 8 : 1 }));
  const t0 = performance.now();
  await b.run(5_000_000);
  const wallMs = performance.now() - t0;
  const { deepSleeps, sleptUs, awakeUs } = b.port.sleep.report();
  assert.equal(deepSleeps.length, 3);
  for (const s of deepSleeps.slice(0, 2)) assert.equal(s.toUs - s.fromUs, 2_000_000, 'woken exactly when the timer said');
  assert.deepEqual(deepSleeps[0].wake, { source: 'timer' });
  assert.equal(deepSleeps[2].toUs, null, 'still asleep when the run ended');
  assert.equal(sleptUs + awakeUs, 5_000_000);
  /* 睡着的 4.9 秒里模拟器一批也没跑：执行过的周期就是醒着的时间（每次启动跑到入睡那一批为止） */
  assert.ok(b.esp.log.executed / PER_US <= awakeUs + 25, `executed ${b.esp.log.executed / PER_US} us, awake ${awakeUs} us`);
  assert.ok(wallMs < 2000, `fast-forward took ${wallMs} ms of wall time`);
  assert.equal(b.esp.log.restarts, 2, 'each wake is one firmware reset (Flash kept), not a new emulator');
  assert.deepEqual(b.port.boot.report().restarts.map((r) => [r.cause, r.reason, r.idfReason, r.unexpected]), [['deep-sleep', 'deep-sleep', 'deep-sleep', false], ['deep-sleep', 'deep-sleep', 'deep-sleep', false]]);
  assert.deepEqual(b.events.filter((e) => e.kind === 'sleep-skip').map((e) => [e.us, e.data.fromUs, e.data.toUs, e.data.wake.source]), deepSleeps.slice(0, 2).map((s) => [s.toUs, s.fromUs, s.toUs, 'timer']));
});

test('deep sleep (host-held, S3): the wake boot is told it woke from deep sleep (b reply) and gets back the RTC memory uploaded before the sleep (j reply), once', async () => {
  const b = await bench((boot) => [
    { at: 0, out: frame('b') },
    ...(boot === 1 ? [{ at: 800, out: frame('j', [...u32(0x50000000), 4, 0]) }] : []),
    { at: 16_000, out: frame('y', [...u32(0x50000000), 0x2a, 0, 0, 0]) + sleepFrame({ timerUs: 1000 }) },
  ]);
  await b.run(40_000);
  const [cold, wake, rtc] = replies(b.esp.log);
  assert.deepEqual([...cold], [0, 1], 'power-on boot: not a wake, carries CAP_DIRECT_GPIO_INPUT');
  assert.equal(wake[0], 1); assert.equal(wake[1], CODES.timer); assert.equal(wake.length, 19); assert.equal(wake[18], 1);
  assert.deepEqual([...rtc], [0x2a, 0, 0, 0]);
});

/* 原生睡眠（esp-emu 1.2.0，C3，只配定时唤醒，入口不返回）：主机回 [0] 让固件真的入睡，模拟器请求复位的那一刻就是唤醒；唤醒事实与 RTC 内存在模拟的硬件里，主机不包装、不搬运 */
test('deep sleep (native, C3 timer only): the sleep request is answered with 0, the emulator\'s restart request is the wake, the wake boot is not a host wake and fetches no RTC block', async () => {
  const b = await bench((boot) => [
    { at: 0, out: frame('b') },
    { at: 1600, out: frame('Z', [boot ? 8 : 1]) },
    { at: 16_000, out: frame('y', [...u32(0x50000000), boot + 1, 0, 0, 0]) + sleepFrame({ timerUs: 2_000_000 }) },
  ], { devices: [] }, { chip: 'esp32c3' });
  const t0 = performance.now();
  await b.run(5_000_000);
  const wallMs = performance.now() - t0;
  const { deepSleeps, sleptUs, awakeUs } = b.port.sleep.report();
  assert.equal(deepSleeps.length, 3);
  for (const s of deepSleeps.slice(0, 2)) {
    assert.equal(s.toUs - s.fromUs, 2_000_000, 'the emulator\'s RTC alarm (here exact) decides the wake');
    assert.deepEqual([s.wake, s.native, s.fastForward], [{ source: 'timer' }, true, true]);
  }
  assert.deepEqual([deepSleeps[2].toUs, deepSleeps[2].native], [null, true]);
  assert.equal(sleptUs + awakeUs, 5_000_000);
  /* 每次启动：b（不是主机唤醒，附能力字节）、z（交给模拟器）各回一次；没有 j 回复 */
  assert.deepEqual(replies(b.esp.log).map((r) => [...r]), [[0, 1], [0], [0, 1], [0], [0, 1], [0]]);
  assert.ok(b.esp.log.executed / PER_US <= awakeUs + 25, `executed ${b.esp.log.executed / PER_US} us while ${awakeUs} us awake`);
  /* 睡眠中的请求按 SLEEP_BATCH（4e6 周期）网格走：两次 2 s 的睡眠 + 最后 0.97 s，加上醒着的 25 µs 一批 */
  const big = b.esp.log.requests.filter((n) => n > 4000);
  assert.ok(big.every((n) => n <= 4_000_000) && big.length <= Math.ceil(sleptUs * PER_US / 4_000_000) + 6, `${big.length} sleep requests`);
  assert.ok(wallMs < 2000, `native sleep took ${wallMs} ms of wall time`);
  assert.equal(b.esp.log.restarts, 2);
  assert.deepEqual(b.port.boot.report().restarts.map((r) => [r.cause, r.reason, r.idfReason, r.unexpected, r.wake]), new Array(2).fill(['deep-sleep', 'deep-sleep', 'deep-sleep', false, { source: 'timer' }]));
  assert.deepEqual(b.events.filter((e) => e.kind === 'deep-sleep').map((e) => e.data.native), [true, true, true]);
});

test('deep sleep (C3): an esp_deep_sleep_try* entry keeps the host-held sleep (the firmware goes on if the sleep is refused, which a sleep the emulator does itself cannot report)', async () => {
  for (const frameArgs of [{ timerUs: 2_000_000, mayReturn: true }, { timerUs: 2_000_000, sources: [{ kind: 'gpio', high: [2] }], mayReturn: true }]) {
    const b = await bench((boot) => [{ at: 0, out: frame('b') }, ...(boot ? [] : [{ at: 16_000, out: frame('y', [...u32(0x50000000), 0x2a, 0, 0, 0]) + sleepFrame(frameArgs) }]),
      ...(boot === 1 ? [{ at: 800, out: frame('j', [...u32(0x50000000), 4, 0]) }] : [])], { devices: [] }, { chip: 'esp32c3' });
    await b.run(3_000_000);
    const [s] = b.port.sleep.report().deepSleeps;
    assert.deepEqual([s.native, s.toUs - s.fromUs, s.wake], [false, 2_000_000, { source: 'timer' }], JSON.stringify(frameArgs));
    const [cold, wake, rtc] = replies(b.esp.log);
    assert.deepEqual([[...cold], wake[0], wake[1], wake[18], [...rtc]], [[0, 1], 1, CODES.timer, 1, [0x2a, 0, 0, 0]], 'no reply to z; the wake boot is a host wake and gets the RTC block back');
  }
});

/* esp-emu 1.3.0 起 C3 的 GPIO 唤醒也是模拟器自己的（espressif/esp-emulator#75）：配了 GPIO 唤醒的深睡回 [0]，主机不另排唤醒；
 * 模拟器在输入生效的那一批里请求复位，记录的唤醒源是此刻满足电平的那个源与脚；电平没满足、定时到点请求复位的是定时唤醒 */
test('deep sleep (native, C3 GPIO wake): the emulator wakes the chip at the button press; the record names the gpio source and pin, and a sleep the button never meets wakes on the timer', async () => {
  const circuit = (pressAt) => ({
    devices: [{ id: 'btn', type: 'button', pins: { pin: 'GPIO2' }, to: 'vcc', pull: 'down' }],
    stimuli: pressAt === null ? [] : [{ at: pressAt, device: 'btn', action: 'hold', ms: 100 }],
  });
  for (const [pressAt, want] of [['700ms', { us: 700_000, wake: { source: 'gpio', pins: ['GPIO2'] } }], [null, { us: 2_000_000, wake: { source: 'timer' } }]]) {
    const b = await bench((boot) => (boot ? [] : [{ at: 0, out: frame('b') }, { at: 16_000, out: sleepFrame({ timerUs: 2_000_000, sources: [{ kind: 'gpio', high: [2] }] }) }]),
      circuit(pressAt), { chip: 'esp32c3', gpioWake: { pin: 2, level: 1 } });
    await b.run(3_000_000);
    const [s] = b.port.sleep.report().deepSleeps;
    assert.equal(s.native, true);
    /* 按键唤醒落在按下那一刻（同一批里），定时唤醒落在 入睡 + 定时 */
    if (want.wake.source === 'gpio') assert.ok(s.toUs >= want.us && s.toUs <= want.us + 25, `woke at ${s.toUs} us for a press at ${want.us} us`);
    else assert.equal(s.toUs - s.fromUs, want.us);
    assert.deepEqual(s.wake, want.wake);
    assert.deepEqual([...replies(b.esp.log)[1]], [0], 'the sleep request is answered with 0: the emulator sleeps');
    assert.equal(b.esp.log.restarts, 1);
  }
});

test('deep sleep (native, C3): stimuli, window checks, probes and device events inside the sleep are identical with fast-forward and with slice-by-slice stepping', async () => {
  const circuit = {
    devices: [{ id: 'btn', type: 'button', pins: { pin: 'GPIO3' }, to: 'vcc', pull: 'down' }, { id: 'led', type: 'led', pins: { pin: 'GPIO5' } }],
    stimuli: [{ at: '500ms', device: 'btn', action: 'hold', ms: 200 }, { at: '1200ms', device: 'led', power: false }, { at: '1300ms', device: 'led', power: true }],
    expect: [
      { pin: 'GPIO3', path: 'level', from: '520ms', to: '690ms', mode: 'always', every: '10ms', equals: 1 },
      { device: 'btn', path: 'presses', at: '1s', equals: 1 },
    ],
    probes: [{ pin: 'GPIO6', path: 'level', from: 0, to: '2500ms', every: '100ms' }, { device: 'led', path: 'on', from: 0, to: '2500ms', every: '250ms' }],
  };
  const script = (boot) => (boot ? [] : [
    { at: 0, out: frame('b') },
    { at: 800, out: frame('P', [6, 3]) + frame('L', [6, 1]) },
    { at: 16_000, out: sleepFrame({ timerUs: 2_000_000 }) },
  ]);
  const runs = [];
  for (const slices of [false, true]) {
    const b = await bench(script, circuit, { slices, chip: 'esp32c3' });
    await b.run(3_000_000);
    runs.push({ checks: b.world.checks(), probes: b.world.probes(), devices: b.world.report(), events: b.events, sleep: b.port.sleep.report(), boot: b.port.boot.report() });
  }
  const [fast, sliced] = runs;
  assert.deepEqual(fast, sliced);
  assert.deepEqual(fast.checks.map((c) => c.ok), [true, true], JSON.stringify(fast.checks));
  assert.deepEqual(fast.sleep.deepSleeps.map((s) => [s.native, s.toUs - s.fromUs, s.wake?.source]), [[true, 2_000_000, 'timer']]);
  assert.ok(fast.probes[0].values.filter((v) => v.us >= 100_000 && v.us < 2_000_000).every((v) => v.value === null), 'GPIO6 is released while asleep');
});

test('deep sleep (native, C3): a panic on the way into the sleep is a firmware restart (wake source panic), not a wake', async () => {
  const panic = frame('!', [0, ...u32(0x42001234), 1, ...Buffer.from('abort() was called')]);
  /* 入睡路径上 abort：替身的 ! 帧紧跟着 z 帧到，模拟器随后请求复位 */
  const esp = scriptedEsp((n) => (n === 0 ? [{ at: 0, out: frame('b') }, { at: 1600, out: frame('Z', [1]) }, { at: 16_000, out: sleepFrame({ timerUs: 10_000_000 }) + panic }] : [{ at: 1600, out: frame('Z', [4]) }]));
  const { port, free } = createEmuPort({ makeEmulator: esp.makeEmulator, emit: () => {}, chip: 'esp32c3', aliases: new Map() });
  createWorld({ circuit: await loadCircuit({ devices: [] }), port, onEvent: () => {} });
  port.powerOn();
  port.hw.step(150);
  assert.equal(port.sleep.native, true);
  esp.restartAfter(0); port.hw.step(300);
  free();
  const [s] = port.sleep.report().deepSleeps;
  assert.deepEqual([s.native, s.wake], [true, { source: 'panic' }]);
  assert.deepEqual(port.boot.report().restarts.map((r) => [r.cause, r.reason, r.panic?.reason]), [['firmware', 'panic', 'abort() was called']]);
});

/* 睡眠中到期的一切（刺激、设备定时器、时间窗采样、探针、设备事件）：快进与逐片推进逐项相同 */
test('deep sleep: stimuli, window checks, probes and device events that fall inside the sleep are identical with fast-forward and with slice-by-slice stepping', async () => {
  const circuit = {
    devices: [{ id: 'btn', type: 'button', pins: { pin: 'GPIO3' }, to: 'vcc', pull: 'down' }, { id: 'led', type: 'led', pins: { pin: 'GPIO5' } }],
    stimuli: [{ at: '500ms', device: 'btn', action: 'hold', ms: 200 }, { at: '1200ms', device: 'led', power: false }, { at: '1300ms', device: 'led', power: true }],
    expect: [
      { pin: 'GPIO3', path: 'level', from: '520ms', to: '690ms', mode: 'always', every: '10ms', equals: 1 },
      { pin: 'GPIO5', path: 'level', from: '100ms', to: '1900ms', mode: 'always', every: '50ms', equals: 1 },
      { device: 'btn', path: 'presses', at: '1s', equals: 1 },
    ],
    probes: [{ pin: 'GPIO6', path: 'level', from: 0, to: '2500ms', every: '100ms' }, { device: 'led', path: 'on', from: 0, to: '2500ms', every: '250ms' }],
  };
  /* 上电后 GPIO5、GPIO6 输出高，GPIO5 被保持（深睡中与唤醒后都保持），GPIO6 不保持；睡 2 s */
  const script = (boot) => (boot ? [] : [
    { at: 0, out: frame('b') },
    { at: 800, out: frame('P', [5, 3]) + frame('L', [5, 1]) + frame('P', [6, 3]) + frame('L', [6, 1]) + frame('k', [5, 1]) },
    { at: 16_000, out: sleepFrame({ timerUs: 2_000_000, sleepHeld: [5], wakeHeld: [5] }) },
  ]);
  const runs = [];
  for (const slices of [false, true]) {
    const b = await bench(script, circuit, { slices });
    await b.run(3_000_000);
    runs.push({ checks: b.world.checks(), probes: b.world.probes(), devices: b.world.report(), events: b.events, sleep: b.port.sleep.report(), boot: b.port.boot.report() });
  }
  const [fast, sliced] = runs;
  assert.deepEqual(fast, sliced);
  assert.deepEqual(fast.checks.map((c) => c.ok), [true, true, true], JSON.stringify(fast.checks));
  /* GPIO6 入睡后高阻（null），醒来复位后没人再驱动它 */
  const gpio6 = fast.probes[0].values;
  assert.equal(gpio6.find((s) => s.us === 0).value, null);
  assert.ok(gpio6.filter((s) => s.us >= 100_000).every((s) => s.value === null));
  assert.equal(fast.devices.btn.state.presses, 1);
});

test('deep sleep: a GPIO wake fires at the edge that meets it, with the wake cause and the pin mask; a floating pin never meets a level', async () => {
  const circuit = {
    devices: [{ id: 'btn', type: 'button', pins: { pin: 'GPIO2' }, to: 'vcc', pull: 'down' }],
    stimuli: [{ at: '3s', device: 'btn', action: 'hold', ms: 100 }],
  };
  const b = await bench((boot) => (boot ? [{ at: 0, out: frame('b') }] : [
    { at: 0, out: frame('b') },
    { at: 16_000, out: sleepFrame({ timerUs: 10_000_000, sources: [{ kind: 'gpio', high: [2], low: [4] }] }) },
  ]), circuit);
  await b.run(5_000_000);
  const [first] = b.port.sleep.report().deepSleeps;
  assert.equal(first.toUs, 3_000_000, 'woken by the press, not by the 10 s timer');
  assert.deepEqual(first.wake, { source: 'gpio', pins: ['GPIO2'] });
  const wake = replies(b.esp.log)[1];
  assert.deepEqual([wake[0], wake[1]], [1, CODES.gpio]);
  assert.equal(wake.readBigUInt64LE(10), 1n << 2n, 'esp_sleep_get_gpio_wakeup_status bit');
  assert.equal(b.port.sleep.report().deepSleeps.length, 1);
});

/* 合并后的运行循环只有一个时钟：醒着时每批只跑到下一个截止（定时器、探针、运行终点），睡着时直接走到下一个定时器。
 * 刺激在睡眠中把唤醒拉到 3 s，唤醒后 10 µs 的探针与 30 µs 的终点都不能被一整批（4000 周期 = 25 µs）越过：执行过的周期恰好等于醒着的时间 */
test('deep sleep: after a stimulus wake the CPU runs only up to the next deadline, so executed cycles equal awake time exactly', async () => {
  const circuit = {
    devices: [{ id: 'btn', type: 'button', pins: { pin: 'GPIO2' }, to: 'vcc', pull: 'down' }],
    stimuli: [{ at: '3s', device: 'btn', action: 'hold', ms: 100 }],
    probes: [{ pin: 'GPIO2', path: 'level', at: 3000.01 }],
  };
  const b = await bench((boot) => (boot ? [] : [
    { at: 16_000, out: sleepFrame({ timerUs: 10_000_000, sources: [{ kind: 'gpio', high: [2] }] }) },
  ]), circuit);
  await b.run(3_000_030);
  const { deepSleeps, sleptUs, awakeUs } = b.port.sleep.report();
  assert.equal(deepSleeps[0].toUs, 3_000_000, 'the stimulus pulled the wake in from the 10 s timer');
  assert.equal(sleptUs + awakeUs, 3_000_030);
  assert.equal(b.esp.log.executed, Math.round(awakeUs * PER_US), 'no batch ran past a deadline, before the sleep or after the wake');
  assert.equal(b.world.probes()[0].values[0].value, 1);
});

test('deep sleep: a level that is already met when the firmware goes to sleep wakes it at once (as on silicon)', async () => {
  const circuit = { devices: [{ id: 'btn', type: 'button', pins: { pin: 'GPIO1' }, pull: 'up' }] };
  const b = await bench((boot) => (boot ? [] : [{ at: 16_000, out: sleepFrame({ timerUs: 10_000_000, sources: [{ kind: 'gpio', high: [1] }] }) }]), circuit);
  await b.run(1_000_000);
  const [s] = b.port.sleep.report().deepSleeps;
  assert.equal(s.toUs, s.fromUs);
  assert.deepEqual(s.wake, { source: 'gpio', pins: ['GPIO1'] });
});

test('deep sleep: an armed ULP wake cannot be modelled, so the run stops at the sleep instead of guessing; checks after it are not reached', async () => {
  const b = await bench(() => [{ at: 16_000, out: sleepFrame({ timerUs: 1_000_000, sources: [{ kind: 'ulp' }] }) }], { devices: [], expect: [{ pin: 'GPIO5', path: 'level', at: '2s', equals: null }] });
  await b.run(5_000_000);
  assert.equal(b.port.stopped.stoppedBy, 'deep-sleep-unmodelled-wake');
  const [s] = b.port.sleep.report().deepSleeps;
  assert.equal(s.fastForward, false);
  assert.deepEqual(s.sources.map((x) => x.source), ['timer', 'ulp']);
  assert.equal(s.sources[1].modelled, false);
  assert.equal(b.world.checks()[0].code, 'CHECK_NOT_REACHED');
});

test('deep sleep: touch wake is inert (no device can touch a pad), so the timer wake still applies', async () => {
  const b = await bench((boot) => (boot ? [] : [{ at: 16_000, out: sleepFrame({ timerUs: 1_000_000, sources: [{ kind: 'touch' }] }) }]));
  await b.run(2_000_000);
  const [s] = b.port.sleep.report().deepSleeps;
  assert.deepEqual(s.wake, { source: 'timer' });
  assert.deepEqual(s.sources[1], { source: 'touch', inert: true });
});

test('pin hold: writes do not reach a held pin; in deep sleep only sleep-held pins keep their level; after the wake only wake-held pins stay latched', async () => {
  const b = await bench((boot) => (boot ? [{ at: 1600, out: frame('P', [5, 3]) + frame('L', [5, 0]) }, { at: 12_000, out: frame('k', [5, 0]) }] : [
    { at: 800, out: frame('P', [5, 3]) + frame('L', [5, 1]) + frame('P', [6, 3]) + frame('L', [6, 1]) + frame('P', [7, 3]) + frame('L', [7, 1]) },
    { at: 1600, out: frame('k', [5, 1]) + frame('k', [7, 1]) + frame('L', [5, 0]) },
    { at: 16_000, out: sleepFrame({ timerUs: 1_000_000, sleepHeld: [5, 7], wakeHeld: [5] }) },
  ]));
  const levels = [];
  b.port.at(50, () => levels.push(['awake', b.port.level('GPIO5'), b.port.level('GPIO6'), b.port.level('GPIO7')]));
  b.port.at(500_000, () => levels.push(['asleep', b.port.level('GPIO5'), b.port.level('GPIO6'), b.port.level('GPIO7')]));
  /* 入睡在第 5 批末（125 us），唤醒在 1 000 125 us；新启动的第一批（+25 us）写低 GPIO5，第四批（+75 us）才解除保持 */
  b.port.at(1_000_175, () => levels.push(['woken', b.port.level('GPIO5'), b.port.level('GPIO6'), b.port.level('GPIO7')]));
  await b.run(1_200_000);
  assert.deepEqual(levels, [
    ['awake', 1, 1, 1],           // the low write to GPIO5 came after its hold: not applied
    ['asleep', 1, null, 1],       // GPIO6 is not held: released; GPIO5 and GPIO7 are sleep-held
    ['woken', 1, null, null],     // GPIO7 was held only through the sleep; GPIO5 stays latched after the wake reset, the new boot's low write does not reach it
  ]);
  assert.equal(b.port.level('GPIO5'), 0, 'gpio_hold_dis applies the configuration written while it was held');
});

test('restarts: a panic before a firmware reset makes the restart reason panic (with its text); esp_restart is an expected restart', async () => {
  const panic = Buffer.concat([Buffer.from([0, ...u32(0x42001234), 1]), Buffer.from('Interrupt wdt timeout on CPU0')]);
  let boot = 0;
  const esp = scriptedEsp((n) => { boot = n; return n === 0 ? [{ at: 1600, out: frame('Z', [1]) }, { at: 8000, out: `\x1e!${hex(panic)}\n` }] : [{ at: 1600, out: frame('Z', [3]) }]; });
  const { port, free } = createEmuPort({ makeEmulator: esp.makeEmulator, emit: () => {}, chip: 'esp32c3', aliases: new Map() });
  const events = [];
  createWorld({ circuit: await loadCircuit({ devices: [] }), port, onEvent: (e) => events.push(e) });
  port.powerOn();
  esp.restartAfter(9000); port.hw.step(1000);
  assert.equal(boot, 1);
  esp.restartAfter(4000); port.hw.step(1100);
  free();
  const { restarts, panics } = port.boot.report();
  assert.deepEqual(panics, [{ at: 0.1, start: 1, core: 0, pc: '0x42001234', schedulerStarted: true, reason: 'Interrupt wdt timeout on CPU0' }]);
  assert.deepEqual(restarts.map((r) => [r.start, r.cause, r.reason, r.idfReason, r.unexpected, r.panic?.reason ?? null]), [
    [2, 'firmware', 'panic', 'sw', true, 'Interrupt wdt timeout on CPU0'],
    [3, 'firmware', 'sw', 'sw', false, null],
  ]);
  assert.deepEqual(events.filter((e) => e.kind === 'firmware-restart').map((e) => [e.data.start, e.data.reason]), [[2, 'panic'], [3, 'unknown']]);
  assert.deepEqual(port.runWarnings().map((w) => w.driver), ['restart']);
});

/* esp-emu 1.1.0 起 Xtensa 的 CPENABLE 复位成 0xFF，与硅片相同（espressif/esp-emulator#60；1.0.0 复位成 0，那时引擎把调度器启动前的 Coprocessor exception 当模拟器缺口拒绝）。
 * 现在任何 panic 都是固件自己的：调度器启动前后的 Coprocessor exception 一样记成 panic 与重启，引擎不再按原因或调度器状态另作判定 */
test('esp-emu: a Coprocessor exception is a firmware panic whether or not the scheduler had started; the engine no longer refuses the run', async () => {
  const panicFrame = (started) => frame('!', [0, ...u32(0x42002a9c), started, ...Buffer.from('Coprocessor exception')]);
  for (const started of [0, 1]) {
    const esp = scriptedEsp((n) => (n === 0 ? [{ at: 1600, out: frame('Z', [1]) }, { at: 8000, out: panicFrame(started) }] : []));
    const b = createEmuPort({ makeEmulator: esp.makeEmulator, emit: () => {}, chip: 'esp32s3', aliases: new Map() });
    createWorld({ circuit: await loadCircuit({ devices: [] }), port: b.port, onEvent: () => {} });
    b.port.powerOn();
    esp.restartAfter(9000); b.port.hw.step(1000);
    b.free();
    const { panics, restarts } = b.port.boot.report();
    assert.deepEqual(panics.map((p) => [p.pc, p.schedulerStarted, p.reason]), [['0x42002a9c', started === 1, 'Coprocessor exception']]);
    assert.deepEqual(restarts.map((r) => [r.reason, r.panic?.reason]), [['panic', 'Coprocessor exception']]);
  }
});

/* 替身的 J 帧：GPIO 中断服务没装上；调度器启动前装不上时 warnings 说明这是双核芯片的真实行为（实物同样失败），装上过（INVALID_STATE 不报）不产生帧 */
test('a GPIO interrupt service that failed to install (J frame) becomes a gpio-isr warning that explains the pre-scheduler case', () => {
  const hw = { nowUs: () => 10_900, input: () => {}, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const { port, hostlink } = createEspPort({ engine: 'fake', chip: 'esp32s3', hw, write: () => {}, onConsole: () => {} });
  port.powered = true;
  assert.deepEqual(port.runWarnings().filter((w) => w.driver === 'gpio-isr'), []);
  hostlink.feed(frame('J', [...u32(0x105), 0]));
  const [w] = port.runWarnings().filter((x) => x.driver === 'gpio-isr');
  assert.deepEqual(w.symbols, ['gpio_install_isr_service']);
  assert.match(w.message, /failed to install 1 time\(s\), the first at 10\.9 ms \(ESP_ERR_NOT_FOUND\): attachInterrupt\(\) attached nothing/);
  assert.match(w.message, /before the FreeRTOS scheduler started .*real hardware fails the same way; attach interrupts in setup\(\)/);

  const { port: later, hostlink: laterLink } = createEspPort({ engine: 'fake', chip: 'esp32s3', hw, write: () => {}, onConsole: () => {} });
  later.powered = true;
  laterLink.feed(frame('J', [...u32(0x101), 1]));
  const [w2] = later.runWarnings().filter((x) => x.driver === 'gpio-isr');
  assert.match(w2.message, /\(ESP_ERR_NO_MEM\): attachInterrupt\(\) attached nothing and the firmware gets no pin interrupts from that call$/);
});

test('a port that does not take over deep sleep (QEMU) answers the sleep request and the wake question with 0, so the shim falls back to ESP-IDF', () => {
  const written = [];
  const hw = { nowUs: () => 0, input: () => {}, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const { port, hostlink } = createEspPort({ engine: 'fake-qemu', chip: 'esp32', hw, write: (b) => written.push(Buffer.from(b).toString()), onConsole: () => {} });
  port.powered = true;
  hostlink.feed(frame('b') + sleepFrame({ timerUs: 1000 }));
  assert.deepEqual(written, ['\x1e0000\n', '\x1e00\n']);
});

test('b-frame capability flags: fast-80 sets CAP_DIRECT_GPIO_INPUT|CAP_FAST_CLOCK_80MHZ on ESP32/S3/C3 (both cold boot and wake), native/other chips set only CAP_DIRECT_GPIO_INPUT', async () => {
  for (const [chip, clockProfile, wantCaps] of [
    ['esp32s3', 'fast-80', 3],
    ['esp32c3', 'fast-80', 3],
    ['esp32', 'fast-80', 3],
    ['esp32s3', 'native', 1],
    ['esp32c6', 'fast-80', 1],
  ]) {
    const esp = scriptedEsp((boot) => [
      { at: 0, out: frame('b') },
      ...(boot === 0 ? [{ at: 16_000, out: sleepFrame({ timerUs: 1000, mayReturn: true }) }] : []),
    ]);
    const { port, free } = createEmuPort({ makeEmulator: esp.makeEmulator, emit: () => {}, chip, aliases: new Map(), clockProfile });
    createWorld({ circuit: await loadCircuit({ devices: [] }), port });
    port.powerOn();
    await runPort({ port, durationUs: 40_000, step: (us) => port.hw.step(us) });
    free();
    const [cold, wake] = replies(esp.log);
    assert.deepEqual([...cold], [0, wantCaps], `${chip} ${clockProfile} cold boot`);
    assert.equal(wake[0], 1, `${chip} ${clockProfile} wake flag`);
    assert.equal(wake.length, 19, `${chip} ${clockProfile} wake length`);
    assert.equal(wake[18], wantCaps, `${chip} ${clockProfile} wake caps`);
  }
});

test('deep sleep: power-off ends the sleep (wake source power-off) and drops the RTC memory', async () => {
  const b = await bench((boot) => [{ at: 0, out: frame('b') }, ...(boot ? [] : [{ at: 16_000, out: frame('y', [...u32(0x50000000), 7, 0, 0, 0]) + sleepFrame({ timerUs: 5_000_000 }) }])], { devices: [], stimuli: [{ at: '1s', power: false }, { at: '1100ms', power: true }] });
  await b.run(2_000_000);
  const [s] = b.port.sleep.report().deepSleeps;
  assert.deepEqual([s.toUs, s.wake], [1_000_000, { source: 'power-off' }]);
  assert.deepEqual([...replies(b.esp.log).at(-1)], [0, 1], 'the cold boot after power-on is not a wake');
  assert.equal(b.port.boot.report().restarts.length, 0, 'power cycles are starts, not restarts');
});

/* 关电期间 CPU 同样不执行：运行循环直接走到下一个定时器（刺激、设备定时器、采样点、再上电），不按 3 ms 时间片空转。
 * 时钟验收的 power-cycle 断电 60 s 曾要空转约 2 万片 */
const powerCircuit = (offMs) => ({
  devices: [
    { id: 'led', type: 'led', pins: { pin: 'GPIO5' } },
    { id: 'rtc', type: 'ds3231', pins: { sda: 'GPIO8', scl: 'GPIO9' }, power: 'external' },
  ],
  stimuli: [{ at: '100ms', power: false }, { at: `${100 + offMs}ms`, power: true }],
  expect: [
    { pin: 'GPIO5', path: 'level', from: '120ms', to: `${90 + offMs}ms`, mode: 'always', every: '250ms', equals: null },
    { device: 'rtc', path: 'seconds', at: `${200 + offMs}ms`, equals: Math.floor((200 + offMs) / 1000) % 60 },
    { device: 'rtc', path: 'minutes', at: `${200 + offMs}ms`, equals: Math.floor((200 + offMs) / 60_000) },
  ],
  probes: [{ device: 'led', path: 'on', from: 0, to: `${300 + offMs}ms`, every: '500ms' }, { device: 'rtc', path: 'seconds', at: `${150 + offMs}ms` }],
});
/* 每次启动都把 GPIO5 设成输出并拉高 */
const ledScript = () => [{ at: 800, out: frame('P', [5, 3]) + frame('L', [5, 1]) }];

test('power-off: stimuli, window checks, probes, device timers and events inside a power cut are identical with fast-forward and with slice-by-slice stepping', async () => {
  const runs = [];
  for (const slices of [false, true]) {
    const b = await bench(ledScript, powerCircuit(5000), { slices });
    await b.run(5_400_000);
    runs.push({ checks: b.world.checks(), probes: b.world.probes(), devices: b.world.report(), events: b.events, boot: b.port.boot.report(), timeline: b.port.timeline, iterations: b.loop.iterations });
  }
  const [fast, sliced] = runs.map(({ iterations, ...rest }) => rest);
  assert.deepEqual(fast, sliced);
  assert.deepEqual(fast.checks.map((c) => c.ok), [true, true, true], JSON.stringify(fast.checks));
  assert.deepEqual(fast.events.filter((e) => e.kind === 'power').map((e) => [e.us, e.data.on]), [[100_000, false], [5_100_000, true]]);
  assert.ok(runs[0].iterations * 5 < runs[1].iterations, `fast-forward ${runs[0].iterations} steps, slices ${runs[1].iterations} steps`);
});

test('power-off: a 60 s power cut costs about as many loop steps as a 1 s cut (only the timers inside it are visited)', async () => {
  const steps = [];
  for (const offMs of [1000, 60_000]) {
    const b = await bench(ledScript, powerCircuit(offMs));
    await b.run((400 + offMs) * 1000);
    assert.deepEqual(b.world.checks().map((c) => c.ok), [true, true, true], JSON.stringify(b.world.checks()));
    steps.push(b.loop.iterations);
  }
  const [short, long] = steps;
  console.log(`power-cut loop steps: 1 s ${short}, 60 s ${long}`);
  /* 断电时唯一的定时器是外部供电的 DS3231 每秒的走时、每 250 ms 的窗内采样与每 500 ms 的探针：多出的 59 s 只加这些步，不再加 2 万片 */
  const perSecond = 1 + 4 + 2;
  assert.ok(long - short <= 59 * perSecond + 4, `1 s cut: ${short} steps, 60 s cut: ${long} steps`);
});

/* 按墙钟配速时虚拟时间跟着墙钟走，快进省不下墙钟；运行中注入（宿主重新上电）要在下一片边界生效，不能被一步跳到运行终点推迟 */
test('power-off under realtime pacing still advances slice by slice, so a live power-on lands when it is sent, not at the end of the run', async () => {
  const b = await bench(ledScript, { devices: [{ id: 'led', type: 'led', pins: { pin: 'GPIO5' } }], stimuli: [{ at: '10ms', power: false }] });
  b.port.powerOn();
  /* 注入时刻记仿真时钟：宿主多忙都不影响这个关系——生效点至多晚一片（3 ms），而不是被推到 400 ms 的运行终点 */
  let sentAtUs = null;
  const sent = setTimeout(() => { sentAtUs = b.port.nowUs(); b.world.send({ power: true }); }, 60);
  await runPort({ port: b.port, durationUs: 400_000, realtime: true, before: () => b.world.pump(), step: (us) => b.port.hw.step(us) });
  clearTimeout(sent);
  b.world.finish(); b.free();
  const on = b.events.filter((e) => e.kind === 'power' && e.data.on);
  assert.equal(on.length, 1);
  assert.ok(on[0].us - sentAtUs <= 3000, `live power-on sent at ${sentAtUs} µs, applied at ${on[0].us} µs`);
});

/* ================================================================== *
 *  浅睡（HOST_CONTRACT §18.5）：替身在 esp_light_sleep_start 入口发 l 帧、返回后发 e 帧；能如实仿真时主机回 [0]，模拟器自己睡、自己叫醒
 * ================================================================== */

/* 与替身 __wrap_esp_light_sleep_start 同一布局的 l 帧 */
function lightFrame({ timerUs = null, sources = [] }) {
  const all = [...(timerUs === null ? [] : [{ kind: 'timer' }]), ...sources];
  const body = [...u64(timerUs === null ? 0xffffffffffffffffn : timerUs), all.length];
  for (const s of all) body.push(WAKE_KINDS.indexOf(s.kind), CODES[s.kind] ?? 0, ...u64(mask(s.high ?? [])), ...u64(mask(s.low ?? [])), 0);
  return frame('l', body);
}
const lightReturn = (result = 0, kind = 'timer') => frame('e', [...u32(result >>> 0), kind === null ? 0xff : WAKE_KINDS.indexOf(kind)]);

/* 脚本化的浅睡固件：启动后 16000 周期发 l 帧；主机回复（[0]）之后模拟器让它睡到 回复那一刻 + 定时 + lateUs（RTC 的偏差），醒来在那一周期发 e 帧，
 * 同一次请求剩下的周期照常执行（真模拟器不在浅睡唤醒处停下 run_until）；再过 16000 周期发下一个 l 帧。before(boot) 给每次启动开头另吐的帧（PWM 等） */
function lightEsp(timers, { lateUs = 0, sources = [], before = () => '' } = {}) {
  const log = { executed: 0, boots: 0, restarts: 0, written: [], requests: [] };
  let cycles = 0; let next = 16_000; let k = 0; let wakeAt = null; let waiting = false; let restartAt = Infinity; let preface = '';
  const fresh = () => { cycles = 0; next = 16_000; wakeAt = null; waiting = false; preface = before(log.boots); log.boots++; };
  const awake = (from, to) => {
    let out = '';
    if (preface && from === 0) { out += preface; preface = ''; }
    if (!waiting && wakeAt === null && next !== null && next >= from && next < to && k < timers.length) { out += lightFrame({ timerUs: timers[k], sources }); waiting = true; next = null; }
    log.executed += to - from;
    return out;
  };
  const makeEmulator = () => {
    fresh();
    return {
      cycles_per_us: () => PER_US, num_harts: () => 1, cycles: () => cycles,
      run_until: (n) => {
        log.requests.push(n);
        const from = cycles; const to = cycles + n; cycles = to;
        if (wakeAt === null) return awake(from, to);
        if (wakeAt >= to) return '';
        const at = wakeAt; wakeAt = null; next = at + 16_000;
        return lightReturn() + awake(at, to);
      },
      faulted: () => false, fault_report: () => '', needs_restart: () => cycles >= restartAt,
      restart: () => { restartAt = Infinity; log.restarts++; fresh(); },
      wifi_tx_drain: () => null,
      uart_input: (b) => {
        log.written.push(Buffer.from(b).toString('latin1'));
        if (waiting) { waiting = false; wakeAt = cycles + Math.round((timers[k] + lateUs) * PER_US); k++; }
      },
      gpio_set_input: () => {}, set_wifi_auth: () => {}, flash_state: () => new Uint8Array(4), free: () => {},
    };
  };
  return { makeEmulator, log, restartAfter: (c) => { restartAt = c; } };
}

test('light sleep (native, C3 timer only): the request is answered with 0, the return closes the record at its instant, slept time is counted as sleep, and the emulator is driven in SLEEP_BATCH requests up to the fast-forward window end', async () => {
  const esp = lightEsp([2_000_000, 500_000, 10_000]);
  const b = await bench(null, { devices: [] }, { chip: 'esp32c3', esp });
  const t0 = performance.now();
  await b.run(3_000_000);
  const wallMs = performance.now() - t0;
  const { lightSleeps, deepSleeps, sleptUs, awakeUs } = b.port.sleep.report();
  assert.deepEqual(deepSleeps, []);
  assert.equal(lightSleeps.length, 3);
  for (const [i, timer] of [2_000_000, 500_000, 10_000].entries()) {
    const s = lightSleeps[i];
    /* 回复在 l 帧那一批之后的网格点写回，模拟器从那一刻起睡：记录从 l 帧到 e 帧，长出不超过一批（25 µs） */
    assert.ok(s.toUs - s.fromUs >= timer && s.toUs - s.fromUs <= timer + 25, `sleep ${i}: ${s.toUs - s.fromUs} us for a ${timer} us timer`);
    assert.deepEqual([s.wake, s.result, s.native, s.fastForward, s.timerUs, s.sources], [{ source: 'timer' }, 0, true, true, timer, [{ source: 'timer', modelled: true }]]);
  }
  assert.equal(sleptUs + awakeUs, 3_000_000);
  assert.ok(awakeUs < 3_000_000 - 2_510_000, `slept time is not counted as awake: ${awakeUs} us`);
  assert.deepEqual(replies(esp.log).map((r) => [...r]), [[0], [0], [0]], 'one [0] per sleep request; nothing else is written to the firmware');
  /* 快进窗口（到 入睡 + 定时 − (定时/1000 + 10 ms)）里每次请求最多 SLEEP_BATCH，且不越过窗口终点；窗口之后（含醒着的部分）回到 4000 周期一批 */
  const big = esp.log.requests.filter((n) => n > 4000);
  assert.ok(big.length > 0 && big.every((n) => n <= 4_000_000), `${big.length} sleep requests`);
  const bigCycles = big.reduce((a, n) => a + n, 0);
  assert.ok(bigCycles <= (2_000_000 - 12_000 + 500_000 - 10_500) * PER_US, `the window ends before the expected wake: ${bigCycles / PER_US} us in big requests`);
  assert.ok(bigCycles >= (2_000_000 - 12_000 + 500_000 - 10_500 - 3 * 25_000) * PER_US, `most of the sleep is fast-forwarded: ${bigCycles / PER_US} us`);
  assert.ok(wallMs < 2000, `light sleep took ${wallMs} ms of wall time`);
  assert.equal(esp.log.restarts, 0, 'light sleep is not a reset');
  assert.equal(b.port.boot.report().restarts.length, 0);
  assert.deepEqual(b.events.filter((e) => e.kind === 'light-sleep').map((e) => [e.us, e.data.native, e.data.wakeAtUs]), lightSleeps.map((s) => [s.fromUs, true, s.wakeAtUs]));
  assert.deepEqual(b.events.filter((e) => e.kind === 'sleep-skip').map((e) => [e.us, e.data]), lightSleeps.map((s) => [s.toUs, { fromUs: s.fromUs, toUs: s.toUs, wake: { source: 'timer' }, light: true }]));
});

test('light sleep (native, C3): stimuli, window checks, probes and device events inside the sleep are identical with fast-forward and with slice-by-slice stepping; pins keep their state (no reset, no release)', async () => {
  const circuit = {
    devices: [{ id: 'btn', type: 'button', pins: { pin: 'GPIO3' }, to: 'vcc', pull: 'down' }, { id: 'led', type: 'led', pins: { pin: 'GPIO5' } }],
    stimuli: [{ at: '500ms', device: 'btn', action: 'hold', ms: 200 }, { at: '1200ms', device: 'led', power: false }, { at: '1300ms', device: 'led', power: true }],
    expect: [
      { pin: 'GPIO3', path: 'level', from: '520ms', to: '690ms', mode: 'always', every: '10ms', equals: 1 },
      { pin: 'GPIO5', path: 'level', from: '100ms', to: '2500ms', mode: 'always', every: '50ms', equals: 1 },
      { device: 'btn', path: 'presses', at: '1s', equals: 1 },
    ],
    probes: [{ pin: 'GPIO6', path: 'level', from: 0, to: '2500ms', every: '100ms' }, { device: 'led', path: 'on', from: 0, to: '2500ms', every: '250ms' }],
  };
  const runs = [];
  for (const slices of [false, true]) {
    const esp = lightEsp([2_000_000], { before: () => frame('P', [5, 3]) + frame('L', [5, 1]) + frame('P', [6, 3]) + frame('L', [6, 0]) });
    const b = await bench(null, circuit, { slices, chip: 'esp32c3', esp });
    await b.run(3_000_000);
    runs.push({ checks: b.world.checks(), probes: b.world.probes(), devices: b.world.report(), events: b.events, sleep: b.port.sleep.report(), boot: b.port.boot.report() });
  }
  const [fast, sliced] = runs;
  assert.deepEqual(fast, sliced);
  assert.deepEqual(fast.checks.map((c) => c.ok), [true, true, true], JSON.stringify(fast.checks));
  assert.ok(fast.probes[0].values.filter((v) => v.us >= 100_000).every((v) => v.value === 0), 'GPIO6 keeps driving low through the light sleep');
  assert.deepEqual(fast.sleep.lightSleeps.map((s) => [s.native, s.wake?.source]), [[true, 'timer']]);
});

test('light sleep: on a chip where the emulator does not return from it (S3), with a wake source it does not model (C3 GPIO / UART), or with a host waveform running, the run stops at the sleep with a structured gap; the request is not answered', async () => {
  const cases = [
    { chip: 'esp32s3', gap: 'light-sleep-chip', match: /Interrupt wdt timeout on CPU1/ },
    { chip: 'esp32c3', sources: [{ kind: 'gpio' }], gap: 'light-sleep-wake-source', extra: { sources: ['gpio'] } },
    { chip: 'esp32c3', sources: [{ kind: 'uart' }, { kind: 'wifi' }], gap: 'light-sleep-wake-source', extra: { sources: ['uart', 'wifi'] } },
    { chip: 'esp32c3', before: () => frame('W', [4, ...u32(1000), ...u32(128), 8]), gap: 'light-sleep-waveform', extra: { pins: ['GPIO4'] } },
  ];
  for (const c of cases) {
    const esp = lightEsp([1_000_000], { sources: c.sources ?? [], before: c.before ?? (() => '') });
    const b = await bench(null, { devices: [], expect: [{ pin: 'GPIO4', path: 'level', at: '500ms', equals: 1 }] }, { chip: c.chip, esp });
    await b.run(2_000_000);
    const [s] = b.port.sleep.report().lightSleeps;
    assert.equal(b.port.stopped.stoppedBy, 'light-sleep-unsupported', c.gap);
    assert.deepEqual([s.native, s.fastForward, s.toUs, s.wake, s.stoppedBy, s.unsupported.gap], [false, false, null, null, 'light-sleep-unsupported', c.gap]);
    if (c.match) assert.match(s.unsupported.reason, c.match);
    for (const [key, value] of Object.entries(c.extra ?? {})) assert.deepEqual(s.unsupported[key], value, c.gap);
    assert.deepEqual(replies(esp.log), [], 'no reply: the firmware never goes on into a sleep the simulator would get wrong');
    assert.ok(b.port.nowUs() < 20_000, `the run stopped at the sleep, not later: ${b.port.nowUs()} us`);
    assert.equal(b.world.checks()[0].code, 'CHECK_NOT_REACHED');
    const [ev] = b.events.filter((e) => e.kind === 'light-sleep');
    assert.deepEqual([ev.data.native, ev.data.unsupported.gap], [false, c.gap]);
  }
});

test('light sleep: a wake inside the fast-forward window (the margin assumption broken) stops the run instead of handing over firmware time that ran in sleep-sized batches', async () => {
  /* 10 s 的定时，窗口留 20 ms；模拟器提前 50 ms 叫醒 */
  const esp = lightEsp([10_000_000], { lateUs: -50_000 });
  const b = await bench(null, { devices: [] }, { chip: 'esp32c3', esp });
  await b.run(12_000_000);
  const [s] = b.port.sleep.report().lightSleeps;
  assert.equal(b.port.stopped.stoppedBy, 'light-sleep-unsupported');
  assert.deepEqual([s.wake, s.stoppedBy, s.unsupported.gap], [{ source: 'timer' }, 'light-sleep-unsupported', 'light-sleep-early-wake']);
  assert.ok(s.toUs < s.wakeAtUs - 20_000, `${s.wakeAtUs - s.toUs} us early`);
});

test('light sleep: power-off ends it (wake source power-off), a firmware restart inside it ends it (restart), and a port that does not take over sleep (QEMU) answers the request with 0', async () => {
  const off = await bench(null, { devices: [], stimuli: [{ at: '1s', power: false }, { at: '1100ms', power: true }] }, { chip: 'esp32c3', esp: lightEsp([5_000_000, 5_000_000]) });
  await off.run(2_000_000);
  const [cut, next] = off.port.sleep.report().lightSleeps;
  assert.deepEqual([cut.toUs, cut.wake], [1_000_000, { source: 'power-off' }]);
  assert.deepEqual([next.toUs, next.native], [null, true], 'after power-on the new boot sleeps again, still asleep at the end');
  assert.equal(off.port.sleep.report().sleptUs + off.port.sleep.report().awakeUs, 2_000_000);

  const esp = lightEsp([5_000_000]);
  const { port, free } = createEmuPort({ makeEmulator: esp.makeEmulator, emit: () => {}, chip: 'esp32c3', aliases: new Map() });
  createWorld({ circuit: await loadCircuit({ devices: [] }), port, onEvent: () => {} });
  port.powerOn();
  port.hw.step(1_000);
  esp.restartAfter(0); port.hw.step(2_000);
  free();
  const [s] = port.sleep.report().lightSleeps;
  assert.deepEqual([s.wake, s.toUs !== null], [{ source: 'restart' }, true]);
  assert.deepEqual(port.boot.report().restarts.map((r) => r.cause), ['firmware']);

  const written = [];
  const hw = { nowUs: () => 0, input: () => {}, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const qemu = createEspPort({ engine: 'fake-qemu', chip: 'esp32', hw, write: (b) => written.push(Buffer.from(b).toString()), onConsole: () => {} });
  qemu.port.powered = true;
  qemu.hostlink.feed(lightFrame({ timerUs: 1000 }) + lightReturn());
  assert.deepEqual(written, ['\x1e00\n']);
});
