/**
 * [INPUT]: X2 V1.1 §2、§4、X4PRO V1.0 §4–5、T-mini Plus V1.0 §3.1 的报文定义。
 * [OUTPUT]: 单向测距、命令触发、量程、断电与角度回绕的回归测试。
 * [POS]: 独立核对传给 UART 线路的原始字节，避免仅断言场景值。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ydlidar } from '../src/sim/devices/uart/ydlidar.mjs';

function fixture(model, txPin = model === 't-mini-plus') {
  const tx = [];
  let baud, input;
  const sensor = ydlidar.create({
    params: { model, angle: 0, distance: 1000, intensity: 0 },
    has: pin => pin === 'rx' || txPin,
    uart(rate, onByte) {
      baud = rate;
      input = onByte;
      return bytes => tx.push(...bytes);
    },
    mark() {},
  });
  return { sensor, baud, write: (...bytes) => bytes.forEach(b => input(b)), receive: () => Buffer.from(tx.splice(0)).toString('hex') };
}

test('X2L reference injects two ranges directly into MCU RX, once prefixed on each power cycle', () => {
  assert.deepEqual(ydlidar.pins, ['rx']);
  const { sensor, baud, receive } = fixture('x2l');
  assert.equal(baud, 115200);
  assert.equal(receive(), '');
  sensor.actions.set({ distance: 1000 });
  assert.equal(receive(), 'a55a0500004081aa550002010081002a57a00fa00f');
  sensor.actions.set({ angle: 90, distance: 1200 });
  assert.equal(receive(), 'aa550002012d812d2a57c012c012');
  assert.equal(sensor.state().frames, 2);
  sensor.power(false);
  sensor.actions.set({ distance: 1500 });
  assert.equal(receive(), '');
  sensor.power(true);
  sensor.actions.set({ angle: 10, distance: 120 });
  assert.equal(receive(), 'a55a0500004081aa550002010581052a57e001e001');
});

test('X4PRO has its own baud, wraps at 360 degrees and has no previous-turn CRC on ordinary packets', () => {
  const { sensor, baud, receive } = fixture('x4pro');
  assert.equal(baud, 128000);
  sensor.actions.set({ distance: 10000, angle: 359 });
  assert.equal(receive(), 'a55a0500004081aa55000281b301002ae4409c409c');
  sensor.actions.set({ distance: 7500, angle: 223.78 });
  assert.equal(receive(), 'aa550002e56f65702a4830753075');
  assert.equal(sensor.state().sent, 35);
});

test('the model-specific range is enforced at configuration and stimulus boundaries', () => {
  assert.ok(ydlidar.checkParams({ model: 'x2l', distance: 8001 }));
  assert.equal(ydlidar.checkParams({ model: 'x4pro', distance: 8001 }), null);
  assert.deepEqual(ydlidar.setParams.distance.rangeBy.values.x2l, { min: 120, max: 8000 });
  assert.deepEqual(ydlidar.setParams.distance.rangeBy.values.x4pro, { min: 120, max: 10000 });
  assert.deepEqual(ydlidar.setParams.distance.rangeBy.values['t-mini-plus'], { min: 50, max: 12000 });
  assert.equal(ydlidar.setParams.angle.check(360), false);
});

test('T-mini Plus waits for A5 60, reports intensity, stops, and discards partial commands at power loss', () => {
  const { sensor, write, receive, baud } = fixture('t-mini-plus');
  assert.equal(baud, 230400);
  sensor.actions.set({ distance: 1000, intensity: 100 });
  write(0x60);
  assert.equal(receive(), '');
  write(0xa5, 0x60);
  assert.equal(receive(), 'a55a0500004081aa550002010081002a5764a00f64a00f');
  sensor.actions.set({ distance: 50, intensity: 255 });
  assert.equal(receive(), 'aa550002010081002a57ffc800ffc800');
  write(0xa5, 0x65);
  sensor.actions.set({ distance: 12000 });
  assert.equal(receive(), '');
  write(0xa5);
  sensor.power(false); sensor.power(true);
  write(0x60);
  assert.equal(receive(), '');
  write(0xa5, 0x60);
  assert.equal(receive(), 'a55a0500004081aa550002010081002a57ff80bbff80bb');
});

test('only the bidirectional model accepts an MCU transmitter', () => {
  assert.throws(() => fixture('t-mini-plus', false), { code: 'SIM_CIRCUIT_INVALID' });
  assert.throws(() => fixture('x2l', true), { code: 'SIM_CIRCUIT_INVALID' });
});
