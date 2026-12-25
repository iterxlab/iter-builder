/**
 * [INPUT]: 依赖 ./described-harness；不需要固件、工具链与网络。
 * [OUTPUT]: tf-luna（I2C 模式）离线回归。期望值取自 Benewake《TF-Luna Product Manual》SJ-PM-TF-Luna A05（2020-07-23）：
 *           p.13 地址与读写时序；p.15 连续模式 500/n Hz、触发模式；p.16 信号弱时输出 dummy_dist（默认 0，门限默认 100）；
 *           p.13 设置立即生效、不存就在重启后丢失；pp.34–35 寄存器表与初值。
 * [POS]: test/sim 的外设模型证据，npm test 必跑。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { le16, one, u16 } from './described-harness.mjs';

const MS = 1000;
const A = 0x10;
const word = ([low, high]) => low | (high << 8);
const luna = (extra) => one('tf-luna', extra);
const set = (b, values) => b.send({ device: 'd', action: 'set', ...values });

test('continuous mode updates distance, amplitude and temperature 100 times a second (pp.15, 34)', async () => {
  const b = await luna({ distance: 321, strength: 1234, temperature: -5.25 });
  b.advance(10 * MS);
  assert.deepEqual(b.readReg(A, 0x00, 6), [...le16(321), ...le16(1234), ...le16(u16(-525))]);
  set(b, { distance: 50 });
  assert.equal(word(b.readReg(A, 0x00, 2)), 321, 'old result until the next measurement');
  b.advance(10 * MS);
  assert.equal(word(b.readReg(A, 0x00, 2)), 50);
  assert.equal(b.state().measurements, 2);
  assert.equal(b.state().fps, 100);
  /* p.13：写寄存器地址后 STOP 再读也可以 */
  b.write(A, [0x02]);
  assert.equal(word(b.read(A, 2)), 1234);
});

test('initial register values and the signature (pp.34-35)', async () => {
  const b = await luna();
  assert.deepEqual(b.readReg(A, 0x22, 2), [0x10, 0x00]);
  assert.deepEqual(b.readReg(A, 0x25, 4), [0x01, 0x64, 0x00, 0x00]);
  assert.deepEqual(b.readReg(A, 0x2a, 8), [0x64, 0x00, 0x00, 0x00, 0x00, 0x00, 0x20, 0x03]);
  assert.equal(Buffer.from(b.readReg(A, 0x3c, 4)).toString('latin1'), 'LUNA');
  assert.equal(b.state().unmodeled, 0);
  /* 型号自己的版本号与序列号手册没给值 */
  b.readReg(A, 0x0a, 3);
  assert.equal(b.state().unmodeled, 1);
});

test('trigger mode measures once per TRIG_ONE_SHOT (pp.15, 35)', async () => {
  const b = await luna({ distance: 200 });
  b.write(A, [0x24, 0x01]);
  assert.equal(b.state().ignored, 1, 'the one-shot register works only in trigger mode');
  b.write(A, [0x23, 0x01]);
  assert.equal(b.state().triggerMode, true);
  assert.equal(b.state().fps, null);
  const before = b.state().measurements;
  b.advance(500 * MS);
  assert.equal(b.state().measurements, before);
  set(b, { distance: 77 });
  b.write(A, [0x24, 0x01]);
  b.advance(2 * MS);
  assert.equal(word(b.readReg(A, 0x00, 2)), 77);
  assert.equal(b.state().measurements, before + 1);
});

test('ENABLE 0 stops ranging, 1 starts it again (p.35)', async () => {
  const b = await luna();
  b.write(A, [0x25, 0x00]);
  b.advance(100 * MS);
  assert.equal(b.state().measurements, 0);
  assert.equal(b.state().enabled, false);
  b.write(A, [0x25, 0x01]);
  b.advance(100 * MS);
  assert.equal(b.state().measurements, 10);
});

test('the output rate must be 500/n Hz up to 250 (p.15)', async () => {
  const b = await luna();
  b.write(A, [0x26, ...le16(250)]);
  b.advance(100 * MS);
  assert.equal(b.state().measurements, 25);
  b.write(A, [0x26, ...le16(300)]);
  assert.equal(b.state().unmodeled, 1);
  assert.equal(b.state().fps, 250, 'an undocumented rate does not change the running one');
});

test('a weak signal reports the dummy distance (p.16)', async () => {
  const b = await luna({ distance: 300, strength: 99 });
  b.advance(10 * MS);
  assert.equal(word(b.readReg(A, 0x00, 2)), 0);
  b.write(A, [0x2c, ...le16(900)]);
  b.advance(10 * MS);
  assert.equal(b.state().rawDistance, 900);
  b.write(A, [0x2a, ...le16(50)]);
  b.advance(10 * MS);
  assert.equal(b.state().rawDistance, 300);
});

test('settings act at once, survive a restart only when saved, and can be restored (pp.13, 34-35)', async () => {
  const b = await luna();
  b.write(A, [0x22, 0x20]);
  assert.equal(b.read(A, 1), null);
  assert.deepEqual(b.readReg(0x20, 0x22, 1), [0x20]);
  b.write(0x20, [0x21, 0x02]);
  assert.deepEqual(b.readReg(A, 0x22, 1), [0x10], 'not saved: the reboot brings the old address back');
  b.write(A, [0x22, 0x20]);
  b.write(0x20, [0x20, 0x01]);
  b.send({ device: 'd', power: false });
  b.send({ device: 'd', power: true });
  assert.deepEqual(b.readReg(0x20, 0x22, 1), [0x20]);
  b.write(0x20, [0x29, 0x01]);
  assert.deepEqual(b.readReg(A, 0x22, 1), [0x10]);
});

test('low power modes, distance limits and undocumented registers are reported', async () => {
  const b = await luna();
  b.write(A, [0x28, 0x01]);
  b.write(A, [0x1f, 0x01]);
  b.write(A, [0x30, ...le16(500)]);
  b.write(A, [0x32, 0x01]);
  b.write(A, [0x22, 0x7f]);
  assert.deepEqual(b.events.filter((e) => e.kind === 'unmodeled').map((e) => e.data.register), [0x28, 0x1f, 0x30, 0x32, 0x22]);
  assert.equal(b.state().unmodeled, 5);
  assert.deepEqual(b.readReg(A, 0x22, 1), [0x10]);
});
