/**
 * [INPUT]: Public simulate API, MT6701-arduino 1.2.1 (I_AM_ENGINEER) and the b2_mt6701 sketch on UNO.
 * [OUTPUT]: Real-firmware evidence for mt6701 over I2C (single-byte reads of 0x03 then 0x04, as Figure-20) and mt6701-ssi over hardware SPI
 *           (SPI_MODE1, 24-bit frame, Mg[1:0] field status): angles injected by the host come back at 14-bit resolution.
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in. Expected angles: floor(angle / 360 x 16384) x 360 / 16384 (MT6701 Rev.1.8 7.7.2 / 7.8.2).
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/b2_mt6701/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';
const quantized = (deg) => (Math.floor((deg / 360) * 16384) * 360) / 16384;

test('UNO: MT6701-arduino reads the angle over I2C and SSI', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const control = {};
  let output = ''; let sent = false;
  const r = await simulate(ctx, {
    sketch, fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries: ['MT6701-arduino@1.2.1'], duration: '3s', until: 'mt6701 done', control,
    onSerial(chunk) {
      output += chunk;
      if (!sent && /ready1\r?\n/.test(output)) {
        sent = true;
        control.send({ device: 'enc', action: 'set', angle: 271.25 });
        control.send({ device: 'ssi', action: 'set', angle: 12.5, field: 'weak' });
      }
    },
    circuit: { devices: [
      { id: 'enc', type: 'mt6701', pins: { sda: 'A4', scl: 'A5' }, angle: 33.3 },
      { id: 'ssi', type: 'mt6701-ssi', pins: { sck: 'D13', cs: 'D10', miso: 'D12' }, angle: 300 },
    ] },
  });
  assert.equal(r.stoppedBy, 'until', r.serial);
  assert.match(r.serial, /init ok/, r.serial);
  const line = (tag) => { const m = r.serial.match(new RegExp(`${tag} i2c=(-?[0-9.]+) ssi=(-?[0-9.]+) st=([0-9])`)); assert.ok(m, r.serial); return m.slice(1).map(Number); };
  const near = (got, want) => assert.ok(Math.abs(got - want) < 0.0006, `${got} vs ${want}`);
  const [a1, a2, a3] = line('a');
  near(a1, quantized(33.3)); near(a2, quantized(300)); assert.equal(a3, 0);
  const [b1, b2, b3] = line('b');
  near(b1, quantized(271.25)); near(b2, quantized(12.5)); assert.equal(b3, 2, 'Mg[1:0] = 2: field too weak');
  assert.equal(r.devices.enc.state.unmodeled, 0);
  assert.equal(r.devices.ssi.state.unmodeled, 0);
});
