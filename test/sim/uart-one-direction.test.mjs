/**
 * [INPUT]: 各引擎的 UART 归属函数（avr / rp2040 的 uartIndex、renode 的 busIndex）、ESP32 与 ESP8266 的端口工厂、McuPort 与外设世界；手动时钟，不需要固件与工具链。
 * [OUTPUT]: UART 只接一个方向的离线回归：只接 MCU TX 时器件照样收到字节，自己写的字节到不了 MCU、也不去驱动别的脚；只接 MCU RX 的器件不变；两脚都不给报错；
 *           ESP32 上同一路串口的 TX 与 RX 分给两个器件时各走各的方向；几路串口都没给同一个方向的脚（-1）时互不相干；setPins 后来补上脚时波特率与已收到的字节不丢。
 * [POS]: test/sim 的 UART 接线证据，npm test 必跑；真实固件的证据：AVR 在 input-serial-devices.firmware.test.mjs，经典 ESP32 与 ESP8266 在 esp-uart-directions.firmware.test.mjs；RP2040、STM32 没有跑过。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { AVR_MCUS, uartIndex as avrUartIndex } from '../../src/sim/engines/avr.mjs';
import { uartIndex as rp2040UartIndex } from '../../src/sim/engines/rp2040.mjs';
import { STM32_SERIES, busIndex } from '../../src/sim/engines/renode/stm32.mjs';
import { createEspPort } from '../../src/sim/esp/port.mjs';
import { createEsp8266Port } from '../../src/sim/esp8266/port.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { uartFor } from '../../src/sim/world/wires.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const MOVE = '#1P1600T100D0\r\n';
const board = (pins, id = 'board') => ({ id, type: 'serial-servo-board', pins });
/* RDM6300：只有模块 TX → MCU RX 的读卡器 */
const reader = (rx) => ({ id: 'reader', type: 'uart-event', model: 'rdm6300', pins: { rx } });

function clocked() {
  let t = 0;
  const hw = { nowUs: () => t, input() {}, analog() {}, boot() {}, halt() {}, idleTo() {} };
  const run = (port, us) => { const end = t + us; while (port.nextDueUs() <= end) { t = Math.max(t, port.nextDueUs()); port.fireDue(); } t = end; };
  return { hw, run };
}
const wire = async (port, devices) => createWorld({ circuit: await loadCircuit({ devices }), port });

test('every engine finds the hardware UART from one pin, and from no pin finds none', () => {
  const mega = AVR_MCUS.atmega2560.buses.usart;
  const uart = STM32_SERIES[Object.keys(STM32_SERIES)[0]].buses.uart;
  const [first] = uart; const tx = first.tx[0]; const rx = first.rx[0];
  const engines = {
    avr: [(a, b) => avrUartIndex(mega, a, b), 'D18', 'D19', 1, 'D17'],
    rp2040: [rp2040UartIndex, 'GP4', 'GP5', 1, 'GP1'],
    renode: [(a, b) => busIndex(uart, a, 'tx', b, 'rx'), tx, rx, 0, uart[1].rx[0]],
  };
  for (const [name, [index, txPin, rxPin, expected, otherRx]] of Object.entries(engines)) {
    assert.equal(index(txPin, rxPin), expected, `${name}: both`);
    assert.equal(index(txPin, undefined), expected, `${name}: TX only`);
    assert.equal(index(undefined, rxPin), expected, `${name}: RX only`);
    assert.equal(index(txPin, otherRx), -1, `${name}: pins of two UARTs`);
    assert.equal(index(rxPin, undefined), -1, `${name}: an RX pin is not a TX pin`);
    assert.equal(index(undefined, undefined), -1, `${name}: no pin`);
  }
});

test('hardware UART: a board on the MCU TX pin alone obeys, and its OK does not reach the MCU', async () => {
  const { hw, run } = clocked();
  const mega = AVR_MCUS.atmega2560.buses.usart;
  const port = new McuPort({ engine: 'fake', caps: ['uart', 'gpio-in', 'gpio-out'], resolve: (pin) => pin, hw: { ...hw, uartIndex: (tx, rx) => avrUartIndex(mega, tx, rx) }, buses: { uart: 4 } });
  port.powered = true;
  const received = [];
  port.uart[1].feed = (byte) => { received.push(byte); return true; };
  const world = await wire(port, [board({ tx: 'D18' })]);
  for (const byte of Buffer.from(MOVE)) port.uart[1].fromMcu(byte);
  run(port, 300_000);
  assert.deepEqual(world.report().board.state.pulses, { 1: 1600 });
  assert.deepEqual(received, []);
});

function softPort() {
  const { hw, run } = clocked();
  const port = new McuPort({ engine: 'fake', caps: ['uart', 'gpio-out', 'gpio-in', 'edges'], resolve: (pin) => pin, hw });
  port.powered = true;
  const drives = [];
  const drive = port.drive.bind(port);
  port.drive = (pin, ...rest) => { drives.push(pin); return drive(pin, ...rest); };
  const send = (pin, text, baud = 9600) => {
    for (const byte of Buffer.from(text)) for (const level of [0, ...Array.from({ length: 8 }, (_, i) => (byte >> i) & 1), 1]) { port.driver(pin, level, null); run(port, 1e6 / baud); }
  };
  port.driver('D3', 1, null);
  return { port, run: (us) => run(port, us), send, drives };
}

test('software UART: the same on ordinary pins; nothing drives a pin that is not wired', async () => {
  const b = softPort();
  const world = await wire(b.port, [board({ tx: 'D3' })]);
  b.send('D3', MOVE);
  b.run(300_000);
  assert.deepEqual(world.report().board.state.pulses, { 1: 1600 });
  assert.deepEqual(b.drives, []);
});

test('software UART: a device on the MCU RX pin alone still sends', async () => {
  const b = softPort();
  const world = await wire(b.port, [reader('D2')]);
  world.send({ at: 1, device: 'reader', action: 'event', tag: '62E3086CED' }); world.pump();
  b.run(100_000);
  assert.ok(b.drives.length > 2 && b.drives.every((pin) => pin === 'D2'));
});

test('a UART without any pin is an error', async () => {
  assert.throws(() => uartFor(softPort().port, undefined, undefined), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(loadCircuit({ devices: [board({})] }), { code: 'SIM_CIRCUIT_INVALID' });
});

/* ---------------------------------------------------------------- ESP32 */

function esp32() {
  const { hw, run } = clocked(); const written = [];
  const { port, hostlink } = createEspPort({ engine: 'fake-esp', chip: 'esp32c3', hw, write: (b) => written.push(Buffer.from(b).toString()), onConsole() {} });
  port.powered = true;
  const send = (op, bytes) => hostlink.feed(`\x1e${op}${Buffer.from(bytes).toString('hex')}\n`);
  const u32 = (v) => [v & 255, (v >> 8) & 255, (v >> 16) & 255, v >>> 24];
  return {
    port, hostlink, run: (us) => run(port, us),
    open: (nr, rx, tx, baud) => send('U', [nr, rx & 0xff, tx & 0xff, ...u32(baud)]),
    print: (nr, text) => send('u', [nr, ...Buffer.from(text)]),
    read: (nr) => { send('a', [nr, 64, 0]); return Buffer.from(written.at(-1).slice(1).trim(), 'hex').toString('latin1'); },
  };
}

test('ESP32: one UART whose TX and RX go to two different devices serves both', async () => {
  const e = esp32();
  const world = await wire(e.port, [board({ tx: 'GPIO17' }), reader('GPIO16')]);
  e.open(1, 16, 17, 9600);
  assert.deepEqual(e.port.runWarnings().filter((w) => w.driver === 'uart-silent'), []);
  world.send({ at: 1, device: 'reader', action: 'event', tag: '62E3086CED' }); world.pump();
  e.print(1, MOVE);
  e.run(300_000);
  assert.deepEqual(world.report().board.state.pulses, { 1: 1600 });
  assert.match(e.read(1), /^\x0262E3086CED..\x03$/, 'only the reader is on the RX pin');
});

test('ESP32: two devices on one TX pin both hear; only the one with RX wired answers', async () => {
  const e = esp32();
  const world = await wire(e.port, [board({ tx: 'GPIO17', rx: 'GPIO16' }), board({ tx: 'GPIO17' }, 'second')]);
  e.open(1, 16, 17, 9600);
  e.print(1, MOVE);
  e.run(300_000);
  assert.deepEqual([world.report().board.state.commands, world.report().second.state.commands], [1, 1]);
  assert.equal(e.read(1), 'OK');
});

test('ESP32: a TX-only device on a pin no UART opened is reported, and follows the firmware to new pins', async () => {
  const e = esp32();
  const world = await wire(e.port, [board({ tx: 'GPIO21' })]);
  e.open(1, 16, 17, 9600);
  e.print(1, MOVE);
  e.run(300_000);
  assert.equal(world.report().board.state.commands, 0);
  const [warning] = e.port.runWarnings();
  assert.equal(warning.driver, 'uart-silent');
  assert.match(warning.message, /GPIO21/);
  assert.doesNotMatch(warning.message, /undefined/);
  e.open(1, 20, 21, 9600);
  e.print(1, MOVE);
  e.run(300_000);
  assert.equal(world.report().board.state.commands, 1);
  assert.deepEqual(e.port.runWarnings().filter((w) => w.driver === 'uart-silent'), []);
});

test('ESP32: power off also drops what a one-direction device still had on the wire', async () => {
  const e = esp32();
  const world = await wire(e.port, [reader('GPIO16')]);
  e.open(1, 16, 17, 9600);
  world.send({ at: 1, device: 'reader', action: 'event', tag: '62E3086CED' }); world.pump();
  e.run(4000);
  assert.equal(e.port.uartLink('GPIO17', 'GPIO16').rx.length, 3, '9600 baud: three whole bytes in 4 ms, eleven still to come');
  e.hostlink.reset();
  e.open(1, 16, 17, 9600);
  e.run(100_000);
  assert.equal(e.read(1), '');
});

const byteUs = (baud) => 1e7 / baud;

test('ESP32: two UARTs opened without a TX pin (Serial1.begin(…, rx, -1)) stay apart', () => {
  const e = esp32();
  e.open(1, 16, -1, 9600);
  e.open(2, 18, -1, 115200);
  const [one, two] = [e.port.uartLink(undefined, 'GPIO16'), e.port.uartLink(undefined, 'GPIO18')];
  assert.deepEqual([one.byteUs, two.byteUs], [byteUs(9600), byteUs(115200)]);
  one.write([0x41]); two.write([0x42]);
  e.run(5000);
  assert.deepEqual([e.read(1), e.read(2)], ['A', 'B']);
  one.write([0x43]);
  e.run(5000);
  two.close();
  assert.equal(e.read(1), 'C', 'closing the second UART leaves the first one alone');
});

test('ESP32: two UARTs opened without an RX pin stay apart', async () => {
  const e = esp32();
  const world = await wire(e.port, [board({ tx: 'GPIO17' }), board({ tx: 'GPIO19' }, 'second')]);
  e.open(1, -1, 17, 9600);
  e.open(2, -1, 19, 115200);
  assert.deepEqual([e.port.uartLink('GPIO17', undefined).byteUs, e.port.uartLink('GPIO19', undefined).byteUs], [byteUs(9600), byteUs(115200)]);
  e.print(1, MOVE);
  e.run(5000);
  assert.equal(world.report().board.state.commands, 0, 'still going out at 9600 baud, not at the other UART\'s rate');
  e.run(300_000);
  assert.deepEqual([world.report().board.state.commands, world.report().second.state.commands], [1, 0]);
  assert.deepEqual([e.read(1), e.read(2)], ['', '']);
});

test('ESP32: a pin added later by setPins keeps the baud rate and the bytes already received', async () => {
  const e = esp32();
  const world = await wire(e.port, [board({ tx: 'GPIO17' }), { id: 'peer', type: 'uart-peer', baud: 9600, pins: { tx: 'GPIO21', rx: 'GPIO16' } }]);
  e.open(1, 16, -1, 9600);
  world.send({ at: 1, device: 'peer', action: 'send', text: 'hi' }); world.pump();
  e.run(10_000);
  e.open(1, -1, 17, 0); // setPins 不带波特率
  assert.equal(e.read(1), 'hi');
  assert.equal(e.port.uartLink('GPIO17', 'GPIO16').byteUs, byteUs(9600));
  e.print(1, MOVE);
  e.run(5000);
  assert.equal(world.report().board.state.commands, 0, 'fifteen bytes take 15.6 ms at 9600 baud');
  e.run(300_000);
  assert.deepEqual(world.report().board.state.pulses, { 1: 1600 });
  world.send({ at: 400, device: 'peer', action: 'send', text: 'ok' }); world.pump();
  e.run(100_000);
  assert.equal(e.read(1), 'ok', 'each byte is read once');
});

test('ESP32: a UART with no pins yet sends nowhere and starts working when setPins names them', async () => {
  const e = esp32();
  const world = await wire(e.port, [board({ tx: 'GPIO17' }), board({ tx: 'GPIO19' }, 'second')]);
  e.open(1, -1, -1, 9600);
  e.open(2, -1, -1, 115200);
  e.print(1, MOVE);
  assert.equal(e.read(1), '');
  e.run(100_000);
  e.open(1, 16, 17, 0);
  assert.equal(e.port.uartLink('GPIO17', 'GPIO16').byteUs, byteUs(9600));
  e.print(1, MOVE);
  e.run(300_000);
  assert.deepEqual([world.report().board.state.commands, world.report().second.state.commands], [1, 0]);
});

/* ---------------------------------------------------------------- ESP8266 */

test('ESP8266: UART1 (TX on GPIO2, no RX pin) reaches a board on GPIO2 alone', async () => {
  const { hw, run } = clocked();
  const { port } = createEsp8266Port({ hw });
  port.powered = true;
  const world = await wire(port, [board({ tx: 'GPIO2' })]);
  port.uart1Sent(Buffer.from(MOVE));
  run(port, 300_000);
  assert.deepEqual(world.report().board.state.pulses, { 1: 1600 });
});
