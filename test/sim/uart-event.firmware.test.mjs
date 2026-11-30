/**
 * [INPUT]: Public simulate API and the e8_voice / e8_rdm6300 sketches.
 * [OUTPUT]: AVR evidence for the uart-event model with only the module TX wired: UNO SoftwareSerial receives the project-configured voice frames
 *           (LED on for command 1, off for command 2); Mega 2560 hardware Serial1 (RX1 only) receives two RDM6300 frames with valid XOR checksums.
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const enabled = process.env.ITERB_E2E === '1';

test('UNO: a voice module (TX only, SoftwareSerial) sends the configured frames for recognized commands', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const result = await simulate(ctx, {
    sketch: fileURLToPath(new URL('./sketches/e8_voice/', import.meta.url)), fqbn: 'arduino:avr:uno', platformVersion: '1.8.8',
    duration: '3s', until: 'voice done',
    circuit: {
      devices: [{ id: 'voice', type: 'uart-event', model: 'su-03t', baud: 9600, pins: { rx: 'D2' }, frames: '1=AA 55 01 55 AA; 2=AA 55 02 55 AA' }],
      stimuli: [{ at: '500ms', device: 'voice', action: 'event', id: 1 }, { at: '1s', device: 'voice', action: 'event', id: 2 }],
      expect: [{ pin: 'D13', path: 'level', from: '600ms', to: '990ms', mode: 'always', equals: 1 }],
    },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  assert.match(result.serial, /listening\r?\ncmd 1\r?\ncmd 2\r?\nvoice done/);
  assert.ok(result.checks.every((c) => c.ok), JSON.stringify(result.checks));
  assert.deepEqual([result.devices.voice.state.events, result.devices.voice.state.unmodeled], [2, 0]);
});

test('Mega 2560: an RDM6300 on Serial1 with only RX1 wired delivers card frames with valid checksums', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const result = await simulate(ctx, {
    sketch: fileURLToPath(new URL('./sketches/e8_rdm6300/', import.meta.url)), fqbn: 'arduino:avr:mega', platformVersion: '1.8.8',
    duration: '3s', until: 'rfid done',
    circuit: {
      devices: [{ id: 'rfid', type: 'uart-event', model: 'rdm6300', pins: { rx: 'D19' } }],
      stimuli: [
        { at: '300ms', device: 'rfid', action: 'event', tag: '62E3086CED' },
        { at: '600ms', device: 'rfid', action: 'event', present: false },
        { at: '900ms', device: 'rfid', action: 'event', tag: '1A00C4D2E3' },
      ],
    },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  assert.match(result.serial, /card 62E3086CED ok\r?\ncard 1A00C4D2E3 ok\r?\nrfid done/);
});
