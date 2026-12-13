/**
 * [INPUT]: 依赖设备公开入口和虚拟端口，使用 TM1638 及三块同款电路的位序。
 * [OUTPUT]: 验证按字节写数码管、键扫描回读、并行选通、移位寄存器无锁存和断电。
 * [POS]: 离线协议测试。比较数字端口，不声称库存导通或亮度一致。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function board(type, names, params = {}) {
  let t = 0;
  const port = new McuPort({
    engine: 'fake', caps: ['gpio-out', 'gpio-in'], resolve: n => n,
    hw: { nowUs: () => t, input() {}, adcPin: () => false }, buses: {},
  });
  port.powered = true;
  const pins = Object.fromEntries(names.map(k => [k, k]));
  const circuit = await loadCircuit({ devices: [{ id: 'D', type, pins, ...params }] });
  const w = createWorld({ circuit, port, onEvent() {} });
  const set = (name, bit) => { t += 2; port.driver(name, bit, null); };
  const pulse = () => { set('clk', 0); set('clk', 1); };
  function send(byte) {
    for (let i = 0; i < 8; i++) { set('clk', 0); set('dio', (byte >>> i) & 1); set('clk', 1); }
  }
  const begin = () => { set('clk', 1); set('stb', 1); set('stb', 0); };
  return {
    set, port, pulse, begin, send, state: () => w.report().D.state,
    action: (action, key) => { w.send({ device: 'D', action, key }); w.pump(); },
    write(...bytes) { begin(); bytes.forEach(send); set('stb', 1); },
    read() {
      begin(); send(0x42); set('dio', null);
      const data = [0, 0, 0, 0];
      for (let i = 0; i < 32; i++) { pulse(); data[i >> 3] |= port.level('dio') << (i % 8); }
      set('stb', 1);
      return data;
    },
  };
}

test('TM1638 eight keys: fixed and increment, status LED and selected low-bit-first key reads', async () => {
  const d = await board('tm1638', ['stb', 'clk', 'dio'], { layout: 'digits-keys8' });
  d.write(0x40); d.write(0xc0, 0x06, 0x01, 0xdb, 0); d.write(0x8b);
  assert.equal(d.state().text.trim(), '12.');
  assert.equal(d.state().brightness, 3);
  assert.equal(d.state().leds[0], true);
  d.write(0x44); d.write(0xc2, 0x4f, 0x66);
  assert.equal(d.state().text.trim(), '14');
  d.action('press', 6);
  assert.deepEqual(d.read(), [0, 16, 0, 0]);
  d.action('release', 6);
  assert.deepEqual(d.read(), [0, 0, 0, 0]);
  d.write(0x80);
  assert.equal(d.state().on, false);
  assert.equal(d.state().segments[1], 0x66);
});

test('TM1638 sixteen keys: segment-major routing, partial writes, no wrap and independent read protocol', async () => {
  const d = await board('tm1638', ['stb', 'clk', 'dio'], { layout: 'transpose-keys16' });
  d.write(0x40); d.write(0xc0, 0x80, 0, 0x80, 0, 0x80, 0, 0x80, 0, 0x80, 0, 0x80); d.write(0x8f);
  assert.equal(d.state().text.trim(), '0');
  assert.equal(d.state().leds.length, 0);
  d.write(0xcf, 0x01, 0x00);
  d.write(0xd0, 0);
  d.begin(); d.send(0xc0); d.set('dio', 0); d.pulse(); d.set('stb', 1);
  assert.equal(d.state().segments[0], 0x3f);
  d.action('press', 1);
  assert.deepEqual(d.read(), [4, 0, 0, 0]);
  d.action('release', 1);
  d.action('press', 16);
  assert.deepEqual(d.read(), [0, 0, 0, 32]);
});

test('TM1638 accepts desktop key ids, releases across representations and rejects invalid keys', async () => {
  const d = await board('tm1638', ['stb', 'clk', 'dio'], { layout: 'digits-keys8' });
  d.action('press', '6');
  assert.deepEqual(d.read(), [0, 16, 0, 0]);
  d.action('release', 6);
  assert.deepEqual(d.read(), [0, 0, 0, 0]);
  for (const key of [0, '9', '06', '6.0', true]) assert.throws(() => d.action('press', key));
});

test('PNP four-digit display has low-active digit and segment inputs and no artificial ground', async () => {
  const d = await board('parallel-segment', ['d1', 'd2', 'd3', 'd4', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'dp']);
  assert.equal(d.state().on, false);
  d.set('d1', 0); d.set('b', 0); d.set('c', 0); d.set('dp', 0);
  assert.deepEqual(d.state().segments, [0x86, 0, 0, 0]);
  d.set('d1', 1); d.set('d3', 0); d.set('dp', 1);
  assert.equal(d.state().text, '  1 ');
  d.set('d3', 1);
  assert.equal(d.state().on, false);
});

test('dual HC164 reports both live registers after every clock edge, without assuming LED polarity', async () => {
  const d = await board('hc164-display', ['clk', 'data']);
  for (let i = 15; i >= 0; i--) { d.set('data', (0x3ffe >>> i) & 1); d.pulse(); }
  assert.equal(d.state().digitMask, 0xfe);
  assert.equal(d.state().segmentMask, 0x3f);
  assert.equal(d.state().clocks, 16);
  d.set('data', 1); d.pulse();
  assert.deepEqual(d.state().registers, [0xfd, 0x7f]);
  assert.equal(d.state().text, undefined);
});
