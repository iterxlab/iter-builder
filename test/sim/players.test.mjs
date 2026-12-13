/**
 * [INPUT]: 真实 McuPort、电路合同与外设世界；测试自己推进时钟、自己当 MCU 送串口帧与拉低 IO 脚。
 * [OUTPUT]: 播放器与语音合成离线回归：jq-dy-player（0xAA 帧与 SM、上电缺省、查询应答、模式 00/01/02/07 的曲末行为、BUSY 高有效、越界与表外命令 unmodeled、坏 SM 不应答）；
 *           trigger-player（独立模式一脚一曲、按键模式松开后播完即停与按住循环、电平模式释放即停、组合模式按取反二进制选曲且中间组合不触发、卡上没有的曲目 unmodeled）；
 *           syn6288（XOR 帧、0x4A/0x41/0x45/0x4F 回传、GB2312 与 UNICODE 文本解码、控制标记、BUSY 高 = 忙、查询忙闲、暂停恢复、长度与校验错、帧内 8 ms 间隔）。
 * [POS]: test/sim 中无需工具链的播放器模型行为测试，覆盖九键板正负触发和第九首。依据见 src/sim/devices/audio/aa-player.mjs、trigger-player.mjs、syn6288.mjs 文件头。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { aaFrame } from '../../src/sim/devices/audio/aa-player.mjs';
import { synFrame } from '../../src/sim/devices/audio/syn6288.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const MS = 1000;

async function bench(device) {
  let t = 0;
  const port = new McuPort({ engine: 'fake', caps: ['uart', 'gpio-in', 'gpio-out'], resolve: (pin) => pin,
    hw: { nowUs: () => t, input() {}, uartIndex: () => 0, boot() {}, halt() {}, idleTo() {} }, buses: { uart: 1 } });
  port.powered = true;
  const out = [];
  port.uart[0].feed = (byte) => { out.push(byte); return true; };
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'p', ...device }] }), port, onEvent: (e) => events.push(e) });
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  const bytes = (list, gapUs = 0) => { for (const byte of list) { port.uart[0].fromMcu(byte); if (gapUs) advance(gapUs); } };
  const take = () => out.splice(0);
  return { port, w, events, advance, bytes, take, state: () => w.report().p.state, pin: (name, level) => port.driver(name, level, null), level: (name) => port.level(name) };
}

/* ---------------- jq-dy-player ---------------- */
const jq = (params = {}) => bench({ type: 'jq-dy-player', pins: { tx: 'TX', rx: 'RX', busy: 'BUSY' }, ...params });

test('jq-dy-player: power-up defaults, queries answer in AA frames with the 8-bit sum, nothing is sent unasked', async () => {
  assert.deepEqual(aaFrame(0x01), [0xaa, 0x01, 0x00, 0xab], 'manual: query status AA 01 00 AB');
  assert.deepEqual(aaFrame(0x07, [0x00, 0x08]), [0xaa, 0x07, 0x02, 0x00, 0x08, 0xbb], 'manual example: play the 8th audio');
  const p = await jq({ tracks: 5 });
  p.advance(3000 * MS);
  assert.deepEqual(p.take(), [], 'the module never initiates communication');
  assert.deepEqual([p.state().volume, p.state().mode, p.state().status, p.level('BUSY')], [20, 2, 'stopped', 0]);
  p.bytes(aaFrame(0x0c)); p.bytes(aaFrame(0x09)); p.bytes(aaFrame(0x0a)); p.bytes(aaFrame(0x01));
  p.advance(50 * MS);
  assert.deepEqual(p.take(), [...aaFrame(0x0c, [0, 5]), ...aaFrame(0x09, [0x02]), ...aaFrame(0x0a, [0x01]), ...aaFrame(0x01, [0])]);
});

test('jq-dy-player: play, pause, BUSY high while playing, single stop at the end, then the modes 00, 01 and 07', async () => {
  const p = await jq({ tracks: 3, trackMs: 1000 });
  p.bytes(aaFrame(0x07, [0, 2]));
  p.advance(10 * MS);
  assert.deepEqual([p.state().status, p.state().track, p.level('BUSY')], ['playing', 2, 1], 'JQ8400 P02: high while playing');
  p.bytes(aaFrame(0x03)); p.advance(500 * MS);
  assert.equal(p.state().status, 'paused');
  p.bytes(aaFrame(0x02)); p.advance(1100 * MS);
  assert.deepEqual([p.state().status, p.state().track, p.state().finished, p.level('BUSY')], ['stopped', 2, 1, 0], '0x02 plays from the start; single stop keeps the track');
  p.bytes(aaFrame(0x18, [0x00])); p.bytes(aaFrame(0x07, [0, 3])); p.advance(1500 * MS);
  assert.deepEqual([p.state().status, p.state().track], ['playing', 1], 'loop all wraps to the first track');
  p.bytes(aaFrame(0x18, [0x01])); p.advance(2000 * MS);
  assert.equal(p.state().track, 1, 'single loop repeats');
  p.bytes(aaFrame(0x18, [0x07])); p.bytes(aaFrame(0x07, [0, 2])); p.advance(2500 * MS);
  assert.deepEqual([p.state().status, p.state().track], ['stopped', 3], 'sequence: plays through to the last track, then stops');
  p.bytes(aaFrame(0x0d)); p.advance(10 * MS);
  assert.deepEqual(p.take(), aaFrame(0x0d, [0, 3]));
});

test('jq-dy-player: volume, selecting without playing, out-of-range and unmodelled commands, a bad sum gets no answer', async () => {
  const p = await jq({ tracks: 3, busyActive: 'low' });
  assert.equal(p.level('BUSY'), 1, 'busyActive low: idle high');
  p.bytes(aaFrame(0x13, [25])); p.bytes(aaFrame(0x14)); p.bytes(aaFrame(0x14));
  p.advance(5 * MS);
  assert.equal(p.state().volume, 27);
  p.bytes(aaFrame(0x13, [31])); p.advance(5 * MS);
  assert.deepEqual([p.state().volume, p.state().unmodeled], [27, 1], 'above 30: the manual does not say');
  p.bytes(aaFrame(0x1f, [0, 3])); p.advance(5 * MS);
  assert.deepEqual([p.state().status, p.state().track], ['stopped', 3]);
  p.bytes(aaFrame(0x07, [0, 9])); p.bytes(aaFrame(0x18, [0x03])); p.bytes(aaFrame(0x16, [1, 0, 2]));
  p.advance(5 * MS);
  assert.equal(p.state().unmodeled, 4, 'missing track, random mode, insertion play');
  const bad = aaFrame(0x01); bad[3] ^= 0x10;
  p.bytes(bad); p.bytes(aaFrame(0x0b, [0x02])); p.advance(10 * MS);
  assert.deepEqual([p.take(), p.state().badFrames, p.state().ignored], [[], 1, 1], 'no answer to a bad sum; FLASH is not online');
});

/* ---------------- trigger-player ---------------- */
const trig = (params) => bench({ type: 'trigger-player', pins: { io0: 'I0', io1: 'I1', io2: 'I2', busy: 'BUSY' }, busyActive: 'high', tracks: 8, trackMs: 1000, ...params });

test('trigger-player: fixed nine tracks use the wired S number and do not infer a pull or a BUSY line', async () => {
  for (const [activeLevel, active] of [['high', 1], ['low', 0]]) {
    const p = await trig({ select: 'fixed-nine', activeLevel, pins: { io2: 'S3', io8: 'S9' }, busyActive: 'none', tracks: 9 });
    p.advance(60 * MS);
    assert.equal(p.state().status, 'stopped');
    p.pin('S9', active); p.advance(40 * MS);
    assert.equal(p.state().track, 9);
    p.advance(1100 * MS);
    assert.equal(p.state().finished, 1);
    assert.equal(p.state().status, 'playing');
    p.pin('S3', active); p.advance(40 * MS);
    assert.equal(p.state().track, 3);
    p.pin('S3', 1 - active); p.advance(40 * MS);
    assert.equal(p.state().track, 3);
    assert.equal(p.state().status, 'playing');
    p.advance(1100 * MS);
    assert.equal(p.state().status, 'stopped');
  }
});

test('trigger-player: fixed nine PLAY reports idle at power-up and after a released track ends', async () => {
  const p = await trig({ select: 'fixed-nine', pins: { io8: 'S9', busy: 'PLAY' }, busyActive: 'high', tracks: 9 });
  assert.equal(p.level('PLAY'), 0);
  p.pin('S9', 0); p.advance(40 * MS);
  assert.equal(p.level('PLAY'), 1);
  p.pin('S9', 1); p.advance(1100 * MS);
  assert.equal(p.level('PLAY'), 0);
});

test('trigger-player: old IO0 requirement and the eight-key limit stay in force', async () => {
  await assert.rejects(trig({ pins: { io2: 'S3' } }), /io0/);
  await assert.rejects(trig({ pins: { io0: 'I0', io8: 'S9' } }), /io8/);
  await assert.rejects(trig({ select: 'fixed-nine', busyActive: 'none' }), /busy/i);
});

test('trigger-player key mode: a pulse plays the pin track to its end, held loops, another pin changes the track', async () => {
  const p = await trig({});
  assert.equal(p.level('I1'), 1, 'IO inputs are pulled up inside');
  p.pin('I1', 0); p.advance(100 * MS); p.pin('I1', 1); p.advance(100 * MS);
  assert.deepEqual([p.state().status, p.state().track, p.level('BUSY')], ['playing', 2, 1]);
  p.advance(900 * MS);
  assert.deepEqual([p.state().status, p.state().finished], ['stopped', 1], 'released: the track plays out and stops');
  p.pin('I0', 0); p.advance(2500 * MS);
  assert.deepEqual([p.state().status, p.state().track, p.state().finished], ['playing', 1, 3], 'held: loops');
  p.pin('I2', 0); p.advance(100 * MS);
  assert.deepEqual([p.state().track, p.state().triggers], [3, 3], 'the newly pressed pin wins');
  p.pin('I2', 1); p.pin('I0', 1); p.advance(30 * MS); p.pin('I0', 0); p.advance(5 * MS); p.pin('I0', 1); p.advance(30 * MS);
  assert.equal(p.state().triggers, 3, 'a 5 ms blip is shorter than the debounce');
});

test('trigger-player level mode stops on release; combination mode reads the inverted binary and ignores transient combinations', async () => {
  const lv = await trig({ trigger: 'level' });
  lv.pin('I0', 0); lv.advance(1500 * MS);
  assert.deepEqual([lv.state().status, lv.state().finished], ['playing', 1]);
  lv.pin('I0', 1); lv.advance(30 * MS);
  assert.equal(lv.state().status, 'stopped', 'level released: stops at once');
  const c = await trig({ select: 'combination', tracks: 5 });
  // IO0 and IO1 low = ...1111 1100 inverted = 3; written one pin at a time, 4 µs apart: the IO0-only combination (track 1) never settles.
  c.pin('I0', 0); c.advance(4); c.pin('I1', 0); c.advance(50 * MS);
  assert.deepEqual([c.state().track, c.state().triggers], [3, 1]);
  c.pin('I0', 1); c.pin('I1', 1); c.advance(30 * MS); c.pin('I2', 0); c.pin('I1', 0); c.pin('I0', 0); c.advance(30 * MS);
  assert.deepEqual([c.state().track, c.state().unmodeled], [3, 1], 'IO2..IO0 low selects 00007, which is not on a five-file card');
});

/* ---------------- syn6288 ---------------- */
const syn = (params = {}) => bench({ type: 'syn6288', pins: { tx: 'TX', rx: 'RX', busy: 'BUSY' }, ...params });
const GB = { 宇音天下: [0xd3, 0xee, 0xd2, 0xf4, 0xcc, 0xec, 0xcf, 0xc2] };

test('syn6288: the datasheet example frame, 0x4A at power-up, 0x41 then 0x4F after speaking, BUSY high while busy', async () => {
  assert.deepEqual(synFrame(0x01, 0x00, GB.宇音天下), [0xfd, 0x00, 0x0b, 0x01, 0x00, ...GB.宇音天下, 0xc1], 'datasheet example');
  assert.deepEqual(synFrame(0x21), [0xfd, 0x00, 0x02, 0x21, 0xde]);
  const p = await syn({ charMs: 100 });
  p.advance(5 * MS);
  assert.deepEqual(p.take(), [0x4a]);
  p.bytes(synFrame(0x01, 0x00, GB.宇音天下));
  p.advance(5 * MS);
  assert.deepEqual([p.take(), p.state().text, p.state().status, p.level('BUSY')], [[0x41], '宇音天下', 'speaking', 1]);
  p.bytes(synFrame(0x21)); p.advance(5 * MS);
  assert.deepEqual(p.take(), [0x4e]);
  p.advance(400 * MS);
  assert.deepEqual([p.take(), p.state().status, p.level('BUSY')], [[0x4f], 'idle', 0], 'four characters x 100 ms, then 0x4F');
  p.bytes(synFrame(0x21)); p.advance(5 * MS);
  assert.deepEqual(p.take(), [0x4f]);
});

test('syn6288: UNICODE text, control tags, pause and resume, bad length, bad XOR and a gap over 8 ms', async () => {
  const p = await syn({ charMs: 100 });
  p.advance(5 * MS); p.take();
  const utf16 = [...Buffer.from('[v14][t9]你好', 'utf16le')].reduce((a, b, i, all) => (i % 2 ? a : [...a, all[i + 1], b]), []);
  p.bytes(synFrame(0x01, 0x03 | (2 << 3), utf16));
  p.advance(5 * MS);
  assert.deepEqual([p.state().text, p.state().spoken, p.state().volume, p.state().speed, p.state().backgroundMusic, p.state().encoding],
    ['[v14][t9]你好', '你好', 14, 5, 2, 'utf-16be'], '[t9] clamps to 5');
  p.bytes(synFrame(0x03)); p.advance(500 * MS);
  assert.equal(p.state().status, 'paused');
  p.bytes(synFrame(0x04)); p.advance(250 * MS);
  assert.equal(p.state().status, 'idle', 'resumed with the remaining time');
  p.take();
  const wrong = synFrame(0x21); wrong[4] ^= 1;
  p.bytes(wrong); p.advance(5 * MS);
  assert.deepEqual([p.take(), p.state().badFrames], [[0x45], 1]);
  p.bytes(synFrame(0x02).slice(0, 3)); p.advance(9 * MS); p.bytes(synFrame(0x21)); p.advance(5 * MS);
  assert.deepEqual(p.take(), [0x4f], 'the half frame is dropped after an 8 ms gap; the next frame is read on its own');
  p.bytes(synFrame(0x77)); p.advance(5 * MS);
  assert.deepEqual([p.take(), p.state().unmodeled], [[0x45], 1]);
});
