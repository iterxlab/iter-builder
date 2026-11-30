/**
 * [INPUT]: Real Arduino libraries (versions pinned below) and the controller / sensor models added for the catalogue's unmodelled chips.
 * [OUTPUT]: UNO firmware evidence: bus answers at the right address only, frames and drawn text areas for the display controllers.
 *           The ESP32-C3 halves are not run: the models are proven here, the C3 shim's Wire/SPI call shapes keep one representative each
 *           (test/sim/CLAUDE.md), and ESP text takeover on SSD1306 / U8g2 is proven in firmware.test.mjs.
 * [POS]: Chip-model firmware regression; ITERB_E2E=1 enables it. Run one file at a time (memory).
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';
import { BMP388_TRIM, bmp388Compensate } from '../../src/sim/devices/input/bmp388.mjs';

const enabled = process.env.ITERB_E2E === '1';
const boards = [
  { label: 'UNO', fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', i2c: { sda: 'A4', scl: 'A5' }, pin: (n) => 'D' + n },
];

/* Library pins: the versions other firmware tests in this repository already use, so one library cache serves all. */
const U8G2 = 'U8g2@2.36.19';
const GFX = 'Adafruit GFX Library@1.13.0';
const BUSIO = 'Adafruit BusIO@1.17.4';
const SSD1306_LIB = 'Adafruit SSD1306@2.5.17';
const ST77XX = 'Adafruit ST7735 and ST7789 Library@1.12.0';
/* The most used Arduino driver for each sensor (Arduino Library Manager, latest release on 2026-11-15). */
const TCS34725_LIB = 'Adafruit TCS34725@1.4.4';

async function run(board, name, { devices, lockedLibraries, stimuli = [], script = [], duration = '4s', bus = true }) {
  const { fqbn, platformVersion } = board;
  const ctx = await createContext({ quiet: true });
  const control = {}; const events = [];
  let output = ''; let next = 0;
  const sketch = fileURLToPath(new URL('./sketches/cm_' + name + '/', import.meta.url));
  const r = await simulate(ctx, {
    sketch, fqbn, platformVersion, lockedLibraries, duration, until: 'CM done', control,
    onSerial(chunk) {
      output += chunk;
      while (script[next]?.match.test(output)) {
        for (const input of script[next++].send) control.send(input);
      }
    },
    onDeviceEvent: (e) => events.push(e),
    circuit: { devices: [...devices, ...(bus ? [{ id: 'bus', type: 'i2c-monitor', pins: board.i2c }] : [])], stimuli },
  });
  assert.equal(r.stoppedBy, 'until', r.serial);
  assert.equal(next, script.length, r.serial);
  assert.equal(r.devices.part.level, 'device');
  return { r, events };
}

function busResponds(r, right, wrong) {
  const { addresses } = r.devices.bus.state;
  assert.ok(addresses[right]?.acked > 0, JSON.stringify(addresses));
  if (wrong === undefined) return;
  assert.ok(addresses[wrong]?.nacked > 0, JSON.stringify(addresses));
  assert.equal(addresses[wrong].acked, 0, JSON.stringify(addresses));
}

const litPixels = (frame) => {
  const bits = Buffer.from(frame.data, 'base64'); const out = []; const stride = Math.ceil(frame.width / 8);
  for (let y = 0; y < frame.height; y++) for (let x = 0; x < frame.width; x++) if (bits[y * stride + (x >> 3)] & (0x80 >> (x & 7))) out.push([x, y]);
  return out;
};
const key = ([x, y]) => x + ',' + y;

/* Display frame + text evidence: the corners are exactly the drawn pixels; every other lit pixel lies inside the drawn string's area (AVR has no text facts). */
function checkMonoFrame(r, { corners, text, area, unmodeled }) {
  const state = r.devices.part.state;
  assert.equal(state.on, true);
  assert.equal(state.unmodeled, unmodeled.length, JSON.stringify(state));
  const lit = litPixels(state.frame);
  const set = new Set(lit.map(key));
  for (const c of corners) assert.ok(set.has(key(c)), 'corner ' + c + ' lit');
  const rest = lit.filter((p) => !corners.some((c) => key(c) === key(p)));
  if (!text) { assert.deepEqual(rest, []); return; }
  assert.ok(rest.length > 0, 'text pixels reached the panel');
  const [x0, y0, x1, y1] = area;
  assert.deepEqual(rest.filter(([x, y]) => x < x0 || x > x1 || y < y0 || y > y1), [], 'text pixels stay in the string area');
}

for (const board of boards) {
  const { label, i2c } = board;
  /* SSD1315 Rev 1.1 Appendix IV: U8g2's SSD1315 init sends ADh 10h (internal IREF), a two-byte command SSD1306 does not have. */
  test(label + ': SSD1315 with U8g2 SSD1315 driver: corners, text, wrong address unanswered, IREF consumed', { skip: !enabled }, async () => {
    const { r } = await run(board, 'ssd1315_u8g2', { lockedLibraries: [U8G2], devices: [{ id: 'part', type: 'ssd1315', pins: i2c }] });
    busResponds(r, '0x3c', '0x3d');
    checkMonoFrame(r, { corners: [[0, 0], [127, 0], [0, 63], [127, 63]], text: 'SSD1315', area: [30, 30, 72, 41], unmodeled: [] });
  });

  test(label + ': SSD1309 with U8g2 SSD1309 NONAME0 driver: corners, text, wrong address unanswered', { skip: !enabled }, async () => {
    const { r } = await run(board, 'ssd1309_u8g2', { lockedLibraries: [U8G2], devices: [{ id: 'part', type: 'ssd1309', pins: i2c }] });
    busResponds(r, '0x3c', '0x3d');
    checkMonoFrame(r, { corners: [[0, 0], [127, 0], [0, 63], [127, 63]], text: 'SSD1309', area: [30, 30, 72, 41], unmodeled: [] });
    assert.equal(r.devices.part.state.locked, false);
  });

  /* 0.42" SSD1315 72x40 modules are wired to SEG28..SEG99; U8g2 drives them with its SSD1306 72x40 ER driver (column offset 28). */
  test(label + ': SSD1315 72x40 panel window at column 28 shows U8g2 corners exactly', { skip: !enabled }, async () => {
    const { r } = await run(board, 'ssd1315_72x40', { lockedLibraries: [U8G2], devices: [{ id: 'part', type: 'ssd1315', width: 72, height: 40, xOffset: 28, pins: i2c }] });
    busResponds(r, '0x3c');
    const { frame } = r.devices.part.state;
    assert.deepEqual([frame.width, frame.height], [72, 40]);
    checkMonoFrame(r, { corners: [[0, 0], [71, 0], [0, 39], [71, 39]], unmodeled: [] });
  });

  /* Adafruit_SSD1306 2.5.17 begin(): AE D5 80 A8 3F D3 00 40 8D 14 20 00 A1 C8 DA 12 81 CF D9 F1 DB 40 A4 A6 2E AF.
     Every opcode is in the SSD1315 table. SSD1309 has no 8Dh (external VCC): one unmodeled report, then 14h decodes as a column command. */
  for (const [type, unmodeled] of [['ssd1315', []], ['ssd1309', [0x8d]]]) {
    test(label + ': ' + type + ' with Adafruit SSD1306: pixels and text; unmodeled ' + JSON.stringify(unmodeled), { skip: !enabled }, async () => {
      const { r, events } = await run(board, 'oled_adafruit', { lockedLibraries: [SSD1306_LIB, GFX, BUSIO], devices: [{ id: 'part', type, pins: i2c }] });
      busResponds(r, '0x3c', '0x3d');
      checkMonoFrame(r, { corners: [[0, 0], [127, 63]], text: 'OLED', area: [40, 28, 63, 35], unmodeled });
      assert.deepEqual(events.filter((e) => e.device === 'part' && e.kind === 'unmodeled').map((e) => e.data.command), unmodeled);
    });
  }

  /* ST7789V3 Version 0.1 §9 = ST7789V Version 1.3 §9 for every modelled command (plus D6h GATESEL), so the st7789 model declares it.
     Adafruit_ST7789::init(172, 320): column start (240 - 172) / 2 = 34, rotation 0 = MX | MY; the module is mounted flip-xy. */
  test(label + ': ST7789V3 172x320 with Adafruit ST7789: corner colours and text in the panel window', { skip: !enabled }, async () => {
    const { pin } = board;
    const { r } = await run(board, 'st7789v3', {
      lockedLibraries: [ST77XX, GFX, BUSIO], bus: false, duration: '5s',
      devices: [{ id: 'part', type: 'st7789', width: 172, height: 320, xOffset: 34, mount: 'flip-xy',
        pins: { mosi: pin(11), sck: pin(13), cs: pin(10), dc: pin(7), rst: pin(3) } }],
    });
    const state = r.devices.part.state;
    assert.deepEqual([state.on, state.sleep, state.madctl, state.colmod & 7], [true, false, 0xc0, 5]);
    const { frame } = state;
    assert.deepEqual([frame.width, frame.height, frame.format], [172, 320, 'rgb565be']);
    const px = Buffer.from(frame.data, 'base64');
    const at = (x, y) => px.readUInt16BE((y * 172 + x) * 2);
    assert.deepEqual([at(0, 0), at(171, 0), at(0, 319), at(171, 319)], [0xf800, 0x07e0, 0x001f, 0xffff]);
    const yellow = [];
    for (let y = 0; y < 320; y++) for (let x = 0; x < 172; x++) if (at(x, y) === 0xffe0) yellow.push([x, y]);
    assert.ok(yellow.length > 0);
    // GFX classic font at size 2: "V3" is 2 x 12 wide and 16 high at (20, 100).
    assert.deepEqual(yellow.filter(([x, y]) => x < 20 || x >= 44 || y < 100 || y >= 116), []);
  });
}

const power = (on) => ({ device: 'part', power: on });
const lines = (r) => r.serial.split(/\r?\n/);
const line = (r, tag) => { const found = lines(r).find((l) => l.startsWith(tag + ' ') || l === tag); assert.ok(found, tag + ' missing in ' + r.serial); return found; };

for (const board of boards) {
  const { label, i2c, pin } = board;
  /* TCS3472 TAOS135 (Aug 2012). Injected rates: counts per 2.4 ms step at 1x. ATIME 0xF6 = 10 steps, AGAIN 16x:
     clear 50 * 16 * 10 = 8000, red 3200, green 2400, blue 1600 (below the (256 - ATIME) * 1024 = 10240 clamp).
     The library reads 16 bits with command 0x80 | reg (TYPE 00); the model advances such reads inside the data block as the main libraries
     rely on (not the literal Table 4, not yet checked on hardware), so the library gets the counts. The 0xA0 block read gets the same counts. */
  test(label + ': TCS34725 with Adafruit TCS34725: ID, raw counts, gain change, INT and clear, wrong address and power loss', { skip: !enabled }, async () => {
    const { r } = await run(board, 'tcs34725', {
      lockedLibraries: [TCS34725_LIB, BUSIO],
      devices: [{ id: 'part', type: 'tcs34725', clear: 50, red: 20, green: 15, blue: 10, pins: { ...i2c, int: pin(2) } }],
      script: [{ match: /first done\r?\n/, send: [power(false)] }],
    });
    busResponds(r, '0x29', '0x39');
    assert.equal(line(r, 'wrong'), 'wrong nack');
    assert.equal(line(r, 'begin'), 'begin ok');
    assert.equal(line(r, 'id'), 'id 44');
    assert.equal(line(r, 'lib'), 'lib 8000 3200 2400 1600');
    assert.equal(line(r, 'raw'), 'raw 8000 3200 2400 1600');
    assert.equal(line(r, 'gain4'), 'gain4 2000 800 600 400', 'AGAIN 4x from the next ADC: 50 * 4 * 10');
    assert.equal(line(r, 'int'), 'int 0 11', 'clear 2000 > AIHT 1000 with AIEN: INT low, STATUS AINT | AVALID');
    assert.equal(line(r, 'cleared'), 'cleared 1 1', 'special function 0xE6 cleared AINT; 2000 inside [100, 3000] keeps it clear');
    // Unpowered: the address is not acknowledged and the library returns its untouched command buffer (0x80 | reg, 0).
    assert.equal(line(r, 'off'), 'off 148 150 152 154');
    assert.equal(r.devices.part.state.unmodeled, 0);
  });
}

const AS5600_LIB = 'AS5600@0.6.7';
for (const board of boards) {
  const { label, i2c } = board;
  /* AS5600 [v1-06]: angle 90 deg → RAW 1024; ZPOS 512 → ANGLE 512; MPOS 2560 (180 deg range) → ANGLE 512 * 4096 / 2048 = 1024.
     After set angle 300 (RAW floor(300 / 360 * 4096) = 3413, d = 2901, 853 into the 2048-LSB excluded arc → first half → 4095) and AGC 255 (ML). */
  test(label + ': AS5600 with RobTillaart AS5600: raw/scaled angle, ZPOS/MPOS, MD/ML, wrong address and power loss', { skip: !enabled }, async () => {
    const { r } = await run(board, 'as5600', {
      lockedLibraries: [AS5600_LIB],
      devices: [{ id: 'part', type: 'as5600', angle: 90, field: 60, agc: 128, magnitude: 2048, pins: i2c }],
      script: [
        { match: /first done\r?\n/, send: [{ device: 'part', action: 'set', angle: 300, agc: 255 }] },
        { match: /second done\r?\n/, send: [power(false)] },
      ],
    });
    busResponds(r, '0x36', '0x40');
    assert.equal(line(r, 'wrong'), 'wrong nack');
    assert.equal(line(r, 'begin'), 'begin ok');
    assert.equal(line(r, 'first'), 'first 1024 1024 1 0 0 128 2048');
    assert.equal(line(r, 'zpos'), 'zpos 512 512');
    assert.equal(line(r, 'narrow'), 'narrow 2560 1024');
    assert.equal(line(r, 'second'), 'second 3413 4095 1');
    // Unpowered: address NACK; readAngle() keeps its last value and reports the read error (-102).
    assert.equal(line(r, 'off'), 'off 0 4095 -102');
    assert.deepEqual([r.devices.part.state.zpos, r.devices.part.state.mpos, r.devices.part.state.unmodeled], [512, 2560, 0]);
  });
}

const BMP3XX_LIB = 'Adafruit BMP3XX Library@2.1.6';
const t = BMP388_TRIM;
const bmp388Calib = { t1: t.T1 / 2 ** -8, t2: t.T2 / 2 ** 30, t3: t.T3 / 2 ** 48 };
const UNIFIED = 'Adafruit Unified Sensor@1.1.15';
const near = (got, want, tol, what) => assert.ok(Math.abs(got - want) <= tol, `${what}: expected ${want} ± ${tol}, got ${got}`);
for (const board of boards) {
  const { label, i2c } = board;
  /* BMP388 Rev 1.7, SDO low (0x76). osr_t x2 (17 bit, 0.0025 °C), osr_p x8 (19 bit, 0.33 Pa), IIR off: the nearest code is within half a step;
     AVR double is float32, so the host compensation adds rounding of the order of 1 Pa. The first reading is the reset code 0x800000. */
  test(label + ': BMP388 with Adafruit BMP3XX: CRC-checked trimming, oversampling, forced readings, wrong address and power loss', { skip: !enabled }, async () => {
    const { r } = await run(board, 'bmp388', {
      lockedLibraries: [BMP3XX_LIB, UNIFIED, BUSIO],
      devices: [{ id: 'part', type: 'bmp388', address: '0x76', temperature: 21.5, pressure: 1002.5, pins: i2c }],
      script: [
        { match: /first done\r?\n/, send: [{ device: 'part', action: 'set', temperature: -10, pressure: 800 }] },
        { match: /second done\r?\n/, send: [power(false)] },
      ],
    });
    busResponds(r, '0x76', '0x77');
    assert.equal(line(r, 'wrong'), 'wrong nack');
    assert.equal(line(r, 'begin'), 'begin ok');
    const values = (tag) => line(r, tag).split(' ').slice(1).map(Number);
    const tol = { t: 0.003, p: 2 };
    const [okStale, tStale] = values('stale');
    assert.equal(okStale, 1);
    near(tStale, bmp388Compensate(bmp388Calib, 0x800000, 0).temperature, 0.01, 'reset-code temperature');
    const [ok1, t1, p1] = values('first');
    assert.equal(ok1, 1); near(t1, 21.5, tol.t, 'temperature'); near(p1, 100250, tol.p, 'pressure');
    const [, tLag, pLag] = values('lag');
    near(tLag, 21.5, tol.t, 'lagging temperature'); near(pLag, 100250, tol.p, 'lagging pressure');
    const [, t2, p2] = values('second');
    near(t2, -10, tol.t, 'temperature'); near(p2, 80000, tol.p, 'pressure');
    assert.equal(values('off')[0], 0, 'unpowered: performReading() fails');
    const s = r.devices.part.state;
    // Power was cut during the forced conversion the "second" call started: the conversion never finished, PWR_CTRL still holds forced mode.
    assert.deepEqual([s.osrT, s.osrP, s.iir, s.mode, s.measuring, s.unmodeled], [2, 8, 0, 'forced', false, 0]);
  });
}

const ENS160_LIB = 'ENS160 - Adafruit Fork@3.0.1';
for (const board of boards) {
  const { label, i2c } = board;
  /* ENS160 Version 1.3, ADDR high (0x53). The driver waits for NEWDAT in STANDARD mode; the data period is the model's 1 s assumption.
     Unpowered, Wire reads 0xFF: the driver sees NEWDAT set in 0xFF and reports 255 / 65535 / 65535 as a new reading. */
  test(label + ': ENS160 with ScioSense driver: part ID, firmware version, STANDARD readings, host T/RH, wrong address and power loss', { skip: !enabled }, async () => {
    const { r } = await run(board, 'ens160', {
      lockedLibraries: [ENS160_LIB], duration: '6s',
      devices: [{ id: 'part', type: 'ens160', aqi: 2, tvoc: 180, eco2: 620, appVersion: '5.4.6', pins: i2c }],
      script: [
        { match: /first done\r?\n/, send: [{ device: 'part', action: 'set', aqi: 4, tvoc: 900, eco2: 1600 }] },
        { match: /second done\r?\n/, send: [power(false)] },
      ],
    });
    busResponds(r, '0x53', '0x52');
    assert.equal(line(r, 'wrong'), 'wrong nack');
    assert.equal(line(r, 'begin'), 'begin ok');
    assert.equal(line(r, 'fw'), 'fw 5.4.6');
    assert.equal(line(r, 'standard'), 'standard ok');
    assert.equal(line(r, 'first'), 'first 1 2 180 620');
    assert.equal(line(r, 'second'), 'second 1 4 900 1600');
    assert.equal(line(r, 'off'), 'off 1 255 65535 65535');
    const s = r.devices.part.state;
    assert.deepEqual([s.mode, s.validity, s.unmodeled], ['standard', 1, 0], 'still in the 3-minute warm-up');
  });
}

const PAJ7620_LIB = 'RevEng PAJ7620@1.5.0';
const gesture = (name) => ({ device: 'part', action: 'gesture', name });
for (const board of boards) {
  const { label, i2c } = board;
  /* PAJ7620U2 v1.5: the library's enum is GES_RIGHT = 4, GES_CLOCKWISE = 7 (flags per §7.4); GES_RIGHT is bit 3 = 0x08. After disable() (bank 1 0x72 = 0)
     the injected gesture is not detected; unpowered, every access NACKs and readGesture() returns GES_NONE. */
  test(label + ': PAJ7620U2 with RevEng PAJ7620: wake-up, ID, init tables, gestures, disable, power loss', { skip: !enabled }, async () => {
    const { r, events } = await run(board, 'paj7620', {
      lockedLibraries: [PAJ7620_LIB], duration: '6s',
      devices: [{ id: 'part', type: 'paj7620', pins: i2c }],
      script: [
        { match: /ready\r?\n/, send: [gesture('right')] },
        { match: /first done\r?\n/, send: [gesture('clockwise')] },
        { match: /disabled\r?\n/, send: [gesture('up')] },
        { match: /second done\r?\n/, send: [power(false)] },
      ],
    });
    busResponds(r, '0x73');
    assert.equal(line(r, 'begin'), 'begin ok');
    assert.equal(line(r, 'gesture'), 'gesture 4');
    assert.equal(line(r, 'gesture2'), 'gesture2 7');
    assert.equal(line(r, 'gesture3'), 'gesture3 0');
    assert.equal(line(r, 'off'), 'off 0');
    // RevEng begin() selects the bank twice right after the wake-up access (~50 us apart on UNO), inside the 400 us T2 the datasheet asks the host to wait.
    assert.deepEqual(events.filter((e) => e.device === 'part' && e.kind === 'unmodeled').map((e) => e.data.reason), [
      'access within T2 (400 us) after the wake-up command: the datasheet requires the host to wait and does not define the chip behaviour',
      'gesture while the sensor is not awake and enabled (bank 1, 0x72)',
    ]);
    assert.ok(r.devices.part.state.nacked >= 1, 'the wake-up access is not acknowledged');
  });

  test(label + ': PAJ7620U2 at another slave ID (0x13): RevEng begin() finds nothing at 0x73', { skip: !enabled }, async () => {
    const { r } = await run(board, 'paj7620', { lockedLibraries: [PAJ7620_LIB], devices: [{ id: 'part', type: 'paj7620', address: '0x13', pins: i2c }] });
    const { addresses } = r.devices.bus.state;
    assert.ok(addresses['0x73']?.nacked > 0 && addresses['0x73'].acked === 0, JSON.stringify(addresses));
    assert.equal(addresses['0x13'], undefined, JSON.stringify(addresses));
    assert.equal(line(r, 'begin'), 'begin failed');
    assert.equal(r.devices.part.state.state, 'sleep', 'never addressed, never woken');
  });
}
