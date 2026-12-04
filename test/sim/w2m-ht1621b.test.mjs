/**
 * [INPUT]: Holtek “HT1621/1621G — RAM Mapping 32×4 LCD Controller for I/O MCU”,
 * Rev. 3.30, Timing Diagrams and Command Summary. Arduino HT1621@2.1.2 for UNO E2E.
 * [OUTPUT]: Catalog, GPIO framing, configuration, RAM read/write and power-cycle regressions.
 * [POS]: Offline world tests and real firmware integration for sim/devices/display/ht1621b.
 * [PROTOCOL]: Register only for this suite. ITERB_E2E=1 enables the firmware checkpoints.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';
import defaultDefinition, { ht1621b } from '../../src/sim/devices/display/ht1621b.mjs';
import { DEVICE_TYPES, deviceSetParams } from '../../src/sim/devices/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const temporarilyRegistered = [];
before(() => {
  if (!DEVICE_TYPES.has(ht1621b.type)) {
    DEVICE_TYPES.set(ht1621b.type, ht1621b);
    temporarilyRegistered.push(ht1621b.type);
  }
});
after(() => {
  for (const type of temporarilyRegistered) DEVICE_TYPES.delete(type);
  temporarilyRegistered.length = 0;
});

const pins = { cs: 'D10', wr: 'D11', data: 'D12' };
async function bench(withRd = false) {
  const wiring = withRd ? { ...pins, rd: 'D9' } : pins;
  const circuit = await loadCircuit({ devices: [{ type: 'ht1621b', id: 'lcd', pins: wiring }] });
  const port = new McuPort({
    engine: 'fake', caps: ['gpio-out', 'gpio-in', 'edges'], resolve: (pin) => pin,
    hw: { nowUs: () => 0, input() {} },
  });
  port.powered = true;
  const events = [];
  const world = createWorld({ circuit, port, onEvent: (e) => events.push(e) });
  const drive = (pin, level) => port.driver(wiring[pin], level, null);
  const select = (on) => drive('cs', on ? 0 : 1);
  select(false);
  drive('wr', 1);
  if (withRd) drive('rd', 1);
  const send = (bits) => {
    for (const bit of bits) {
      // The opposite level at WR falling distinguishes falling-edge sampling.
      drive('data', 1 - Number(bit));
      drive('wr', 0);
      drive('data', Number(bit));
      drive('wr', 1);
    }
  };
  return {
    select, drive, send, events, level: (pin) => port.level(wiring[pin]),
    state: () => world.report().lcd.state,
    power: (on) => { world.send({ device: 'lcd', power: on }); world.pump(); },
    frame: (bits) => { select(true); send(bits); select(false); },
  };
}

const msb = (value, width) => value.toString(2).padStart(width, '0');
const cmd = (value, x = 0) => msb(value, 8) + x;

test('catalog exports, wiring, actions and JSON state types match a loaded circuit', async () => {
  const def = DEVICE_TYPES.get('ht1621b');
  assert.equal(def, ht1621b);
  assert.equal(defaultDefinition, def);
  assert.deepEqual(def.chips, ['HT1621', 'HT1621B', 'TM1621', 'TM1621B']);
  assert.equal(def.chipsBy, undefined);
  assert.deepEqual(def.needs, ['gpio-out']);
  assert.deepEqual(def.pins, ['cs', 'wr', 'data']);
  assert.deepEqual(def.optionalPins, ['rd']);
  assert.deepEqual(def.actions ?? [], []);
  assert.deepEqual(def.validate ?? {}, {});
  assert.deepEqual(deviceSetParams(def), {});
  const s = (await bench()).state();
  assert.deepEqual(JSON.parse(JSON.stringify(s)), s);
  const types = Object.entries(s).map(([k, v]) => [k, Array.isArray(v) ? 'array' : typeof v]);
  assert.deepEqual(def.observations.map(({ path, type }) => [path, type]).sort(), types.sort());
  assert.deepEqual(s, {
    sysEn: false, lcdOn: false, on: false, bias: '1/2', commons: 2, clockSource: 'rc-256k',
    toneOn: false, toneHz: 4096, testMode: false, timerMode: 'off', timeBaseHz: 128, irqEn: false,
    ram: Array(32).fill(0), litSegments: 0, writes: 0, commands: 0, unmodeled: 0,
  });
});

test('one CS frame executes successive nine-bit commands with either trailing bit', async () => {
  const b = await bench();
  b.select(true);
  b.send('100');
  const sequence = [
    [3, { lcdOn: true, on: false }], [1, { sysEn: true, on: true }],
    [2, { lcdOn: false, on: false }], [3, { on: true }], [0, { sysEn: false, on: false }],
    [6, { timerMode: 'timer' }], [4, { timerMode: 'off' }], [7, { timerMode: 'wdt' }], [5, { timerMode: 'off' }],
    [9, { toneOn: true }], [8, { toneOn: false }], [0x60, { toneHz: 2048 }], [0x40, { toneHz: 4096 }],
    [0x14, { clockSource: 'xtal-32k' }], [0x1c, { clockSource: 'ext-256k' }], [0x18, { clockSource: 'rc-256k' }],
    [0x88, { irqEn: true }], [0x80, { irqEn: false }], [0xe3, { testMode: true }], [0xe0, { testMode: false }],
    ...[12, 13, 14, 15].map((c) => [c, {}]),
  ];
  for (const [i, hz] of [1, 2, 4, 8, 16, 32, 64, 128].entries()) sequence.push([0xa0 + i, { timeBaseHz: hz }]);
  for (const [base, commons] of [[0x20, 2], [0x24, 3], [0x28, 4]]) {
    for (const [i, bias] of ['1/2', '1/3', '1/2', '1/3'].entries()) sequence.push([base + i, { commons, bias }]);
  }
  for (const [i, [code, expected]] of sequence.entries()) {
    b.send(cmd(code, i % 2));
    const s = b.state();
    for (const [key, value] of Object.entries(expected)) assert.equal(s[key], value, 'command ' + code);
    assert.equal(s.commands, i + 1);
    assert.equal(s.unmodeled, 0);
  }
  b.select(false);
});

test('RAM writes sample COM0 first, alias six-bit addresses and wrap from SEG31 to SEG0', async () => {
  const b = await bench();
  b.frame('101' + '111110' + '1000' + '0100' + '0010' + '0001');
  const expected = Array(32).fill(0);
  expected[30] = 1; expected[31] = 2; expected[0] = 4; expected[1] = 8;
  const snapshot = b.state();
  assert.deepEqual(snapshot.ram, expected);
  assert.equal(snapshot.writes, 4);
  assert.equal(snapshot.litSegments, 4);
  b.frame('101' + '000000' + '1111' + '0000');
  expected[0] = 15; expected[1] = 0;
  assert.deepEqual(b.state().ram, expected);
  assert.equal(b.state().writes, 6);
  assert.equal(b.state().litSegments, 6);
  assert.equal(snapshot.ram[0], 4);
  snapshot.ram[30] = 0;
  assert.equal(b.state().ram[30], 1);
  assert.equal(b.state().unmodeled, 0);
});

test('CS discards partial fields, preserves committed nibbles and gates idle clocks', async () => {
  const b = await bench();
  b.send('100' + cmd(1));
  for (const fragment of ['10', '100' + msb(3, 8), '101' + '11111', '101' + '000000' + '111']) b.frame(fragment);
  assert.equal(b.state().commands, 0);
  assert.equal(b.state().writes, 0);
  b.frame('101' + '001111' + '1010' + '11');
  b.frame('100' + cmd(1) + cmd(3).slice(0, 8));
  assert.equal(b.state().ram[15], 5);
  assert.equal(b.state().writes, 1);
  assert.equal(b.state().commands, 1);
  assert.equal(b.state().on, false);
  assert.equal(b.state().unmodeled, 0);
});

test('unknown mode IDs are counted once per frame and unknown commands preserve framing', async () => {
  const b = await bench();
  for (const mode of [0, 1, 2, 3, 7]) b.frame(msb(mode, 3) + '101' + '000000' + '1111');
  b.frame('100' + cmd(0xff) + cmd(0x2d) + cmd(3) + cmd(1));
  assert.deepEqual(b.events.filter((e) => e.kind === 'unmodeled').map((e) => e.data), [
    { mode: 0 }, { mode: 1 }, { mode: 2 }, { mode: 3 }, { mode: 7 }, { command: 255 }, { command: 45 },
  ]);
  assert.equal(b.state().unmodeled, 7);
  assert.equal(b.state().writes, 0);
  assert.equal(b.state().commands, 4);
  assert.equal(b.state().on, true);
});

test('optional RD shifts out successive RAM nibbles on falling edges and releases DATA on CS high', async () => {
  const b = await bench(true);
  b.frame('101' + '011111' + '1100' + '0101');
  const beforeRead = b.state();
  b.select(true);
  b.send('110' + '111111');
  b.drive('data', null);
  assert.equal(b.level('data'), null);
  const bits = [];
  for (let i = 0; i < 8; i++) {
    b.drive('rd', 0);
    const bit = b.level('data');
    b.drive('rd', 1);
    assert.equal(b.level('data'), bit);
    bits.push(bit);
  }
  assert.deepEqual(bits, [1, 1, 0, 0, 0, 1, 0, 1]);
  b.select(false);
  assert.equal(b.level('data'), null);
  assert.deepEqual(b.state(), beforeRead);
  const threeWire = await bench();
  threeWire.frame('110' + '000000' + '1111');
  assert.equal(threeWire.state().writes, 0);
  assert.equal(threeWire.state().unmodeled, 0);
});

test('power stimuli clear volatile state, abandon a partial write and gate WR while unpowered', async () => {
  const b = await bench();
  const reset = b.state();
  b.frame('100' + cmd(1) + cmd(3) + cmd(0x29));
  b.select(true);
  b.send('101' + '000000' + '1111' + '11');
  assert.equal(b.state().on, true);
  assert.equal(b.state().litSegments, 4);
  b.power(false);
  b.send('00');
  b.frame('100' + cmd(1));
  assert.deepEqual(b.state(), reset);
  b.power(true);
  assert.deepEqual(b.state(), reset);
  b.frame('101' + '000000' + '0100');
  assert.equal(b.state().ram[0], 2);
  assert.equal(b.state().writes, 1);
  assert.equal(b.state().unmodeled, 0);
});

test('UNO runs HT1621@2.1.2 through two prints, noDisplay and display', { skip: process.env.ITERB_E2E !== '1' }, async (t) => {
  const ctx = await createContext({ quiet: true });
  const sketch = fileURLToPath(new URL('./sketches/w2m_ht1621b/', import.meta.url));
  const buildDir = await mkdtemp(sketch + '.build-');
  t.after(() => rm(buildDir, { recursive: true, force: true }));
  async function checkpoint(until) {
    const r = await simulate(ctx, {
      sketch, buildDir, fqbn: 'arduino:avr:uno', platformVersion: '1.8.8',
      lockedLibraries: ['HT1621@2.1.2'], duration: '3s', until,
      circuit: { devices: [{ id: 'lcd', type: 'ht1621b', pins }] },
    });
    assert.equal(r.stoppedBy, 'until', r.serial);
    assert.ok(r.serial.includes(until), r.serial);
    assert.equal(r.devices.lcd.level, 'device');
    assert.equal(r.devices.lcd.state.unmodeled, 0);
    return r.devices.lcd.state;
  }
  const first = await checkpoint('stage1');
  const off = await checkpoint('display off');
  const last = await checkpoint('W2M done');
  assert.ok(first.writes > 0 && first.litSegments > 0);
  assert.equal(first.on, true);
  assert.equal(off.lcdOn, false);
  assert.equal(off.on, false);
  assert.ok(off.writes > first.writes);
  assert.notDeepEqual(off.ram, first.ram);
  assert.deepEqual(last.ram, off.ram);
  assert.equal(last.sysEn, true);
  assert.equal(last.lcdOn, true);
  assert.equal(last.on, true);
  assert.equal(last.bias, '1/3');
  assert.equal(last.commons, 4);
  assert.ok(last.litSegments > 0);
  assert.ok(last.writes > 0);
});
