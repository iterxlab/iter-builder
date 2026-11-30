/**
 * [INPUT]: test/sim/described-firmware 的驱动器、各芯片最常用的 Arduino 库（版本钉死在下面）与 sketches/db_<type>/。
 * [OUTPUT]: scripts/descriptor-pipeline 第 3 步的固件证据（运动族）：真实库 begin() 成功（错误地址失败）、读回场景注入的加速度，在数据手册换算的一个 LSB 以内。
 * [POS]: 描述文件批量的端到端回归（只跑 UNO；ESP32-C3 的替身 Wire/SPI/UART 调用形态各留一项代表（见 test/sim/CLAUDE.md），其余 C3 半边不跑）；ITERB_E2E=1 启用，一次只跑一个文件（内存）；ITERB_DP_ONLY=<type,…> 只跑列出的芯片。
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
/* 码值（MMA8451Q / MMA8452Q Rev. 8.1 灵敏度表）：round(g × counts/g)，钳进 n 位补码；LNOISE 时先钳在 ±4 g（CTRL_REG1 节） */
const raw = (g, cpg, bits, lnoise = false) => { const half = 2 ** (bits - 1); const a = lnoise ? Math.max(-4, Math.min(4, g)) : g; return Math.max(-half, Math.min(half - 1, Math.round(a * cpg))); };
const check = (lines, tag, gs, cpg, bits, lnoise) => {
  const v = numbers(lines, tag);
  assert.deepEqual(v.slice(0, 3), gs.map((g) => raw(g, cpg, bits, lnoise)), `${tag}: raw codes`);
  return v.slice(3);
};

/* ---------------- MMA8451Q：Adafruit 1.2.3 begin() 设 ±4 g、LNOISE、800 Hz；read() 取 14 位，x_g = 码 / (2048 | 1024) ---------------- */
for (const board of [BOARDS.uno]) {
  test(`${board.label}: Adafruit MMA8451 1.2.3 reads the mma8451 descriptor device`, { skip: skip('mma8451') }, async () => {
    const { r, lines } = await runSketch(board, 'mma8451', {
      lockedLibraries: ['Adafruit MMA8451 Library@1.2.3', BUSIO, SENSOR],
      devices: [{ id: 'part', type: 'mma8451', pins: board.i2c, x: 0.25, y: -0.5, z: 0.98 }],
      script: [
        { match: /ready1\r?\n/, send: set({ x: -1.234, y: 3.21, z: -0.001 }) },
        { match: /ready2\r?\n/, send: set({ x: 6, y: -7.5, z: 2.5 }) },
      ],
    });
    assert.deepEqual(numbers(lines, 'begin'), [1, 0]);
    const [range4, range8] = lines.filter((l) => l.startsWith('range ')).map((l) => Number(l.slice(6)));
    assert.deepEqual([range4, range8], [1, 2], 'getRange(): 4 G then 8 G');
    for (const [tag, gs, cpg] of [['a', [0.25, -0.5, 0.98], 2048], ['b', [-1.234, 3.21, -0.001], 2048], ['c', [6, -7.5, 2.5], 1024]]) {
      const g = check(lines, tag, gs, cpg, 14, true);
      gs.forEach((want, i) => assert.ok(Math.abs(g[i] - Math.max(-4, Math.min(4, want))) <= 1 / cpg, `${tag}[${i}]: ${g[i]} g within one LSB`));
    }
    /* begin() writes PL_CFG = 0x40 (PL_EN): orientation detection is the one unmodeled function */
    assert.equal(r.devices.part.state.unmodeled, 1);
  });
}

/* ---------------- MMA8452Q：SparkFun 1.4.0 begin() 设 ±2 g、800 Hz、PL_EN 与 Z 轴单击；read() 取 12 位，cx = 码 / 2048 × scale ----------------
 * setScale() 不更新库自己的 scale 变量，换到 8 g 后库的 cx 仍按 2 g 算：断言在码值上。 */
test(`${BOARDS.uno.label}: SparkFun MMA8452Q 1.4.0 reads the mma8452 descriptor device`, { skip: skip('mma8452') }, async () => {
  const board = BOARDS.uno;
  const { r, lines } = await runSketch(board, 'mma8452', {
    lockedLibraries: ['SparkFun MMA8452Q Accelerometer@1.4.0'],
    devices: [{ id: 'part', type: 'mma8452', pins: board.i2c, x: 0.25, y: -0.5, z: 0.98 }],
    script: [
      { match: /ready1\r?\n/, send: set({ x: -1.234, y: 1.75, z: -2.5 }) },
      { match: /ready2\r?\n/, send: set({ x: 6.1, y: -7.5, z: 0.3 }) },
    ],
  });
  assert.deepEqual(numbers(lines, 'begin'), [1, 0]);
  for (const [tag, gs] of [['a', [0.25, -0.5, 0.98]], ['b', [-1.234, 1.75, -2.5]]]) {
    const g = check(lines, tag, gs, 1024, 12, false);
    gs.forEach((want, i) => assert.ok(Math.abs(g[i] - Math.max(-2, Math.min(2047 / 1024, want))) <= 1 / 1024, `${tag}[${i}]: ${g[i]} g within one LSB`));
  }
  check(lines, 'c', [6.1, -7.5, 0.3], 256, 12, false);
  /* PL_EN (setupPL) and Z single-tap detection (setupTap) are the two unmodeled functions begin() enables */
  assert.equal(r.devices.part.state.unmodeled, 2);
});

/* ---------------- BMA400（BST-BMA400-DS000-14 Rev 2.3）：±4 g 512 LSB/g、±2 g 1024 LSB/g，12 位补码 ---------------- */
for (const board of [BOARDS.uno]) {
  test(`${board.label}: SparkFun BMA400 1.0.0 reads the bma400 descriptor device`, { skip: skip('bma400') }, async () => {
    const { r, lines } = await runSketch(board, 'bma400', {
      lockedLibraries: ['SparkFun BMA400 Arduino Library@1.0.0'],
      devices: [{ id: 'part', type: 'bma400', pins: board.i2c, x: 0.37, y: -2.2, z: 0.98 }],
      script: [{ match: /ready1\r?\n/, send: [{ device: 'part', action: 'set', x: -0.6, y: 1.9, z: 0.05 }] }],
    });
    assert.deepEqual(numbers(lines, 'begin'), [1, 0]);
    const g = (v, lsb) => Math.max(-2048, Math.min(2047, Math.round(v * lsb))) / lsb;
    numbers(lines, 'm1').forEach((v, i) => assert.ok(Math.abs(v - g([0.37, -2.2, 0.98][i], 512)) < 1e-4, `m1 ${i}: ${v}`));
    numbers(lines, 'm2').forEach((v, i) => assert.ok(Math.abs(v - g([-0.6, 1.9, 0.05][i], 1024)) < 1e-4, `m2 ${i}: ${v}`));
    assert.equal(r.devices.part.level, 'device');
    assert.equal(r.devices.part.state.unmodeled, 0);
  });
}
