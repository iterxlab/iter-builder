/**
 * [INPUT]: Public simulate API, IRremote 4.7.1 and the e5_ir_nec sketch.
 * [OUTPUT]: UNO / ESP32-C3 evidence for the ir-receiver model: a standard NEC press with two repeat codes and an
 *           extended (16-bit address) NEC press decode to the sent address and command.
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/e5_ir_nec/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

for (const [board, fqbn, platformVersion, out] of [
  ['UNO', 'arduino:avr:uno', '1.8.8', 'D2'],
  ['ESP32-C3', 'esp32:esp32:esp32c3', '3.3.12', 'GPIO4'],
]) {
  test(`${board}: IRremote decodes NEC presses, repeat codes and an extended address from the receiver OUT pin`, { skip: !enabled }, async () => {
    const ctx = await createContext({ quiet: true });
    const control = {}; let output = ''; let sent = false;
    const result = await simulate(ctx, {
      sketch, fqbn, platformVersion, lockedLibraries: ['IRremote@4.7.1'], duration: '5s', until: 'IR done', control,
      onSerial(chunk) {
        output += chunk;
        if (sent || !/ready\r?\n/.test(output)) return;
        sent = true;
        control.send({ device: 'ir', action: 'send', address: 0x04, command: 0x08, repeats: 2 });
        control.send({ device: 'ir', action: 'send', address: 0xbf00, command: 0x16 });
      },
      circuit: { devices: [{ id: 'ir', type: 'ir-receiver', pins: { out } }] },
    });
    assert.equal(result.stoppedBy, 'until', result.serial);
    assert.match(result.serial, /NEC 4 8 new\r?\nNEC 4 8 repeat\r?\nNEC 4 8 repeat\r?\nNEC BF00 16 new\r?\n/);
    assert.deepEqual([result.devices.ir.state.presses, result.devices.ir.state.repeatsSent], [2, 2]);
    assert.equal(result.devices.ir.level, 'device');
  });
}
