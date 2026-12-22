/**
 * [INPUT]: 依赖 src/sim 的电路合同、设备世界、断言、链接审计、ESP 端口、QEMU 墙钟端口循环（runQemuPort，exe 换成 node 假固件）与 simulate 的计划/结果/判定函数、仿真变体选项（simMenuChoices、idfBootHz），./follow 的 followFirmware；不需要固件、工具链与网络。
 * [OUTPUT]: 宿主合同（docs/HOST_CONTRACT.md）的离线回归：启动事实 boot（固件重启是新的一次启动，替身报到才算进了 setup，接不上替身时 unverifiable）、时间窗断言的校验与采样语义、同一时刻的次序（at 断言 / 探针在该时刻的输入之前读，时间窗 [from, to)，定时器阶段 observe → input → settled）、unsupported='report' 的逐设备结论与 unverifiable 断言、
 *           设备 level/via、clock 与 firmware 指纹、ok:null 不算失败、墙钟引擎上跟随固件进度的注入不受启动耗时影响、QEMU 仿真变体按 IDF 启动频率选 CPUFreq（运行中不换频）、
 *           QEMU 公共掉电等 QMP 停机确认、再上电等旧进程退出；取消和宿主回调异常都清理进程。
 *           事件 us 是仿真时钟：esp-emu 的时间是 cycles()（芯片时间，双核相同）、run_until 在复位请求处提前返回时按实际周期记时、模拟器停机（faulted）以 fault 与 stoppedBy 'fault' 结束、esp-emu 端口释放模拟器后运行结束时的最终发布仍带最后的仿真时刻（不退回 0）；
 *           esp-emu 整机断电取 flash_state()、再上电用它冷启动（同一端口内保留已提交的 Flash，新端口从构建镜像起）；
 *           运行种子与随机数事实（§17）：seed 的校验与默认值、结果 random 的形状、每次启动（上电 / 固件重启 / 关电再开电）各取一个派生种子。
 * [POS]: test/sim 的合同层证据，npm test 必跑；同一合同的固件级证据在 firmware.test.mjs（ITERB_E2E=1）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { auditFirmware, judgeSymbols, takeoverReach } from '../../src/sim/esp/link-audit.mjs';
import { createEmuPort, enrichFaultReport, parseFaultReport } from '../../src/sim/engines/espemu.mjs';
import { runQemuPort } from '../../src/sim/engines/qemu.mjs';
import { createEspPort } from '../../src/sim/esp/port.mjs';
import { attachWifiProbe } from '../../src/sim/esp/radio.mjs';
import { DEFAULT_SEED } from '../../src/sim/esp/random.mjs';
import { CLOCKS, acceptEarlyStimuli, bootResult, circuitResult, firmwareOf, idfBootHz, liveControl, planCircuit, randomResult, resolveClockProfile, seedOf, simMenuChoices, simulate, simulateCmake, verdict, wifiProbeOf } from '../../src/sim/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort, PHASE, runPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';
import { followFirmware } from './follow.mjs';

const ALL_CAPS = ['gpio-out', 'gpio-in', 'edges', 'timed-read', 'pulses', 'adc', 'i2c', 'spi', 'i2s', 'uart', 'wifi', 'ble'];

/* 手动时钟的假引擎：测试自己推进时间、自己当 MCU */
function bench({ caps = ALL_CAPS, via } = {}) {
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0 };
  const port = new McuPort({ engine: 'fake', caps, resolve: (n) => n, hw, buses: { i2c: 1, spi: 1, uart: 1 }, via });
  port.powered = true;
  return { port, advance(us) { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; } };
}

async function world(circuit, options = {}) {
  const b = bench(options);
  const w = createWorld({ circuit: await loadCircuit(circuit), port: b.port, ...options.world });
  return { ...b, w };
}

const led = { id: 'led', type: 'led', pins: { pin: 'P' } };
const btn = { id: 'btn', type: 'button', pins: { pin: 'B' } };
const invalid = (circuit) => assert.rejects(loadCircuit(circuit), (e) => e.code === 'SIM_CIRCUIT_INVALID');

/* ---------------- 时间窗：校验 ---------------- */
test('time-window expects reject illegal combinations before anything runs', async () => {
  const bad = (expect) => invalid({ devices: [led], expect: [{ device: 'led', path: 'on', equals: true, ...expect }] });
  await bad({ at: 10, from: 0, to: 20, mode: 'always' });
  await bad({ from: 0, to: 20 });
  await bad({ from: 0, mode: 'always' });
  await bad({ to: 20, mode: 'ever' });
  await bad({ from: 30, to: 20, mode: 'never' });
  await bad({ from: 0, to: 20, mode: 'sometimes' });
  await bad({ from: 0, to: 20, mode: 'always', every: 0 });
  await bad({ from: -1, to: 20, mode: 'always' });
  await bad({ every: '1ms' });
  await bad({ at: Number.NaN });
  await invalid({ devices: [led], expect: [{ device: 'led', path: 'on' }] });
  await invalid({ devices: [led], expect: [{ device: 'led', path: 'on', from: 0, to: 10, mode: 'ever' }] });
});

test('time-window expects normalise to microseconds with a 1 ms default step', async () => {
  const c = await loadCircuit({ devices: [led], expect: [
    { device: 'led', path: 'on', from: '1.5s', to: 2000, mode: 'ever', equals: true },
    { device: 'led', path: 'on', from: 0, to: 0, mode: 'always', every: '250ms', equals: false },
    { device: 'led', path: 'on', at: 5, equals: true },
    { device: 'led', path: 'on', equals: true },
  ] });
  assert.deepEqual(c.expect.map((e) => [e.kind, e.fromUs, e.toUs, e.everyUs, e.us]), [
    ['window', 1_500_000, 2_000_000, 1000, undefined], ['window', 0, 0, 250_000, undefined], ['at', undefined, undefined, undefined, 5000], ['end', undefined, undefined, undefined, undefined],
  ]);
});

/* ---------------- 时间窗：采样语义 ---------------- */
test('always / never report the first violation, ever the first match, with sample counts', async () => {
  const { port, advance, w } = await world({ devices: [led], expect: [
    { device: 'led', path: 'on', from: 0, to: 30, mode: 'always', every: 10, equals: false },
    { device: 'led', path: 'on', from: 0, to: 30, mode: 'never', every: 10, equals: true },
    { device: 'led', path: 'on', from: 0, to: 30, mode: 'ever', every: 10, equals: true },
    { device: 'led', path: 'on', from: 0, to: 10, mode: 'always', every: 4, equals: false },
    { device: 'led', path: 'on', from: 0, to: 10, mode: 'ever', every: 4, equals: true },
  ] });
  port.at(15_000, () => port.driver('P', 1, null));
  advance(40_000);
  const [always, never, ever, quiet, missed] = w.checks();
  assert.deepEqual(always, { device: 'led', path: 'on', from: 0, to: 30, mode: 'always', equals: false, ok: false, actual: true, firstAt: 20_000, samples: 4, level: 'device' });
  assert.deepEqual([never.ok, never.firstAt, never.actual], [false, 20_000, true]);
  assert.deepEqual([ever.ok, ever.firstAt, ever.actual, ever.samples], [true, 20_000, true, 4]);
  assert.deepEqual([quiet.ok, quiet.firstAt, quiet.actual, quiet.samples], [true, undefined, false, 4], 'samples at 0, 4, 8 and the window end 10');
  assert.deepEqual([missed.ok, missed.firstAt, missed.actual], [false, undefined, false], 'ever without a match fails with the value at the window end');
});

test('a device event inside the window is sampled too, so a pulse between two steps is not missed', async () => {
  const { w, advance } = await world({
    devices: [btn],
    stimuli: [{ at: 10, device: 'btn', action: 'hold', ms: 2 }],
    expect: [
      { device: 'btn', path: 'pressed', from: 0, to: 100, every: 50, mode: 'ever', equals: true },
      { device: 'btn', path: 'pressed', from: 0, to: 100, every: 50, mode: 'never', equals: true },
      { device: 'btn', path: 'pressed', from: 20, to: 100, every: 50, mode: 'never', equals: true },
    ],
  });
  advance(150_000);
  const [ever, never, after] = w.checks();
  assert.deepEqual([ever.ok, ever.firstAt, ever.samples], [true, 10_000, 5], '3 timed samples + press + release');
  assert.deepEqual([never.ok, never.firstAt], [false, 10_000]);
  assert.deepEqual([after.ok, after.samples], [true, 3], 'samples at 20, 70 and 100 ms; events outside the window are not samples');
});

/* ---------------- 同一时刻：观测在该时刻排定的输入之前，时间窗 [from, to) ---------------- */
test('an instant check or probe sees the state before the inputs scheduled for that instant', async () => {
  const { w, advance } = await world({
    devices: [btn],
    stimuli: [{ at: 100, device: 'btn', action: 'press' }, { at: 200, device: 'btn', action: 'release' }, { at: 300, device: 'btn', action: 'hold', ms: 50 }],
    expect: [
      { device: 'btn', path: 'pressed', at: 100, equals: false },
      { device: 'btn', path: 'pressed', at: 200, equals: true },
      { device: 'btn', path: 'pressed', at: 350, equals: true },
      { device: 'btn', path: 'pressed', equals: false },
    ],
    probes: [{ device: 'btn', path: 'pressed', at: 100 }, { device: 'btn', path: 'pressed', at: 200 }, { device: 'btn', path: 'pressed', at: 350 }],
  });
  advance(400_000);
  assert.deepEqual(w.checks().map((c) => [c.ok, c.actual]), [[true, false], [true, true], [true, true], [true, false]],
    'the press at 100 ms, the release at 200 ms and the end of the hold at 350 ms are not visible at their own instant');
  assert.deepEqual(w.probes().map((p) => p.values.map((v) => [v.us, v.value])), [[[100_000, false]], [[200_000, true]], [[350_000, true]]]);
});

test('a time window is [from, to): it starts after the inputs at from and ends before the inputs at to', async () => {
  const { w, advance } = await world({
    devices: [btn],
    stimuli: [{ at: 100, device: 'btn', action: 'press' }, { at: 200, device: 'btn', action: 'release' }],
    expect: [
      { device: 'btn', path: 'pressed', from: 0, to: 100, every: 50, mode: 'never', equals: true },
      { device: 'btn', path: 'pressed', from: 100, to: 200, every: 50, mode: 'always', equals: true },
      { device: 'btn', path: 'pressed', from: 200, to: 300, every: 50, mode: 'never', equals: true },
      { device: 'btn', path: 'pressed', from: 200, to: 200, mode: 'always', equals: true },
    ],
    probes: [{ device: 'btn', path: 'pressed', from: 100, to: 200, every: 50 }],
  });
  advance(400_000);
  const [before, during, after, instant] = w.checks();
  assert.deepEqual([before.ok, before.firstAt, before.samples], [true, undefined, 3], 'samples at 0, 50 and 100 ms (before the press); the press event at 100 ms is not sampled');
  assert.deepEqual([during.ok, during.firstAt, during.samples], [true, undefined, 3], 'the first sample sees the press; the last one precedes the release');
  assert.deepEqual([after.ok, after.firstAt, after.samples], [true, undefined, 3], 'the release at 200 ms has happened when the window opens');
  assert.deepEqual([instant.ok, instant.samples], [true, 1], 'an empty window [t, t) is the one observation at t, like an at check');
  assert.deepEqual(w.probes()[0].values.map((v) => v.value), [true, true, true]);
});

test('timers at one instant run observe, then input (including the zero-delay chains it starts), then settled, whatever the order they were set', () => {
  const { port, advance } = bench();
  const order = [];
  port.at(10, () => order.push('settled'), PHASE.settled);
  port.at(10, () => { order.push('input'); port.after(0, () => order.push('input+0')); });
  port.at(10, () => order.push('observe'), PHASE.observe);
  port.at(5, () => order.push('earlier'), PHASE.settled);
  advance(20);
  assert.deepEqual(order, ['earlier', 'observe', 'input', 'input+0', 'settled']);
  assert.throws(() => port.at(30, () => {}, 7), /invalid timer phase/);
});

test('a window or instant the run never reached is unverifiable, not passed or failed', async () => {
  const { w, advance } = await world({ devices: [led], expect: [
    { device: 'led', path: 'on', from: 0, to: 50, mode: 'always', equals: false },
    { device: 'led', path: 'on', from: 0, to: 50, mode: 'ever', equals: true },
    { device: 'led', path: 'on', at: 80, equals: false },
  ] });
  advance(20_000);
  const [always, ever, at] = w.checks();
  assert.deepEqual([always.ok, always.level, always.code, always.samples], [null, 'unverifiable', 'CHECK_NOT_REACHED', 21]);
  assert.deepEqual([ever.ok, ever.code], [null, 'CHECK_NOT_REACHED']);
  assert.deepEqual([at.ok, at.level, at.code, at.at], [null, 'unverifiable', 'CHECK_NOT_REACHED', 80]);
});

test('checks come back in declaration order whatever their timing', async () => {
  const { w, advance } = await world({ devices: [led], expect: [
    { device: 'led', path: 'on', equals: false },
    { device: 'led', path: 'on', at: 5, equals: false },
    { device: 'led', path: 'on', from: 0, to: 1, mode: 'always', equals: false },
  ] });
  advance(10_000);
  assert.deepEqual(w.checks().map((c) => c.at ?? c.mode ?? 'end'), ['end', 5, 'always']);
});

/* ---------------- unsupported='report' ---------------- */
const mixed = {
  devices: [led, { id: 'amp', type: 'i2s-amp', pins: { bclk: 'A', ws: 'W', din: 'D' } }, btn],
  stimuli: [{ at: 1, device: 'btn', action: 'press' }],
  expect: [
    { device: 'amp', path: 'samples', min: 1 },
    { device: 'amp', path: 'samples', from: 0, to: 5, mode: 'ever', min: 1 },
    { device: 'btn', path: 'presses', equals: 0 },
    { device: 'led', path: 'on', equals: false },
  ],
};

test('report mode leaves out what the engine cannot host and says why', async () => {
  const caps = ['gpio-out', 'gpio-in'];
  const { w, advance } = await world(mixed, { caps, world: { unsupported: 'report', dropped: [{ device: 'btn', type: 'button', code: 'DEVICE_DRIVER_BYPASSED', reason: 'btn (button) bypassed' }] } });
  advance(10_000);
  w.send({ device: 'btn', action: 'press' });
  w.send({ device: 'amp', power: false });
  w.pump();
  assert.deepEqual(Object.keys(w.report()), ['led'], 'unsupported devices are not instantiated');
  assert.deepEqual(w.unsupported(), [
    { device: 'amp', type: 'i2s-amp', code: 'DEVICE_CAPABILITY_MISSING', reason: 'fake cannot host amp (i2s-amp): it needs i2s' },
    { device: 'btn', type: 'button', code: 'DEVICE_DRIVER_BYPASSED', reason: 'btn (button) bypassed' },
  ]);
  const checks = w.checks();
  assert.deepEqual(checks.map((c) => [c.device, c.ok, c.level, c.code]), [
    ['amp', null, 'unverifiable', 'DEVICE_CAPABILITY_MISSING'],
    ['amp', null, 'unverifiable', 'DEVICE_CAPABILITY_MISSING'],
    ['btn', null, 'unverifiable', 'DEVICE_DRIVER_BYPASSED'],
    ['led', true, 'device', undefined],
  ]);
  assert.deepEqual([checks[1].from, checks[1].to, checks[1].mode], [0, 5, 'ever'], 'the window is echoed even when unverifiable');
});

test('fail mode keeps failing on the first gap, whatever the caller drops', async () => {
  const circuit = await loadCircuit(mixed);
  const { port } = bench({ caps: ['gpio-out', 'gpio-in'] });
  assert.throws(() => createWorld({ circuit, port, dropped: [{ device: 'btn', code: 'X' }] }), (e) => e.code === 'SIM_DEVICE_UNSUPPORTED' && e.details.gaps.length === 1);
});

test('a circuit the engine cannot carry at all: fail throws, report lists every device', async () => {
  const circuit = await loadCircuit(mixed);
  const engine = 'renode'; const code = 'ENGINE_NO_DEVICE_PORT';
  assert.throws(() => planCircuit({ engine, circuit, policy: 'fail' }), (e) => e.code === 'SIM_DEVICE_UNSUPPORTED', engine);
  const plan = planCircuit({ engine, circuit, policy: 'report' });
  assert.equal(plan.circuit, null);
  assert.deepEqual(plan.unsupported.map((u) => [u.device, u.code]), [['led', code], ['amp', code], ['btn', code]]);
  const r = circuitResult(null, plan);
  assert.deepEqual(r.devices, {});
  assert.deepEqual(r.checks.map((c) => [c.ok, c.level, c.code]), Array(4).fill([null, 'unverifiable', code]));
  assert.equal(planCircuit({ engine: 'renode', circuit, renode: { series: {} }, policy: 'fail' }).circuit, circuit);
  assert.throws(() => planCircuit({ engine: 'avr8js', circuit, gdb: 3333, policy: 'report' }), (e) => e.code === 'SIM_GDB_UNSUPPORTED');
});

test('the policy is validated up front', async () => {
  await assert.rejects(simulate({}, { sketch: '.', fqbn: 'arduino:avr:uno', unsupported: 'ignore' }), (e) => e.code === 'USAGE');
});

test('unverifiable checks do not fail the run; false ones still do', () => {
  const base = { serial: 'hello', pins: [] };
  const unknown = { device: 'a', path: 'x', ok: null, actual: null, level: 'unverifiable', code: 'DEVICE_CAPABILITY_MISSING' };
  assert.equal(verdict({ ...base, checks: [unknown] }).checks[0].ok, null);
  assert.throws(() => verdict({ ...base, checks: [unknown, { device: 'b', path: 'y', from: 0, to: 5, mode: 'always', ok: false, actual: 1, firstAt: 3000 }] }),
    (e) => e.code === 'SIM_EXPECTATION_FAILED' && /b\.y always in \[0, 5\] \(at 3000 us\) = 1/.test(e.message) && !/a\.x/.test(e.message));
});

/* ---------------- 链接审计：逐设备结论 ---------------- */
const device = (id, type, needs) => ({ id, type, def: { needs } });

test('the audit lists every victim device with a stable code, and only a stall is fatal in report mode', async () => {
  const circuit = { devices: [device('strip', 'ws2812', ['pulses']), device('tft', 'st7789', ['spi']), device('sonar', 'hcsr04', ['gpio-in', 'timed-read']), device('led', 'led', ['gpio-out'])] };
  const j = judgeSymbols({ mcu: 'esp32c3', symbols: new Set(['rmt_driver_install', 'spi_device_transmit']), circuit });
  assert.equal(j.stall, null);
  assert.equal(j.blocker.code, 'SIM_DEVICE_UNSUPPORTED');
  assert.deepEqual(j.unsupported.map((u) => [u.device, u.type, u.code]), [['strip', 'ws2812', 'DEVICE_DRIVER_BYPASSED'], ['tft', 'st7789', 'DEVICE_DRIVER_BYPASSED'], ['sonar', 'hcsr04', 'DEVICE_TAKEOVER_MISSING']]);
  assert.match(j.unsupported[2].reason, /^sonar \(hcsr04\) cannot be simulated on esp32c3/);
  assert.equal(j.unsupported[2].fix, 'read the echo with pulseIn() or pulseInLong()');
  const stalled = judgeSymbols({ mcu: 'esp32c6', symbols: new Set(['nimble_port_init', 'rmt_driver_install']), circuit });
  assert.equal(stalled.stall.code, 'SIM_FIRMWARE_UNSUPPORTED');
  assert.equal(stalled.blocker, stalled.stall);
});

test('auditFirmware.enforce: fail throws any blocker, report only the firmware stall', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-audit-'));
  try {
    const elf = path.join(dir, 'fw.elf');
    await fs.writeFile(elf, fakeElf(['setup']));
    const circuit = { devices: [device('sonar', 'hcsr04', ['gpio-in', 'timed-read'])] };
    const a = await auditFirmware({ mcu: 'esp32c3', elfFile: elf, circuit });
    assert.throws(() => a.enforce('fail'), (e) => e.code === 'SIM_DEVICE_UNSUPPORTED');
    assert.doesNotThrow(() => a.enforce('report'));
    assert.deepEqual(a.unsupported.map((u) => u.code), ['DEVICE_TAKEOVER_MISSING']);
    await fs.writeFile(elf, fakeElf(['nimble_port_init']));
    const b = await auditFirmware({ mcu: 'esp32c6', elfFile: elf, circuit });
    assert.throws(() => b.enforce('report'), (e) => e.code === 'SIM_FIRMWARE_UNSUPPORTED');
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

/* 最小 ELF32：节 1 symtab、节 2 strtab，全部符号已定义 */
function fakeElf(names) {
  const strtab = Buffer.from(`\0${names.map((n) => `${n}\0`).join('')}`, 'latin1');
  const symtab = Buffer.alloc(names.length * 16);
  let at = 1;
  names.forEach((n, i) => { symtab.writeUInt32LE(at, i * 16); symtab.writeUInt16LE(1, i * 16 + 14); at += n.length + 1; });
  const header = Buffer.alloc(52);
  header.writeUInt32BE(0x7f454c46, 0); header[4] = 1; header[5] = 1;
  header.writeUInt32LE(header.length + symtab.length + strtab.length, 32); header.writeUInt16LE(40, 46); header.writeUInt16LE(3, 48);
  const shdr = Buffer.alloc(120);
  shdr.writeUInt32LE(2, 44); shdr.writeUInt32LE(52, 56); shdr.writeUInt32LE(symtab.length, 60); shdr.writeUInt32LE(2, 64);
  shdr.writeUInt32LE(3, 84); shdr.writeUInt32LE(52 + symtab.length, 96); shdr.writeUInt32LE(strtab.length, 100);
  return Buffer.concat([header, symtab, strtab, shdr]);
}

/* ---------------- level / via ---------------- */
test('level and via: device by default, the port path, and takeover paths from the audit table', async () => {
  assert.deepEqual(takeoverReach('esp32c3', 'dht'), { level: 'library', via: 'dht-library-takeover' });
  assert.deepEqual(takeoverReach('esp32s3', 'hcsr04'), { level: 'device', via: 'pulsein-takeover' });
  assert.equal(takeoverReach('esp32c3', 'led'), null);
  assert.equal(takeoverReach('atmega328p', 'dht'), null, 'AVR reads DHT through real pin edges');

  const hw = { nowUs: () => 0, input: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const { port } = createEspPort({ engine: 'esp-emu', chip: 'esp32c3', hw, write: () => {}, onConsole: () => {} });
  const circuit = await loadCircuit({
    devices: [{ id: 'dht', type: 'dht', pins: { data: '4' } }, { id: 'sonar', type: 'hcsr04', pins: { trig: '5', echo: '6' } }, { id: 'led', type: 'led', pins: { pin: '7' } }],
    expect: [{ device: 'dht', path: 'reads', equals: 0 }],
  });
  const w = createWorld({ circuit, port, reach: (type) => takeoverReach('esp32c3', type) });
  const r = w.report();
  assert.deepEqual([r.dht.level, r.dht.via], ['library', 'dht-library-takeover']);
  assert.deepEqual([r.sonar.level, r.sonar.via], ['device', 'pulsein-takeover']);
  assert.deepEqual([r.led.level, r.led.via], ['device', 'hal-shim']);
  assert.equal(w.checks()[0].level, 'library', 'a check inherits its device level');

  const late = createWorld({ circuit: await loadCircuit({ devices: [led, btn] }), port: Object.assign(bench({ via: 'hal-shim' }).port, { capVia: { 'gpio-out': 'chip-model' } }) }).report();
  assert.deepEqual([late.led.via, late.btn.via], ['chip-model', 'hal-shim'], 'a capability route beats the port default');

  const plain = await world({ devices: [led] });
  assert.deepEqual(Object.keys(plain.w.report().led), ['type', 'powered', 'events', 'state', 'level']);
  assert.equal(plain.w.report().led.level, 'device');
});

/* ---------------- clock 与 firmware ---------------- */
test('clock: cycle and virtual-time engines are controlled, QEMU runs on the wall clock and says so', () => {
  for (const engine of ['avr8js', 'esp-emu', 'rp2040js', 'renode']) assert.deepEqual(CLOCKS[engine], { controlled: true }, engine);
  assert.equal(CLOCKS.qemu.controlled, false);
  assert.match(CLOCKS.qemu.reason, /wall clock/);
});

/* 回归：Espressif QEMU 的 CCOUNT 在 CPU 换频时整段跳变（不重定基点），已排好的 CCOMPARE 对不上，FreeRTOS 节拍丢失、两核 waiti 到 CCOUNT 回绕（最长约 17.9 s）；
 * 触发是 Arduino app_main 在调度器启动后 setCpuFrequencyMhz(240)，而预编译 IDF 按 sdkconfig 160 MHz 启动。
 * 仿真变体在 QEMU 上选 build.f_cpu = IDF 启动频率的 CPUFreq，运行中不再换频；其余引擎、用户显式选择、读不到 sdkconfig 时不动 */
const ESP32_BOARDS = new Map([
  ['esp32.name', 'ESP32 Dev Module'],
  ['esp32.build.f_cpu', '240000000L'],
  ['esp32.menu.CPUFreq.240', '240MHz (WiFi/BT)'], ['esp32.menu.CPUFreq.240.build.f_cpu', '240000000L'],
  ['esp32.menu.CPUFreq.160', '160MHz (WiFi/BT)'], ['esp32.menu.CPUFreq.160.build.f_cpu', '160000000L'],
  ['esp32.menu.CPUFreq.80', '80MHz (WiFi/BT)'], ['esp32.menu.CPUFreq.80.build.f_cpu', '80000000L'],
  ['esp32.menu.FlashMode.qio', 'QIO'], ['esp32.menu.FlashMode.dio', 'DIO'],
]);
const SDKCONFIG_160 = ['# CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ_240 is not set', 'CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ_160=y', 'CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ=160', 'CONFIG_FREERTOS_SYSTICK_USES_CCOUNT=y', ''].join('\n');

test('QEMU variant: the firmware runs at the CPU frequency the IDF boots at, so it never switches clocks at run time', () => {
  assert.equal(idfBootHz(SDKCONFIG_160), 160e6);
  assert.equal(idfBootHz(''), null);
  const base = { boards: ESP32_BOARDS, board: 'esp32', sdkconfig: SDKCONFIG_160 };
  assert.deepEqual(simMenuChoices({ ...base, engine: 'qemu' }), { FlashMode: 'dio', CPUFreq: '160' });
  assert.deepEqual(simMenuChoices({ ...base, engine: 'qemu', sdkconfig: SDKCONFIG_160.replace(/160/g, '240') }), { FlashMode: 'dio' }, 'the boot frequency is already the board default (first option), so it is not written into the FQBN');
  assert.deepEqual(simMenuChoices({ ...base, engine: 'esp-emu' }), {}, 'esp-emu keeps the board defaults: it boots QIO images, so the sim build shares the device build recipe');
  assert.deepEqual(simMenuChoices({ ...base, engine: 'qemu', chosen: { CPUFreq: '240' } }), { FlashMode: 'dio' }, 'an explicit user choice is kept');
  assert.deepEqual(simMenuChoices({ ...base, engine: 'qemu', sdkconfig: '' }), { FlashMode: 'dio' }, 'no sdkconfig, no guess');
});

test('sim menus: an option equal to the board default is not written into the FQBN, so the sim build keeps the device recipe and -DARDUINO_FQBN', () => {
  const boards = new Map([['s3.name', 'S3'], ['s3.menu.CDCOnBoot.default', 'Disabled'], ['s3.menu.CDCOnBoot.cdc', 'Enabled'], ['s3.menu.FlashMode.qio', 'QIO'], ['s3.menu.FlashMode.dio', 'DIO']]);
  assert.deepEqual(simMenuChoices({ boards, board: 's3', engine: 'esp-emu', sdkconfig: '' }), {}, 'Disabled is already the default');
  const xiao = new Map([['x.name', 'XIAO'], ['x.menu.CDCOnBoot.cdc', 'Enabled'], ['x.menu.CDCOnBoot.default', 'Disabled']]);
  assert.deepEqual(simMenuChoices({ boards: xiao, board: 'x', engine: 'esp-emu', sdkconfig: '' }), { CDCOnBoot: 'default' }, 'a board defaulting to USB CDC is still switched to UART');
});

/* 冒充“接了固件替身的 QEMU 进程”：先空转 SLOW_BOOT_MS（ROM + bootloader + IDF 启动），再跑 esp_periph 的按键 → LED 循环与串口回显 */
const SLOW_BOOT_FIRMWARE = `
const MARK = '\\x1e'; const frame = (op, hex) => process.stdout.write(MARK + op + hex + '\\n');
let pending = ''; const replies = []; const typed = [];
process.stdin.setEncoding('latin1').on('data', (s) => {
  pending += s;
  for (;;) {
    const at = pending.indexOf(MARK);
    if (at < 0) { typed.push(...pending); pending = ''; return; }
    typed.push(...pending.slice(0, at));
    const end = pending.indexOf('\\n', at);
    if (end < 0) { pending = pending.slice(at); return; }
    replies.push(pending.slice(at + 1, end)); pending = pending.slice(end + 1);
  }
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await sleep(Number(process.env.SLOW_BOOT_MS));
frame('P', '0405'); frame('P', '0503'); process.stdout.write('ready\\r\\n');
for (;;) {
  frame('G', '04');
  while (!replies.length) await sleep(1);
  frame('L', parseInt(replies.shift(), 16) === 0 ? '0501' : '0500');
  while (typed.length) process.stdout.write('echo:' + typed.shift() + '\\r\\n');
  await sleep(2);
}`;

async function slowBootQemu({ bootMs, circuit, durationMs, follow }) {
  const c = await loadCircuit(circuit);
  const control = follow?.control ?? {};
  const live = liveControl(control, c);
  let world = null;
  process.env.SLOW_BOOT_MS = String(bootMs);
  const out = await runQemuPort({
    exe: process.execPath, chip: 'esp32', aliases: new Map(), makeArgs: () => ['--input-type=module', '-e', SLOW_BOOT_FIRMWARE],
    durationMs, onSerial: follow?.onSerial, signal: follow?.signal,
    attach: (port) => { world = createWorld({ circuit: c, port, onEvent: follow?.onDeviceEvent }); live.attach(world); return world; },
  });
  return { ...out, ...circuitResult(world, { declared: c }) };
}

/* 墙钟引擎的时间线从进程启动算起，包含模拟器启动开销（真实经典 ESP32 在 QEMU 上 3.5–8 s，随宿主负载漂移）：
 * 绝对时刻的刺激与断言会和启动赛跑；跟着固件可观察进度注入的刺激与启动多慢无关 */
const PRESS_LED = { devices: [{ id: 'btn', type: 'button', pins: { pin: 'GPIO4' } }, { id: 'led', type: 'led', pins: { pin: 'GPIO5' } }] };

test('wall clock: stimuli that follow the firmware progress do not depend on how long it boots', async () => {
  for (const bootMs of [200, 1500]) {
    const follow = followFirmware([
      { name: 'booted', serial: /ready/, send: [{ device: 'btn', action: 'press' }] },
      { name: 'lit', event: (e) => e.device === 'led' && e.kind === 'light' && e.data.on, send: [{ device: 'btn', action: 'release' }] },
      { name: 'dark', event: (e) => e.device === 'led' && e.kind === 'light' && !e.data.on, send: [{ console: 'Q' }] },
      { name: 'echoed', serial: /echo:Q/ },
    ]);
    const r = await slowBootQemu({ bootMs, durationMs: 20_000, follow, circuit: { ...PRESS_LED, expect: [{ device: 'led', path: 'on', equals: false }] } });
    assert.deepEqual(follow.trace.map((t) => t.step), ['booted', 'lit', 'dark', 'echoed'], `boot ${bootMs} ms`);
    assert.ok(follow.trace[1].us >= bootMs * 1000, `the LED lit only after the boot (${follow.trace[1].us} us)`);
    assert.ok(r.simulatedMs < 20_000, 'the run ends when the last step is seen, not at the duration');
    assert.deepEqual([r.devices.btn.state.presses, r.checks[0].ok], [1, true]);
  }
});

/* 冒充 QEMU 的进程一直空转。runQemuPort 返回时，它和关电再开电前的那一个都必须已经退出：
 * 调用方紧接着删工作目录，进程还开着 Flash / eFuse 镜像就 EBUSY（taskkill 只发出终止，不等进程结束；宿主忙时这段间隔更长）。
 * 进程从启动它的地方认：对 child_process.spawn 打桩（syncBuiltinESMExports 让 qemu.mjs 的具名导入用上桩），记下每个启动的 QEMU 子进程。
 * 不能让假固件自己报 pid：它要先把 node 起来才报得出，宿主忙时（全量测试并发）node 启动比通电的 300 ms / 1000 ms 还长，进程已启动、已被结束，却从没报过 pid。
 * 这里核对的是返回时的后置条件；小小的 node 假进程终止得很快，旧代码在这里也碰巧满足，竞态本身的证据是真实 QEMU 上的 EBUSY */
const IDLE_FIRMWARE = 'setInterval(() => {}, 1000);';

test('wall clock: every QEMU process a run started has exited by the time runQemuPort returns', async (t) => {
  const children = [];
  /* 关电要等旧进程结束（Windows 上 taskkill 再等 close，宿主忙时超过 1 s），再开电排在它后面：墙钟上不能假定这一来一回在某个时长内做完。
     所以运行不按时长结束，而是跟着进度：第二个进程启动之后才结束这次运行（与 followFirmware 同一做法）；durationMs 只是兜底上限 */
  const done = new AbortController();
  const cp = createRequire(import.meta.url)('node:child_process');
  const spawn = cp.spawn;
  t.mock.method(cp, 'spawn', (exe, args, opts) => {
    const child = spawn(exe, args, opts);
    if (args?.[0] === '-e' && args[1] === IDLE_FIRMWARE && children.push(child) === 2) setImmediate(() => done.abort());
    return child;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const c = await loadCircuit({ devices: [], stimuli: [{ at: '300ms', power: false }, { at: '500ms', power: true }] });
  await runQemuPort({
    exe: process.execPath, chip: 'esp32', aliases: new Map(), makeArgs: () => ['-e', IDLE_FIRMWARE], durationMs: 60_000, signal: done.signal,
    attach: (port) => createWorld({ circuit: c, port }),
  });
  assert.equal(children.length, 2, 'power-on and the power cycle each started one process');
  for (const { pid } of children) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, `process ${pid} is still running`);
});

test('wall clock: an initial power-on callback error leaves no queued QEMU launch', async () => {
  const cause = new Error('host boot observer failed');
  let launched = false;
  await assert.rejects(runQemuPort({
    exe: process.execPath, chip: 'esp32', durationMs: 500,
    makeArgs() { launched = true; return ['--version']; },
    attach(port) {
      port.onBoot(() => { throw cause; });
      return { pump() {} };
    },
  }), (error) => error === cause);
  assert.equal(launched, false);
});

const QMP_PROCESS = String.raw`
const fs = require('node:fs');
const net = require('node:net');
const readline = require('node:readline');
const events = process.argv[1];
const lock = events + '.lock';
const pidFile = events + '.pid';
const addr = process.argv[process.argv.indexOf('-qmp') + 1];
const socket = net.connect(Number(addr.split(',')[0].split(':').at(-1)), '127.0.0.1');
const mark = (text) => fs.appendFileSync(events, text + '\n');
const send = (data) => socket.write(JSON.stringify(data) + '\n');
let halted = true; let input = '';
const echo = () => { if (!halted && input) { process.stdout.write('guest input ' + input + '\n'); input = ''; } };
process.stdin.setEncoding('utf8').on('data', (bytes) => { input += bytes; echo(); });
socket.on('connect', () => send({ QMP: { capabilities: [] } }));
readline.createInterface({ input: socket }).on('line', (line) => {
  const { execute, id } = JSON.parse(line);
  if (execute === 'cont') {
    if (fs.existsSync(pidFile)) {
      const predecessor = Number(fs.readFileSync(pidFile, 'utf8'));
      try { process.kill(predecessor, 0); process.exit(43); }
      catch (e) { if (e.code !== 'ESRCH') throw e; }
    }
    fs.writeFileSync(pidFile, String(process.pid));
    fs.closeSync(fs.openSync(lock, 'wx')); // a second live guest would fail here
    halted = false;
    mark('boot');
    send({ return: {}, id });
    process.stdout.write('guest ready\n');
    echo();
  } else if (execute === 'stop') {
    halted = true;
    mark('stop');
    send({ return: {}, id });
  } else if (execute === 'quit') {
    if (!halted) process.exit(42);
    // Outstanding host I/O outlives the power-off request. No QMP reply is
    // required for quit: the caller must wait for real process close.
    setTimeout(() => {
      mark('drained');
      fs.unlinkSync(lock);
      process.stdin.pause();
      socket.end();
    }, 80);
  } else {
    send({ return: {}, id });
  }
});
`;

test('wall clock: QMP confirms stop before power-off and drains before power-on, including cancel and observer error', async () => {
  for (const outcome of ['cycle', 'cancel', 'observer-error']) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-qmp-test-'));
    try {
      const events = path.join(dir, 'events');
      const circuit = await loadCircuit({ devices: [] });
      const abort = new AbortController();
      let world; let serial = ''; let cut = false; let offUs;
      const running = runQemuPort({
        exe: process.execPath, chip: 'esp32', qmp: true, durationMs: 10_000, signal: abort.signal,
        makeArgs: () => ['-e', QMP_PROCESS, '--', events],
        attach(port) {
          world = createWorld({ circuit, port, onEvent(e) {
            if (e.kind !== 'power') return;
            const order = readFileSync(events, 'utf8').trim().split('\n');
            if (!e.data.on) {
              assert.deepEqual(order, ['boot', 'stop'], 'public power-off precedes guest stop');
              offUs = e.us;
              if (outcome === 'cancel') abort.abort();
              if (outcome === 'observer-error') throw new Error('power-off observer failed');
            } else {
              assert.deepEqual(order, ['boot', 'stop', 'drained'], 'next guest ran before public power-on');
              assert.ok(e.us >= offUs, 'power events use actual wall time');
            }
          } });
          return world;
        },
        onSerial(s) {
          serial += s;
          if (!cut && serial.includes('guest ready\n')) {
            cut = true;
            world.send({ power: false }); world.send({ power: true }); world.send({ console: 'Q' });
          }
          if (serial.includes('guest input Q\n')) abort.abort();
        },
      });
      if (outcome === 'observer-error') await assert.rejects(running, /power-off observer failed/);
      else {
        await running;
        assert.equal(abort.signal.aborted, true, 'the queued boot did not receive its console input');
      }
      const cycle = ['boot', 'stop', 'drained'];
      assert.deepEqual((await fs.readFile(events, 'utf8')).trim().split('\n'), outcome === 'cycle' ? [...cycle, ...cycle] : cycle);
      await assert.rejects(fs.stat(events + '.lock'), { code: 'ENOENT' });
    } finally { await fs.rm(dir, { recursive: true, force: true }); }
  }
});

test('firmware: the ELF plus the image each engine actually loads, with sha256', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-fw-'));
  try {
    const files = { 'app.elf': 'elf', 'app.hex': 'hex', 'app.bin': 'bin', 'app.merged.bin': 'merged' };
    for (const [name, body] of Object.entries(files)) await fs.writeFile(path.join(dir, name), body);
    const sha = (body) => createHash('sha256').update(body).digest('hex');
    const r = { buildDir: dir, fqbn: 'x:y:z', artifacts: [{ name: 'app.elf' }] };
    const of = async (engine) => firmwareOf({ engine, r, project: 'app' });
    const expectImage = { avr8js: 'hex', 'esp-emu': 'merged', qemu: 'merged', rp2040js: 'bin' };
    for (const [engine, body] of Object.entries(expectImage)) {
      const fw = await of(engine);
      assert.deepEqual(fw.elf, { path: path.join(dir, 'app.elf'), sha256: sha('elf') }, engine);
      assert.equal(fw.image.sha256, sha(body), engine);
      assert.equal(fw.fqbn, 'x:y:z');
    }
    const renode = await of('renode');
    assert.equal(renode.image, undefined, 'Renode loads the ELF itself');
    assert.equal(renode.elf.sha256, sha('elf'));
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});

/* ------------------------------------------------------------------ *
 *  运行中注入：世界建好前到达的刺激校验后排队，建好时按序生效；没有电路时同步拒绝
 * ------------------------------------------------------------------ */
test('live control: stimuli sent before the world exists are validated, queued and delivered in order', async () => {
  const circuit = await loadCircuit({ devices: [{ id: 'btn', type: 'button', pins: { pin: 'D2' } }] });
  const control = {};
  const live = liveControl(control, circuit);
  control.send({ device: 'btn', action: 'press' });
  control.send({ device: 'btn', action: 'release' });
  assert.throws(() => control.send({ device: 'nope', action: 'press' }), (e) => e.code === 'SIM_CIRCUIT_INVALID');
  const got = [];
  live.attach({ send: (raw) => got.push(raw.action) });
  assert.deepEqual(got, ['press', 'release']);
  control.send({ device: 'btn', action: 'press' });
  assert.deepEqual(got, ['press', 'release', 'press']);
});

test('live control: without a circuit, or once the whole circuit is unsupported, send fails instead of dropping', async () => {
  const bare = {};
  liveControl(bare, null);
  assert.throws(() => bare.send({ console: 'x' }), (e) => e.code === 'SIM_INPUT_UNSUPPORTED');
  const circuit = await loadCircuit({ devices: [{ id: 'btn', type: 'button', pins: { pin: 'D2' } }] });
  const control = {};
  const live = liveControl(control, circuit);
  control.send({ device: 'btn', action: 'press' });
  live.close('no device of this circuit can run on this engine');
  assert.throws(() => control.send({ device: 'btn', action: 'press' }), (e) => e.code === 'SIM_INPUT_UNSUPPORTED' && /no device/.test(e.message));
});

test('live control: stimuli sent before the circuit is even loaded are kept, then validated against it', async () => {
  const control = {};
  acceptEarlyStimuli(control);
  control.send({ device: 'btn', action: 'press' });
  const circuit = await loadCircuit({ devices: [{ id: 'btn', type: 'button', pins: { pin: 'D2' } }] });
  const live = liveControl(control, circuit);
  const got = [];
  live.attach({ send: (raw) => got.push(raw.action) });
  assert.deepEqual(got, ['press']);

  const bad = {};
  acceptEarlyStimuli(bad);
  bad.send({ device: 'nope', action: 'press' });
  assert.throws(() => liveControl(bad, circuit), (e) => e.code === 'SIM_CIRCUIT_INVALID');
  const orphan = {};
  acceptEarlyStimuli(orphan);
  orphan.send({ console: 'x' });
  assert.throws(() => liveControl(orphan, null), (e) => e.code === 'SIM_INPUT_UNSUPPORTED');
});

/* esp-emu 的假模拟器：只按批推进周期，串口与射频都空 */
function fakeEsp(image = new Uint8Array(4)) {
  let cycles = 0;
  return { cycles_per_us: () => 160, num_harts: () => 1, cycles: () => cycles, run_until: (n) => { cycles += n; return ''; }, faulted: () => false, fault_report: () => '', needs_restart: () => false, wifi_tx_drain: () => null, uart_input: () => {}, gpio_set_input: () => {}, set_wifi_auth: () => {}, flash_state: () => image.slice(), free: () => {} };
}

/* esp-emu 1.1.0 的 cycles() 是芯片时间，单核双核相同（espressif/esp-emulator#50；1.0.0 时只数 0 号核，主机曾按 0 号核与请求量推算双核的时间）：
 * 端口只按 run_until 之后 cycles() 的增量记时间，双核也不再折算 */
test('esp-emu on two harts: the simulation clock is cycles() (chip time), the same as on one hart', async () => {
  const emu = { ...fakeEsp(), num_harts: () => 2 };
  const { port, free } = createEmuPort({ makeEmulator: () => emu, emit: () => {}, chip: 'esp32s3', aliases: new Map() });
  const seen = [];
  /* 输入阶段的定时器截住 CPU（观测不截批，见下方 observeAcross 的用例），回调里读到的就是 1 ms 那一刻模拟器的周期 */
  port.at(1000, () => seen.push([port.nowUs(), emu.cycles()]), PHASE.input);
  port.powerOn();
  try {
    await runPort({ port, durationUs: 2000, step: (deadline) => port.hw.step(deadline) });
    assert.deepEqual(seen, [[1000, 160_000]]);
    assert.equal(emu.cycles(), 320_000);
  } finally { free(); }
});

/* run_until 在固件请求复位时提前返回（BROWSER.md：之后读 cycles()，不要自己加 n）：复位在固件请求的那个周期处理，时钟按实际走过的周期，网格相位不变 */
test('esp-emu: run_until stopping early at a restart request restarts at that cycle; the clock counts what ran and the batch grid keeps its phase', async () => {
  let cycles = 0; let restartAt = 6000; const requests = [];
  const emu = {
    ...fakeEsp(), cycles: () => cycles,
    run_until: (n) => { requests.push(n); cycles = Math.min(cycles + n, restartAt); return ''; },
    needs_restart: () => cycles >= restartAt, restart: () => { restartAt = Infinity; },
  };
  const { port, free } = createEmuPort({ makeEmulator: () => emu, emit: () => {}, chip: 'esp32c3', aliases: new Map() });
  createWorld({ circuit: await loadCircuit({ devices: [] }), port });
  port.powerOn();
  try {
    port.hw.step(75);
    assert.deepEqual(requests, [4000, 4000, 2000, 4000], 'the second request stopped at 6000 cycles; the next one finishes that 25 µs cell');
    assert.deepEqual(port.boot.report().restarts.map((r) => [r.start, r.cause]), [[2, 'firmware']]);
    assert.equal(port.nowUs(), 75);
  } finally { free(); }
});

/* 真实的 fault_report()（esp-emu 1.1.0，ESP32-C3，set_panic_intercept 打开时 setup() 里写空指针；节选） */
const C3_FAULT_REPORT = [
  'Firmware abort: Store access fault',
  'CPU fault at PC=0x42000068 after 2771137 cycles',
  'Backtrace:',
  '  #0  0x42000068 in _Z5setupv () at null_store_c3_esp32c3.ino:9',
  '  #1  0x4200714e in panic_handler () at components/esp_system/port/panic_handler.c:266',
  '  #2  0x3fc8ca68 in <unknown> ()',
  '  #3  0x40058900 in memset ()',
  '',
].join('\n');

test('esp-emu fault report: reason, PC and the backtrace frames (function, file, line) come from fault_report(); the text is kept as is', () => {
  assert.deepEqual(parseFaultReport(C3_FAULT_REPORT, 17_319.6), {
    at: 17.3, reason: 'Store access fault', pc: '0x42000068',
    backtrace: [
      { pc: '0x42000068', function: '_Z5setupv', file: 'null_store_c3_esp32c3.ino', line: 9 },
      { pc: '0x4200714e', function: 'panic_handler', file: 'components/esp_system/port/panic_handler.c', line: 266 },
      { pc: '0x3fc8ca68', function: null, file: null, line: null },
      { pc: '0x40058900', function: 'memset', file: null, line: null },
    ],
    report: C3_FAULT_REPORT,
  });
});

/* 模拟器停机（faulted）：run_until 在故障那一刻返回，之后什么也不跑。停机前的输出交给主机，故障记成 fault，运行以 stoppedBy 'fault' 结束 */
test('esp-emu: a fault that stops the machine ends the run at that cycle with the fault report; output before it is delivered', async () => {
  let cycles = 0; const faultAt = 10_000; let calls = 0;
  const emu = {
    ...fakeEsp(), cycles: () => cycles,
    run_until: (n) => { calls++; const from = cycles; cycles = Math.min(cycles + n, faultAt); return from < 8000 && cycles >= 8000 ? 'about to fault\n' : ''; },
    faulted: () => cycles >= faultAt, fault_report: () => C3_FAULT_REPORT,
  };
  let serial = '';
  const { port, free, fault } = createEmuPort({ makeEmulator: () => emu, emit: (t) => { serial += t; }, chip: 'esp32c3', aliases: new Map() });
  createWorld({ circuit: await loadCircuit({ devices: [] }), port });
  port.powerOn();
  try {
    await runPort({ port, durationUs: 1000, step: (deadline) => port.hw.step(deadline) });
    assert.deepEqual(port.stopped, { stoppedBy: 'fault', stoppedAtUs: 62.5 });
    assert.equal(calls, 3, 'nothing runs after the fault');
    assert.equal(serial, 'about to fault\n');
    assert.deepEqual([fault().at, fault().reason, fault().pc, fault().backtrace[0].function], [0.1, 'Store access fault', '0x42000068', '_Z5setupv']);
  } finally { free(); }
});

/* 一个周期都没走、也没有故障或复位请求：模拟器停在主机不知道的状态，再请求也不会前进——如实报错，不空转 */
test('esp-emu: run_until that advances nothing without a fault or a restart request is an engine error, not a busy loop', () => {
  const emu = { ...fakeEsp(), run_until: () => '' };
  const { port, free } = createEmuPort({ makeEmulator: () => emu, emit: () => {}, chip: 'esp32c3', aliases: new Map() });
  port.powerOn();
  try {
    assert.throws(() => port.hw.step(10), (e) => e.code === 'SIM_ENGINE_BROKEN' && /ran no cycles without a fault or a restart request/.test(e.message));
  } finally { free(); }
});

test('esp-emu ends a running CPU slice when the shim schedules a nearer RMT edge', () => {
  const payload = Buffer.alloc(10);
  payload[0] = 4; payload.writeUInt32LE(1_000_000, 1); payload[5] = 1;
  payload.writeUInt32LE(0x8000 | 800 | (200 << 16), 6);
  let output = `\x1eR${payload.toString('hex')}\n`;
  const makeEmulator = () => {
    const emu = fakeEsp();
    return { ...emu, run_until: (cycles) => { emu.run_until(cycles); const emitted = output; output = ''; return emitted; } };
  };
  const { port, free } = createEmuPort({ makeEmulator, emit: () => {}, chip: 'esp32c3', aliases: new Map() });
  port.powerOn();
  port.hw.step(3000);
  assert.equal(port.nowUs(), port.nextDueUs(), 'the slice stops at the newly scheduled edge');
  port.fireDue();
  assert.equal(port.level('GPIO4'), 1);
  port.driver('GPIO5', 1, null);
  const observed = [];
  port.onMcu('GPIO4', () => observed.push(port.mcu('GPIO5').out));
  port.powerOff();
  assert.deepEqual(observed, [null], 'halting RMT must not release only a subset of MCU pins before shutdown');
  free();
});

test('esp-emu cannot count time past a sub-batch observation or the scheduled RMT falling edge', async () => {
  const payload = Buffer.alloc(10);
  payload[0] = 4; payload.writeUInt32LE(1_000_000, 1); payload[5] = 1;
  payload.writeUInt32LE(0x8000 | 15 | (50 << 16), 6);
  let output = `\x1eR${payload.toString('hex')}\n`;
  const makeEmulator = () => {
    const emu = fakeEsp();
    return { ...emu, run_until: (cycles) => { emu.run_until(cycles); const emitted = output; output = ''; return emitted; } };
  };
  const { port, free } = createEmuPort({ makeEmulator, emit: () => {}, chip: 'esp32c3', aliases: new Map() });
  const events = [];
  const world = createWorld({ port, onEvent: (event) => events.push(event), circuit: await loadCircuit({
    devices: [{ id: 'relay', type: 'switch-actuator', kind: 'relay', activeLevel: 'high', minPulseUs: 10, pins: { pin: 'GPIO4' } }],
    expect: [{ device: 'relay', path: 'totalOnMs', from: 0, to: 0.038, mode: 'ever', min: 0.020 }],
    probes: [{ pin: 'GPIO4', path: 'totalHighMs', at: 0.038 }],
  }) });
  port.powerOn();
  try {
    await runPort({ port, durationUs: 125, step: (deadline) => port.hw.step(deadline) });
    assert.equal(world.checks()[0].ok, false, 'a 15 µs pulse cannot satisfy a 20 µs threshold');
    assert.deepEqual(world.probes()[0].values, [{ us: 38, value: 0.013 }]);
    assert.deepEqual(events.filter((event) => event.kind === 'switch-actuator').map(({ us, data }) => [us, data.on, data.totalOnMs]), [
      [35, true, 0.010], [40, false, 0.015],
    ]);
    assert.equal(world.report().relay.state.lastOnMs, 0.015);
    assert.equal(world.report().relay.state.totalOnMs, 0.015);
    assert.equal(port.nowUs(), 125);
  } finally { free(); }
});

test('esp-emu services a fractional-cycle input deadline before the next CPU cycle executes', async () => {
  const emu = fakeEsp(); // 160 cycles/µs: the first full cycle ends at 0.00625 µs.
  const { port, free } = createEmuPort({ makeEmulator: () => emu, emit: () => {}, chip: 'esp32c3', aliases: new Map() });
  const reads = [];
  port.at(0.004, () => reads.push([port.nowUs(), emu.cycles()]), PHASE.input);
  port.at(0.00625, () => reads.push([port.nowUs(), emu.cycles()]), PHASE.input);
  port.powerOn();
  try {
    await runPort({ port, durationUs: 0.0125, step: (deadline) => port.hw.step(deadline) });
    assert.deepEqual(reads, [[0.004, 0], [0.00625, 1]]);
    assert.equal(emu.cycles(), 2);
  } finally { free(); }
});

/* 根因回归（2026-11-15）：esp-emu 1.0.0 的 run_batch 在 WAITI 快进时落点随请求大小变，观测若截断批次就会扰动固件。观测不截批（1.1.0 的 run_until 落点与切分无关，这条约束仍保留：主机对输出的处理只在网格点）：
 * 加不加观测，run_until 的请求序列逐个相同；观测在批后按各自时刻补读，读到的是网格点交付之前的世界（与截在那一刻时相同），时刻是它自己的 */
test('esp-emu observeAcross: observations never split a CPU batch; they are read after it at their own instant and see the world before the grid point delivers', async () => {
  const runWith = async (observe) => {
    const emu = fakeEsp(); const requests = [];
    /* 每批写一个字的用户串口：只在网格点交给主机 */
    const makeEmulator = () => ({ ...emu, run_until: (n) => { requests.push(n); emu.run_until(n); return 'x'; } });
    let serial = '';
    const { port, free } = createEmuPort({ makeEmulator, emit: (t) => { serial += t; }, chip: 'esp32c3', aliases: new Map() });
    const seen = [];
    if (observe) for (const at of [3.3, 12.5, 24.99, 25, 31.0001, 77.7]) port.at(at, () => seen.push([at, port.nowUs(), serial.length]), PHASE.observe);
    port.at(40, () => {}, PHASE.input);
    port.powerOn();
    try { await runPort({ port, durationUs: 100, step: (deadline) => port.hw.step(deadline) }); } finally { free(); }
    return { requests, seen };
  };
  const plain = await runWith(false); const watched = await runWith(true);
  assert.deepEqual(watched.requests, plain.requests, 'the request sequence does not depend on observations');
  /* 25 µs 一个网格点（4000 周期）；40 µs 的输入定时器切开第二格 */
  assert.deepEqual(plain.requests, [4000, 2400, 1600, 4000, 4000]);
  assert.deepEqual(watched.seen, [[3.3, 3.3, 0], [12.5, 12.5, 0], [24.99, 24.99, 0], [25, 25, 1], [31.0001, 31.0001, 1], [77.7, 77.7, 4]],
    'each observation reads at its own instant; before 25 µs nothing is delivered yet, at 25 µs the first grid point has delivered, at 77.7 µs the grid points at 50 and 75 µs too (one character per batch, the 25–50 µs cell is cut at 40)');
});

test('esp-emu cannot present controlled evidence when run_until goes past its bound (the host deadline)', async () => {
  const emu = fakeEsp();
  const makeEmulator = () => ({ ...emu, run_until: (cycles) => emu.run_until(cycles + 1) });
  const { port, free } = createEmuPort({ makeEmulator, emit: () => {}, chip: 'esp32c3', aliases: new Map() });
  let observed = false;
  port.at(10, () => { observed = true; }, PHASE.observe);
  port.powerOn();
  try {
    await assert.rejects(runPort({ port, durationUs: 20, step: (deadline) => port.hw.step(deadline) }), {
      code: 'SIM_UNSUPPORTED', message: /ran 3201 cycles on esp32c3 for a run_until bound of 3200 at 0 µs, past the host deadline at 20 µs/,
      details: { engine: 'esp-emu', engineVersion: '1.6.0', chip: 'esp32c3', gap: 'deadline-overshoot', atUs: 0, deadlineUs: 20, asked: 3200, elapsed: 3201 },
    });
    assert.equal(observed, false);
  } finally { free(); }
});

test('esp-emu power cycle: the next cold boot loads the Flash the emulator held at power-off; a new port starts from the build image again', () => {
  /* 根因回归：断电曾直接 free()，再上电 makeEmulator() 装回构建产物的初始镜像，固件已提交的 NVS / Preferences 断电即丢 */
  const loaded = [];
  const makeEmulator = (image) => {
    loaded.push(image === undefined ? 'initial' : [...image]);
    const flash = new Uint8Array(image ?? [0, 0, 0, 0]);
    const emu = fakeEsp(flash);
    /* 每次启动固件往 Flash 里提交一次：第 0 字节加一 */
    return { ...emu, run_until: (n) => { flash[0]++; return emu.run_until(n); } };
  };
  const cycle = () => {
    const { port, free } = createEmuPort({ makeEmulator, emit: () => {}, chip: 'esp32c3', aliases: new Map() });
    port.powerOn(); port.hw.step(1);
    port.powerOff(); port.powerOn(); port.hw.step(2);
    port.powerOff(); port.powerOn(); port.hw.step(3);
    free();
  };
  cycle();
  assert.deepEqual(loaded, ['initial', [1, 0, 0, 0], [2, 0, 0, 0]]);
  loaded.length = 0;
  cycle();
  assert.deepEqual(loaded, ['initial', [1, 0, 0, 0], [2, 0, 0, 0]], 'another run (a new port) starts from the build image');
});

test('event us is the simulation clock: the end-of-run publish after esp-emu is freed keeps the last simulated time', async () => {
  /* rccar 回归：设备整次运行只在结束时发布，事件曾带 us 0（释放模拟器后时钟退回空闲起点），宿主看到时间倒流 */
  const { port, free } = createEmuPort({ makeEmulator: fakeEsp, emit: () => {}, chip: 'esp32c3', aliases: new Map() });
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'm', type: 'h-bridge', chip: 'tb6612fng', pins: { ain1: 'GPIO0', ain2: 'GPIO1', pwma: 'GPIO10' } }] }), port, onEvent: (e) => events.push(e) });
  port.powerOn();
  port.hw.step(2_000_000);
  free();
  assert.equal(port.nowUs(), 2_000_000, 'clock stays at the last simulated time');
  w.finish();
  const motor = events.filter((e) => e.device === 'm');
  assert.deepEqual(motor.map((e) => e.us), [2_000_000], 'the end-of-run publish carries the time the run ended at');
});

/* 启动事实（HOST_CONTRACT §4.1 boot）：固件自己重启（esp-emu needs_restart）是新的一次启动，替身在 setup() 入口的 Z 帧才算进了 setup */
test('boot: a firmware restart on esp-emu is a new start; setup() counts only when the shim reports it after that start', async () => {
  let restartAt = Infinity; let out = '';
  const makeEmulator = () => {
    const emu = fakeEsp(); const base = emu.run_until;
    return { ...emu, run_until: (n) => { base(n); const o = out; out = ''; return o; }, needs_restart: () => emu.cycles() >= restartAt, restart: () => { restartAt = Infinity; } };
  };
  const { port, free } = createEmuPort({ makeEmulator, emit: () => {}, chip: 'esp32s3', aliases: new Map() });
  createWorld({ circuit: await loadCircuit({ devices: [] }), port });
  port.powerOn();
  out = '\x1eZ\n'; port.hw.step(1000);
  assert.deepEqual([port.boot.report().setup, port.boot.report().starts], [true, 1]);
  restartAt = 0; port.hw.step(2000);
  free();
  const { restarts, ...boot } = port.boot.report();
  assert.deepEqual(boot, { level: 'library', via: 'hal-shim', setup: false, setupAt: null, starts: 2, setupEntries: 1, panics: [] });
  /* 新的那次启动没走到 setup()，固件没机会报 esp_reset_reason()：原因如实是 unknown，算意外重启 */
  assert.deepEqual(restarts, [{ at: restarts[0].at, start: 2, cause: 'firmware', reason: 'unknown', idfReason: null, panic: null, unexpected: true }]);
  assert.deepEqual(port.runWarnings().map((w) => w.driver), ['boot', 'restart']);
});

test('boot: only runs with a circuit carry it; without the shim it is unverifiable, not a guess', async () => {
  const circuit = await loadCircuit(mixed);
  assert.deepEqual(bootResult(null, { declared: null }), {});
  const plan = planCircuit({ engine: 'renode', circuit, policy: 'report' });
  assert.deepEqual(bootResult(null, plan).boot, { level: 'unverifiable', setup: null, reason: 'the circuit could not be attached, so the firmware ran without the shim that reports entering setup()' });
  const { port } = bench();
  const r = bootResult({ port }, { declared: circuit }).boot;
  assert.deepEqual([r.level, r.setup], ['unverifiable', null]);
  assert.match(r.reason, /^fake does not report/);
});

/* ---------------- 运行种子与随机数事实（HOST_CONTRACT §17） ---------------- */
test('seed: a run seed is a non-negative safe integer, checked before anything is built; none means the fixed default', async () => {
  for (const seed of [-1, 1.5, 2 ** 53, NaN, Infinity, '7', null, 7n, {}, true]) {
    const usage = (e) => e.code === 'USAGE' && e.exit === 2 && /^seed must be a non-negative safe integer/.test(e.message) && Boolean(e.fix);
    await assert.rejects(simulate({}, { sketch: '.', fqbn: 'arduino:avr:uno', seed }), usage, `simulate seed ${String(seed)}`);
    await assert.rejects(simulateCmake({}, { sketch: '.', seed }), usage, `simulateCmake seed ${String(seed)}`);
  }
  assert.equal(DEFAULT_SEED, 0);
  assert.deepEqual([seedOf(undefined), seedOf(0), seedOf(42), seedOf(Number.MAX_SAFE_INTEGER)], [DEFAULT_SEED, 0, 42, Number.MAX_SAFE_INTEGER]);
});

test('random: the shim reports the run seed at library level; without the shim the result says so instead of naming a seed', async () => {
  const hw = { nowUs: () => 0, input: () => {}, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const { port } = createEspPort({ engine: 'esp-emu', chip: 'esp32c3', seed: 42, hw, write: () => {}, onConsole: () => {} });
  assert.deepEqual(randomResult({ port }, 'esp-emu'), { random: { level: 'library', via: 'hal-shim', seed: 42 } });
  /* ESP32 族不接电路：固件里没有替身，随机数来自模拟器自己的随机数寄存器 */
  for (const engine of ['esp-emu', 'qemu']) {
    const bare = randomResult(null, engine).random;
    assert.deepEqual([bare.level, bare.seed], ['unverifiable', null]);
    assert.match(bare.reason, /without the shim .* only when the simulation has a circuit/);
  }
  /* 其余引擎没有替身：接不接电路都不受种子控制 */
  const { port: plain } = bench();
  for (const world of [{ port: plain }, null]) {
    for (const engine of ['avr8js', 'rp2040js', 'renode']) {
      const r = randomResult(world, engine).random;
      assert.deepEqual([r.level, r.seed], ['unverifiable', null]);
      assert.match(r.reason, engine === 'avr8js' ? /^AVR has no hardware random number generator/ : new RegExp(`^${engine} does not seed`));
    }
  }
});

test('random: every start of one run fetches its own seed (power-on, firmware restart, power cycle); the same run seed hands out the same seeds again', async () => {
  const frames = '\x1eZ\n\x1er\n';
  const run = async (seed) => {
    let restartAt = Infinity; let out = ''; const replies = [];
    const makeEmulator = () => {
      const emu = fakeEsp(); const base = emu.run_until;
      return {
        ...emu, uart_input: (b) => replies.push(Buffer.from(Buffer.from(b).toString('latin1').slice(1).trim(), 'hex').readBigUInt64LE()),
        run_until: (n) => { base(n); const o = out; out = ''; return o; }, needs_restart: () => emu.cycles() >= restartAt, restart: () => { restartAt = Infinity; },
      };
    };
    const { port, free } = createEmuPort({ makeEmulator, emit: () => {}, chip: 'esp32s3', aliases: new Map(), seed });
    createWorld({ circuit: await loadCircuit({ devices: [] }), port });
    port.powerOn();
    out = frames; port.hw.step(1000);
    restartAt = 0; port.hw.step(2000);
    out = frames; port.hw.step(3000);
    port.powerOff(); port.powerOn();
    out = frames; port.hw.step(4000);
    free();
    return { replies, starts: port.boot.report().starts, random: port.random.report() };
  };
  const a = await run(1234567);
  /* SplitMix64 的公开参考输出（种子 1234567 的前三个）：第 1、2、3 次启动各取一个 */
  assert.deepEqual(a, { replies: [6457827717110365317n, 3203168211198807973n, 9817491932198370423n], starts: 3, random: { level: 'library', via: 'hal-shim', seed: 1234567 } });
  assert.deepEqual(await run(1234567), a);
  const other = await run(7);
  assert.equal(other.replies.filter((seed) => a.replies.includes(seed)).length, 0, 'another run seed shares no boot seed');
  assert.deepEqual((await run(undefined)).random, { level: 'library', via: 'hal-shim', seed: DEFAULT_SEED });
});

/* ---------------- 动态频率时钟、零开销 cosim 守卫、故障回溯补齐、clockProfile 与 wifiProbe ---------------- */
test('esp-emu dynamic CPU frequency: emulated_us() tracks 160 -> 80 MHz and 160 -> 240 MHz changes accurately without deadline-overshoot or grid drift', async () => {
  for (const [targetPerUs, switchAtCycle] of [[80, 16_000], [240, 16_000]]) {
    let cycles = 0; let perUs = 160; let accUs = 0; const requests = [];
    const emu = {
      ...fakeEsp(),
      cycles_per_us: () => perUs,
      cycles: () => cycles,
      emulated_us: () => Math.floor(accUs),
      run_until: (n) => {
        requests.push(n);
        if (cycles < switchAtCycle && cycles + n >= switchAtCycle) {
          const first = switchAtCycle - cycles;
          const rest = n - first;
          accUs += first / perUs;
          perUs = targetPerUs;
          accUs += rest / perUs;
        } else {
          accUs += n / perUs;
        }
        cycles += n;
        return '';
      },
      restart: () => { cycles = 0; perUs = 160; accUs = 0; },
    };
    const { port, free } = createEmuPort({ makeEmulator: () => emu, emit: () => {}, chip: 'esp32s3', aliases: new Map() });
    const seen = [];
    port.at(200, () => seen.push(port.nowUs()), PHASE.input);
    port.powerOn();
    try {
      await runPort({ port, durationUs: 500, step: (deadline) => port.hw.step(deadline) });
      assert.equal(seen.length, 1);
      assert.ok(Math.abs(seen[0] - 200) < 1e-6, `input deadline at 200 us landed at ${seen[0]}`);
      assert.ok(Math.abs(port.nowUs() - 500) < 1e-6, `ended at ${port.nowUs()} us`);
      /* 100 us at 160 MHz (16 000 cycles) + 400 us at targetPerUs */
      const wantCycles = 16_000 + 400 * targetPerUs;
      assert.equal(cycles, wantCycles, `ran ${cycles} cycles for 100 us @ 160 MHz + 400 us @ ${targetPerUs} MHz`);
    } finally { free(); }
  }
});

test('esp-emu zero-overhead cosim guard: skips all cosim WASM calls when no analog or camera device is attached', async () => {
  let cosimCalls = 0;
  const emu = {
    ...fakeEsp(),
    cosim_awaiting_device: () => { cosimCalls++; return false; },
    cosim_service: () => { cosimCalls++; },
    cosim_take_outbound: () => { cosimCalls++; return new Uint8Array(0); },
  };
  const { port, free } = createEmuPort({ makeEmulator: () => emu, emit: () => {}, chip: 'esp32s3', aliases: new Map() });
  port.powerOn();
  try {
    await runPort({ port, durationUs: 1000, step: (deadline) => port.hw.step(deadline) });
    assert.equal(cosimCalls, 0, 'no cosim methods called while cosim is not attached');
  } finally { free(); }
});

test('enrichFaultReport resolves <unknown> and bare-PC backtrace frames from ELF functions while keeping existing symbols', () => {
  const raw = [
    'CPU fault at PC=0x42000104 after 5000 cycles',
    'Backtrace:',
    '  #0  0x42000104 in <unknown> ()',
    '  #1  0x42000220',
    '  #2  0x40058900 in memset ()',
    '  #3  0x3fc80000 in <unknown> ()',
  ].join('\n');
  const parsed = parseFaultReport(raw, 2500);
  const funcs = [
    { addr: 0x42000100, size: 0x40, name: '_Z4loopv' },
    { addr: 0x42000200, size: 0x80, name: 'app_main' },
  ];
  const enriched = enrichFaultReport(parsed, funcs);
  assert.deepEqual(enriched.backtrace.map((f) => [f.pc, f.function]), [
    ['0x42000104', '_Z4loopv'],
    ['0x42000220', 'app_main'],
    ['0x40058900', 'memset'],
    ['0x3fc80000', null],
  ]);
});

test('resolveClockProfile & wifiProbeOf: default rules and upfront validation', () => {
  assert.equal(resolveClockProfile({ engine: 'esp-emu', mcu: 'esp32s3', fqbn: 'esp32:esp32:esp32s3' }), 'fast-80');
  assert.equal(resolveClockProfile({ engine: 'esp-emu', mcu: 'esp32c3', fqbn: 'esp32:esp32:esp32c3' }), 'fast-80');
  assert.equal(resolveClockProfile({ engine: 'esp-emu', mcu: 'esp32', fqbn: 'esp32:esp32:esp32' }), 'fast-80');
  assert.equal(resolveClockProfile({ engine: 'esp-emu', mcu: 'esp32s3', fqbn: 'esp32:esp32:esp32s3:CPUFreq=240' }), 'native');
  assert.equal(resolveClockProfile({ engine: 'esp-emu', mcu: 'esp32s3', fqbn: 'esp32:esp32:esp32s3', clockProfile: 'native' }), 'native');
  assert.equal(resolveClockProfile({ engine: 'esp-emu', mcu: 'esp32s3', fqbn: 'esp32:esp32:esp32s3:CPUFreq=240', clockProfile: 'fast-80' }), 'fast-80');
  assert.equal(resolveClockProfile({ engine: 'esp-emu', mcu: 'esp32c6', fqbn: 'esp32:esp32:esp32c6' }), 'native');
  assert.equal(resolveClockProfile({ engine: 'qemu', mcu: 'esp32', fqbn: 'esp32:esp32:esp32' }), 'native');
  assert.throws(() => resolveClockProfile({ engine: 'esp-emu', mcu: 'esp32s3', clockProfile: 'turbo' }), (e) => e.code === 'USAGE');

  assert.equal(wifiProbeOf(undefined), null);
  assert.equal(wifiProbeOf(false), null);
  assert.deepEqual(wifiProbeOf(true), { settleMs: 150 });
  assert.deepEqual(wifiProbeOf({}), { settleMs: 150 });
  assert.deepEqual(wifiProbeOf({ settleMs: 80 }), { settleMs: 80 });
  assert.throws(() => wifiProbeOf({ settleMs: -1 }), (e) => e.code === 'USAGE');
  assert.throws(() => wifiProbeOf('yes'), (e) => e.code === 'USAGE');
});

test('wifiProbe early-stop: immediate on match or STA_CONNECTED, settle window with single reset on mismatch, full duration if silent', async () => {
  const credFrame = (ssid, pass, auth = 3) => `\x1eV${Buffer.from([0, 0, auth, ssid.length, ...Buffer.from(ssid), pass.length, ...Buffer.from(pass), 0]).toString('hex')}\n`;
  const connFrame = (ssid) => `\x1eV${Buffer.from([2, 1, 3, ssid.length, ...Buffer.from(ssid)]).toString('hex')}\n`;
  const makeProbeRun = async (events, aps = [{ id: 'ap', type: 'wifi-ap', params: { ssid: 'LabAP', password: 'password123', auth: 'wpa2-psk' } }], settleMs = 150) => {
    let t = 0;
    const hw = { nowUs: () => t, input: () => {}, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
    const { port, hostlink } = createEspPort({ engine: 'esp-emu', chip: 'esp32s3', hw, write: () => {}, onConsole: () => {} });
    port.powered = true;
    attachWifiProbe({ port, circuit: { devices: aps }, settleMs });
    for (const [atUs, text] of events) port.at(atUs, () => hostlink.feed(text));
    const endUs = 3_000_000;
    while (!port.stopped && t < endUs) {
      const next = Math.min(port.nextDueUs(), endUs);
      t = next;
      port.fireDue();
    }
    return { stopped: port.stopped, creds: port.radio.report().credentials };
  };

  /* 1. Empty SSID ignored; matching STA credentials stop immediately */
  const matched = await makeProbeRun([[100_000, credFrame('', '')], [300_000, credFrame('LabAP', 'password123')]]);
  assert.deepEqual(matched.stopped, { stoppedBy: 'wifi-probe', stoppedAtUs: 300_000 });

  /* 2. STA_CONNECTED stops immediately even without matching credential frame */
  const connected = await makeProbeRun([[250_000, connFrame('LabAP')]]);
  assert.deepEqual(connected.stopped, { stoppedBy: 'wifi-probe', stoppedAtUs: 250_000 });

  /* 3. Mismatch schedules settleMs window and stops when it expires */
  const mismatch = await makeProbeRun([[200_000, credFrame('WrongAP', 'password123')]]);
  assert.deepEqual(mismatch.stopped, { stoppedBy: 'wifi-probe', stoppedAtUs: 350_000 });

  /* 4. Multi-SSID fallback resets settle window ONCE (3rd mismatch does not extend again) */
  const multi = await makeProbeRun([
    [200_000, credFrame('FirstAP', 'password123')],
    [280_000, credFrame('SecondAP', 'password123')],
    [360_000, credFrame('ThirdAP', 'password123')],
  ]);
  assert.deepEqual(multi.stopped, { stoppedBy: 'wifi-probe', stoppedAtUs: 430_000 });
  assert.deepEqual(multi.creds.map((c) => c.ssid), ['FirstAP', 'SecondAP', 'ThirdAP']);

  /* 5. No STA credentials -> runs until duration */
  const silent = await makeProbeRun([]);
  assert.equal(silent.stopped, undefined);
});

test('esp-emu clears all 64 GPIO input bits to false on boot and firmware restart before replaying wired inputs', async () => {
  const levels = new Array(64).fill(true);
  let restartAt = Infinity;
  const makeEmulator = () => {
    const emu = fakeEsp(); const base = emu.run_until;
    return {
      ...emu,
      gpio_set_input: (pin, high) => { levels[pin] = Boolean(high); },
      run_until: (n) => base(n),
      needs_restart: () => emu.cycles() >= restartAt,
      restart: () => { restartAt = Infinity; levels.fill(true); },
    };
  };
  const { port, free } = createEmuPort({ makeEmulator, emit: () => {}, chip: 'esp32s3', aliases: new Map() });
  port.drive('GPIO4', 1);
  port.powerOn();
  assert.equal(levels[4], true, 'wired high pin replayed after boot clear');
  assert.equal(levels[5], false, 'unwired pin cleared to low at boot instead of staying stuck high');
  restartAt = 4000;
  port.hw.step(50);
  free();
  assert.equal(levels[4], true, 'wired high pin replayed after firmware restart');
  assert.equal(levels[5], false, 'unwired pin cleared to low after firmware restart');
});
