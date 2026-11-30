/**
 * [INPUT]: 真实 McuPort、电路合同与外设世界；测试自己推进时钟并记录 OUT 脚边沿。
 * [OUTPUT]: ir-receiver 的 NEC 波形回归：引导码、32 位 LSB 在前的地址/反码/命令/反码、结束位、108 ms 网格上的重复码、扩展地址、排队与断电取消、参数校验。
 * [POS]: test/sim 中无需工具链或联网的红外接收模型测试；时序依据 NEC μPD6121G 与 Vishay 文档 80071（T = 562.5 µs）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const T = 562.5;

async function receiver() {
  let t = 0;
  const port = new McuPort({ engine: 'fake', caps: ['gpio-in', 'gpio-out'], resolve: (pin) => pin,
    hw: { nowUs: () => t, input() {}, boot() {}, halt() {}, idleTo() {} } });
  port.powered = true;
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'ir', type: 'ir-receiver', pins: { out: 'D2' } }] }), port });
  const edges = [];
  port.onPin('D2', (level, us) => edges.push([level, us ?? t]));
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  const send = (s) => { w.send(s); w.pump(); };
  return { edges, advance, send, level: () => port.level('D2'), state: () => w.report().ir.state, now: () => t };
}

/* 把边沿还原成 [电平, 持续 T 数] 段 */
const segments = (edges) => edges.slice(0, -1).map(([level, us], i) => [level, (edges[i + 1][1] - us) / T]);

/* 按 NEC 规则解码一帧：引导 16T/8T，位 1T 载波后 1T（0）或 3T（1）空闲，LSB 在前 */
function decode(segs) {
  assert.deepEqual(segs.slice(0, 2), [[0, 16], [1, 8]], 'leader');
  const bits = [];
  for (let i = 2; bits.length < 32; i += 2) {
    assert.deepEqual(segs[i], [0, 1]);
    bits.push(segs[i + 1][1] === 3 ? 1 : (assert.equal(segs[i + 1][1], 1), 0));
  }
  const byte = (k) => bits.slice(k * 8, k * 8 + 8).reduce((v, b, j) => v | (b << j), 0);
  assert.deepEqual(segs[66], [0, 1], 'stop bit');
  return [byte(0), byte(1), byte(2), byte(3)];
}

test('ir-receiver idles high and plays one NEC frame with inverted address and command bytes', async () => {
  const r = await receiver();
  assert.equal(r.level(), 1);
  r.send({ device: 'ir', action: 'send', address: 0x04, command: 0x08 });
  r.advance(200_000);
  assert.deepEqual(decode(segments(r.edges)), [0x04, 0xfb, 0x08, 0xf7]);
  assert.equal(r.level(), 1);
  assert.deepEqual([r.state().presses, r.state().busy, r.state().last.command], [1, false, 0x08]);
});

test('ir-receiver sends repeat codes on the 108 ms grid and the 16-bit extended address low byte first', async () => {
  const r = await receiver();
  r.send({ device: 'ir', action: 'send', address: 0xbf00, command: 0x16, repeats: 2 });
  r.advance(400_000);
  const segs = segments(r.edges);
  assert.deepEqual(decode(segs), [0x00, 0xbf, 0x16, 0xe9]);
  const starts = r.edges.filter(([level], i) => level === 0 && (i === 0 || r.edges[i - 1][1] < r.edges[i][1] - 8 * T)).map(([, us]) => us);
  const frameStart = r.edges[0][1];
  assert.deepEqual(starts.map((us) => (us - frameStart) / T), [0, 192, 384], 'each segment starts on the 192T grid');
  assert.deepEqual(segs.slice(-3), [[0, 16], [1, 4], [0, 1]], 'repeat code: 16T mark, 4T space, 1T mark');
  assert.equal(r.state().repeatsSent, 2);
});

test('ir-receiver queues presses back to back, cancels on power loss and validates arguments', async () => {
  const r = await receiver();
  r.send({ device: 'ir', action: 'send', address: 1, command: 1 });
  r.send({ device: 'ir', action: 'send', address: 1, command: 2 });
  r.advance(30_000);
  r.send({ device: 'ir', power: false });
  r.advance(200_000);
  assert.equal(r.state().presses, 0, 'power loss cancels both pending presses');
  r.send({ device: 'ir', power: true });
  assert.equal(r.level(), 1);
  await assert.rejects(loadCircuit({ devices: [{ id: 'ir', type: 'ir-receiver', pins: { out: 'D2' } }], stimuli: [{ at: 0, device: 'ir', action: 'send', address: 1, command: 256 }] }), { code: 'SIM_CIRCUIT_INVALID' });
});

test('ir-receiver starts a queued press on the next 108 ms frame period, never directly after the last mark', async () => {
  const r = await receiver();
  r.send({ device: 'ir', action: 'send', address: 4, command: 8, repeats: 1 });
  r.send({ device: 'ir', action: 'send', address: 4, command: 9 });
  r.advance(500_000);
  const leaders = r.edges.filter(([level], i) => level === 0 && i + 1 < r.edges.length && r.edges[i + 1][1] - r.edges[i][1] === 16 * T);
  assert.deepEqual(leaders.map(([, us]) => (us - r.edges[0][1]) / T), [0, 192, 384], 'frame, repeat code, next press');
  assert.equal(r.state().presses, 2);
});
