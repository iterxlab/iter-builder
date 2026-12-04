/**
 * [INPUT] SPI world fixture and UNO firmware built with SPIMemory 3.4.0.
 * [OUTPUT] Catalog, protocol, timing and firmware conformance checks.
 * [POS] Standalone W25Qxx tests with scoped device registration.
 * [PROTOCOL] Winbond W25Q64JV Rev. K §§6–8, Standard SPI and status registers.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';
import { DEVICE_TYPES } from '../../src/sim/devices/index.mjs';
import flash, { W25QXX_MODELS, w25qxx } from '../../src/sim/devices/input/w25qxx.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';
import { oneSpi } from './described-harness.mjs';

const temporarilyRegistered = [];
before(() => {
  if (!DEVICE_TYPES.has(flash.type)) {
    DEVICE_TYPES.set(flash.type, flash);
    temporarilyRegistered.push(flash.type);
  }
});
after(() => {
  for (const type of temporarilyRegistered) DEVICE_TYPES.delete(type);
  temporarilyRegistered.length = 0;
});

test('UNO runs SPIMemory 3.4.0 with JEDEC discovery, sector erase, normal/fast reads, rollover and live set', {
  skip: process.env.ITERB_E2E !== '1',
}, async () => {
  const ctx = await createContext({ quiet: true });
  const control = {};
  let serial = '', sent = false;
  const r = await simulate(ctx, {
    sketch: fileURLToPath(new URL('./sketches/w2m_w25qxx/', import.meta.url)),
    fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries: ['SPIMemory@3.4.0'],
    duration: '6s', until: 'W2M done', control,
    circuit: { devices: [{ id: 'flash', type: 'w25qxx', data: { 32: 0 }, pins: { mosi: 'D11', miso: 'D12', sck: 'D13', cs: 'D10' } }] },
    onSerial(chunk) {
      serial += chunk;
      if (!sent && /ready\r?\n/.test(serial)) {
        sent = true;
        control.send({ device: 'flash', action: 'set', address: '0x20', value: '0xa5' });
      }
    },
  });
  assert.equal(r.stoppedBy, 'until', r.serial);
  assert.deepEqual(r.serial.trim().split(/\r?\n/), [
    'EF4017', 'normal 17 0 195 94', 'fast 17 0 195 94', 'wrap 33 44 11 22', 'before 17', 'ready', 'live 165', 'W2M done',
  ]);
  assert.equal(sent, true);
  assert.equal(r.devices.flash.level, 'device');
  assert.equal(r.devices.flash.state.erases, 1);
  assert.equal(r.devices.flash.state.unmodeled, 0);
});

const make = extra => oneSpi('w25qxx', extra);
const addressBytes = a => [a >>> 16, (a >>> 8) & 255, a & 255];
const read = (s, a, n = 1, fast = false) => s.txn([
  fast ? 0x0b : 3, ...addressBytes(a), ...(fast ? [0xac] : []), ...Array(n).fill(0),
]).slice(-n);
const enable = s => s.txn([6]);
const inject = (s, address, value) => s.send({ device: 'd', action: 'set', address, value });

test('catalog, JSON state and model-dependent stimulus bounds through loadCircuit/createWorld', async () => {
  assert.equal(w25qxx, flash);
  assert.deepEqual(flash.actions, ['set']);
  for (const action of flash.actions.filter(a => a !== 'set')) assert.equal(typeof flash.validate[action], 'function');
  assert.deepEqual(Object.keys(flash.setParams), ['address', 'value']);
  for (const spec of Object.values(flash.setParams)) {
    assert.ok(spec.description);
    assert.equal(spec.unit, null);
  }
  const names = ['w25q16', 'w25q32', 'w25q64', 'w25q128'];
  assert.equal(flash.chipsBy.param, 'model');
  assert.deepEqual(Object.keys(W25QXX_MODELS), names);
  const chips = names.flatMap((model, i) => {
    const part = model.toUpperCase();
    const aliases = [part, part + 'JV', part + (i ? 'FV' : 'BV')];
    assert.deepEqual(flash.chipsBy.values[model], aliases);
    return aliases;
  });
  assert.deepEqual(flash.chips, chips);
  for (const [i, model] of names.entries()) {
    const s = await make({ model });
    const state = s.state();
    const size = 2 ** (21 + i);
    assert.deepEqual(state, {
      model, sizeBytes: size, pageSize: 256, jedecId: [239, 64, 21 + i], sr1: 0, sr2: 0, sr3: 96,
      busy: false, wel: false, powerDown: false, reads: 0, writes: 0, erases: 0, allocatedPages: 0, ignored: 0, unmodeled: 0,
    });
    assert.deepEqual(JSON.parse(JSON.stringify(state)), state);
    assert.deepEqual(flash.observations.map(o => o.path).sort(), Object.keys(state).sort());
    for (const { path, type } of flash.observations) {
      assert.equal(Array.isArray(state[path]) ? 'array' : typeof state[path], type);
    }
    assert.throws(() => inject(s, size, 0), { code: 'SIM_CIRCUIT_INVALID' });
    assert.throws(() => inject(s, 0, 256), { code: 'SIM_CIRCUIT_INVALID' });
    inject(s, '0x' + (size - 1).toString(16), '0x12');
    inject(s, 0, 42);
    assert.deepEqual(read(s, size - 1, 2, true), [18, 42]);
    assert.deepEqual(read(s, size - 1, 2), [18, 42]);
    await assert.rejects(make({ model, data: { [size]: 0 } }), { code: 'SIM_CIRCUIT_INVALID' });
  }
  await assert.rejects(make({ data: { 0: 'junk' } }), { code: 'SIM_CIRCUIT_INVALID' });
});

test('ID framing, SFDP fallback, deep power-down, valid and invalid SPI modes', async () => {
  for (const [i, model] of Object.keys(W25QXX_MODELS).entries()) {
    const s = await make({ model });
    const id = 0x14 + i;
    for (const mode of [0, 3, null]) {
      assert.deepEqual(s.txn([0x9f, 0, 0, 0], mode).slice(1), [239, 64, id + 1]);
    }
    for (const a0 of [0, 1]) {
      assert.deepEqual(s.txn([0x90, 0, 0, a0, 0, 0, 0]).slice(4), a0 ? [id, 239, id] : [239, id, 239]);
    }
    assert.deepEqual(s.txn([0x4b, ...Array(12).fill(0)]).slice(1), [
      255, 255, 255, 255, 0x57, 0x32, 0x35, 0x51, 239, 64, id + 1, id,
    ]);
    assert.deepEqual(s.txn([0x5a, 0, 1, 2, 0, 0, 0]).slice(-2), [255, 255]);
    s.txn([0xb9]);
    assert.equal(s.state().powerDown, true);
    enable(s);
    assert.equal(s.state().wel, false);
    assert.deepEqual(s.txn([0x9f, 0, 0, 0]), Array(4).fill(255));
    assert.deepEqual(s.txn([0xab, 0, 0, 0, 0]), [255, 255, 255, 255, id]);
    assert.equal(s.state().powerDown, false);
    assert.equal(s.state().unmodeled, 0);
    for (const mode of [1, 2]) s.txn([6], mode);
    s.txn([0x81, 6, 6]);
    assert.equal(s.state().wel, false);
    assert.equal(s.state().unmodeled, 3);
    assert.equal(s.events.filter(e => e.kind === 'unmodeled').length, 3);
  }
});

test('status writes require authorization and reset reloads nonvolatile bits', async () => {
  const s = await make();
  const status = opcode => s.txn([opcode, 0, 0]).slice(1);
  enable(s);
  assert.deepEqual(status(5), [2, 2]);
  s.txn([4]);
  s.txn([1, 0xfc]);
  assert.deepEqual(status(5), [0, 0]);
  enable(s);
  s.txn([1, 0x24, 2]);
  assert.deepEqual(status(5), [0x24, 0x24]);
  assert.deepEqual(status(0x35), [2, 2]);
  for (const [op, val] of [[1, 0], [0x31, 0x40], [0x11, 0x20]]) {
    s.txn([0x50]);
    assert.equal(s.state().wel, false);
    s.txn([op, val]);
  }
  s.txn([0x11, 0]);
  assert.deepEqual(status(0x15), [0x20, 0x20]);
  s.txn([0x66]);
  enable(s); // Intervening instruction disarms reset.
  s.txn([0x99]);
  assert.equal(s.state().wel, true);
  s.txn([0x66]);
  s.txn([0x99]);
  assert.deepEqual(status(5), [0x24, 0x24]);
  assert.deepEqual(status(0x35), [2, 2]);
  assert.deepEqual(status(0x15), [96, 96]);
  assert.equal(s.state().unmodeled, 0);
});

test('program cycle timing, write enable, NOR masking and last 256 input bytes on page overflow', async () => {
  const s = await make({ data: { '0x1fe': '0xf0' } });
  const frame = [2, 0, 1, 254, 0xaf, 2, 3, 4];
  s.txn(frame);
  assert.equal(s.state().writes, 0);
  enable(s);
  s.txn([2, 0, 1]); // Truncated frame leaves WEL set.
  assert.equal(s.state().wel, true);
  s.txn(frame);
  assert.equal(s.state().wel, false);
  assert.equal(s.txn([5, 0])[1], 1);
  enable(s);
  assert.deepEqual(read(s, 0x1fe), [255]);
  s.advance(499);
  assert.equal(s.state().busy, true);
  s.advance(1);
  assert.deepEqual(read(s, 0x1fe, 3), [0xa0, 2, 255]);
  assert.deepEqual(read(s, 0x100, 2), [3, 4]);
  assert.equal(s.state().allocatedPages, 1);
  assert.equal(s.state().writes, 4);
  enable(s);
  s.txn([2, 0, 2, 0, ...Array(256).fill(0x0f), 0xf0]);
  s.advance(500);
  assert.deepEqual(read(s, 512, 2), [0xf0, 0x0f]);
  assert.equal(s.state().unmodeled, 0);
});

test('aligned sector, both block sizes and both chip erases release sparse pages', async () => {
  for (const [opcode, size] of [[0x20, 4096], [0x52, 32768], [0xd8, 65536], [0xc7, 0], [0x60, 0]]) {
    const start = 65536;
    const end = start + (size || 4096);
    const s = await make({ model: 'w25q128', data: { [start - 1]: 1, [start]: 2, [end - 1]: 3, [end]: 4 } });
    const frame = size ? [opcode, ...addressBytes(end - 17)] : [opcode];
    s.txn(frame);
    assert.equal(s.state().allocatedPages, 4);
    enable(s);
    s.txn(frame);
    assert.equal(s.state().wel, false);
    s.advance(999);
    assert.equal(s.state().busy, true);
    s.advance(1);
    assert.equal(s.state().busy, false);
    assert.equal(s.state().allocatedPages, size ? 2 : 0);
    assert.deepEqual(read(s, start - 1, 2), [size ? 1 : 255, 255]);
    assert.deepEqual(read(s, end - 1, 2), [255, size ? 4 : 255]);
    assert.equal(s.state().erases, 1);
    assert.equal(s.state().unmodeled, 0);
  }
});

test('power cycle cancels in-flight writes, retains committed data or restores initial image', async () => {
  for (const persist of [true, false]) {
    const s = await make({ persist, data: { 0: 0xcc } });
    enable(s);
    s.txn([2, 0, 0, 0, 0x81]);
    s.advance(500);
    enable(s);
    s.txn([2, 0, 1, 0, 0]);
    s.send({ device: 'd', power: false });
    s.send({ device: 'd', power: true });
    s.advance(500);
    assert.deepEqual(read(s, 0), [persist ? 0x80 : 0xcc]);
    assert.deepEqual(read(s, 256), [255]);
    assert.equal(s.state().allocatedPages, 1);
    inject(s, 0, 255);
    assert.equal(s.state().allocatedPages, 0);
    assert.equal(s.state().sr1, 0);
    assert.equal(s.state().unmodeled, 0);
  }
});

test('GPIO SPI samples the preview once per byte in both modes and respects WP and HOLD', async () => {
  for (const idle of [0, 1]) {
    const port = new McuPort({
      engine: 'fixture', caps: ['gpio-out', 'gpio-in', 'edges', 'spi'], resolve: n => n,
      hw: { nowUs: () => 0, input: () => {}, spiIndex: () => -1 }, buses: { spi: 0 },
    });
    port.powered = true;
    const pins = { mosi: 'M', miso: 'I', sck: 'S', cs: 'C', wp: 'W', hold: 'H' };
    const circuit = await loadCircuit({ devices: [{ id: 'flash', type: 'w25qxx', pins, programUs: 0, eraseUs: 0 }] });
    const w = createWorld({ port, circuit });
    const drive = (pin, level) => port.driver(pin, level, null);
    drive('S', idle);
    drive('C', 1);
    drive('W', 1);
    drive('H', 1);
    function transfer(byte) {
      let result = 0;
      for (let bit = 7; bit >= 0; bit--) {
        if (idle) drive('S', 0);
        drive('M', (byte >> bit) & 1);
        drive('S', 1);
        result = (result << 1) | (port.level('I') ?? 1);
        if (!idle) drive('S', 0);
      }
      return result;
    }
    function txn(...bytes) {
      drive('C', 0);
      const result = bytes.map(transfer);
      drive('C', 1);
      return result;
    }
    txn(6);
    txn(1, 0x80);
    drive('W', 0);
    txn(6);
    txn(2, 0, 1, 0, 42);
    txn(1, 0);
    assert.equal(w.report().flash.state.writes, 0);
    assert.equal(w.report().flash.state.sr1 & 0x80, 0x80);
    drive('W', 1);
    txn(6);
    txn(2, 0, 1, 0, 14, 28);
    drive('C', 0);
    [3, 0, 1, 0].forEach(transfer);
    assert.equal(transfer(0), 14);
    drive('H', 0);
    transfer(0);
    drive('H', 1);
    // HOLD may change while clock is idle. Issue a new read frame for the next byte.
    drive('C', 1);
    assert.equal(txn(3, 0, 1, 1, 0).at(-1), 28);
    assert.equal(w.report().flash.state.reads, 2);
    // Protect the bottom 4 KiB. An erase overlapping it is inhibited.
    txn(6);
    txn(1, 0x64);
    txn(6);
    txn(0x20, 0, 1, 0);
    assert.equal(txn(3, 0, 1, 0, 0).at(-1), 14);
    txn(6);
    txn(2, 0, 0x10, 0, 32);
    assert.equal(txn(3, 0, 0x10, 0, 0).at(-1), 32);
    assert.equal(w.report().flash.state.unmodeled, 0);
  }
});
