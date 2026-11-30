/**
 * [INPUT]: simulate、固定版本 SparkFun VL53L1X 与 Pololu VL53L0X 库、对应 Arduino sketch。
 * [OUTPUT]: UNO/C3 固件证据：初始化、错址/XSHUT、改址、距离变化、超量程及无信号；S3 五颗同址 VL53L0X 逐颗改址与冲突报告；STM32 改址后的寄存器读回和地址探测。
 * [POS]: test/sim 的 ToF 固件回归；设置 ITERB_E2E=1 启用。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';
import { followFirmware } from './follow.mjs';

const enabled = process.env.ITERB_E2E === '1';
const boards = [
  ['UNO', 'arduino:avr:uno', 'A4', 'A5', 'D4'],
  ['ESP32-C3', 'esp32:esp32:esp32c3', 'GPIO8', 'GPIO9', 'GPIO10'],
];

for (const board of ['bluepill', 'blackpill']) {
  test(`${board}: Renode follows I2C address changes and observes unanswered probes`, { skip: !enabled }, async () => {
    const ctx = await createContext({ quiet: true });
    const pins = { sda: 'PB7', scl: 'PB6' };
    const result = await simulate(ctx, {
      fqbn: board,
      platformVersion: '3.0.0',
      sketch: fileURLToPath(new URL('./sketches/stm32_i2c_readdress', import.meta.url)),
      duration: '1s', until: 'done',
      circuit: { devices: [
        { id: 'first', type: 'vl53l0x', pins: { ...pins, xshut: 'PB0' } },
        { id: 'second', type: 'vl53l0x', pins: { ...pins, xshut: 'PB1' } },
        { id: 'bus', type: 'i2c-monitor', pins },
      ] },
    });
    const { addresses } = result.devices.bus.state;
    assert.match(result.serial, /move0=0\r?\nmove1=0\r?\nmodel30=EE\r?\nold=2\r?\npair31=EEAA\r?\nempty=2\r?\ntriple30=EEAA10\r?\npresent=0\r?\ndone/, `${result.serial}\nI2C: ${JSON.stringify(result.devices.bus.state.recent)}`);
    assert.equal(result.devices.first.state.address, 0x30);
    assert.equal(result.devices.second.state.address, 0x31);
    assert.equal(addresses['0x29'].nacked, 1, JSON.stringify(result.devices.bus.state.recent));
    assert.deepEqual(addresses['0x20'], { acked: 0, nacked: 1, bytes: 0 });
    assert.deepEqual(result.devices.bus.state.recent.map(t => [t.address, t.write, t.ack, t.bytes]), [
      [0x29, true, true, [0x8a, 0x30]],
      [0x29, true, true, [0x8a, 0x31]],
      [0x30, true, true, [0xc0]],
      [0x30, false, true, [0xee]],
      [0x29, true, false, []],
      [0x31, true, true, [0xc0]],
      [0x31, false, true, [0xee, 0xaa]],
      [0x20, true, false, []],
      [0x30, true, true, [0xc0]],
      [0x30, false, true, [0xee, 0xaa, 0x10]],
      [0x31, true, true, []],
    ]);
  });
}

for (const [board, fqbn, sda, scl, xshut] of boards) {
  test(`${board}: SparkFun VL53L1X reads a changed scene and reports invalid range statuses`, { skip: !enabled }, async () => {
    const change = (scene) => [{ device: 'sensor', action: 'set', ...scene }];
    // ST UM2510 §7.18 and SparkFun's ULD: the register directly reports millimeters.
    // A hardware error can report any invalid payload; the status is the contract.
    const steps = [
      { name: 'original range', serial: /range=400 status=0\r?\n/, send: change({ mm: 800 }) },
      { name: 'changed range', serial: /range=800 status=0\r?\n/, send: change({ mm: 4500 }) },
      { name: 'out of bounds', serial: /range=\d+ status=4\r?\n/, send: change({ mm: 800, signal: 'absent' }) },
      { name: 'no signal', serial: /range=\d+ status=2\r?\n/ },
    ];
    const follow = followFirmware(steps);
    const ctx = await createContext({ quiet: true });
    const result = await simulate(ctx, {
      fqbn,
      sketch: fileURLToPath(new URL('./sketches/vl53l1x_library', import.meta.url)),
      lockedLibraries: ['SparkFun VL53L1X 4m Laser Distance Sensor@1.2.12'],
      duration: '3s',
      circuit: { devices: [{ id: 'sensor', type: 'vl53l1x', pins: { sda, scl, xshut }, mm: 400 }] },
      control: follow.control, signal: follow.signal, onSerial: follow.onSerial,
    });
    assert.match(result.serial, /held=0 wrong=0 init=1 old=0 new=1\r?\n/);
    assert.equal(follow.done(), true, result.serial);
    assert.equal(result.devices.sensor.level, 'device');
    assert.equal(result.devices.sensor.state.rangeStatus, 'signal-fail');
    assert.equal(result.devices.sensor.state.rangeMm, null);
    assert.equal(result.devices.sensor.state.address, 0x2a);
    assert.doesNotMatch(result.serial, /timed out/);
    console.log(`${board} VL53L1X: ${result.serial.trim().replace(/\r?\n/g, '; ')}`);
  });

  test(`${board}: Pololu VL53L0X initializes banked calibration and reads the changed scene`, { skip: !enabled }, async () => {
    const change = (scene) => [{ device: 'sensor', action: 'set', ...scene }];
    const follow = followFirmware([
      { name: 'original range', serial: /range=300 rawStatus=11\r?\n/, send: change({ mm: 700 }) },
      { name: 'changed range', serial: /range=700 rawStatus=11\r?\n/, send: change({ mm: 2500 }) },
      { name: 'phase fail', serial: /range=\d+ rawStatus=6\r?\n/, send: change({ mm: 700, signal: 'absent' }) },
      { name: 'no signal', serial: /range=\d+ rawStatus=4\r?\n/ },
    ]);
    const ctx = await createContext({ quiet: true });
    const result = await simulate(ctx, {
      fqbn,
      sketch: fileURLToPath(new URL('./sketches/vl53l0x_library', import.meta.url)),
      lockedLibraries: ['VL53L0X@1.3.1'],
      duration: '3s',
      circuit: { devices: [{ id: 'sensor', type: 'vl53l0x', pins: { sda, scl, xshut }, mm: 300 }] },
      control: follow.control, signal: follow.signal, onSerial: follow.onSerial,
    });
    assert.match(result.serial, /held=0 wrong=0 init=1 old=0 new=1\r?\n/);
    assert.equal(follow.done(), true, result.serial);
    assert.equal(result.devices.sensor.level, 'device');
    assert.equal(result.devices.sensor.state.rangeStatus, 'signal-fail');
    assert.equal(result.devices.sensor.state.rangeMm, null);
    assert.equal(result.devices.sensor.state.address, 0x2a);
    assert.doesNotMatch(result.serial, /timed out/);
    console.log(`${board} VL53L0X: ${result.serial.trim().replace(/\r?\n/g, '; ')}`);
  });
}

/* The robot-companion bring-up (five VL53L0X, factory 0x29, XSHUT each on its own ESP32-S3 GPIO): before the bus judged
 * address conflicts at the transaction, registering the second sensor threw and the run failed before any firmware ran. */
const FIVE = { fqbn: 'esp32:esp32:esp32s3', sketch: fileURLToPath(new URL('./sketches/vl53l0x_xshut_five', import.meta.url)), lockedLibraries: ['VL53L0X@1.3.1'], duration: '2s', until: 'done' };
const XSHUT = ['GPIO4', 'GPIO5', 'GPIO6', 'GPIO7', 'GPIO15'];
const MM = [150, 320, 480, 640, 910];

test('ESP32-S3: five VL53L0X at 0x29 are readdressed one by one through XSHUT and each reads its own distance', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const result = await simulate(ctx, {
    ...FIVE,
    circuit: { devices: XSHUT.map((xshut, i) => ({ id: `tof${i}`, type: 'vl53l0x', pins: { sda: 'GPIO8', scl: 'GPIO9', xshut }, mm: MM[i] })) },
  });
  assert.match(result.serial, /held=0\r?\n/);
  for (const [i, mm] of MM.entries()) {
    assert.match(result.serial, new RegExp(`init ${i} ok=1 new=1 old=0\r?\n`));
    assert.match(result.serial, new RegExp(`range ${i} addr=0x${(0x30 + i).toString(16).toUpperCase()} mm=${mm} timeout=0\r?\n`));
    assert.equal(result.devices[`tof${i}`].state.address, 0x30 + i);
    assert.equal(result.devices[`tof${i}`].state.rangeMm, mm);
  }
  assert.equal(result.warnings?.some((w) => w.driver === 'i2c-collision') ?? false, false);
  console.log(`S3 five VL53L0X: ${result.serial.trim().replace(/\r?\n/g, '; ')}`);
});

test('ESP32-S3: two VL53L0X without XSHUT wired answer 0x29 together and the run reports the collision', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const events = [];
  const result = await simulate(ctx, {
    ...FIVE,
    circuit: { devices: ['a', 'b'].map((id, i) => ({ id, type: 'vl53l0x', pins: { sda: 'GPIO8', scl: 'GPIO9' }, mm: MM[i] })) },
    onDeviceEvent: (e) => { if (e.kind === 'i2c-address-collision') events.push(e); },
  });
  assert.equal(events.length, new Set(events.map((e) => e.data.address)).size); // One event per colliding address and responder set.
  assert.deepEqual(events[0].data.devices, ['a', 'b']);
  assert.equal(events[0].data.address, 0x29);
  const warning = result.warnings?.find((w) => w.driver === 'i2c-collision' && w.address === 0x29);
  assert.ok(warning, JSON.stringify(result.warnings));
  assert.deepEqual(warning.devices, ['a', 'b']);
  assert.match(warning.message, /^SIM_I2C_ADDRESS_COLLISION: a, b answered I2C address 0x29/);
  console.log(`S3 collision: ${warning.count} colliding header(s) at 0x29, events at ${events.map((e) => e.data.address.toString(16))}; ${result.serial.trim().replace(/\r?\n/g, '; ')}`);
});
