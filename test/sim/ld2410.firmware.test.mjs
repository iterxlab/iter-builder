/**
 * [INPUT]: Public simulate API, MyLD2410 1.2.8 and the e5_ld2410 sketch.
 * [OUTPUT]: ESP32-C3 evidence for the ld2410 model at its default 256000 baud: firmware/parameter ACKs, basic and
 *           engineering frames, a refused farthest gate, OUT held for the no-one duration, and the presence events carrying the published outputs.
 *           The LD2410C extras (MAC, light-assisted OUT, resolution after a reboot) through MyLD2410 on the ld2410c model.
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in. UNO is not covered: SoftwareSerial cannot receive 256000 baud.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/e5_ld2410/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

test('ESP32-C3: MyLD2410 configures the LD2410 and reads its basic and engineering frames at 256000 baud', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const control = {}; const events = [];
  const script = [
    { match: /ready\r?\n/, send: { movingEnergy: 0, stationaryCm: 200, stationaryEnergy: 80 } },
    { match: /leave\r?\n/, send: { stationaryEnergy: 0 } },
  ];
  let output = ''; let next = 0;
  const result = await simulate(ctx, {
    sketch, fqbn: 'esp32:esp32:esp32c3', platformVersion: '3.3.12', lockedLibraries: ['MyLD2410@1.2.8'],
    duration: '15s', until: 'LD2410 done', control,
    onSerial(chunk) {
      output += chunk;
      while (script[next]?.match.test(output)) control.send({ device: 'radar', action: 'set', ...script[next++].send });
    },
    onDeviceEvent: (e) => events.push(e),
    circuit: { devices: [{ id: 'radar', type: 'ld2410', pins: { tx: 'GPIO6', rx: 'GPIO7', out: 'GPIO5' }, movingCm: 120, movingEnergy: 60 }] },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  // 2.2.8 example firmware V1.02.22062416; Table 7 defaults.
  assert.match(result.serial, /fw 1\.02\.22062416\r?\ngates 8 8 5\r?\n/);
  // Table 11 fields through the library: status, moving cm/energy, stationary cm/energy, detection cm, OUT.
  assert.match(result.serial, /moving 1 120 60 0 0 120 1\r?\n/);
  assert.match(result.serial, /still 2 0 0 200 80 200 1\r?\n/);
  assert.match(result.serial, /gate1 0\r?\ngate8 1\r?\n/);
  assert.match(result.serial, /eng 8 80\r?\n/, 'engineering frame: N = 8, stationary energy on gate 2');
  assert.match(result.serial, /empty 0 0 0 0 0 0 0\r?\n/);
  const s = result.devices.radar.state;
  assert.deepEqual([s.presence, s.maxStaticGate, s.noOneS, s.engineering, s.configMode], [false, 8, 1, false, false]);
  assert.equal(result.devices.radar.level, 'device');
  // OUT stays high for the configured 1 s no-one duration after the person leaves; the sketch's stamp precedes the
  // scene change by the serial round trip, which is far shorter than one 100 ms report period.
  const low = Number(/low (\d+)/.exec(result.serial)[1]);
  assert.ok(low >= 1000 && low < 1100, `OUT fell ${low} ms after leave`);
  // The presence event publishes the declared outputs: the firmware's engineering mode and 1 s no-one window show up in it,
  // and the last one is the final state.
  const outputs = describeDevices().find((d) => d.type === 'ld2410').observations.filter((o) => o.published).map((o) => o.path);
  const published = events.filter((e) => e.kind === 'presence').map((e) => e.data);
  for (const data of published) assert.deepEqual(Object.keys(data), outputs);
  assert.ok(published.some((p) => p.engineering && p.noOneS === 1), 'engineering mode with the 1 s no-one window was published');
  assert.deepEqual(published.at(-1), Object.fromEntries(outputs.map((path) => [path, s[path]])));
  assert.equal(published.at(-1).presence, false);
});

const sketchC = fileURLToPath(new URL('./sketches/e9_ld2410c/', import.meta.url));
test('ESP32-C3: MyLD2410 uses the LD2410C extras: MAC, light-assisted OUT, the fine resolution after a reboot', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const control = {};
  let output = ''; let sent = false;
  const result = await simulate(ctx, {
    sketch: sketchC, fqbn: 'esp32:esp32:esp32c3', platformVersion: '3.3.12', lockedLibraries: ['MyLD2410@1.2.8'],
    duration: '15s', until: 'LD2410C done', control,
    onSerial(chunk) {
      output += chunk;
      if (!sent && /bright\r?\n/.test(output)) { sent = true; control.send({ device: 'radar', action: 'set', light: 200 }); }
    },
    circuit: { devices: [{ id: 'radar', type: 'ld2410', model: 'ld2410c', pins: { tx: 'GPIO6', rx: 'GPIO7', out: 'GPIO5' }, stationaryCm: 50, stationaryEnergy: 80, light: 40 }] },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  assert.match(result.serial, /mac 8F:27:2E:B8:0F:65\r?\n/i, 'the MAC example of the protocol');
  assert.match(result.serial, /aux 1 96 0\r?\n/);
  assert.match(result.serial, /res 75\r?\nres2 20\r?\n/, '0x00AA takes effect after the reboot');
  assert.match(result.serial, /dark 40 1\r?\n/, 'someone and light 40 < 0x60: OUT high');
  assert.match(result.serial, /lit 200 2 0\r?\n/, 'still someone, but light 200 fails the condition: OUT idle low');
  const s = result.devices.radar.state;
  assert.deepEqual([s.model, s.gateCm, s.aux, s.unmodeled, s.badFrames], ['ld2410c', 20, [1, 0x60, 0, 0], 0, 0]);
});
