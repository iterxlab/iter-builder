/**
 * [INPUT]: test/sim/described-firmware 的驱动器、各芯片最常用的 Arduino 库（版本钉死在下面）与 sketches/db_<type>/。
 * [OUTPUT]: scripts/descriptor-pipeline 第 3 步的 ST MEMS 族固件证据：真实库 begin() 成功（错误地址失败）、读回场景注入的加速度/角速度/温度，
 *           原始码等于数据手册灵敏度换算、库的物理量在一个 LSB 以内；UNO 每颗都跑（ESP32-C3 的替身 Wire/SPI/UART 调用形态各留一项代表（见 test/sim/CLAUDE.md），其余 C3 半边不跑）；预期值按规格书表格在本文件独立计算。
 * [POS]: 描述文件批量的端到端回归；ITERB_E2E=1 启用，一次只跑这一个文件（内存）。ITERB_DP_ONLY=<type,…> 只跑列出的芯片。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { BOARDS, numbers, runSketch } from './described-firmware.mjs';

const enabled = process.env.ITERB_E2E === '1';
const only = process.env.ITERB_DP_ONLY ? new Set(process.env.ITERB_DP_ONLY.split(',')) : null;
const skip = (type) => !enabled || (only !== null && !only.has(type));
const BUSIO = 'Adafruit BusIO@1.17.4';
const SENSOR = 'Adafruit Unified Sensor@1.1.15';
const set = (values) => [{ device: 'part', action: 'set', ...values }];
const near = (got, want, lsb, what) => assert.ok(Math.abs(got - want) <= lsb, `${what}: read ${got}, datasheet conversion ${want} (± ${lsb})`);
const code = (v, lsb) => Math.max(-32768, Math.min(32767, Math.round(v / lsb)));
const G = 9.80665; const RAD = 0.017453293;

/* ---------------- LSM6DS3：DocID026899 Rev 4 表 3（LA_So mg/LSB、G_So mdps/LSB）、表 5（16 LSB/°C，25 °C = 0） ---------------- */
for (const board of [BOARDS.uno]) {
  test(`${board.label}: Adafruit LSM6DS 4.7.4 reads the lsm6ds3 descriptor device`, { skip: skip('lsm6ds3') }, async () => {
    const first = { accelX: 0.5, accelY: -1.25, accelZ: 0.98, gyroX: 100, gyroY: -250.5, gyroZ: 3.3, temperature: 31.3 };
    const second = { accelX: -12.5, accelY: 3, accelZ: 15.9, gyroX: 10, gyroY: -60, gyroZ: 124, temperature: -5 };
    const { r, lines } = await runSketch(board, 'lsm6ds3', {
      lockedLibraries: ['Adafruit LSM6DS@4.7.4', BUSIO, SENSOR],
      devices: [{ id: 'part', type: 'lsm6ds3', pins: board.i2c, ...first }],
      script: [{ match: /ready1\r?\n/, send: set(second) }],
    });
    assert.deepEqual(numbers(lines, 'begin'), [1, 0]);
    for (const [tag, v, aLsb, gLsb] of [['v1', first, 0.122, 70], ['v2', second, 0.488, 4.375]]) {
      const [ax, ay, az, gx, gy, gz, t, axMs2, gzRad, tC] = numbers(lines, tag);
      assert.deepEqual([ax, ay, az], [code(v.accelX * 1000, aLsb), code(v.accelY * 1000, aLsb), code(v.accelZ * 1000, aLsb)], `${tag} accel`);
      assert.deepEqual([gx, gy, gz], [code(v.gyroX * 1000, gLsb), code(v.gyroY * 1000, gLsb), code(v.gyroZ * 1000, gLsb)], `${tag} gyro`);
      assert.equal(t, Math.round((v.temperature - 25) * 16), `${tag} temperature`);
      near(axMs2, v.accelX * G, aLsb / 1000 * G, `${tag} accel X m/s²`);
      near(gzRad, v.gyroZ * RAD, gLsb / 1000 * RAD + 1e-5, `${tag} gyro Z rad/s`);
      near(tC, v.temperature, 1 / 16, `${tag} °C`);
    }
    assert.equal(r.devices.part.level, 'device');
    assert.equal(r.devices.part.state.unmodeled, 0);
  });
}

/* ---------------- LSM6DSO：DS12140 Rev 2 表 2（同 LSM6DS3 的灵敏度）、表 4（256 LSB/°C，25 °C = 0） ----------------
   Adafruit LSM6DS 4.7.4 没有单独的 LSM6DSO 类；Adafruit_LSM6DSOX 检查同一个 WHO_AM_I（6Ch），只碰主页寄存器（SW_RESET、BDU、I3C_disable、ODR/FS），全部在 LSM6DSO 手册里。 */
test(`${BOARDS.uno.label}: Adafruit LSM6DS 4.7.4 (LSM6DSOX class) reads the lsm6dso descriptor device`, { skip: skip('lsm6dso') }, async () => {
  const first = { accelX: -0.75, accelY: 0.3, accelZ: 1.02, gyroX: -12.5, gyroY: 0, gyroZ: 1999, temperature: 41.7 };
  const second = { accelX: 15.2, accelY: -9.9, accelZ: 0, gyroX: 60, gyroY: -124.9, gyroZ: 0.5, temperature: 0.4 };
  const { r, lines } = await runSketch(BOARDS.uno, 'lsm6dso', {
    lockedLibraries: ['Adafruit LSM6DS@4.7.4', BUSIO, SENSOR],
    devices: [{ id: 'part', type: 'lsm6dso', pins: BOARDS.uno.i2c, ...first }],
    script: [{ match: /ready1\r?\n/, send: set(second) }],
  });
  assert.deepEqual(numbers(lines, 'begin'), [1, 0]);
  for (const [tag, v, aLsb, gLsb] of [['v1', first, 0.122, 70], ['v2', second, 0.488, 4.375]]) {
    const [ax, ay, az, gx, gy, gz, t, axMs2, gzRad, tC] = numbers(lines, tag);
    assert.deepEqual([ax, ay, az], [code(v.accelX * 1000, aLsb), code(v.accelY * 1000, aLsb), code(v.accelZ * 1000, aLsb)], `${tag} accel`);
    assert.deepEqual([gx, gy, gz], [code(v.gyroX * 1000, gLsb), code(v.gyroY * 1000, gLsb), code(v.gyroZ * 1000, gLsb)], `${tag} gyro`);
    assert.equal(t, Math.round((v.temperature - 25) * 256), `${tag} temperature`);
    near(axMs2, v.accelX * G, aLsb / 1000 * G, `${tag} accel X m/s²`);
    near(gzRad, v.gyroZ * RAD, gLsb / 1000 * RAD + 1e-5, `${tag} gyro Z rad/s`);
    near(tC, v.temperature, 1 / 256 + 1e-4, `${tag} °C`);
  }
  assert.equal(r.devices.part.level, 'device');
  assert.equal(r.devices.part.state.unmodeled, 0);
});

/* ---------------- L3G4200D：Doc ID 17116 Rev 3 表 4（8.75 / 70 mdps/digit） ---------------- */
test(`${BOARDS.uno.label}: Pololu L3G 3.0.0 reads the l3g4200d descriptor device`, { skip: skip('l3g4200d') }, async () => {
  const first = { x: 100.3, y: -45.6, z: 249.9 };
  const second = { x: -1800, y: 640.2, z: 3 };
  const { r, lines } = await runSketch(BOARDS.uno, 'l3g4200d', {
    lockedLibraries: ['L3G@3.0.0'],
    devices: [{ id: 'part', type: 'l3g4200d', pins: BOARDS.uno.i2c, ...first }],
    script: [{ match: /ready1\r?\n/, send: set(second) }],
  });
  assert.deepEqual(numbers(lines, 'begin'), [1, 0, 1]);
  assert.deepEqual(numbers(lines, 'v1'), [code(first.x * 1000, 8.75), code(first.y * 1000, 8.75), code(first.z * 1000, 8.75)]);
  assert.deepEqual(numbers(lines, 'v2'), [code(second.x * 1000, 70), code(second.y * 1000, 70), code(second.z * 1000, 70)]);
  assert.equal(r.devices.part.level, 'device');
  assert.equal(r.devices.part.state.unmodeled, 0);
});
