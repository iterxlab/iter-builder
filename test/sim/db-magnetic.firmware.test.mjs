/**
 * [INPUT]: test/sim/described-firmware 的驱动器、Adafruit QMC5883P 1.0.2 与 sketches/db_qmc5883p/。
 * [OUTPUT]: 磁力计描述文件的固件证据：真实库 begin() 成功（错误地址失败）、读回场景注入的磁场，码值与 Gauss 都按规格书灵敏度在本文件独立计算；
 *           ESP32-C3 只跑 AK09911（手写 Wire：endTransmission(false) 重复起始后 requestFrom 多字节读、空地址的零长度探测 NACK，替身这两种调用形态的代表）。
 * [POS]: 描述文件批量的端到端回归；ITERB_E2E=1 启用，一次只跑这一个文件（内存）。ITERB_DP_ONLY=<type,…> 只跑列出的芯片。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { BOARDS, numbers, runSketch } from './described-firmware.mjs';

const enabled = process.env.ITERB_E2E === '1';
const only = process.env.ITERB_DP_ONLY ? new Set(process.env.ITERB_DP_ONLY.split(',')) : null;
const skip = (type) => !enabled || (only !== null && !only.has(type));

/* ---------------- QMC5883P（QST Rev E）：表 2 灵敏度 ±8 G 3750 LSB/G、±2 G 15000 LSB/G ---------------- */
for (const board of [BOARDS.uno]) {
  test(`${board.label}: Adafruit QMC5883P 1.0.2 reads the qmc5883p descriptor device`, { skip: skip('qmc5883p') }, async () => {
    const { r, lines } = await runSketch(board, 'qmc5883p', {
      lockedLibraries: ['Adafruit QMC5883P Library@1.0.2', 'Adafruit BusIO@1.17.4'],
      devices: [{ id: 'part', type: 'qmc5883p', pins: board.i2c, x: 0.25, y: -0.4, z: 1.1 }],
      script: [{ match: /ready1\r?\n/, send: [{ device: 'part', action: 'set', x: -0.6, y: 0.05, z: 0.333 }] }],
    });
    assert.deepEqual(numbers(lines, 'begin'), [1, 0]);
    const codes = (g, lsb) => g.map((v) => Math.round(v * lsb));
    const m1 = numbers(lines, 'm1');
    assert.deepEqual(m1.slice(0, 3), codes([0.25, -0.4, 1.1], 3750));
    m1.slice(3).forEach((v, i) => assert.ok(Math.abs(v - m1[i] / 3750) < 1e-4, `gauss ${i}`));
    const m2 = numbers(lines, 'm2');
    assert.deepEqual(m2.slice(0, 3), codes([-0.6, 0.05, 0.333], 15000));
    m2.slice(3).forEach((v, i) => assert.ok(Math.abs(v - m2[i] / 15000) < 1e-4, `gauss ${i}`));
    assert.deepEqual(numbers(lines, 'reset'), [1, 0], 'soft reset restores Suspend mode');
    assert.equal(r.devices.part.level, 'device');
    assert.equal(r.devices.part.state.unmodeled, 0);
  });
}

/* ---------------- AK09911（AKM MS1526-E-01）：H = round(B / 0.6 / (ASA/128 + 1))，Library Manager 没有驱动，sketch 用 Wire 按手册顺序 ---------------- */
for (const board of [BOARDS.uno, BOARDS.c3]) {
  test(`${board.label}: plain Wire (datasheet sequence) reads the ak09911 descriptor device`, { skip: skip('ak09911') }, async () => {
    const asa = [128, 160, 90];
    const { r, lines } = await runSketch(board, 'ak09911', {
      lockedLibraries: [],
      devices: [{ id: 'part', type: 'ak09911', pins: board.i2c, x: 31.5, y: -12, z: -48.3, asax: asa[0], asay: asa[1], asaz: asa[2] }],
      script: [{ match: /ready1\r?\n/, send: [{ device: 'part', action: 'set', x: -150, y: 220.4, z: 5 }] }],
    });
    assert.deepEqual(numbers(lines, 'begin'), [1, 0]);
    assert.deepEqual(numbers(lines, 'asa'), asa);
    const check = (tag, field) => {
      const v = numbers(lines, tag);
      field.forEach((b, i) => {
        const h = Math.round(b / 0.6 / (asa[i] / 128 + 1));
        assert.equal(v[2 * i], h, `${tag} axis ${i} code`);
        assert.ok(Math.abs(v[2 * i + 1] - b) <= 0.6 * (asa[i] / 128 + 1) / 2 + 1e-3, `${tag} axis ${i}: ${v[2 * i + 1]} vs ${b}`);
      });
      assert.equal(v[6], 0, 'ST2 HOFL 0');
    };
    check('m1', [31.5, -12, -48.3]);
    check('m2', [-150, 220.4, 5]);
    assert.equal(r.devices.part.level, 'device');
    assert.equal(r.devices.part.state.unmodeled, 0);
  });
}
