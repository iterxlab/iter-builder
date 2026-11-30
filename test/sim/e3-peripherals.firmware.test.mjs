/**
 * [INPUT]: Real Arduino input and output libraries plus matching simulator devices.
 * [OUTPUT]: Firmware evidence on UNO for quadrature, serial ADC, key matrix, GNSS, displays and wired outputs; on ESP32-C3 only the HX711 serial ADC
 *           (the representative of the shim's bit-banged GPIO read: a digitalWrite clock edge, then a digitalRead of the bit the device drives for it).
 * [POS]: E3 second group; ITERB_E2E=1 enables it.
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const enabled = process.env.ITERB_E2E === '1';
const boards = [
  { label: 'UNO', fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', pin: (n) => 'D' + n },
  { label: 'ESP32-C3', fqbn: 'esp32:esp32:esp32c3', platformVersion: '3.3.12', pin: (n) => 'GPIO' + n },
];
const [UNO] = boards;

async function run(board, name, { devices, lockedLibraries, stimuli = [], script = [], duration = '4s' }) {
  const { fqbn, platformVersion } = board;
  const ctx = await createContext({ quiet: true });
  const control = {}; const events = [];
  let output = ''; let next = 0;
  const sketch = fileURLToPath(new URL('./sketches/e3_' + name + '/', import.meta.url));
  const r = await simulate(ctx, {
    sketch, fqbn, platformVersion, lockedLibraries, duration, until: 'E3 done', control,
    onSerial(chunk) {
      output += chunk;
      while (script[next]?.match.test(output)) {
        for (const input of script[next++].send) control.send(input);
      }
    },
    onDeviceEvent: (e) => events.push(e),
    circuit: { devices, stimuli },
  });
  assert.equal(r.stoppedBy, 'until', r.serial);
  assert.equal(next, script.length, r.serial);
  assert.equal(r.devices.part.level, 'device');
  return { r, events };
}

const act = (action, args) => ({ device: 'part', action, ...args });
const power = (on) => ({ device: 'part', power: on });

/* ESP32-C3 只留 HX711 一项：替身 GPIO HAL 的位翻转读（digitalWrite 打时钟、紧接着 digitalRead 读器件按这个边沿给出的数据位）的代表，
 * C3 上别处没有在跑的同类用例（TM1637 那一项要 ITERB_E2E_ESP）。其余器件模型由 UNO 证明，C3 的中断、Serial1、SPI 屏、LEDC 路径由别的 C3 用例覆盖 */
for (const board of boards) {
  const { pin } = board;
  test(board.label + ': E3 HX711 library reads signed codes and times out when unpowered', { skip: !enabled }, async () => {
    const { r } = await run(board, 'hx711', {
      lockedLibraries: ['HX711@0.6.6'],
      devices: [{ id: 'part', type: 'hx711', pins: { dout: pin(3), sck: pin(2) }, grams: 250 }],
      stimuli: [{ at: 0, ...power(false) }],
      script: [
        { match: /not ready\r?\n/, send: [power(true)] },
        { match: /first [^\r\n]+\r?\n/, send: [act('set', { grams: -6000 })] },
      ],
    });
    // HX711 signed 24-bit output, AVDD-referenced load cell 1 mV/V at 1000 g,
    // channel A at gain 128: 0.25 * 0.001 * 128 * 2^24 rounded once.
    assert.match(r.serial, /not ready\r?\nfirst 536871\r?\nsecond -8388608/);
    assert.deepEqual([r.devices.part.state.raw, r.devices.part.state.reads, r.devices.part.state.gain], [-8388608, 2, 128]);
  });
}

for (const board of [UNO]) {
  const { pin } = board;
  test(board.label + ': E3 Encoder decodes both quadrature directions and a disconnected switch', { skip: !enabled }, async () => {
    const { r } = await run(board, 'encoder', {
      lockedLibraries: ['Encoder@1.4.4'],
      devices: [{ id: 'part', type: 'rotary-encoder', pins: { a: pin(2), b: pin(3), sw: pin(4) } }],
      script: [
        { match: /ready\r?\n/, send: [act('rotate', { detents: 3, speed: 40 }), act('hold', { ms: 850 })] },
        { match: /cw [^\r\n]+\r?\n/, send: [act('rotate', { detents: -2, speed: 40 })] },
        { match: /ccw [^\r\n]+\r?\n/, send: [power(false)] },
        { match: /off [^\r\n]+\r?\n/, send: [power(true)] },
      ],
    });
    // EC11 20d20p changes B first clockwise; Encoder 1.4.4 counts each edge.
    assert.match(r.serial, /cw 12 0\r?\nccw 4 0\r?\noff 4 1\r?\nrestored 4 0/);
    assert.deepEqual([r.devices.part.state.position, r.devices.part.state.quadrature], [1, 4]);
  });

  test(board.label + ': E3 Keypad scans a real 4x3 matrix and recovers after power-off', { skip: !enabled }, async () => {
    const { r } = await run(board, 'keypad', {
      lockedLibraries: ['Keypad@3.1.1'],
      devices: [{ id: 'part', type: 'keypad', keys: ['123', '456', '789', '*0#'],
        pins: { r1: pin(2), r2: pin(3), r3: pin(4), r4: pin(5), c1: pin(6), c2: pin(7), c3: pin(10) } }],
      script: [
        { match: /ready\r?\n/, send: [act('hold', { key: '5', ms: 80 })] },
        { match: /first [^\r\n]+\r?\n/, send: [act('press', { key: '9' }), power(false)] },
        { match: /off [^\r\n]+\r?\n/, send: [power(true), act('hold', { key: '9', ms: 80 })] },
      ],
    });
    assert.match(r.serial, /first 5\r?\noff -\r?\nrestored 9/);
    assert.deepEqual([r.devices.part.state.rows, r.devices.part.state.cols, r.devices.part.state.pressed, r.devices.part.state.shorts], [4, 3, [], 0]);
  });

  test(board.label + ': E3 TinyGPSPlus decodes fresh signed NMEA fixes and loses bytes while unpowered', { skip: !enabled }, async () => {
    const { r, events } = await run(board, 'gnss', {
      lockedLibraries: ['TinyGPSPlus@1.0.3'],
      devices: [{ id: 'part', type: 'gnss', pins: { tx: pin(6), rx: pin(7) }, model: 'neo-6m',
        lat: -33.5, lon: 151.25, utc: '2026-11-03T12:00:00Z' }],
      duration: '7s',
      script: [
        { match: /first [^\r\n]+\r?\n/, send: [power(false)] },
        { match: /off [^\r\n]+\r?\n/, send: [act('set', { lat: 0.25, lon: -0.5 }), power(true)] },
      ],
    });
    assert.match(r.serial, /first -33\.50000 151\.25000 2026 11 3 1\r?\noff 0\r?\nrestored 0\.25000 -0\.50000 2026 11 3 \d+/);
    assert.equal(r.devices.part.state.navMode, 3);
    // NMEA ddmm.mmmm and separate hemisphere; inspect the generated protocol too.
    assert.ok(events.some((e) => e.kind === 'epoch' && e.data.sentences.some((line) => /\$GPRMC,.*3330\.0+,S,15115\.0+,E,/.test(line))));
    assert.ok(events.some((e) => e.kind === 'epoch' && e.data.sentences.some((line) => /\$GPRMC,.*0015\.0+,N,00030\.0+,W,/.test(line))));
  });
}
const gfx = 'Adafruit GFX Library@1.13.0';
const busio = 'Adafruit BusIO@1.17.4';
const displays = [
  { type: 'st7735', library: 'Adafruit ST7735 and ST7789 Library@1.12.0',
    width: 128, height: 160, mount: 'flip-xy', madctl: 0xc0,
    before: [[0, 0, 0xf800], [127, 159, 0x07e0]], after: [[127, 0, 0x001f], [0, 159, 0xffff]] },
  { type: 'gc9a01', library: 'Adafruit GC9A01A@1.2.0',
    width: 240, height: 240, mount: 'flip-x', madctl: 0x48,
    before: [[0, 120, 0xf800], [239, 120, 0x07e0]], after: [[120, 0, 0x001f], [120, 239, 0xffff]] },
];

function rgbFrame(width, height, pixels) {
  const bytes = Buffer.alloc(width * height * 2);
  for (const [x, y, color] of pixels) bytes.writeUInt16BE(color, (y * width + x) * 2);
  return bytes;
}

for (const board of [UNO]) {
  const { pin, label } = board;
  for (const { type, library, width, height, mount, madctl, before, after } of displays) {
    test(label + ': E3 ' + type + ' Adafruit driver writes RGB565 edges and restores a powered panel', { skip: !enabled }, async () => {
      const { r, events } = await run(board, type, {
        lockedLibraries: [library, gfx, busio], duration: '5s',
        devices: [{ id: 'part', type, mount, pins: { mosi: pin(11), sck: pin(13), cs: pin(10), dc: pin(7), rst: pin(3) } }],
        script: [{ match: /painted\r?\n/, send: [power(false)] }, { match: /off attempt\r?\n/, send: [power(true)] }],
      });
      // ST7735 black-tab rotation 0 uses MX/MY; GC9A01A rotation 0 uses MX/BGR.
      // Frame bytes are raw RGB565 BE; BGR is separate controller state.
      const state = r.devices.part.state;
      assert.deepEqual([state.on, state.sleep, state.madctl, state.colmod & 7], [true, false, madctl, 5]);
      assert.deepEqual([state.frame.width, state.frame.height, state.frame.format], [width, height, 'rgb565be']);
      const frames = events.filter((e) => e.device === 'part' && e.kind === 'frame');
      const wanted = rgbFrame(width, height, before);
      const first = frames.findIndex((e) => e.data.on && Buffer.from(e.data.data, 'base64').equals(wanted));
      assert.ok(first >= 0, 'missing first painted frame');
      // The controller need not publish a frame while off. The next powered
      // frame must not include either old pixels or the magenta off-write.
      assert.ok(frames.slice(first + 1).some((e) => e.data.on &&
        Buffer.from(e.data.data, 'base64').equals(rgbFrame(width, height, after))), 'missing clean restored frame');
      assert.deepEqual(Buffer.from(state.frame.data, 'base64'), rgbFrame(width, height, after));
    });
  }

  test(label + ': E3 Arduino shiftOut drives two 74HC595 chips, OE, MR and Q7S', { skip: !enabled }, async () => {
    const { r, events } = await run(board, 'hc595', {
      lockedLibraries: [],
      devices: [{ id: 'part', type: '74hc595', count: 2, pins: {
        ds: pin(2), shcp: pin(3), stcp: pin(4), oe: pin(5), mr: pin(6), q7s: pin(7),
      } }],
      script: [{ match: /disabled\r?\n/, send: [power(false)] }, { match: /off 1\r?\n/, send: [power(true)] }],
    });
    assert.match(r.serial, /q7 0\r?\ndisabled\r?\noff 1\r?\nreset 0/);
    const states = events.filter((e) => e.device === 'part' && e.kind === 'outputs').map((e) => e.data);
    // MSBFIRST into DS: the first byte propagates to the far chip.
    assert.ok(states.some(({ enabled, latched }) => enabled && latched.join(',') === '60,37'));
    assert.ok(states.some(({ enabled, latched }) => !enabled && latched.join(',') === '60,37'));
    const state = r.devices.part.state;
    assert.deepEqual([state.enabled, state.latched, state.shift, state.clocks, state.latches], [true, [0, 0], [0, 0], 24, 2]);
  });

  test(label + ': E3 Arduino PWM through TB6612FNG drives both virtual motor nets and releases them off', { skip: !enabled }, async () => {
    const { r, events } = await run(board, 'motor', {
      lockedLibraries: [],
      devices: [
        { id: 'part', type: 'h-bridge', chip: 'tb6612fng', pins: {
          ain1: pin(2), ain2: pin(3), stby: pin(4), pwma: pin(5), ao1: 'net:OUT1', ao2: 'net:OUT2',
        } },
        { id: 'motor', type: 'dc-motor', pins: { m1: 'net:OUT1', m2: 'net:OUT2' } },
      ],
      script: [{ match: /off next\r?\n/, send: [power(false)] }],
    });
    assert.match(r.serial, /pwm stable\r?\nreverse stable\r?\nbrake stable\r?\noff next/);
    const bridge = events.filter((e) => e.device === 'part' && e.kind === 'motor').map((e) => e.data.a);
    const hz = 16e6 / 64 / 256;
    assert.ok(bridge.some((a) => a.direction === 'forward' && Math.abs(a.dutyPct - 50) < 0.6 && Math.abs(a.frequencyHz - hz) < 1),
      JSON.stringify(bridge));
    assert.ok(bridge.some((a) => a.direction === 'reverse' && a.dutyPct === 100));
    assert.ok(bridge.some((a) => a.direction === 'brake' && a.dutyPct === 0));
    const drive = events.filter((e) => e.device === 'motor' && e.kind === 'motor').map((e) => e.data.drive);
    for (const value of ['forward', 'reverse', 'brake', 'coast']) assert.ok(drive.includes(value), JSON.stringify(drive));
    assert.deepEqual(r.devices.part.state.a, { direction: 'coast', dutyPct: 0, frequencyHz: 0 });
    assert.equal(r.devices.motor.level, 'device');
    assert.deepEqual([r.devices.motor.state.drive, r.devices.motor.state.dutyPct], ['coast', 0]);
    // No mechanical torque, load or real-world speed claim.
  });
}
