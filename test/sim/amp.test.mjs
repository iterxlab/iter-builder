/**
 * [INPUT]: McuPort with a fake engine (manual clock), createWorld/loadCircuit, the audio-amp device and i2s-amp with chip max98357a, the ESP I2sHub.
 * [OUTPUT]: Control-pin facts of analog-input amplifiers and the MAX98357A SD_MODE: polarity per datasheet (PAM8403/PAM8406 SHDN and MUTE low-active
 *           with internal pull-ups, TPA2005D1 SHUTDOWN low-active, LM4871 SHUTDOWN high-active), undefined floating inputs counted unmodeled,
 *           the TPA2005D1 9 ms and MAX98357A 7 ms turn-on times, and MAX98357A shutdown / left / (left + right)/2 selection over the I2S hub and the pins.
 * [POS]: Unit regression for src/sim/devices/audio/amp.mjs and the max98357a option of src/sim/devices/audio/i2s.mjs. Expected values come from the
 *        datasheets cited in those files, not from the models.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { I2sHub } from '../../src/sim/esp/i2s-hub.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const ALL_CAPS = ['gpio-out', 'gpio-in', 'edges', 'timed-read', 'pulses', 'adc', 'i2c', 'spi', 'i2s', 'uart', 'wifi', 'ble'];

async function world(devices, { hub = null } = {}) {
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0 };
  const port = new McuPort({ engine: 'fake', caps: ALL_CAPS, resolve: (n) => n, hw, buses: { i2c: 1, spi: 1, uart: 1 } });
  if (hub) port.i2sHub = () => hub;
  port.powered = true;
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices }), port, onEvent: (e) => events.push(e) });
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  return { port, w, events, advance, setNow: (v) => { t = v; }, now: () => t, state: (id) => w.report()[id].state, pin: (p, level) => port.driver(p, level, null) };
}
const MS = 1000;

test('audio-amp PAM8403: SHDN and MUTE are low-active with internal pull-ups (floating = playing)', async () => {
  const b = await world([{ id: 'a', type: 'audio-amp', chip: 'pam8403', pins: { sd: 'S', mute: 'M' } }]);
  assert.deepEqual([b.state('a').shutdown, b.state('a').muted, b.state('a').on], [false, false, true], 'both inputs float high through the pull-ups');
  b.pin('M', 0);
  assert.deepEqual([b.state('a').muted, b.state('a').on], [true, false]);
  b.pin('M', 1); b.pin('S', 0);
  assert.deepEqual([b.state('a').shutdown, b.state('a').on], [true, false]);
  b.advance(5 * MS); b.pin('S', 1); b.advance(10 * MS); b.pin('S', 0);
  const s = b.state('a');
  assert.equal(s.onCount, 3, 'floating at start, unmute, out of shutdown');
  assert.equal(s.lastOnMs, 10, 'no start-up time is given in the PAM8403 datasheet');
  assert.equal(s.unmodeled, 0);
});

test('audio-amp PAM8406: MODE selects class D / AB and may not float', async () => {
  const b = await world([{ id: 'a', type: 'audio-amp', chip: 'pam8406', pins: { mode: 'D' } }]);
  b.pin('D', 1);
  assert.equal(b.state('a').classMode, 'class-d');
  b.pin('D', 0);
  assert.equal(b.state('a').classMode, 'class-ab');
  b.pin('D', null);
  assert.equal(b.state('a').classMode, null);
  assert.equal(b.state('a').unmodeled, 1);
  assert.equal(b.events.find((e) => e.kind === 'unmodeled').data.pin, 'mode');
});

test('audio-amp TPA2005D1: SHUTDOWN low-active, 9 ms start-up, floating undefined', async () => {
  const b = await world([{ id: 'a', type: 'audio-amp', chip: 'tpa2005d1', pins: { sd: 'S' } }]);
  b.pin('S', 0);
  assert.deepEqual([b.state('a').shutdown, b.state('a').on], [true, false]);
  b.pin('S', 1);
  assert.deepEqual([b.state('a').shutdown, b.state('a').starting, b.state('a').on], [false, true, false]);
  b.advance(8.9 * MS);
  assert.equal(b.state('a').on, false);
  b.advance(0.1 * MS);
  assert.equal(b.state('a').on, true);
  assert.equal(b.state('a').lastOnAtMs, 9);
  b.pin('S', null);
  assert.deepEqual([b.state('a').shutdown, b.state('a').on, b.state('a').unmodeled], [null, false, 1]);
});

test('audio-amp LM4871: SHUTDOWN is high-active; an untied unwired shutdown pin is a circuit error', async () => {
  const b = await world([{ id: 'a', type: 'audio-amp', chip: 'lm4871', pins: { sd: 'S' } }]);
  b.pin('S', 1);
  assert.equal(b.state('a').on, false);
  b.pin('S', 0);
  assert.equal(b.state('a').on, true);
  await assert.rejects(world([{ id: 'a', type: 'audio-amp', chip: 'lm4871', pins: {} }]), (e) => e.code === 'SIM_CIRCUIT_INVALID' && /sd has no internal pull/.test(e.message));
  const tied = await world([{ id: 'a', type: 'audio-amp', chip: 'lm4871', pins: {}, tied: { sd: 0 } }]);
  assert.equal(tied.state('a').on, true);
  await assert.rejects(world([{ id: 'a', type: 'audio-amp', chip: 'tpa2005d1', pins: { mute: 'M', sd: 'S' } }]), (e) => e.code === 'SIM_CIRCUIT_INVALID' && /mute does not exist/.test(e.message));
});

test('i2s-amp max98357a: SD_MODE low or floating is shutdown, high plays after tON 7 ms; bus samples still counted', async () => {
  const hub = new I2sHub(); hub.configure({ rate: 16000, bits: 16, channels: 2 });
  const b = await world([{ id: 'a', type: 'i2s-amp', chip: 'max98357a', pins: { bclk: 'B', ws: 'W', din: 'D', sd: 'S' } }], { hub });
  const frames = (pairs) => { const buf = Buffer.alloc(pairs.length * 4); pairs.forEach(([l, r], i) => { buf.writeInt16LE(l, i * 4); buf.writeInt16LE(r, i * 4 + 2); }); hub.write(buf); };
  assert.deepEqual([b.state('a').enabled, b.state('a').mode], [false, 'shutdown'], 'internal 100 kΩ pull-down on a floating SD_MODE');
  frames([[100, -200]]);
  assert.deepEqual([b.state('a').samples, b.state('a').played], [1, 0]);
  b.pin('S', 1);
  assert.deepEqual([b.state('a').enabled, b.state('a').starting], [true, true]);
  b.advance(6.9 * MS); frames([[300, 0]]);
  assert.equal(b.state('a').played, 0, 'still inside the turn-on time');
  b.advance(0.1 * MS); frames([[1000, -3000], [-2000, 50]]);
  const s = b.state('a');
  assert.deepEqual([s.played, s.playedPeak, s.receiving, s.rateHz, s.mode], [2, 2000, true, 16000, 'left'], 'SD_MODE driven high selects the left word');
  b.pin('S', 0);
  assert.deepEqual([b.state('a').enabled, b.state('a').receiving], [false, false]);
});

test('i2s-amp max98357a: channel "mix" plays (left + right)/2; rates outside 8..96 kHz are unmodeled', async () => {
  const hub = new I2sHub(); hub.configure({ rate: 4000, bits: 16, channels: 2 });
  const b = await world([{ id: 'a', type: 'i2s-amp', chip: 'max98357a', channel: 'mix', pins: { bclk: 'B', ws: 'W', din: 'D' } }], { hub });
  b.advance(7 * MS);
  const buf = Buffer.alloc(4); buf.writeInt16LE(1000, 0); buf.writeInt16LE(-3000, 2); hub.write(buf);
  assert.deepEqual([b.state('a').played, b.state('a').playedPeak, b.state('a').mode], [1, 1000, 'mix'], 'unwired SD_MODE = board strap at the declared channel');
  assert.equal(b.state('a').unmodeled, 1);
  await assert.rejects(world([{ id: 'a', type: 'i2s-amp', channel: 'mix', pins: { bclk: 'B', ws: 'W', din: 'D' } }]), (e) => e.code === 'SIM_CIRCUIT_INVALID');
});

test('i2s-amp max98357a: pin-level I2S with LRCLK low = left word (Table 3)', async () => {
  const b = await world([{ id: 'a', type: 'i2s-amp', chip: 'max98357a', pins: { bclk: 'C', ws: 'W', din: 'D', sd: 'S' }, blockSamples: 16 }]);
  b.pin('S', 1); b.advance(7 * MS);
  const clockWord = (word, ws) => {
    for (let i = 15; i >= 0; i--) {
      b.pin('C', 0); b.pin('W', i === 0 ? (ws ? 0 : 1) : ws); b.pin('D', (word >> i) & 1);
      b.setNow(b.now() + 1); b.pin('C', 1); b.setNow(b.now() + 1);
    }
  };
  b.pin('W', 1); clockWord(0, 1);
  for (const [l, r] of [[0x1234, 0x0111], [0x0222, 0x5678]]) { clockWord(l, 0); clockWord(r, 1); }
  clockWord(0, 0); clockWord(0, 1);
  assert.equal(b.state('a').playedPeak, 0x1234, 'only left words reach the speaker');
});
