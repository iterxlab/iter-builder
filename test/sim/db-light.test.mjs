/**
 * [INPUT]: 依赖 test/sim/described-harness 的手动时钟外设世界与 devices/described 的光照传感器描述文件；不需要固件、工具链与网络。
 * [OUTPUT]: 离线回归（scripts/descriptor-pipeline 第 4 步）：光照族（VEML7700、OPT3001/OPT3004、TSL2561）的地址、ID 与复位值、照度 → 原始码换算、测量时序、可写位与 unmodeled 计数；
 *           每颗芯片一组，组名是设备类型。
 * [POS]: test/sim 的描述文件批量证据，npm test 必跑；预期值按各自数据手册的公式、表格与例题独立算出，不从模型输出回填。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileDescriptor } from '../../src/sim/devices/described/engine.mjs';
import { DESCRIPTORS } from '../../src/sim/devices/described/index.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { be16, le16, one } from './described-harness.mjs';

const catalog = describeDevices();
const entry = (type) => catalog.find((d) => d.type === type);

/* ================================ VEML7700（84286 Rev. 1.8 + 应用笔记 84323） ================================ */
/* 应用笔记 Resolution and Maximum Detection Range 表（lx/ct），按 IT(ms) → 增益 */
const VEML_RES = {
  800: { 2: 0.0042, 1: 0.0084, 0.25: 0.0336, 0.125: 0.0672 },
  400: { 2: 0.0084, 1: 0.0168, 0.25: 0.0672, 0.125: 0.1344 },
  200: { 2: 0.0168, 1: 0.0336, 0.25: 0.1344, 0.125: 0.2688 },
  100: { 2: 0.0336, 1: 0.0672, 0.25: 0.2688, 0.125: 0.5376 },
  50: { 2: 0.0672, 1: 0.1344, 0.25: 0.5376, 0.125: 1.0752 },
  25: { 2: 0.1344, 1: 0.2688, 0.25: 1.0752, 0.125: 2.1504 },
};
const vemlCode = (lux, it, gain) => Math.min(65535, Math.round(lux / VEML_RES[it][gain]));
/* 表 1：增益码 00 ×1、01 ×2、10 ×1/8、11 ×1/4；IT 码 */
const vemlConf = (gainCode, itCode, sd = 0) => (gainCode << 11) | (itCode << 6) | sd;
const V = 0x10;

test('veml7700: catalog chip, fixed address 0x10, ID C481h and shut-down default (Table 8, register note)', async () => {
  assert.deepEqual(compileDescriptor(DESCRIPTORS.veml7700).problems, []);
  assert.deepEqual(entry('veml7700').chips, ['VEML7700']);
  const s = await one('veml7700', { lux: 300 });
  assert.deepEqual(s.readReg(V, 0x07, 2), [0x81, 0xc4], 'ID low byte 81h, high byte C4h');
  assert.deepEqual(s.readReg(V, 0x00, 2), [0x01, 0x00], 'ALS_CONF_0 powers up shut down');
  s.advance(2_000_000);
  assert.deepEqual(s.readReg(V, 0x04, 2), [0, 0], 'no measurement while shut down');
  assert.equal(s.state().measurements, 0);
  assert.equal(s.read(0x11, 2), null);
});

test('veml7700: power-on waits 2.5 ms, then one result per integration time at the app-note resolution', async () => {
  const s = await one('veml7700', { lux: 300 });
  assert.ok(s.write(V, [0x00, ...le16(vemlConf(0b10, 0b0000))]), 'gain 1/8, 100 ms, SD = 0');
  s.advance(102_499);
  assert.deepEqual(s.readReg(V, 0x04, 2), [0, 0]);
  s.advance(1);
  assert.deepEqual(s.readReg(V, 0x04, 2), le16(vemlCode(300, 100, 0.125)), '300 lx / 0.5376 = 558 counts');
  s.send({ device: 'd', action: 'set', lux: 12.5 });
  s.advance(100_000);
  assert.deepEqual(s.readReg(V, 0x04, 2), le16(vemlCode(12.5, 100, 0.125)));
  /* 增益 ×2、800 ms：0.0042 lx/ct，从下一次测量起 */
  assert.ok(s.write(V, [0x00, ...le16(vemlConf(0b01, 0b0011))]));
  s.advance(100_000 + 800_000);
  assert.deepEqual(s.readReg(V, 0x04, 2), le16(vemlCode(12.5, 800, 2)), '12.5 / 0.0042 = 2976');
  s.send({ device: 'd', action: 'set', lux: 400 });
  s.advance(800_000);
  assert.deepEqual(s.readReg(V, 0x04, 2), le16(65535), '400 lx is above the 275 lx maximum at gain 2 / 800 ms: saturates');
  /* 25 ms × 1/4 */
  assert.ok(s.write(V, [0x00, ...le16(vemlConf(0b11, 0b1100))]));
  s.advance(800_000 + 25_000);
  assert.deepEqual(s.readReg(V, 0x04, 2), le16(vemlCode(400, 25, 0.25)));
  assert.equal(s.state().unmodeled, 0);
});

test('veml7700: shut down keeps the last result; PSM mode 1 refreshes every IT + 500 ms', async () => {
  const s = await one('veml7700', { lux: 20 });
  s.write(V, [0x00, ...le16(vemlConf(0b00, 0b0000))]);
  s.advance(102_500);
  assert.deepEqual(s.readReg(V, 0x04, 2), le16(vemlCode(20, 100, 1)));
  s.write(V, [0x00, ...le16(vemlConf(0b00, 0b0000, 1))]);
  s.send({ device: 'd', action: 'set', lux: 30 });
  s.advance(1_000_000);
  assert.deepEqual(s.readReg(V, 0x04, 2), le16(vemlCode(20, 100, 1)), 'auto-memorization keeps the data in shutdown');
  /* PSM_EN = 1, mode 1：刷新 600 ms（Refresh Time 表） */
  assert.ok(s.write(V, [0x03, 0x01, 0x00]));
  s.write(V, [0x00, ...le16(vemlConf(0b00, 0b0000))]);
  s.advance(102_500);
  assert.deepEqual(s.readReg(V, 0x04, 2), le16(vemlCode(30, 100, 1)));
  s.send({ device: 'd', action: 'set', lux: 40 });
  s.advance(599_999);
  assert.deepEqual(s.readReg(V, 0x04, 2), le16(vemlCode(30, 100, 1)));
  s.advance(1);
  assert.deepEqual(s.readReg(V, 0x04, 2), le16(vemlCode(40, 100, 1)));
  assert.deepEqual(s.readReg(V, 0x03, 2), [0x01, 0x00]);
});

test('veml7700: lux above 1000, interrupts, WHITE and reserved IT codes are counted unmodeled', async () => {
  const s = await one('veml7700');
  s.send({ device: 'd', action: 'set', lux: 1500 });
  assert.equal(s.state().unmodeled, 1);
  s.write(V, [0x00, ...le16(vemlConf(0b00, 0b0000) | 0x02)]);
  assert.equal(s.state().unmodeled, 2);
  s.readReg(V, 0x05, 1);
  assert.equal(s.state().unmodeled, 3);
  s.write(V, [0x00, ...le16(vemlConf(0b00, 0b0101))]);
  assert.equal(s.state().unmodeled, 4);
  assert.equal(s.state().measuring, false, 'a reserved ALS_IT code does not start a made-up measurement');
});


/* ================================ OPT3001 / OPT3004 / OPT3002（SBOS681C、SBOS929A、SBOS745A） ================================ */
/* 式 3：值 = LSB × 2^E × R；自动量程取 R ≤ 4095 的最小 E（文件头写明的最少假设） */
const optAuto = (value, lsb = 0.01) => { for (let e = 0; e < 12; e++) { const r = Math.round(value / (lsb * 2 ** e)); if (r <= 4095) return (e << 12) | r; } return (11 << 12) | 4095; };
const optManual = (value, e, lsb = 0.01) => Math.min(4095, Math.round(value / (lsb * 2 ** e)));
const O = 0x44;
/* 配置字段（表 10）：RN<<12 | CT<<11 | M<<9 | L<<4 | ME<<2 | FC */
const optConf = ({ rn = 12, ct = 1, m = 2, l = 1, me = 0, fc = 0 } = {}) => (rn << 12) | (ct << 11) | (m << 9) | (l << 4) | (me << 2) | fc;

test('opt3001: catalog chips OPT3001/OPT3004, addresses 0x44..0x47, IDs 5449h/3001h and reset values (Tables 6, 10, 11, 13)', async () => {
  for (const type of ['opt3001', 'opt3002']) assert.deepEqual(compileDescriptor(DESCRIPTORS[type]).problems, [], type);
  assert.deepEqual(entry('opt3001').chips, ['OPT3001', 'OPT3004']);
  const s = await one('opt3001', { lux: 500, address: '0x45' });
  assert.deepEqual(s.readReg(0x45, 0x7e, 2), be16(0x5449));
  assert.deepEqual(s.readReg(0x45, 0x7f, 2), be16(0x3001));
  assert.deepEqual(s.readReg(0x45, 0x01, 2), be16(0xc810), 'auto range, 800 ms, shutdown, latched');
  assert.deepEqual(s.readReg(0x45, 0x02, 2), be16(0x0000));
  assert.deepEqual(s.readReg(0x45, 0x03, 2), be16(0xbfff));
  s.advance(2_000_000);
  assert.deepEqual(s.readReg(0x45, 0x00, 2), [0, 0], 'shutdown by default: no conversion');
  assert.equal(s.read(O, 2), null);
});

test('opt3001: continuous auto-range: 10 ms assessment + 800 ms + 3 ms, then every 803 ms; CRF set per conversion and cleared by a config read', async () => {
  const s = await one('opt3001', { lux: 88.8 });
  assert.ok(s.write(O, [0x01, ...be16(optConf())]));
  s.advance(812_999);
  assert.deepEqual(s.readReg(O, 0x00, 2), [0, 0]);
  s.advance(1);
  assert.deepEqual(s.read(O, 2), be16(optAuto(88.8)), '88.8 lx fits range E = 2 (163.8 lx): R = 2220');
  assert.deepEqual(s.readReg(O, 0x01, 2), be16(optConf() | 0x80), 'CRF = 1 after the conversion');
  assert.deepEqual(s.read(O, 2), be16(optConf()), 'and 0 on the next read (Table 2 note 4)');
  s.send({ device: 'd', action: 'set', lux: 52000 });
  s.advance(803_000);
  assert.deepEqual(s.readReg(O, 0x00, 2), be16(optAuto(52000)), '52 klx: E = 11, R = 2539');
  s.send({ device: 'd', action: 'set', lux: 0.37 });
  s.advance(803_000);
  assert.deepEqual(s.read(O, 2), be16(optAuto(0.37)));
  s.send({ device: 'd', action: 'set', lux: 100000 });
  s.advance(803_000);
  assert.deepEqual(s.read(O, 2), be16((11 << 12) | 4095), 'beyond 83865.6 lx: full scale');
  assert.equal((s.readReg(O, 0x01, 2)[0] & 0x01), 1, 'OVF');
  assert.equal(s.state().unmodeled, 0);
});

test('opt3001: single-shot at a manual range: 100 ms + 3 ms, M returns to 00; ME masks the exponent; OVF over full scale', async () => {
  const s = await one('opt3001', { lux: 1234.5 });
  const conf = optConf({ rn: 6, ct: 0, m: 1, me: 1 });
  assert.ok(s.write(O, [0x01, ...be16(conf)]));
  assert.equal(s.state().mode, 1, 'M reads 01 while converting');
  s.advance(102_999);
  assert.deepEqual(s.readReg(O, 0x00, 2), [0, 0]);
  s.advance(1);
  assert.deepEqual(s.readReg(O, 0x00, 2), be16(optManual(1234.5, 6)), 'range 0110b, 0.64 lx/LSB, exponent masked to 0');
  assert.deepEqual(s.readReg(O, 0x01, 2), be16((conf & ~0x0600) | 0x80), 'back to shutdown, CRF = 1');
  s.send({ device: 'd', action: 'set', lux: 3000 });
  assert.ok(s.write(O, [0x01, ...be16(optConf({ rn: 6, ct: 0, m: 1 }))]));
  s.advance(103_000);
  assert.deepEqual(s.readReg(O, 0x00, 2), be16((6 << 12) | 4095), '3000 lx over the 2620.8 lx range: R saturates');
  assert.equal(s.readReg(O, 0x01, 2)[0] & 0x01, 1, 'OVF');
  assert.equal(s.state().unmodeled, 0, 'range 0110b at 100 ms keeps full resolution');
});

test('opt3001: FH/FL with fault count; latched flags clear on config read, transparent flags swap (Tables 2, 3)', async () => {
  const s = await one('opt3001', { lux: 300 });
  assert.ok(s.write(O, [0x03, ...be16((2 << 12) | 2500)]), 'high limit 100 lx');
  assert.ok(s.write(O, [0x02, ...be16((0 << 12) | 1000)]), 'low limit 10 lx');
  s.write(O, [0x01, ...be16(optConf({ fc: 1 }))]);
  s.advance(813_000);
  assert.equal(s.readReg(O, 0x01, 2)[1] & 0x60, 0, 'one fault of the two required');
  s.advance(803_000);
  assert.equal(s.readReg(O, 0x01, 2)[1] & 0x60, 0x40, 'FH after two consecutive faults');
  assert.equal(s.read(O, 2)[1] & 0x60, 0, 'latched FH cleared by the read');
  /* 透明模式：低于下限连续一次 → FL = 1、FH = 0 */
  s.write(O, [0x01, ...be16(optConf({ l: 0 }))]);
  s.advance(813_000);
  assert.equal(s.readReg(O, 0x01, 2)[1] & 0x60, 0x40);
  s.send({ device: 'd', action: 'set', lux: 5 });
  s.advance(803_000);
  assert.equal(s.readReg(O, 0x01, 2)[1] & 0x60, 0x20);
  assert.equal(s.read(O, 2)[1] & 0x60, 0x20, 'transparent flags do not clear on read');
});

test('opt3001: 100-ms conversions at low ranges, reserved RN, end-of-conversion mode and unmapped pointers are counted unmodeled', async () => {
  const s = await one('opt3001', { lux: 20 });
  s.write(O, [0x01, ...be16(optConf({ ct: 0 }))]);
  s.advance(113_000 + 103_000);
  assert.deepEqual(s.readReg(O, 0x00, 2), be16(optAuto(20)));
  assert.equal(s.state().unmodeled, 1, 'reduced resolution counted once per configuration');
  s.write(O, [0x01, ...be16(optConf({ rn: 13 }))]);
  assert.equal(s.state().converting, false, 'reserved range number starts nothing');
  s.write(O, [0x02, ...be16(0xc000)]);
  s.readReg(O, 0x10, 1);
  assert.equal(s.state().unmodeled, 4);
});

test('opt3002: 1.2 nW/cm² LSB (Equation 2), manufacturer ID only', async () => {
  assert.deepEqual(entry('opt3002').chips, ['OPT3002']);
  const s = await one('opt3002', { irradiance: 384000 });
  assert.deepEqual(s.readReg(O, 0x7e, 2), be16(0x5449));
  s.write(O, [0x01, ...be16(optConf())]);
  s.advance(813_000);
  assert.deepEqual(s.readReg(O, 0x00, 2), be16(optAuto(384000, 1.2)), '384000 nW/cm² (electrical-characteristics stimulus)');
  s.readReg(O, 0x7f, 1);
  assert.equal(s.state().unmodeled, 1, 'no device ID register');
});
