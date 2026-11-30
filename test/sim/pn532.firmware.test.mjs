/**
 * [INPUT]: Public simulate API, Adafruit PN532 1.3.4 (with Adafruit BusIO 1.17.4) and the e5_pn532 sketch.
 * [OUTPUT]: UNO evidence for the pn532 model over I2C: begin() (RSTPD_N reset and SAMConfiguration), GetFirmwareVersion 0x32010607,
 *           an empty-field read the library abandons after its 200 ms timeout (the next command aborts the search), a 4-byte Classic 1K,
 *           the same card read again while resting on the reader, and a 7-byte Ultralight swapped in.
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in. The ESP32-C3 half is not run: the model is proven on UNO and the C3 shim's bus call shapes keep one representative each (test/sim/CLAUDE.md).
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/e5_pn532/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

for (const [board, fqbn, platformVersion, pins] of [
  ['UNO', 'arduino:avr:uno', '1.8.8', { sda: 'A4', scl: 'A5', irq: 'D2', rst: 'D3' }],
]) {
  test(`${board}: Adafruit PN532 reads a Classic 1K twice and an Ultralight over I2C`, { skip: !enabled }, async () => {
    const ctx = await createContext({ quiet: true });
    const control = {};
    const script = [
      { match: /ready\r?\n/, send: { present: true, uid: '04A1B2C3' } },
      { match: /swap\r?\n/, send: { uid: '04112233445566', card: 'mifare-ultralight' } },
    ];
    let output = ''; let next = 0;
    const result = await simulate(ctx, {
      sketch, fqbn, platformVersion, lockedLibraries: ['Adafruit PN532@1.3.4', 'Adafruit BusIO@1.17.4'], duration: '10s', until: 'PN532 done', control,
      onSerial(chunk) {
        output += chunk;
        while (script[next]?.match.test(output)) control.send({ device: 'nfc', action: 'set', ...script[next++].send });
      },
      circuit: { devices: [{ id: 'nfc', type: 'pn532', pins }] },
    });
    assert.equal(result.stoppedBy, 'until', result.serial);
    assert.match(result.serial, /fw 32010607\r?\n/);
    // waitready polls every 10 ms and gives up once 200 ms are exceeded.
    const empty = /empty 0 (\d+)/.exec(result.serial);
    assert.ok(empty && Number(empty[1]) >= 200 && Number(empty[1]) < 260, result.serial);
    const reads = [...result.serial.matchAll(/(card|again) ([0-9A-F]+) len (\d+) us (\d+)/g)].map((m) => [m[1], m[2], Number(m[3]), Number(m[4])]);
    assert.deepEqual(reads.map((r) => r.slice(0, 3)), [['card', '04A1B2C3', 4], ['again', '04A1B2C3', 4], ['card', '04112233445566', 7]]);
    // The resting card is ACTIVE: one REQA goes unanswered and the retry follows the ~5 ms probe timeout.
    assert.ok(reads[1][3] > 5000, `resting card read took ${reads[1][3]} µs`);
    const s = result.devices.nfc.state;
    assert.deepEqual([s.samMode, s.selects, s.cardState, s.unmodeled, s.errors, s.antenna], ['normal', 3, 'active', 0, 0, true]);
    assert.equal(result.devices.nfc.level, 'device');
  });
}
