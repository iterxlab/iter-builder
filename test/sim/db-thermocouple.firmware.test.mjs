/**
 * [INPUT]: test/sim/described-firmware 的驱动器、各芯片最常用的 Arduino 库（版本钉死在下面）与 sketches/db_<type>/。
 * [OUTPUT]: scripts/descriptor-pipeline 第 3 步的固件证据（热电偶转换器族）：真实库 begin() 成功、读回场景注入的热端与冷端温度，在数据手册编码的一个 LSB 以内，
 *           超量程钳位与故障位、开路故障。
 * [POS]: 描述文件批量的端到端回归（只跑 UNO；ESP32-C3 的替身 Wire/SPI/UART 调用形态各留一项代表（见 test/sim/CLAUDE.md），其余 C3 半边不跑）；ITERB_E2E=1 启用，一次只跑一个文件（内存）；ITERB_DP_ONLY=<type,…> 只跑列出的芯片。
 *        软件 SPI 只在 UNO 上跑（Adafruit BusIO 在 ESP32 上走 GPIO 寄存器直写，替身看不到，同 max31865.firmware.test.mjs）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { BOARDS, numbers, runSketch } from './described-firmware.mjs';

const enabled = process.env.ITERB_E2E === '1';
const only = process.env.ITERB_DP_ONLY ? new Set(process.env.ITERB_DP_ONLY.split(',')) : null;
const skip = (type) => !enabled || (only !== null && !only.has(type));
const BUSIO = 'Adafruit BusIO@1.17.4';
const both = (sw, values) => [{ device: 'hw', action: 'set', ...values }, ...(sw ? [{ device: 'sw', action: 'set', ...values }] : [])];

/* ---------------- MAX31856：19-7534 Rev 0 表 3（0.0078125 °C）、表 2（0.015625 °C）；库 temp24 >> 5 × 0.0078125、CJ / 256 ---------------- */
const tc = (t) => Math.round(t / 0.0078125) * 0.0078125;
const cjq = (t) => Math.round(t / 0.015625) * 0.015625;
for (const [board, swPins] of [[BOARDS.uno, { cs: 'D4', mosi: 'D5', miso: 'D6', sck: 'D7' }]]) {
  test(`${board.label}: Adafruit MAX31856 1.2.7 reads the max31856 descriptor device`, { skip: skip('max31856') }, async () => {
    const start = { temperature: 123.4, coldJunction: 24.3 };
    const { r, lines } = await runSketch(board, 'max31856', {
      lockedLibraries: ['Adafruit MAX31856 library@1.2.7', BUSIO],
      devices: [{ id: 'hw', type: 'max31856', pins: board.spi, ...start }, ...(swPins ? [{ id: 'sw', type: 'max31856', pins: swPins, ...start }] : [])],
      script: [
        { match: /ready1\r?\n/, send: both(swPins, { temperature: 1500, coldJunction: 30.7 }) },
        { match: /ready2\r?\n/, send: both(swPins, { temperature: 200, open: true }) },
      ],
    });
    assert.deepEqual(numbers(lines, 'begin'), swPins ? [1, 1] : [1]);
    assert.deepEqual(numbers(lines, 'type'), [3], 'type K');
    for (const prefix of swPins ? ['', 'sw '] : ['']) {
      const [ta, ca, fa] = numbers(lines, `${prefix}a`);
      assert.equal(ta, tc(123.4)); assert.ok(Math.abs(ta - 123.4) <= 0.0078125);
      assert.equal(ca, cjq(24.3)); assert.ok(Math.abs(ca - 24.3) <= 0.015625);
      assert.equal(fa, 0);
      /* 1500 °C 超出 K 型 −200..1372 °C（表 1）：钳在 1372，SR D6 */
      assert.deepEqual(numbers(lines, `${prefix}b`), [1372, cjq(30.7), 0x40]);
      /* 断线：开路检测（begin 设 OCFAULT 01）置 D0；手册不给断线时的读数，LTC 保持上一次结果 */
      assert.deepEqual(numbers(lines, `${prefix}c`), [1372, cjq(30.7), 0x01]);
    }
    for (const id of swPins ? ['hw', 'sw'] : ['hw']) {
      assert.equal(r.devices[id].level, 'device');
      assert.equal(r.devices[id].state.unmodeled, 1, `${id}: only the open-input conversion`);
    }
  });
}

/* ---------------- MCP9600：DS20005426G 寄存器 5-2/5-4（0.0625 °C，TC 在 0.25 °C 分辨率时低两位为 0）；库 int16 × 0.0625 ---------------- */
const q = (t, step) => Math.round(t / step) * step;
for (const board of [BOARDS.uno]) {
  test(`${board.label}: Adafruit MCP9600 2.0.4 reads the mcp9600 descriptor device`, { skip: skip('mcp9600') }, async () => {
    const { r, lines } = await runSketch(board, 'mcp9600', {
      lockedLibraries: ['Adafruit MCP9600 Library@2.0.4', BUSIO],
      devices: [{ id: 'part', type: 'mcp9600', pins: board.i2c, hot: 487.33, coldJunction: 23.4 }],
      script: [{ match: /ready1\r?\n/, send: [{ device: 'part', action: 'set', hot: -123.21, coldJunction: 31.7 }] }],
    });
    assert.deepEqual(numbers(lines, 'begin'), [1, 0]);
    assert.deepEqual(numbers(lines, 'type'), [0], 'type K');
    for (const [tag, hot, cj] of [['a', 487.33, 23.4], ['b', -123.21, 31.7]]) {
      const [th, tc] = numbers(lines, tag);
      assert.equal(th, q(hot, 0.0625)); assert.ok(Math.abs(th - hot) <= 0.0625, `${tag}: TH`);
      /* begin() selects the 0.25 °C cold-junction resolution (device config 0x80) */
      assert.equal(tc, q(cj, 0.25)); assert.ok(Math.abs(tc - cj) <= 0.25, `${tag}: TC`);
    }
    assert.equal(r.devices.part.level, 'device');
    assert.equal(r.devices.part.state.unmodeled, 0);
  });
}
