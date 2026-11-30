/**
 * [INPUT]: test/sim/described-firmware 的驱动器、各芯片最常用的 Arduino 库（版本钉死在下面）与 sketches/db_<type>/。
 * [OUTPUT]: scripts/descriptor-pipeline 第 3 步的固件证据：真实库 begin() 成功（错误地址失败）、读回场景注入的物理量，在数据手册换算的一个 LSB 以内；
 *           UNO 每颗都跑（ESP32-C3 的替身 Wire/SPI/UART 调用形态各留一项代表（见 test/sim/CLAUDE.md），其余 C3 半边不跑）；预期值按规格书公式在本文件独立计算。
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

/* ---------------- MCP9808：DS20005095B 寄存器 5-4 / 5-7，库读 (TA & 0x0FFF) / 16，SIGN 时减 256 ---------------- */
const mcp9808 = (t, step) => Math.round(t / step) * step;
for (const board of [BOARDS.uno]) {
  test(`${board.label}: Adafruit MCP9808 2.0.2 reads the mcp9808 descriptor device`, { skip: skip('mcp9808') }, async () => {
    const { r, lines } = await runSketch(board, 'mcp9808', {
      lockedLibraries: ['Adafruit MCP9808 Library@2.0.2', BUSIO, SENSOR],
      devices: [{ id: 'part', type: 'mcp9808', pins: board.i2c, temperature: 23.4 }],
      script: [
        { match: /ready1\r?\n/, send: set({ temperature: -10.3 }) },
        { match: /ready2\r?\n/, send: set({ temperature: 25.3 }) },
        { match: /ready3\r?\n/, send: set({ temperature: 40.1 }) },
      ],
    });
    assert.deepEqual(numbers(lines, 'begin'), [1, 0]);
    near(numbers(lines, 't1')[0], mcp9808(23.4, 0.0625), 0.0625, 't1');
    assert.equal(numbers(lines, 't1')[0], mcp9808(23.4, 0.0625));
    assert.equal(numbers(lines, 't2')[0], mcp9808(-10.3, 0.0625));
    assert.deepEqual(numbers(lines, 'res'), [0]);
    assert.equal(numbers(lines, 't3')[0], mcp9808(25.3, 0.5));
    assert.equal(numbers(lines, 't4')[0], mcp9808(25.3, 0.5), 'shutdown holds TA');
    assert.equal(numbers(lines, 't5')[0], mcp9808(40.1, 0.5));
    assert.equal(r.devices.part.level, 'device');
    assert.equal(r.devices.part.state.unmodeled, 0);
  });
}
