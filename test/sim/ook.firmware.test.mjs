/**
 * [INPUT]: Public simulate API, rc-switch 2.6.4 with the e10_rcswitch sketch, IRremote 4.7.1 with the e10_ir_send sketch.
 * [OUTPUT]: UNO evidence: the rf-transmitter decodes what RCSwitch::send puts on D10 (5393/24 bits protocol 1: 8 frames of 10; 0x2A5/12 bits
 *           protocol 6, inverted: 9 frames), with the pulse length the firmware really produced; the rf-receiver's injected codes
 *           (protocol 1 and 2) are decoded by the firmware's own RCSwitch receiver on interrupt 0; the ir-transmitter decodes IrSender.sendNEC
 *           (software 38 kHz carrier on D3): address 0x10 command 0x2F with one repeat code, then extended address 0x1234 command 0x55.
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const enabled = process.env.ITERB_E2E === '1';

test('UNO: rc-switch transmit is decoded and injected codes are received', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const control = {}; let out = ''; let asked = false;
  const result = await simulate(ctx, {
    sketch: fileURLToPath(new URL('./sketches/e10_rcswitch/', import.meta.url)), fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries: ['rc-switch@2.6.4'],
    duration: '10s', until: 'RF done', control,
    onSerial(chunk) {
      out += chunk;
      if (asked || !/sent/.test(out)) return;
      asked = true;
      control.send({ device: 'rx', action: 'send', code: 1234567, bits: 24, protocol: 1 });
      control.send({ device: 'rx', action: 'send', code: 0xabc, bits: 12, protocol: 2 });
    },
    circuit: { devices: [{ id: 'tx', type: 'rf-transmitter', pins: { data: 'D10' } }, { id: 'rx', type: 'rf-receiver', pins: { data: 'D2' } }] },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  assert.match(result.serial, /got 1234567 24 1\r?\ngot 2748 12 2\r?\nRF done/);
  const sent = result.devices.tx.state.transmissions.map(({ protocol, code, bits, frames }) => ({ protocol, code, bits, frames }));
  assert.deepEqual(sent, [{ protocol: 1, code: 5393, bits: 24, frames: 8 }, { protocol: 6, code: 0x2a5, bits: 12, frames: 9 }]);
  assert.equal(result.devices.tx.state.undecoded, 0);
  /* 固件在第二组码发完 10 遍之前就已解出（until 停下）：第二组还在发 */
  assert.deepEqual([result.devices.rx.state.sends, result.devices.rx.state.busy], [1, true]);
});

test('UNO: IRremote sendNEC on a software carrier is decoded by the ir-transmitter', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const result = await simulate(ctx, {
    sketch: fileURLToPath(new URL('./sketches/e10_ir_send/', import.meta.url)), fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries: ['IRremote@4.7.1'],
    duration: '2s', until: 'IR done',
    circuit: { devices: [{ id: 'ir', type: 'ir-transmitter', pins: { in: 'D3' } }] },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  const s = result.devices.ir.state;
  assert.deepEqual(s.codes.map(({ address, command, repeats }) => ({ address, command, repeats })), [{ address: 0x10, command: 0x2f, repeats: 1 }, { address: 0x1234, command: 0x55, repeats: 0 }]);
  for (const c of s.codes) assert.ok(Math.abs(c.carrierHz - 38000) < 1000, `carrier ${c.carrierHz}`);
  assert.deepEqual(s.raw, []);
});
