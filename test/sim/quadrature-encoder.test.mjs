/**
 * [INPUT]: 依赖 src/sim 的 McuPort、电路合同与世界装配；测试自己推进时钟、当 MCU 看 A、B 的边沿。
 * [OUTPUT]: quadrature-encoder 离线回归。期望值取自 Avago《AEDR-8300 Series Encoders》AV02-0088EN：
 *           p.2 每周期 4 个状态、各 90°e，高电平宽 180°e；p.3 输出波形：A 升、B 升、A 降、B 降；
 *           p.4 计数频率 f = rpm × N / 60，最大 30 kHz。
 * [POS]: test/sim 的外设模型证据，npm test 必跑。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function bench(params = {}) {
  let t = 0;
  const port = new McuPort({ engine: 'fake', caps: ['gpio-in', 'edges'], resolve: (pin) => pin,
    hw: { nowUs: () => t, input() {}, boot() {}, halt() {}, idleTo() {} } });
  port.powered = true;
  const edges = [];
  for (const pin of ['A', 'B']) port.onPin(pin, (level) => edges.push([t, `${pin}${level}`]));
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'd', type: 'quadrature-encoder', pins: { a: 'A', b: 'B' }, ...params }] }), port, onEvent: () => {} });
  edges.length = 0;
  return {
    port, edges,
    advance(us) { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; },
    send(s) { w.send({ device: 'd', ...s }); w.pump(); },
    state: () => w.report().d.state,
    levels: () => [port.level('A'), port.level('B')],
  };
}

test('one cycle is A up, B up, A down, B down, 90 electrical degrees apart (p.2, p.3)', async () => {
  const b = await bench();
  assert.deepEqual(b.levels(), [0, 0]);
  b.send({ action: 'move', counts: 4, hz: 1000 });
  assert.equal(b.state().pending, 4);
  b.advance(5000);
  assert.deepEqual(b.edges, [[1000, 'A1'], [2000, 'B1'], [3000, 'A0'], [4000, 'B0']]);
  const { counts, phase, pending, moving, hz } = b.state();
  assert.deepEqual({ counts, phase, pending, moving, hz }, { counts: 4, phase: 0, pending: 0, moving: false, hz: 0 });
});

test('the other direction makes B lead A', async () => {
  const b = await bench();
  b.send({ action: 'move', counts: -4, hz: 1000 });
  b.advance(5000);
  assert.deepEqual(b.edges.map(([, e]) => e), ['B1', 'A1', 'B0', 'A0']);
  assert.equal(b.state().counts, -4);
});

test('rpm sets the count frequency to rpm x N / 60 (p.4)', async () => {
  const b = await bench({ ppr: 100, rpm: 60 });
  b.advance(1_000_000);
  /* 60 rpm × 100 / 60 = 100 Hz：一秒 100 个周期 */
  assert.equal(b.edges.filter(([, e]) => e === 'A1').length, 100);
  assert.equal(b.state().hz, 400, 'four states per cycle');
  assert.equal(b.state().counts, 400);
  b.send({ action: 'set', rpm: 0 });
  b.advance(1_000_000);
  assert.equal(b.state().counts, 400);
  assert.equal(b.state().moving, false);
});

test('moves queue up, and continuous rotation resumes after them', async () => {
  const b = await bench({ ppr: 100, rpm: 60 });
  b.send({ action: 'move', counts: -10, hz: 1000 });
  b.send({ action: 'move', counts: 3, hz: 1000 });
  assert.equal(b.state().pending, -7);
  b.advance(13_000);
  assert.equal(b.state().counts, -7);
  b.advance(1_000_000);
  assert.equal(b.state().counts, 393);
});

test('speeds above the 30 kHz count frequency are refused (p.4)', async () => {
  const load = (params) => loadCircuit({ devices: [{ id: 'd', type: 'quadrature-encoder', pins: { a: 'A', b: 'B' }, ...params }] });
  await load({ ppr: 75, rpm: 24000 });
  await assert.rejects(load({ ppr: 75, rpm: 24001 }), { code: 'SIM_CIRCUIT_INVALID' });
  const b = await bench({ ppr: 600 });
  assert.throws(() => b.send({ action: 'set', rpm: 3001 }), { code: 'SIM_CIRCUIT_INVALID' });
  assert.throws(() => b.send({ action: 'move', hz: 10 }), { code: 'SIM_CIRCUIT_INVALID' });
});

test('the shaft keeps turning while the encoder is off; the outputs come back at the current phase', async () => {
  const b = await bench({ pullup: true });
  b.send({ action: 'move', counts: 5, hz: 1000 });
  b.advance(1500);
  b.send({ power: false });
  assert.deepEqual(b.levels(), [null, null]);
  b.advance(10_000);
  b.send({ power: true });
  assert.equal(b.state().counts, 5);
  assert.deepEqual(b.levels(), [1, 0], 'five states in: A high, B low');
});
