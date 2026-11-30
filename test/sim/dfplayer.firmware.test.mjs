/**
 * [INPUT]: Public simulate API, DFRobotDFPlayerMini 1.0.6 and the e5_dfplayer sketch.
 * [OUTPUT]: UNO / ESP32-C3 evidence for the dfplayer-mini model: begin() with ACK and reset succeeds, volume and file-count queries,
 *           BUSY low while playing, the TF track-finished report (DFPlayerPlayFinished = 5, track 2) after the track time, the pointer on
 *           track 3, DFPlayerError (6) FileIndexOut (5) for a missing track, and the player events (status, track, volume, finished).
 *           UNO evidence for yx5300 with MD_YX5300 1.3.1: begin() (its device-select lands inside the 500 ms init and gets error 01 busy), ACK before each query result,
 *           status 0x0201 while playing, the 0x3D end report and error 05 for a missing track.
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/e5_dfplayer/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

for (const [board, fqbn, platformVersion, pin] of [
  ['UNO', 'arduino:avr:uno', '1.8.8', (n) => 'D' + n],
  ['ESP32-C3', 'esp32:esp32:esp32c3', '3.3.12', (n) => 'GPIO' + n],
]) {
  test(`${board}: DFRobotDFPlayerMini begins, queries, plays a track to its finished report and sees a missing track`, { skip: !enabled }, async () => {
    const ctx = await createContext({ quiet: true });
    const events = [];
    const result = await simulate(ctx, {
      sketch, fqbn, platformVersion, lockedLibraries: ['DFRobotDFPlayerMini@1.0.6'], duration: '12s', until: 'DF done', onDeviceEvent: (e) => events.push(e),
      circuit: { devices: [{ id: 'mp3', type: 'dfplayer-mini', pins: { tx: pin(6), rx: pin(7), busy: pin(5) }, tracks: 3, trackMs: 1000 }] },
    });
    assert.equal(result.stoppedBy, 'until', result.serial);
    const begin = /begin (\d) (\d+)/.exec(result.serial);
    assert.equal(begin[1], '1', 'begin() saw the TF card online after the reset');
    // begin(): reset, wait for 0x3F (initMs 1500 ms), then delay(200).
    assert.ok(Number(begin[2]) >= 1700 && Number(begin[2]) < 1800, `begin took ${begin[2]} ms`);
    assert.match(result.serial, /volume 20\r?\nfiles 3\r?\nidle busy 1\r?\n/);
    assert.match(result.serial, /playing busy 0 513\r?\n/, 'BUSY low and 0x42 = TF card, playing');
    const finished = /finished 5 2 (\d+)/.exec(result.serial);
    assert.ok(finished, result.serial);
    // Stamped before play(): the 10-byte play frame reaches the module after 10 x 10 bits at 9600 baud, the 1000 ms track plays,
    // and the 10-byte finished report takes the same 10.4 ms back, so the report cannot be in millis() before 1020 on either board.
    // The rest is the sketch's 1 ms polling and the library's frame parsing.
    const frameMs = (10 * 10 * 1000) / 9600;
    const earliest = Math.floor(1000 + 2 * frameMs);
    assert.ok(Number(finished[1]) >= earliest && Number(finished[1]) < earliest + 6, `finished after ${finished[1]} ms, earliest ${earliest}`);
    assert.match(result.serial, /after busy 1 3\r?\nerror 6 5\r?\n/);
    const s = result.devices.mp3.state;
    assert.deepEqual([s.status, s.track, s.volume, s.finished, s.badFrames, s.unmodeled], ['stopped', 3, 20, 1, 0, 0]);
    assert.equal(result.devices.mp3.level, 'device');
    // The player event publishes status, track, volume and the finished count; the last one is the final state.
    const published = events.filter((e) => e.kind === 'player').map((e) => e.data);
    assert.ok(published.some((p) => p.status === 'playing' && p.track === 2 && p.volume === 20 && p.finished === 0), JSON.stringify(published));
    assert.deepEqual(published.at(-1), { status: 'stopped', track: 3, volume: 20, finished: 1 });
  });
}

const yxSketch = fileURLToPath(new URL('./sketches/e9_yx5300/', import.meta.url));
test('UNO: MD_YX5300 begins, sets and queries the volume, plays a track to its 0x3D end and sees a missing track on yx5300', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const result = await simulate(ctx, {
    sketch: yxSketch, fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries: ['MD_YX5300@1.3.1'], duration: '10s', until: 'YX done',
    circuit: { devices: [{ id: 'mp3', type: 'yx5300', pins: { tx: 'D6', rx: 'D7', busy: 'D5' }, tracks: 3, trackMs: 1000 }] },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  const sts = [...result.serial.matchAll(/sts ([0-9A-F]+) (\d+)/g)].map((m) => [parseInt(m[1], 16), Number(m[2])]);
  // begin(): reset ACK; device(TF) goes out 20 ms later, inside the file-system initialisation, so it gets error 01 (busy, datasheet 0x40 table);
  // then the 0x3F online report (TF = 0x02) at the end of the 500 ms init.
  assert.deepEqual(sts.slice(0, 3), [[0x41, 0], [0x40, 1], [0x3f, 2]], result.serial);
  const after = sts.slice(3);
  // FB = 1 on every request: each command is acknowledged, a query result follows its ACK.
  assert.deepEqual(after.slice(0, 3), [[0x41, 0], [0x41, 0], [0x43, 15]]);
  assert.deepEqual(after.slice(3, 6), [[0x41, 0], [0x41, 0], [0x42, 0x0201]], 'playing on the TF card');
  assert.deepEqual(after.slice(6), [[0x3d, 2], [0x40, 5]], 'track 2 finished; track 9 of 3 is out of range');
  const s = result.devices.mp3.state;
  assert.deepEqual([s.status, s.track, s.volume, s.finished, s.badFrames, s.unmodeled], ['stopped', 3, 15, 1, 0, 0]);
  assert.equal(result.devices.mp3.level, 'device');
});
