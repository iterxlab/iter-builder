/**
 * [INPUT]: Public simulate API and the e8_hc05 sketch.
 * [OUTPUT]: UNO evidence for the uart-bridge model as an HC-05 over SoftwareSerial: KEY high from (re)power-up gives AT mode at 38400 (OK, version,
 *           name set, UART query), a power cycle with KEY low gives data mode at 9600, STATE goes high when the phone connects, injected air bytes
 *           reach the firmware and its answers appear on the air side (state.air and serial events).
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/e8_hc05/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

test('UNO: HC-05 AT mode with KEY high, then data mode: phone connects, lines go both ways', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const control = {}; const events = [];
  // The module is powered after the firmware has raised KEY (KEY must be high when the HC-05 powers up), and power-cycled with KEY low.
  const script = [
    { match: /key high\r?\n/, send: [{ power: true }] },
    { match: /repower\r?\n/, send: [{ power: false }, { power: true }] },
    { match: /waiting link\r?\n/, send: [{ action: 'connect' }] },
    { match: /linked\r?\n/, send: [{ action: 'send', text: 'LED ON\n' }] },
  ];
  // SoftwareSerial cannot receive while it transmits: the phone sends the next line after the firmware's answer has arrived.
  let byeSent = false;
  let output = ''; let next = 0;
  const result = await simulate(ctx, {
    sketch, fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', duration: '10s', until: 'BT done', control,
    onSerial(chunk) {
      output += chunk;
      while (script[next]?.match.test(output)) for (const s of script[next++].send) control.send({ device: 'bt', ...s });
    },
    onDeviceEvent(e) {
      events.push(e);
      if (!byeSent && e.kind === 'serial' && e.data.direction === 'rx' && e.data.text.includes('ack LED ON')) { byeSent = true; control.send({ device: 'bt', action: 'send', text: 'bye\n' }); }
    },
    circuit: {
      devices: [{ id: 'bt', type: 'uart-bridge', model: 'hc05', pins: { tx: 'D3', rx: 'D2', key: 'D4', state: 'D5' } }],
      stimuli: [{ at: 0, device: 'bt', power: false }],
    },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  assert.match(result.serial, /at OK\|\r?\nversion \+VERSION:2\.0-20100601\|OK\|\r?\nname OK\|\r?\nuart \+UART:9600,0,0\|OK\|\r?\n/);
  assert.match(result.serial, /linked\r?\ngot LED ON\r?\ngot bye\r?\nBT done/);
  const s = result.devices.bt.state;
  assert.equal(s.settings.name, 'Gate');
  assert.deepEqual(s.air.lines, ['ack LED ON', 'ack bye']);
  assert.deepEqual([s.mode, s.connected, s.unmodeled], ['data', true, 0]);
  const rx = events.filter((e) => e.kind === 'serial' && e.data.direction === 'rx').map((e) => e.data.text).join('');
  assert.equal(rx, 'ack LED ON\nack bye\n');
});
