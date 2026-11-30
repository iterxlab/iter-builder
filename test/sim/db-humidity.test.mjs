/**
 * [INPUT]: 依赖 test/sim/described-harness 的手动时钟外设世界与 devices/described 的描述文件；不需要固件、工具链与网络。
 * [OUTPUT]: 离线回归（scripts/descriptor-pipeline 第 4 步）：温湿度族描述文件（SHTC3…）的地址、ID、命令、测量时序、换算与 CRC、睡眠/唤醒与 unmodeled。
 * [POS]: test/sim 的描述文件批量证据，npm test 必跑；预期值按数据手册公式与例题（SHTC3 图 7 的数值例子、表 16 的 CRC 例子）独立算出。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileDescriptor } from '../../src/sim/devices/described/engine.mjs';
import { DESCRIPTORS } from '../../src/sim/devices/described/index.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { one } from './described-harness.mjs';

const catalog = describeDevices();
/* CRC-8：多项式 0x31、初值 0xFF（SHTC3 表 16） */
function crc8(bytes, init = 0xff) {
  let crc = init;
  for (const b of bytes) { crc ^= b; for (let i = 0; i < 8; i++) crc = crc & 0x80 ? ((crc << 1) ^ 0x31) & 0xff : (crc << 1) & 0xff; }
  return crc;
}
const word = (v) => [v >> 8, v & 0xff, crc8([v >> 8, v & 0xff])];
const cmd = (c) => [c >> 8, c & 0xff];

/* ================================ SHTC3（Datasheet Version 4） ================================ */
/* 5.11 节：RH = 100 × SRH / 2^16，T = −45 + 175 × ST / 2^16 */
const SRH = (h) => Math.round((h / 100) * 65536);
const ST = (t) => Math.round(((t + 45) / 175) * 65536);
const SHT = 0x70;

test('shtc3: CRC examples of Table 16; catalog chip; ID 0xEFC8 has the SHTC3 product code bits (Table 15)', async () => {
  assert.equal(crc8([0x00]), 0xac);
  assert.equal(crc8([0xbe, 0xef]), 0x92);
  assert.deepEqual(compileDescriptor(DESCRIPTORS.shtc3).problems, []);
  assert.deepEqual(catalog.find((d) => d.type === 'shtc3').chips, ['SHTC3']);
  const s = await one('shtc3', { idInfo: 0xffff });
  s.advance(180);
  assert.ok(s.write(SHT, cmd(0xefc8)));
  const id = s.read(SHT, 3);
  assert.equal(((id[0] << 8) | id[1]) & 0x083f, 0x0807);
  assert.deepEqual(id, word(0xffc7), 'unspecified bits come from idInfo; product code bits are fixed');
  assert.equal(s.read(0x71, 1), null);
});

test('shtc3: Figure 7 example bytes — 0x5C24 (stretch, RH first) returns A1 33 1C 64 8B C7', async () => {
  const s = await one('shtc3', { humidity: (100 * 0xa133) / 65536, temperature: -45 + (175 * 0x648b) / 65536 });
  s.advance(180);
  assert.ok(s.write(SHT, cmd(0x5c24)));
  s.advance(100);
  /* 时钟延展：读头应答，测量当场完成 */
  assert.deepEqual(s.read(SHT, 6), [0xa1, 0x33, 0x1c, 0x64, 0x8b, 0xc7]);
  assert.equal(s.read(SHT, 6), null, 'the result is read once');
});

test('shtc3: no-stretch normal mode NACKs every header for tMEAS 10.8 ms, then T first; low power 0.7 ms (Table 5)', async () => {
  const s = await one('shtc3', { temperature: 23.45, humidity: 41.2 });
  s.advance(179);
  assert.ok(s.write(SHT, cmd(0x7866)));
  assert.equal(s.state().ignored, 1, 'commands before tPU are dropped');
  s.advance(1);
  assert.ok(s.write(SHT, cmd(0x7866)));
  s.advance(10_799);
  assert.equal(s.read(SHT, 6), null);
  assert.equal(s.write(SHT, cmd(0xefc8)), false, 'write header NACK while measuring');
  s.advance(1);
  assert.deepEqual(s.read(SHT, 6), [...word(ST(23.45)), ...word(SRH(41.2))]);
  assert.ok(s.write(SHT, cmd(0x401a)));
  s.advance(699);
  assert.equal(s.read(SHT, 6), null);
  s.advance(1);
  assert.deepEqual(s.read(SHT, 6), [...word(SRH(41.2)), ...word(ST(23.45))], 'low power, RH first');
  s.send({ device: 'd', action: 'set', temperature: -40, humidity: 100 });
  s.write(SHT, cmd(0x7866)); s.advance(10_800);
  assert.deepEqual(s.read(SHT, 6), [...word(ST(-40)), ...word(65535)], '100 %RH saturates at 0xFFFF');
});

test('shtc3: sleep — only wakeup is executed (others unmodeled), wakeup takes 180 µs; soft reset takes tSR 180 µs', async () => {
  const s = await one('shtc3');
  s.advance(180);
  assert.ok(s.write(SHT, cmd(0xb098)));
  assert.ok(s.write(SHT, cmd(0x7866)));
  s.advance(20_000);
  assert.equal(s.read(SHT, 6), null, 'no measurement while asleep');
  assert.equal(s.state().unmodeled, 1);
  assert.ok(s.write(SHT, cmd(0x3517)));
  assert.equal(s.state().sleeping, false);
  s.advance(179);
  s.write(SHT, cmd(0xefc8));
  assert.equal(s.read(SHT, 3), null, 'command inside the wakeup time is dropped');
  s.advance(1);
  s.write(SHT, cmd(0xefc8));
  assert.deepEqual(s.read(SHT, 3), word(0x0807));
  assert.ok(s.write(SHT, cmd(0x805d)));
  s.advance(179);
  s.write(SHT, cmd(0xefc8));
  assert.equal(s.read(SHT, 3), null);
  s.advance(1);
  s.write(SHT, cmd(0xefc8));
  assert.deepEqual(s.read(SHT, 3), word(0x0807));
  s.write(SHT, cmd(0x1234));
  assert.equal(s.state().unmodeled, 2, 'a code outside Table 11–14 is unmodeled');
});
