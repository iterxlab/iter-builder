/**
 * [INPUT]: 依赖 src/sim 的 McuPort、电路合同、设备世界、buffer 与 ws2812 模型、ESP 行协议；手动时钟，不需要固件与工具链。
 * [OUTPUT]: 三态缓冲 buffer 与虚拟网（net:）的离线回归：OE 有效时 Y 跟随 A、无效与断电时高阻、未接 OE 视为有效、
 *           74xx126 高有效 OE；虚拟网不回灌 MCU；MCU 边沿经缓冲保留理想时刻，ws2812 在缓冲之后照样解码（假引擎位翻转与 ESP RMT 两条路径）。
 * [POS]: test/sim 的器件间连线证据，npm test 必跑。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createEspPort } from '../../src/sim/esp/port.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

function bench() {
  let t = 0; const inputs = [];
  const hw = { nowUs: () => t, input: (pin, level) => inputs.push([pin, level]), boot: () => {}, halt: () => {}, idleTo: () => {} };
  const port = new McuPort({ engine: 'fake', caps: ['gpio-out', 'gpio-in', 'edges', 'pulses'], resolve: (n) => (/^D\d+$/.test(n) ? n : null), hw });
  port.powered = true;
  return { port, inputs, now: () => t, setNow: (v) => { t = v; }, advance(us) { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; } };
}

async function world(devices) {
  const b = bench();
  const w = createWorld({ circuit: await loadCircuit({ devices }), port: b.port, onEvent: () => {} });
  return { ...b, w, state: (id) => w.report()[id].state };
}

const wsBit = (bit) => (bit ? [[1, 0.8], [0, 0.45]] : [[1, 0.4], [0, 0.85]]);
const wsByte = (v) => Array.from({ length: 8 }, (_, i) => wsBit((v >> (7 - i)) & 1)).flat();

test('virtual nets resolve on any engine and never feed back into MCU inputs', async () => {
  const b = bench();
  assert.equal(b.port.pinName('net:LED_DIN'), 'net:LED_DIN');
  assert.throws(() => b.port.pinName('net:'), /SIM_PIN_UNKNOWN|does not exist/);
  b.port.drive('net:LED_DIN', 1);
  assert.equal(b.port.level('net:LED_DIN'), 1);
  assert.deepEqual(b.inputs, [], 'a net that is not an MCU pin is not an MCU input');
});

test('buffer: Y follows A while OE is asserted, Y is high impedance otherwise', async () => {
  const b = await world([{ id: 'u', type: 'buffer', pins: { a1: 'D2', y1: 'net:Y1', oe1: 'D3', a2: 'D4', y2: 'net:Y2' } }]);
  b.port.driver('D3', 0, null);
  b.port.driver('D2', 1, null);
  assert.equal(b.port.level('net:Y1'), 1);
  b.port.driver('D2', 0, null);
  assert.equal(b.port.level('net:Y1'), 0);
  b.port.driver('D3', 1, null);
  assert.equal(b.port.level('net:Y1'), null, 'OE high on a 74xx125 channel = high impedance');
  b.port.driver('D4', 1, null);
  assert.equal(b.port.level('net:Y2'), 1, 'an unwired OE is tied active like on the modules');
  assert.deepEqual(b.state('u').channels.map((c) => [c.enabled, c.y]), [[false, null], [true, 1]]);
});

test('buffer: a floating input gives an unknown output, power off releases every output', async () => {
  const b = await world([{ id: 'u', type: 'buffer', pins: { a1: 'D2', y1: 'net:Y1' } }]);
  assert.equal(b.port.level('net:Y1'), null, 'floating CMOS input has no defined output');
  b.port.driver('D2', 1, null);
  assert.equal(b.port.level('net:Y1'), 1);
  b.w.send({ device: 'u', power: false }); b.w.pump();
  assert.equal(b.port.level('net:Y1'), null);
  b.w.send({ device: 'u', power: true }); b.w.pump();
  assert.equal(b.port.level('net:Y1'), 1, 'power on re-reads A');
});

test('buffer: 74xx126 style active-high enable', async () => {
  const b = await world([{ id: 'u', type: 'buffer', oe: 'high', pins: { a1: 'D2', y1: 'net:Y1', oe1: 'D3' } }]);
  b.port.driver('D2', 1, null);
  b.port.driver('D3', 0, null);
  assert.equal(b.port.level('net:Y1'), null);
  b.port.driver('D3', 1, null);
  assert.equal(b.port.level('net:Y1'), 1);
});

test('ws2812 behind a buffer decodes the bit-banged waveform with its ideal edge times', async () => {
  const b = await world([
    { id: 'u', type: 'buffer', pins: { a1: 'D6', y1: 'net:DIN' } },
    { id: 's', type: 'ws2812', pins: { din: 'net:DIN' }, count: 1 },
  ]);
  for (const [level, us] of [...wsByte(0x10), ...wsByte(0x20), ...wsByte(0x30)]) { b.port.driver('D6', level, null); b.setNow(b.now() + us); }
  b.advance(60);
  assert.deepEqual(b.state('s').pixels, [[0x20, 0x10, 0x30]]);
});

test('ESP RMT waveform reaches a ws2812 through the buffer at its ideal times', async () => {
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const { port, hostlink } = createEspPort({ engine: 'fake-esp', chip: 'esp32c3', hw, write: () => {}, onConsole: () => {} });
  port.powered = true;
  const w = createWorld({ circuit: await loadCircuit({ devices: [
    { id: 'u', type: 'buffer', pins: { a1: 'GPIO3', y1: 'net:DIN' } },
    { id: 's', type: 'ws2812', pins: { din: 'net:DIN' }, count: 1 },
  ] }), port });
  const sym = (bit) => { const v = Buffer.alloc(4); v.writeUInt32LE(bit ? (8 | (1 << 15) | (4 << 16)) >>> 0 : (4 | (1 << 15) | (8 << 16)) >>> 0); return v; };
  const bytes = [0x11, 0x22, 0x33].flatMap((x) => Array.from({ length: 8 }, (_, i) => sym((x >> (7 - i)) & 1)));
  const payload = Buffer.concat([Buffer.from([3]), (() => { const f = Buffer.alloc(4); f.writeUInt32LE(10_000_000); return f; })(), Buffer.from([1]), ...bytes]);
  hostlink.feed(`\x1eR${payload.toString('hex')}\n`);
  t = 1000; port.fireDue();
  assert.deepEqual(w.report().s.state.pixels, [[0x22, 0x11, 0x33]]);
});
