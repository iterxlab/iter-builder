/**
 * [INPUT]: Public simulate API and the e9_players sketch (hand-written frames from the JQ8400 / SYN6288 manuals over SoftwareSerial, digitalWrite triggers).
 * [OUTPUT]: UNO evidence for jq-dy-player (total, status and current-track replies with the 8-bit sum, BUSY high while playing, volume 25),
 *           syn6288 (0x41 for the frame, 0x4F when the GB2312 text "你好" has been spoken, the decoded text and BUSY) and trigger-player
 *           (a 60 ms low pulse on IO1 plays file 00002).
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/e9_players/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

test('UNO: hand-written JQ8400 and SYN6288 frames and IO triggers drive jq-dy-player, syn6288 and trigger-player', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const result = await simulate(ctx, {
    sketch, fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries: [], duration: '6s', until: 'players done',
    circuit: { devices: [
      { id: 'jq', type: 'jq-dy-player', pins: { tx: 'D6', rx: 'D7', busy: 'D5' }, tracks: 4, trackMs: 5000 },
      { id: 'tts', type: 'syn6288', pins: { tx: 'D8', rx: 'D9', busy: 'D4' }, charMs: 300 },
      { id: 'keys', type: 'trigger-player', pins: { io0: 'D2', io1: 'D3', busy: 'A0' }, busyActive: 'high', tracks: 8, trackMs: 3000 },
    ] },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  assert.match(result.serial, /jq total 4\r?\njq status 1\r?\njq current 2\r?\n/);
  assert.match(result.serial, /tts ack 41\r?\ntts end 4F\r?\n/);
  const jq = result.devices.jq.state; const tts = result.devices.tts.state; const keys = result.devices.keys.state;
  assert.deepEqual([jq.status, jq.track, jq.volume, jq.badFrames, jq.unmodeled], ['playing', 2, 25, 0, 0]);
  assert.deepEqual([tts.text, tts.encoding, tts.status, tts.utterances, tts.badFrames], ['你好', 'gb2312', 'idle', 1, 0]);
  assert.deepEqual([keys.status, keys.track, keys.triggers], ['playing', 2, 1]);
  for (const id of ['jq', 'tts', 'keys']) assert.equal(result.devices[id].level, 'device', id);
});
