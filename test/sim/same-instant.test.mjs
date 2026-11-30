/**
 * [INPUT]: 世界层（createWorld）+ 受控时钟的假端口（McuPort + runPort，关电时 CPU 不执行、运行循环一步走到下一个定时器或终点）。
 * [OUTPUT]: 验证运行中注入的同刻追加（HOST_CONTRACT §5.2）：pump 应用刺激时由事件回调同步 send 的刺激在同一仿真时刻、按发出顺序紧接着生效（断电回调里立即上电、上电回调里再打字），
 *           不会被关电快进推到终点；回调无限追加时以 SIM_STIMULUS_LOOP 有界失败。
 * [POS]: sim/world 注入语义的单元回归；不跑固件。固件级证据在 espemu-storage.firmware.test.mjs（esp-emu）与 firmware.test.mjs（avr8js）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort, runPort } from '../../src/sim/world/port.mjs';
import { MAX_FOLLOW_UP_DEPTH, createWorld } from '../../src/sim/world/world.mjs';

/* 受控时钟的假引擎：step 把时钟推到目标并记下 CPU 执行过的区间，固件在 21 ms 时“打印”一行（宿主据此注入） */
function bench({ onFirmwareLine = () => {} } = {}) {
  let t = 0; let printed = false;
  const ran = []; const typed = []; const boots = [];
  const hw = {
    nowUs: () => t, input: () => {}, boot: () => boots.push(t), halt: () => {}, idleTo: (us) => { t = us; },
    console: (bytes) => typed.push([t, bytes.toString('utf8')]),
    step: (target) => {
      ran.push([t, target]);
      if (!printed && t < 21_000 && target >= 21_000) { t = 21_000; printed = true; onFirmwareLine(); return; }
      t = target;
    },
  };
  const port = new McuPort({ engine: 'fake', caps: ['gpio-out', 'gpio-in'], resolve: (n) => n, hw });
  return { port, ran, typed, boots };
}

async function follow(onEvent, durationUs = 20_000_000) {
  let world;
  const b = bench({ onFirmwareLine: () => world.send({ power: false }) });
  const events = [];
  world = createWorld({ circuit: await loadCircuit({ devices: [] }), port: b.port, onEvent: (e) => { events.push(e); onEvent(e, world); } });
  b.port.powerOn();
  const run = runPort({ port: b.port, durationUs, before: () => world.pump(), step: (us) => b.port.hw.step(us) });
  return { ...b, events, run };
}

const powerEvents = (events) => events.filter((e) => e.kind === 'power').map((e) => [e.us, e.data.on]);

test('a power-on sent from the power-off callback takes effect at the same instant instead of being fast-forwarded past', async () => {
  const f = await follow((e, w) => { if (e.kind === 'power' && !e.data.on) w.send({ power: true }); });
  await f.run;
  assert.deepEqual(powerEvents(f.events), [[21_000, false], [21_000, true]]);
  assert.deepEqual(f.boots, [0, 21_000], 'the follow-up power-on cold-boots the firmware at the power-off instant');
  assert.equal(f.port.powered, true);
  assert.ok(f.ran.some(([from]) => from >= 21_000), 'the CPU executes again after the power cycle');
  assert.equal(f.port.nowUs(), 20_000_000);
});

test('same-instant follow-ups chain in send order: power-off → power-on → console, all at the power-off instant', async () => {
  const f = await follow((e, w) => {
    if (e.kind !== 'power') return;
    if (!e.data.on) w.send({ power: true });
    else { w.send({ console: 'a' }); w.send({ console: 'b' }); }
  }, 100_000);
  await f.run;
  assert.deepEqual(f.events.filter((e) => e.us === 21_000).map((e) => `${e.kind}${e.kind === 'power' ? `:${e.data.on}` : ''}`),
    ['power:false', 'runtime-started', 'power:true']);
  assert.deepEqual(f.typed, [[21_000, 'a'], [21_000, 'b']], 'console bytes reach the freshly booted firmware in send order');
});

test('a host that re-injects on every event of its own injections fails with SIM_STIMULUS_LOOP after a bounded depth', async () => {
  let power = 0;
  const f = await follow((e, w) => { if (e.kind === 'power') { power++; w.send({ power: !e.data.on }); } });
  await assert.rejects(f.run, (err) => err.code === 'SIM_STIMULUS_LOOP' && err.details.us === 21_000 && err.details.depth === MAX_FOLLOW_UP_DEPTH);
  assert.equal(power, MAX_FOLLOW_UP_DEPTH + 1, 'the triggering stimulus plus every allowed follow-up generation ran, then the loop stopped');
});
