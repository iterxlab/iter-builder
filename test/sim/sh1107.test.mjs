/**
 * [INPUT]: SH1107 V2.1 的页列地址和 SEG/COM 映射、虚拟主控总线与显示帧。
 * [OUTPUT]: 双总线真实设备回放、帧位检查、显示状态和边界反例。
 * [POS]: 95414 四针 I²C 与 95415 七针 SPI 的引擎层回归，独立于桌面投影。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const wired = { id: 'screen', type: 'sh1107', pins: { sda: 'SDA', scl: 'SCL' } };
const serial = {
  id: 'screen', type: 'sh1107-spi',
  pins: { mosi: 'MOSI', sck: 'SCK', cs: 'CS', dc: 'DC', rst: 'RST' },
};

async function bench(device) {
  const port = new McuPort({
    engine: 'fake', caps: ['gpio-out', 'gpio-in', 'edges', 'i2c', 'spi'], resolve: (n) => n,
    hw: { nowUs: () => 0, input() {}, i2cIndex: () => 0, spiIndex: () => 0 }, buses: { i2c: 1, spi: 1 },
  });
  port.powered = true;
  const events = [];
  const sim = createWorld({
    circuit: await loadCircuit({ devices: [device] }), port, onEvent: (e) => events.push(e),
  });
  const i2c = port.i2c[0];
  const spi = port.spiBus('SCK', 'MOSI');
  const pin = (name, value) => port.driver(name, value, null);
  const write = (address, bytes) => {
    i2c.start();
    const ack = i2c.connect(address, true) && bytes.every((b) => i2c.write(b));
    i2c.stop();
    return ack;
  };
  const send = (dc, ...bytes) => {
    if (device.type === 'sh1107') assert.ok(write(device.address, [dc << 6, ...bytes]));
    else { pin('DC', dc); for (const byte of bytes) spi.transfer(byte); }
  };
  const read = (count) => {
    i2c.start();
    assert.ok(i2c.connect(device.address, false));
    const data = Array.from({ length: count }, (_, i) => i2c.read(i < count - 1));
    i2c.stop();
    return data;
  };
  const pixels = () => {
    const { frame } = sim.report().screen.state;
    assert.equal(frame.format, 'mono1-msb-rows');
    const bytes = Buffer.from(frame.data, 'base64');
    assert.equal(bytes.length, 128 * 16);
    const lit = [];
    for (let i = 0; i < 16384; i++) if (bytes[i >> 3] & (128 >> (i & 7))) lit.push([i % 128, i >> 7]);
    return lit;
  };
  const frames = () => { sim.finish(); return events.filter((e) => e.kind === 'frame').length; };
  return { pin, send, write, read, pixels, frames, state: () => sim.report().screen.state };
}

test('SH1107 rejects missing and non-SA0 addresses, other panel sizes and wrong transactions', async () => {
  const b = await bench({ ...wired, address: 0x3d });
  assert.equal(b.write(0x3c, [0, 0xaf]), false);
  assert.equal(b.state().on, false);
  for (const device of [wired, { ...wired, address: 0x3e }, { ...wired, address: 0x3c, height: 132 }])
    await assert.rejects(loadCircuit({ devices: [device] }));
});

test('SH1107 page mode wraps column only. A1 reverses page and bit; C8 reverses columns', async () => {
  const b = await bench({ ...wired, address: 0x3c });
  b.send(0, 0xae, 0x81, 0x93, 0xa8, 0x7f, 0xad, 0x8b, 0xd5, 0x50, 0xd9, 0x22, 0xdb, 0x35, 0xaf);
  assert.equal(b.state().on, true);
  assert.equal(b.state().contrast, 0x93);
  assert.equal(b.state().unmodeled, 0);
  b.send(0, 0x20, 0xbf, 0x17, 0x0f);
  b.send(1, 0x80, 1);
  assert.deepEqual(b.pixels(), [[0, 120], [127, 127]]);
  b.send(0, 0xa1);
  assert.deepEqual(b.pixels(), [[127, 0], [0, 7]]);
  b.send(0, 0xc8);
  assert.deepEqual(b.pixels(), [[0, 0], [127, 7]]);
  b.send(0, 0xa0, 0xc0, 0xae);
  assert.deepEqual(b.pixels(), [[0, 120], [127, 127]]);
  assert.equal(b.state().on, false);
});

test('SH1107 control bytes, vertical wrap and line/offset mapping preserve adjacent columns', async () => {
  const b = await bench({ ...wired, address: 0x3d });
  assert.ok(b.write(0x3d, [0x80, 0x21, 0x80, 0xbf, 0x80, 0x10, 0x80, 0x06, 0x40, 1, 2, 4]));
  assert.deepEqual(b.pixels(), [[6, 1], [6, 10], [6, 120]]);
  b.send(0, 0xdc, 6, 0xd3, 4);
  assert.deepEqual(b.pixels(), [[4, 1], [4, 10], [4, 120]]);
  b.send(0, 0xaf);
  const n = b.frames();
  b.send(0, 0xaf);
  assert.equal(b.frames(), n);
  b.send(0, 0xa7, 0xa5);
  assert.equal(b.frames(), n + 1);
  assert.equal(b.state().inverted, true);
  assert.equal(b.state().allOn, true);
  b.send(0, 0xa6, 0xa4, 0x22);
  assert.equal(b.state().unmodeled, 1);
});

test('SH1107 SPI uses D/C and active-low CS, hard reset returns to page mode', async () => {
  const b = await bench(serial);
  b.pin('RST', 1); b.pin('CS', 1);
  b.send(0, 0xaf);
  assert.equal(b.state().on, false);
  b.pin('CS', 0);
  b.send(0, 0xaf, 0x21, 0xb2, 0x0f, 0x13);
  b.send(1, 1, 4);
  assert.deepEqual(b.pixels(), [[63, 16], [63, 26]]);
  b.pin('RST', 0);
  assert.equal(b.state().on, false);
  b.pin('RST', 1);
  b.send(0, 0xaf, 0xb1, 0x10, 0x04);
  b.send(1, 1, 2);
  assert.deepEqual(b.pixels(), [[4, 8], [5, 9]]);
});

test('SH1107 I2C reads ID or RAM after the last D/C bit; read-modify-write restores the column', async () => {
  const b = await bench({ ...wired, address: 0x3d });
  b.send(0, 0xae);
  assert.deepEqual(b.read(1), [0x47]);
  b.send(0, 0xaf, 0xb4, 0x11, 0x02);
  assert.deepEqual(b.read(1), [0x07]);
  b.send(1, 0x53, 0x11, 0x07);
  b.send(0, 0x11, 0x02);
  b.send(1);
  assert.deepEqual(b.read(4).slice(1), [0x53, 0x11, 0x07]);
  b.send(0, 0x11, 0x03, 0xe0);
  b.send(1);
  assert.deepEqual(b.read(3).slice(1), [0x11, 0x11]);
  b.send(1, 0x88);
  b.send(0, 0xee);
  b.send(1);
  assert.deepEqual(b.read(3).slice(1), [0x88, 0x07]);
});
