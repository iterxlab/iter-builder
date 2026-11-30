/**
 * [INPUT]: 依赖 test/sim/described-harness 的手动时钟外设世界与 devices/described 的描述文件；不需要固件、工具链与网络。
 * [OUTPUT]: 离线回归（scripts/descriptor-pipeline 第 4 步）：电源族描述文件（MAX17043/MAX17044 电量计…）的地址、复位值、换算、转换时序、报警、睡眠、快速启动、复位与 unmodeled。
 * [POS]: test/sim 的描述文件批量证据，npm test 必跑；预期值按数据手册（19-4811 Rev 7 图 3–5、ALERT Interrupt 节）独立算出。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileDescriptor } from '../../src/sim/devices/described/engine.mjs';
import { DESCRIPTORS } from '../../src/sim/devices/described/index.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { be16, one, world } from './described-harness.mjs';

const catalog = describeDevices();
const FG = 0x36;
/* 图 3：12 位放在 bit15..4；图 4：高字节 %、低字节 1/256 % */
const vcell = (v, lsbMv) => Math.round(v / (lsbMv / 1000)) << 4;
const soc = (p) => Math.round(p * 256);

test('max17043: catalog chips, fixed address 0x36, CONFIG default 971Ch; VCELL after the first 125 ms average', async () => {
  for (const t of ['max17043', 'max17044']) assert.deepEqual(compileDescriptor(DESCRIPTORS[t]).problems, []);
  assert.deepEqual(catalog.find((d) => d.type === 'max17043').chips, ['MAX17043']);
  assert.deepEqual(catalog.find((d) => d.type === 'max17044').chips, ['MAX17044']);
  const s = await one('max17043', { cell: 3.7, soc: 64.5 });
  assert.deepEqual(s.readReg(FG, 0x0c, 2), be16(0x971c));
  s.readReg(FG, 0x02, 2);
  assert.equal(s.state().unmodeled, 1, 'VCELL before its first conversion has no datasheet value');
  s.advance(125_000);
  assert.deepEqual(s.readReg(FG, 0x02, 2), be16(vcell(3.7, 1.25)), '3.7 V → 2960 × 16');
  s.advance(125_000);
  assert.deepEqual(s.readReg(FG, 0x04, 2), be16(soc(64.5)), 'first SOC at 250 ms');
  assert.equal(s.read(0x37, 1), null);
});

test('max17043: VCELL averages each 500 ms period; SOC clamps; MAX17044 uses 2.50 mV/LSB', async () => {
  const s = await one('max17043', { cell: 4.0, soc: 100 });
  s.advance(125_000);
  s.advance(250_000);
  s.send({ device: 'd', action: 'set', cell: 3.0 });
  s.advance(250_000);
  assert.deepEqual(s.readReg(FG, 0x02, 2), be16(vcell(3.5, 1.25)), 'half the period at 4.0 V, half at 3.0 V');
  assert.deepEqual(s.readReg(FG, 0x04, 2), be16(soc(100)), '100 % = 0x6400');
  const d = await one('max17044', { cell: 7.4 });
  d.advance(125_000);
  assert.deepEqual(d.readReg(FG, 0x02, 2), be16(vcell(7.4, 2.5)));
});

test('max17043: ALRT sets when SOC falls below 32 − ATHD %, drives ALRT low until software clears it, re-arms above the threshold', async () => {
  const s = await world([{ id: 'd', type: 'max17043', pins: { sda: 'SDA', scl: 'SCL', alrt: 'A' }, soc: 3 }]);
  s.advance(250_000);
  assert.equal(s.state().alert, true, 'first SOC below the 4 % default threshold');
  assert.deepEqual(s.readReg(FG, 0x0c, 2), be16(0x971c | 0x20));
  /* 软件清 ALRT（写 1 到 ALRT 不生效；X 位不可写） */
  assert.ok(s.write(FG, [0x0c, 0x97, 0x7c]));
  assert.deepEqual(s.readReg(FG, 0x0c, 2), be16(0x971c | 0x20), 'writing 1 does not clear; X stays 0');
  assert.ok(s.write(FG, [0x0c, 0x97, 0x1c]));
  s.advance(1_000_000);
  assert.equal(s.state().alert, false, 'still below the threshold: no new alert');
  s.send({ device: 'd', action: 'set', soc: 10 });
  s.advance(500_000);
  /* ATHD = 10110b → 32 − 22 = 10 %：SOC 10 % 不在阈值以下，武装；再跌到 9.5 % 报警 */
  assert.ok(s.write(FG, [0x0c, 0x97, 0x16]));
  s.advance(500_000);
  s.send({ device: 'd', action: 'set', soc: 9.5 });
  s.advance(500_000);
  assert.equal(s.state().alert, true);
});

test('max17043: SLEEP halts conversions, VCELL needs 500 ms after waking; quick-start and POR restart like power-up; reserved values unmodeled', async () => {
  const s = await one('max17043', { cell: 3.7 });
  s.advance(125_000);
  assert.ok(s.write(FG, [0x0c, 0x97, 0x9c]));
  s.send({ device: 'd', action: 'set', cell: 4.1 });
  s.advance(2_000_000);
  assert.deepEqual(s.readReg(FG, 0x02, 2), be16(vcell(3.7, 1.25)), 'no conversion while asleep');
  assert.ok(s.write(FG, [0x0c, 0x97, 0x1c]));
  s.advance(499_999);
  assert.deepEqual(s.readReg(FG, 0x02, 2), be16(vcell(3.7, 1.25)));
  s.advance(1);
  assert.deepEqual(s.readReg(FG, 0x02, 2), be16(vcell(4.1, 1.25)));
  assert.ok(s.write(FG, [0x06, 0x40, 0x00]));
  s.advance(125_000);
  assert.deepEqual(s.readReg(FG, 0x02, 2), be16(vcell(4.1, 1.25)), 'quick-start: first average after 125 ms');
  assert.ok(s.write(FG, [0x0c, 0x12, 0x1f]));
  assert.ok(s.write(FG, [0xfe, 0x00, 0x54]));
  assert.deepEqual(s.readReg(FG, 0x0c, 2), be16(0x971c), 'POR restores CONFIG');
  const before = s.state().unmodeled;
  s.write(FG, [0x06, 0x12, 0x34]);
  s.write(FG, [0xfe, 0x00, 0x01]);
  s.readReg(FG, 0x08, 2);
  assert.equal(s.state().unmodeled - before, 3, 'reserved MODE, reserved COMMAND and VERSION');
  s.write(FG, [0x0c, 0x55]);
  assert.deepEqual(s.readReg(FG, 0x0c, 2), be16(0x971c), 'a write with one byte is ignored');
});

test('max17044: same register map, 2.50 mV/LSB over 0..10 V (Figure 3)', async () => {
  const s = await one('max17044', { cell: 8.4, soc: 33.3 });
  s.advance(250_000);
  assert.deepEqual(s.readReg(FG, 0x02, 2), be16(vcell(8.4, 2.5)));
  assert.deepEqual(s.readReg(FG, 0x04, 2), be16(soc(33.3)));
  s.send({ device: 'd', action: 'set', cell: 10 });
  s.advance(1_000_000); // the window ending at 1125 ms is the first one entirely at 10 V
  assert.deepEqual(s.readReg(FG, 0x02, 2), be16(4000 << 4), 'full scale 10.00 V = 4000 × 2.50 mV');
});
