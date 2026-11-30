/**
 * [INPUT]: 真实 McuPort、电路合同与外设世界；测试自己推进时钟、自己当 MCU，按 Adafruit PN532 1.3.4 的 I2C 收发顺序（写帧、轮询状态字节、读 ACK、读应答）驱动总线。
 * [OUTPUT]: PN532 离线回归：描述与共用的卡输入、两颗芯片相同的 rfid 发布输出描述与事件字段、状态字节与“读到帧字节才取走”、GetFirmwareVersion / SAMConfiguration 应答、InListPassiveTarget（4/7 字节 UID、
 *           SENS_RES 高字节在前、卡放着不动时一次 REQA 失败后再选上、等卡时卡进场即读到）、ACK 中止并关场、新命令中止旧命令、NACK 重发、语法错误帧、链路错误不回 ACK、
 *           有限次重试用完计 unmodeled、P70_IRQ、RSTPDN 掉电与复位；InDataExchange 对 MIFARE Classic：认证、读、写、错误密钥 0x14、未列目标 0x27、长度语法错误、NAK 计 unmodeled。
 * [POS]: test/sim 中无需工具链的 PN532 模型行为测试；取舍依据见 src/sim/devices/input/pn532.mjs 文件头。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { PN532, responseFrame } from '../../src/sim/devices/input/pn532.mjs';
import { UID_PATTERN } from '../../src/sim/devices/input/iso14443a.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const MS = 1000;
const ADDR = PN532.address;

async function reader(params = {}, pins = {}) {
  let t = 0;
  const port = new McuPort({ engine: 'fake', caps: ['i2c', 'gpio-in', 'gpio-out'], resolve: (pin) => pin,
    hw: { nowUs: () => t, input() {}, i2cIndex: () => 0, boot() {}, halt() {}, idleTo() {} }, buses: { i2c: 1 } });
  port.powered = true;
  const events = [];
  const w = createWorld({
    circuit: await loadCircuit({ devices: [{ id: 'nfc', type: 'pn532', pins: { sda: 'SDA', scl: 'SCL', ...pins }, ...params }] }),
    port, onEvent: (e) => events.push(e),
  });
  const bus = port.i2c[0];
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  const write = (bytes) => { bus.start(); const ack = bus.connect(ADDR, true); if (ack) bytes.forEach((b) => bus.write(b)); bus.stop(); return ack; };
  const read = (n) => { bus.start(); const ack = bus.connect(ADDR, false); const back = ack ? Array.from({ length: n }, (_, i) => bus.read(i < n - 1)) : null; bus.stop(); return back; };
  /* Adafruit writecommand：00 00 FF LEN LCS D4 cmd… DCS 00 */
  const frame = (cmd) => {
    const len = cmd.length + 1;
    const dcs = (0x100 - ((0xd4 + cmd.reduce((s, b) => s + b, 0)) & 0xff)) & 0xff;
    return [0x00, 0x00, 0xff, len, (0x100 - len) & 0xff, 0xd4, ...cmd, dcs, 0x00];
  };
  /* waitready：每 10 ms 读 1 字节状态，0x01 为就绪 */
  const waitready = (timeoutMs) => {
    for (let waited = 0; ; waited += 10) {
      if (read(1)[0] === 0x01) return true;
      if (timeoutMs && waited + 10 > timeoutMs) return false;
      advance(10 * MS);
    }
  };
  /* sendCommandCheckAck：写帧 → delay 1 → waitready → readack（1 + 6 字节）→ delay 1 → waitready */
  const command = (cmd, timeoutMs = 100) => {
    write(frame(cmd)); advance(MS);
    if (!waitready(timeoutMs)) return false;
    assert.deepEqual(read(7).slice(1), [...PN532.ack], 'ACK frame');
    advance(MS);
    return waitready(timeoutMs);
  };
  const readdata = (n) => read(n + 1).slice(1);
  const set = (args) => { w.send({ device: 'nfc', action: 'set', ...args }); w.pump(); };
  return { advance, write, read, frame, command, readdata, waitready, set, events, port, now: () => t, state: () => w.report().nfc.state };
}

/* Adafruit begin()：reset（rst 低 1 ms、高后 2 ms）→ delay 10 → SAMConfig 14 01 14 01，应答第 7 字节为 0x15 */
async function begun(params = {}) {
  const r = await reader(params);
  assert.equal(r.command([0x14, 0x01, 0x14, 0x01]), true);
  assert.equal(r.readdata(9)[6], 0x15);
  return r;
}
/* readPassiveTargetID(0x00)：4A 01 00 之后读 20 字节 */
const listTarget = (r, timeoutMs = 0) => (r.command([0x4a, 0x01, 0x00], timeoutMs) ? r.readdata(20) : null);

test('describes the I2C pins and shares the ISO 14443 A card inputs with mfrc522', () => {
  const entry = describeDevices().find((d) => d.type === 'pn532');
  assert.deepEqual(entry.pins, ['sda', 'scl']);
  assert.deepEqual(entry.optionalPins, ['irq', 'rst']);
  assert.deepEqual(entry.setParams.map((p) => p.name), ['present', 'uid', 'card']);
  assert.equal(entry.setParams.find((p) => p.name === 'uid').pattern, UID_PATTERN);
  const rc522 = describeDevices().find((d) => d.type === 'mfrc522');
  assert.deepEqual(entry.setParams, rc522.setParams);
  // The rfid publish event is described: both chips publish the same four outputs, each with a description for the host.
  const published = (d) => d.observations.filter((o) => o.published);
  assert.deepEqual(published(entry).map((o) => [o.path, o.type, o.published]),
    [['antenna', 'boolean', 'rfid'], ['cardState', 'string', 'rfid'], ['selects', 'number', 'rfid'], ['halts', 'number', 'rfid']]);
  assert.ok(published(entry).every((o) => o.description.length > 20));
  assert.deepEqual(published(rc522), published(entry));
});

test('the status byte leads every read; a status-only read keeps the frame, reading frame bytes takes it', async () => {
  const r = await reader();
  assert.deepEqual(r.read(3), [0x00, 0xff, 0xff], 'not ready: the bytes after the status are not driven');
  r.write(r.frame([0x02]));
  assert.deepEqual(r.read(1), [0x01]);
  assert.deepEqual(r.read(1), [0x01], 'a status-only read does not take the ACK');
  assert.deepEqual(r.read(7), [0x01, ...PN532.ack]);
  // GetFirmwareVersion: 00 00 FF 06 FA D5 03 32 01 06 07 E8 00, then the bus idles high.
  assert.deepEqual(r.read(15), [0x01, 0x00, 0x00, 0xff, 0x06, 0xfa, 0xd5, 0x03, 0x32, 0x01, 0x06, 0x07, 0xe8, 0x00, 0xff]);
  assert.deepEqual(r.read(1), [0x00], 'taken');
  // A read that stops inside the frame loses the rest (UM0701 6.2.4).
  r.write(r.frame([0x02])); r.read(7);
  assert.deepEqual(r.read(4), [0x01, 0x00, 0x00, 0xff]);
  assert.deepEqual(r.read(1), [0x00]);
  assert.equal(r.state().samMode, 'lowVbat', 'commands are served in LowVbat');
});

test('SAMConfiguration enters Normal mode; GetFirmwareVersion reports V1.6 the way Adafruit checks it', async () => {
  const r = await begun();
  assert.equal(r.state().samMode, 'normal');
  assert.equal(r.command([0x02]), true);
  const fw = r.readdata(13);
  assert.deepEqual(fw.slice(0, 6), [0x00, 0x00, 0xff, 0x06, 0xfa, 0xd5]);
  assert.equal((fw[7] << 24 | fw[8] << 16 | fw[9] << 8 | fw[10]) >>> 0, 0x32010607);
  assert.deepEqual(responseFrame([0x15]), [0x00, 0x00, 0xff, 0x02, 0xfe, 0xd5, 0x15, 0x16, 0x00]);
});

test('InListPassiveTarget reads a 4-byte Classic 1K; a resting card is selected again after one failed REQA', async () => {
  const r = await begun({ present: true, uid: '04A1B2C3' });
  assert.equal(r.state().antenna, false, 'the field is off until an activation');
  r.write(r.frame([0x4a, 0x01, 0x00]));
  r.read(7); // ACK
  const start = r.now();
  while (r.read(1)[0] !== 0x01) r.advance(10);
  const first = r.now() - start;
  // REQA, ATQA, anticollision and SELECT at 106 kbit/s: a few milliseconds of air time, no 5 ms probe timeout.
  assert.ok(first > 1000 && first < 5000, `first activation took ${first} µs`);
  const target = r.readdata(20);
  assert.deepEqual(target.slice(5, 18), [0xd5, 0x4b, 0x01, 0x01, 0x00, 0x04, 0x08, 0x04, 0x04, 0xa1, 0xb2, 0xc3, target[17]]);
  assert.equal((target[9] << 8) | target[10], 0x0004, 'SENS_RES as the library assembles it');
  assert.deepEqual([r.state().antenna, r.state().cardState, r.state().selects], [true, 'active', 1]);
  r.advance(40 * MS); // the world batches publish events (33 ms after a marked change)
  const rfid = r.events.filter((e) => e.kind === 'rfid').at(-1);
  assert.deepEqual(rfid?.data, { antenna: true, cardState: 'active', selects: 1, halts: 0 }, 'the publish event carries exactly the described outputs');
  // The card stayed ACTIVE: the first REQA sends it to IDLE unanswered, the retry after ~5 ms selects it.
  r.write(r.frame([0x4a, 0x01, 0x00])); r.read(7);
  const again = r.now();
  while (r.read(1)[0] !== 0x01) r.advance(10);
  assert.ok(r.now() - again > 5000 + first - 200, `second activation took ${r.now() - again} µs`);
  assert.deepEqual(r.readdata(20).slice(12, 17), [0x04, 0x04, 0xa1, 0xb2, 0xc3]);
  assert.equal(r.state().selects, 2);
});

test('a 7-byte Ultralight: SENS_RES 0x0044, SEL_RES 0x00, NFCID1 without the cascade tag', async () => {
  const r = await begun({ present: true, uid: '04112233445566', card: 'mifare-ultralight' });
  assert.equal(r.command([0x4a, 0x01, 0x00]), true);
  const data = r.read(24).slice(1);
  assert.deepEqual(data.slice(5, 22), [0xd5, 0x4b, 0x01, 0x01, 0x00, 0x44, 0x00, 0x07, 0x04, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, data[20], 0x00]);
});

test('with MxRtyPassiveActivation 0xFF the PN532 waits for a card; the ACK frame aborts and switches the field off', async () => {
  const r = await begun({}, {});
  assert.equal(listTarget(r, 100), null, 'the library times out while the PN532 keeps searching');
  assert.equal(r.state().antenna, true);
  r.advance(500 * MS);
  assert.equal(r.read(1)[0], 0x00);
  r.set({ present: true, uid: '0A0B0C0D' });
  r.advance(10 * MS);
  assert.equal(r.read(1)[0], 0x01, 'found at the next attempt');
  assert.deepEqual(r.readdata(20).slice(12, 17), [0x04, 0x0a, 0x0b, 0x0c, 0x0d]);
  // Start again with the card gone, then abort with an ACK frame (UM0701 6.2.2.1 d, 3.1.3.10).
  r.set({ present: false });
  assert.equal(listTarget(r, 50), null);
  r.write([...PN532.ack]);
  assert.equal(r.state().antenna, false);
  r.set({ present: true });
  r.advance(50 * MS);
  assert.equal(r.read(1)[0], 0x00, 'an aborted command never answers');
});

test('a new command aborts a pending one and only the new one is answered; NACK repeats the last answer', async () => {
  const r = await begun();
  assert.equal(listTarget(r, 30), null);
  assert.equal(r.command([0x02]), true);
  assert.equal(r.state().antenna, false, 'the aborted activation switched the field off');
  const fw = r.readdata(13);
  r.write([0x00, 0x00, 0xff, 0xff, 0x00, 0x00]);
  assert.deepEqual(r.readdata(13), fw);
});

test('syntax errors answer the error frame; a checksum error gets no ACK', async () => {
  const r = await begun();
  assert.equal(r.command([0x01]), true, 'unknown command code: ACK, then the error frame');
  assert.deepEqual(r.readdata(8), [...PN532.syntaxError]);
  assert.equal(r.command([0x4a, 0x03, 0x00]), true, 'MaxTg above 2');
  assert.deepEqual(r.readdata(8), [...PN532.syntaxError]);
  assert.equal(r.command([0x32, 0x05, 0xff, 0x01]), true, 'MaxRetries needs three bytes');
  assert.deepEqual(r.readdata(8), [...PN532.syntaxError]);
  assert.equal(r.state().errors, 3);
  const bad = r.frame([0x02]); bad[7] ^= 0xff;
  r.write(bad); r.advance(MS);
  assert.equal(r.read(1)[0], 0x00, 'DCS error: no ACK (UM0701 6.2.2.1 b)');
  // Preamble bytes before 00 FF are ignored (6.2.1.6).
  r.write([0x55, 0x12, ...r.frame([0x02]).slice(1)]);
  assert.deepEqual(r.read(7).slice(1), [...PN532.ack]);
});

test('finite retries that run out are unmodeled; unmodeled commands are acknowledged and never answered', async () => {
  const r = await begun();
  assert.equal(r.command([0x32, 0x05, 0xff, 0x01, 0x02]), true);
  assert.deepEqual(r.readdata(9).slice(5, 7), [0xd5, 0x33]);
  r.write(r.frame([0x4a, 0x01, 0x00])); r.read(7);
  r.advance(100 * MS);
  assert.equal(r.read(1)[0], 0x00);
  assert.equal(r.state().unmodeled, 1);
  assert.match(r.events.find((e) => e.kind === 'unmodeled').data.reason, /retries exhausted/);
  // MaxTg 2, Type B and PowerDown are acknowledged but not modelled.
  for (const cmd of [[0x4a, 0x02, 0x00], [0x4a, 0x01, 0x03, 0x00], [0x16, 0x20]]) {
    r.write(r.frame(cmd));
    assert.deepEqual(r.read(7).slice(1), [...PN532.ack]);
    r.advance(50 * MS);
    assert.equal(r.read(1)[0], 0x00);
  }
  assert.equal(r.state().unmodeled, 4);
});

test('P70_IRQ is low while a frame waits; SAMConfiguration IRQ 0 keeps it high; RSTPDN low powers down and its rising edge resets', async () => {
  const r = await reader({}, { irq: 'IRQ', rst: 'RST' });
  r.port.driver('RST', 1, null);
  assert.equal(r.port.level('IRQ'), 1);
  r.write(r.frame([0x02]));
  assert.equal(r.port.level('IRQ'), 0, 'ACK waiting');
  r.read(7);
  assert.equal(r.port.level('IRQ'), 0, 'the answer follows at once');
  r.read(14);
  assert.equal(r.port.level('IRQ'), 1, 'nothing left to read');
  r.write(r.frame([0x14, 0x01, 0x00, 0x00]));
  assert.equal(r.port.level('IRQ'), 1, 'SAMConfiguration with IRQ 0x00: the line stays high');
  assert.deepEqual(r.read(7).slice(1), [...PN532.ack]);
  assert.equal(r.read(10)[7], 0x15);
  r.port.driver('RST', 0, null);
  assert.equal(r.state().poweredDown, true);
  assert.equal(r.write(r.frame([0x02])), false, 'no address ACK while RSTPDN is low');
  r.port.driver('RST', 1, null);
  assert.equal(r.state().samMode, 'lowVbat');
  r.write(r.frame([0x02]));
  assert.equal(r.port.level('IRQ'), 0, 'the reset restored the IRQ default');
});

/* ================= InDataExchange（UM0701-02 7.3.8）对 MIFARE Classic 目标：Adafruit mifareclassic_* 的帧 ================= */
const KEY_FF = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
/* 应答帧：00 00 FF LEN LCS D5 41 Status DataIn… DCS 00；返回 [Status, ...DataIn] */
const exchange = (r, out, timeoutMs = 100) => {
  assert.equal(r.command([0x40, 0x01, ...out], timeoutMs), true, 'answered within the timeout');
  const f = r.readdata(26);
  assert.deepEqual(f.slice(5, 7), [0xd5, 0x41]);
  return f.slice(7, 7 + f[3] - 2);
};

test('InDataExchange: Auth A with the transport key, Read 16 bytes, Write 16 bytes and read back (Status 0x00)', async () => {
  const r = await begun({ present: true, uid: 'A1B2C3D4' });
  const uid = [0xa1, 0xb2, 0xc3, 0xd4];
  assert.ok(listTarget(r, 100));
  assert.deepEqual(exchange(r, [0x60, 4, ...KEY_FF, ...uid]), [0x00]);
  assert.equal(r.state().crypto1, true);
  assert.deepEqual(exchange(r, [0x30, 4]), [0x00, ...new Array(16).fill(0)]);
  const payload = Array.from({ length: 16 }, (_, i) => 0xa0 + i);
  assert.deepEqual(exchange(r, [0xa0, 4, ...payload]), [0x00]);
  assert.deepEqual(exchange(r, [0x30, 4]), [0x00, ...payload]);
  assert.deepEqual(exchange(r, [0x60, 0, ...KEY_FF, ...uid]), [0x00], 'nested authentication to sector 0 while encrypted');
  assert.deepEqual(exchange(r, [0x30, 0]), [0x00, ...uid, 0xa1 ^ 0xb2 ^ 0xc3 ^ 0xd4, ...new Array(11).fill(0)], 'block 0: UID and BCC');
  assert.deepEqual(r.state().mifare, { authenticated: { sector: 0, key: 'A' }, auths: 2, blockReads: 3, blockWrites: 1 });
  assert.equal(r.state().unmodeled, 0);
});

test('InDataExchange: a wrong key answers 0x14 after the 51.2 ms timeout; an unlisted target 0x27; bad lengths are syntax errors; a NAK is unmodeled', async () => {
  const r = await begun({ present: true, uid: 'A1B2C3D4' });
  const uid = [0xa1, 0xb2, 0xc3, 0xd4];
  assert.deepEqual(exchange(r, [0x30, 4]), [0x27], 'no target listed yet');
  assert.ok(listTarget(r, 100));
  const start = r.now();
  assert.deepEqual(exchange(r, [0x60, 4, 1, 2, 3, 4, 5, 6, ...uid]), [0x14]);
  assert.ok(r.now() - start >= 51_200, 'the PN532 waits its default timeout for {aT}');
  assert.equal(r.state().crypto1, false);
  assert.ok(listTarget(r, 100));
  // Syntax Error Conditions: bad number of data for Authentication / 16-byte write
  for (const out of [[0x60, 4, ...KEY_FF], [0xa0, 4, 1, 2, 3]]) {
    assert.equal(r.command([0x40, 0x01, ...out]), true);
    assert.deepEqual(r.readdata(8), [...PN532.syntaxError]);
  }
  assert.deepEqual(exchange(r, [0x60, 4, ...KEY_FF, ...uid]), [0x00]);
  // Block 8 is in another sector: the card answers NAK 4h; the manual gives no Status for it
  r.write(r.frame([0x40, 0x01, 0x30, 0x08]));
  assert.deepEqual(r.read(7).slice(1), [...PN532.ack]);
  r.advance(100 * MS);
  assert.equal(r.read(1)[0], 0x00, 'no answer frame');
  assert.equal(r.state().unmodeled, 1);
  assert.match(r.events.find((e) => e.kind === 'unmodeled').data.reason, /NAK/);
});
