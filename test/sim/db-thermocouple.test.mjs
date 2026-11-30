/**
 * [INPUT]: 依赖 test/sim/described-harness 的手动时钟外设世界与 devices/described 的描述文件；不需要固件、工具链与网络。
 * [OUTPUT]: 离线回归（scripts/descriptor-pipeline 第 4 步）：热电偶转换器族（MAX31856、MCP9600）的复位值、SPI/I2C 寻址、换算（表中例子）、转换时序、范围钳位、阈值与故障位、unmodeled。
 * [POS]: test/sim 的描述文件批量证据，npm test 必跑；预期值按各自数据手册的表格与公式独立写出（MAX31856 表 2/3 的码例、MCP9600 寄存器 5-x 的格式），不从模型输出回填。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileDescriptor } from '../../src/sim/devices/described/engine.mjs';
import { DESCRIPTORS } from '../../src/sim/devices/described/index.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { be16, one, oneSpi } from './described-harness.mjs';

const catalog = describeDevices();

/* ================================ MAX31856（19-7534 Rev 0） ================================ */
/* 模式 1；读：地址字节 A7 = 0 + 读出字节；写：0x80 | 地址 + 数据 */
const rd = (s, addr, n) => s.txn([addr, ...Array(n).fill(0)], 1).slice(1);
const wr = (s, addr, ...bytes) => s.txn([0x80 | addr, ...bytes], 1);
const ltc = (s) => { const [h, m, l] = rd(s, 0x0c, 3); return (h << 16) | (m << 8) | l; };
const cj = (s) => { const [h, l] = rd(s, 0x0a, 2); return (h << 8) | l; };
/* 表 3：19 位补码 0.0078125 °C 左对齐 24 位；表 2：14 位补码 0.015625 °C 左对齐 16 位 */
const LTC = (t) => ((Math.round(t / 0.0078125) & 0x7ffff) << 5) >>> 0;
const CJ = (t) => (Math.round(t / 0.015625) & 0x3fff) << 2;

test('max31856: Table 2 / Table 3 code examples match the encoders used below', () => {
  assert.deepEqual([LTC(1600), LTC(1000), LTC(100.9375), LTC(25), LTC(0.0625), LTC(-0.0625), LTC(-1), LTC(-250)],
    [0x640000, 0x3e8000, 0x064f00, 0x019000, 0x000100, 0xffff00, 0xfff000, 0xf06000]);
  assert.deepEqual([CJ(127.984375), CJ(125), CJ(64), CJ(25), CJ(0.5), CJ(0.015625), CJ(-0.5), CJ(-25), CJ(-55)],
    [0x7ffc, 0x7d00, 0x4000, 0x1900, 0x0080, 0x0004, 0xff80, 0xe700, 0xc900]);
});

test('max31856: catalog chip, SPI-only, register defaults; invalid addresses read FFh; read-only writes ignored', async () => {
  assert.deepEqual(compileDescriptor(DESCRIPTORS.max31856).problems, []);
  const d = catalog.find((x) => x.type === 'max31856');
  assert.deepEqual(d.chips, ['MAX31856']);
  assert.deepEqual(d.pins, ['mosi', 'sck', 'cs']);
  const s = await oneSpi('max31856');
  assert.deepEqual(rd(s, 0x00, 16), [0x00, 0x03, 0xff, 0x7f, 0xc0, 0x7f, 0xff, 0x80, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  assert.deepEqual(rd(s, 0x10, 2), [0xff, 0xff]);
  wr(s, 0x0f, 0x55);
  wr(s, 0x0c, 0x12);
  assert.deepEqual(rd(s, 0x0c, 4), [0, 0, 0, 0]);
  assert.equal(s.state().unmodeled, 0);
  assert.equal(s.txn([0x00, 0], 0)[1], 0xff, 'SPI mode 0 is not CPHA = 1: MISO not driven (idle level)');
  assert.equal(s.state().unmodeled, 1);
});

test('max31856: 1-shot starts at CS high, 1SHOT reads 1 until tCONV 143 ms (60 Hz) then self-clears; DRDY low until LTC is read', async () => {
  const s = await oneSpi('max31856', { temperature: 100.9375, coldJunction: -25 });
  wr(s, 0x00, 0x40);
  assert.equal(rd(s, 0x00, 1)[0], 0x40);
  s.advance(142_999);
  assert.equal(ltc(s), 0);
  assert.equal(rd(s, 0x00, 1)[0], 0x40);
  s.advance(1);
  assert.equal(rd(s, 0x00, 1)[0], 0x00);
  assert.equal(s.state().drdy, 0);
  assert.equal(cj(s), CJ(-25));
  assert.equal(s.state().drdy, 1, 'reading CJ (sensor enabled) returns DRDY high');
  assert.equal(ltc(s), LTC(100.9375));
  /* 类型 B（CR1 = 00h）下 1600 °C */
  wr(s, 0x01, 0x00);
  s.send({ device: 'd', action: 'set', temperature: 1600 });
  wr(s, 0x00, 0x40);
  s.advance(143_000);
  assert.equal(ltc(s), LTC(1600));
});

test('max31856: conversion time adds averaging, open-circuit test time (Table 4) and −25 ms with CJ disabled; 50 Hz notch', async () => {
  const s = await oneSpi('max31856');
  wr(s, 0x01, 0x13); // 2 samples, type K
  wr(s, 0x00, 0x51); // 1SHOT, OCFAULT 01, 50 Hz
  s.advance(169_000 + 40_000 + 13_300 - 1);
  assert.equal(rd(s, 0x00, 1)[0] & 0x40, 0x40);
  s.advance(1);
  assert.equal(rd(s, 0x00, 1)[0] & 0x40, 0);
  wr(s, 0x00, 0x59); // CJ disabled: −25 ms, open test 40 ms
  s.advance(169_000 + 40_000 - 25_000 + 40_000 - 1);
  assert.equal(rd(s, 0x00, 1)[0] & 0x40, 0x40);
  s.advance(1);
  assert.equal(rd(s, 0x00, 1)[0] & 0x40, 0);
});

test('max31856: automatic mode — first conversion 143 ms, then every 82 ms; CMODE 0 stops', async () => {
  const s = await oneSpi('max31856', { temperature: 25 });
  wr(s, 0x00, 0x80);
  s.advance(143_000);
  assert.equal(ltc(s), LTC(25));
  s.send({ device: 'd', action: 'set', temperature: 30 });
  s.advance(81_999);
  assert.equal(ltc(s), LTC(25));
  s.advance(1);
  assert.equal(ltc(s), LTC(30));
  wr(s, 0x00, 0x00);
  s.send({ device: 'd', action: 'set', temperature: 40 });
  s.advance(1_000_000);
  assert.equal(ltc(s), LTC(30));
});

test('max31856: out-of-range clamps to the Table 1 limit with SR D6 / D7; thresholds with comparator hysteresis and interrupt latch + FAULTCLR', async () => {
  const s = await oneSpi('max31856', { temperature: 1500, coldJunction: -60 });
  wr(s, 0x00, 0x40); s.advance(143_000);
  assert.equal(ltc(s), LTC(1372), 'type K clamps at 1372 °C');
  assert.equal(rd(s, 0x0f, 1)[0] & 0xc0, 0xc0);
  /* TC 高阈值 100 °C（0.0625 °C 补码 0x0640），比较器模式 */
  wr(s, 0x05, 0x06, 0x40);
  s.send({ device: 'd', action: 'set', temperature: 101, coldJunction: 25 });
  wr(s, 0x00, 0x40); s.advance(143_000);
  assert.equal(rd(s, 0x0f, 1)[0], 0x08, 'TCHIGH; range bits follow the condition in comparator mode');
  s.send({ device: 'd', action: 'set', temperature: 99 });
  wr(s, 0x00, 0x40); s.advance(143_000);
  assert.equal(rd(s, 0x0f, 1)[0], 0x08, 'within the 2 °C hysteresis the bit stays');
  s.send({ device: 'd', action: 'set', temperature: 97.9 });
  wr(s, 0x00, 0x40); s.advance(143_000);
  assert.equal(rd(s, 0x0f, 1)[0], 0x00);
  /* 中断模式：置位后保持；FAULTCLR 清，条件仍在则立即重新置位 */
  s.send({ device: 'd', action: 'set', temperature: 120 });
  wr(s, 0x00, 0x44); s.advance(143_000);
  s.send({ device: 'd', action: 'set', temperature: 50 });
  wr(s, 0x00, 0x44); s.advance(143_000);
  assert.equal(rd(s, 0x0f, 1)[0], 0x08, 'latched');
  wr(s, 0x00, 0x06);
  assert.equal(rd(s, 0x0f, 1)[0], 0x00);
  assert.equal(rd(s, 0x00, 1)[0], 0x04, 'FAULTCLR self-clears');
});

test('max31856: OVUV sets D1 at once and suspends conversions; open input with open-circuit detection sets D0; inexact compensation is unmodeled', async () => {
  const s = await oneSpi('max31856', { temperature: 25 });
  s.send({ device: 'd', action: 'set', ovuv: true });
  assert.equal(rd(s, 0x0f, 1)[0], 0x02);
  wr(s, 0x00, 0x40); s.advance(500_000);
  assert.equal(ltc(s), 0, 'suspended');
  assert.equal(rd(s, 0x00, 1)[0] & 0x40, 0x40, '1SHOT still pending');
  s.send({ device: 'd', action: 'set', ovuv: false });
  assert.equal(rd(s, 0x0f, 1)[0], 0x00);
  s.advance(143_000);
  assert.equal(ltc(s), LTC(25));
  s.send({ device: 'd', action: 'set', open: true, temperature: 60 });
  wr(s, 0x00, 0x50); s.advance(143_000 + 13_300);
  assert.equal(rd(s, 0x0f, 1)[0], 0x01);
  assert.equal(ltc(s), LTC(25), 'no datasheet value for an open input: LTC keeps the last result');
  assert.equal(s.state().unmodeled, 1);
  s.send({ device: 'd', action: 'set', open: false });
  wr(s, 0x09, 0x10); // CJTO = +1 °C
  wr(s, 0x00, 0x40); s.advance(143_000);
  assert.equal(cj(s), CJ(26), 'CJ register = measured + offset');
  assert.equal(ltc(s), LTC(25), 'compensation with an offset is not modeled');
  wr(s, 0x01, 0x08); wr(s, 0x09, 0);
  wr(s, 0x00, 0x40); s.advance(143_000);
  assert.equal(s.state().unmodeled, 3, 'open input, CJ offset, voltage mode');
});

/* ================================ MCP9600（DS20005426G） ================================ */
/* 寄存器 5-2..5-4：16 位补码 0.0625 °C；TC 在 0.25 °C 分辨率时低两位为 0（表 5-2） */
const MCP = 0x67;
const q16 = (t, step = 0.0625) => { const c = Math.round(t / step) * (step / 0.0625); return c < 0 ? c + 65536 : c; };
const s16v = (v) => (v & 0x8000 ? v - 65536 : v);

test('mcp9600: catalog chip, addresses 0x60..0x67, Device ID 0x4010 (initial release), defaults 0', async () => {
  assert.deepEqual(compileDescriptor(DESCRIPTORS.mcp9600).problems, []);
  assert.deepEqual(catalog.find((x) => x.type === 'mcp9600').chips, ['MCP9600']);
  const s = await one('mcp9600');
  assert.deepEqual(s.readReg(MCP, 0x20, 2), be16(0x4010));
  for (const reg of [0x00, 0x01, 0x02, 0x10]) assert.deepEqual(s.readReg(MCP, reg, 2), [0, 0], `register ${reg}`);
  for (const reg of [0x05, 0x06, 0x08, 0x0c]) assert.deepEqual(s.readReg(MCP, reg, 1), [0], `register ${reg}`);
  assert.equal(s.read(0x60, 1), null);
  const t = await one('mcp9600', { address: '0x60', revision: 0x11 });
  assert.deepEqual(t.readReg(0x60, 0x20, 2), be16(0x4011));
  assert.equal(s.state().unmodeled, 0);
});

test('mcp9600: after tPOR 20 ms, TC every 250 ms and TH every 320 ms (18-bit); TH = ΔT + TC; TH Update cleared by writing 0', async () => {
  const s = await one('mcp9600', { hot: 512.3, coldJunction: 23.4 });
  s.advance(20_000 + 250_000);
  assert.deepEqual(s.readReg(MCP, 0x02, 2), be16(q16(23.4)));
  assert.deepEqual(s.readReg(MCP, 0x00, 2), [0, 0]);
  s.advance(70_000);
  assert.deepEqual(s.readReg(MCP, 0x00, 2), be16(q16(512.3)));
  assert.equal(s16v(q16(512.3)), s16v(q16(512.3) - q16(23.4)) + q16(23.4));
  assert.deepEqual(s.readReg(MCP, 0x01, 2), be16(q16(512.3) - q16(23.4)), 'ΔT = TH − TC');
  /* 顺序读：TH、ΔT、TC 依次（4.1.8 节） */
  assert.deepEqual(s.readReg(MCP, 0x00, 6), [...be16(q16(512.3)), ...be16(q16(512.3) - q16(23.4)), ...be16(q16(23.4))]);
  assert.equal(s.readReg(MCP, 0x04, 1)[0] & 0x40, 0x40);
  assert.ok(s.write(MCP, [0x04, 0xff]));
  assert.equal(s.readReg(MCP, 0x04, 1)[0] & 0x40, 0x40, 'writing 1 has no effect');
  assert.ok(s.write(MCP, [0x04, 0x00]));
  assert.equal(s.readReg(MCP, 0x04, 1)[0] & 0x40, 0);
  assert.equal(s.state().unmodeled, 3, 'each STATUS read counts the unmodeled alert bits');
});

test('mcp9600: 0.25 °C cold-junction resolution updates every 63 ms; negative temperatures; 12-bit ADC 5 ms (unmodeled EMF quantization)', async () => {
  const s = await one('mcp9600', { hot: -150.3, coldJunction: -12.3 });
  s.advance(20_000);
  assert.ok(s.write(MCP, [0x06, 0xe0]));
  assert.equal(s.state().unmodeled, 1);
  s.advance(250_000);
  assert.deepEqual(s.readReg(MCP, 0x02, 2), be16(q16(-12.3)), 'the cycle in progress keeps 0.0625 °C');
  s.send({ device: 'd', action: 'set', coldJunction: -12.6, hot: -150.3 });
  s.advance(63_000);
  assert.deepEqual(s.readReg(MCP, 0x02, 2), be16(q16(-12.6, 0.25)), 'next cycle: 0.25 °C, 63 ms');
  s.advance(7_000);
  assert.deepEqual(s.readReg(MCP, 0x00, 2), be16(q16(-150.3)), 'first 18-bit conversion finished at 320 ms');
  s.send({ device: 'd', action: 'set', hot: -100 });
  s.advance(5_000);
  assert.deepEqual(s.readReg(MCP, 0x00, 2), be16(q16(-100)), '12-bit: every 5 ms');
});

test('mcp9600: filter coefficient n follows Eq. 5-4 (k = 2/(2^n+1)); writing the sensor register resets the filter', async () => {
  const s = await one('mcp9600', { hot: 100 });
  s.advance(20_000);
  assert.ok(s.write(MCP, [0x05, 0x01])); // type K, n = 1 → k = 2/3
  s.advance(320_000);
  assert.deepEqual(s.readReg(MCP, 0x00, 2), be16(q16(100)), 'first sample after reset passes through');
  s.send({ device: 'd', action: 'set', hot: 160 });
  s.advance(320_000);
  assert.deepEqual(s.readReg(MCP, 0x00, 2), be16(q16((2 / 3) * 160 + (1 / 3) * 100)));
});

test('mcp9600: shutdown holds registers; burst mode runs N conversions then sets Burst Complete; out-of-range and raw ADC are unmodeled', async () => {
  const s = await one('mcp9600', { hot: 300 });
  s.advance(20_000 + 320_000);
  assert.ok(s.write(MCP, [0x06, 0x01]));
  s.send({ device: 'd', action: 'set', hot: 400 });
  s.advance(2_000_000);
  assert.deepEqual(s.readReg(MCP, 0x00, 2), be16(q16(300)));
  assert.ok(s.write(MCP, [0x06, 0x06])); // burst, 2 samples
  s.advance(320_000);
  assert.equal(s.readReg(MCP, 0x04, 1)[0] & 0x80, 0);
  s.advance(320_000);
  assert.equal(s.readReg(MCP, 0x04, 1)[0] & 0x80, 0x80);
  assert.deepEqual(s.readReg(MCP, 0x00, 2), be16(q16(400)));
  const before = s.state().unmodeled;
  s.readReg(MCP, 0x03, 3);
  s.send({ device: 'd', action: 'set', hot: 1500 });
  assert.ok(s.write(MCP, [0x06, 0x02]));
  s.advance(320_000);
  assert.deepEqual(s.readReg(MCP, 0x00, 2), be16(q16(400)), 'type K above 1372 °C: TH not updated');
  assert.ok(s.write(MCP, [0x08, 0x01]));
  assert.equal(s.state().unmodeled - before, 3, 'raw ADC, out of range, alert enable');
});
