/**
 * [INPUT]: test/sim/described-firmware 的驱动器、各芯片最常用的 Arduino 库（版本钉死在下面）与 sketches/db_<type>/。
 * [OUTPUT]: scripts/descriptor-pipeline 第 3 步的固件证据（电源族）：真实库 begin() 成功、读回场景注入的电压与荷电状态，在数据手册换算的一个 LSB 以内。
 * [POS]: 描述文件批量的端到端回归（只跑 UNO；ESP32-C3 的替身 Wire/SPI/UART 调用形态各留一项代表（见 test/sim/CLAUDE.md），其余 C3 半边不跑）；ITERB_E2E=1 启用，一次只跑一个文件（内存）；ITERB_DP_ONLY=<type,…> 只跑列出的芯片。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { BOARDS, numbers, runSketch } from './described-firmware.mjs';

const enabled = process.env.ITERB_E2E === '1';
const only = process.env.ITERB_DP_ONLY ? new Set(process.env.ITERB_DP_ONLY.split(',')) : null;
const skip = (type) => !enabled || (only !== null && !only.has(type));
const set = (values) => [{ device: 'part', action: 'set', ...values }];

/* ---------------- MAX17043：19-4811 Rev 7 图 3（1.25 mV/LSB）、图 4（1/256 %）；SparkFun 1.0.4 按 (VCELL >> 4) × 5.12 / 4096 与 高字节 + 低字节/256 换算 ---------------- */
const vcellCode = (v) => Math.round(v / 0.00125);
const socReg = (p) => Math.round(p * 256) / 256;
for (const board of [BOARDS.uno]) {
  test(`${board.label}: SparkFun MAX1704x 1.0.4 reads the max17043 descriptor device`, { skip: skip('max17043') }, async () => {
    const { r, lines } = await runSketch(board, 'max17043', {
      lockedLibraries: ['SparkFun MAX1704x Fuel Gauge Arduino Library@1.0.4'],
      devices: [{ id: 'part', type: 'max17043', pins: board.i2c, cell: 3.71, soc: 64.3 }],
      script: [{ match: /ready1\r?\n/, send: set({ cell: 3.952, soc: 12.25 }) }],
    });
    assert.deepEqual(numbers(lines, 'begin'), [1]);
    for (const [tag, v, p] of [['a', 3.71, 64.3], ['b', 3.952, 12.25], ['c', 3.952, 12.25]]) {
      const [volts, percent] = numbers(lines, tag);
      assert.equal(Math.round(volts / 0.00125), vcellCode(v), `${tag}: VCELL code`);
      assert.ok(Math.abs(volts - v) <= 0.00125, `${tag}: ${volts} V within one LSB (1.25 mV) of ${v} V`);
      assert.ok(Math.abs(percent - socReg(p)) < 1e-4, `${tag}: SOC ${percent} vs ${socReg(p)} (1/256 % LSB)`);
    }
    assert.deepEqual(numbers(lines, 'alert'), [1, 0], 'SOC 12.25 % < 20 % sets ALRT; getAlert(true) clears it');
    /* begin() reads VERSION, whose value the datasheet does not give: the one unmodeled access */
    assert.equal(r.devices.part.state.unmodeled, 1);
  });
}

/* ---------------- MAX17044：同一手册，2.50 mV/LSB（图 3）；SparkFun 按 (VCELL >> 4) × 10.24 / 4096 ---------------- */
test(`${BOARDS.uno.label}: SparkFun MAX1704x 1.0.4 (MAX1704X_MAX17044) reads the max17044 descriptor device`, { skip: skip('max17044') }, async () => {
  const board = BOARDS.uno;
  const { r, lines } = await runSketch(board, 'max17044', {
    lockedLibraries: ['SparkFun MAX1704x Fuel Gauge Arduino Library@1.0.4'],
    devices: [{ id: 'part', type: 'max17044', pins: board.i2c, cell: 7.42, soc: 81.7 }],
    script: [{ match: /ready1\r?\n/, send: set({ cell: 6.05, soc: 15.5 }) }],
  });
  assert.deepEqual(numbers(lines, 'begin'), [1]);
  for (const [tag, v, p] of [['a', 7.42, 81.7], ['b', 6.05, 15.5]]) {
    const [volts, percent] = numbers(lines, tag);
    assert.equal(Math.round(volts / 0.0025), Math.round(v / 0.0025), `${tag}: VCELL code`);
    assert.ok(Math.abs(volts - v) <= 0.0025, `${tag}: ${volts} V within one LSB (2.50 mV) of ${v} V`);
    assert.ok(Math.abs(percent - socReg(p)) < 1e-4, `${tag}: SOC`);
  }
  assert.deepEqual(numbers(lines, 'alert'), [1, 0]);
  assert.equal(r.devices.part.state.unmodeled, 1);
});
