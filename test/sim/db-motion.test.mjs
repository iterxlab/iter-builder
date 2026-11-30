/**
 * [INPUT]: 依赖 test/sim/described-harness 的手动时钟外设世界与 devices/described 的描述文件；不需要固件、工具链与网络。
 * [OUTPUT]: 离线回归（scripts/descriptor-pipeline 第 4 步）：运动族描述文件（MMA8451Q / MMA8452Q）的地址、WHO_AM_I 与缺省值、14/12 位左对齐补码换算与钳位、
 *           Ton1 与 ODR 时序、STATUS 置位/清除、F_READ 与 06h → 00h 自增、LSB 锁存、STANDBY 写门控、RST 引导、INT 脚、unmodeled 计数。
 * [POS]: test/sim 的描述文件批量证据，npm test 必跑；预期值按两份 Rev. 8.1 数据手册的灵敏度表、寄存器表与 STATUS 说明独立算出，不从模型输出回填。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileDescriptor } from '../../src/sim/devices/described/engine.mjs';
import { DESCRIPTORS } from '../../src/sim/devices/described/index.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { one, world } from './described-harness.mjs';

const catalog = describeDevices();
const A = 0x1d;
/* 码值：round(g × counts/g) 钳进量程，补码左对齐（8451：14 位 << 2；8452：12 位 << 4） */
const code = (g, cpg, bits) => { const half = 2 ** (bits - 1); const c = Math.max(-half, Math.min(half - 1, Math.round(g * cpg))); return ((c < 0 ? c + 2 ** bits : c) << (16 - bits)) & 0xffff; };
const pair = (v) => [v >> 8, v & 0xff];
const boot = (s) => s.advance(350);
const activate = (s, ctrl1 = 0x01) => s.write(A, [0x2a, ctrl1]);

test('mma8451: catalog chips, addresses, WHO_AM_I 0x1A / 0x2A, defaults of Table 12; NACK during the 350 µs boot', async () => {
  for (const t of ['mma8451', 'mma8452']) assert.deepEqual(compileDescriptor(DESCRIPTORS[t]).problems, []);
  assert.deepEqual(catalog.find((d) => d.type === 'mma8451').chips, ['MMA8451Q', 'MMA8451']);
  assert.deepEqual(catalog.find((d) => d.type === 'mma8452').chips, ['MMA8452Q', 'MMA8452']);
  const s = await one('mma8451');
  assert.equal(s.readReg(A, 0x0d, 1), null, 'I2C not ready before Tbt');
  boot(s);
  assert.deepEqual(s.readReg(A, 0x0d, 1), [0x1a]);
  assert.deepEqual(s.readReg(A, 0x11, 4), [0x80, 0x00, 0x44, 0x84], 'PL_CFG, PL_COUNT, PL_BF_ZCOMP, P_L_THS');
  assert.deepEqual(s.readReg(A, 0x2a, 5), [0, 0, 0, 0, 0]);
  assert.deepEqual(s.readReg(A, 0x07, 2), [0, 0], 'reserved 0x07–0x08 read 0x00');
  assert.deepEqual(s.readReg(A, 0x0b, 1), [0], 'SYSMOD STANDBY');
  const t = await one('mma8452', { address: '0x1c' });
  boot(t);
  assert.deepEqual(t.readReg(0x1c, 0x0d, 1), [0x2a]);
  assert.equal(t.read(A, 1), null);
});

test('mma8451: first sample at Ton1 = 2/ODR + 1 ms, then every ODR period; 14-bit codes at ±2/4/8 g with clamping and offsets', async () => {
  const s = await one('mma8451', { x: 0.5, y: -0.25, z: 1 });
  boot(s);
  assert.ok(s.write(A, [0x2a, 0x19]), 'DR = 011 (100 Hz, 10 ms), ACTIVE');
  s.advance(20_999);
  assert.deepEqual(s.readReg(A, 0x00, 1), [0x00]);
  s.advance(1);
  assert.deepEqual(s.readReg(A, 0x00, 7), [0x0f, ...pair(code(0.5, 4096, 14)), ...pair(code(-0.25, 4096, 14)), ...pair(code(1, 4096, 14))]);
  assert.deepEqual(s.readReg(A, 0x0b, 1), [1], 'SYSMOD WAKE');
  /* ACTIVE 时改量程无效（注 4）；回 STANDBY 改 8 g，再 ACTIVE */
  assert.ok(s.write(A, [0x0e, 0x02]));
  assert.deepEqual(s.readReg(A, 0x0e, 1), [0]);
  assert.equal(s.state().ignored, 1);
  s.write(A, [0x2a, 0x18]);
  s.write(A, [0x0e, 0x02]);
  s.write(A, [0x2f, 0xce]); // OFF_X = −50 × 2 mg = −0.1 g
  s.send({ device: 'd', action: 'set', x: 9.5, y: -2.3 });
  s.write(A, [0x2a, 0x19]);
  s.advance(21_000);
  assert.deepEqual(s.readReg(A, 0x01, 4), [...pair(code(8191 / 1024, 1024, 14)), ...pair(code(-2.3, 1024, 14))], 'X clamps at +8 g − 1 LSB');
  s.write(A, [0x2a, 0x18]);
  s.send({ device: 'd', action: 'set', x: 3.0 });
  s.write(A, [0x2a, 0x19]);
  s.advance(21_000);
  assert.deepEqual(s.readReg(A, 0x01, 2), pair(code(2.9, 1024, 14)), 'offset 2 mg/LSB added');
  /* LNOISE：±4 g */
  s.write(A, [0x2a, 0x18]); s.write(A, [0x2f, 0x00]);
  s.send({ device: 'd', action: 'set', x: 6 });
  s.write(A, [0x2a, 0x1d]);
  s.advance(21_000);
  assert.deepEqual(s.readReg(A, 0x01, 2), pair(code(4, 1024, 14)));
});

test('mma8452: 12-bit codes at 1024/512/256 counts/g, data left-justified in bits 15..4', async () => {
  const s = await one('mma8452', { x: -1.5, y: 0.123, z: 0.98 });
  boot(s);
  s.write(A, [0x0e, 0x01]);
  activate(s);
  s.advance(3_500); // 800 Hz: 2 × 1.25 ms + 1 ms
  assert.deepEqual(s.readReg(A, 0x01, 6), [...pair(code(-1.5, 512, 12)), ...pair(code(0.123, 512, 12)), ...pair(code(0.98, 512, 12))]);
});

test('mma8451: STATUS — xOW/ZYXOW on unread samples; MSB reads clear xDR/xOW, all three clear ZYXDR/ZYXOW; F_READ skips LSBs; 06h wraps to 00h; random LSB is unmodeled', async () => {
  const s = await one('mma8451', { x: 0.1, y: 0.2, z: 0.3 });
  boot(s);
  activate(s);
  s.advance(3_500 + 1_250);
  assert.deepEqual(s.readReg(A, 0x00, 1), [0xff], 'second sample overwrote the first');
  s.readReg(A, 0x01, 2);
  assert.deepEqual(s.readReg(A, 0x00, 1), [0xee], 'X cleared');
  s.readReg(A, 0x03, 1); s.readReg(A, 0x05, 1);
  assert.deepEqual(s.readReg(A, 0x00, 1), [0x00]);
  /* 06h → 00h：从 0x05 读 3 个字节得到 Z_MSB、Z_LSB、STATUS */
  s.advance(1_250);
  const z = code(0.3, 4096, 14);
  assert.deepEqual(s.readReg(A, 0x05, 3), [...pair(z), 0x0b]);
  /* F_READ：01h → 03h → 05h → 00h */
  s.write(A, [0x2a, 0x00]); s.write(A, [0x2a, 0x03]);
  s.advance(3_500);
  assert.deepEqual(s.readReg(A, 0x01, 4), [code(0.1, 4096, 14) >> 8, code(0.2, 4096, 14) >> 8, z >> 8, 0x00]);
  assert.equal(s.state().unmodeled, 0);
  s.readReg(A, 0x04, 1);
  assert.equal(s.state().unmodeled, 1, 'LSB without its MSB');
});

test('mma8451: RST reboots (RST reads 1 for Tbt, then 0, registers back to defaults); SRC_DRDY with INT_EN_DRDY clears on X/Y/Z reads', async () => {
  const s = await world([{ id: 'd', type: 'mma8451', pins: { sda: 'SDA', scl: 'SCL', int1: 'I1', int2: 'I2' } }]);
  boot(s);
  s.write(A, [0x0e, 0x02]);
  assert.ok(s.write(A, [0x2b, 0x40]));
  assert.deepEqual(s.readReg(A, 0x2b, 1), [0x40]);
  s.advance(350);
  assert.deepEqual(s.readReg(A, 0x2b, 1), [0x00]);
  assert.deepEqual(s.readReg(A, 0x0e, 1), [0x00]);
  s.write(A, [0x2d, 0x01]); s.write(A, [0x2e, 0x01]);
  activate(s);
  s.advance(3_500);
  assert.deepEqual(s.readReg(A, 0x0c, 1), [0x01], 'SRC_DRDY');
  s.readReg(A, 0x01, 6);
  assert.deepEqual(s.readReg(A, 0x0c, 1), [0x00], 'cleared by reading X, Y, Z');
  assert.equal(s.state().unmodeled, 0);
});

test('mma8451: functions the library can enable but the model does not implement are counted unmodeled', async () => {
  const s = await one('mma8451');
  boot(s);
  s.write(A, [0x11, 0x40]); // PL_EN（Adafruit begin()）
  s.write(A, [0x21, 0x70]); // 单击 Z（SparkFun begin()）
  s.write(A, [0x09, 0x80]); // FIFO
  s.write(A, [0x0e, 0x10]); // HPF_OUT
  s.write(A, [0x0e, 0x03]); // 保留量程
  s.write(A, [0x2b, 0x04]); // SLPE
  assert.equal(s.state().unmodeled, 6);
  assert.deepEqual(s.readReg(A, 0x0e, 1), [0x10], 'FS = 11 is not stored');
});

/* ---------------- BMA400（BST-BMA400-DS000-14 Rev 2.3） ---------------- */
test('bma400: chips, CHIPID 0x90, ACC_CONFIG1 resets to 0x49, sleep after power-up, normal mode at ODR, 12-bit codes per range, drdy cleared by a data read', async () => {
  const { DESCRIPTORS: D } = await import('../../src/sim/devices/described/index.mjs');
  const { compileDescriptor: compile } = await import('../../src/sim/devices/described/engine.mjs');
  const { one: oneDev } = await import('./described-harness.mjs');
  assert.deepEqual(D.bma400.chips, ['BMA400']);
  assert.deepEqual(compile(D.bma400).problems, []);
  const B = 0x14;
  const s = await oneDev('bma400', { x: 0.5, y: -1.25, z: 1 });
  assert.deepEqual(s.readReg(B, 0x00, 1), [0x90]);
  assert.deepEqual(s.readReg(B, 0x1a, 1), [0x49]);
  assert.deepEqual(s.readReg(B, 0x03, 1), [0x10], 'sleep, cmd_rdy');
  s.write(B, [0x19, 0x02]);
  s.advance(4_999);
  assert.equal(s.readReg(B, 0x03, 1)[0] & 0x80, 0);
  s.advance(1);
  assert.deepEqual(s.readReg(B, 0x03, 1), [0x80 | 0x10 | 0x04], 'drdy, normal mode (200 Hz ODR from the reset value)');
  const b = s.readReg(B, 0x04, 6);
  const v = (l, h) => { const r = l + 256 * (h & 0x0f); return r > 2047 ? r - 4096 : r; };
  assert.deepEqual([v(b[0], b[1]), v(b[2], b[3]), v(b[4], b[5])], [256, -640, 512], '+-4 g: 512 LSB/g');
  assert.equal(s.readReg(B, 0x03, 1)[0] & 0x80, 0, 'data read cleared drdy');
  s.write(B, [0x1a, 0x08]); // +-2 g, 100 Hz
  s.advance(10_000);
  const c = s.readReg(B, 0x04, 6);
  assert.deepEqual([v(c[0], c[1]), v(c[2], c[3]), v(c[4], c[5])], [512, -1280, 1024]);
});

test('bma400: low power mode converts at a fixed 25 Hz, soft reset restores defaults, sensor time ticks at 312.5 us, FIFO command unmodeled', async () => {
  const { one: oneDev } = await import('./described-harness.mjs');
  const B = 0x14;
  const s = await oneDev('bma400');
  s.write(B, [0x19, 0x01]);
  s.advance(39_000);
  assert.equal(s.readReg(B, 0x03, 1)[0] & 0x80, 0);
  s.advance(1_000);
  assert.equal(s.readReg(B, 0x03, 1)[0], 0x80 | 0x10 | 0x02);
  const t = s.readReg(B, 0x0a, 3);
  assert.equal(t[0] | (t[1] << 8) | (t[2] << 16), Math.floor(40_000 / 312.5));
  s.write(B, [0x1a, 0xc8]); s.write(B, [0x7e, 0xb6]);
  assert.deepEqual(s.readReg(B, 0x19, 2), [0x00, 0x49]);
  assert.deepEqual(s.readReg(B, 0x7e, 1), [0]);
  s.write(B, [0x7e, 0xb0]);
  assert.equal(s.state().unmodeled, 1);
});
