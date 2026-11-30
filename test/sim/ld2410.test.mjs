/**
 * [INPUT]: 真实 McuPort、电路合同与外设世界；测试自己推进时钟、自己当 MCU 往 LD2410 的串口送字节。
 * [OUTPUT]: LD2410 上报帧（基础/工程）、目标判定与无人持续时间、OUT 脚、配置命令与 ACK、断电保留与重启生效的回归；
 *           LD2410B/C 的蓝牙开关、MAC、只经蓝牙应答的 0x00A8、分辨率（重启生效、0.2 m 门）、光感辅助控制下的 OUT 与工程帧末尾的光感值/OUT，底噪检测 unmodeled，V1.02 型号不认这些命令。
 * [POS]: test/sim 中无需工具链或联网的 LD2410 模型行为测试；字节依据《HLK-LD2410 串口通信协议》V1.02 的命令与例子。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const MS = 1000;
const S = 1e6;

async function radar(params = {}) {
  let t = 0;
  const port = new McuPort({ engine: 'fake', caps: ['uart', 'gpio-in', 'gpio-out'], resolve: (pin) => pin,
    hw: { nowUs: () => t, input() {}, uartIndex: () => 0, boot() {}, halt() {}, idleTo() {} }, buses: { uart: 1 } });
  port.powered = true;
  const link = port.uart[0]; const out = [];
  link.feed = (byte) => { out.push(byte); return true; };
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'r', type: 'ld2410', pins: { tx: 'TX', rx: 'RX', out: 'OUT' }, ...params }] }), port });
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  const send = (s) => { w.send(s); w.pump(); };
  const command = (word, ...value) => {
    const data = [word & 0xff, word >> 8, ...value];
    for (const byte of [0xfd, 0xfc, 0xfb, 0xfa, data.length, 0, ...data, 4, 3, 2, 1]) link.fromMcu(byte);
  };
  return { out, advance, send, command, state: () => w.report().r.state, outLevel: () => port.level('OUT'), link };
}

/* 从收到的字节里切出完整帧（头、长度、帧内数据、尾） */
function frames(bytes, head) {
  const found = [];
  for (let i = 0; i + 6 <= bytes.length; i++) {
    if (!head.every((b, j) => bytes[i + j] === b)) continue;
    const length = bytes[i + 4] | (bytes[i + 5] << 8);
    found.push(bytes.slice(i + 6, i + 6 + length));
    i += 6 + length + 3;
  }
  return found;
}
const DATA = [0xf4, 0xf3, 0xf2, 0xf1];
const ACK = [0xfd, 0xfc, 0xfb, 0xfa];
const lastData = (r) => frames(r.out, DATA).at(-1);
const acks = (r) => frames(r.out, ACK);

test('ld2410 is in the machine-readable catalog with its scene inputs and protocol state', () => {
  const entry = describeDevices().find((d) => d.type === 'ld2410');
  assert.deepEqual(entry.pins, ['tx', 'rx']);
  assert.deepEqual(entry.optionalPins, ['out']);
  assert.deepEqual(entry.setParams.map((p) => p.name), ['movingCm', 'movingEnergy', 'stationaryCm', 'stationaryEnergy', 'light']);
  assert.deepEqual(entry.chips, ['HLK-LD2410', 'HLK-LD2410B', 'HLK-LD2410C']);
  assert.ok(entry.observations.some((o) => o.path === 'presence'));
});

test('ld2410 reports basic frames every 100 ms in the documented layout and holds OUT high while someone is detected', async () => {
  const r = await radar({ movingCm: 120, movingEnergy: 60 });
  r.advance(250 * MS);
  assert.equal(frames(r.out, DATA).length, 3, 'reports at 0, 100 and 200 ms');
  // Table 11: state, moving cm, moving energy, stationary cm, stationary energy, detection cm; frame length 0x0D.
  assert.deepEqual(lastData(r), [0x02, 0xaa, 0x01, 120, 0, 60, 0, 0, 0, 120, 0, 0x55, 0x00]);
  assert.equal(r.outLevel(), 1);
  assert.equal(r.state().presence, true);
});

test('ld2410 only counts a target inside the farthest gate whose energy exceeds that gate sensitivity', async () => {
  // Gate 1 (75..149 cm) moving sensitivity is 50 by default (Table 7): 50 is not "greater than".
  const r = await radar({ movingCm: 100, movingEnergy: 50 });
  r.advance(1 * MS);
  assert.equal(r.state().presence, false);
  assert.equal(r.outLevel(), 0);
  r.send({ device: 'r', action: 'set', movingEnergy: 51 });
  assert.equal(r.state().presence, true);
  // Gate 9 is past the farthest moving gate 8.
  r.send({ device: 'r', action: 'set', movingCm: 9 * 75, movingEnergy: 100 });
  assert.equal(r.state().targetState, 1, 'still reported during the no-one duration');
  r.advance(5 * S + 1);
  assert.equal(r.state().presence, false);
});

test('ld2410 keeps reporting the last target for the no-one duration and refreshes when the person returns', async () => {
  const r = await radar({ stationaryCm: 200, stationaryEnergy: 80 });
  r.advance(1 * MS);
  r.send({ device: 'r', action: 'set', stationaryEnergy: 0 });
  r.advance(4 * S);
  assert.equal(r.outLevel(), 1);
  assert.deepEqual(lastData(r).slice(2, 11), [0x02, 0, 0, 0, 200, 0, 80, 200, 0], 'reports the held stationary target');
  r.send({ device: 'r', action: 'set', stationaryEnergy: 90 });
  r.send({ device: 'r', action: 'set', stationaryEnergy: 0 });
  r.advance(4 * S);
  assert.equal(r.outLevel(), 1, 'the hold restarted when the person was detected again');
  r.advance(1 * S + 1);
  assert.equal(r.outLevel(), 0);
  r.advance(150 * MS);
  assert.equal(lastData(r)[2], 0, 'no target after the hold');
});

test('ld2410 refuses commands outside configuration mode and answers the documented ACKs inside it', async () => {
  const r = await radar();
  r.command(0x00a0); r.command(0x00fe); r.command(0x00b9); r.advance(10 * MS);
  assert.deepEqual(acks(r), [[0xa0, 0x01, 1, 0], [0xfe, 0x01, 0, 0]], 'before 0x00FF: 0x00A0 is refused, 0x00FE succeeds, unknown gets no ACK');
  assert.equal(r.state().commands, 3);
  r.out.length = 0;
  r.command(0x00ff, 0x01, 0x00); r.advance(5 * MS);
  assert.deepEqual(acks(r)[0], [0xff, 0x01, 0, 0, 0x01, 0x00, 0x40, 0x00]);
  r.out.length = 0;
  r.advance(300 * MS);
  assert.equal(frames(r.out, DATA).length, 0, 'no reports while configuring');
  r.command(0x00a0); r.advance(5 * MS);
  // 2.2.8 example: V1.02.22062416.
  assert.deepEqual(acks(r)[0], [0xa0, 0x01, 0, 0, 0, 0, 0x02, 0x01, 0x16, 0x24, 0x06, 0x22]);
  r.command(0x0061); r.advance(5 * MS);
  assert.deepEqual(acks(r)[1], [0x61, 0x01, 0, 0, 0xaa, 8, 8, 8, 50, 50, 40, 30, 20, 15, 15, 15, 15, 0, 0, 40, 40, 30, 30, 20, 20, 20, 5, 0]);
  r.command(0x00fe); r.advance(5 * MS);
  assert.deepEqual(acks(r)[2], [0xfe, 0x01, 0, 0]);
  r.out.length = 0;
  r.advance(150 * MS);
  assert.ok(frames(r.out, DATA).length >= 1, 'reporting resumes after 0x00FE');
});

test('ld2410 0x0060 and 0x0064 change detection, reject out-of-range values and survive a power cycle', async () => {
  const r = await radar({ movingCm: 3 * 75, movingEnergy: 25 });
  r.advance(1 * MS);
  assert.equal(r.state().presence, false, 'gate 3 sensitivity 30');
  r.command(0x00ff, 0x01, 0x00);
  // 2.2.7: gate 3 motion 20, static 40.
  r.command(0x0064, 0, 0, 3, 0, 0, 0, 1, 0, 20, 0, 0, 0, 2, 0, 40, 0, 0, 0); r.advance(5 * MS);
  assert.equal(r.state().presence, true);
  r.command(0x0060, 0, 0, 2, 0, 0, 0, 1, 0, 8, 0, 0, 0, 2, 0, 0, 0, 0, 0); r.advance(5 * MS);
  assert.equal(r.state().presence, false, 'farthest moving gate 2 excludes gate 3 (no-one duration 0)');
  r.command(0x0060, 0, 0, 1, 0, 0, 0, 1, 0, 8, 0, 0, 0, 2, 0, 5, 0, 0, 0); r.advance(5 * MS);
  assert.deepEqual(acks(r).at(-1), [0x60, 0x01, 1, 0], 'gate 1 is outside the 2..8 configuration range');
  // All gates (0xFFFF) static 40: gates 0 and 1 stay fixed (Table 7).
  r.command(0x0064, 0, 0, 0xff, 0xff, 0, 0, 1, 0, 40, 0, 0, 0, 2, 0, 40, 0, 0, 0); r.advance(5 * MS);
  assert.deepEqual(r.state().sensitivity.static, [0, 0, 40, 40, 40, 40, 40, 40, 40]);
  r.command(0x0062); r.advance(5 * MS);
  assert.equal(r.state().engineering, true);
  r.send({ device: 'r', power: false }); r.send({ device: 'r', power: true }); r.advance(1 * MS);
  const s = r.state();
  assert.deepEqual([s.maxMovingGate, s.noOneS, s.sensitivity.moving[3], s.engineering, s.configMode], [2, 0, 40, false, false]);
});

test('ld2410 engineering frames carry per-gate energies in the 0x23-byte layout', async () => {
  const r = await radar({ movingCm: 160, movingEnergy: 70, stationaryCm: 300, stationaryEnergy: 45 });
  r.command(0x00ff, 0x01, 0x00); r.command(0x0062); r.command(0x00fe);
  r.out.length = 0;
  r.advance(150 * MS);
  const frame = lastData(r);
  assert.equal(frame.length, 0x23);
  assert.deepEqual(frame.slice(0, 13), [0x01, 0xaa, 0x03, 160, 0, 70, 44, 1, 45, 160, 0, 8, 8]);
  assert.deepEqual(frame.slice(13, 22), [0, 0, 70, 0, 0, 0, 0, 0, 0], 'moving energy on gate 2');
  assert.deepEqual(frame.slice(22, 31), [0, 0, 0, 0, 45, 0, 0, 0, 0], 'stationary energy on gate 4');
  assert.deepEqual(frame.slice(-2), [0x55, 0x00]);
});

test('ld2410 applies a new baud rate and the factory reset only after 0x00A3 restarts it', async () => {
  const r = await radar();
  assert.equal(r.state().baud, 256000);
  r.command(0x00ff, 0x01, 0x00);
  r.command(0x00a1, 0x05, 0x00); r.advance(5 * MS);
  assert.equal(r.state().baud, 256000, 'pending until restart');
  r.command(0x00a3); r.advance(5 * MS);
  assert.deepEqual([r.state().baud, r.state().configMode], [115200, false]);
  r.command(0x00ff, 0x01, 0x00); r.command(0x00a1, 0x09, 0x00); r.advance(5 * MS);
  assert.deepEqual(acks(r).at(-1), [0xa1, 0x01, 1, 0], 'index 9 is not in Table 6');
  r.command(0x00a2); r.send({ device: 'r', power: false }); r.send({ device: 'r', power: true }); r.advance(1 * MS);
  assert.equal(r.state().baud, 256000, 'factory default restored by the power-on restart');
});

test('LD2410C extras: MAC, Bluetooth, 0x00A8 answered over Bluetooth only, the 0.2 m resolution after a restart', async () => {
  const r = await radar({ model: 'ld2410c', stationaryCm: 50, stationaryEnergy: 80 });
  r.command(0x00ff, 1, 0); r.advance(20 * MS);
  r.command(0x00a5, 1, 0); r.command(0x00a4, 0, 0); r.command(0x00a8, 0x48, 0x69, 0x4c, 0x69, 0x6e, 0x6b);
  r.command(0x00aa, 1, 0); r.command(0x00ab);
  r.advance(50 * MS);
  const replies = acks(r).slice(1);
  assert.deepEqual(replies[0], [0xa5, 0x01, 0, 0, 0x8f, 0x27, 0x2e, 0xb8, 0x0f, 0x65], 'MAC example of the protocol');
  assert.deepEqual(replies[1], [0xa4, 0x01, 0, 0]);
  assert.deepEqual(replies[2], [0xaa, 0x01, 0, 0], 'no UART answer to 0x00A8');
  assert.deepEqual(replies[3], [0xab, 0x01, 0, 0, 0, 0], 'the new resolution waits for a restart');
  r.command(0x00a3); r.advance(100 * MS);
  assert.deepEqual([r.state().gateCm, r.state().bluetooth], [20, false]);
  r.command(0x00ff, 1, 0); r.command(0x00ab); r.command(0x000b, 0x0a, 0); r.advance(50 * MS);
  assert.deepEqual(acks(r).at(-1), [0xab, 0x01, 0, 0, 1, 0]);
  assert.equal(r.state().unmodeled, 1, 'background-noise detection is not modelled');
  // 50 cm at 0.2 m per gate is gate 2, whose stationary sensitivity is 40: still detected.
  r.command(0x00fe); r.advance(300 * MS);
  assert.equal(r.state().presence, true);
});

test('LD2410B light-assisted OUT: occupied only while the light condition holds; idle-high polarity; engineering frame carries light and OUT', async () => {
  const r = await radar({ model: 'ld2410b', movingCm: 100, movingEnergy: 70, light: 40 });
  r.advance(50 * MS);
  assert.equal(r.outLevel(), 1);
  r.command(0x00ff, 1, 0); r.command(0x00ad, 1, 0x60, 1, 0); r.command(0x00ae); r.command(0x0062); r.command(0x00fe);
  r.advance(50 * MS);
  assert.deepEqual(acks(r).at(-3), [0xae, 0x01, 0, 0, 1, 0x60, 1, 0]);
  assert.equal(r.outLevel(), 0, 'person and light 40 < 0x60: active, idle-high polarity drives low');
  r.send({ device: 'r', action: 'set', light: 200 }); r.advance(150 * MS);
  assert.deepEqual([r.state().presence, r.outLevel()], [true, 1], 'light condition fails: OUT idle (high) though the radar sees someone');
  const eng = lastData(r);
  assert.deepEqual(eng.slice(-4), [200, 0, 0x55, 0x00], 'retained bytes = light value and OUT state');
});

test('the V1.02 LD2410 does not know the B/C commands', async () => {
  const r = await radar({});
  r.command(0x00ff, 1, 0); r.command(0x00a5, 1, 0); r.advance(50 * MS);
  assert.equal(r.state().unmodeled, 1);
});
