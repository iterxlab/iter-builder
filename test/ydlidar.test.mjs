/**
 * [INPUT]: X2 开发手册 V1.1 §2、§4 和 X4PRO 开发手册 V1.0 §4–5 的字节序与校验规则。
 * [OUTPUT]: 单向测距帧、量程、断电与角度回绕的回归测试。
 * [POS]: 独立核对传给 UART 线路的原始字节，避免仅断言场景值。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { ydlidar } from '../src/sim/devices/uart/ydlidar.mjs';

function fixture(model) {
  const tx = [];
  let baud;
  const sensor = ydlidar.create({
    params: { model, angle: 0, distance: 1000 },
    uart(rate) {
      baud = rate;
      return bytes => tx.push(...bytes);
    },
    mark() {},
  });
  return { sensor, baud, receive: () => Buffer.from(tx.splice(0)).toString('hex') };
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
  assert.equal(ydlidar.setParams.distance.maxBy.values.x2l, 8000);
  assert.equal(ydlidar.setParams.distance.maxBy.values.x4pro, 10000);
  assert.equal(ydlidar.setParams.distance.check(119), false);
  assert.equal(ydlidar.setParams.angle.check(360), false);
});
