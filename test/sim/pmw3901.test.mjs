/**
 * [INPUT]: 依赖 ./described-harness 与 src/sim 的端口；不需要固件、工具链与网络。
 * [OUTPUT]: pmw3901 离线回归。期望值取自 PixArt《PMW3901MB Product Datasheet》V1.00（2017-03-20）Table 9（寄存器表与复位值，页脚 29）、
 *           V1.40（2019-01-28）p.2（NRESET、MOTION 低有效）、p.5（复位后 50 ms 才有有效运动数据）；
 *           串口帧格式、MOT 位、读 Motion 冻结增量、0x5A / 0xB6 取自同门 PAW3335DB-TZDU 数据手册 V1.11 pp.23、25、26、33、40。
 * [POS]: test/sim 的外设模型证据，npm test 必跑。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { s16, world } from './described-harness.mjs';

const MS = 1000;
const flow = async (extra = {}, pins = {}) => {
  const b = await world([{ id: 'd', type: 'pmw3901', pins: { mosi: 'M', sck: 'S', cs: 'C', miso: 'I', ...pins }, ...extra }]);
  /* 读：地址最高位 0，第二个字节由芯片送出；写：地址最高位 1（PAW3335 p.25、p.26） */
  b.read = (reg) => b.txn([reg, 0x00], 3)[1];
  b.write = (reg, value) => b.txn([reg | 0x80, value], 3);
  b.motion = () => { const status = b.read(0x02); const [xl, xh, yl, yh] = [3, 4, 5, 6].map(b.read); return [status & 0x80, s16(xl | (xh << 8)), s16(yl | (yh << 8))]; };
  b.set = (values) => b.send({ device: 'd', action: 'set', ...values });
  b.advance(50 * MS);
  return b;
};

test('identity registers and reset values (V1.00 Table 9)', async () => {
  const b = await flow({ squal: 90 });
  assert.equal(b.read(0x00), 0x49);
  assert.equal(b.read(0x01), 0x00);
  assert.equal(b.read(0x5f), 0xb6);
  assert.equal(b.read(0x07), 90);
  assert.equal(b.state().unmodeled, 0);
});

test('reading Motion freezes the deltas and starts a new accumulation', async () => {
  const b = await flow();
  assert.deepEqual(b.motion(), [0, 0, 0]);
  b.set({ dx: -300, dy: 25 });
  assert.equal(b.state().motion, true);
  assert.equal(b.read(0x02), 0x80);
  b.set({ dx: 7 });
  assert.equal(s16(b.read(0x03) | (b.read(0x04) << 8)), -300, 'frozen when Motion was read');
  assert.deepEqual(b.motion(), [0x80, 7, 0]);
  assert.deepEqual(b.motion(), [0, 0, 0], 'nothing moved since the last report');
});

test('motion can be asserted without counts, and writing Motion clears the data', async () => {
  const b = await flow({ motion: true });
  assert.deepEqual(b.motion(), [0x80, 0, 0]);
  b.set({ dx: 5 });
  b.write(0x02, 0x00);
  assert.deepEqual(b.motion(), [0, 0, 0]);
});

test('MOTION is low while a report waits; NRESET low silences the chip (V1.40 p.2)', async () => {
  const b = await world([{ id: 'd', type: 'pmw3901', pins: { mosi: 'M', sck: 'S', cs: 'C', miso: 'I', mot: 'N', rst: 'R' }, dx: 4 }]);
  const level = () => b.level('N');
  assert.equal(level(), 1, 'no valid motion yet');
  b.advance(49 * MS);
  assert.equal(level(), 1);
  b.advance(1 * MS);
  assert.equal(level(), 0, 'valid motion 50 ms after reset (p.5)');
  b.txn([0x02, 0], 3);
  assert.equal(level(), 1);
  b.drive('R', 0);
  assert.equal(b.txn([0x00, 0], 3)[1], 0xff, 'MISO is not driven');
  b.drive('R', 1);
  assert.equal(b.txn([0x00, 0], 3)[1], 0x49);
  assert.equal(b.state().resets, 1);
});

test('0xB6 to Shutdown leaves only Power_Up_Reset reachable (PAW3335 pp.23, 40)', async () => {
  const b = await flow();
  b.write(0x3b, 0xb6);
  assert.equal(b.state().poweredDown, true);
  assert.notEqual(b.read(0x00), 0x49);
  b.write(0x3a, 0x5a);
  assert.equal(b.state().poweredDown, false);
  assert.equal(b.read(0x00), 0x49);
  assert.equal(b.state().resets, 1);
});

test('the motion burst is refused: no public PMW3901 document gives its byte order', async () => {
  const b = await flow({ dx: 9 });
  b.txn([0x16, ...new Array(12).fill(0)], 3);
  assert.equal(b.state().bursts, 1);
  assert.equal(b.state().unmodeled, 1);
  assert.match(b.events.find((e) => e.kind === 'unmodeled').data.reason, /burst/);
  assert.deepEqual(b.motion(), [0x80, 9, 0], 'the refused burst consumed nothing');
});

test('the published performance table is accepted, other unknown registers are reported', async () => {
  const b = await flow();
  for (const [reg, value] of [[0x7f, 0x00], [0x61, 0xad], [0x7f, 0x03], [0x40, 0x00], [0x5f, 0x34]]) b.write(reg, value);
  assert.equal(b.state().unmodeled, 0);
  assert.equal(b.state().writes, 5);
  b.write(0x70, 0x01);
  b.read(0x0b);
  assert.equal(b.state().unmodeled, 2);
});

test('bit-banged SPI in mode 3 reads the same registers', async () => {
  const b = await flow();
  b.drive('S', 1);
  b.drive('C', 0);
  const shift = (byte) => {
    let back = 0;
    for (let i = 7; i >= 0; i--) { b.drive('S', 0); b.drive('M', (byte >> i) & 1); b.drive('S', 1); back = (back << 1) | (b.level('I') === 1 ? 1 : 0); }
    return back;
  };
  shift(0x00);
  assert.equal(shift(0x00), 0x49);
  b.drive('C', 1);
});
