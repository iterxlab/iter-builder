/**
 * [INPUT]: 依赖 ./uart-harness、./described-harness 与 bus-servo 的报文层；不需要固件、工具链与网络。
 * [OUTPUT]: bus-servo（飞特 STS / SCS、Dynamixel 协议 1.0 / 2.0）离线回归。报文逐字取自：
 *           飞特《Communication Protocol Manual》V1.01 pp.3–7 的例 1–7；Waveshare《Communication Protocol User Manual》pp.10–11 的例 8（SYNC READ）；
 *           ROBOTIS e-Manual《DYNAMIXEL Protocol 1.0》《DYNAMIXEL Protocol 2.0》各条指令的 Example。
 *           寄存器地址、初值、单位取自 bus-servo-tables.mjs 头部列出的寄存器表与规格书。
 * [POS]: test/sim 的外设模型证据，npm test 必跑。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { crc16, packet1, packet2 } from '../../src/sim/devices/uart/bus-servo-packets.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';
import { MS, uartWorld } from './uart-harness.mjs';

const PINS = { tx: 'TX', rx: 'RX' };
const hex = (text) => text.trim().split(/\s+/).map((v) => parseInt(v, 16));
const text = (bytes) => bytes.map((v) => v.toString(16).padStart(2, '0').toUpperCase()).join(' ');
const sum1 = (body) => [0xff, 0xff, ...body, ~body.reduce((a, b) => a + b, 0) & 0xff];
const p1 = (id, instruction, ...params) => sum1([id, params.length + 2, instruction, ...params]);
function p2(id, instruction, ...params) {
  const body = [0xff, 0xff, 0xfd, 0, id, (params.length + 3) & 0xff, (params.length + 3) >> 8, instruction, ...params];
  const crc = crc16(body);
  return [...body, crc & 0xff, crc >> 8];
}
const le = (value, size) => Array.from({ length: size }, (_, i) => (value >> (8 * i)) & 0xff);
const servo = (extra = {}, id = 'd') => ({ id, type: 'bus-servo', pins: PINS, ...extra });
async function bus(...devices) {
  const b = await uartWorld(devices.map((extra, i) => servo(extra, i ? `d${i + 1}` : 'd')));
  b.ask = (bytes, ms = 3) => { b.send(typeof bytes === 'string' ? hex(bytes) : bytes); b.advance(ms * MS); return text(b.take()); };
  b.reasons = () => b.events.filter((e) => e.kind === 'unmodeled').map((e) => e.data);
  return b;
}
const near = (actual, expected, tolerance) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not within ${tolerance} of ${expected}`);

/* ---------------------------------------------------------------- 飞特 */

test('Feetech: ping, position read and move are answered as printed (manual examples 1, 2, 4)', async () => {
  const b = await bus({ initialPosition: 1304 });
  assert.equal(b.ask('FF FF 01 02 01 FB'), 'FF FF 01 02 00 FC');
  assert.equal(b.ask('FF FF 01 04 02 38 02 BE'), 'FF FF 01 04 00 18 05 DD');
  assert.equal(b.ask('FF FF 01 09 03 2A 00 08 00 00 E8 03 D5'), 'FF FF 01 02 00 FC');
  assert.deepEqual([b.state('d').goalPosition, b.state('d').moving, b.state('d').torqueEnabled], [2048, true, true]);
  /* 744 步，速度寄存器 1000 步/秒，但 52 RPM 的空载转速只有 3550 步/秒以上，所以按 1000 走：0.744 秒 */
  b.advance(369 * MS);
  near(b.state('d').presentPosition, 1304 + 372, 5);
  b.advance(380 * MS);
  assert.deepEqual([b.state('d').presentPosition, b.state('d').moving, b.state('d').angle], [2048, false, 180]);
  assert.equal(b.state('d').commands, 3);
  assert.equal(b.state('d').unmodeled, 0);
});

test('Feetech: REG WRITE waits for the broadcast ACTION; SYNC WRITE picks its own data (examples 5-7)', async () => {
  const b = await bus({ servoId: 1 }, { servoId: 4 });
  assert.equal(b.ask('FF FF 01 09 04 2A 00 08 00 00 E8 03 D4'), 'FF FF 01 02 00 FC');
  assert.equal(b.ask(p1(1, 0x02, 64, 1)), text(packet1.status(1, 0, [1])));
  assert.equal(b.state('d').goalPosition, 0, 'the register still holds its initial value');
  assert.equal(b.ask('FF FF FE 02 05 FA'), '');
  assert.equal(b.state('d').goalPosition, 2048);
  assert.equal(b.ask(p1(1, 0x02, 64, 1)), text(packet1.status(1, 0, [0])));
  assert.equal(b.ask('FF FF FE 20 83 2A 06 01 00 08 00 00 E8 03 02 00 08 00 00 E8 03 03 00 08 00 00 E8 03 04 00 08 00 00 E8 03 58'), '');
  assert.equal(b.state('d2').goalPosition, 2048);
});

test('Feetech: SYNC READ answers in the order of the request (Waveshare example 8)', async () => {
  const b = await bus({ servoId: 1, initialPosition: 2048, voltage: 12.1, temperature: 30 }, { servoId: 2, initialPosition: 2047, voltage: 11.9, temperature: 35 });
  assert.equal(b.ask('FF FF FE 06 82 38 08 01 02 36'), 'FF FF 01 0A 00 00 08 00 00 00 00 79 1E 55 FF FF 02 0A 00 FF 07 00 00 00 00 77 23 53');
  assert.equal(b.ask(p1(0xfe, 0x82, 0x38, 2, 2, 1)), text([...packet1.status(2, 0, [0xff, 7]), ...packet1.status(1, 0, [0, 8])]));
});

test('Feetech: a broadcast ID write is silent, and only survives power-off while the lock is open (example 3)', async () => {
  const b = await bus({ servoId: 7 });
  const cycle = () => { b.act({ device: 'd', power: false }); b.advance(MS); b.act({ device: 'd', power: true }); b.advance(MS); };
  assert.equal(b.ask('FF FF FE 04 03 05 01 F4'), '');
  assert.equal(b.state('d').servoId, 1);
  cycle();
  assert.equal(b.state('d').servoId, 7);
  b.ask(p1(7, 0x03, 55, 0));
  b.ask('FF FF FE 04 03 05 01 F4');
  cycle();
  assert.equal(b.state('d').servoId, 1);
});

test('SCS servos put the high byte first and use the running time when the speed is 0', async () => {
  const b = await bus({ chip: 'scs0009', initialPosition: 100 });
  assert.equal(b.ask(p1(1, 0x02, 9, 4)), text(packet1.status(1, 0, [0, 20, 0x03, 0xeb])));
  assert.equal(b.ask(p1(1, 0x03, 42, 0x02, 0x58, 0x03, 0xe8, 0, 0)), text(packet1.status(1, 0, [])));
  b.advance(497 * MS);
  near(b.state('d').presentPosition, 350, 3);
  b.advance(510 * MS);
  assert.equal(b.state('d').presentPosition, 600);
  near(b.state('d').angle, 600 * 300 / 1024, 0.01);
  b.ask(p1(1, 0x03, 42, 0x03, 0xff));
  b.advance(2000 * MS);
  assert.equal(b.state('d').presentPosition, 1003, 'the maximum angle limit holds');
});

test('STS: acceleration, calibration to 2048 and the response level', async () => {
  const b = await bus({ initialPosition: 1000 });
  b.ask(p1(1, 0x03, 41, 10, ...le(2000, 2), 0, 0, ...le(1000, 2)));
  /* 加速度 10 × 8.7°/s² = 1000 步/秒²：1 秒加到 1000 步/秒，再 1 秒减速，正好走完 1000 步 */
  b.advance(997 * MS);
  near(b.state('d').presentPosition, 1500, 5);
  b.advance(1010 * MS);
  assert.equal(b.state('d').presentPosition, 2000);
  b.ask(p1(1, 0x03, 40, 128));
  assert.equal(b.state('d').presentPosition, 2048);
  b.ask(p1(1, 0x03, 8, 0));
  assert.equal(b.ask(p1(1, 0x03, 40, 0)), '');
  assert.equal(b.state('d').torqueEnabled, false);
  assert.equal(b.ask(p1(1, 0x02, 40, 1)), text(packet1.status(1, 0, [0])));
});

test('Feetech: what the manuals leave open is reported', async () => {
  const b = await bus({});
  assert.equal(b.ask([...p1(1, 0x01).slice(0, -1), 0]), '');
  assert.equal(b.ask(p1(1, 0x06)), '');
  b.ask(p1(1, 0x02, 62, 2));
  b.ask(p1(1, 0x02, 62, 2));
  b.ask(p1(1, 0x03, 33, 1));
  b.ask(p1(1, 0x03, 42, 0, 4));
  assert.equal(b.state('d').moving, false);
  assert.deepEqual(b.reasons().map((e) => e.register ?? e.instruction), [1, 6, 62, 63, 33, 42]);
  assert.equal(b.state('d').unmodeled, 6);
});

/* ---------------------------------------------------------------- Dynamixel 1.0 */

test('Dynamixel 1.0: every printed example', async () => {
  const b = await bus({ chip: 'ax-12a', temperature: 32, initialPosition: 512 });
  assert.equal(b.ask('FF FF 01 02 01 FB'), 'FF FF 01 02 00 FC');
  assert.equal(b.ask('FF FF 01 04 02 2B 01 CC'), 'FF FF 01 03 00 20 DB');
  b.ask(p1(1, 0x03, 24, 1));
  assert.equal(b.ask('FF FF 01 05 04 1E F4 01 E2'), 'FF FF 01 02 00 FC');
  assert.equal(b.state('d').moving, false);
  assert.equal(b.ask('FF FF FE 02 05 FA'), '');
  assert.equal(b.state('d').goalPosition, 500);
  b.advance(1000 * MS);
  assert.equal(b.state('d').presentPosition, 500);
  near(b.state('d').angle, 500 * 300 / 1024, 0.01);
  const reset = await bus({ chip: 'ax-12a', servoId: 0 });
  assert.equal(reset.ask('FF FF 00 02 06 F7'), 'FF FF 00 02 00 FD');
  assert.equal(reset.state('d').servoId, 1);
});

test('Dynamixel 1.0: sync write and bulk read, where each servo waits for the one before it', async () => {
  const b = await bus({ chip: 'mx-28', servoId: 0 }, { chip: 'mx-28', servoId: 1, initialPosition: 0x220 }, { chip: 'mx-28', servoId: 2, initialPosition: 0x200 });
  b.ask(p1(0xfe, 0x03, 24, 1));
  assert.equal(b.ask('FF FF FE 0E 83 1E 04 00 10 00 50 01 01 20 02 60 03 67'), '');
  assert.deepEqual([b.state('d').goalPosition, b.state('d2').goalPosition], [0x10, 0x220]);
  assert.equal(b.ask('FF FF FE 09 92 00 02 01 1E 02 02 24 1D'), text([...packet1.status(1, 0, [0x20, 2]), ...packet1.status(2, 0, [0, 2])]));
});

test('Dynamixel 1.0: error bits, status level, return delay and EEPROM lock', async () => {
  const b = await bus({ chip: 'ax-12a' });
  const status = (error, ...data) => text(packet1.status(1, error, data));
  assert.equal(b.ask([...p1(1, 0x01).slice(0, -1), 0]), status(0x10));
  assert.equal(b.ask(p1(1, 0x05)), status(0x40));
  assert.equal(b.ask(p1(1, 0x92, 0)), status(0x40), 'AX does not support bulk read');
  assert.equal(b.ask(p1(1, 0x03, 24, 5)), status(0x08));
  b.ask(p1(1, 0x03, 8, ...le(600, 2)));
  assert.equal(b.ask(p1(1, 0x03, 30, ...le(700, 2))), status(0x02));
  /* 应答延迟：缺省 250 × 2 µs */
  b.send(p1(1, 0x01)); b.advance(490);
  assert.deepEqual(b.take(), []);
  b.advance(3 * MS); b.take();
  b.ask(p1(1, 0x03, 16, 1));
  assert.equal(b.ask(p1(1, 0x03, 25, 1)), '');
  assert.equal(b.ask(p1(1, 0x02, 25, 1)), status(0, 1));
  b.ask(p1(1, 0x03, 47, 1));
  b.ask(p1(1, 0x03, 3, 9));
  assert.equal(b.state('d').servoId, 1);
});

test('Dynamixel 1.0: moving speed is 0.111 rpm per unit, and torque off stops the servo', async () => {
  const b = await bus({ chip: 'ax-12a', initialPosition: 0 });
  b.ask(p1(1, 0x03, 24, 1));
  b.ask(p1(1, 0x03, 30, ...le(1000, 2), ...le(300, 2)), 1000);
  /* 300 × 0.111 = 33.3 RPM = 199.8°/s → 1 秒约 682 步 */
  near(b.state('d').presentPosition, 682, 4);
  assert.equal(b.ask(p1(1, 0x02, 46, 1)), text(packet1.status(1, 0, [1])));
  b.ask(p1(1, 0x03, 24, 0));
  const stopped = b.state('d').presentPosition;
  b.advance(500 * MS);
  assert.deepEqual([b.state('d').presentPosition, b.state('d').moving], [stopped, false]);
  b.ask(p1(1, 0x03, 30, ...le(0, 2)));
  assert.equal(b.state('d').moving, false);
  assert.deepEqual(b.reasons().map((e) => e.register), [30]);
});

/* ---------------------------------------------------------------- Dynamixel 2.0 */

const XM = { chip: 'xm430', firmware: 38 };

test('Dynamixel 2.0: ping, read, write, reg write, action, reboot and reset as printed', async () => {
  const b = await bus({ ...XM, initialPosition: 0xa6 });
  assert.equal(b.ask('FF FF FD 00 01 03 00 01 19 4E'), 'FF FF FD 00 01 07 00 55 00 06 04 26 65 5D');
  assert.equal(b.ask('FF FF FD 00 01 07 00 02 84 00 04 00 1D 15'), 'FF FF FD 00 01 08 00 55 00 A6 00 00 00 8C C0');
  b.ask(p2(1, 0x03, 64, 0, 1));
  assert.equal(b.ask('FF FF FD 00 01 09 00 03 74 00 00 02 00 00 CA 89'), 'FF FF FD 00 01 04 00 55 00 A1 0C');
  b.advance(1000 * MS);
  assert.deepEqual([b.state('d').presentPosition, b.state('d').angle], [512, 45]);
  assert.equal(b.ask('FF FF FD 00 01 09 00 04 68 00 C8 00 00 00 AE 8E'), 'FF FF FD 00 01 04 00 55 00 A1 0C');
  assert.equal(b.ask(p2(1, 0x02, 69, 0, 1, 0)), text(packet2.status(1, 0, [1])));
  assert.equal(b.ask('FF FF FD 00 01 03 00 05 02 CE'), 'FF FF FD 00 01 04 00 55 00 A1 0C');
  assert.equal(b.ask('FF FF FD 00 01 03 00 08 2F 4E'), 'FF FF FD 00 01 04 00 55 00 A1 0C');
  assert.equal(b.state('d').torqueEnabled, false);
  assert.equal(b.ask('FF FF FD 00 01 04 00 06 01 A1 E6'), 'FF FF FD 00 01 04 00 55 00 A1 0C');
});

test('Dynamixel 2.0: broadcast ping, sync and bulk instructions as printed', async () => {
  const b = await bus({ ...XM, servoId: 1 }, { ...XM, servoId: 2 });
  assert.equal(b.ask('FF FF FD 00 FE 03 00 01 31 42', 20), 'FF FF FD 00 01 07 00 55 00 06 04 26 65 5D FF FF FD 00 02 07 00 55 00 06 04 26 6F 6D');
  assert.equal(b.ask('FF FF FD 00 FE 11 00 83 74 00 04 00 01 96 00 00 00 02 AA 00 00 00 82 87'), '');
  assert.deepEqual([b.state('d').goalPosition, b.state('d2').goalPosition], [150, 170]);
  assert.equal(b.ask('FF FF FD 00 FE 09 00 82 84 00 04 00 01 02 CE FA'), text([...packet2.status(1, 0, le(2048, 4)), ...packet2.status(2, 0, le(2048, 4))]));
  b.ask('FF FF FD 00 FE 10 00 93 01 20 00 02 00 A0 00 02 1F 00 01 00 50 B7 68');
  assert.equal(b.ask(p2(1, 0x02, 32, 0, 2, 0)), text(packet2.status(1, 0, [160, 0])));
  const bulk = await bus({ ...XM, servoId: 1, voltage: 11.9 }, { ...XM, servoId: 2, temperature: 36 });
  assert.equal(bulk.ask('FF FF FD 00 FE 0D 00 92 01 90 00 02 00 02 92 00 01 00 1A 05'), text([...packet2.status(1, 0, [119, 0]), ...packet2.status(2, 0, [36])]));
});

test('Dynamixel 2.0: the documented error numbers', async () => {
  const b = await bus(XM);
  const error = async (packet) => parseInt(b.ask(packet).split(' ')[8], 16);
  const broken = p2(1, 0x01); broken[9] ^= 1;
  assert.equal(await error(broken), 3);
  assert.equal(await error(p2(1, 0x05)), 2, 'action without reg write');
  assert.equal(await error(p2(1, 0x77)), 2);
  assert.equal(await error(p2(1, 0x03, 64, 0, 2)), 4);
  assert.equal(await error(p2(1, 0x03, 116, 0, 1, 2)), 5);
  assert.equal(await error(p2(1, 0x03, 116, 0, ...le(4096, 4))), 6);
  assert.equal(await error(p2(1, 0x03, 132, 0, ...le(0, 4))), 7);
  assert.equal(await error(p2(1, 0x02, 71, 0, 1, 0)), 7);
  b.ask(p2(1, 0x03, 64, 0, 1));
  assert.equal(await error(p2(1, 0x03, 7, 0, 3)), 7, 'EEPROM is locked while torque is on');
  assert.equal(b.state('d').servoId, 1);
});

test('Dynamixel 2.0: the goal waits for torque, then follows velocity- or time-based profiles', async () => {
  const b = await bus({ ...XM, initialPosition: 0 });
  b.ask(p2(1, 0x03, 112, 0, ...le(100, 4), ...le(2048, 4)));
  assert.equal(b.state('d').moving, false);
  b.ask(p2(1, 0x03, 64, 0, 1), 1000);
  /* 100 × 0.229 = 22.9 RPM → 1563 步/秒 */
  near(b.state('d').presentPosition, 1563, 10);
  assert.equal(b.ask(p2(1, 0x02, 122, 0, 2, 0)), text(packet2.status(1, 0, [1, 0x12])), 'rectangular profile in progress');
  b.advance(1000 * MS);
  assert.equal(b.ask(p2(1, 0x02, 122, 0, 2, 0)), text(packet2.status(1, 0, [0, 0x01])));
  b.ask(p2(1, 0x03, 64, 0, 0));
  b.ask(p2(1, 0x03, 10, 0, 4));
  b.ask(p2(1, 0x03, 64, 0, 1));
  b.ask(p2(1, 0x03, 112, 0, ...le(2000, 4), ...le(1024, 4)), 1000);
  near(b.state('d').presentPosition, 1536, 5);
});

test('Dynamixel 2.0: extended position goes past one turn; other modes are reported', async () => {
  const b = await bus({ ...XM, initialPosition: 0 });
  b.ask(p2(1, 0x03, 11, 0, 4));
  b.ask(p2(1, 0x03, 64, 0, 1));
  b.ask(p2(1, 0x03, 116, 0, ...le(-8192, 4)), 3000);
  assert.equal(b.state('d').presentPosition, -8192);
  assert.deepEqual(b.reasons(), []);
  b.ask(p2(1, 0x03, 64, 0, 0));
  b.ask(p2(1, 0x03, 11, 0, 1));
  b.ask(p2(1, 0x03, 64, 0, 1));
  b.ask(p2(1, 0x03, 104, 0, ...le(50, 4)));
  assert.equal(b.state('d').moving, false);
  assert.deepEqual(b.reasons().map((e) => e.register), [11, 104]);
});

test('packet 2.0: byte stuffing and the 1.5 ms byte gap', async () => {
  const seen = [];
  const feed = packet2.receiver((p) => seen.push(p));
  const stuffed = packet2.status(1, 0xff, [0xff, 0xfd, 7]);
  assert.deepEqual(stuffed.slice(7, 13), [0x55, 0xff, 0xff, 0xfd, 0xfd, 7]);
  for (const byte of stuffed) feed(byte, 0);
  assert.deepEqual(seen.at(-1), { id: 1, instruction: 0x55, params: [0xff, 0xff, 0xfd, 7], valid: true });
  const ping = hex('FF FF FD 00 01 03 00 01 19 4E');
  ping.forEach((byte, i) => feed(byte, i === 6 ? 1600 : 0));
  assert.equal(seen.length, 1);
  for (const byte of ping) feed(byte, 0);
  assert.equal(seen.length, 2);
});

/* ---------------------------------------------------------------- 接线与参数 */

test('one wire: the servo hears the MCU and answers after the MCU lets go', async () => {
  let t = 0;
  const hw = { nowUs: () => t, input() {}, boot() {}, halt() {}, idleTo() {} };
  const port = new McuPort({ engine: 'fake', hw, caps: ['uart', 'gpio-in', 'gpio-out', 'edges'], resolve: (pin) => pin });
  port.powered = true;
  const world = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'd', type: 'bus-servo', baud: 115200, pins: { signal: 'S' } }] }), port });
  const run = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  const bit = 1e6 / 115200;
  for (const byte of hex('FF FF 01 02 01 FB')) for (const level of [0, ...Array.from({ length: 8 }, (_, i) => (byte >> i) & 1), 1]) { port.driver('S', level, null); run(bit); }
  port.driver('S', null, 1);
  const bytes = [];
  for (let i = 0; i < 6; i++) {
    let wait = 0;
    while (port.level('S') !== 0 && wait++ < 5000) run(1);
    run(bit * 1.5);
    let byte = 0;
    for (let n = 0; n < 8; n++) { byte |= port.level('S') << n; run(bit); }
    bytes.push(byte);
  }
  assert.equal(text(bytes), 'FF FF 01 02 00 FC');
  run(bit * 2);
  assert.equal(world.report().d.state.commands, 1);
  assert.equal(port.record('S').ext, null, 'the line is released');
});

test('chip, protocol, baud rate, ID and position must fit together', async () => {
  const load = (extra) => loadCircuit({ devices: [servo(extra)] });
  await load({ protocol: 'dynamixel-1' });
  await load({ protocol: 'dynamixel-2', chip: 'xl330', baud: 57600 });
  for (const extra of [{ protocol: 'dynamixel-1', chip: 'xl430' }, { baud: 9600 }, { chip: 'ax-12a', initialPosition: 2048 }, { chip: 'xl430', servoId: 253 }, { chip: 'scs15', firmware: 3 }]) {
    await assert.rejects(load(extra), { code: 'SIM_CIRCUIT_INVALID' }, JSON.stringify(extra));
  }
  await assert.rejects(uartWorld([servo({ pins: { rx: 'RX' } })]), { code: 'SIM_CIRCUIT_INVALID' });
  assert.equal((await uartWorld([servo({ pins: { tx: 'TX' } })])).state('d').servoId, 1);
  await assert.rejects(uartWorld([servo({ pins: { signal: 'S', tx: 'TX', rx: 'RX' } })]), { code: 'SIM_CIRCUIT_INVALID' });
  assert.equal((await bus({ chip: 'scs15' })).state('d').presentPosition, 512);
});
