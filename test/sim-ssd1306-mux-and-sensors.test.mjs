/**
 * [INPUT]: 依赖 src/sim/devices/index.mjs、src/sim/world/{circuit,port,world}.mjs；不需要工具链与网络。
 * [OUTPUT]: 离线回归：
 *           1) SSD1306/SSD1312 家族 0xA8 (Multiplex Ratio) 与 0xDA (COM Pins Hardware Configuration) 真实硬件语义与 FMEA FM-14 隔行/截断复现；
 *           2) HX710B（含 HX711/HX710A）芯片型号注册与气压 kPa 24-bit 补码移位读出（25/26/27 脉冲通道与速率切换、满量程钳位、mv 向后兼容）；
 *           3) ACS712（05B/20A/30A）比例式零点 Vcc/2 与灵敏度模拟电压输出、钳位、掉电与注册表零芯片冲突。
 * [POS]: test/ 下的 SSD1306 0xA8/0xDA 与 Round 8 传感器回归套件。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeDevices } from '../src/sim/devices/index.mjs';
import { loadCircuit } from '../src/sim/world/circuit.mjs';
import { McuPort } from '../src/sim/world/port.mjs';
import { createWorld } from '../src/sim/world/world.mjs';

const CAPS = ['gpio-out', 'gpio-in', 'edges', 'i2c', 'spi', 'adc'];

function monoPixelAt(frame, x, y) {
  assert.equal(frame.format, 'mono1-msb-rows');
  const bytes = Buffer.from(frame.data, 'base64');
  const stride = Math.ceil(frame.width / 8);
  return (bytes[y * stride + (x >> 3)] & (0x80 >> (x & 7))) !== 0 ? 1 : 0;
}

async function simBench(devices) {
  let t = 0;
  const analogs = new Map();
  const hw = {
    nowUs: () => t,
    input: () => {},
    adcPin: () => true,
    analog: (pin, volts) => analogs.set(pin, volts),
    boot: () => {},
    halt: () => {},
    idleTo: () => {},
    i2cIndex: () => 0,
    spiIndex: () => 0,
    uartIndex: () => 0,
  };
  const port = new McuPort({ engine: 'fake', caps: CAPS, resolve: (n) => n, hw, buses: { i2c: 1, spi: 1 } });
  port.powered = true;
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices }), port, onEvent: (e) => events.push(e) });
  const bus = port.i2c[0];
  const i2cWrite = (addr, bytes) => {
    bus.start();
    const ack = bus.connect(addr, true);
    const acks = ack ? bytes.map((b) => bus.write(b)) : [];
    bus.stop();
    return ack && acks.every(Boolean);
  };
  const advance = (us) => {
    const end = t + us;
    while (port.nextDueUs() <= end) {
      t = port.nextDueUs();
      port.fireDue();
    }
    t = end;
  };
  return {
    port,
    analogs,
    events,
    i2cWrite,
    advance,
    finish: () => w.finish(),
    state: (id) => w.report()[id].state,
    send: (s) => { w.send(s); w.pump(); },
    pin: (name, level) => port.driver(name, level, null),
    level: (name) => port.level(name),
  };
}

/* ========================================================================== *
 *  1. SSD1306 0xA8 (Multiplex Ratio) & 0xDA (COM Pins Hardware Config)
 * ========================================================================== */

test('ssd1306 FM-14: 0xA8 0x1F blanks lower 32 rows on 128x64; 0xA8 0x1F + 0xDA 0x02 produces real interlaced scanlines', async () => {
  const b = await simBench([{ id: 'o', type: 'ssd1306', pins: { sda: 'SDA', scl: 'SCL' }, width: 128, height: 64 }]);
  // Standard 128x64 init: A8=3Fh (64 mux), DA=12h (Alternative COM)
  assert.equal(b.i2cWrite(0x3c, [0x00, 0xa8, 0x3f, 0xda, 0x12, 0xa1, 0xc8, 0x20, 0x00, 0x21, 0, 0, 0x22, 0, 7, 0xaf]), true);
  // Fill column 0 across all 8 pages (rows 0..63) with 0xFF
  assert.equal(b.i2cWrite(0x3c, [0x40, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), true);
  b.finish();
  const full = b.state('o').frame;
  for (let y = 0; y < 64; y++) assert.equal(monoPixelAt(full, 0, y), 1, `normal 128x64 row ${y} must be lit`);

  // Case A: Wrong multiplex ratio 0xA8 0x1F (32 lines) while keeping 0xDA 0x12 -> lower half rows 32..63 blanked
  b.i2cWrite(0x3c, [0x00, 0xa8, 0x1f]);
  assert.equal(b.state('o').muxRatio, 31);
  b.finish();
  const halfBlank = b.events.filter((e) => e.device === 'o' && e.kind === 'frame').at(-1).data;
  for (let y = 0; y < 32; y++) assert.equal(monoPixelAt(halfBlank, 0, y), 1, `mux=31 upper row ${y} stays lit`);
  for (let y = 32; y < 64; y++) assert.equal(monoPixelAt(halfBlank, 0, y), 0, `mux=31 lower row ${y} must be dark`);

  // Invalid multiplex ratio (< 15, e.g. 0x05) is ignored per SSD1306 datasheet
  b.i2cWrite(0x3c, [0x00, 0xa8, 0x05]);
  assert.equal(b.state('o').muxRatio, 31, 'invalid 0xA8 < 15 must be ignored');

  // Case B (Classic FM-14): 128x64 misconfigured as 128x32 (0xA8 0x1F + 0xDA 0x02 Sequential) -> alternating lit/dark scanlines
  b.i2cWrite(0x3c, [0x00, 0xda, 0x02]);
  assert.equal(b.state('o').comPins, 0x02);
  b.finish();
  const interlaced = b.events.filter((e) => e.device === 'o' && e.kind === 'frame').at(-1).data;
  for (let y = 0; y < 64; y++) {
    const expected = (y & 1) === 0 ? 1 : 0;
    assert.equal(monoPixelAt(interlaced, 0, y), expected, `FM-14 row ${y} must be ${expected} (even lit, odd dark)`);
  }

  // Case C: 0xA8 0x3F + 0xDA 0x02 on 128x64 with only RAM row 1 lit -> shifts to panel row 2 (y=2), RAM row 32 shifts to y=1
  b.i2cWrite(0x3c, [0x00, 0xa8, 0x3f, 0x20, 0x00, 0x21, 0, 0, 0x22, 0, 7]);
  b.i2cWrite(0x3c, [0x40, 0x02, 0, 0, 0, 0x01, 0, 0, 0]); // RAM line 1 (page0 bit1) and RAM line 32 (page4 bit0)
  const misMapped = b.state('o').frame;
  assert.equal(monoPixelAt(misMapped, 0, 2), 1, 'RAM row 1 maps to physical even row y=2 under Sequential on Alt glass');
  assert.equal(monoPixelAt(misMapped, 0, 1), 1, 'RAM row 32 maps to physical odd row y=1 under Sequential on Alt glass');
  assert.equal(monoPixelAt(misMapped, 0, 0), 0);

  // Case D: 0xDA 0x32 (Alternative + COM Left/Right Remap) swaps adjacent even/odd rows on 128x64
  b.i2cWrite(0x3c, [0x00, 0xda, 0x32]);
  const lrRemapped = b.state('o').frame;
  assert.equal(monoPixelAt(lrRemapped, 0, 0), 1, 'RAM row 1 swaps to y=0 when A[5]=1 COM L/R remap enabled');
  assert.equal(monoPixelAt(lrRemapped, 0, 1), 0);
  assert.equal(monoPixelAt(lrRemapped, 0, 33), 1, 'RAM row 32 swaps to y=33 when A[5]=1 COM L/R remap enabled');
});

test('ssd1306 128x32 sequential glass: 0xA8 0x1F + 0xDA 0x02 renders 1:1 cleanly; wrong 0xDA 0x12 compresses rows', async () => {
  const b = await simBench([{ id: 'o', type: 'ssd1306', pins: { sda: 'SDA', scl: 'SCL' }, width: 128, height: 32 }]);
  assert.deepEqual([b.state('o').muxRatio, b.state('o').comPins], [31, 0x02]);
  b.i2cWrite(0x3c, [0x00, 0xa8, 0x1f, 0xda, 0x02, 0xa1, 0xc8, 0x20, 0x02, 0xb0, 0x00, 0x10, 0xaf]);
  b.i2cWrite(0x3c, [0x40, 0x05]); // RAM lines 0 and 2 lit
  assert.equal(monoPixelAt(b.state('o').frame, 0, 0), 1);
  assert.equal(monoPixelAt(b.state('o').frame, 0, 1), 0);
  assert.equal(monoPixelAt(b.state('o').frame, 0, 2), 1);

  // Misconfiguring 128x32 glass with Alternative COM (0xDA 0x12) packs even RAM rows into y=0..15 (line 2 -> y=1)
  b.i2cWrite(0x3c, [0x00, 0xda, 0x12]);
  assert.equal(monoPixelAt(b.state('o').frame, 0, 0), 1);
  assert.equal(monoPixelAt(b.state('o').frame, 0, 1), 1, 'RAM line 2 compresses to y=1 under wrong 0xDA 0x12 on 128x32 glass');
  assert.equal(monoPixelAt(b.state('o').frame, 0, 2), 0);
});

/* ========================================================================== *
 *  2. HX710B (24-bit pressure ADC) & HX711/HX710A chips registration
 * ========================================================================== */

function readHx24(b, sckPin, doutPin, extraPulses = 1) {
  assert.equal(b.level(doutPin), 0, 'DOUT must be LOW (data ready) before clocking');
  let raw = 0;
  for (let i = 0; i < 24; i++) {
    b.pin(sckPin, 1);
    b.advance(2);
    raw = (raw << 1) | (b.level(doutPin) & 1);
    b.pin(sckPin, 0);
    b.advance(2);
  }
  for (let p = 0; p < extraPulses; p++) {
    b.pin(sckPin, 1);
    b.advance(2);
    b.pin(sckPin, 0);
    b.advance(2);
  }
  return raw & 0x800000 ? raw - 0x1000000 : raw;
}

test('hx710b: registers chip HX710B, converts kPa pressure to exact 24-bit twos-complement over 25/26/27 SCK pulses and clamps', async () => {
  const all = describeDevices();
  assert.deepEqual(all.find((d) => d.type === 'hx711').chips, ['HX711']);
  assert.deepEqual(all.find((d) => d.type === 'hx710a').chips, ['HX710A']);
  const desc = all.find((d) => d.type === 'hx710b');
  assert.deepEqual(desc.chips, ['HX710B']);
  assert.ok(desc.setParams.some((p) => p.name === 'kPa' && p.unit === 'kPa'));

  const b = await simBench([{ id: 'p', type: 'hx710b', pins: { dout: 'D4', sck: 'D5' }, kPa: 20 }]);
  b.pin('D5', 0);
  // Wait 4 conversion periods at 10 Hz (400 ms) for initial settle
  b.advance(399_999);
  assert.equal(b.level('D4'), 1, 'still settling before 400 ms');
  b.advance(1);
  assert.equal(b.level('D4'), 0, 'ready at 400 ms');

  // 20 kPa * 0.5 mV/kPa = 10 mV; raw = round((10/1000 / 5) * 128 * 2^24) = 4,294,967
  const expected20 = Math.round((10 / 1000 / 5) * 128 * (1 << 24));
  // 25 pulses -> stays on diff 10 Hz
  assert.equal(readHx24(b, 'D5', 'D4', 1), expected20);
  assert.equal(b.state('p').kPa, 20);
  assert.equal(b.state('p').mv, 10);
  assert.equal(b.state('p').sps, 10);

  // Switch via 27 pulses (3 extra pulses after 24 bits) to diff 40 Hz + set negative pressure (-10 kPa -> -5 mV)
  b.advance(100_000); // next 10 Hz conversion
  b.send({ device: 'p', action: 'set', kPa: -10 });
  const expectedNeg10 = Math.round((-5 / 1000 / 5) * 128 * (1 << 24));
  assert.equal(readHx24(b, 'D5', 'D4', 3), expectedNeg10);
  assert.equal(b.state('p').channel, 'diff');
  assert.equal(b.state('p').sps, 40);

  // After switching to 40 Hz, settles in 4-5 periods (<= 125 ms), then read with 26 pulses (2 extra) to select dvdd-avdd aux
  b.advance(125_000);
  b.send({ device: 'p', action: 'set', aux: -12345 });
  assert.equal(readHx24(b, 'D5', 'D4', 2), expectedNeg10);
  assert.equal(b.state('p').channel, 'dvdd-avdd');
  b.advance(125_000);
  assert.equal(readHx24(b, 'D5', 'D4', 1), -12345);

  // Saturation clamp at +100 kPa (> full-scale ~39.06 kPa) and backward-compatible set({ mv })
  b.send({ device: 'p', action: 'set', kPa: 100 });
  b.advance(500_000);
  assert.equal(readHx24(b, 'D5', 'D4', 1), 0x7fffff, 'over-range clamps to 0x7FFFFF');
  b.send({ device: 'p', action: 'set', mv: 5 });
  assert.equal(b.state('p').kPa, 10, 'setting mv keeps kPa synchronized');
});

/* ========================================================================== *
 *  3. ACS712 (Allegro ACS712ELCTR-05B / 20A / 30A linear Hall current sensor)
 * ========================================================================== */

test('acs712: catalog chipsBy has zero duplicate chips with analog-conditioner, and drives ratiometric Vcc/2 + sensitivity*I', async () => {
  const all = describeDevices();
  const acs = all.find((d) => d.type === 'acs712');
  const cond = all.find((d) => d.type === 'analog-conditioner');
  assert.ok(acs, 'acs712 registered');
  assert.deepEqual(acs.needs, ['adc']);
  assert.deepEqual(acs.pins, ['out']);
  assert.equal(acs.chipsBy.param, 'model');
  assert.ok(acs.chips.includes('ACS712ELCTR-05B'));
  assert.ok(acs.chips.includes('ACS712ELCTR-20A'));
  assert.ok(acs.chips.includes('ACS712ELCTR-30A'));
  const overlap = acs.chips.filter((c) => cond.chips.includes(c));
  assert.deepEqual(overlap, [], 'acs712 chips must not duplicate analog-conditioner chips');

  const b = await simBench([
    { id: 'c05', type: 'acs712', model: '05B', pins: { out: 'A0' } },
    { id: 'c20', type: 'acs712', model: '20A', pins: { out: 'A1' } },
    { id: 'c30', type: 'acs712', model: '30A', pins: { out: 'A2' } },
    { id: 'c45v', type: 'acs712', model: '05B', vcc: 4.5, pins: { out: 'A3' } },
  ]);

  // 0 A -> exact Vcc / 2
  assert.equal(b.analogs.get('A0'), 2.5);
  assert.equal(b.analogs.get('A1'), 2.5);
  assert.equal(b.analogs.get('A2'), 2.5);
  assert.equal(b.analogs.get('A3'), 2.25, 'ratiometric Vcc/2 at 4.5 V');

  // 05B (185 mV/A), 20A (100 mV/A), 30A (66 mV/A)
  b.send({ device: 'c05', action: 'set', current: 5 });
  assert.equal(b.analogs.get('A0'), 3.425);
  b.send({ device: 'c05', action: 'set', current: -5 });
  assert.equal(b.analogs.get('A0'), 1.575);

  b.send({ device: 'c20', action: 'set', current: 10 });
  assert.equal(b.analogs.get('A1'), 3.5);
  b.send({ device: 'c20', action: 'set', current: -10 });
  assert.equal(b.analogs.get('A1'), 1.5);

  b.send({ device: 'c30', action: 'set', current: 20 });
  assert.equal(b.analogs.get('A2'), 3.82);
  b.send({ device: 'c30', action: 'set', current: -20 });
  assert.equal(b.analogs.get('A2'), 1.18);

  // Ratiometric sensitivity at 4.5 V: 0.185 * (4.5/5) = 0.1665 V/A -> 2.25 + 5 * 0.1665 = 3.0825 V
  b.send({ device: 'c45v', action: 'set', current: 5 });
  assert.equal(b.analogs.get('A3'), 3.0825);
  assert.equal(b.state('c45v').sensitivity, 0.1665);

  // Rail clamping & saturation + power cycle
  b.send({ device: 'c05', action: 'set', current: 30 });
  assert.equal(b.analogs.get('A0'), 5);
  assert.equal(b.state('c05').saturated, true);
  b.send({ device: 'c05', action: 'set', current: -30 });
  assert.equal(b.analogs.get('A0'), 0);
  assert.equal(b.state('c05').saturated, true);

  b.send({ device: 'c20', power: false });
  assert.equal(b.analogs.get('A1'), 0);
  b.send({ device: 'c20', power: true });
  assert.equal(b.analogs.get('A1'), 1.5);
});
