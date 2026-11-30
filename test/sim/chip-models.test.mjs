/**
 * [INPUT]: 依赖 src/sim 的 McuPort、电路合同与世界装配，以及新增芯片模型（tcs34725 …）；不需要工具链与网络。
 * [OUTPUT]: 离线回归：总线命令/寄存器语义、时序、物理量编码、中断与保留地址的 unmodeled 报告。
 * [POS]: test/sim 的芯片模型证据，npm test 必跑；预期值按数据手册独立算出，不从模型输出回填。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const ALL_CAPS = ['gpio-out', 'gpio-in', 'edges', 'timed-read', 'pulses', 'adc', 'i2c', 'spi', 'i2s', 'uart', 'wifi', 'ble'];

/* 手动时钟的假引擎：测试自己推进时间、自己当 MCU */
async function world(circuit) {
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0 };
  const port = new McuPort({ engine: 'fake', caps: ALL_CAPS, resolve: (n) => n, hw, buses: { i2c: 1, spi: 1, uart: 1 } });
  port.powered = true;
  const events = [];
  const w = createWorld({ circuit: await loadCircuit(circuit), port, onEvent: (e) => events.push(e) });
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  const send = (s) => { w.send(s); w.pump(); };
  return { port, w, events, advance, send, now: () => t, bus: port.i2c[0], state: (id) => w.report()[id].state };
}

const i2cWrite = (bus, addr, bytes) => { bus.start(); const ack = bus.connect(addr, true); for (const b of bytes) bus.write(b); bus.stop(); return ack; };
const i2cRead = (bus, addr, cmd, n) => {
  bus.start(); bus.connect(addr, true); if (cmd !== null) bus.write(cmd);
  bus.start(); const ack = bus.connect(addr, false);
  const out = ack ? Array.from({ length: n }, (_, i) => bus.read(i < n - 1)) : null;
  bus.stop();
  return out;
};
const unmodeled = (b, id) => b.events.filter((e) => e.device === id && e.kind === 'unmodeled').map((e) => e.data.reason);
const MS = 1000;

/* ================================ TCS34725 (TAOS135, Aug 2012) ================================ */
const tcs = (extra = {}, pins = {}) => world({ devices: [{ id: 'c', type: 'tcs34725', pins: { sda: 'A4', scl: 'A5', ...pins }, ...extra }] });

test('tcs34725: part number picks the address and ID; reset values per Table 3', async () => {
  const b = await tcs();
  assert.equal(i2cRead(b.bus, 0x39, 0x80 | 0x12, 1), null, 'TCS34725 is at 0x29, not 0x39');
  assert.deepEqual(i2cRead(b.bus, 0x29, 0xa0 | 0x00, 2), [0x00, 0xff], 'ENABLE 00h, ATIME FFh');
  assert.deepEqual(i2cRead(b.bus, 0x29, 0x80 | 0x12, 1), [0x44]);
  const other = await tcs({ part: 'TCS34723' });
  assert.deepEqual(i2cRead(other.bus, 0x39, 0x80 | 0x12, 1), [0x4d]);
});

test('tcs34725: PON warm-up, RGBC Init and ATIME integration; counts = rate x gain x steps, clamped at (256-ATIME) x 1024', async () => {
  const b = await tcs({ clear: 100, red: 40, green: 30, blue: 20 });
  // ATIME = 0xF6 → 10 steps (24 ms); AGAIN = 16x.
  i2cWrite(b.bus, 0x29, [0x80 | 0x01, 0xf6]); i2cWrite(b.bus, 0x29, [0x80 | 0x0f, 0x02]);
  i2cWrite(b.bus, 0x29, [0x80 | 0x00, 0x03]);
  // 2.4 ms warm-up + 2.4 ms init + 24 ms ADC = 28.8 ms.
  b.advance(28.7 * MS);
  assert.deepEqual(i2cRead(b.bus, 0x29, 0x80 | 0x13, 1), [0x00], 'no result before the first ADC completes');
  b.advance(0.2 * MS);
  assert.deepEqual(i2cRead(b.bus, 0x29, 0x80 | 0x13, 1), [0x11], 'AVALID, and AINT because APERS = 0 interrupts every cycle (Table 9)');
  // Auto-increment read of all eight data bytes: clear 100*16*10 = 16000 clamps at 10*1024 = 10240 = 0x2800 (Table 6);
  // red 6400 = 0x1900, green 4800 = 0x12C0, blue 3200 = 0x0C80.
  assert.deepEqual(i2cRead(b.bus, 0x29, 0xa0 | 0x14, 8), [0x00, 0x28, 0x00, 0x19, 0xc0, 0x12, 0x80, 0x0c]);
  b.send({ device: 'c', action: 'set', clear: 60 });
  b.advance(26.4 * MS);
  assert.equal(b.state('c').data.clear, 9600, 'next cycle (init + ADC = 26.4 ms): 60 * 16 * 10');

});

test('tcs34725: TYPE 00 reads advance inside the data block 0x14..0x1B (library practice, not Table 4); elsewhere they repeat', async () => {
  const b = await tcs({ clear: 100, red: 40 });
  i2cWrite(b.bus, 0x29, [0x80 | 0x01, 0xf6]); i2cWrite(b.bus, 0x29, [0x80 | 0x00, 0x03]);
  b.advance(30 * MS);
  // 100 * 1 * 10 = 1000 = 0x03E8; red 400 = 0x0190.
  assert.deepEqual(i2cRead(b.bus, 0x29, 0x80 | 0x14, 2), [0xe8, 0x03], 'Adafruit/DFRobot read16 form');
  assert.deepEqual(i2cRead(b.bus, 0x29, 0x80 | 0x14, 4), [0xe8, 0x03, 0x90, 0x01], 'hideakitai 8-byte block form');
  assert.deepEqual(i2cRead(b.bus, 0x29, 0x80 | 0x00, 2), [0x03, 0x03], 'outside the data block: repeated byte (Table 4)');
  assert.deepEqual(unmodeled(b, 'c'), []);
  assert.deepEqual(i2cRead(b.bus, 0x29, 0x80 | 0x1a, 3).length, 3);
  assert.deepEqual(unmodeled(b, 'c'), ['TYPE 00 read continuing past BDATAH (0x1B): no library evidence; repeats 0x1B per Table 4']);
  b.send({ device: 'c', action: 'set', clear: 200 });
  b.advance(30 * MS);
  assert.deepEqual(i2cRead(b.bus, 0x29, 0x80 | 0x15, 1), [0x03], 'high byte still the shadow of the old reading');
  assert.deepEqual(i2cRead(b.bus, 0x29, 0xa0 | 0x14, 2), [0xd0, 0x07], 'auto-increment read');
});

test('tcs34725: WEN wait precedes each cycle; WLONG multiplies it by 12', async () => {
  const b = await tcs();
  i2cWrite(b.bus, 0x29, [0x80 | 0x01, 0xff]); i2cWrite(b.bus, 0x29, [0x80 | 0x03, 0xfe]); i2cWrite(b.bus, 0x29, [0x80 | 0x0d, 0x02]);
  i2cWrite(b.bus, 0x29, [0x80 | 0x00, 0x0b]);
  // warm-up 2.4 + wait 2 * 2.4 * 12 = 57.6 + init 2.4 + ADC 2.4 = 64.8 ms.
  b.advance(64.7 * MS); assert.equal(b.state('c').cycles, 0);
  b.advance(0.2 * MS); assert.equal(b.state('c').cycles, 1);
  assert.equal(b.state('c').waitMs, 57.6);
});

test('tcs34725: clear-channel thresholds with persistence drive open-drain INT; only the special function clears it', async () => {
  const b = await tcs({ clear: 500 }, { int: 'D2' });
  // AILT = 100, AIHT = 300, APERS = 2 consecutive.
  i2cWrite(b.bus, 0x29, [0xa0 | 0x04, 100, 0, 0x2c, 0x01]);
  i2cWrite(b.bus, 0x29, [0x80 | 0x0c, 0x02]);
  i2cWrite(b.bus, 0x29, [0x80 | 0x00, 0x13]);
  b.advance(7.3 * MS);
  assert.deepEqual([b.state('c').cycles, b.state('c').aint], [1, false], 'one out-of-range cycle is not enough');
  b.advance(4.8 * MS);
  assert.deepEqual([b.state('c').aint, b.port.level('D2')], [true, 0]);
  b.send({ device: 'c', action: 'set', clear: 200 });
  b.advance(10 * MS);
  assert.equal(b.state('c').aint, true, 'latched until cleared');
  i2cWrite(b.bus, 0x29, [0xe6]);
  assert.deepEqual([b.state('c').aint, b.port.level('D2')], [false, 1]);
  // Low threshold above high threshold: only the low threshold is evaluated (Interrupts section).
  i2cWrite(b.bus, 0x29, [0xa0 | 0x04, 0x2c, 0x01, 100, 0]);
  i2cWrite(b.bus, 0x29, [0x80 | 0x0c, 0x01]);
  b.send({ device: 'c', action: 'set', clear: 250 });
  b.advance(10 * MS);
  assert.equal(b.state('c').aint, true, '250 < low threshold 300');
});

test('tcs34725: reserved addresses, TYPE 10b and reserved special functions are unmodeled; read-only writes are ignored', async () => {
  const b = await tcs();
  assert.deepEqual(i2cRead(b.bus, 0x29, 0x80 | 0x02, 1), [0]);
  i2cWrite(b.bus, 0x29, [0xc0 | 0x01]);
  i2cWrite(b.bus, 0x29, [0xe0 | 0x01]);
  i2cWrite(b.bus, 0x29, [0x80 | 0x12, 0x00]);
  assert.deepEqual(unmodeled(b, 'c'), ['read of a reserved register address', 'reserved command TYPE 10b', 'reserved special function']);
  assert.equal(b.state('c').ignored, 1);
  assert.deepEqual(i2cRead(b.bus, 0x29, 0x80 | 0x12, 1), [0x44]);
  // A byte without CMD writes to the last valid command address.
  i2cWrite(b.bus, 0x29, [0x80 | 0x01, 0xc0]); i2cWrite(b.bus, 0x29, [0x55]);
  assert.equal(b.state('c').atime, 0x55);
});

test('tcs34725: an unpowered sensor NACKs; power-on resets the registers', async () => {
  const b = await tcs();
  i2cWrite(b.bus, 0x29, [0x80 | 0x01, 0xc0]);
  b.send({ device: 'c', power: false });
  assert.equal(i2cWrite(b.bus, 0x29, [0x80]), false);
  b.send({ device: 'c', power: true });
  assert.deepEqual(i2cRead(b.bus, 0x29, 0x80 | 0x01, 1), [0xff]);
});

/* ================================ AS5600 ([v1-06] 2018-Jun-20) ================================ */
const enc = (extra = {}) => world({ devices: [{ id: 'm', type: 'as5600', pins: { sda: 'A4', scl: 'A5' }, ...extra }] });
const word16 = ([hi, lo]) => (hi << 8) | lo;

test('as5600: RAW ANGLE = angle / 360 x 4096; ANGLE follows ZPOS; MD/ML/MH from field and AGC', async () => {
  const b = await enc({ angle: 90, field: 60, agc: 128 });
  assert.equal(word16(i2cRead(b.bus, 0x36, 0x0c, 2)), 1024);
  assert.equal(word16(i2cRead(b.bus, 0x36, 0x0e, 2)), 1024, 'full range: ANGLE = RAW');
  assert.deepEqual(i2cRead(b.bus, 0x36, 0x0b, 1), [0x20], 'MD only');
  i2cWrite(b.bus, 0x36, [0x01, 0x01, 0x00]); // ZPOS = 256 (22.5 deg)
  assert.equal(word16(i2cRead(b.bus, 0x36, 0x0e, 2)), 768);
  assert.equal(word16(i2cRead(b.bus, 0x36, 0x01, 2)), 256);
  b.send({ device: 'm', action: 'set', agc: 255 }); assert.deepEqual(i2cRead(b.bus, 0x36, 0x0b, 1), [0x30], 'ML: maximum gain (magnet too weak)');
  b.send({ device: 'm', action: 'set', agc: 0 }); assert.deepEqual(i2cRead(b.bus, 0x36, 0x0b, 1), [0x28], 'MH: minimum gain (magnet too strong)');
  b.send({ device: 'm', action: 'set', field: 5 }); assert.deepEqual(i2cRead(b.bus, 0x36, 0x0b, 1), [0x00], 'below Bz_ERROR 8 mT');
  assert.equal(word16(i2cRead(b.bus, 0x36, 0x0c, 2)), 1024, 'last value with a magnet');
  assert.deepEqual(unmodeled(b, 'm'), ['no magnet (MD = 0): the datasheet does not define the angle and magnitude registers']);
  const low = await enc({ supply: '3.3V', agc: 200 });
  assert.deepEqual(i2cRead(low.bus, 0x36, 0x1a, 1), [128], '3.3 V AGC range 0-128');
});

test('as5600: narrowed range scales ANGLE to 4096 and splits the excluded arc at its middle', async () => {
  const b = await enc({ angle: 45 });
  i2cWrite(b.bus, 0x36, [0x01, 0x00, 0x00, 0x08, 0x00]); // ZPOS 0, MPOS 2048 (180 deg) in one page write
  assert.equal(word16(i2cRead(b.bus, 0x36, 0x0e, 2)), 1024, '45 deg of 180 deg = 1024 of 4096');
  b.send({ device: 'm', action: 'set', angle: 200 }); assert.equal(word16(i2cRead(b.bus, 0x36, 0x0e, 2)), 4095);
  b.send({ device: 'm', action: 'set', angle: 300 }); assert.equal(word16(i2cRead(b.bus, 0x36, 0x0e, 2)), 0);
});

test('as5600: ANGLE/RAW/MAGNITUDE re-read without a pointer write only when the pointer starts at the high byte', async () => {
  const b = await enc({ angle: 180, magnitude: 1500 });
  i2cRead(b.bus, 0x36, 0x0c, 2);
  b.send({ device: 'm', action: 'set', angle: 270 });
  assert.deepEqual(i2cRead(b.bus, 0x36, null, 4), [0x0c, 0x00, 0x0c, 0x00], 'pointer returns to 0x0C');
  assert.deepEqual(i2cRead(b.bus, 0x36, 0x1b, 2), [0x05, 0xdc]);
  // Starting at the low byte of RAW ANGLE increments normally into ANGLE.
  assert.deepEqual(i2cRead(b.bus, 0x36, 0x0d, 3), [0x00, 0x0c, 0x00]);
});

test('as5600: invalid word addresses NACK, read zero and keep incrementing; data to them is not stored', async () => {
  const b = await enc();
  b.bus.start(); b.bus.connect(0x36, true);
  assert.equal(b.bus.write(0x09), false, 'invalid word address not acknowledged');
  assert.equal(b.bus.write(0x55), false, '0x09 is invalid: NACK, not stored');
  assert.equal(b.bus.write(0x55), false, '0x0A is invalid');
  assert.equal(b.bus.write(0x77), true, 'pointer reached 0x0B (STATUS, valid, read-only)');
  b.bus.stop();
  assert.deepEqual(i2cRead(b.bus, 0x36, 0x09, 3), [0, 0, 0x20]);
  assert.equal(b.state('m').ignored, 1);
  // CONF PM = LPM2: the angle is refreshed every 20 ms.
  i2cWrite(b.bus, 0x36, [0x07, 0x00, 0x02]);
  b.send({ device: 'm', action: 'set', angle: 90 });
  assert.equal(word16(i2cRead(b.bus, 0x36, 0x0c, 2)), 0, 'still the last poll');
  b.advance(20 * MS);
  assert.equal(word16(i2cRead(b.bus, 0x36, 0x0c, 2)), 1024);
  i2cWrite(b.bus, 0x36, [0xff, 0x80]);
  assert.deepEqual(unmodeled(b, 'm'), ['BURN_ANGLE: OTP programming is not persisted']);
  b.send({ device: 'm', power: false });
  assert.equal(i2cWrite(b.bus, 0x36, [0x0c]), false, 'unpowered: NACK');
});

/* ================================ BMP388 (BST-BMP388-DS001-07, Rev 1.7) ================================ */
import { bmp388Compensate } from '../../src/sim/devices/input/bmp388.mjs';

const baro = (extra = {}, pins = {}) => world({ devices: [{ id: 'p', type: 'bmp388', pins: { sda: 'A4', scl: 'A5', ...pins }, ...extra }] });
/* Calibration as a host driver reads it (Table 23, little endian) and the appendix 9.1 scaling. */
function hostCalib(bytes) {
  const u16 = (i) => bytes[i] | (bytes[i + 1] << 8); const s16 = (i) => (u16(i) << 16) >> 16; const s8 = (i) => (bytes[i] << 24) >> 24;
  return {
    t1: u16(0) / 2 ** -8, t2: u16(2) / 2 ** 30, t3: s8(4) / 2 ** 48, p1: (s16(5) - 2 ** 14) / 2 ** 20, p2: (s16(7) - 2 ** 14) / 2 ** 29, p3: s8(9) / 2 ** 32,
    p4: s8(10) / 2 ** 37, p5: u16(11) / 2 ** -3, p6: u16(13) / 2 ** 6, p7: s8(15) / 2 ** 8, p8: s8(16) / 2 ** 15, p9: s16(17) / 2 ** 48, p10: s8(19) / 2 ** 48, p11: s8(20) / 2 ** 65,
  };
}
const u24 = (b, i) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16);

test('bmp388: chip ID, reset values, por_detected read-clear and the trimming block', async () => {
  const b = await baro();
  assert.equal(i2cRead(b.bus, 0x76, 0x00, 1), null, 'SDO high by default: 0x77');
  assert.deepEqual(i2cRead(b.bus, 0x77, 0x00, 1), [0x50]);
  assert.deepEqual(i2cRead(b.bus, 0x77, 0x04, 6), [0x00, 0x00, 0x80, 0x00, 0x00, 0x80], 'DATA reset 0x800000');
  assert.deepEqual(i2cRead(b.bus, 0x77, 0x1c, 1), [0x02], 'OSR reset');
  assert.deepEqual(i2cRead(b.bus, 0x77, 0x10, 1), [0x01]);
  assert.deepEqual(i2cRead(b.bus, 0x77, 0x10, 1), [0x00], 'cleared on read');
  const trim = i2cRead(b.bus, 0x77, 0x31, 21);
  // The Bosch example set (community post "BMP388 API introduction"): T1 = 27402.
  assert.equal(trim[0] | (trim[1] << 8), 27402);
  // Drivers' CRC-8 over 0x31..0x45: poly 0x1D, seed 0xFF, final XOR 0xFF.
  let crc = 0xff;
  for (let d of trim) for (let i = 0; i < 8; i++) { const x = (crc ^ d) & 0x80; crc = (crc << 1) & 0xff; d = (d << 1) & 0xff; if (x) crc ^= 0x1d; }
  assert.deepEqual(i2cRead(b.bus, 0x77, 0x30, 1), [crc ^ 0xff]);
});

test('bmp388: forced conversion time per §3.9.2, return to sleep, drdy cleared by a data read; host compensation recovers the inputs', async () => {
  const b = await baro({ temperature: 21.5, pressure: 1002.5 });
  const calib = hostCalib(i2cRead(b.bus, 0x77, 0x31, 21));
  // OSR: osr_p x8 (011), osr_t x1; PWR_CTRL press_en | temp_en | forced (01), written as address/data pairs.
  i2cWrite(b.bus, 0x77, [0x1c, 0x03, 0x1b, 0x13]);
  // 234 + (392 + 8 * 2000) + (313 + 2000) = 18939 us.
  b.advance(18938);
  assert.deepEqual(i2cRead(b.bus, 0x77, 0x03, 1), [0x10], 'cmd_rdy only, still converting');
  b.advance(2);
  assert.deepEqual(i2cRead(b.bus, 0x77, 0x03, 1), [0x70]);
  assert.deepEqual(i2cRead(b.bus, 0x77, 0x1b, 1), [0x03], 'mode back to sleep');
  const data = i2cRead(b.bus, 0x77, 0x04, 6);
  assert.deepEqual(i2cRead(b.bus, 0x77, 0x03, 1), [0x10]);
  const up = u24(data, 0); const ut = u24(data, 3);
  assert.equal(up % 32, 0, 'x8: 19-bit resolution (step 2^5 in the 24-bit register)');
  assert.equal(ut % 256, 0, 'x1: 16-bit resolution');
  const host = bmp388Compensate(calib, ut, up);
  assert.ok(Math.abs(host.temperature - 21.5) <= 0.0026, String(host.temperature));
  assert.ok(Math.abs(host.pressure - 100250) <= 0.17, String(host.pressure));
});

test('bmp388: normal mode at ODR, drdy interrupt on INT (push-pull active high, 2.5 ms when not latched), IIR first sample passes', async () => {
  const b = await baro({}, { int: 'D2' });
  // INT_CTRL drdy_en; ODR 0x02 (20 ms); CONFIG iir coef 3; normal mode.
  i2cWrite(b.bus, 0x77, [0x19, 0x42, 0x1d, 0x02, 0x1f, 0x04, 0x1c, 0x00, 0x1b, 0x33]);
  const t = 234 + 2392 + 2313;
  b.advance(t);
  assert.equal(b.port.level('D2'), 1);
  b.advance(2500);
  assert.equal(b.port.level('D2'), 0, 'not latched: released after 2.5 ms');
  assert.deepEqual(i2cRead(b.bus, 0x77, 0x11, 1), [0x08]);
  assert.deepEqual(i2cRead(b.bus, 0x77, 0x11, 1), [0x00], 'INT_STATUS cleared on read');
  b.advance(20000);
  assert.equal(b.state('p').conversions, 2);
  const first = b.state('p').rawPressure;
  b.send({ device: 'p', action: 'set', pressure: 900 });
  b.advance(20000);
  // IIR acts on ADC codes (§3.4.3): new = (old * 3 + adc) / 4. A fresh sensor at 900 hPa shows the unfiltered code (first sample passes).
  const fresh = await baro({ pressure: 900 });
  i2cWrite(fresh.bus, 0x77, [0x1d, 0x02, 0x1f, 0x04, 0x1c, 0x00, 0x1b, 0x33]);
  fresh.advance(t);
  const adc = fresh.state('p').rawPressure;
  assert.ok(Math.abs(b.state('p').rawPressure - (first * 3 + adc) / 4) <= 0.5, `${b.state('p').rawPressure} vs ${(first * 3 + adc) / 4}`);
});

test('bmp388: soft reset restores defaults; FIFO and unknown commands are unmodeled; unpowered NACK', async () => {
  const b = await baro();
  i2cWrite(b.bus, 0x77, [0x1c, 0x2d, 0x17, 0x01, 0x7e, 0x34]);
  assert.deepEqual(unmodeled(b, 'p'), ['FIFO mode is not modelled; FIFO_LENGTH stays 0', 'extmode_en_middle is not described by the datasheet']);
  i2cWrite(b.bus, 0x77, [0x7e, 0xb6]);
  assert.deepEqual(i2cRead(b.bus, 0x77, 0x1c, 1), [0x02]);
  assert.deepEqual(i2cRead(b.bus, 0x77, 0x7e, 1), [0x00], 'CMD reads 0');
  b.send({ device: 'p', power: false });
  assert.equal(i2cWrite(b.bus, 0x77, [0x00]), false);
});

/* ================================ ENS160 (Datasheet Version 1.3, SC-001224-DS-9) ================================ */
const air = (extra = {}, pins = {}) => world({ devices: [{ id: 'a', type: 'ens160', pins: { sda: 'A4', scl: 'A5', ...pins }, ...extra }] });
const S = 1e6;
const misrOf = (bytes, start = 0) => bytes.reduce((m, d) => { const x = ((m << 1) ^ d) & 0xff; return m & 0x80 ? x ^ 0x1d : x; }, start);

test('ens160: PART_ID, IDLE reset mode, GET_APPVER into GPR_READ with NEWGPR, CLRGPR; commands only act in IDLE', async () => {
  const b = await air({ appVersion: '5.4.6' });
  assert.equal(i2cRead(b.bus, 0x52, 0x00, 1), null, 'ADDR high by default: 0x53');
  assert.deepEqual(i2cRead(b.bus, 0x53, 0x00, 2), [0x60, 0x01]);
  assert.deepEqual(i2cRead(b.bus, 0x53, 0x10, 1), [0x01]);
  i2cWrite(b.bus, 0x53, [0x12, 0x0e]);
  assert.equal(i2cRead(b.bus, 0x53, 0x20, 1)[0] & 0x01, 0x01, 'NEWGPR');
  assert.deepEqual(i2cRead(b.bus, 0x53, 0x4c, 3), [5, 4, 6]);
  assert.equal(i2cRead(b.bus, 0x53, 0x20, 1)[0] & 0x01, 0, 'cleared by the first GPR_READ read');
  i2cWrite(b.bus, 0x53, [0x12, 0xcc]);
  assert.deepEqual(i2cRead(b.bus, 0x53, 0x4c, 3), [0, 0, 0]);
  i2cWrite(b.bus, 0x53, [0x10, 0x02, 0x12, 0x0e]);
  assert.deepEqual(i2cRead(b.bus, 0x53, 0x4c, 3), [0, 0, 0], 'ignored outside IDLE');
});

test('ens160: STANDARD publishes AQI/TVOC/eCO2 with NEWDAT, the MISR follows every 0x20..0x37 read, warm-up validity for 3 minutes', async () => {
  const b = await air({ aqi: 3, tvoc: 420, eco2: 950, periodMs: 1000 }, { int: 'D2' });
  i2cWrite(b.bus, 0x53, [0x11, 0x23]); // INTEN | INTDAT | push-pull, active low (the datasheet's typical setting)
  i2cWrite(b.bus, 0x53, [0x10, 0x02]);
  b.advance(1 * S);
  assert.equal(b.port.level('D2'), 0, 'INTn asserted (active low)');
  const status = i2cRead(b.bus, 0x53, 0x20, 1)[0];
  assert.equal(status, 0x80 | (1 << 2) | 0x02, 'STATAS, validity 1 (warm-up), NEWDAT');
  const data = i2cRead(b.bus, 0x53, 0x21, 5);
  assert.deepEqual(data, [3, 420 & 0xff, 420 >> 8, 950 & 0xff, 950 >> 8]);
  assert.equal(b.port.level('D2'), 1, 'released when NEWDAT clears');
  assert.deepEqual(i2cRead(b.bus, 0x53, 0x38, 1), [misrOf([status, ...data])]);
  b.send({ device: 'a', action: 'set', eco2: 1600, aqi: 4 });
  b.advance(180 * S);
  assert.equal((i2cRead(b.bus, 0x53, 0x20, 1)[0] >> 2) & 3, 0, 'normal operation after 3 minutes');
  assert.deepEqual(i2cRead(b.bus, 0x53, 0x21, 1), [4]);
  const fresh = await air({ conditioned: false, uptimeS: 600 });
  assert.equal(fresh.state('a').validity, 2, 'initial start-up during the first hour');
});

test('ens160: TEMP_IN/RH_IN take effect on the MSB write and show in DATA_T/DATA_RH; invalid OPMODE sets STATER; deep sleep and power', async () => {
  const b = await air();
  assert.deepEqual(i2cRead(b.bus, 0x53, 0x30, 4), [0x8a, 0x4a, 0x00, 0x64], '25 °C, 50 %RH defaults');
  const t = Math.round((30 + 273.15) * 64); const h = 40 * 512;
  i2cWrite(b.bus, 0x53, [0x13, t & 0xff]);
  assert.deepEqual(i2cRead(b.bus, 0x53, 0x30, 2), [0x8a, 0x4a], 'LSB alone does not update');
  i2cWrite(b.bus, 0x53, [0x14, t >> 8, h & 0xff, h >> 8]);
  assert.deepEqual(i2cRead(b.bus, 0x53, 0x30, 4), [t & 0xff, t >> 8, h & 0xff, h >> 8]);
  i2cWrite(b.bus, 0x53, [0x10, 0x03]);
  assert.equal(i2cRead(b.bus, 0x53, 0x20, 1)[0] & 0x40, 0x40, 'STATER');
  assert.deepEqual(unmodeled(b, 'a'), ['OPMODE value outside Table 18']);
  i2cWrite(b.bus, 0x53, [0x10, 0x00, 0x11, 0x23]);
  assert.deepEqual(i2cRead(b.bus, 0x53, 0x11, 1), [0x00], 'deep sleep answers only OPMODE writes');
  b.send({ device: 'a', power: false });
  assert.equal(i2cWrite(b.bus, 0x53, [0x10]), false);
});

/* ================================ PAJ7620U2 (Product Datasheet Version 1.5, 05 Jan 2022) ================================ */
const gest = (extra = {}, pins = {}) => world({ devices: [{ id: 'g', type: 'paj7620', pins: { sda: 'A4', scl: 'A5', ...pins }, ...extra }] });
const wakeUp = (b) => { b.advance(700); i2cWrite(b.bus, 0x73, []); b.advance(400); };

test('paj7620: no ACK before T1; the wake-up access itself is not acknowledged; an access inside T2 is served and reported', async () => {
  const b = await gest();
  b.advance(600);
  assert.equal(i2cWrite(b.bus, 0x73, [0xef, 0x00]), false, 'before T1 = 700 us: no wake-up');
  b.advance(100);
  assert.equal(i2cWrite(b.bus, 0x73, [0xef, 0x00]), false, 'wake-up command, no ack until ready');
  b.advance(100);
  assert.deepEqual(i2cRead(b.bus, 0x73, 0x00, 3), [0x20, 0x76, 0x01]);
  assert.deepEqual(unmodeled(b, 'g'), ['access within T2 (400 us) after the wake-up command: the datasheet requires the host to wait and does not define the chip behaviour']);
  assert.equal(b.state('g').nacked, 2);
  const late = await gest();
  wakeUp(late);
  assert.deepEqual(i2cRead(late.bus, 0x73, 0x00, 1), [0x20]);
  assert.deepEqual(unmodeled(late, 'g'), [], 'a host that waits T2 sees no report');
});

test('paj7620: bank select, enable in bank 1 0x72, injected gesture appears after one 120 Hz update, read-clear, mask and INT (open drain, low active)', async () => {
  const b = await gest({}, { int: 'D2' });
  wakeUp(b);
  i2cWrite(b.bus, 0x73, [0xef, 0x01]); i2cWrite(b.bus, 0x73, [0x72, 0x01]);
  assert.deepEqual(i2cRead(b.bus, 0x73, 0x7f, 1), [0x01], 'bank 1 mirror of the bank select');
  i2cWrite(b.bus, 0x73, [0xef, 0x00]);
  b.send({ device: 'g', action: 'gesture', name: 'right' });
  b.advance(8000);
  assert.deepEqual(i2cRead(b.bus, 0x73, 0x43, 1), [0x00], 'not before the next update');
  b.advance(400);
  assert.equal(b.port.level('D2'), 0);
  assert.deepEqual(i2cRead(b.bus, 0x73, 0x43, 2), [0x08, 0x00], 'Bit[3] Right (§7.4)');
  assert.deepEqual(i2cRead(b.bus, 0x73, 0x43, 1), [0x00], 'cleared after readout (R_MCU_IntFlagGClr)');
  assert.equal(b.port.level('D2'), 1);
  b.send({ device: 'g', action: 'gesture', name: 'wave' }); b.advance(8400);
  assert.deepEqual(i2cRead(b.bus, 0x73, 0x44, 1), [0x01]);
  i2cWrite(b.bus, 0x73, [0x41, 0xfe]); // mask Up
  b.send({ device: 'g', action: 'gesture', name: 'up' }); b.advance(8400);
  assert.deepEqual(i2cRead(b.bus, 0x73, 0x43, 1), [0x00], 'masked by R_Int_1_En');
});

test('paj7620: suspend with 0x03 = 0x00 needs a new wake-up; gestures while disabled are unmodeled; unknown gesture names fail', async () => {
  const b = await gest();
  wakeUp(b);
  b.send({ device: 'g', action: 'gesture', name: 'left' }); b.advance(8400);
  assert.deepEqual(unmodeled(b, 'g'), ['gesture while the sensor is not awake and enabled (bank 1, 0x72)']);
  i2cWrite(b.bus, 0x73, [0x03, 0x00]);
  assert.equal(i2cWrite(b.bus, 0x73, []), false, 'suspended: the wake-up access is not acknowledged');
  assert.equal(b.state('g').state, 'waking');
  b.advance(400);
  assert.deepEqual(i2cRead(b.bus, 0x73, 0x00, 1), [0x20]);
  await assert.rejects(world({ devices: [{ id: 'g', type: 'paj7620', pins: { sda: 'A4', scl: 'A5' } }], stimuli: [{ at: '1ms', device: 'g', action: 'gesture', name: 'jump' }] }), /gesture name must be one of/);
});
