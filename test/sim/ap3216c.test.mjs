/** AP3216C against Rev0.86: modes and conversion times, data formats, OBJ hysteresis, IR overflow, once modes, software reset. */
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { world } from './described-harness.mjs';

const A = 0x1e;
const one = (extra = {}) => world([{ id: 'd', type: 'ap3216c', pins: { sda: 'SDA', scl: 'SCL' }, ...extra }]);
const als = (s) => { const b = s.readReg(A, 0x0c, 2); return b[0] | (b[1] << 8); };
const psw = (s) => { const b = s.readReg(A, 0x0e, 2); return { ps: ((b[1] & 0x3f) << 4) | (b[0] & 0x0f), obj: b[1] >> 7, of: (b[1] >> 6) & 1 }; };

test('ap3216c: chips, defaults, ALS mode 100 ms and range resolution, power down clears data', async () => {
  assert.deepEqual(describeDevices().find((d) => d.type === 'ap3216c').chips, ['AP3216C', 'AP3216']);
  const s = await one({ ambient: 350 });
  assert.deepEqual(s.readReg(A, 0x19, 1), [0x40]);
  assert.deepEqual(s.readReg(A, 0x20, 2), [0x05, 0x13]);
  s.write(A, [0x00, 0x01]);
  s.advance(99_000); assert.equal(als(s), 0);
  s.advance(1_000); assert.equal(als(s), 1000, '350 lx / 0.35 lux/count');
  s.write(A, [0x10, 0x30]);
  s.advance(100_000); assert.equal(als(s), Math.round(350 / 0.0049) > 65535 ? 65535 : Math.round(350 / 0.0049), 'range 4 clamps at 65535');
  s.write(A, [0x00, 0x00]);
  assert.equal(als(s), 0, 'power down clears the ALS data');
});

test('ap3216c: PS+IR mode timing from mean and waiting time, 10-bit formats, OBJ hysteresis with thresholds, IR_OF forces away', async () => {
  const s = await one({ proximity: 600, ir: 77 });
  s.write(A, [0x23, 0x03]); s.write(A, [0x24, 0x01]); // mean 50 ms, wait 1 -> 100 ms
  s.write(A, [0x00, 0x02]);
  s.advance(99_000); assert.equal(psw(s).ps, 0);
  s.advance(1_000);
  assert.deepEqual(psw(s), { ps: 600, obj: 1, of: 0 }, 'above the default high threshold 512: near');
  const ir = s.readReg(A, 0x0a, 2); assert.equal((ir[1] << 2) | (ir[0] & 3), 77);
  s.send({ device: 'd', action: 'set', proximity: 520 });
  s.advance(100_000); assert.equal(psw(s).obj, 1, 'between thresholds: stays near');
  s.write(A, [0x2a, 0x00, 0x7d]); // low threshold 500
  s.send({ device: 'd', action: 'set', proximity: 480 });
  s.advance(100_000); assert.equal(psw(s).obj, 0, 'below the low threshold: away');
  s.send({ device: 'd', action: 'set', proximity: 900, ir: 1023 });
  s.advance(100_000); assert.deepEqual(psw(s), { ps: 900, obj: 0, of: 1 });
});

test('ap3216c: once mode powers down after 2.5 conversions keeping data, software reset restores defaults, interrupt status unmodeled', async () => {
  const s = await one({ ambient: 70 });
  s.write(A, [0x00, 0x05]);
  s.advance(250_000);
  assert.equal(als(s), 200); assert.deepEqual(s.readReg(A, 0x00, 1), [0]);
  s.write(A, [0x10, 0x20]); s.write(A, [0x00, 0x04]);
  assert.deepEqual(s.readReg(A, 0x10, 1), [0], 'defaults right after the reset command; the access inside the 10 ms window still executes');
  s.advance(10_000);
  s.readReg(A, 0x01, 1);
  assert.equal(s.state().unmodeled, 3, 'the pointer write and the read byte inside the reset window, then one interrupt-status read');
});
