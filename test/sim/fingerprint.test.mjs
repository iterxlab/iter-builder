/**
 * [INPUT]: uart-harness 的真实 McuPort + 外设世界；测试自己当 MCU 发 EF01 命令包。
 * [OUTPUT]: fingerprint 离线回归：包格式与校验和、地址不符不应答、校验错回 01、Adafruit_Fingerprint 的 begin 序列（VfyPwd、ReadSysPara 16 字节）、
 *           无手指 02、录入（GenImg/Img2Tz 1、2/RegModel/Store）、搜索命中页号与得分、陌生手指 09、图像质量 06/07、口令、删除/清空/模板数、
 *           索引表、WriteReg 波特率在应答后生效、未建模指令计 unmodeled、断电保留指纹库。
 * [POS]: test/sim 中无需工具链的指纹模组行为测试；取舍依据见 src/sim/devices/uart/fingerprint.mjs 文件头。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { FINGERPRINT, fingerprintPacket } from '../../src/sim/devices/uart/fingerprint.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { MS, uartWorld } from './uart-harness.mjs';

const C = FINGERPRINT.cmd; const E = FINGERPRINT.code;

async function sensor(params = {}) {
  const h = await uartWorld([{ id: 'f', type: 'fingerprint', pins: { tx: 'TX', rx: 'RX' }, processMs: 0, searchMs: 0, bootMs: 0, ...params }]);
  /* 发一条命令并取回应答包的内容（确认码起） */
  const command = (cmd, ...args) => {
    h.send(fingerprintPacket(FINGERPRINT.pid.command, [cmd, ...args]));
    h.advance(50 * MS);
    const out = h.take();
    if (!out.length) return null;
    assert.deepEqual(out.slice(0, 6), [0xef, 0x01, 0xff, 0xff, 0xff, 0xff]);
    assert.equal(out[6], FINGERPRINT.pid.ack);
    const length = (out[7] << 8) | out[8];
    assert.equal(out.length, 9 + length, 'one whole ack packet');
    const sum = out.slice(6, 9 + length - 2).reduce((a, b) => a + b, 0) & 0xffff;
    assert.equal((out[9 + length - 2] << 8) | out[9 + length - 1], sum, 'ack checksum');
    return out.slice(9, 9 + length - 2);
  };
  return { ...h, command };
}

test('packets: Adafruit VfyPwd frame, the catalog entry and chips', () => {
  // Adafruit_Fingerprint::verifyPassword() with password 0: EF 01 FF FF FF FF 01 00 07 13 00 00 00 00 00 1B
  assert.deepEqual(fingerprintPacket(1, [0x13, 0, 0, 0, 0]), [0xef, 0x01, 0xff, 0xff, 0xff, 0xff, 0x01, 0x00, 0x07, 0x13, 0, 0, 0, 0, 0x00, 0x1b]);
  const entry = describeDevices().find((d) => d.type === 'fingerprint');
  assert.deepEqual(entry.pins, ['tx', 'rx']);
  assert.deepEqual(entry.optionalPins, ['wak']);
  assert.ok(entry.chips.includes('AS608'));
  assert.equal(entry.params.baud.default, 57600);
  assert.deepEqual(entry.setParams.map((p) => p.name), ['finger', 'image']);
});

test('begin sequence: password, system parameters, template count', async () => {
  const f = await sensor({ templates: '3=alice' });
  assert.deepEqual(f.command(C.vfyPwd, 0, 0, 0, 0), [E.ok]);
  const p = f.command(C.readSysPara);
  assert.equal(p.length, 17);
  assert.equal(p[0], E.ok);
  assert.equal((p[3] << 8) | p[4], 0x0009, 'system identifier');
  assert.equal((p[5] << 8) | p[6], 300, 'AS608 library size');
  assert.deepEqual(p.slice(9, 13), [0xff, 0xff, 0xff, 0xff], 'device address');
  assert.equal(((p[15] << 8) | p[16]) * 9600, 57600, 'baud N = 6');
  assert.deepEqual(f.command(C.templateNum), [E.ok, 0, 1]);
});

test('no finger, enroll two images, store, then search finds the page', async () => {
  const f = await sensor();
  assert.deepEqual(f.command(C.genImg), [E.noFinger]);
  assert.deepEqual(f.command(C.img2Tz, 1), [E.noImage], 'no valid image in the buffer');
  f.act({ device: 'f', action: 'set', finger: 'alice' });
  assert.deepEqual(f.command(C.genImg), [E.ok]);
  assert.deepEqual(f.command(C.img2Tz, 1), [E.ok]);
  assert.deepEqual(f.command(C.genImg), [E.ok]);
  assert.deepEqual(f.command(C.img2Tz, 2), [E.ok]);
  assert.deepEqual(f.command(C.regModel), [E.ok]);
  assert.deepEqual(f.command(C.store, 1, 0, 7), [E.ok]);
  assert.deepEqual(f.command(C.store, 1, 0x01, 0x2c), [E.badLocation], 'page 300 is outside the library');
  // Adafruit fingerFastSearch: 1B 01 0000 00A3
  assert.deepEqual(f.command(C.highSpeedSearch, 1, 0, 0, 0, 0xa3), [E.ok, 0, 7, 0, 100]);
  f.act({ device: 'f', action: 'set', finger: 'bob' });
  f.command(C.genImg); f.command(C.img2Tz, 1);
  assert.deepEqual(f.command(C.search, 1, 0, 0, 0x01, 0x2c), [E.notFound, 0, 0, 0, 0]);
  const s = f.state('f');
  assert.deepEqual(s.enrolled, { 7: 'alice' });
  assert.deepEqual(s.lastSearch, { code: E.notFound, page: null, score: 0 });
});

test('a different finger on the second image fails the merge; image quality maps to 06 / 07', async () => {
  const f = await sensor({ finger: 'alice' });
  f.command(C.genImg); f.command(C.img2Tz, 1);
  f.act({ device: 'f', action: 'set', finger: 'bob' });
  f.command(C.genImg); f.command(C.img2Tz, 2);
  assert.deepEqual(f.command(C.regModel), [E.enrollMismatch]);
  assert.deepEqual(f.command(C.match), [E.noMatch, 0, 0]);
  f.act({ device: 'f', action: 'set', image: 'messy' });
  f.command(C.genImg);
  assert.deepEqual(f.command(C.img2Tz, 1), [E.imageMessy]);
  f.act({ device: 'f', action: 'set', image: 'few-features' });
  f.command(C.genImg);
  assert.deepEqual(f.command(C.img2Tz, 1), [E.featureFail]);
});

test('library maintenance: load, delete, empty and the index table', async () => {
  const f = await sensor({ templates: '0=a, 9=b, 260=c' });
  assert.deepEqual(f.command(C.loadChar, 1, 0, 9), [E.ok]);
  assert.equal(f.state('f').buffers.char1, 'b');
  assert.deepEqual(f.command(C.loadChar, 1, 0, 5), [E.templateError], 'empty page');
  const t0 = f.command(C.readIndexTable, 0);
  assert.equal(t0.length, 33);
  assert.equal(t0[1], 0b00000001); assert.equal(t0[2], 0b00000010);
  assert.equal(f.command(C.readIndexTable, 1)[1], 0b00010000, 'page 260 is bit 4 of table 1');
  assert.deepEqual(f.command(C.deleteChar, 0, 9, 0, 1), [E.ok]);
  assert.deepEqual(f.command(C.templateNum), [E.ok, 0, 2]);
  assert.deepEqual(f.command(C.empty), [E.ok]);
  assert.deepEqual(f.command(C.templateNum), [E.ok, 0, 0]);
});

test('password: commands need VfyPwd first when the module has a password', async () => {
  const f = await sensor({ password: 0x12345678 });
  assert.equal(f.command(C.genImg), null, 'not accepted before VfyPwd');
  assert.equal(f.state('f').ignored, 1);
  assert.deepEqual(f.command(C.vfyPwd, 0, 0, 0, 0), [E.wrongPassword]);
  assert.deepEqual(f.command(C.vfyPwd, 0x12, 0x34, 0x56, 0x78), [E.ok]);
  assert.deepEqual(f.command(C.genImg), [E.noFinger]);
});

test('framing: wrong address is not answered, a bad checksum answers 01, unmodeled instructions do not answer', async () => {
  const f = await sensor();
  f.send(fingerprintPacket(1, [C.genImg], 0x00000001));
  f.advance(50 * MS);
  assert.deepEqual(f.take(), []);
  const bad = fingerprintPacket(1, [C.genImg]); bad[bad.length - 1] ^= 1;
  f.send(bad); f.advance(50 * MS);
  assert.equal(f.take()[9], E.packetError);
  assert.equal(f.command(C.upChar, 1), null);
  assert.equal(f.state('f').unmodeled, 1);
  assert.ok(f.events.some((e) => e.kind === 'unmodeled' && e.data.command === C.upChar));
});

test('WriteReg baud takes effect after the ack; the library survives a power cycle, buffers do not', async () => {
  const f = await sensor({ templates: '1=a', finger: 'a' });
  assert.deepEqual(f.command(C.writeReg, 4, 12), [E.ok]);
  assert.equal(f.state('f').baud, 115200);
  assert.deepEqual(f.command(C.writeReg, 9, 1), [E.badRegister]);
  f.command(C.genImg);
  f.act({ device: 'f', power: false }); f.act({ device: 'f', power: true });
  assert.deepEqual(f.state('f').buffers, { image: null, char1: null, char2: null });
  assert.deepEqual(f.state('f').enrolled, { 1: 'a' });
});

test('timing: commands are not taken during the 0.1 s power-up, image processing answers after processMs; WAK follows the finger', async () => {
  const h = await uartWorld([{ id: 'f', type: 'fingerprint', pins: { tx: 'TX', rx: 'RX', wak: 'WAK' } }]);
  assert.equal(h.port.level('WAK'), 0);
  h.send(fingerprintPacket(1, [C.genImg])); h.advance(50 * MS);
  assert.deepEqual(h.take(), [], 'still initializing');
  h.advance(100 * MS);
  h.act({ device: 'f', action: 'set', finger: 'a' });
  assert.equal(h.port.level('WAK'), 1);
  h.send(fingerprintPacket(1, [C.genImg])); h.advance(399 * MS);
  assert.deepEqual(h.take(), []);
  h.advance(20 * MS);
  assert.equal(h.take()[9], E.ok);
});

test('circuit validation: template pages inside the library and baud N x 9600', async () => {
  await assert.rejects(uartWorld([{ id: 'f', type: 'fingerprint', pins: { tx: 'TX', rx: 'RX' }, templates: '300=x' }]), /outside/);
  await assert.rejects(uartWorld([{ id: 'f', type: 'fingerprint', pins: { tx: 'TX', rx: 'RX' }, baud: 10000 }]), /N × 9600/);
});
