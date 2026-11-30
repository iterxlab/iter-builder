/** ESP32 GPIO hostlink → shared software-I2C write/ACK decoder → actual wired I2cBus; hardware Wire remains single-delivery. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createEspPort } from '../../src/sim/esp/port.mjs';
import { i2cFor } from '../../src/sim/world/wires.mjs';

test('ESP GPIO hostlink software I2C reaches the wired bus and returns address/data ACK', () => {
  const replies = [];
  const { port, hostlink } = createEspPort({ engine: 'esp-emu', chip: 'esp32c3',
    hw: { nowUs: () => 0, input() {} }, write: (bytes) => replies.push(Buffer.from(bytes)), onConsole() {} });
  port.powered = true;
  const send = (op, payload) => hostlink.feed(`\x1e${op}${Buffer.from(payload).toString('hex')}\n`);
  const bus = i2cFor(port, 'GPIO4', 'GPIO5');
  i2cFor(port, 'GPIO4', 'GPIO5'); // multiple devices must not install duplicate decoders
  const bytes = [];
  bus.attach(0x3c, { write: (value) => { bytes.push(value); return true; } });
  const pin = (n, high) => send('P', [n, high ? 5 : 2]); // INPUT_PULLUP releases, OUTPUT drives low
  const sda = (v) => pin(4, v), scl = (v) => pin(5, v);
  const byte = (value) => {
    for (let bit = 7; bit >= 0; bit--) { sda((value >> bit) & 1); scl(1); scl(0); }
    sda(1); scl(1); send('G', [4]);
    const ack = replies.at(-1).toString() === '\x1e00\n';
    scl(0); return ack;
  };
  const transaction = (address, values) => {
    sda(1); scl(1); sda(0); scl(0);
    const acks = [byte(address << 1), ...values.map(byte)];
    sda(0); scl(1); sda(1); return acks;
  };
  assert.deepEqual(transaction(0x3c, [0x00, 0xaf]), [true, true, true]);
  assert.deepEqual(bytes, [0x00, 0xaf]);
  assert.deepEqual(transaction(0x3d, []), [false]);
  assert.equal(port.level('GPIO4'), 1);
  // Hardware Wire transactions on the same pair must not be decoded a second time.
  send('I', [0, 4, 5]);
  send('w', [0, 0x3c, 0, 0, 0, 0x00, 0xae]);
  assert.deepEqual(bytes, [0x00, 0xaf, 0x00, 0xae]);
});
