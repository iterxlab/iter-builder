/**
 * [INPUT]: ILITEK ILI9486 “a-Si TFT LCD Single Chip Driver, 320RGBx480 Resolution and
 *          262K-color” V0.01 §§7.1.3, 7.7.2, 8.2 and ILI9486L V0.06 §§7.5.2, 8.2.
 * [OUTPUT]: Offline controller, catalog and frame checks and a gated ILI9486_SPI 1.0.5 UNO run.
 * [POS]: test/sim regression for the standalone ili9486 display and w2m_ili9486 sketch.
 * [PROTOCOL]: Update this header when changing coverage, then check AGENTS.md.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';
import defaultDisplay, { ili9486 } from '../../src/sim/devices/display/ili9486.mjs';
import { DEVICE_TYPES, deviceSetParams } from '../../src/sim/devices/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const temporarilyRegistered = [];
before(() => {
  if (!DEVICE_TYPES.has(ili9486.type)) {
    DEVICE_TYPES.set(ili9486.type, ili9486);
    temporarilyRegistered.push(ili9486.type);
  }
});
after(() => {
  for (const type of temporarilyRegistered) DEVICE_TYPES.delete(type);
  temporarilyRegistered.length = 0;
});

const pins = { mosi: 'D11', miso: 'D12', sck: 'D13', cs: 'D10', dc: 'D9', rst: 'D8' };
const device = (params = {}) => ({ id: 'tft', type: 'ili9486', pins, ...params });
const be16 = (n) => [n >> 8, n & 255];
function pixels(frame) {
  const bytes = Buffer.from(frame.data, 'base64');
  assert.equal(bytes.length, frame.width * frame.height * 2);
  return (x, y) => bytes.readUInt16BE((frame.width * y + x) * 2);
}

async function panel(params = {}) {
  const circuit = await loadCircuit({ devices: [device(params)] });
  const port = new McuPort({
    engine: 'fake', caps: ['spi', 'gpio-out', 'edges'], resolve: (pin) => pin,
    hw: { nowUs: () => 0, spiIndex: () => 0, input() {} }, buses: { spi: 1 },
  });
  port.powered = true;
  const events = [];
  const world = createWorld({ circuit, port, onEvent: (e) => events.push(e) });
  const bus = port.spiBus(pins.sck, pins.mosi);
  const pin = (name, level) => port.driver(pins[name], level, null);
  pin('rst', 1);
  pin('cs', 0);
  const transfer = (dc, bytes, mode = 0) => {
    pin('dc', dc);
    for (const b of bytes) bus.transfer(b, { mode, duplex: true });
  };
  const cmd = (op, ...args) => { transfer(0, [op]); if (args.length) transfer(1, args); };
  const window = (x, y, xe = x, ye = y) => {
    cmd(0x2a, ...be16(x), ...be16(xe));
    cmd(0x2b, ...be16(y), ...be16(ye));
  };
  return {
    pin, transfer, cmd, window, events, world, data: (...bytes) => transfer(1, bytes),
    state: () => world.report().tft.state,
    power(on) { world.send({ device: 'tft', power: on }); world.pump(); },
  };
}

test('catalog, JSON observations, power-on defaults and panel limits', async () => {
  const def = DEVICE_TYPES.get('ili9486');
  assert.equal(defaultDisplay, ili9486);
  assert.equal(def, ili9486);
  assert.deepEqual(def.chips, ['ILI9486', 'ILI9486L']);
  assert.equal(def.chipsBy, undefined);
  assert.deepEqual(def.needs, ['spi']);
  assert.deepEqual(def.pins, ['mosi', 'sck', 'dc']);
  assert.deepEqual(def.optionalPins, ['cs', 'rst', 'miso']);
  assert.deepEqual(def.actions ?? [], []);
  assert.deepEqual(deviceSetParams(def), {});
  assert.deepEqual(def.validate ?? {}, {});
  assert.equal(def.params.spi16.default, false);
  const s = await panel();
  const { frame, ...registers } = s.state();
  assert.deepEqual(registers, {
    on: false, sleep: true, inverted: false, bgr: false, madctl: 0,
    colmod: 0x66, pixelBytes: 0, frames: 0, unmodeled: 0,
  });
  assert.equal(frame.format, 'rgb565be');
  assert.equal(frame.width, 320);
  assert.equal(frame.height, 480);
  assert.ok(Buffer.from(frame.data, 'base64').equals(Buffer.alloc(320 * 480 * 2)));
  const state = s.state();
  assert.deepEqual(JSON.parse(JSON.stringify(state)), state);
  assert.deepEqual(def.observations.map((o) => o.path).filter((p) => !p.includes('.')).sort(), Object.keys(state).sort());
  for (const { path, type } of def.observations) {
    assert.equal(typeof path.split('.').reduce((obj, key) => obj[key], state), type, path);
  }
  for (const invalid of [{ xOffset: 1 }, { yOffset: 1 }, { width: 321 }, { height: 0 }, { mount: 'up' }]) {
    await assert.rejects(loadCircuit({ devices: [device(invalid)] }), { code: 'SIM_CIRCUIT_INVALID' });
  }
  const tied = await panel({ pins: { mosi: 'D11', sck: 'D13', dc: 'D9' } });
  tied.cmd(0x29);
  assert.equal(tied.state().on, true);
});

test('all four library rotations place adjacent pixels on the physical glass', async () => {
  const s = await panel();
  s.cmd(0x3a, 0x55);
  for (const [madctl, x, y, nextX, nextY] of [
    [0x48, 10, 20, 11, 20], [0x28, 299, 10, 299, 11],
    [0x88, 309, 459, 308, 459], [0xe8, 20, 469, 20, 468],
  ]) {
    s.cmd(0x36, madctl);
    s.window(10, 20, 11, 20);
    s.cmd(0x2c, 0xf8, 0, 0x07, 0xe0);
    const state = s.state();
    assert.equal(state.madctl, madctl);
    assert.equal(state.bgr, true);
    const at = pixels(state.frame);
    assert.equal(at(x, y), 0xf800);
    assert.equal(at(nextX, nextY), 0x07e0);
    assert.equal(at(309, 20), 0);
  }
  s.cmd(0x36, 0x74); // MX/MV + refresh direction bits, BGR cleared
  s.window(479, 319);
  s.cmd(0x2c, 0x12, 0x34);
  assert.equal(s.state().bgr, false);
  assert.equal(pixels(s.state().frame)(319, 479), 0x1234);
});

test('RGB666, RGB565 and packed RGB111, incomplete writes and reserved COLMOD', async () => {
  const s = await panel({ width: 5, height: 1 });
  s.cmd(0x36, 0x48);
  s.cmd(0x2c, 0x9d, 0x56);
  assert.equal(s.state().pixelBytes, 0);
  s.data(0xe3);
  s.cmd(0x3a, 0x05);
  s.cmd(0x3c, 0x23);
  s.cmd(0x3c, 0x12, 0x34);
  s.cmd(0x3a, 0x01);
  s.cmd(0x3c, 0b11100001); // xx 100 001 = red, blue
  s.cmd(0x3a, 0x03);
  s.cmd(0x3c, 0xff, 0xff, 0xff);
  const { frame, pixelBytes, unmodeled } = s.state();
  const at = pixels(frame);
  assert.deepEqual([0, 1, 2, 3, 4].map((x) => at(x, 0)), [0x9abc, 0x1234, 0xf800, 0x001f, 0]);
  assert.equal(pixelBytes, 8);
  assert.equal(unmodeled, 1);
});

test('CASET/RASET latch complete parameters, RAMWRC resumes and RAMWR rewinds', async () => {
  const s = await panel({ width: 4, height: 3 });
  s.cmd(0x36, 0x40);
  s.cmd(0x3a, 0x55);
  s.window(1, 1, 2, 2);
  s.cmd(0x2a, 0, 0, 0); // interrupted before end column latches
  s.cmd(0x2c, 0, 1);
  s.cmd(0x00);
  s.cmd(0x3c, 0, 2, 0, 3, 0, 4, 0, 5);
  let at = pixels(s.state().frame);
  assert.deepEqual([at(1, 1), at(2, 1), at(1, 2), at(2, 2)], [5, 2, 3, 4]);
  s.cmd(0x2c, 0, 6);
  s.cmd(0x2b, 0, 0, 0, 1); // only row cursor rewinds
  s.cmd(0x3c, 0, 7);
  s.cmd(0x2a, 0, 3, 0, 3); // only column cursor rewinds
  s.cmd(0x3c, 0, 8);
  s.window(320, 0);
  s.cmd(0x2c, 0xff, 0xff); // must not alias (0,1)
  at = pixels(s.state().frame);
  assert.deepEqual([at(1, 1), at(2, 0), at(3, 1), at(0, 1)], [6, 7, 8, 0]);
});

test('panel crop and mount operate in native GRAM coordinates', async () => {
  for (const [mount, x, y] of [
    ['normal', 12, 21], ['flip-x', 307, 21], ['flip-y', 12, 458], ['flip-xy', 307, 458],
  ]) {
    const s = await panel({ width: 3, height: 2, xOffset: 10, yOffset: 20, mount });
    s.cmd(0x36, 0x48);
    s.window(x, y);
    s.cmd(0x2c, 0, 0xff, 0);
    const at = pixels(s.state().frame);
    assert.equal(at(2, 1), 0x07e0, mount);
    assert.equal(at(0, 0), 0);
  }
});

test('frame events follow effective power, sleep, inversion and reversible idle colors', async () => {
  const s = await panel({ width: 1, height: 1 });
  s.cmd(0x36, 0x48);
  s.cmd(0x2c, 0x9d, 0x56, 0xe3);
  function published() {
    s.world.finish();
    return s.events.filter((e) => e.kind === 'frame').at(-1).data;
  }
  s.cmd(0x29);
  assert.equal(s.state().on, true);
  assert.equal(published().on, false);
  s.cmd(0x11);
  s.cmd(0x21);
  const lit = published();
  assert.deepEqual([lit.on, lit.sleep, lit.inverted], [true, false, true]);
  s.cmd(0x39);
  s.cmd(0x13);
  assert.equal(pixels(published())(0, 0), 0xf81f);
  s.cmd(0x38);
  assert.equal(published().sha256, lit.sha256);
  s.cmd(0x20);
  s.cmd(0x28);
  s.cmd(0x10);
  const off = published();
  assert.deepEqual([off.on, off.sleep, off.inverted], [false, true, false]);
  const frames = s.state().frames;
  s.cmd(0x00);
  published();
  assert.equal(s.state().frames, frames);
  assert.equal(s.state().unmodeled, 0);
});

test('software reset and RESX restore registers and full window, power cycling clears GRAM', async () => {
  const s = await panel();
  for (const hard of [false, true]) {
    s.cmd(0x11);
    s.cmd(0x29);
    s.cmd(0x21);
    s.cmd(0x36, 0x48);
    s.cmd(0x3a, 0x55);
    s.window(10, 20);
    s.cmd(0x2c, 0x12, 0x34, 0xff);
    if (hard) {
      s.pin('rst', 0);
      s.cmd(0x29);
      s.pin('rst', 1);
    } else s.cmd(0x01);
    const reset = s.state();
    assert.deepEqual([reset.on, reset.sleep, reset.inverted, reset.madctl, reset.colmod], [false, true, false, 0, 0x66]);
    assert.equal(pixels(reset.frame)(10, 20), 0x1234);
    s.cmd(0x3c, 0xfc, 0, 0);
    assert.equal(pixels(s.state().frame)(319, 0), 0xf800);
    s.cmd(0x2b, 1, 0xdf, 1, 0xdf);
    s.cmd(0x2c);
    for (let x = 0; x < 320; x++) s.data(0, 0xfc, 0);
    s.data(0, 0, 0xfc);
    const at = pixels(s.state().frame);
    assert.equal(at(0, 479), 0x07e0);
    assert.equal(at(319, 479), 0x001f);
  }
  s.power(false);
  s.cmd(0x29);
  s.cmd(0x11);
  s.cmd(0x2c, 255, 255, 255);
  s.power(true);
  assert.equal(s.state().on, false);
  assert.equal(s.state().sleep, true);
  assert.ok(Buffer.from(s.state().frame.data, 'base64').equals(Buffer.alloc(320 * 480 * 2)));
  s.cmd(0x11);
  assert.equal(s.state().sleep, false);
});

test('panel initialization consumes data, unknown opcodes and wrong SPI modes report diagnostics', async () => {
  const s = await panel({ width: 1, height: 1 });
  for (const [start, end] of [[0xb0, 0xb7], [0xc0, 0xc5], [0xe0, 0xe2], [0xf1, 0xf9]]) {
    for (let op = start; op <= end; op++) s.cmd(op, 0xff, 0x29, 0x11, 0x01);
  }
  s.pin('cs', 1);
  s.cmd(0xfe);
  s.pin('cs', 0);
  assert.equal(s.state().unmodeled, 0);
  s.cmd(0xfe, 0x29, 0x11);
  s.transfer(0, [0x11], 1);
  s.transfer(0, [0x29], 2);
  assert.deepEqual([s.state().on, s.state().sleep, s.state().unmodeled], [false, true, 3]);
  const diagnostics = s.events.filter((e) => e.kind === 'unmodeled').map((e) => e.data);
  assert.equal(diagnostics[0].command, 0xfe);
  assert.deepEqual(diagnostics.slice(1).map((d) => d.mode), [1, 2]);
  s.transfer(0, [0x11], 3);
  assert.equal(s.state().sleep, false);
});

test('Waveshare bridge latches full words, aligns at CS and passes both RGB565 bytes', async () => {
  const s = await panel({ spi16: true, width: 2, height: 1 });
  const cmd = (op, ...args) => {
    s.transfer(0, [0, op]);
    if (args.length) s.transfer(1, args.flatMap((b) => [0, b]));
  };
  s.transfer(0, [0xff]);
  s.pin('cs', 1);
  s.pin('cs', 0);
  cmd(0x11);
  cmd(0x29);
  cmd(0x36, 0x48);
  cmd(0x3a, 0x55);
  cmd(0x2a, 0, 0, 0, 1);
  cmd(0x2b, 0, 0, 0, 0);
  cmd(0x2c);
  s.data(0xab, 0xcd, 0xfa); // deselection drops the unlatched high byte
  s.pin('cs', 1);
  s.pin('cs', 0);
  cmd(0x3c);
  s.data(0x12, 0x34);
  const state = s.state();
  const at = pixels(state.frame);
  assert.deepEqual([state.on, state.sleep, state.unmodeled, state.pixelBytes], [true, false, 0, 4]);
  assert.deepEqual([at(0, 0), at(1, 0)], [0xabcd, 0x1234]);
});

test('UNO ILI9486_SPI standard four-wire SPI draws the rotation-0 RGB blocks and glyph',
  { skip: process.env.ITERB_E2E !== '1' }, async () => {
    const ctx = await createContext({ quiet: true });
    const r = await simulate(ctx, {
      sketch: fileURLToPath(new URL('./sketches/w2m_ili9486/', import.meta.url)),
      fqbn: 'arduino:avr:uno', platformVersion: '1.8.8',
      lockedLibraries: ['ILI9486_SPI@1.0.5', 'Adafruit GFX Library@1.13.0', 'Adafruit BusIO@1.17.4'],
      circuit: { devices: [device()] }, duration: '1s', until: 'W2M done',
    });
    assert.equal(r.stoppedBy, 'until', r.serial);
    assert.match(r.serial, /W2M done/);
    const { level, state } = r.devices.tft;
    assert.equal(level, 'device');
    assert.equal(state.on, true);
    assert.equal(state.sleep, false);
    assert.equal(state.unmodeled, 0);
    assert.equal(state.madctl, 0x48);
    assert.equal(state.colmod, 0x66);
    assert.deepEqual([state.frame.format, state.frame.width, state.frame.height], ['rgb565be', 320, 480]);
    const at = pixels(state.frame);
    assert.deepEqual([at(15, 15), at(45, 15), at(15, 55)], [0xf800, 0x07e0, 0x001f]);
    assert.deepEqual([at(304, 15), at(274, 15), at(304, 55)], [0, 0, 0]);
    assert.deepEqual([at(80, 23), at(84, 25)], [0xffff, 0]);
  });
