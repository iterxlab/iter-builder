/**
 * [INPUT]: Public simulate API, mcp_can 1.5.1 (coryjfowler) and the e10_mcp2515 sketch on an Arduino UNO.
 * [OUTPUT]: UNO evidence for the mcp2515 device over hardware SPI: begin() at 500 kbit/s with an 8 MHz oscillator, masks and filters,
 *           a standard and an extended frame the firmware transmits (device state), injected frames received through the filters
 *           (one filtered out), the INT pin falling on reception and rising after the reads, and loopback mode returning the
 *           firmware's own frame.
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in. Expected values come from DS20001801J (Register 5-1..5-3 bit timing, Section 4.5
 *        filters, Section 10.4 loopback) and the library's documented ID flags (bit 31 extended), not from the model.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/e10_mcp2515/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

test('UNO: mcp_can sends, filters and receives CAN frames through the MCP2515', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const control = {};
  let output = ''; let sent = false;
  const result = await simulate(ctx, {
    sketch, fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries: ['mcp_can@1.5.1'], duration: '6s', until: 'CAN done', control,
    onSerial(chunk) {
      output += chunk;
      if (!sent && /ready1\r?\n/.test(output)) {
        sent = true;
        control.send({ device: 'can', action: 'frame', id: 0x100, data: 'a1b2' });
        control.send({ device: 'can', action: 'frame', id: 0x200, data: 'ff' });
        control.send({ device: 'can', action: 'frame', id: 0x18daf110, ext: true, data: '0102030405060708' });
      }
    },
    circuit: { devices: [{ id: 'can', type: 'mcp2515', pins: { mosi: 'D11', miso: 'D12', sck: 'D13', cs: 'D10', int: 'D2' }, oscillatorHz: 8e6 }] },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  // mcp_can 1.5.1 ships with DEBUG_MODE 1: its progress lines land between "begin " and the CAN_OK it returns.
  assert.match(result.serial, /begin Entering Configuration Mode Successful!\r?\nSetting Baudrate Successful!\r?\n0\r?\n/);
  assert.match(result.serial, /mode 0\r?\nsent 0\r?\nsent 0\r?\nint 1\r?\n/);
  assert.match(result.serial, /rx 0 100 2 A1 B2\r?\n/);
  assert.match(result.serial, /rx 0 98DAF110 8 01 02 03 04 05 06 07 08\r?\n/, 'extended frame into RXB1 via RXF2; bit 31 is the library extended flag');
  assert.match(result.serial, /left 4\r?\nint 1\r?\n/, 'CAN_NOMSG, INT released');
  assert.match(result.serial, /mode 0\r?\nsent 0\r?\nlb 0 101 1 7E\r?\n/);
  const s = result.devices.can.state;
  assert.equal(result.devices.can.level, 'device');
  assert.equal(s.bitrate, 500000);
  assert.equal(s.samplePointPct, 75);
  assert.deepEqual(s.sent.map(({ id, ext, dlc, data }) => ({ id, ext, dlc, data })), [
    { id: 0x123, ext: false, dlc: 3, data: '112233' },
    { id: 0x18db33f1, ext: true, dlc: 8, data: '02010d0000000000' },
    { id: 0x101, ext: false, dlc: 1, data: '7e' },
  ]);
  assert.equal(s.dropped, 1, '0x200 matches no filter');
  assert.equal(s.mode, 'loopback');
  assert.equal(s.unmodeled, 0);
});
