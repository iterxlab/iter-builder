/**
 * [INPUT]: test/sim/described-firmware 的驱动器、SparkFun GridEYE AMG88 1.0.2 与 sketches/db_amg8833/。
 * [OUTPUT]: amg8833 描述文件的固件证据：库读回场景注入的像素温度（0.25 °C）与热敏电阻（0.0625 °C），帧率寄存器；预期值按 Grid-EYE 规格书在本文件计算。
 * [POS]: 描述文件批量的端到端回归（只跑 UNO；ESP32-C3 的替身 Wire/SPI/UART 调用形态各留一项代表（见 test/sim/CLAUDE.md），其余 C3 半边不跑）；ITERB_E2E=1 启用，一次只跑这一个文件（内存）。ITERB_DP_ONLY=<type,…> 只跑列出的芯片。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { BOARDS, numbers, runSketch } from './described-firmware.mjs';

const enabled = process.env.ITERB_E2E === '1';
const only = process.env.ITERB_DP_ONLY ? new Set(process.env.ITERB_DP_ONLY.split(',')) : null;
const skip = (type) => !enabled || (only !== null && !only.has(type));
const q = (t, lsb) => Math.round(t / lsb) * lsb;

for (const board of [BOARDS.uno]) {
  test(`${board.label}: SparkFun GridEYE AMG88 1.0.2 reads the amg8833 descriptor device`, { skip: skip('amg8833') }, async () => {
    const { r, lines } = await runSketch(board, 'amg8833', {
      lockedLibraries: ['SparkFun GridEYE AMG88 Library@1.0.2'],
      devices: [{ id: 'part', type: 'amg8833', pins: board.i2c, p1: 36.6, p8: -5.1, p28: 22.4, p64: 99.9, thermistor: 27.3 }],
      script: [{ match: /ready1\r?\n/, send: [{ device: 'part', action: 'set', p1: 18.13, p8: 0, p28: -19.9, p64: 45, thermistor: 31.05 }] }],
    });
    assert.deepEqual(numbers(lines, 'begin'), [1, 0]);
    assert.deepEqual(numbers(lines, 'fps'), [1]);
    const check = (tag, px, th) => {
      const v = numbers(lines, tag);
      px.forEach((t, i) => assert.ok(Math.abs(v[i] - q(t, 0.25)) < 1e-6, `${tag} pixel ${i}: ${v[i]} vs ${q(t, 0.25)}`));
      assert.ok(Math.abs(v[4] - q(th, 0.0625)) < 1e-6, `${tag} thermistor ${v[4]}`);
    };
    check('m1', [36.6, -5.1, 22.4, 99.9], 27.3);
    check('m2', [18.13, 0, -19.9, 45], 31.05);
    assert.deepEqual(numbers(lines, 'fps1'), [0]);
    assert.equal(r.devices.part.level, 'device');
    assert.equal(r.devices.part.state.unmodeled, 0);
  });
}
