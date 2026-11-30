/**
 * [INPUT]: 依赖 test/sim/described-harness 的手动时钟外设世界与 devices/described 的描述文件；不需要固件、工具链与网络。
 * [OUTPUT]: 气压族描述文件（MPL3115A2…）离线回归（scripts/descriptor-pipeline 第 4 步）：地址、ID 与复位值、气压/高度/温度 → 原始码（按规格书公式独立计算）、
 *           测量时序、状态位置位与读清、可写门控、手册外访问计 unmodeled；组名是设备类型。
 * [POS]: test/sim 的描述文件批量证据，npm test 必跑；预期值按各自数据手册的公式与表格独立算出，不从模型输出回填。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileDescriptor } from '../../src/sim/devices/described/engine.mjs';
import { DESCRIPTORS } from '../../src/sim/devices/described/index.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';
import { one } from './described-harness.mjs';

const catalog = describeDevices();
const entry = (type) => catalog.find((d) => d.type === type);

/* ================================ MPL3115A2（Freescale Rev 3.0） ================================ */
const MPL = 0x60;
/* 7.1.3 节：气压 Q18.2 无符号、高度 Q16.4 补码，都左对齐到 24 位的 bit23..4；温度 Q8.4 左对齐到 16 位 */
const p24 = (pa) => Math.round(pa * 4) << 4;
const h24 = (m) => ((Math.round(m * 16) + (m < 0 ? 1 << 20 : 0)) << 4) >>> 0;
const t16 = (c) => (Math.round(c * 16) + (c < 0 ? 4096 : 0)) << 4;
/* 5.3 节：h = 44330.77 × (1 − (p / p0)^0.1902632) + OFF_H */
const altitude = (p, p0 = 101326, offH = 0) => 44330.77 * (1 - (p / p0) ** 0.1902632) + offH;
const data = (p, t) => [(p >> 16) & 0xff, (p >> 8) & 0xff, p & 0xff, (t >> 8) & 0xff, t & 0xff];

test('mpl3115a2: catalog chip, fixed address 0x60, WHO_AM_I 0xC4 and Table 9 reset values', async () => {
  assert.deepEqual(compileDescriptor(DESCRIPTORS.mpl3115a2).problems, []);
  assert.deepEqual(entry('mpl3115a2').chips, ['MPL3115A2']);
  const s = await one('mpl3115a2');
  assert.deepEqual(s.readReg(MPL, 0x0c, 1), [0xc4]);
  assert.deepEqual(s.readReg(MPL, 0x14, 2), [0xc5, 0xe7], 'BAR_IN 101326 Pa / 2');
  assert.deepEqual(s.readReg(MPL, 0x00, 6), [0, 0, 0, 0, 0, 0]);
  for (const reg of [0x11, 0x12, 0x13, 0x26, 0x27, 0x2b]) assert.deepEqual(s.readReg(MPL, reg, 1), [0], `register ${reg.toString(16)}`);
  assert.equal(s.read(0x61, 1), null);
});

test('mpl3115a2: standby one-shot (OST) takes the Table 59 time for OS, clears OST, raises PDR/TDR/PTDR; reading OUT_P/OUT_T MSB clears them', async () => {
  const s = await one('mpl3115a2', { pressure: 101325, temperature: 21.3 });
  assert.ok(s.write(MPL, [0x13, 0x07]));
  assert.ok(s.write(MPL, [0x26, 0x38]));
  assert.ok(s.write(MPL, [0x26, 0x3a]));
  assert.deepEqual(s.readReg(MPL, 0x11, 1), [1], 'SYSMOD reads ACTIVE while the one-shot runs');
  s.advance(511_999);
  assert.deepEqual(s.readReg(MPL, 0x00, 1), [0]);
  assert.deepEqual(s.readReg(MPL, 0x26, 1), [0x3a]);
  s.advance(1);
  assert.deepEqual(s.readReg(MPL, 0x26, 1), [0x38], 'OST auto-clears in STANDBY');
  assert.deepEqual(s.readReg(MPL, 0x11, 1), [0]);
  assert.deepEqual(s.readReg(MPL, 0x00, 6), [0x0e, ...data(p24(101325), t16(21.3))], 'STATUS then 20-bit pressure and 12-bit temperature');
  assert.deepEqual(s.readReg(MPL, 0x00, 1), [0], 'flags cleared by reading the MSBs');
  /* OS = 0：6 ms；负温度 */
  s.send({ device: 'd', action: 'set', pressure: 85000.3, temperature: -12.7 });
  assert.ok(s.write(MPL, [0x26, 0x02]));
  s.advance(6000);
  assert.deepEqual(s.readReg(MPL, 0x01, 5), data(p24(85000.3), t16(-12.7)));
});

test('mpl3115a2: altimeter mode follows the 5.3 equation with BAR_IN and OFF_H; OFF_P / OFF_T trim the inputs', async () => {
  const s = await one('mpl3115a2', { pressure: 90000, temperature: 25 });
  assert.ok(s.write(MPL, [0x26, 0x80]));
  assert.ok(s.write(MPL, [0x26, 0x82]));
  s.advance(6000);
  assert.deepEqual(s.readReg(MPL, 0x01, 3), data(h24(altitude(90000)), 0).slice(0, 3));
  /* 海平面气压 102000 Pa = 51000 × 2；OFF_H −5 m；OFF_P +3 × 4 Pa；OFF_T −4 × 0.0625 °C */
  assert.ok(s.write(MPL, [0x14, 51000 >> 8, 51000 & 0xff]));
  assert.ok(s.write(MPL, [0x2b, 3, 0xfc, 0xfb]));
  assert.ok(s.write(MPL, [0x26, 0x82]));
  s.advance(6000);
  assert.deepEqual(s.readReg(MPL, 0x01, 5), data(h24(altitude(90012, 102000, -5)), t16(24.75)));
  s.send({ device: 'd', action: 'set', pressure: 106000 });
  assert.ok(s.write(MPL, [0x26, 0x82]));
  s.advance(6000);
  assert.ok(altitude(106012, 102000, -5) < 0);
  assert.deepEqual(s.readReg(MPL, 0x01, 3), data(h24(altitude(106012, 102000, -5)), 0).slice(0, 3), 'below sea level: two\'s complement');
});

test('mpl3115a2: ACTIVE samples every 2^ST s; unread data sets POW/TOW/PTOW; ACTIVE locks OS and CTRL_REG2; RST restores defaults', async () => {
  const s = await one('mpl3115a2', { pressure: 100000, temperature: 20 });
  assert.ok(s.write(MPL, [0x13, 0x07]));
  assert.ok(s.write(MPL, [0x27, 0x01]));
  assert.ok(s.write(MPL, [0x26, 0x01]));
  assert.deepEqual(s.readReg(MPL, 0x11, 1), [1]);
  s.advance(6000);
  assert.deepEqual(s.readReg(MPL, 0x00, 1), [0x0e]);
  s.advance(2_000_000);
  assert.deepEqual(s.readReg(MPL, 0x00, 1), [0xee], 'second sample overwrote unread data');
  /* ACTIVE：OS 位不能改、CTRL_REG2 写不进 */
  assert.ok(s.write(MPL, [0x26, 0x39]));
  assert.ok(s.write(MPL, [0x27, 0x05]));
  assert.deepEqual([s.readReg(MPL, 0x26, 1), s.readReg(MPL, 0x27, 1)], [[0x01], [0x01]]);
  assert.equal(s.state().ignored, 1);
  assert.ok(s.write(MPL, [0x26, 0x04]));
  assert.deepEqual([s.readReg(MPL, 0x26, 1), s.readReg(MPL, 0x13, 1), s.readReg(MPL, 0x11, 1), s.readReg(MPL, 0x00, 1)], [[0], [0], [0], [0]]);
  s.advance(3_000_000);
  assert.deepEqual(s.readReg(MPL, 0x01, 1), [0], 'no acquisition after the reset');
});

test('mpl3115a2: RAW, FIFO, interrupt enables and the unmapped delta / min-max registers are counted unmodeled', async () => {
  const s = await one('mpl3115a2');
  assert.ok(s.write(MPL, [0x26, 0x40]));
  assert.ok(s.write(MPL, [0x0f, 0x40]));
  assert.ok(s.write(MPL, [0x29, 0x80]));
  s.readReg(MPL, 0x07, 1);
  s.readReg(MPL, 0x1c, 1);
  assert.equal(s.state().unmodeled, 5);
});

/* ================================ BMP580（BST-BMP580-DS004-02） ================================ */
const BMP = 0x46;
/* 4.5 节：温度 24 位补码 /2^16 °C、气压 24 位 /2^6 Pa，小端 XLSB, LSB, MSB */
const le24 = (v) => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff];
const bmpT = (c) => { const v = Math.round(c * 65536); return le24(v < 0 ? v + 2 ** 24 : v); };
const bmpP = (pa) => le24(Math.round(pa * 64));
/* 表 4：t_startup 3 ms（从 DEEP STANDBY 4 ms）；tconv_t(2x) 1.1 ms、tconv_p(16x) 10.4 ms */
const BMP_FIRST = 3000 + 1100 + 10400;
const BMP_FIRST_DEEP = 4000 + 1100 + 10400;

test('bmp580: catalog chip, addresses 0x46/0x47, IDs and reset values (Sections 4.3.9, 7.x); INT_STATUS.por is clear-on-read', async () => {
  assert.deepEqual(compileDescriptor(DESCRIPTORS.bmp580).problems, []);
  assert.deepEqual(entry('bmp580').chips, ['BMP580']);
  const s = await one('bmp580');
  assert.deepEqual(s.readReg(BMP, 0x01, 2), [0x50, 0x32]);
  assert.deepEqual(s.readReg(BMP, 0x28, 1), [0x02], 'nvm_rdy = 1, nvm_err = 0');
  assert.deepEqual(s.readReg(BMP, 0x27, 1), [0x10]);
  assert.deepEqual(s.readReg(BMP, 0x27, 1), [0x00]);
  assert.deepEqual(s.readReg(BMP, 0x1d, 6), [0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f]);
  assert.deepEqual(s.readReg(BMP, 0x36, 2), [0x00, 0x70]);
  assert.deepEqual(s.readReg(BMP, 0x30, 2), [0x03, 0x00]);
  const t = await one('bmp580', { address: '0x47' });
  assert.deepEqual(t.readReg(0x47, 0x01, 1), [0x50]);
  assert.equal(t.read(0x46, 1), null);
});

test('bmp580: FORCED from DEEP STANDBY takes tstartup_deep + tconv_t + tconv_p, returns to STANDBY; press_en = 0 measures temperature only', async () => {
  const s = await one('bmp580', { temperature: 21.37, pressure: 98765.4 });
  assert.ok(s.write(BMP, [0x36, 0x40 | (4 << 3) | 1]));
  /* 复位后 deep_dis = 0、odr 1 Hz、IIR 旁路、FIFO 关：处于 DEEP STANDBY（4.3.2 节） */
  assert.ok(s.write(BMP, [0x37, 0x70 | 2]));
  s.advance(BMP_FIRST_DEEP - 1);
  assert.deepEqual(s.readReg(BMP, 0x1d, 6), [0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f]);
  assert.deepEqual(s.readReg(BMP, 0x37, 1), [0x72]);
  s.advance(1);
  assert.deepEqual(s.readReg(BMP, 0x1d, 6), [...bmpT(21.37), ...bmpP(98765.4)]);
  assert.deepEqual(s.readReg(BMP, 0x37, 1), [0x70], 'pwr_mode reads STANDBY after the forced measurement');
  s.send({ device: 'd', action: 'set', temperature: -7.5, pressure: 50000 });
  assert.ok(s.write(BMP, [0x36, (4 << 3) | 1]));
  assert.ok(s.write(BMP, [0x37, 0x72]));
  s.advance(4000 + 1100);
  assert.deepEqual(s.readReg(BMP, 0x1d, 6), [...bmpT(-7.5), ...bmpP(98765.4)], 'pressure registers keep the last value');
});

test('bmp580: NORMAL at 50.056 Hz with IIR coefficient 1 on the data registers (Section 4.4.4); IIR config is lost outside STANDBY', async () => {
  const s = await one('bmp580', { temperature: 20, pressure: 100000 });
  assert.ok(s.write(BMP, [0x36, 0x40 | (4 << 3) | 1, 0x80 | (0x0f << 2)]));
  assert.ok(s.write(BMP, [0x30, 0x28 | 0x03, 0x09]));
  assert.ok(s.write(BMP, [0x15, 0x01]));
  assert.ok(s.write(BMP, [0x37, 0x80 | (0x0f << 2) | 1]));
  s.advance(BMP_FIRST);
  assert.deepEqual(s.readReg(BMP, 0x1d, 6), [...bmpT(20), ...bmpP(100000)], 'first value initialises the filter');
  assert.deepEqual(s.readReg(BMP, 0x27, 1), [0x11], 'drdy, and por still unread');
  s.send({ device: 'd', action: 'set', temperature: 30, pressure: 101000 });
  const period = 1e6 / 50.056;
  s.advance(period);
  assert.deepEqual(s.readReg(BMP, 0x1d, 6), [...bmpT(25), ...bmpP(100500)], 'x = (x-1 × 1 + x) / 2');
  s.advance(period);
  assert.deepEqual(s.readReg(BMP, 0x1d, 6), [...bmpT(27.5), ...bmpP(100750)]);
  assert.ok(s.write(BMP, [0x31, 0x00]));
  assert.deepEqual(s.readReg(BMP, 0x31, 1), [0x09], 'DSP_IIR write lost in NORMAL');
  assert.ok(s.write(BMP, [0x37, 0x82]));
  assert.equal(s.state().unmodeled, 1, 'NORMAL → FORCED without STANDBY');
  assert.ok(s.write(BMP, [0x37, 0x80]));
  assert.equal(s.state().measuring, false);
  assert.ok(s.write(BMP, [0x7e, 0xb6]));
  assert.deepEqual([s.readReg(BMP, 0x31, 1), s.readReg(BMP, 0x37, 1), s.readReg(BMP, 0x27, 1)], [[0], [0x70], [0x10]], 'soft reset restores defaults and sets por');
});

/* 影子寄存器要在一次事务的中途推进时钟：这里直接拿 I2C 总线（夹具的 readReg 是一口气做完的） */
async function rawBus(devices) {
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0 };
  const port = new McuPort({ engine: 'fake', caps: ['gpio-out', 'gpio-in', 'timed-read', 'i2c', 'edges'], resolve: (n) => n, hw, buses: { i2c: 1, spi: 1, uart: 1 } });
  port.powered = true;
  const w = createWorld({ circuit: await loadCircuit({ devices }), port, onEvent: () => {} });
  return { bus: port.i2c[0], w, advance(us) { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; } };
}

test('bmp580: a result arriving during a data burst is shadowed until the STOP (Section 4.5.1); FIFO / OOR / NVM are unmodeled', async () => {
  const { bus, w, advance } = await rawBus([{ id: 'd', type: 'bmp580', pins: { sda: 'SDA', scl: 'SCL' }, temperature: 10 }]);
  const write = (bytes) => { bus.start(); bus.connect(BMP, true); for (const b of bytes) bus.write(b); bus.stop(); };
  write([0x37, 0x72]);
  advance(4000 + 1000);
  w.send({ device: 'd', action: 'set', temperature: 11 }); w.pump();
  write([0x37, 0x72]);
  /* 突发读进行中（指针已写、还没 STOP）时第二次结果到来 */
  bus.start(); bus.connect(BMP, true); bus.write(0x1d); bus.start(); bus.connect(BMP, false);
  const first = bus.read(true);
  advance(4000 + 1000);
  assert.equal(w.report().d.state.measurements, 2, 'the second result arrived mid-burst');
  const rest = [bus.read(true), bus.read(false)];
  bus.stop();
  assert.deepEqual([first, ...rest], bmpT(10), 'the burst stays consistent with the old result');
  bus.start(); bus.connect(BMP, true); bus.write(0x1d); bus.start(); bus.connect(BMP, false);
  const after = [bus.read(true), bus.read(true), bus.read(false)]; bus.stop();
  assert.deepEqual(after, bmpT(11), 'the shadowed result is in the data registers after the STOP');
  write([0x18, 0x03]);
  write([0x15, 0x08]);
  write([0x7e, 0x5d]);
  bus.start(); bus.connect(BMP, true); bus.write(0x29); bus.start(); bus.connect(BMP, false); bus.read(false); bus.stop();
  assert.equal(w.report().d.state.unmodeled, 4);
});

/* ================================ LPS25H（DocID023722 Rev 3） ================================ */
const LPS = 0x5d;
/* 7.13 / 7.16 节：Pout = PRESS_OUT / 4096 hPa（24 位补码），T = 42.5 + TEMP_OUT / 480 °C（16 位补码），小端 */
const lpsP = (hpa) => { const v = Math.round(hpa * 4096); return [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff]; };
const lpsT = (c) => { let v = Math.round((c - 42.5) * 480); if (v < 0) v += 65536; return [v & 0xff, v >> 8]; };

test('lps25h: catalog chip, addresses 0x5C/0x5D, WHO_AM_I 0xBD, Table 15 defaults and the 760 hPa output default', async () => {
  assert.deepEqual(compileDescriptor(DESCRIPTORS.lps25h).problems, []);
  assert.deepEqual(entry('lps25h').chips, ['LPS25H']);
  const s = await one('lps25h');
  assert.deepEqual(s.readReg(LPS, 0x0f, 1), [0xbd]);
  assert.deepEqual(s.readReg(LPS, 0x10, 1), [0x05]);
  assert.deepEqual(s.readReg(LPS, 0x20 | 0x80, 4), [0, 0, 0, 0]);
  assert.deepEqual(s.readReg(LPS, 0x28 | 0x80, 3), lpsP(760));
  assert.equal(s.state().unmodeled, 0);
  const t = await one('lps25h', { address: '0x5c' });
  assert.deepEqual(t.readReg(0x5c, 0x0f, 1), [0xbd]);
});

test('lps25h: PD + 25 Hz samples every 40 ms; SUB MSB selects auto-increment; P_DA/T_DA set, cleared by the _H reads, overrun on unread data', async () => {
  const s = await one('lps25h', { pressure: 1005.3, temperature: 21.7 });
  assert.ok(s.write(LPS, [0x20, 0xc0]));
  s.advance(39_999);
  assert.deepEqual(s.readReg(LPS, 0x27, 1), [0]);
  s.advance(1);
  assert.deepEqual(s.readReg(LPS, 0x27, 1), [0x03]);
  assert.deepEqual(s.readReg(LPS, 0x28 | 0x80, 5), [...lpsP(1005.3), ...lpsT(21.7)]);
  assert.deepEqual(s.readReg(LPS, 0x27, 1), [0], 'reading PRESS_OUT_H and TEMP_OUT_H clears the DA bits');
  /* 不带 MSB：地址不变，连读同一个寄存器 */
  assert.deepEqual(s.readReg(LPS, 0x29, 2), [lpsP(1005.3)[1], lpsP(1005.3)[1]]);
  s.send({ device: 'd', action: 'set', pressure: 260, temperature: -12.4 });
  s.advance(80_000);
  assert.deepEqual(s.readReg(LPS, 0x27, 1), [0x33], 'two samples without a read: P_OR / T_OR');
  assert.deepEqual(s.readReg(LPS, 0x28 | 0x80, 5), [...lpsP(260), ...lpsT(-12.4)]);
  /* 改 ODR 为 1 Hz：从这时起一个周期 */
  assert.ok(s.write(LPS, [0x20, 0x90]));
  s.advance(999_999);
  assert.deepEqual(s.readReg(LPS, 0x27, 1), [0]);
  s.advance(1);
  assert.deepEqual(s.readReg(LPS, 0x27, 1), [0x03]);
});

test('lps25h: REF_P is subtracted from the output (Figure 12); SWRESET restores defaults and self-clears; power-down stops sampling', async () => {
  const s = await one('lps25h', { pressure: 1000 });
  /* REF_P = 10 hPa × 4096 = 40960 */
  assert.ok(s.write(LPS, [0x08 | 0x80, 40960 & 0xff, (40960 >> 8) & 0xff, 0]));
  assert.ok(s.write(LPS, [0x20, 0xc0]));
  s.advance(40_000);
  assert.deepEqual(s.readReg(LPS, 0x28 | 0x80, 3), lpsP(990));
  assert.ok(s.write(LPS, [0x21, 0x04]));
  assert.deepEqual([s.readReg(LPS, 0x21, 1), s.readReg(LPS, 0x20, 1), s.readReg(LPS, 0x08, 1)], [[0], [0], [0]]);
  s.advance(200_000);
  assert.equal(s.state().measurements, 1, 'no sampling after the reset (power-down)');
});

test('lps25h: one-shot (ODR 000) gives data but its conversion time is unmodeled; BDU, interrupts, FIFO and the pre-conversion TEMP_OUT are unmodeled', async () => {
  const s = await one('lps25h', { pressure: 1013.25, temperature: 30 });
  s.readReg(LPS, 0x2b | 0x80, 2);
  assert.equal(s.state().unmodeled, 1, 'TEMP_OUT before any conversion');
  assert.ok(s.write(LPS, [0x20, 0x80]));
  assert.ok(s.write(LPS, [0x21, 0x01]));
  s.advance(0);
  assert.deepEqual(s.readReg(LPS, 0x21, 1), [0], 'ONE_SHOT self-clears');
  assert.deepEqual(s.readReg(LPS, 0x28 | 0x80, 5), [...lpsP(1013.25), ...lpsT(30)]);
  assert.ok(s.write(LPS, [0x20, 0x84]));
  assert.ok(s.write(LPS, [0x23, 0x01]));
  assert.ok(s.write(LPS, [0x2e, 0x20]));
  s.readReg(LPS, 0x11, 1);
  assert.equal(s.state().unmodeled, 6);
});

/* ================================ LPS35HW（DocID029129 Rev 1） ================================ */
const L35 = 0x5d;
/* 3.4 节与表 3：PRESS_OUT = 4096 × hPa − 256 × RPDS（24 位补码），TEMP_OUT = 100 × °C（16 位补码），小端 */
const l35P = (hpa, rpds = 0) => { let v = Math.round(hpa * 4096) - rpds * 256; if (v < 0) v += 2 ** 24; return [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff]; };
const l35T = (c) => { let v = Math.round(c * 100); if (v < 0) v += 65536; return [v & 0xff, v >> 8]; };

test('lps35hw: catalog chip, WHO_AM_I 0xB1, CTRL_REG2 0x10 (IF_ADD_INC) and Table 15 defaults; SUB MSB is ignored', async () => {
  assert.deepEqual(compileDescriptor(DESCRIPTORS.lps35hw).problems, []);
  assert.deepEqual(entry('lps35hw').chips, ['LPS35HW']);
  const s = await one('lps35hw');
  assert.deepEqual(s.readReg(L35, 0x0f, 1), [0xb1]);
  assert.deepEqual(s.readReg(L35, 0x8f, 1), [0xb1]);
  assert.deepEqual(s.readReg(L35, 0x10, 3), [0x00, 0x10, 0x00]);
  assert.equal(s.state().unmodeled, 0);
});

test('lps35hw: 10 Hz samples every 100 ms; RPDS × 256 is subtracted; IF_ADD_INC = 0 stops the increment; data hold in power-down', async () => {
  const s = await one('lps35hw', { pressure: 1001.7, temperature: 23.45 });
  assert.ok(s.write(L35, [0x10, 0x20]));
  s.advance(99_999);
  assert.equal(s.state().measurements, 0);
  s.advance(1);
  assert.deepEqual(s.readReg(L35, 0x28, 5), [...l35P(1001.7), ...l35T(23.45)]);
  /* RPDS = 0x0100 → 65536 LSB = 16 hPa */
  assert.ok(s.write(L35, [0x18, 0x00, 0x01]));
  s.send({ device: 'd', action: 'set', temperature: -17.21 });
  s.advance(100_000);
  assert.deepEqual(s.readReg(L35, 0x28, 5), [...l35P(1001.7, 256), ...l35T(-17.21)]);
  assert.ok(s.write(L35, [0x11, 0x00]));
  assert.deepEqual(s.readReg(L35, 0x2b, 2), [l35T(-17.21)[0], l35T(-17.21)[0]], 'no increment');
  assert.ok(s.write(L35, [0x11, 0x10, 0x00]));
  assert.ok(s.write(L35, [0x10, 0x00]));
  s.send({ device: 'd', action: 'set', temperature: 40 });
  s.advance(500_000);
  assert.deepEqual(s.readReg(L35, 0x2b, 2), l35T(-17.21), 'power-down keeps the last data');
});

test('lps35hw: BDU holds the outputs until PRESS_OUT_H is read (8.5 note b); SWRESET restores the listed registers only', async () => {
  const s = await one('lps35hw', { temperature: 10 });
  assert.ok(s.write(L35, [0x10, 0x52]));
  s.advance(20_000);
  assert.deepEqual(s.readReg(L35, 0x2b, 2), l35T(10));
  s.send({ device: 'd', action: 'set', temperature: 11 });
  s.advance(40_000);
  assert.deepEqual(s.readReg(L35, 0x2b, 2), l35T(10), 'held: PRESS_OUT_H not read since TEMP_OUT');
  s.readReg(L35, 0x28, 3);
  assert.deepEqual(s.readReg(L35, 0x2b, 2), l35T(11));
  assert.ok(s.write(L35, [0x18, 0x05]));
  assert.ok(s.write(L35, [0x11, 0x14]));
  assert.deepEqual([s.readReg(L35, 0x10, 2), s.readReg(L35, 0x18, 1)], [[0x00, 0x10], [0x05]], 'CTRL_REG1/2 back to defaults, RPDS kept');
  const n = s.state().measurements;
  s.advance(200_000);
  assert.equal(s.state().measurements, n, 'power-down after the reset');
});

test('lps35hw: one-shot in power-down gives data but its time is unmodeled; STATUS clearing, LPF, interrupts and FIFO are unmodeled', async () => {
  const s = await one('lps35hw', { pressure: 980, temperature: 5 });
  s.readReg(L35, 0x28, 3);
  assert.equal(s.state().unmodeled, 1, 'outputs before the first conversion');
  assert.ok(s.write(L35, [0x11, 0x11]));
  s.advance(0);
  assert.deepEqual(s.readReg(L35, 0x11, 1), [0x10]);
  assert.deepEqual(s.readReg(L35, 0x28, 5), [...l35P(980), ...l35T(5)]);
  s.readReg(L35, 0x27, 1);
  assert.ok(s.write(L35, [0x10, 0x08]));
  assert.ok(s.write(L35, [0x0b, 0x08]));
  assert.ok(s.write(L35, [0x14, 0x20]));
  s.readReg(L35, 0x33, 1);
  assert.equal(s.state().unmodeled, 7);
});
