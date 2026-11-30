/**
 * [INPUT]: 依赖 src/sim 的 McuPort、电路合同、世界装配与 devices/described 的描述文件；不需要固件、工具链与网络。
 * [OUTPUT]: 离线回归：第二批内置描述文件——SHT4x、SHT2x/HTU21D、HDC1080、ADS1115/ADS1015、INA3221、ADXL345、SGP40 的地址、ID 寄存器、
 *           测量时序（NACK / 时钟延展 / 转换时间）、原始值编码与饱和、可写位与读清标志；以及引擎的参数字节命令、onRead、onPointer、nack。
 * [POS]: test/sim 的描述文件证据，npm test 必跑；预期值按各自数据手册的公式与例题独立算出（CRC 例题、SHT21 图 15/16 的 0x6352/0x64、INA3221 的 −80 mV = C180h、
 *        SGP40 表 10 的参数字与 CRC），不从模型输出回填。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function world(devices) {
  let t = 0;
  const caps = ['gpio-out', 'gpio-in', 'timed-read', 'i2c', 'edges'];
  const hw = { nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0 };
  const port = new McuPort({ engine: 'fake', caps, resolve: (n) => n, hw, buses: { i2c: 1, spi: 1, uart: 1 } });
  port.powered = true;
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices }), port, onEvent: (e) => events.push(e) });
  const bus = port.i2c[0];
  const readN = (n) => Array.from({ length: n }, (_, i) => bus.read(i < n - 1));
  return {
    events,
    advance(us) { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; },
    state: (id = 'd') => w.report()[id].state,
    send(s) { w.send(s); w.pump(); },
    write(addr, bytes) { bus.start(); const ack = bus.connect(addr, true); const acks = ack ? bytes.map((b) => bus.write(b)) : []; bus.stop(); return ack && acks.every(Boolean); },
    read(addr, n) { bus.start(); if (!bus.connect(addr, false)) { bus.stop(); return null; } const out = readN(n); bus.stop(); return out; },
    readReg(addr, reg, n) { bus.start(); bus.connect(addr, true); bus.write(reg); bus.start(); if (!bus.connect(addr, false)) { bus.stop(); return null; } const out = readN(n); bus.stop(); return out; },
  };
}
const one = (type, extra = {}) => world([{ id: 'd', type, pins: { sda: 'SDA', scl: 'SCL' }, ...extra }]);

/* CRC-8 多项式 0x31，初值按芯片（Sensirion SHT3x/SHT4x/SGP40 为 0xFF，SHT2x/HTU21D 为 0x00） */
function crc8(bytes, init) {
  let crc = init;
  for (const b of bytes) { crc ^= b; for (let i = 0; i < 8; i++) crc = crc & 0x80 ? ((crc << 1) ^ 0x31) & 0xff : (crc << 1) & 0xff; }
  return crc;
}
const word = (v, init = 0xff) => [v >> 8, v & 0xff, crc8([v >> 8, v & 0xff], init)];
const be16 = (v) => [(v >> 8) & 0xff, v & 0xff];
const u16 = (v) => (v < 0 ? v + 65536 : v);

/* ================================ SHT4x ================================ */
/* 4.6 节：T = −45 + 175 × S / 65535，RH = −6 + 125 × S / 65535 */
const ST4 = (t) => Math.round(((t + 45) / 175) * 65535);
const SRH4 = (h) => Math.round(((h + 6) / 125) * 65535);

test('sht4x CRC follows Table 7 (0xBEEF → 0x92)', () => assert.equal(crc8([0xbe, 0xef], 0xff), 0x92));

test('sht4x 0xFD: read header NACKs for the typical 6.9 ms, then T and RH with CRC, readable once', async () => {
  const s = await one('sht4x', { temperature: 21.3, humidity: 47.5 });
  s.advance(1000);
  assert.ok(s.write(0x44, [0xfd]));
  s.advance(6899);
  assert.equal(s.read(0x44, 6), null);
  s.advance(1);
  assert.deepEqual(s.read(0x44, 6), [...word(ST4(21.3)), ...word(SRH4(47.5))]);
  assert.equal(s.read(0x44, 6), null, 'data is deleted after the first acknowledged read header');
  assert.deepEqual(s.events.map((e) => e.data), [{ temperature: 21.3, humidity: 47.5, reads: 1 }]);
});

test('sht4x precision levels and heater commands take the Table 5 typical times', async () => {
  const s = await one('sht4x', { address: '0x46' });
  s.advance(300); // tPU typ 0.3 ms
  for (const [cmd, us] of [[0xf6, 3700], [0xe0, 1300], [0x32, 100000 + 6900], [0x1e, 1000000 + 6900]]) {
    s.write(0x46, [cmd]);
    s.advance(us - 1);
    assert.equal(s.read(0x46, 3), null, `0x${cmd.toString(16)} still busy`);
    s.advance(1);
    assert.deepEqual(s.read(0x46, 3), word(ST4(25)), `0x${cmd.toString(16)}`);
  }
  s.write(0x46, [0x39]);
  assert.equal(s.state().heater, '200mW-1s');
});

const unmodeledOf = (s) => s.events.filter((e) => e.device === 'd' && e.kind === 'unmodeled').map((e) => e.data);
const EARLY = 'command before the datasheet maximum busy time elapsed';

/* tSR 只给上限 1 ms（表 5），手册没写复位中收到命令怎么回应：上限之内的命令照常执行并计 unmodeled（带 atUs / maxUs），上限之后是普通命令 */
test('sht4x serial number is two words with CRC; a command inside the 1 ms soft reset bound runs and is counted unmodeled', async () => {
  const s = await one('sht4x', { serial: 0x12345678 });
  s.advance(1000);
  s.write(0x44, [0x89]);
  assert.deepEqual(s.read(0x44, 6), [...word(0x1234), ...word(0x5678)]);
  s.write(0x44, [0x94]);
  s.advance(600);   // Adafruit SHT4x 1.0.5 reset(): delay(1), one FreeRTOS tick on ESP32, can end before 1 ms
  s.write(0x44, [0x89]);
  assert.deepEqual(s.read(0x44, 6), [...word(0x1234), ...word(0x5678)]);
  assert.deepEqual(unmodeledOf(s), [{ reason: EARLY, command: 0x89, atUs: 600, maxUs: 1000 }]);
  assert.equal(s.state().ignored, 0);
  s.write(0x44, [0x94]);
  s.advance(1000);
  s.write(0x44, [0x89]);
  assert.deepEqual(s.read(0x44, 6), [...word(0x1234), ...word(0x5678)]);
  assert.equal(s.state().unmodeled, 1, 'at the bound the command is plain');
});

/* ================================ SHT2x / HTU21D ================================ */
/* 第 6 节：T = −46.85 + 175.72 × S / 2^16，RH = −6 + 125 × S / 2^16；分辨率步长 2^(16 − 位数)，湿度状态位 bit1 = 1 */
const ST2 = (t, bits = 14) => { const step = 2 ** (16 - bits); return Math.round(((t + 46.85) / 175.72) * 65536 / step) * step; };
const SRH2 = (h, bits = 12) => { const step = 2 ** (16 - bits); return (Math.round(((h + 6) / 125) * 65536 / step) * step) | 2; };

test('sht2x / htu21d CRC follows the datasheet examples', () => {
  assert.equal(crc8([0x63, 0x52], 0), 0x64, 'SHT21 Figures 15/16');
  assert.equal(crc8([0xdc], 0), 0x79, 'HTU21D example 0xDC');
  assert.equal(crc8([0x68, 0x3a], 0), 0x7c, 'HTU21D example 0x683A');
  assert.equal(crc8([0x4e, 0x85], 0), 0x6b, 'HTU21D example 0x4E85');
});

test('sht2x reproduces the SHT21 example S_RH = 0x6350 (42.5 %RH) as 0x63 0x52 0x64', async () => {
  const rh = -6 + (125 * 0x6350) / 65536;
  const s = await one('sht2x', { humidity: rh });
  s.advance(15_000);
  s.write(0x40, [0xe5]);
  assert.deepEqual(s.read(0x40, 3), [0x63, 0x52, 0x64], 'hold master: clock stretching answers the early read');
});

test('sht2x no-hold measurement NACKs until the Table 7 typical time; user register resolution changes time and quantization', async () => {
  const s = await one('sht2x', { temperature: 23.71 });
  s.advance(15_000);
  s.write(0x40, [0xf3]);
  s.advance(65_999); // T14 typ 66 ms
  assert.equal(s.read(0x40, 3), null);
  s.advance(1);
  assert.deepEqual(s.read(0x40, 3), word(ST2(23.71), 0));
  s.write(0x40, [0xe7]);
  assert.deepEqual(s.read(0x40, 1), [0x02], 'default user register (Figure 18)');
  s.write(0x40, [0xe6, 0xff]);
  s.write(0x40, [0xe7]);
  assert.deepEqual(s.read(0x40, 1), [0x87], 'bit 6 is read-only, bits 5..3 reserved');
  s.write(0x40, [0xf3]); // RH11/T11: T11 typ 9 ms
  s.advance(8_999);
  assert.equal(s.read(0x40, 3), null);
  s.advance(1);
  assert.deepEqual(s.read(0x40, 3), word(ST2(23.71, 11), 0));
  s.write(0x40, [0xe6]); // a command whose data byte never arrives is dropped
  assert.equal(s.state().user, 0x87);
});

test('sht2x OTP reload (bit 1 = 0) restores defaults before the measurement; soft reset keeps the heater bit', async () => {
  const s = await one('sht2x', { humidity: 61.2 });
  s.advance(15_000);
  s.write(0x40, [0xe6, 0x01]); // RH8/T12, OTP reload enabled
  s.write(0x40, [0xf5]);
  assert.equal(s.state().user, 0x02, 'reloaded to the default before measuring');
  s.advance(22_000 + 2499);
  assert.equal(s.read(0x40, 3), null, 'RH12 typical time plus about 2.5 ms of OTP reload');
  s.advance(1);
  assert.deepEqual(s.read(0x40, 3), word(SRH2(61.2), 0));
  s.write(0x40, [0xe6, 0x86]); // heater on, RH11/T11
  s.write(0x40, [0xfe]);
  s.advance(15_000);
  s.write(0x40, [0xe7]);
  assert.deepEqual(s.read(0x40, 1), [0x06]);
});

/* SHT2x 0.5.6 begin() 软复位后不等待就发测量命令：5.5 节软复位“less than 15 ms”只给上限，手册没写这段时间里是 NACK 还是收下丢弃；
 * 上限之内的命令照常执行并计 unmodeled，atUs 如实给出它离复位只有多久（这里 0 µs：库没按 5.5 节等待，宿主据 unmodeled 知道这次读数没有手册依据） */
test('sht2x a measurement command inside the 15 ms soft reset bound runs and is counted unmodeled with atUs (the SHT2x 0.5.6 begin() + read() sequence)', async () => {
  const s = await one('sht2x');
  s.advance(15_000);
  assert.ok(s.write(0x40, [0xfe]));
  assert.ok(s.write(0x40, [0xf3]), 'write header and command byte are acknowledged');
  s.advance(66_000);
  assert.ok(s.read(0x40, 3), 'the measurement ran');
  assert.deepEqual(unmodeledOf(s), [{ reason: EARLY, command: 0xf3, atUs: 0, maxUs: 15_000 }]);
  assert.equal(s.state().ignored, 0);
  assert.ok(s.write(0x40, [0xfe]));
  s.advance(15_000);
  s.write(0x40, [0xf3]);
  s.advance(66_000);
  assert.ok(s.read(0x40, 3), 'after the reset bound the same command measures');
  assert.equal(s.state().unmodeled, 1);
});

test('htu21d declares HTU20D(F): HPC202 gives the same address, commands, user register, CRC and measuring-time table as HTU21D(F)', async () => {
  const { DESCRIPTORS } = await import('../../src/sim/devices/described/index.mjs');
  assert.deepEqual(DESCRIPTORS.htu21d.chips, ['HTU21D', 'HTU21DF', 'HTU20D', 'HTU20DF']);
  assert.deepEqual(DESCRIPTORS.htu21d.datasheet.map((d) => d.version), ['HPC199_3, October 2013', 'HPC202, April 2018']);
  assert.ok(!DESCRIPTORS.sht2x.chips.some((c) => c.startsWith('HTU')));
});

test('htu21d uses its own typical measuring times (T14 44 ms, RH12 14 ms)', async () => {
  const s = await one('htu21d', { temperature: 24.7, humidity: 32.3 });
  s.advance(15_000);
  s.write(0x40, [0xf3]);
  s.advance(43_999);
  assert.equal(s.read(0x40, 3), null);
  s.advance(1);
  assert.deepEqual(s.read(0x40, 3), word(ST2(24.7), 0));
  s.write(0x40, [0xf5]);
  s.advance(13_999);
  assert.equal(s.read(0x40, 3), null);
  s.advance(1);
  assert.deepEqual(s.read(0x40, 3), word(SRH2(32.3), 0));
});

/* ================================ HDC1080 ================================ */
/* 8.6.1/8.6.2 节：T = 码 / 2^16 × 165 − 40，RH = 码 / 2^16 × 100；14 位左对齐，D1..D0 = 0 */
const HT = (t) => Math.round(((t + 40) / 165) * 65536 / 4) * 4;
const HRH = (h) => Math.round((h / 100) * 65536 / 4) * 4;

test('hdc1080 IDs and configuration reset value', async () => {
  const s = await one('hdc1080', { serial: 0x1abcdef0123 });
  assert.deepEqual(s.readReg(0x40, 0xfe, 2), [0x54, 0x49]);
  assert.deepEqual(s.readReg(0x40, 0xff, 2), [0x10, 0x50]);
  assert.deepEqual(s.readReg(0x40, 0x02, 2), [0x10, 0x00]);
  const serial = 0x1abcdef0123;
  assert.deepEqual(s.readReg(0x40, 0xfb, 2), be16(Math.floor(serial / 2 ** 25) & 0xffff));
  assert.deepEqual(s.readReg(0x40, 0xfc, 2), be16(Math.floor(serial / 2 ** 9) & 0xffff));
  assert.deepEqual(s.readReg(0x40, 0xfd, 2), be16((serial % 512) << 7));
});

test('hdc1080 pointer 00h triggers T then RH (MODE = 1); reads NACK until both are done', async () => {
  const s = await one('hdc1080', { temperature: 25, humidity: 40 });
  assert.ok(s.write(0x40, [0x00]));
  s.advance(6350 + 6500 - 1);
  assert.equal(s.read(0x40, 4), null);
  s.advance(1);
  assert.deepEqual(s.read(0x40, 4), [...be16(HT(25)), ...be16(HRH(40))]);
});

test('hdc1080 MODE = 0 measures one quantity per trigger with the TRES/HRES times; RST restores defaults', async () => {
  const s = await one('hdc1080', { temperature: -10, humidity: 77 });
  s.write(0x40, [0x02, 0x06, 0x00]); // MODE 0, TRES 11 bit, HRES 8 bit
  s.write(0x40, [0x00]);
  s.advance(3649);
  assert.equal(s.read(0x40, 2), null);
  s.advance(1);
  assert.deepEqual(s.read(0x40, 2), be16(HT(-10)));
  s.write(0x40, [0x01]);
  s.advance(2500);
  assert.deepEqual(s.read(0x40, 2), be16(HRH(77)));
  s.write(0x40, [0x02, 0x80, 0x00]);
  assert.deepEqual(s.readReg(0x40, 0x02, 2), [0x10, 0x00]);
});

/* ================================ ADS1115 / ADS1015 ================================ */
test('ads1115 powers up in single-shot power-down with config 8583h; OS starts one 1/DR conversion', async () => {
  const s = await one('ads1115', { ain0: 1.5 });
  assert.deepEqual(s.readReg(0x48, 0x01, 2), [0x85, 0x83]);
  s.write(0x48, [0x01, 0xc3, 0x83]); // OS, AIN0−GND, ±4.096 V, single-shot, 128 SPS
  assert.deepEqual(s.readReg(0x48, 0x01, 2), [0x43, 0x83], 'OS reads 0 while converting');
  s.advance(25 + 1e6 / 128 - 1);
  assert.deepEqual(s.readReg(0x48, 0x00, 2), [0x00, 0x00]);
  s.advance(1);
  assert.deepEqual(s.readReg(0x48, 0x00, 2), be16(Math.round(1.5 / 4.096 * 32768)));
  assert.deepEqual(s.readReg(0x48, 0x01, 2), [0xc3, 0x83]);
});

test('ads1115 differential inputs, PGA and clipping at 7FFFh / 8000h', async () => {
  const s = await one('ads1115', { ain0: 0.3, ain1: 1.2, ain3: 0 });
  const convert = (hi, lo) => { s.write(0x48, [0x01, hi, lo]); s.advance(1e6 / 860 + 25); return s.readReg(0x48, 0x00, 2); };
  assert.deepEqual(convert(0x85, 0xe3), be16(u16(Math.round(-0.9 / 2.048 * 32768))), 'AIN0 − AIN1 = −0.9 V at ±2.048 V');
  assert.deepEqual(convert(0x9b, 0xe3), [0x7f, 0xff], 'AIN0 − AIN3 = 0.3 V at ±0.256 V clips to +FS');
  s.send({ device: 'd', action: 'set', ain1: 0, ain3: 1 });
  assert.deepEqual(convert(0xab, 0xe3), [0x80, 0x00], 'AIN1 − AIN3 = −1 V at ±0.256 V clips to −FS');
});

test('ads1115 continuous mode converts every 1/DR; a new config applies after the current conversion', async () => {
  const s = await one('ads1115', { ain2: 1 });
  s.write(0x48, [0x01, 0x62, 0x03]); // AIN2−GND, ±4.096 V, continuous, 8 SPS
  s.advance(125_000);
  assert.deepEqual(s.readReg(0x48, 0x00, 2), be16(8000));
  s.advance(60_000);
  s.write(0x48, [0x01, 0x64, 0x03]); // ±2.048 V
  s.advance(65_000);
  assert.deepEqual(s.readReg(0x48, 0x00, 2), be16(8000), 'the running conversion finished with ±4.096 V');
  s.advance(125_000);
  assert.deepEqual(s.readReg(0x48, 0x00, 2), be16(16000));
  assert.equal(s.state().measurements, 3);
  s.write(0x48, [0x01, 0x65, 0x03]); // back to single-shot: stops after the current conversion
  s.advance(1_000_000);
  assert.equal(s.state().measurements, 4);
});

test('ads1015 is 12-bit left-justified with its own data rates; threshold low nibbles are read-only', async () => {
  const s = await one('ads1015', { ain0: 1.001 });
  s.write(0x48, [0x01, 0xc3, 0xe3]); // ±4.096 V, 3300 SPS
  s.advance(25 + 1e6 / 3300);
  assert.deepEqual(s.readReg(0x48, 0x00, 2), be16(Math.round(1.001 / 4.096 * 2048) << 4));
  s.write(0x48, [0x03, 0x12, 0x34]);
  assert.deepEqual(s.readReg(0x48, 0x03, 2), [0x12, 0x3f]);
  assert.deepEqual(s.readReg(0x48, 0x02, 2), [0x80, 0x00]);
});

/* ================================ INA3221 ================================ */
test('ina3221 IDs, reset values and the datasheet example −80 mV = C180h', async () => {
  const s = await one('ina3221', { amps1: -0.8, volts1: 12, amps2: 0.25, volts3: 3.3 });
  assert.deepEqual(s.readReg(0x40, 0xfe, 2), [0x54, 0x49]);
  assert.deepEqual(s.readReg(0x40, 0xff, 2), [0x32, 0x20]);
  assert.deepEqual(s.readReg(0x40, 0x00, 2), [0x71, 0x27]);
  assert.deepEqual(s.readReg(0x40, 0x07, 2), [0x7f, 0xf8]);
  s.advance(3 * (1100 + 1100) - 1);
  assert.deepEqual(s.readReg(0x40, 0x01, 2), [0x00, 0x00], 'one cycle of 3 × (1.1 ms + 1.1 ms) not finished');
  s.advance(1);
  assert.deepEqual(s.readReg(0x40, 0x01, 2), [0xc1, 0x80]);
  assert.deepEqual(s.readReg(0x40, 0x02, 2), be16(Math.round(12 / 0.008) * 8));
  assert.deepEqual(s.readReg(0x40, 0x03, 2), be16(Math.round(0.025 / 0.00004) * 8));
  assert.deepEqual(s.readReg(0x40, 0x06, 2), be16(Math.round(3.3 / 0.008) * 8));
  assert.deepEqual(s.readReg(0x40, 0x0f, 2), [0x00, 0x03], 'CVRF set after the cycle');
  assert.deepEqual(s.readReg(0x40, 0x0f, 2), [0x00, 0x02], 'reading Mask/Enable clears CVRF');
});

test('ina3221 averaging is the Figure 7-5 recursive filter; critical flags compare single conversions and clear on read', async () => {
  const s = await one('ina3221', { amps1: 0.8 });
  s.write(0x40, [0x00, 0x42, 0x05]); // CH1 only, AVG 4, CT 140 µs, shunt continuous
  s.write(0x40, [0x07, 0x27, 0x10]); // CH1 critical = 10000 (50 mV)
  s.advance(140);
  assert.deepEqual(s.readReg(0x40, 0x01, 2), be16(Math.round(2000 / 4) * 8), 'first conversion: 0 + (2000 − 0) / 4');
  assert.deepEqual(s.readReg(0x40, 0x0f, 2), be16(0x0200 | 0x0002 | 0x0001), 'CF1 set by the single conversion');
  assert.deepEqual(s.readReg(0x40, 0x0f, 2), [0x00, 0x02]);
  s.advance(140);
  assert.deepEqual(s.readReg(0x40, 0x01, 2), be16(Math.round(500 + (2000 - 500) / 4) * 8));
});

test('ina3221 single-shot runs one cycle; power-down converts nothing; shunt sum follows SCC', async () => {
  const s = await one('ina3221', { amps1: 0.1, amps2: 0.2, amps3: 0.4 });
  s.write(0x40, [0x0f, 0x60, 0x00]); // SCC1 + SCC2
  s.write(0x40, [0x00, 0x70, 0x01]); // shunt single-shot, AVG 1, CT 140 µs
  s.advance(3 * 140);
  assert.deepEqual(s.readReg(0x40, 0x0d, 2), be16((250 + 500) * 2));
  const n = s.state().measurements;
  s.advance(100_000);
  assert.equal(s.state().measurements, n);
  s.write(0x40, [0x00, 0x70, 0x00]); // power-down
  s.advance(100_000);
  assert.equal(s.state().measurements, n);
  assert.equal(s.state().mask & 1, 1, 'power-down does not clear CVRF');
});

/* ================================ ADXL345 ================================ */
test('adxl345 IDs and reset values; standby until Measure, first sample after τ + 1.1 ms', async () => {
  const s = await one('adxl345');
  assert.deepEqual(s.readReg(0x53, 0x00, 1), [0xe5]);
  assert.deepEqual(s.readReg(0x53, 0x2c, 1), [0x0a]);
  assert.deepEqual(s.readReg(0x53, 0x30, 1), [0x02]);
  s.advance(100_000);
  assert.deepEqual(s.readReg(0x53, 0x32, 6), [0, 0, 0, 0, 0, 0]);
  s.write(0x53, [0x2d, 0x08]);
  s.advance(10_000 + 1100 - 1);
  assert.deepEqual(s.readReg(0x53, 0x30, 1), [0x02]);
  s.advance(1);
  assert.deepEqual(s.readReg(0x53, 0x30, 1), [0x82], 'DATA_READY');
  assert.deepEqual(s.readReg(0x53, 0x32, 6), [0x00, 0x00, 0x00, 0x00, 0x00, 0x01], '+1 g on z at ±2 g 10-bit = 256 LSB');
  assert.deepEqual(s.readReg(0x53, 0x30, 1), [0x02], 'reading the data clears DATA_READY');
  s.advance(20_000);
  assert.deepEqual(s.readReg(0x53, 0x30, 1), [0x83], 'new data over unread data sets Overrun');
});

test('adxl345 data format: full resolution, 10-bit ranges, left justify, offsets, clipping, upper-rate LSB', async () => {
  const s = await one('adxl345', { x: -10, y: 3, z: 0 });
  const sample = (format, rate = 0x0a) => { s.write(0x53, [0x2d, 0x00]); s.write(0x53, [0x31, format]); s.write(0x53, [0x2c, rate]); s.write(0x53, [0x2d, 0x08]); s.advance(20_000); return s.readReg(0x53, 0x32, 6); };
  const le = (v) => [u16(v) & 0xff, u16(v) >> 8];
  assert.deepEqual(sample(0x0b), [...le(-2560), ...le(768), ...le(0)], 'full resolution ±16 g: 256 LSB/g');
  assert.deepEqual(sample(0x03), [...le(-320), ...le(96), ...le(0)], '10-bit ±16 g: 32 LSB/g');
  assert.deepEqual(sample(0x00), [...le(-512), ...le(511), ...le(0)], '10-bit ±2 g clips');
  s.send({ device: 'd', action: 'set', x: 1, y: 0.51 });
  assert.deepEqual(sample(0x04).slice(0, 2), le(256 << 6), 'left-justified ±2 g 10-bit: MSB at bit 15');
  assert.deepEqual(sample(0x00, 0x0f).slice(2, 4), le(130), '3200 Hz, ±2 g 10-bit: LSB is always 0 (round(0.51 × 256) = 131)');
  s.write(0x53, [0x20, 0x40]); // OFSZ = 64 × 15.6 mg
  assert.deepEqual(sample(0x08).slice(4, 6), le(Math.round(64 * 0.0156 * 256)));
});

/* ================================ SGP40 ================================ */
test('sgp40 Table 10 parameter words and their CRCs', () => {
  assert.equal(crc8([0x80, 0x00], 0xff), 0xa2);
  assert.equal(crc8([0x66, 0x66], 0xff), 0x93);
  assert.equal(crc8([0x00, 0x00], 0xff), 0x81);
  assert.equal(crc8([0xff, 0xff], 0xff), 0xac);
});

test('sgp40 measure raw signal: 6 parameter bytes, NACK on every header for the typical 25 ms, one word with CRC read once', async () => {
  const s = await one('sgp40', { sraw: 27123 });
  s.advance(400); // Table 3 tPU typ 0.4 ms
  assert.ok(s.write(0x59, [0x26, 0x0f, 0x80, 0x00, 0xa2, 0x66, 0x66, 0x93]));
  assert.equal(s.state().compensated, false);
  s.advance(24_999);
  assert.equal(s.read(0x59, 3), null);
  assert.equal(s.write(0x59, [0x36, 0x82]), false, 'write header NACKs too while measuring');
  s.advance(1);
  assert.deepEqual(s.read(0x59, 4), [...word(27123), 0xff], 'beyond the specified length reads high bits');
  assert.equal(s.read(0x59, 3), null);
  s.write(0x59, [0x26, 0x0f, 0xff, 0xff, 0xac, 0x00, 0x00, 0x81]);
  assert.deepEqual([s.state().compensated, s.state().compensationRh, s.state().compensationT], [true, 100, -45]);
  s.advance(30_000);
  assert.deepEqual(s.read(0x59, 3), word(27123));
  assert.ok(s.write(0x59, [0x26, 0x0f, 0x80, 0x00])); // parameters cut short
  s.advance(30_000);
  assert.equal(s.read(0x59, 3), null, 'a command whose parameters never arrive is not executed');
  assert.equal(s.state().ignored, 1);
});

test('sgp40 self-test (typical 300 ms → 0xD4xx), heater off and serial number (typical 0.1 ms)', async () => {
  const s = await one('sgp40', { serial: 0x0123456789ab });
  s.advance(400);
  s.write(0x59, [0x28, 0x0e]);
  s.advance(299_999);
  assert.equal(s.read(0x59, 3), null);
  s.advance(1);
  assert.deepEqual(s.read(0x59, 3), word(0xd400));
  s.write(0x59, [0x36, 0x82]);
  s.advance(99);
  assert.equal(s.read(0x59, 9), null);
  s.advance(1);
  assert.deepEqual(s.read(0x59, 9), [...word(0x0123), ...word(0x4567), ...word(0x89ab)]);
  s.write(0x59, [0x26, 0x0f, 0x80, 0x00, 0xa2, 0x66, 0x66, 0x93]);
  s.advance(30_000);
  assert.equal(s.state().vocMode, true);
  s.write(0x59, [0x36, 0x15]);
  assert.equal(s.state().vocMode, false);
});

/* 0x202F 不在 SGP40 手册里；实物读到 0x3220 / 0x3240（Adafruit CircuitPython SGP40 issue #19），Sensirion embedded-sgp 给 1000 µs、1 个字 */
test('sgp40 answers the off-datasheet get_feature_set 0x202F with one word + CRC after 1 ms (real-chip readings)', async () => {
  const s = await one('sgp40');
  s.advance(400);
  assert.ok(s.write(0x59, [0x20, 0x2f]));
  s.advance(999);
  assert.equal(s.read(0x59, 3), null, 'NACK while executing');
  s.advance(1);
  assert.deepEqual(s.read(0x59, 3), word(0x3240));
  assert.equal(s.state().unmodeled, 0);
  const older = await one('sgp40', { featureSet: 0x3220 });
  older.advance(400);
  older.write(0x59, [0x20, 0x2f]);
  older.advance(1000);
  assert.deepEqual(older.read(0x59, 3), word(0x3220));
});

/* ================================ 引擎新增形状的编译检查 ================================ */
test('descriptor compiler checks command args, nack and pointer.increment', async () => {
  const { compileDescriptor } = await import('../../src/sim/devices/described/engine.mjs');
  const { DESCRIPTORS } = await import('../../src/sim/devices/described/index.mjs');
  const base = JSON.parse(JSON.stringify(DESCRIPTORS.sgp40));
  base.commands[0].args = 7;
  base.nack = { read: 'run.meas', both: true };
  assert.deepEqual(compileDescriptor(base).problems, ['commands[0].args must be 0..6 data bytes after the command code', 'nack must be {read?: expression, write?: expression}']);
  const reg = JSON.parse(JSON.stringify(DESCRIPTORS.hdc1080));
  reg.pointer.increment = 'word';
  reg.map[0].onRead = [{ reg: 'nope', set: 0 }];
  assert.deepEqual(compileDescriptor(reg).problems, ['map[0].onRead[0]: unknown register "nope"', 'pointer.increment must be "next", "register" or "none"']);
});
