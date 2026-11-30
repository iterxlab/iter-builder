/**
 * [INPUT]: 真实 McuPort、电路合同与外设世界；测试独立推进固件时钟并发送 I2C 字节。
 * [OUTPUT]: VL53L1X 和 VL53L0X 寄存器、量测锁存、供电、校准与重新寻址回归；多颗同址 ToF（VL53L0X ×5、VL53L1X、VL6180X）经 XSHUT/CE 逐颗改址共用一条总线，
 *           以及同址同时应答的总线冲突（开漏线与、i2c-address-collision 事件与 warnings）。
 * [POS]: test/sim 中无需工具链或联网的 ToF 模型行为测试；字节依据 ST DS12385、DS11555、UM2510、UM2039 和各固定版本 Arduino 驱动的寄存器定义。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function tofWorld(type, params = {}) {
  let us = 0;
  const port = new McuPort({ engine: 'clock-test', caps: ['i2c', 'gpio-in', 'gpio-out', 'edges'], resolve: (pin) => pin,
    hw: { nowUs: () => us, input() {}, i2cIndex: () => 0 }, buses: { i2c: 1 } });
  port.powered = true;
  const world = createWorld({ circuit: await loadCircuit({
    devices: [{ id: 'tof', type, pins: { sda: 'A4', scl: 'A5', xshut: 'D4', gpio1: 'D5' }, ...params }],
  }), port });
  const bus = port.i2c[0];
  const pointer = (index) => type === 'vl53l0x' ? [index] : [index >> 8, index & 0xff];
  function transfer(address, bytes) {
    bus.start();
    const addressAck = bus.connect(address, true);
    const dataAcks = addressAck ? bytes.map((byte) => bus.write(byte)) : [];
    bus.stop();
    return [addressAck, ...dataAcks];
  }
  function read(index, length, address = 0x29) {
    bus.start();
    assert.equal(bus.connect(address, true), true);
    for (const byte of pointer(index)) assert.equal(bus.write(byte), true);
    bus.start();
    assert.equal(bus.connect(address, false), true);
    const data = Array.from({ length }, (_, i) => bus.read(i < length - 1));
    bus.stop();
    return data;
  }
  return {
    port, transfer, read,
    write(index, ...data) {
      const bytes = [...pointer(index), ...data];
      assert.deepEqual(transfer(0x29, bytes), Array(bytes.length + 1).fill(true));
    },
    send(raw) { world.send({ device: 'tof', ...raw }); world.pump(); },
    state: () => world.report().tof.state,
    advance(delta) {
      const end = us + delta;
      while (port.nextDueUs() <= end) { us = port.nextDueUs(); port.fireDue(); }
      us = end;
    },
  };
}

test('VL53L1X latches a timed 16-bit distance until the controller clears the interrupt', async () => {
  const w = await tofWorld('vl53l1x', { mm: 400 });
  w.advance(1_200);
  assert.deepEqual(w.read(0x010f, 3), [0xea, 0xcc, 0x10]);
  assert.deepEqual(w.transfer(0x29, [0xff, 0xfe, 0x47]), [true, true, true, false]);
  w.write(0x0030, 0x11); // Select active-low GPIO1 (ST ULD).
  w.write(0x0046, 0x20); // Interrupt on new sample, not distance threshold.
  // ULD 50 ms long-mode timeout codes and long-mode VCSEL periods.
  w.write(0x005e, 0, 0xad, 0x0f, 0, 0xc6, 0x0d);
  w.write(0x0081, 0x9b); // Enable the ULD ranging sequence.
  // 60 ms start-to-start: floor(37 virtual PLL counts/ms × 1.075 × 60) = 2386.
  w.write(0x006c, 0, 0, 0x09, 0x52);
  w.write(0x0087, 0x40);
  w.advance(49_000);
  assert.equal(w.read(0x0031, 1)[0] & 1, 1);
  assert.equal(w.port.level('D5'), 1);
  assert.equal(w.state().rangeMm, null);
  w.advance(1_000);
  assert.equal(w.read(0x0031, 1)[0] & 1, 0);
  assert.equal(w.port.level('D5'), 0);
  assert.equal(w.read(0x0089, 1)[0], 9);
  assert.deepEqual(w.read(0x0096, 2), [0x01, 0x90]);
  assert.equal(w.state().rangeMm, 400);
  w.send({ action: 'set', mm: 800 });
  w.advance(120_000);
  assert.deepEqual(w.read(0x0096, 2), [0x01, 0x90]);
  w.write(0x0086, 1);
  assert.equal(w.read(0x0031, 1)[0] & 1, 1);
  assert.equal(w.port.level('D5'), 1);
  w.advance(50_000);
  assert.deepEqual(w.read(0x0096, 2), [0x03, 0x20]);
  assert.equal(w.read(0x008b, 1)[0], 1);
  w.write(0x0086, 1);
  w.advance(59_000);
  assert.equal(w.state().ready, false);
  w.advance(1_000);
  assert.equal(w.state().ready, true);
  w.write(0x0087, 0x00);
  assert.equal(w.read(0x0031, 1)[0] & 1, 1);
});

test('VL53L1X XSHUT and power cancel conversions and restore the factory address', async () => {
  const w = await tofWorld('vl53l1x');
  w.port.driver('D4', 0, null);
  w.advance(1_200);
  assert.deepEqual(w.transfer(0x29, []), [false]);
  w.port.driver('D4', 1, null);
  w.advance(1_199);
  assert.deepEqual(w.transfer(0x29, []), [false]);
  w.advance(1);
  assert.deepEqual(w.read(0x010f, 2), [0xea, 0xcc]);
  // The address is the part's own register: the chip cannot see who else answers 0x30, so the move is acknowledged.
  // The next 0x30 header is answered by both parts (a collision the world reports), and both receive the bytes.
  const other = [];
  w.port.i2c[0].attach(0x30, { write: (byte) => { other.push(byte); return true; } });
  assert.deepEqual(w.transfer(0x29, [0, 1, 0x30]), [true, true, true, true]);
  assert.deepEqual(w.transfer(0x29, []), [false]);
  assert.deepEqual(w.transfer(0x30, [0, 1, 0x2a]), [true, true, true, true]);
  assert.deepEqual(other, [0, 1, 0x2a]);
  assert.deepEqual(w.transfer(0x29, []), [false]);
  assert.deepEqual(w.read(0x010f, 2, 0x2a), [0xea, 0xcc]);
  assert.deepEqual(w.transfer(0x2a, [0, 0, 0]), [true, true, true, true]);
  assert.deepEqual(w.transfer(0x2a, [0, 0, 1]), [true, true, true, true]);
  w.advance(1_200);
  assert.deepEqual(w.transfer(0x2a, []), [false]);
  assert.equal(w.read(0x00e5, 1)[0] & 1, 1);
  w.write(0x0046, 0x20);
  w.write(0x005e, 0, 0xad, 0x0f, 0, 0xc6, 0x0d);
  w.write(0x0081, 0x9b);
  w.write(0x0087, 0x10);
  w.advance(20_000);
  w.send({ power: false });
  assert.deepEqual(w.transfer(0x29, []), [false]);
  w.send({ power: true });
  w.advance(100_000);
  assert.deepEqual(w.read(0x010f, 2), [0xea, 0xcc]);
  assert.equal(w.state().rangeMm, null);
  assert.equal(w.state().ready, false);
});

test('VL53L1X exports the scene inputs through the public device description', async () => {
  const description = describeDevices().find(({ type }) => type === 'vl53l1x');
  assert.equal(description?.schema, 'iterb.device-description/1');
  assert.deepEqual(description.buses, ['i2c']);
  assert.equal(description.levelCeiling, 'device');
  assert.deepEqual(description.observations.find(({ path }) => path === 'rangeMm'),
    { path: 'rangeMm', type: 'number', unit: 'mm', nullable: true });
  const mm = description.setParams.find(({ name }) => name === 'mm');
  const signal = description.setParams.find(({ name }) => name === 'signal');
  assert.deepEqual([mm.type, mm.unit, mm.integer], ['number', 'mm', true]);
  assert.deepEqual([signal.type, signal.values], ['enum', ['present', 'absent']]);
  const w = await tofWorld('vl53l1x');
  assert.throws(() => w.send({ action: 'set', mm: -1 }), { code: 'SIM_CIRCUIT_INVALID' });
});

test('VL53L0X serves the NVM reference-SPAD reply only after a valid banked strobe', async () => {
  const w = await tofWorld('vl53l0x');
  w.advance(1_200);
  assert.deepEqual(w.read(0xc0, 3), [0xee, 0xaa, 0x10]);
  assert.deepEqual(w.read(0x51, 2), [0x00, 0x99]);
  w.write(0xff, 7);
  w.write(0x94, 0x6b);
  w.write(0x83, 0);
  w.advance(100);
  assert.equal(w.read(0x83, 1)[0], 0);
  w.write(0xff, 0);
  w.write(0x80, 1);
  w.write(0xff, 1);
  w.write(0x00, 0);
  w.write(0xff, 6);
  w.write(0x83, 4);
  w.write(0xff, 7);
  w.write(0x81, 1);
  w.write(0x80, 1);
  w.write(0x94, 0x6b);
  w.write(0x83, 0);
  assert.equal(w.read(0x83, 1)[0], 0);
  w.advance(1);
  assert.notEqual(w.read(0x83, 1)[0], 0);
  w.write(0x83, 1);
  assert.equal(w.read(0x92, 1)[0], 0x90); // Aperture flag + 16 selected SPADs in the virtual NVM.
  w.write(0x81, 0);
  w.write(0xff, 6);
  w.write(0x83, 0);
  w.write(0xff, 1);
  w.write(0x00, 1);
  w.write(0xff, 0);
  w.write(0x80, 0);
  assert.deepEqual(w.read(0xb0, 6), [0, 0xf0, 0xff, 0xff, 0xff, 0xff]);
  assert.equal(w.read(0x83, 1)[0], 0xff); // Bank 7 strobe is not a bank 0 register.
});

test('VL53L0X requires both reference calibration stages before latching an 8-bit indexed range', async () => {
  const w = await tofWorld('vl53l0x', { mm: 300 });
  w.advance(1_200);
  w.write(0x0a, 4);
  w.write(0x84, 0);
  w.write(0xb0, 0, 0xf0, 0xff, 0x0f, 0, 0); // 16 aperture SPADs, indexes 12..27.
  w.write(0x80, 1);
  w.write(0xff, 1);
  w.write(0, 0);
  const [stopToken] = w.read(0x91, 1);
  assert.ok(stopToken > 0 && stopToken < 0xff);
  w.write(0, 1);
  w.write(0xff, 0);
  w.write(0x80, 0);

  function configureRange() {
    w.write(1, 0xe8);
    w.write(0x46, 0); // DSS timeout = one macro period.
    w.write(0x50, 6, 0, 0x63); // Pre-range VCSEL = 14 PCLK, 100 macro periods.
    w.write(0x70, 4, 1, 0xc7); // Final VCSEL = 10 PCLK, 399 total macro periods.
  }
  configureRange();
  w.transfer(0x29, [0, 1]);
  w.advance(30_000);
  assert.equal(w.state().rangeMm, null);
  assert.equal(w.read(0x13, 1)[0] & 7, 0);
  for (const [sequence, command] of [[1, 0x41], [2, 0x01]]) {
    w.write(1, sequence);
    w.write(0, command);
    w.advance(19_999);
    assert.equal(w.read(0x13, 1)[0] & 7, 0);
    w.advance(1);
    assert.notEqual(w.read(0x13, 1)[0] & 7, 0);
    assert.equal(w.state().rangeMm, null);
    w.write(0x0b, 1);
    w.write(0, 0);
  }
  configureRange();
  assert.deepEqual(w.transfer(0x29, [0, 1]), [true, true, false]); // Calibration alone does not restore the stop byte.
  w.write(0x80, 1);
  w.write(0xff, 1);
  w.write(0, 0);
  assert.deepEqual(w.transfer(0x29, [0x91, stopToken ^ 1]), [true, true, false]);
  w.write(0x91, stopToken);
  w.write(0, 1);
  w.write(0xff, 0);
  w.write(0x80, 0);
  w.write(0, 1);
  w.advance(22_000); // Independently derived nominal budget: 22.305 ms.
  assert.equal(w.read(0x13, 1)[0] & 7, 0);
  w.advance(1_000);
  assert.equal(w.port.level('D5'), 0);
  assert.equal((w.read(0x14, 1)[0] & 0x78) >> 3, 11);
  assert.deepEqual(w.read(0x1e, 2), [1, 44]);
  assert.equal(w.state().rangeMm, 300);
  w.write(0x0b, 1);
  assert.equal(w.port.level('D5'), 1);
  assert.deepEqual(w.read(0x1e, 2), [1, 44]);
});

/* Several ToF parts on one bus (the robot-companion pattern: every part leaves the factory at 0x29, each XSHUT/CE goes to
 * its own MCU pin). The MCU drives each enable pin open-drain: 0 holds the part in shutdown, null releases it to the module pull-up. */
async function sharedBus(devices) {
  let us = 0;
  const events = [];
  const port = new McuPort({ engine: 'clock-test', caps: ['i2c', 'gpio-in', 'gpio-out', 'edges'], resolve: (pin) => pin,
    hw: { nowUs: () => us, input() {}, i2cIndex: () => 0 }, buses: { i2c: 1 } });
  port.powered = true;
  const world = createWorld({ circuit: await loadCircuit({ devices }), port, onEvent: (e) => events.push(e) });
  const bus = port.i2c[0];
  const transfer = (address, bytes) => {
    bus.start();
    const acks = [bus.connect(address, true)];
    if (acks[0]) for (const byte of bytes) acks.push(bus.write(byte));
    bus.stop();
    return acks;
  };
  const at = (address, wide = false) => {
    const pointer = (index) => (wide ? [index >> 8, index & 0xff] : [index]);
    const hex = (n) => `0x${n.toString(16)}`;
    return {
      write(index, ...data) {
        const bytes = [...pointer(index), ...data];
        assert.deepEqual(transfer(address, bytes), Array(bytes.length + 1).fill(true), `write ${hex(index)} at ${hex(address)}`);
      },
      read(index, length) {
        bus.start();
        assert.equal(bus.connect(address, true), true, `${hex(address)} answers`);
        for (const byte of pointer(index)) bus.write(byte);
        bus.start();
        assert.equal(bus.connect(address, false), true);
        const data = Array.from({ length }, (_, i) => bus.read(i < length - 1));
        bus.stop();
        return data;
      },
    };
  };
  return {
    port, world, transfer, at,
    collisions: () => events.filter((e) => e.kind === 'i2c-address-collision'),
    state: (id) => world.report()[id].state,
    advance(delta) {
      const end = us + delta;
      while (port.nextDueUs() <= end) { us = port.nextDueUs(); port.fireDue(); }
      us = end;
    },
  };
}

/* The register sequence of the calibration test above (Pololu VL53L0X 1.3.1 init, then one single-shot range), at any address. */
function vl53l0xRange(w, chip) {
  chip.write(0x0a, 4);
  chip.write(0x84, 0);
  chip.write(0xb0, 0, 0xf0, 0xff, 0x0f, 0, 0);
  chip.write(0x80, 1); chip.write(0xff, 1); chip.write(0, 0);
  const [stopToken] = chip.read(0x91, 1);
  chip.write(0, 1); chip.write(0xff, 0); chip.write(0x80, 0);
  const configureRange = () => { chip.write(1, 0xe8); chip.write(0x46, 0); chip.write(0x50, 6, 0, 0x63); chip.write(0x70, 4, 1, 0xc7); };
  configureRange();
  for (const [sequence, command] of [[1, 0x41], [2, 0x01]]) {
    chip.write(1, sequence); chip.write(0, command);
    w.advance(20_000);
    chip.write(0x0b, 1); chip.write(0, 0);
  }
  configureRange();
  chip.write(0x80, 1); chip.write(0xff, 1); chip.write(0, 0); chip.write(0x91, stopToken); chip.write(0, 1); chip.write(0xff, 0); chip.write(0x80, 0);
  chip.write(0, 1);
  w.advance(23_000);
  assert.equal((chip.read(0x14, 1)[0] & 0x78) >> 3, 11);
  const [high, low] = chip.read(0x1e, 2);
  chip.write(0x0b, 1);
  return high * 256 + low;
}

test('five VL53L0X at the factory 0x29 share one bus: XSHUT releases them one by one and each answers its new 0x8A address', async () => {
  const xshut = ['D2', 'D3', 'D4', 'D5', 'D6'];
  const mm = [150, 320, 480, 640, 910];
  // Building the circuit is not an error: five parts at 0x29 is how the board ships.
  const w = await sharedBus(xshut.map((pin, i) => ({ id: `tof${i}`, type: 'vl53l0x', pins: { sda: 'A4', scl: 'A5', xshut: pin }, mm: mm[i] })));
  for (const pin of xshut) w.port.driver(pin, 0, null);
  assert.deepEqual(w.transfer(0x29, []), [false]); // All in shutdown: nobody answers.
  for (const [i, pin] of xshut.entries()) {
    assert.equal(w.state(`tof${i}`).phase, 'standby');
    w.port.driver(pin, null, null); // Open-drain release; the module pull-up raises XSHUT.
    w.advance(1_200); // DS11555 boot time.
    assert.deepEqual(w.at(0x29).read(0xc0, 1), [0xee]);
    w.at(0x29).write(0x8a, 0x30 + i);
    assert.deepEqual(w.transfer(0x29, []), [false]);
    assert.equal(w.state(`tof${i}`).address, 0x30 + i);
  }
  for (const [i, expected] of mm.entries()) {
    assert.deepEqual(w.at(0x30 + i).read(0x8a, 1), [0x30 + i]);
    assert.equal(vl53l0xRange(w, w.at(0x30 + i)), expected);
    assert.equal(w.state(`tof${i}`).rangeMm, expected);
  }
  assert.deepEqual(w.collisions(), []);
  assert.deepEqual(w.world.warnings(), []);
  // XSHUT low again: the part forgets its address and boots back at 0x29, alone there.
  w.port.driver('D4', 0, null);
  assert.deepEqual(w.transfer(0x32, []), [false]);
  assert.equal(w.state('tof2').address, 0x29);
  w.port.driver('D4', null, null);
  w.advance(1_200);
  assert.deepEqual(w.at(0x29).read(0x8a, 1), [0x29]);
  assert.deepEqual(w.transfer(0x32, []), [false]);
  assert.deepEqual(w.collisions(), []);
});

test('two active VL53L0X at one address collide on the bus: both take writes, reads are wired-AND, the world reports it', async () => {
  const w = await sharedBus([
    { id: 'left', type: 'vl53l0x', pins: { sda: 'A4', scl: 'A5', xshut: 'D2' } },
    { id: 'right', type: 'vl53l0x', pins: { sda: 'A4', scl: 'A5', xshut: 'D3' } },
  ]);
  w.advance(1_200);
  assert.deepEqual(w.collisions(), []); // Sharing an address is no fault until a header is answered by both.
  // Neither XSHUT is held: both acknowledge the header and both take the write, so the conflict follows them to 0x31.
  assert.deepEqual(w.transfer(0x29, [0x8a, 0x31]), [true, true, true]);
  assert.equal(w.state('left').address, 0x31);
  assert.equal(w.state('right').address, 0x31);
  // Shutdown takes one off the bus: the other answers alone, and the released one boots back at 0x29.
  w.port.driver('D3', 0, null);
  assert.deepEqual(w.at(0x31).read(0x8a, 1), [0x31]);
  w.port.driver('D3', null, null);
  w.advance(1_200);
  w.at(0x29).write(0x0a, 0x04); // Only right holds GPIO config 0x04; left's register is still 0.
  w.at(0x29).write(0x8a, 0x31);
  // Both active at 0x31 again: the read is the wired-AND of 0x00 and 0x04, not either part's value.
  assert.deepEqual(w.at(0x31).read(0x0a, 1), [0x00]);
  // One event when each address/responder combination first collides; the warning counts every colliding header.
  assert.deepEqual(w.collisions().map((e) => [e.device, e.data.address, e.data.write, e.data.devices]), [
    [null, 0x29, true, ['left', 'right']],
    [null, 0x31, true, ['left', 'right']],
  ]);
  const warnings = w.world.warnings();
  assert.deepEqual(warnings.map(({ driver, code, address, devices, count }) => ({ driver, code, address, devices, count })), [
    { driver: 'i2c-collision', code: 'SIM_I2C_ADDRESS_COLLISION', address: 0x29, devices: ['left', 'right'], count: 1 },
    { driver: 'i2c-collision', code: 'SIM_I2C_ADDRESS_COLLISION', address: 0x31, devices: ['left', 'right'], count: 2 },
  ]);
  assert.match(warnings[0].message, /^SIM_I2C_ADDRESS_COLLISION: left, right answered I2C address 0x29/);
});

test('VL53L1X (XSHUT) and VL6180X (GPIO0/CE) readdress one by one on the same bus', async () => {
  const w = await sharedBus([
    { id: 'l1', type: 'vl53l1x', pins: { sda: 'A4', scl: 'A5', xshut: 'D2' } },
    { id: 'l1b', type: 'vl53l1x', pins: { sda: 'A4', scl: 'A5', xshut: 'D3' } },
    { id: 'ps', type: 'vl6180x', pins: { sda: 'A4', scl: 'A5', gpio0: 'D4' } },
  ]);
  for (const pin of ['D2', 'D3', 'D4']) w.port.driver(pin, 0, null);
  w.advance(1_200);
  assert.deepEqual(w.transfer(0x29, []), [false]);
  for (const [pin, id, register, next] of [['D2', 'l1', 0x0001, 0x40], ['D3', 'l1b', 0x0001, 0x41], ['D4', 'ps', 0x0212, 0x42]]) {
    w.port.driver(pin, null, null);
    w.advance(1_200);
    w.at(0x29, true).write(register, next);
    assert.deepEqual(w.transfer(0x29, []), [false]);
    assert.equal(w.state(id).address, next);
  }
  assert.deepEqual(w.at(0x40, true).read(0x010f, 2), [0xea, 0xcc]);
  assert.deepEqual(w.at(0x41, true).read(0x010f, 2), [0xea, 0xcc]);
  assert.deepEqual(w.at(0x42, true).read(0x000, 1), [0xb4]); // VL6180X IDENTIFICATION__MODEL_ID.
  assert.deepEqual(w.collisions(), []);
  // CE low is hardware standby; the next boot is back at 0x29.
  w.port.driver('D4', 0, null);
  assert.deepEqual(w.transfer(0x42, []), [false]);
  w.port.driver('D4', null, null);
  w.advance(1_200);
  assert.deepEqual(w.at(0x29, true).read(0x000, 1), [0xb4]);
  assert.equal(w.state('ps').address, 0x29);
});
