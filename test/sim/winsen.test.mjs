/**
 * [INPUT]: 真实 McuPort、电路合同与外设世界；测试自己推进时钟、自己当 MCU 往模组串口送 9 字节帧。
 * [OUTPUT]: winsen-gas 离线回归：校验和（说明书例帧）、ZE08 主动帧与问答应答（µg/m³ 与 ppb）、0x78 切换不应答、主动模式下的 0x86 ignored、
 *           ZE07 小数位、ZP16 的 0x00 地址字节与 mg/m³ 布局、ZE15 收 0x86 自动转问答与 30 s 回主动、故障位、ZE14 只主动、ZE03 的布局与模式应答、
 *           满量程钳位、坏校验重新对齐、预热；mhz19 的 MH-Z16 型号（0x99 计 unmodeled）。
 * [POS]: test/sim 中无需工具链的炜盛协议族模型测试；依据见 src/sim/devices/input/winsen.mjs 与 mhz19.mjs 文件头。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { winsenFrame } from '../../src/sim/devices/input/winsen.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const MS = 1000;

async function gas(params) {
  let t = 0;
  const port = new McuPort({ engine: 'fake', caps: ['uart', 'gpio-in', 'gpio-out'], resolve: (pin) => pin,
    hw: { nowUs: () => t, input() {}, uartIndex: () => 0, boot() {}, halt() {}, idleTo() {} }, buses: { uart: 1 } });
  port.powered = true;
  const out = [];
  port.uart[0].feed = (byte) => { out.push(byte); return true; };
  const type = params.type ?? 'winsen-gas';
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'g', type, pins: { tx: 'TX', rx: 'RX' }, ...params }] }), port });
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  const raw = (bytes) => { for (const b of bytes) port.uart[0].fromMcu(b); };
  const send = (bytes) => raw(winsenFrame(bytes));
  const frames = () => { const f = []; while (out.length >= 9) f.push(out.splice(0, 9)); return f; };
  return { advance, raw, send, frames, w, state: () => w.report().g.state, set: (args) => { w.send({ device: 'g', action: 'set', ...args }); w.pump(); } };
}

test('the checksum reproduces the manual example frames', () => {
  assert.deepEqual(winsenFrame([0xff, 0x17, 0x04, 0x00, 0x00, 0x25, 0x13, 0x88]).at(-1), 0x25, 'ZE08 active example');
  assert.deepEqual(winsenFrame([0xff, 0x01, 0x78, 0x41, 0, 0, 0, 0]).at(-1), 0x46);
  assert.deepEqual(winsenFrame([0xff, 0x04, 0x03, 0x01, 0x00, 0x25, 0x13, 0x88]).at(-1), 0x38, 'ZE07 active example');
  assert.deepEqual(winsenFrame([0xff, 0x00, 0x86, 0, 0, 0, 0, 0]).at(-1), 0x7a, 'ZP16 read');
  const entry = describeDevices().find((d) => d.type === 'winsen-gas');
  for (const chip of ['ZE08-CH2O', 'ZE07-CO', 'ZE25-O3', 'ZE27-O3', 'ZE14-O3', 'ZE15-CO', 'ZC05', 'ZP16', 'ZE03-CO', 'ZE03-H2S', 'ZE03-NH3', 'ZE03-O3']) assert.ok(entry.chips.includes(chip), chip);
});

test('ZE08-CH2O: 1 s active frames, 0x78 41 switches to Q&A without a reply, then 0x86 answers µg/m³ and ppb', async () => {
  const g = await gas({ model: 'ze08-ch2o', concentration: 37 });
  g.advance(2500 * MS);
  assert.deepEqual(g.frames(), [winsenFrame([0xff, 0x17, 0x04, 0x00, 0x00, 37, 0x13, 0x88]), winsenFrame([0xff, 0x17, 0x04, 0x00, 0x00, 37, 0x13, 0x88])]);
  g.send([0xff, 0x01, 0x86, 0, 0, 0, 0, 0]); g.advance(20 * MS);
  assert.deepEqual([g.frames(), g.state().ignored], [[], 1], 'no answer to 0x86 in active mode');
  g.send([0xff, 0x01, 0x78, 0x41, 0, 0, 0, 0]); g.advance(3000 * MS);
  assert.deepEqual([g.frames(), g.state().mode], [[], 'qa']);
  g.set({ concentration: 32 });
  g.send([0xff, 0x01, 0x86, 0, 0, 0, 0, 0]); g.advance(20 * MS);
  assert.deepEqual(g.frames(), [[0xff, 0x86, 0x00, 0x28, 0x00, 0x00, 0x00, 0x20, 0x32]], 'the manual Q&A example: 40 µg/m³, 32 ppb');
  g.set({ concentration: 9000 });
  g.send([0xff, 0x01, 0x86, 0, 0, 0, 0, 0]); g.advance(20 * MS);
  assert.deepEqual(g.frames()[0].slice(2, 8), [0x18, 0x66, 0, 0, 0x13, 0x88], 'clamped at the 5000 ppb full scale (6246 µg/m³)');
});

test('ZE07-CO one decimal; ZP16 address byte 0x00 and its own reply layout; a bad checksum realigns', async () => {
  const co = await gas({ model: 'ze07-co', concentration: 3.7 });
  co.advance(1020 * MS);
  assert.deepEqual(co.frames(), [winsenFrame([0xff, 0x04, 0x03, 0x01, 0x00, 37, 0x13, 0x88])]);
  const voc = await gas({ model: 'zp16', concentration: 4.5 });
  voc.advance(1020 * MS);
  assert.deepEqual(voc.frames(), [[0xff, 0x34, 0x11, 0x02, 0x01, 0xc2, 0x03, 0xe8, 0x0b]], 'manual example: 4.50 mg/m³');
  voc.send([0xff, 0x01, 0x78, 0x41, 0, 0, 0, 0]);
  voc.advance(20 * MS);
  assert.equal(voc.state().unmodeled, 1, 'address 0x01 is not ZP16');
  voc.send([0xff, 0x00, 0x78, 0x41, 0, 0, 0, 0]); voc.send([0xff, 0x00, 0x86, 0, 0, 0, 0, 0]);
  voc.advance(20 * MS);
  assert.deepEqual(voc.frames().at(-1), [0xff, 0x86, 0x01, 0xc2, 0x02, 0x00, 0x03, 0xe8, 0xca], 'manual Q&A example');
  const bad = winsenFrame([0xff, 0x00, 0x86, 0, 0, 0, 0, 0]); bad[8] ^= 1;
  voc.raw([...bad, ...winsenFrame([0xff, 0x00, 0x86, 0, 0, 0, 0, 0])]); voc.advance(20 * MS);
  assert.deepEqual([voc.frames().length, voc.state().badFrames, voc.state().reads], [1, 1, 2], 'the bad frame is dropped, the next one is read');
});

test('ZE15-CO switches to Q&A on 0x86 by itself and back after 30 s without a query; the fault bit', async () => {
  const g = await gas({ model: 'ze15-co', concentration: 0.5, fault: true });
  g.advance(1020 * MS);
  assert.deepEqual(g.frames(), [winsenFrame([0xff, 0x04, 0x03, 0x01, 0x80, 0x05, 0x13, 0x88])], 'bit 7 of the high byte = fault');
  g.send([0xff, 0x01, 0x86, 0, 0, 0, 0, 0]); g.advance(20 * MS);
  assert.deepEqual([g.frames(), g.state().mode], [[winsenFrame([0xff, 0x86, 0x80, 0x05, 0, 0, 0x80, 0x05])], 'qa']);
  g.advance(29_000 * MS);
  assert.deepEqual(g.frames(), []);
  g.advance(2000 * MS);
  assert.equal(g.state().mode, 'active');
  assert.equal(g.frames().length, 1);
  g.send([0xff, 0x01, 0x78, 0x41, 0, 0, 0, 0]); g.advance(20 * MS);
  assert.equal(g.state().unmodeled, 1, 'ZE15 has no 0x78');
});

test('ZE14-O3 is active only; ZE03 uses FF 86 … gas/decimals frames and acknowledges its mode command', async () => {
  const o3 = await gas({ model: 'ze14-o3', concentration: 0.4 });
  o3.send([0xff, 0x01, 0x86, 0, 0, 0, 0, 0]); o3.advance(1020 * MS);
  assert.deepEqual([o3.frames(), o3.state().unmodeled], [[winsenFrame([0xff, 0x2a, 0x03, 0x02, 0x00, 40, 0x03, 0xe8])], 1]);
  const ze03 = await gas({ model: 'ze03-o3', concentration: 2.5 });
  ze03.advance(2020 * MS);
  assert.deepEqual(ze03.frames(), [winsenFrame([0xff, 0x86, 0x00, 25, 0x2a, 0x01, 0, 0])], 'every 2 s; O3 ×0.1 ppm');
  ze03.send([0xff, 0x01, 0x78, 0x04, 0, 0, 0, 0]); ze03.advance(20 * MS);
  assert.deepEqual(ze03.frames(), [[0xff, 0x78, 0x01, 0, 0, 0, 0, 0, 0x87]], 'manual: FF 78 01 … 87');
  ze03.send([0xff, 0x01, 0x86, 0, 0, 0, 0, 0]); ze03.advance(20 * MS);
  assert.deepEqual(ze03.frames(), [winsenFrame([0xff, 0x86, 0x00, 25, 0x2a, 0x01, 0, 0])]);
  assert.equal(ze03.state().preheated, false);
  ze03.advance(300_000 * MS);
  assert.equal(ze03.state().preheated, true, 'ZE03 preheat at least 5 min');
});

test('mhz19 model mhz16 answers 0x86 like the B and leaves 0x99 unmodeled', async () => {
  const g = await gas({ type: 'mhz19', model: 'mhz16', ppm: 544 });
  g.send([0xff, 0x01, 0x86, 0, 0, 0, 0, 0]); g.advance(20 * MS);
  assert.deepEqual(g.frames(), [[0xff, 0x86, 0x02, 0x20, 0, 0, 0, 0, 0x58]], 'MH-Z16 V2.4 example: 544 ppm');
  g.send([0xff, 0x01, 0x99, 0, 0, 0, 0x07, 0xd0]); g.advance(20 * MS);
  assert.equal(g.state().unmodeled, 1);
  assert.ok(describeDevices().find((d) => d.type === 'mhz19').chips.includes('MH-Z16'));
});
