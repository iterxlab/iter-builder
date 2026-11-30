/**
 * [INPUT]: 真实 McuPort、电路合同与外设世界；测试自己推进时钟、自己当 MCU 往 DFPlayer 的串口送帧。
 * [OUTPUT]: DFPlayer Mini 离线回归：校验和算法（DFRobotDFPlayerMini 1.0.6）、上电/复位初始化与 0x3F、初始化期间 Busy、FB=1 先 ACK 后查询结果、
 *           播放/暂停/继续与播完 0x3D 与指针前移、BUSY 低有效、全部循环与单曲循环、文件夹命令 FileMismatch、越界 FileIndexOut、校验错、睡眠、未建模命令；
 *           yx5300：8 字节无校验和帧与 10 字节帧都收、500 ms 内 0x3F、曲目号 0 回错误 8、0x22 带音量播放、手册矛盾的 0x17 计 unmodeled，dfplayer-mini 不收 8 字节帧。
 * [POS]: test/sim 中无需工具链的 DFPlayer 模型行为测试；取舍依据见 src/sim/devices/audio/dfplayer.mjs 文件头。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { DFPLAYER, dfplayerFrame, shortFrame } from '../../src/sim/devices/audio/dfplayer.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const MS = 1000;
const C = DFPLAYER.cmd;
const E = DFPLAYER.error;

async function player(params = {}, type = 'dfplayer-mini') {
  let t = 0;
  const port = new McuPort({ engine: 'fake', caps: ['uart', 'gpio-in', 'gpio-out'], resolve: (pin) => pin,
    hw: { nowUs: () => t, input() {}, uartIndex: () => 0, boot() {}, halt() {}, idleTo() {} }, buses: { uart: 1 } });
  port.powered = true;
  const link = port.uart[0]; const out = [];
  link.feed = (byte) => { out.push(byte); return true; };
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'p', type, pins: { tx: 'TX', rx: 'RX', busy: 'BUSY' }, ...params }] }), port });
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  const bytes = (list) => { for (const byte of list) link.fromMcu(byte); };
  const command = (cmd, param = 0, feedback = 1) => bytes(dfplayerFrame(cmd, param, feedback));
  const short = (cmd, param = 0, feedback = 0) => bytes(shortFrame(cmd, param, feedback));
  /* 收到的完整 10 字节帧 → [命令, 参数] */
  const frames = () => {
    const found = [];
    for (let i = 0; i + 10 <= out.length; i++) {
      if (out[i] !== 0x7e || out[i + 9] !== 0xef) continue;
      found.push([out[i + 3], (out[i + 5] << 8) | out[i + 6]]);
      i += 9;
    }
    return found;
  };
  const take = () => { const f = frames(); out.length = 0; return f; };
  return { advance, bytes, command, short, take, state: () => w.report().p.state, busy: () => port.level('BUSY') };
}

test('the frame checksum is the 16-bit negated sum the library computes and validates', () => {
  // DFRobotDFPlayerMini::calculateCheckSum over VER..DL: play(1) = 7E FF 06 03 00 00 01 FE F7 EF.
  assert.deepEqual(dfplayerFrame(0x03, 1, 0), [0x7e, 0xff, 0x06, 0x03, 0x00, 0x00, 0x01, 0xfe, 0xf7, 0xef]);
  const entry = describeDevices().find((d) => d.type === 'dfplayer-mini');
  assert.deepEqual(entry.pins, ['tx', 'rx']);
  assert.deepEqual(entry.optionalPins, ['busy']);
  assert.deepEqual(entry.setParams.map((p) => p.name), ['tracks', 'trackMs']);
});

test('dfplayer reports the TF card online after initialization and answers Busy before that', async () => {
  const p = await player({ initMs: 1500 });
  p.command(C.readVolume);
  p.advance(100 * MS);
  assert.deepEqual(p.take(), [[C.error, E.busy]]);
  p.advance(1500 * MS);
  assert.deepEqual(p.take(), [[C.online, 0x0002]]);
  assert.equal(p.state().initializing, false);
  assert.equal(p.busy(), 1, 'BUSY is high when not playing');
});

test('with feedback set every command is acknowledged first and a query result follows', async () => {
  const p = await player({ initMs: 0 });
  p.advance(10 * MS); p.take();
  p.command(C.volume, 15);
  p.command(C.readVolume);
  p.advance(100 * MS);
  assert.deepEqual(p.take(), [[C.ack, 0], [C.ack, 0], [C.readVolume, 15]]);
  p.command(C.volume, 40, 0);
  p.command(C.readVolume, 0, 0);
  p.advance(100 * MS);
  assert.deepEqual(p.take(), [[C.readVolume, 30]], 'no ACK without feedback; volume saturates at 30');
});

test('a reset acknowledges, reinitializes and reports online again with the default volume', async () => {
  const p = await player({ initMs: 1500 });
  p.advance(1600 * MS); p.take();
  p.command(C.volume, 5);
  p.command(C.reset);
  p.advance(100 * MS);
  assert.deepEqual(p.take(), [[C.ack, 0], [C.ack, 0]]);
  assert.equal(p.state().initializing, true);
  p.advance(1500 * MS);
  assert.deepEqual(p.take(), [[C.online, 0x0002]]);
  assert.equal(p.state().volume, 30);
});

test('a track plays with BUSY low, reports 0x3D when it finishes and the pointer moves to the next track', async () => {
  const p = await player({ initMs: 0, tracks: 3, trackMs: 1000 });
  p.advance(10 * MS); p.take();
  p.command(C.play, 2, 0);
  p.advance(400 * MS);
  assert.equal(p.busy(), 0, 'BUSY is low while playing');
  assert.equal(p.state().status, 'playing');
  p.command(C.pause, 0, 0);
  p.advance(2000 * MS);
  assert.equal(p.state().status, 'paused');
  assert.equal(p.busy(), 1);
  p.command(C.start, 0, 0);
  p.advance(500 * MS);
  assert.deepEqual(p.take(), [], 'a paused track keeps its remaining 600 ms');
  p.advance(200 * MS);
  assert.deepEqual(p.take(), [[C.finishedTf, 2]]);
  assert.deepEqual([p.state().status, p.state().track, p.state().finished], ['stopped', 3, 1]);
  p.command(C.readTfTrack, 0, 0);
  p.command(C.readState, 0, 0);
  p.advance(100 * MS);
  assert.deepEqual(p.take(), [[C.readTfTrack, 3], [C.readState, 0x0200]]);
});

test('loop-all continues to the next track; single loop repeats without a finished report', async () => {
  const p = await player({ initMs: 0, tracks: 2, trackMs: 100 });
  p.advance(10 * MS); p.take();
  p.command(C.loopAll, 1, 0);
  p.command(C.play, 2, 0);
  p.advance(250 * MS);
  assert.deepEqual(p.take(), [[C.finishedTf, 2], [C.finishedTf, 1]]);
  assert.equal(p.state().status, 'playing');
  p.command(C.loop, 1, 0);
  p.advance(1000 * MS);
  assert.deepEqual(p.take(), []);
  assert.deepEqual([p.state().track, p.state().status], [1, 'playing']);
});

test('errors replace the ACK: missing track, folders and sleep', async () => {
  const p = await player({ initMs: 0, tracks: 3 });
  p.advance(10 * MS); p.take();
  p.command(C.play, 4);
  p.command(C.folder, 0x0101);
  p.advance(100 * MS);
  assert.deepEqual(p.take(), [[C.error, E.fileIndexOut], [C.error, E.fileMismatch]]);
  assert.equal(p.state().status, 'stopped');
  p.command(C.sleep);
  p.command(C.play, 1);
  p.command(C.normal);
  p.command(C.play, 1);
  p.advance(100 * MS);
  assert.deepEqual(p.take(), [[C.ack, 0], [C.error, E.sleeping], [C.ack, 0], [C.ack, 0]]);
  assert.equal(p.state().status, 'playing');
});

test('a corrupted checksum is refused and an unmodeled command gets no reply', async () => {
  const p = await player({ initMs: 0 });
  p.advance(10 * MS); p.take();
  const bad = dfplayerFrame(C.play, 1, 1); bad[8] ^= 1;
  p.bytes(bad);
  p.advance(50 * MS);
  assert.deepEqual(p.take(), [[C.error, E.checksum]]);
  assert.deepEqual([p.state().status, p.state().badFrames], ['stopped', 1]);
  p.command(C.random);
  p.advance(50 * MS);
  assert.deepEqual(p.take(), []);
  assert.equal(p.state().unmodeled, 1);
});

test('yx5300 takes the 8-byte frame without checksum and the 10-byte one, reports online within 500 ms and answers with checksums', async () => {
  const p = await player({}, 'yx5300');
  p.advance(495 * MS);
  assert.deepEqual(p.take(), []);
  p.advance(20 * MS);
  assert.deepEqual(p.take(), [[C.online, 0x0002]], 'YX5300-24SS datasheet: 0x3F within 500 ms (initMs defaults to that bound)');
  p.short(C.device, 2);
  p.short(C.volume, 12, 1);
  p.command(C.readVolume, 0, 0);
  p.advance(100 * MS);
  assert.deepEqual(p.take(), [[C.ack, 0], [C.readVolume, 12]]);
  p.short(0x22, (25 << 8) | 3);
  p.advance(100 * MS);
  assert.deepEqual([p.state().status, p.state().track, p.state().volume], ['playing', 3, 25], '0x22: DH volume, DL track');
  p.take();
  p.short(C.play, 0);
  p.advance(100 * MS);
  assert.deepEqual(p.take(), [[C.error, 8]], 'track 0 breaks the minimum-1 rule: error 8');
  p.short(C.loopFolder, 0x0102);
  p.advance(100 * MS);
  assert.deepEqual([p.take(), p.state().unmodeled], [[], 1], '0x17: the datasheet and the Catalex manual disagree');
  const entry = describeDevices().find((d) => d.type === 'yx5300');
  assert.deepEqual([entry.chips, entry.params.initMs.default], [['YX5300-24SS', 'YX5300'], 500]);
});

test('dfplayer-mini does not take the 8-byte frame: it is a wrong stack', async () => {
  const p = await player({ initMs: 0 });
  p.advance(10 * MS); p.take();
  p.short(C.volume, 12);
  p.command(C.readVolume, 0, 0);
  p.advance(100 * MS);
  const replies = p.take();
  assert.equal(p.state().volume, 30);
  assert.ok(p.state().badFrames > 0 && replies.some(([cmd, code]) => cmd === C.error && code === E.wrongStack), JSON.stringify(replies));
});
