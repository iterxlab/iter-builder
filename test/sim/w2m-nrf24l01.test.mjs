/**
 * [INPUT]: Nordic Semiconductor nRF24L01+ Product Specification v1.0, §§6–9;
 * McuPort/createWorld, the public simulate API, and the RF24 1.6.2 UNO sketch.
 * [OUTPUT]: Offline register, SPI, FIFO, IRQ and power tests plus real firmware integration.
 * [POS]: test/sim standalone nrf24l01 suite with temporary registry wiring.
 * [PROTOCOL]: Use manual simulation time offline and serial-triggered stimuli on the UNO.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { dirs } from '../../src/core/config.mjs';
import { createContext, simulate } from '../../src/index.mjs';
import { DEVICE_TYPES } from '../../src/sim/devices/index.mjs';
import radio, { nrf24l01 } from '../../src/sim/devices/net/nrf24l01.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const temporarilyRegistered = [];
before(() => {
  if (!DEVICE_TYPES.has(radio.type)) {
    DEVICE_TYPES.set(radio.type, radio);
    temporarilyRegistered.push(radio.type);
  }
});
after(() => {
  for (const type of temporarilyRegistered) DEVICE_TYPES.delete(type);
  temporarilyRegistered.length = 0;
});

const pins = { mosi: 'D11', miso: 'D12', sck: 'D13', cs: 'D10', ce: 'D7', irq: 'D2' };
const device = { id: 'rf', type: 'nrf24l01', pins };

async function fixture(wiring = pins) {
  let now = 0;
  const port = new McuPort({
    engine: 'fixture', caps: ['spi', 'gpio-in', 'gpio-out', 'edges'], resolve: (pin) => pin,
    hw: { nowUs: () => now, input() {}, spiIndex: () => 0 }, buses: { spi: 1 },
  });
  port.powered = true;
  const events = [];
  const circuit = await loadCircuit({ devices: [{ ...device, pins: wiring }] });
  const w = createWorld({ circuit, port, onEvent: (e) => events.push(e) });
  const drive = (pin, level) => port.driver(wiring[pin], level, null);
  const level = (pin) => port.level(wiring[pin]);
  drive('cs', 1);
  drive('ce', 0);
  drive('sck', 0);
  const bus = port.spiBus(wiring.sck, wiring.mosi);
  const byte = (value, mode = 0) => bus.transfer(value, { mode, duplex: true });
  function txn(bytes, mode = 0) {
    drive('cs', 0);
    const out = bytes.map((b) => byte(b, mode));
    drive('cs', 1);
    return out;
  }
  function advance(us) {
    const end = now + us;
    while (port.nextDueUs() <= end) { now = port.nextDueUs(); port.fireDue(); }
    now = end;
  }
  return {
    drive, level, byte, txn, advance, events, state: () => w.report().rf.state,
    read: (reg, size = 1) => txn([reg, ...Array(size).fill(0xff)]).slice(1),
    write: (reg, ...bytes) => txn([reg | 0x20, ...bytes]),
    send(args) { w.send({ device: 'rf', ...args }); w.pump(); },
  };
}

test('device catalog, world state types and strict stimulus schema', async () => {
  assert.equal(radio, nrf24l01);
  const def = DEVICE_TYPES.get('nrf24l01');
  assert.deepEqual(def.chips, ['nRF24L01', 'nRF24L01+', 'Si24R1', 'Ci24R1']);
  assert.equal(def.chipsBy, undefined);
  assert.deepEqual(def.actions, ['set', 'receive']);
  for (const action of def.actions.filter((a) => a !== 'set')) assert.equal(typeof def.validate[action], 'function');
  assert.deepEqual(Object.keys(def.setParams).sort(), ['ack', 'rpd']);
  for (const spec of Object.values(def.setParams)) {
    assert.ok(spec.description.length > 0);
    assert.equal(spec.unit, null);
  }
  const f = await fixture({ cs: 'C', ce: 'E', sck: 'S', mosi: 'M' });
  const state = f.state();
  assert.deepEqual(state, JSON.parse(JSON.stringify(state)));
  assert.deepEqual(def.observations.map((o) => o.path).sort(), Object.keys(state).sort());
  for (const { path, type } of def.observations) assert.equal(Array.isArray(state[path]) ? 'array' : typeof state[path], type);
  for (const payload of [undefined, '', '0', 'a aa', '12X3', '00'.repeat(33), 255, ['gg']]) {
    assert.throws(() => f.send({ action: 'receive', payload }), /payload/);
  }
  for (const pipe of [-1, 6, 1.5, '1']) assert.throws(() => f.send({ action: 'receive', payload: 'ff', pipe }), /pipe/);
  assert.throws(() => f.send({ action: 'set', ack: 'false' }), /ack/);
  f.send({ action: 'receive', payload: 'fF'.repeat(32) });
  assert.equal(f.state().lastRxHex, 'ff'.repeat(32));
  f.write(5, 76);
  assert.equal(f.state().channel, 76);
  assert.equal(f.txn([0xff])[0], 0xff, 'unwired MISO');
});

test('UNO RF24@1.6.2 sends PING, reads PONG on IRQ and reports MAX_RT', { skip: process.env.ITERB_E2E !== '1' }, async () => {
  const ctx = await createContext({ quiet: true });
  const rf24Dir = path.join(dirs(ctx.env).libraries, 'RF24', '1.6.2');
  const control = {}, events = [];
  let output = '', step = 0;
  const r = await simulate(ctx, {
    sketch: fileURLToPath(new URL('./sketches/w2m_nrf24l01/', import.meta.url)),
    fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries: ['RF24@1.6.2'],
    properties: [`compiler.cpp.extra_flags="-I${rf24Dir}" -DW2M_RF24_UNO_BUILD`],
    duration: '1s', until: 'W2M done', circuit: { devices: [device] }, control,
    onDeviceEvent: (e) => events.push(e),
    onSerial(chunk) {
      output += chunk;
      if (step === 0 && /ready_rx\r?\n/.test(output)) {
        step++;
        control.send({ device: 'rf', action: 'receive', pipe: 1, payload: '504f4e4735363738' });
      }
      if (step === 1 && /ready_nack\r?\n/.test(output)) {
        step++;
        control.send({ device: 'rf', action: 'set', ack: false });
      }
    },
  });
  assert.equal(r.stoppedBy, 'until', JSON.stringify({ serial: r.serial, step, radio: r.devices.rf, events }));
  assert.equal(step, 2);
  assert.deepEqual(r.serial.trim().split(/\r?\n/), [
    'connected', 'channel 76', 'TX 1 1 1', 'ready_rx', 'RX 1 PONG5678 2 1', 'ready_nack', 'NACK 0 3 1', 'W2M done',
  ]);
  assert.equal(r.devices.rf.level, 'device');
  const state = r.devices.rf.state;
  const expectedTx = ['50494e4731323334', '4e41434b31323334'].map((payload, i) => ({
    payload, channel: 76, address: '314e6f6465', length: 8, autoAck: true, acked: i === 0,
  }));
  assert.deepEqual(state.txFrames, expectedTx);
  assert.deepEqual(events.filter((e) => e.kind === 'tx').map((e) => e.data), expectedTx);
  assert.deepEqual(events.filter((e) => e.kind === 'rx').map((e) => e.data), [{ payload: '504f4e4735363738', pipe: 1, length: 8 }]);
  assert.deepEqual([state.txCount, state.rxCount, state.txFailed, state.txQueue, state.rxQueue], [1, 1, 1, 0, 0]);
  assert.equal(state.status, 0x0e);
  assert.equal(state.ack, false);
  assert.equal(state.unmodeled, 0);
});

test('reset register map, partial address writes, writable bits, ACTIVATE and RPD', async () => {
  const f = await fixture();
  const reset = [
    8, 63, 3, 3, 3, 2, 14, 14, 0, 0, Array(5).fill(0xe7), Array(5).fill(0xc2),
    0xc3, 0xc4, 0xc5, 0xc6, Array(5).fill(0xe7), 0, 0, 0, 0, 0, 0, 0x11,
  ];
  for (const [reg, value] of reset.entries()) {
    const bytes = [value].flat();
    assert.deepEqual(f.txn([reg, ...Array(bytes.length).fill(0)]), [0x0e, ...bytes], 'register ' + reg);
  }
  for (const reg of [0x1c, 0x1d]) assert.deepEqual(f.read(reg), [0]);
  for (const [reg, mask] of [[0, 0x7f], [1, 63], [2, 63], [3, 3], [4, 255], [5, 127], [6, 0xbe],
    [0x11, 63], [0x12, 63], [0x13, 63], [0x14, 63], [0x15, 63], [0x16, 63], [0x1c, 63], [0x1d, 7]]) {
    f.write(reg, 0xff, 0);
    assert.deepEqual(f.read(reg), [mask]);
  }
  for (const reg of [0x0a, 0x0b, 0x10]) {
    f.write(reg, 1, 2, 3, 4, 5, 6);
    f.write(reg, 7, 8);
    assert.deepEqual(f.read(reg, 5), [7, 8, 3, 4, 5]);
  }
  for (const reg of [8, 9, 0x17]) {
    f.write(reg, 0xff);
    assert.deepEqual(f.read(reg), [reset[reg]]);
  }
  f.txn([0x50, 0x73]);
  assert.deepEqual(f.read(0x1d), [7]);
  f.write(0x1d, 4);
  assert.deepEqual(f.read(0x1d), [4]);
  f.send({ action: 'set', rpd: true });
  assert.deepEqual(f.read(9), [1]);
  f.send({ action: 'set', rpd: false });
  assert.deepEqual(f.read(9), [0]);
  assert.equal(f.level('irq'), 1);
  assert.equal(f.state().unmodeled, 0);
});

test('RX FIFO, pipe routing, width and ACK payloads commit at CSN boundaries', async () => {
  const f = await fixture();
  const receive = (pipe, payload) => f.send({ action: 'receive', pipe, payload });
  receive(5, 'ff');
  assert.equal(f.state().rxCount, 0);
  f.write(0x02, 0x3f);
  f.write(0x1c, 0x3f);
  f.write(0x1d, 6);
  f.txn([0xad, 0xaf]);
  f.txn([0xa9, 0x1a, 0x1b]);
  f.txn([0xad, 0x5b]);
  f.txn([0xa9, 0xee]); // fourth ACK payload discarded
  assert.deepEqual(f.txn([0x17, 0]), [0x0f, 0x21]);
  receive(1, '01 a2 B3');
  receive(5, 'bc');
  receive(5, 'de ad');
  receive(0, 'ee'); // RX FIFO full
  assert.deepEqual(f.events.filter((e) => e.kind === 'rx').map((e) => e.data.ackPayload), ['1a1b', 'af', '5b']);
  assert.deepEqual(f.txn([0x17, 0]), [0x62, 0x12]);
  assert.deepEqual(f.txn([0x60, 0]), [0x62, 3]);
  assert.equal(f.level('irq'), 0);
  f.write(0, 0x68);
  assert.equal(f.level('irq'), 1);
  f.write(0, 0x28); // RX_DR still unmasked
  assert.equal(f.level('irq'), 0);
  assert.equal(f.write(7, 0x40)[0], 0x62, 'STATUS before W1C');
  assert.equal(f.level('irq'), 1);
  f.drive('cs', 0);
  assert.deepEqual([f.byte(0x61), f.byte(0), f.byte(0)], [0x22, 1, 0xa2]);
  assert.equal(f.state().rxQueue, 3);
  f.drive('cs', 1);
  assert.deepEqual(f.txn([0x60, 0]), [0x2a, 1]);
  assert.deepEqual(f.txn([0x61, 0, 0]), [0x2a, 0xbc, 0]);
  f.txn([0xe2]);
  assert.deepEqual(f.txn([0x60, 0]), [0x2e, 0]);
  f.write(7, 0x70);
  assert.deepEqual(f.txn([0xff]), [0x0e]);
  assert.deepEqual([f.state().rxCount, f.state().lastRxHex, f.state().unmodeled], [3, 'dead', 0]);
});

test('bit-banged SPI shifts STATUS during the opcode and payload on subsequent clocks', async () => {
  const f = await fixture();
  f.send({ action: 'receive', payload: 'a53c' });
  f.drive('cs', 0);
  const bytes = [];
  for (const value of [0x61, 0xff, 0xff]) {
    let miso = 0;
    for (let bit = 7; bit >= 0; bit--) {
      f.drive('mosi', (value >> bit) & 1);
      f.drive('sck', 1);
      miso = (miso << 1) | f.level('miso');
      f.drive('sck', 0);
    }
    bytes.push(miso);
  }
  f.drive('cs', 1);
  assert.deepEqual(bytes, [0x42, 0xa5, 0x3c]);
  assert.deepEqual(f.txn([0xff]), [0x4e]);
  assert.equal(f.state().unmodeled, 0);
});

test('a packet arriving during an empty payload read survives CSN rising', async () => {
  const f = await fixture();
  f.drive('cs', 0);
  assert.equal(f.byte(0x61), 0x0e);
  assert.equal(f.byte(0), 0);
  f.send({ action: 'receive', payload: '1122' });
  assert.equal(f.byte(0), 0, 'the current read began with an empty FIFO');
  f.drive('cs', 1);
  assert.deepEqual(f.txn([0x61, 0, 0]), [0x42, 0x11, 0x22]);
  assert.deepEqual(f.txn([0x17, 0]), [0x4e, 0x11]);
  assert.equal(f.state().unmodeled, 0);
});

test('PTX drains three slots in order, honors NOACK, MAX_RT and IRQ masks, retries retained packet', async () => {
  const f = await fixture();
  f.write(0x10, 0x12, 0x34, 0x56, 0x78, 0x9a);
  f.write(3, 1); // three address bytes
  f.write(5, 76);
  f.send({ action: 'set', ack: false });
  f.txn([0xb0, 1]);
  f.txn([0xa0, 2]);
  f.txn([0xa0, 3]);
  f.txn([0xa0, 4]);
  assert.deepEqual(f.txn([0x17, 0]), [0x0f, 0x21]);
  f.drive('ce', 1);
  f.advance(1000);
  f.write(0, 0x0b);
  f.advance(1000);
  assert.equal(f.state().txCount, 0, 'power-down and PRX inhibit transmission');
  f.write(0, 0x2a);
  f.advance(249);
  assert.equal(f.state().txQueue, 3);
  f.advance(1);
  assert.equal(f.level('irq'), 1, 'TX_DS masked');
  f.advance(250);
  assert.deepEqual(f.txn([0x17, 0]), [0x3e, 1]);
  assert.equal(f.level('irq'), 0);
  f.advance(1000);
  assert.equal(f.state().txFailed, 1);
  assert.deepEqual(f.read(8), [0x11]);
  f.write(5, 76);
  assert.deepEqual(f.read(8), [1], 'RF_CH clears PLOS_CNT only');
  f.write(0, 0x3a);
  assert.equal(f.level('irq'), 1);
  f.send({ action: 'set', ack: true });
  f.write(7, 0x10);
  f.advance(500);
  assert.deepEqual(f.txn([0x17, 0]), [0x2e, 0x11]);
  assert.deepEqual(f.state().txFrames.map((p) => [p.payload, p.address, p.autoAck, p.acked]), [
    ['01', '123456', false, false], ['02', '123456', true, false], ['02', '123456', true, true], ['03', '123456', true, true],
  ]);
  assert.deepEqual([f.state().txCount, f.state().txFailed, f.state().unmodeled], [3, 1, 0]);
});

test('TX payload boundary, CE pulse, reuse, flush cancellation and power cycle', async () => {
  const f = await fixture();
  f.write(1, 0);
  f.write(0, 0x0a);
  f.send({ action: 'set', ack: false, rpd: true });
  f.drive('ce', 1);
  f.drive('cs', 0);
  f.byte(0xa0);
  for (let i = 0; i < 33; i++) f.byte(i);
  f.advance(500);
  assert.equal(f.state().txQueue, 0);
  f.drive('cs', 1);
  assert.equal(f.state().txQueue, 1);
  f.advance(10);
  f.drive('ce', 0);
  f.advance(240);
  assert.equal(f.state().txFrames[0].length, 32);
  assert.equal(f.state().lastTxHex, '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f');
  f.txn([0xe3]);
  assert.deepEqual(f.read(0x17), [0x51]);
  f.drive('ce', 1);
  f.advance(750);
  f.write(7, 0x20);
  f.advance(250);
  assert.equal(f.state().txCount, 2, 'one reused payload per CE pulse');
  f.txn([0xa0, 0x44]);
  assert.deepEqual(f.read(0x17), [1]);
  f.txn([0xe1]);
  f.advance(250);
  assert.equal(f.state().txCount, 2);
  f.send({ action: 'receive', payload: '12' });
  f.txn([0xa0, 0x55]);
  f.advance(100);
  f.send({ power: false });
  assert.deepEqual(f.txn([0xff]), [0xff]);
  f.send({ power: true });
  f.advance(500);
  assert.deepEqual(f.txn([0x17, 0]), [0x0e, 0x11]);
  assert.deepEqual(f.read(0), [8]);
  assert.deepEqual(f.read(1), [63]);
  assert.deepEqual(f.read(9), [1]);
  assert.equal(f.state().ack, false);
  assert.equal(f.level('irq'), 1);
  assert.equal(f.state().txCount, 2, 'in-flight TX canceled');
  assert.equal(f.state().unmodeled, 0);
});

test('wrong SPI modes, reserved registers, invalid pipe opcodes and unknown commands', async () => {
  const f = await fixture();
  for (const mode of [1, 2, 3]) f.txn([0x25, 99, 99], mode);
  assert.deepEqual(f.read(5), [2]);
  assert.equal(f.state().unmodeled, 3);
  for (const cmd of [0x18, 0x3e, 0xae, 0xaf, 0x99]) f.txn([cmd, 0]);
  assert.equal(f.state().unmodeled, 8);
  assert.equal(f.state().txQueue, 0);
});
