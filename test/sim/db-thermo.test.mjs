/**
 * [INPUT]: 依赖 test/sim/described-harness 的手动时钟外设世界与 devices/described 的描述文件；不需要固件、工具链与网络。
 * [OUTPUT]: 离线回归（scripts/descriptor-pipeline 第 4 步）：逐芯片的地址、ID 与复位值、物理量 → 原始码的换算（按规格书公式独立计算）、测量时序、可写位与锁、
 *           手册外访问计 unmodeled；每颗芯片一组，组名是设备类型。
 * [POS]: test/sim 的描述文件批量证据，npm test 必跑；预期值按各自数据手册的公式、表格与例题独立算出，不从模型输出回填。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileDescriptor } from '../../src/sim/devices/described/engine.mjs';
import { DESCRIPTORS } from '../../src/sim/devices/described/index.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { be16, one } from './described-harness.mjs';

const catalog = describeDevices();
const entry = (type) => catalog.find((d) => d.type === type);

/* ================================ MCP9808（DS20005095B） ================================ */
/* 寄存器 5-4：13 位补码、0.0625 °C/LSB，按分辨率（寄存器 5-7）量化 */
const mcp9808Code = (t, step = 0.0625) => { const c = Math.round(t / step) * (step / 0.0625); return c < 0 ? c + 8192 : c; };
const MCP = 0x18;

test('mcp9808: catalog lists the chip, addresses 0x18..0x1F; ID and power-on defaults follow Table 5-3', async () => {
  assert.deepEqual(compileDescriptor(DESCRIPTORS.mcp9808).problems, []);
  assert.deepEqual(entry('mcp9808').chips, ['MCP9808']);
  const s = await one('mcp9808', { temperature: 25.3 });
  assert.deepEqual(s.readReg(MCP, 0x06, 2), be16(0x0054));
  assert.deepEqual(s.readReg(MCP, 0x07, 2), be16(0x0400));
  assert.deepEqual(s.readReg(MCP, 0x08, 1), [0x03]);
  for (const reg of [0x01, 0x02, 0x03, 0x04]) assert.deepEqual(s.readReg(MCP, reg, 2), [0, 0], `register ${reg}`);
  assert.deepEqual(s.readReg(MCP, 0x05, 2), [0, 0], 'TA reads 0x0000 until the first conversion');
  assert.equal(s.read(0x19, 2), null, 'only the configured address answers');
  const t = await one('mcp9808', { address: '0x1f' });
  assert.deepEqual(t.readReg(0x1f, 0x06, 2), be16(0x0054));
});

test('mcp9808: continuous conversion every tCONV (Table 5-2) at the selected resolution; the pointer is retained', async () => {
  const s = await one('mcp9808', { temperature: 25.3 });
  s.advance(249_999);
  assert.deepEqual(s.readReg(MCP, 0x05, 2), [0, 0]);
  s.advance(1);
  /* 复位后 TCRIT = TUPPER = TLOWER = 0 °C：正温度时 TA ≥ TCRIT（bit15）与 TA > TUPPER（bit14）置位，负温度时 TA < TLOWER（bit13） */
  assert.deepEqual(s.read(MCP, 2), be16(0xc000 | mcp9808Code(25.3)), '25.3 °C → 0x0195 at 0.0625 °C');
  s.send({ device: 'd', action: 'set', temperature: -10.25 });
  s.advance(250_000);
  assert.deepEqual(s.read(MCP, 2), be16(0x2000 | mcp9808Code(-10.25)), 'negative: 13-bit two\'s complement 0x1F5C');
  /* 分辨率 0.5 °C：tCONV 30 ms，从下一次转换起 */
  assert.ok(s.write(MCP, [0x08, 0x00]));
  s.send({ device: 'd', action: 'set', temperature: 25.3 });
  s.advance(250_000 + 30_000);
  assert.deepEqual(s.readReg(MCP, 0x05, 2), be16(0xc000 | mcp9808Code(25.3, 0.5)), '25.3 °C at 0.5 °C/bit reads 25.5');
  s.send({ device: 'd', action: 'set', temperature: 30.2 });
  s.advance(30_000);
  assert.deepEqual(s.read(MCP, 2), be16(0xc000 | mcp9808Code(30.2, 0.5)));
});

test('mcp9808: TA<15:13> compare against TCRIT/TUPPER/TLOWER; limits keep bits 12..2', async () => {
  const s = await one('mcp9808', { temperature: 25 });
  /* TUPPER 20 °C = 80 × 0.25 → 0x0140；TCRIT 30 °C → 0x01E0；TLOWER 26 °C → 0x01A0；写低两位与 bit15..13 不落 */
  assert.ok(s.write(MCP, [0x02, 0xe1, 0x43]));
  assert.ok(s.write(MCP, [0x04, 0x01, 0xe0]));
  assert.ok(s.write(MCP, [0x03, 0x01, 0xa0]));
  assert.deepEqual(s.readReg(MCP, 0x02, 2), be16(0x0140));
  s.advance(250_000);
  assert.deepEqual(s.readReg(MCP, 0x05, 2), be16(0x4000 | 0x2000 | mcp9808Code(25)), 'TA > TUPPER and TA < TLOWER');
  s.send({ device: 'd', action: 'set', temperature: 30 });
  s.advance(250_000);
  assert.deepEqual(s.read(MCP, 2), be16(0x8000 | 0x4000 | mcp9808Code(30)), 'TA ≥ TCRIT and TA > TUPPER');
});

test('mcp9808: SHDN stops conversions and TA holds; clearing it resumes; locks are sticky and gate writes (Register 5-2)', async () => {
  const s = await one('mcp9808', { temperature: 21 });
  s.advance(250_000);
  assert.ok(s.write(MCP, [0x01, 0x01, 0x00]));
  assert.equal(s.state().shutdown, true);
  s.send({ device: 'd', action: 'set', temperature: 40 });
  s.advance(1_000_000);
  assert.deepEqual(s.readReg(MCP, 0x05, 2), be16(0xc000 | mcp9808Code(21)), 'TA holds the previous temperature in shutdown');
  assert.ok(s.write(MCP, [0x01, 0x00, 0x00]));
  s.advance(250_000);
  assert.deepEqual(s.readReg(MCP, 0x05, 2), be16(0xc000 | mcp9808Code(40)));
  /* Crit. Lock + Win. Lock：锁位清不掉，SHDN 置不上，TCRIT/TUPPER 写不进 */
  assert.ok(s.write(MCP, [0x01, 0x00, 0xc0]));
  assert.ok(s.write(MCP, [0x01, 0x01, 0x00]));
  assert.deepEqual(s.readReg(MCP, 0x01, 2), be16(0x00c0));
  assert.ok(s.write(MCP, [0x04, 0x01, 0xe0]));
  assert.ok(s.write(MCP, [0x02, 0x01, 0xe0]));
  assert.deepEqual([s.readReg(MCP, 0x04, 2), s.readReg(MCP, 0x02, 2)], [[0, 0], [0, 0]]);
  assert.equal(s.state().ignored, 2);
  assert.equal(s.state().unmodeled, 0);
});

test('mcp9808: Alert output, THYST and the RFU / reserved pointers are counted unmodeled', async () => {
  const s = await one('mcp9808');
  assert.ok(s.write(MCP, [0x01, 0x00, 0x08]));
  assert.ok(s.write(MCP, [0x01, 0x02, 0x00]));
  s.readReg(MCP, 0x00, 1);
  s.readReg(MCP, 0x09, 1);
  assert.equal(s.state().unmodeled, 4);
  assert.deepEqual(s.events.filter((e) => e.kind === 'unmodeled').map((e) => e.data.register ?? e.data.reason.split(' ')[0]), ['Alert', 'limit', 0, 9]);
});
