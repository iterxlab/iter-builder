/**
 * [INPUT]: 依赖 ./fake-platform 的离线假平台（fakeContext 预装平台与工具）、src/context.mjs 的 createContext、src/build/index.mjs 的 build、src/build/progress.mjs 的 buildProgress、
 *          src/sim/simtime.mjs 的 simClock、src/sim/engines/avr.mjs 的 runAvr（可选依赖 avr8js）、src/core/log.mjs；
 * [OUTPUT]: 结构化进度事件的离线回归：冷构建的 phase 顺序（discover → sketch → libraries → core → link → image → done）与每阶段最终 units 计数，
 *           无改动重编（链接戳命中，没有 link / image，单元 upToDate）、另一构建目录从全局缓存 restored；设备版与仿真版并行构建的事件带可区分的 variant、
 *           共同的库单元合计只编一次（另一边 restored，含等对方编完后复制的）；units 节流（假时钟：间隔 ≥ 窗口、被压下的变化在窗口末补发、最终计数必发）；
 *           simtime 的速率与目标（假时钟）、avr8js 实跑时运行中与结束时都有 simtime；宿主自带的残缺日志对象被补全；事件里没有绝对路径。
 * [POS]: test 的进度合同测试；桌面端据这些事件显示“正在编译哪个库 · 12/40 · 仿真 1.2 s / 5 s”，并判断长任务是在走还是卡住。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { build } from '../src/build/index.mjs';
import { buildProgress } from '../src/build/progress.mjs';
import { DEP_SETTLE_MS } from '../src/build/objcache.mjs';
import { createContext } from '../src/context.mjs';
import { FQBN, fakeContext } from './fake-platform.mjs';
import { eventLogger, LOGGER_METHODS } from '../src/core/log.mjs';
import { simClock } from '../src/sim/simtime.mjs';

const CORE_UNITS = 2; // cores/arduino 的 main.cpp、wiring.c
const LIB_UNITS = 2; // Foo 的 Foo.cpp、extra.cpp

/* 一个独立的 ITERB_HOME + sketch（含一个本地库），平台与工具先装好、源文件写完后等过 DEP_SETTLE_MS（否则新写的依赖不入全局缓存） */
async function world() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-progress-'));
  const events = [];
  const ctx = await fakeContext(root, (e) => events.push(e));
  const sketch = path.join(root, 'x');
  const lib = path.join(sketch, 'libraries', 'Foo');
  await fs.mkdir(path.join(lib, 'src'), { recursive: true });
  await fs.writeFile(path.join(sketch, 'x.ino'), '#include <Foo.h>\nvoid setup() {}\nvoid loop() {}\n');
  await fs.writeFile(path.join(lib, 'library.properties'), 'name=Foo\nversion=1.0.0\narchitectures=*\n');
  await fs.writeFile(path.join(lib, 'src', 'Foo.h'), '#pragma once\n');
  await fs.writeFile(path.join(lib, 'src', 'Foo.cpp'), '#include "Foo.h"\nint foo;\n');
  await fs.writeFile(path.join(lib, 'src', 'extra.cpp'), 'int extra;\n');
  await new Promise((r) => setTimeout(r, DEP_SETTLE_MS + 150));
  events.length = 0;
  const run = (name, variant) => build(ctx, { sketch, fqbn: FQBN, platformVersion: '1.0.0', buildDir: path.join(root, 'builds', name), ...(variant ? { variant } : {}) });
  return { root, ctx, events, run };
}

const of = (events, type, variant) => events.filter((e) => e.type === type && (!variant || e.variant === variant));
const phases = (events, variant) => of(events, 'phase', variant).map((e) => e.phase);
const finalUnits = (events, phase, variant) => of(events, 'units', variant).filter((e) => e.phase === phase).at(-1);

test('a cold build reports every phase in order and a final unit count per compile phase; a rebuild skips link and image', async () => {
  const w = await world();
  const r = await w.run('a');
  assert.deepEqual(phases(w.events), ['discover', 'sketch', 'libraries', 'core', 'link', 'image', 'done']);
  for (const e of [...of(w.events, 'phase'), ...of(w.events, 'units')]) {
    assert.equal(e.scope, 'build'); assert.equal(e.variant, 'device'); assert.equal(e.sketch, 'x'); assert.equal(e.fqbn, FQBN);
    assert.equal(typeof e.t, 'number');
  }
  assert.equal(of(w.events, 'phase').find((e) => e.phase === 'libraries').label, '1 library');
  const sk = finalUnits(w.events, 'sketch'); const lb = finalUnits(w.events, 'libraries'); const core = finalUnits(w.events, 'core');
  assert.deepEqual({ ...sk, t: 0 }, { ...sk, t: 0, phase: 'sketch', done: 1, total: 1, compiled: 1, restored: 0, upToDate: 0, current: null });
  assert.deepEqual([lb.done, lb.total, lb.compiled, lb.restored, lb.current], [LIB_UNITS, LIB_UNITS, LIB_UNITS, 0, null]);
  assert.deepEqual([core.done, core.total, core.compiled, core.restored], [CORE_UNITS, CORE_UNITS, CORE_UNITS, 0]);
  /* 计数与构建结果一致 */
  assert.equal(r.compiled.libraries, lb.compiled); assert.equal(r.compiled.core, core.compiled); assert.equal(r.compiled.sketch, sk.compiled);
  /* 单元事件只在它的阶段内：每个 units 都在同名 phase 之后、下一个 phase 之前 */
  let current = null;
  for (const e of w.events) {
    if (e.type === 'phase') current = e.phase;
    if (e.type === 'units') assert.equal(e.phase, current, 'units belong to the phase in progress');
  }
  /* 库阶段的 current 是库名，不是路径 */
  for (const e of of(w.events, 'units').filter((x) => x.phase === 'libraries' && x.current)) assert.equal(e.current, 'Foo');
  const text = JSON.stringify(w.events.filter((e) => ['phase', 'units'].includes(e.type)));
  assert.ok(!text.includes(w.root.replace(/\\/g, '\\\\')) && !text.includes(w.root), 'no absolute paths in progress events');

  /* 无改动重编：链接戳命中，没有 link / image；每个单元 upToDate；core 归档的键没变，不编译、没有 core 的 units */
  w.events.length = 0;
  await w.run('a');
  assert.deepEqual(phases(w.events), ['discover', 'sketch', 'libraries', 'core', 'done']);
  assert.deepEqual([finalUnits(w.events, 'sketch').upToDate, finalUnits(w.events, 'libraries').upToDate], [1, LIB_UNITS]);
  assert.equal(finalUnits(w.events, 'core'), undefined);

  /* 另一个构建目录：库单元从全局目标文件缓存复制（restored），core 整体命中 core 缓存 */
  w.events.length = 0;
  await w.run('b');
  const lb2 = finalUnits(w.events, 'libraries');
  assert.deepEqual([lb2.done, lb2.compiled, lb2.restored], [LIB_UNITS, 0, LIB_UNITS]);
  assert.deepEqual(phases(w.events), ['discover', 'sketch', 'libraries', 'core', 'link', 'image', 'done']);
});

test('concurrent device and simulation builds tag their events; shared library units compile once in total', async () => {
  const w = await world();
  await Promise.all([w.run('device', 'device'), w.run('sim', 'sim')]);
  const variants = new Set([...of(w.events, 'phase'), ...of(w.events, 'units')].map((e) => e.variant));
  assert.deepEqual([...variants].sort(), ['device', 'sim']);
  for (const v of ['device', 'sim']) assert.deepEqual(phases(w.events, v), ['discover', 'sketch', 'libraries', 'core', 'link', 'image', 'done'], v);
  const libs = ['device', 'sim'].map((v) => finalUnits(w.events, 'libraries', v));
  assert.equal(libs[0].compiled + libs[1].compiled, LIB_UNITS, 'each shared library unit compiled once across both builds');
  assert.equal(libs[0].restored + libs[1].restored, LIB_UNITS, 'the other build restored it (after waiting or from the cache)');
  /* core：要么两边都未命中（一边编、一边等它后复制），要么后到的整体命中 core 缓存；合计每个单元只编一次 */
  const cores = ['device', 'sim'].map((v) => finalUnits(w.events, 'core', v)).filter(Boolean);
  assert.equal(cores.reduce((n, e) => n + e.compiled, 0), CORE_UNITS);
  await assert.rejects(build(w.ctx, { sketch: path.join(w.root, 'x'), fqbn: FQBN, variant: 'emulator' }), (e) => e.code === 'USAGE');
});

/* ---------------- 节流：假时钟 + 假定时器 ---------------- */
function fakeTime() {
  let now = 0; const queue = []; let seq = 0;
  return {
    now: () => now,
    timers: {
      setTimeout: (fn, ms) => { const h = { at: now + ms, fn, id: seq++ }; queue.push(h); return h; },
      clearTimeout: (h) => { const i = queue.indexOf(h); if (i >= 0) queue.splice(i, 1); },
      setInterval: (fn, ms) => { const h = { at: now + ms, fn, every: ms, id: seq++ }; queue.push(h); return h; },
      clearInterval: (h) => { const i = queue.indexOf(h); if (i >= 0) queue.splice(i, 1); },
    },
    advance(to) {
      for (;;) {
        queue.sort((a, b) => a.at - b.at || a.id - b.id);
        const h = queue[0];
        if (!h || h.at > to) break;
        now = h.at;
        if (h.every) h.at += h.every; else queue.shift();
        h.fn();
      }
      now = to;
    },
  };
}

test('units events are throttled per build, the latest state is sent at the end of a window, the final count always goes out', () => {
  const clock = fakeTime(); const sent = [];
  const p = buildProgress({ phase: () => {}, units: (e) => sent.push({ at: clock.now(), ...e }) }, { variant: 'device', sketch: 'x', fqbn: FQBN, intervalMs: 500, now: clock.now, timers: clock.timers });
  const u = p.units('libraries', 100);
  for (let i = 0; i < 100; i++) {
    clock.advance(i * 10);
    u.begin(`Lib${i}`);
    u.end(`Lib${i}`, i % 3 ? 'compiled' : 'restored');
  }
  clock.advance(995);
  u.finish();
  const throttled = sent.slice(0, -1);
  for (let i = 1; i < throttled.length; i++) assert.ok(throttled[i].at - throttled[i - 1].at >= 500, `events ${i - 1}/${i} are a window apart`);
  assert.ok(sent.length <= Math.ceil(995 / 500) + 2, `at most one per window plus the final (${sent.length})`);
  assert.equal(sent[0].done, 0, 'the total is known right away');
  assert.ok(throttled.some((e) => e.at === 500 && e.done > 0), 'a suppressed change is sent at the end of the window');
  const last = sent.at(-1);
  assert.deepEqual([last.done, last.total, last.compiled, last.restored, last.current], [100, 100, 66, 34, null]);
  for (let i = 1; i < sent.length; i++) assert.ok(sent[i].done >= sent[i - 1].done, 'counts never go back');
  /* finish 之后不再有补发 */
  clock.advance(5000);
  assert.equal(sent.at(-1), last);

  /* current：最近开始、仍在编译的单元 */
  const s2 = [];
  const p2 = buildProgress({ phase: () => {}, units: (e) => s2.push(e) }, { variant: 'sim', intervalMs: 0, now: clock.now, timers: clock.timers });
  const v = p2.units('core', 3);
  v.begin('a.c'); v.begin('b.c');
  assert.equal(s2.at(-1).current, 'b.c');
  v.end('b.c', 'compiled');
  assert.equal(s2.at(-1).current, 'a.c');
  v.end('a.c', 'compiled'); v.end('c.c', 'upToDate');
  assert.deepEqual([s2.at(-1).current, s2.at(-1).upToDate, s2.at(-1).done], [null, 1, 3]);
});

test('simtime: periodic virtual time with the speed over the last interval, a final value on stop, null target without a duration', () => {
  const clock = fakeTime(); const sent = [];
  let virtual = 0;
  const start = simClock({ simtime: (e) => sent.push(e) }, { targetMs: 5000, clock: 'virtual', now: clock.now, timers: clock.timers });
  const stop = start(() => virtual);
  assert.deepEqual(sent, [{ clock: 'virtual', virtualMs: 0, targetMs: 5000, speed: null }], 'the start is reported before the first step, so a host sees a run that hangs in it');
  virtual = 500; clock.advance(1000);
  virtual = 2500; clock.advance(2000);
  assert.deepEqual(sent.slice(1), [
    { clock: 'virtual', virtualMs: 500, targetMs: 5000, speed: 0.5 },
    { clock: 'virtual', virtualMs: 2500, targetMs: 5000, speed: 2 },
  ]);
  virtual = 2600; clock.advance(2250);
  stop(); stop();
  assert.deepEqual(sent.at(-1), { clock: 'virtual', virtualMs: 2600, targetMs: 5000, speed: 0.4 });
  assert.equal(sent.length, 4, 'stop sends one final value, once');
  clock.advance(10_000);
  assert.equal(sent.length, 4, 'nothing after stop');

  const wall = [];
  const stopWall = simClock({ simtime: (e) => wall.push(e) }, { targetMs: Infinity, clock: 'wall', now: clock.now, timers: clock.timers })(() => 0);
  stopWall();
  assert.deepEqual(wall, Array(2).fill({ clock: 'wall', virtualMs: 0, targetMs: null, speed: null }));
});

test('simtime from a real avr8js run: reported while running and once at the end', async (t) => {
  let runAvr;
  try { ({ runAvr } = await import('../src/sim/engines/avr.mjs')); await import('avr8js'); } catch { t.skip('avr8js not installed'); return; }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-simtime-'));
  const hexFile = path.join(dir, 'loop.hex');
  await fs.writeFile(hexFile, ':02000000FFCF30\n:00000001FF\n'); // rjmp .-2：原地循环
  const sent = [];
  const simtime = simClock({ simtime: (e) => sent.push(e) }, { targetMs: 400, clock: 'virtual', intervalMs: 20 });
  const r = await runAvr({ hexFile, mcu: 'atmega328p', fCpu: 16e6, durationMs: 400, simtime });
  assert.equal(r.simulatedMs, 400);
  assert.ok(sent.length >= 2, `periodic values plus the final one (${sent.length})`);
  const last = sent.at(-1);
  assert.deepEqual([last.clock, last.virtualMs, last.targetMs], ['virtual', 400, 400]);
  assert.ok(sent.slice(0, -1).some((e) => e.virtualMs > 0 && e.virtualMs < 400 && e.speed > 0), 'a value from the middle of the run');
  for (let i = 1; i < sent.length; i++) assert.ok(sent[i].virtualMs >= sent[i - 1].virtualMs);
});

test('logger interface: eventLogger shapes the new events; a host logger missing methods is completed with no-ops', async () => {
  const got = [];
  const log = eventLogger((e) => got.push(e));
  log.phase({ scope: 'build', variant: 'sim', phase: 'link' });
  log.units({ scope: 'build', phase: 'core', done: 1, total: 2 });
  log.simtime({ clock: 'virtual', virtualMs: 1, targetMs: null, speed: null });
  assert.deepEqual(got.map((e) => [e.type, typeof e.t]), [['phase', 'number'], ['units', 'number'], ['simtime', 'number']]);
  assert.equal(got[0].phase, 'link');

  const steps = [];
  const host = { prefix: '>', step(m) { steps.push(`${this.prefix} ${m}`); } };
  const ctx = await createContext({ env: { ITERB_HOME: await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-log-')) }, log: host });
  for (const m of LOGGER_METHODS) assert.equal(typeof ctx.log[m], 'function', m);
  ctx.log.step('hi'); ctx.log.phase({ phase: 'core' }); ctx.log.simtime({});
  assert.deepEqual(steps, ['> hi'], 'host methods keep their this; missing ones are no-ops');
});
