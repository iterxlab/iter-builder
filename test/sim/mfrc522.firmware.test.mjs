/**
 * [INPUT]: Public simulate API, MFRC522 1.4.12 (miguelbalboa) and the e5_mfrc522 sketch.
 * [OUTPUT]: UNO evidence for the mfrc522 model: VersionReg 0x92, the 25 ms empty-field timeout, a 4-byte Classic 1K
 *           (UID, SAK 0x08, type name), HaltA, a halted card ignoring REQA and answering WUPA, and a 7-byte Ultralight swapped in.
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in. The ESP32-C3 half is not run: the model is proven on UNO and the C3 shim's bus call shapes keep one representative each (test/sim/CLAUDE.md).
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/e5_mfrc522/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

for (const [board, fqbn, platformVersion, pins] of [
  ['UNO', 'arduino:avr:uno', '1.8.8', { mosi: 'D11', miso: 'D12', sck: 'D13', cs: 'D10', rst: 'D9' }],
]) {
  test(`${board}: MFRC522 reads a Classic 1K and an Ultralight, halts and wakes a card`, { skip: !enabled }, async () => {
    const ctx = await createContext({ quiet: true });
    const control = {};
    const script = [
      { match: /ready\r?\n/, send: { present: true, uid: '04A1B2C3' } },
      { match: /swap\r?\n/, send: { uid: '04112233445566', card: 'mifare-ultralight' } },
    ];
    let output = ''; let next = 0;
    const result = await simulate(ctx, {
      sketch, fqbn, platformVersion, lockedLibraries: ['MFRC522@1.4.12'], duration: '10s', until: 'RFID done', control,
      onSerial(chunk) {
        output += chunk;
        while (script[next]?.match.test(output)) control.send({ device: 'rfid', action: 'set', ...script[next++].send });
      },
      circuit: { devices: [{ id: 'rfid', type: 'mfrc522', pins }] },
    });
    assert.equal(result.stoppedBy, 'until', result.serial);
    assert.match(result.serial, /version 92\r?\n/);
    const empty = /empty 0 (\d+)/.exec(result.serial);
    assert.ok(empty, result.serial);
    // The REQA itself plus the 25.03 ms timer; the remainder is the library's SPI register traffic.
    assert.ok(Number(empty[1]) >= 25_000 && Number(empty[1]) < 30_000, `empty-field REQA took ${empty[1]} µs`);
    assert.match(result.serial, /card 04A1B2C3 sak 8 type MIFARE 1KB\r?\n/);
    // STATUS_OK = 0: HLTA has no answer and the library takes the timeout as success.
    assert.match(result.serial, /halt 0\r?\nafter halt 0\r?\nwupa 0 4\r?\n/);
    assert.match(result.serial, /card 04112233445566 sak 0 type MIFARE Ultralight or Ultralight C\r?\n/);
    const s = result.devices.rfid.state;
    assert.deepEqual([s.selects, s.cardState, s.unmodeled, s.antenna], [2, 'halt', 0, true]);
    assert.equal(result.devices.rfid.level, 'device');
  });
}
