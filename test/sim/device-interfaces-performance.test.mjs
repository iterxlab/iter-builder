/**
 * [INPUT]: UART bus, ESP host framing and UART device models; manual timers, no firmware.
 * [OUTPUT]: Byte-for-byte framing, queue pacing/backpressure/reset, peer retention and camera window regressions.
 * [POS]: Offline interface behavior guards for allocation/queue performance changes.
 * [PROTOCOL]: Update this header when changing the contract; see AGENTS.md.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { UartLink } from '../../src/sim/world/bus.mjs';
import { createHostlink } from '../../src/sim/esp/hostlink.mjs';
import { uartPeer, peerBytes } from '../../src/sim/devices/input/uart-peer.mjs';
import { vc0706 } from '../../src/sim/devices/input/vc0706.mjs';

test('host frames preserve mixed console, fragmented/upper-case/invalid hex and exact reply bytes', () => {
  const replies = []; const consoleText = []; const queries = [];
  const port = { askRead: (kind, pin) => { queries.push([kind, pin]); return [0, 10, 0xab, 0xff]; }, level: () => 1 };
  const h = createHostlink({ port, write: (b) => replies.push(Buffer.from(b)), onConsole: (s) => consoleText.push(s) });
  h.feed('中文\r\n\x1eD'); h.feed('0A\nuser'); h.feed('\x1eD0bzz\n\x1e?00\nend\x1eG'); h.feed('00\n');
  assert.equal(consoleText.join(''), '中文\r\nuserend');
  assert.deepEqual(queries, [['dht', 'GPIO10'], ['dht', 'GPIO11']]);
  assert.deepEqual(replies.map((b) => b.toString('hex')), ['1e30303061616266660a', '1e30303061616266660a', '1e30310a']);
});

test('UART retries the same blocked byte, preserves append order and exact byte cadence across reset', () => {
  let now = 0; let pending; let blocked = true; const attempts = [];
  const u = new UartLink((us, fn) => { assert.equal(pending, undefined); pending = [now + us, fn]; });
  u.setBaud(100000);
  u.feed = (b) => { attempts.push([now, b]); return !blocked; };
  const step = () => { const [at, fn] = pending; pending = undefined; now = at; fn(); };
  u.write([1, 2]); u.write([3]); step(); blocked = false; step(); step();
  assert.deepEqual(attempts, [[0, 1], [100, 1], [200, 1], [300, 2]]);
  u.reset(); u.write([9, 10]); step(); step(); step();
  assert.deepEqual(attempts.slice(4), [[400, 9], [500, 10]]);
  assert.equal(pending, undefined);
});

test('UART preserves a long FIFO through appends while draining and console routing', () => {
  let next; const got = []; const chars = []; const u = new UartLink((us, fn) => { next = fn; });
  u.onConsole((b) => chars.push(b)); u.fromMcu(65); u.onByte((b) => got.push(b)); u.fromMcu(66);
  assert.deepEqual(chars, [65]); assert.deepEqual(got, [66]); got.length = 0;
  u.feed = (b) => { got.push(b); return true; };
  const bytes = Buffer.from(Array.from({ length: 20000 }, (_, i) => i & 255));
  u.write(bytes);
  for (let i = 0; i < 10000; i++) { const f = next; next = null; f(); }
  u.write([7, 8]);
  while (next) { const f = next; next = null; f(); }
  assert.deepEqual(Buffer.from(got), Buffer.concat([bytes, Buffer.from([7, 8])]));
});

test('UART baud changes apply to subsequent scheduled byte intervals', () => {
  let now = 0; let next; const got = [];
  const u = new UartLink((us, fn) => { next = [now + us, fn]; });
  u.setBaud(100000); u.feed = (b) => { got.push([now, b]); return true; };
  u.write([1, 2, 3]); u.setBaud(200000);
  while (next) { const [at, fn] = next; next = null; now = at; fn(); }
  assert.deepEqual(got, [[0, 1], [100, 2], [150, 3]]);
});

function model(def, params) {
  /* 一个只有定时器的时钟：flush 按到期先后推进时刻，delays 记下每个定时器的时长 */
  let receive; let now = 0; const wires = []; let timers = []; const events = []; const delays = [];
  const device = def.create({ params, nowUs: () => now, uart: (baud, fn) => { receive = fn; return (b) => wires.push(Buffer.from(b)); }, after: (us, fn) => timers.push([now + us, fn, us]), emit: (kind, data) => events.push({ kind, data }), mark: () => {} });
  const flush = () => {
    while (timers.length) {
      timers.sort((x, y) => x[0] - y[0]);
      const [at, fn, us] = timers.shift();
      now = at; delays.push(us); fn();
    }
  };
  return { device, wires, events, delays, receive: (bytes) => { for (const b of bytes) receive(b); }, flush };
}

test('uart-peer retains the newest 64K bytes, CRLF/invalid UTF8 and detached publish batches', () => {
  const p = model(uartPeer, { baud: 9600 });
  p.receive(Buffer.from('a\r\n')); const first = p.device.publish();
  p.receive([0xff, 0x0a]);
  assert.equal(first.data.hex, '610d0a'); assert.equal(p.device.publish().data.hex, 'ff0a'); assert.equal(p.device.publish(), null);
  const bytes = Buffer.alloc(140000, 65); p.receive(bytes);
  const s = p.device.state();
  assert.equal(s.hex, bytes.subarray(-65536).toString('hex')); assert.equal(s.received, 140005); assert.equal(s.truncated, true);
  assert.deepEqual(s.lines, ['a', '\ufffd']);
  p.device.power(false); assert.equal(p.device.publish(), null); assert.equal(p.device.state().partial, '');
  p.device.actions.send({ text: 'no' }); assert.equal(p.wires.length, 0);
  p.device.power(true); p.device.actions.send({ hex: 'aA FF' }); assert.equal(p.wires[0].toString('hex'), 'aaff');
  assert.equal(typeof peerBytes({ hex: 'a' }), 'string'); assert.equal(typeof peerBytes({ bytes: [-1] }), 'string');
});

test('VC0706 freezes injected JPEGs and replies one character time after the request with exact window framing', () => {
  const c = model(vc0706, { baud: 38400, serial: 2 });
  const cmd = (op, args = []) => c.receive([0x56, 2, op, args.length, ...args]);
  const jpeg = Buffer.from(Array.from({ length: 65536 }, (_, i) => i & 255));
  c.device.actions.frame({ data: jpeg.toString('base64') }); cmd(0x36, [0]); c.flush(); c.wires.length = 0;
  assert.deepEqual(c.delays, [1e7 / 38400], 'the reply starts once the port has been quiet one 8N1 character time (devices/reply.mjs)');
  c.device.actions.frame({ data: Buffer.from('new').toString('base64') });
  cmd(0x32, [0, 0, 0, 0, 0, 4, 0, 0, 0xff, 0xff]);
  assert.equal(c.wires.length, 0); c.flush();
  assert.deepEqual(c.wires[0], Buffer.concat([Buffer.from([0x76, 2, 0x32, 0, 0]), jpeg.subarray(4), Buffer.from([0x76, 2, 0x32, 0, 0])]));
  c.receive([0x56, 2, 0x32, 10, 0]); c.device.power(false); c.receive([0, 1]);
  cmd(0x34); c.flush(); assert.deepEqual([...c.wires.at(-1)], [0x76, 2, 0x34, 0, 4, 0, 0, 0, 3]);
});
