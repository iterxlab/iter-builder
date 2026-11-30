/**
 * [INPUT]: Public simulate API, simDescriptors() (the tmp102 descriptor as a base) and the avr_powerup_ack sketch.
 * [OUTPUT]: UNO evidence for the power-on reset time-out (HOST_CONTRACT §4.1 boot.startup): an I2C sensor that NACKs its address for
 *           350 µs after power-up (the MMA8451Q Tbt boot time, declared inline) acknowledges a probe made in the first lines of setup()
 *           with no delay, because the 0xFF low fuse holds the ATmega328P in reset for 16K CK + 14 CK + 65 ms while the sensor boots.
 *           Before the reset time-out was modelled the CPU ran from t = 0 and the probe got "ack 2" (address NACK).
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in. Expected values come from the ATmega328P data sheet (DS40002061B §9: low-power
 *        crystal, CKSEL0 1, SUT 11 → 16K CK start-up + 14 CK + 65 ms at VCC 5 V) and the UNO fuses in Arduino AVR 1.8.8 boards.txt.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate, simDescriptors } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/avr_powerup_ack/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

/* tmp102 plus a power-up window in which the address header is NACKed (as the MMA8451Q's Tbt: "I2C ready 350 µs after power-up") */
function quietBootSensor() {
  const d = structuredClone(simDescriptors().tmp102);
  d.type = 'quiet-boot-tmp102';
  d.datasheet = [...d.datasheet, { name: 'Freescale MMA8451Q Data Sheet: Technical Data (power-up window used for this fixture)', version: 'Rev. 8.1, 10/2013', sections: ['Electrical characteristics (Tbt boot time)'] }];
  d.labels = { ...(d.labels ?? {}), booting: false };
  d.measurements.boot = { timeUs: 350, sample: 'end', fields: {} };
  d.programs.powerBoot = { start: 'boot', measure: 'boot', repeat: 'once', done: [{ label: { booting: false } }] };
  d.powerUp = [{ label: { booting: true } }, { program: 'powerBoot' }, ...d.powerUp];
  d.nack = { read: 'l.booting', write: 'l.booting' };
  return d;
}

test('UNO: a sensor still booting for 350 µs after power-up acknowledges setup()\'s first probe — the reset time-out covers it', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const result = await simulate(ctx, {
    sketch, fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', duration: '1s', until: 'POWERUP done',
    circuit: { devices: [{ id: 'quiet', type: 'i2c-sensor', pins: { sda: 'A4', scl: 'A5' }, descriptor: quietBootSensor(), address: '0x48' }] },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  assert.match(result.serial, /^ack 0\r?\n/m, 'the address probe is acknowledged without a delay() in the sketch');
  const s = result.boot.startup;
  assert.equal(s.level, 'device');
  assert.deepEqual(s.fuses, { low: '0xFF', high: '0xDE', extended: '0xFD' });
  assert.equal(s.source, 'low-power-crystal');
  assert.equal(s.condition, 'crystal oscillator, slowly rising power');
  const releaseUs = (16384 + 14) / 16 + 65000;
  assert.ok(Math.abs(s.us - releaseUs) < 1e-6, `${s.us}`);
  assert.equal(s.powerOns.length, 1);
  assert.ok(Math.abs(s.powerOns[0].runAt - releaseUs) < 1e-6);
  assert.deepEqual(s.bootloader, { file: 'optiboot/optiboot_atmega328.hex', executed: false, reason: s.bootloader.reason });
  assert.ok(result.serialTimeline.segments[0].us > releaseUs, 'nothing is printed before the reset is released');
});
