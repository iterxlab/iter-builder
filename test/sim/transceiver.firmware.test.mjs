/**
 * [INPUT]: Public simulate API, ModbusMaster 2.0.1 and the e10_modbus sketch; the library-free e10_rs485_flush sketch.
 * [OUTPUT]: UNO evidence for rs485: ModbusMaster over SoftwareSerial with DE//RE on one pin reads holding registers 0..1 (1234, 5), writes 42 to
 *           register 1 and reads it back from the scene's Modbus RTU slave, with no truncated frame, contention or unmodeled byte; on the hardware
 *           USART, "OK" sent with Serial.flush() before dropping DE reaches the bus whole, while "NO" with DE dropped right after Serial.write()
 *           loses its first byte mid-frame (truncated) and the second never leaves (dropped).
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const enabled = process.env.ITERB_E2E === '1';

test('UNO: ModbusMaster reads and writes a Modbus RTU slave through a MAX485', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const result = await simulate(ctx, {
    sketch: fileURLToPath(new URL('./sketches/e10_modbus/', import.meta.url)), fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries: ['ModbusMaster@2.0.1'],
    duration: '10s', until: 'MODBUS done',
    circuit: { devices: [{ id: 'rs', type: 'rs485', pins: { tx: 'D3', rx: 'D2', de: 'D4', re: 'D4' }, modbus: { address: 7, holding: { 0: 1234, 1: 5 } } }] },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  assert.match(result.serial, /read 0 1234 5\r?\nwrite 0\r?\nagain 0 42\r?\nMODBUS done/);
  const s = result.devices.rs.state;
  assert.deepEqual([s.truncated, s.dropped, s.collisions, s.unmodeled], [0, 0, 0, 0]);
  assert.deepEqual(s.modbus.writes, [{ register: 1, value: 42 }]);
  assert.deepEqual(s.modbus.requests.map((r) => r.function), [3, 6, 3]);
});

test('UNO: dropping DE before the USART finished truncates the frame', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const result = await simulate(ctx, {
    sketch: fileURLToPath(new URL('./sketches/e10_rs485_flush/', import.meta.url)), fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', duration: '200ms',
    circuit: { devices: [{ id: 'rs', type: 'rs485', pins: { tx: 'D1', rx: 'D0', de: 'D2', re: 'D2' } }] },
  });
  const s = result.devices.rs.state;
  assert.deepEqual(s.bus.map((b) => Buffer.from(b.hex, 'hex').toString()), ['OK']);
  assert.equal(s.truncated, 1); assert.equal(s.dropped, 1);
});
