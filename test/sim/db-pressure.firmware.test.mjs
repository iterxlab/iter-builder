/**
 * [INPUT]: test/sim/described-firmware 的驱动器、各芯片最常用的 Arduino 库（版本钉死在下面）与 sketches/db_<type>/。
 * [OUTPUT]: 气压族描述文件的固件证据（scripts/descriptor-pipeline 第 3 步）：真实库 begin() 成功、读回场景注入的气压/高度/温度，在数据手册换算的一个 LSB 以内；
 *           UNO 每颗都跑（ESP32-C3 的替身 Wire/SPI/UART 调用形态各留一项代表（见 test/sim/CLAUDE.md），其余 C3 半边不跑）；预期值按规格书公式在本文件独立计算。
 * [POS]: 描述文件批量的端到端回归；ITERB_E2E=1 启用，一次只跑一个文件（内存）。ITERB_DP_ONLY=<type,…> 只跑列出的芯片。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { BOARDS, numbers, runSketch } from './described-firmware.mjs';

const enabled = process.env.ITERB_E2E === '1';
const only = process.env.ITERB_DP_ONLY ? new Set(process.env.ITERB_DP_ONLY.split(',')) : null;
const skip = (type) => !enabled || (only !== null && !only.has(type));
const BUSIO = 'Adafruit BusIO@1.17.4';
const set = (values) => [{ device: 'part', action: 'set', ...values }];
const near = (got, want, lsb, what) => assert.ok(Math.abs(got - want) <= lsb, `${what}: read ${got}, datasheet conversion ${want} (± ${lsb})`);

/* ---------------- MPL3115A2：Rev 3.0 7.1.3 节（Q18.2 Pa、Q16.4 m、Q8.4 °C）与 5.3 节高度公式；库读出 hPa = 码 / 6400 ---------------- */
const mplP = (pa) => Math.round(pa * 4) / 4 / 100;
const mplT = (c) => Math.round(c * 16) / 16;
const mplH = (pa, p0) => Math.round(44330.77 * (1 - (pa / p0) ** 0.1902632) * 16) / 16;
for (const board of [BOARDS.uno]) {
  test(`${board.label}: Adafruit MPL3115A2 2.1.2 reads the mpl3115a2 descriptor device`, { skip: skip('mpl3115a2') }, async () => {
    const { r, lines } = await runSketch(board, 'mpl3115a2', {
      lockedLibraries: ['Adafruit MPL3115A2 Library@2.1.2', BUSIO], duration: '15s',
      devices: [{ id: 'part', type: 'mpl3115a2', pins: board.i2c, pressure: 101325, temperature: 22.4 }],
      script: [{ match: /ready1\r?\n/, send: set({ pressure: 95000.5, temperature: -5.3 }) }],
    });
    assert.deepEqual(numbers(lines, 'begin'), [1]);
    near(numbers(lines, 'p1')[0], mplP(101325), 0.0025, 'p1 hPa');
    near(numbers(lines, 't1')[0], mplT(22.4), 0.0625, 't1');
    near(numbers(lines, 'p2')[0], mplP(95000.5), 0.0025, 'p2 hPa');
    near(numbers(lines, 't2')[0], mplT(-5.3), 0.0625, 't2');
    near(numbers(lines, 'a1')[0], mplH(95000.5, 101326), 0.0625, 'a1 m');
    near(numbers(lines, 'a2')[0], mplH(95000.5, 102000), 0.0625, 'a2 m (setSeaPressure 1020 hPa)');
    assert.equal(r.devices.part.level, 'device');
    assert.equal(r.devices.part.state.unmodeled, 0);
  });
}

/* ---------------- BMP580：BST-BMP580-DS004-02 4.5 节（温度 /2^16 °C、气压 /2^6 Pa）；库读出 hPa = Pa / 100；IIR 系数 1 在 600 ms（30 个 50 Hz 样本）后收敛到一个 LSB 以内 ---------------- */
const bmpT = (c) => Math.round(c * 65536) / 65536;
const bmpP = (pa) => Math.round(pa * 64) / 64 / 100;
for (const board of [BOARDS.uno]) {
  test(`${board.label}: Adafruit BMP5xx 1.0.3 reads the bmp580 descriptor device`, { skip: skip('bmp580') }, async () => {
    const { r, lines } = await runSketch(board, 'bmp580', {
      lockedLibraries: ['Adafruit BMP5xx Library@1.0.3', BUSIO, 'Adafruit Unified Sensor@1.1.15'],
      devices: [{ id: 'part', type: 'bmp580', pins: board.i2c, pressure: 101325.3, temperature: 23.71 }],
      script: [{ match: /ready1\r?\n/, send: set({ pressure: 96000.7, temperature: -3.2 }) }],
    });
    assert.deepEqual(numbers(lines, 'begin'), [1, 0]);
    /* 一个 LSB 加上打印 6 位小数与 float32 的舍入 */
    near(numbers(lines, 't1')[0], bmpT(23.71), 1 / 65536 + 2e-6, 't1');
    near(numbers(lines, 'p1')[0], bmpP(101325.3), 1 / 64 / 100 + 1e-4, 'p1 hPa');
    near(numbers(lines, 't2')[0], bmpT(-3.2), 1 / 65536 + 2e-6, 't2');
    near(numbers(lines, 'p2')[0], bmpP(96000.7), 1 / 64 / 100 + 1e-4, 'p2 hPa');
    assert.equal(r.devices.part.level, 'device');
    assert.equal(r.devices.part.state.unmodeled, 0);
  });
}

/* ---------------- LPS25H：DocID023722 Rev 3 7.13 / 7.16 节（Pout = PRESS_OUT / 4096 hPa，T = 42.5 + TEMP_OUT / 480 °C）----------------
   Adafruit LPS2X 2.0.6 把负的 TEMP_OUT 再减 0xFFFF（int16 下等于加 1），负温度读高一个 LSB，在一个 LSB 以内 */
const lpsP = (hpa) => Math.round(hpa * 4096) / 4096;
const lpsT = (c) => 42.5 + Math.round((c - 42.5) * 480) / 480;
for (const board of [BOARDS.uno]) {
  test(`${board.label}: Adafruit LPS2X 2.0.6 (LPS25) reads the lps25h descriptor device`, { skip: skip('lps25h') }, async () => {
    const { r, lines } = await runSketch(board, 'lps25h', {
      lockedLibraries: ['Adafruit LPS2X@2.0.6', BUSIO, 'Adafruit Unified Sensor@1.1.15'],
      devices: [{ id: 'part', type: 'lps25h', pins: board.i2c, pressure: 1008.37, temperature: 24.6 }],
      script: [{ match: /ready1\r?\n/, send: set({ pressure: 655.12, temperature: -8.3 }) }],
    });
    assert.deepEqual(numbers(lines, 'begin'), [1, 0]);
    const [p1, t1] = numbers(lines, 'v1'); const [p2, t2] = numbers(lines, 'v2');
    near(p1, lpsP(1008.37), 1 / 4096 + 1e-4, 'p1 hPa');
    near(t1, lpsT(24.6), 1 / 480 + 1e-5, 't1');
    near(p2, lpsP(655.12), 1 / 4096 + 1e-4, 'p2 hPa');
    near(t2, lpsT(-8.3), 1 / 480 + 1e-5, 't2');
    assert.equal(r.devices.part.level, 'device');
    assert.equal(r.devices.part.state.unmodeled, 0);
  });
}

/* ---------------- LPS35HW：DocID029129 Rev 1 3.4 节与表 3（PRESS_OUT / 4096 hPa，TEMP_OUT / 100 °C） ---------------- */
const l35P = (hpa) => Math.round(hpa * 4096) / 4096;
const l35T = (c) => Math.round(c * 100) / 100;
for (const board of [BOARDS.uno]) {
  test(`${board.label}: Adafruit LPS35HW 1.0.6 reads the lps35hw descriptor device`, { skip: skip('lps35hw') }, async () => {
    const { r, lines } = await runSketch(board, 'lps35hw', {
      lockedLibraries: ['Adafruit LPS35HW@1.0.6', BUSIO],
      devices: [{ id: 'part', type: 'lps35hw', pins: board.i2c, pressure: 1011.81, temperature: 26.37 }],
      script: [{ match: /ready1\r?\n/, send: set({ pressure: 870.06, temperature: -11.42 }) }],
    });
    assert.deepEqual(numbers(lines, 'begin'), [1, 0]);
    const [p1, t1] = numbers(lines, 'v1'); const [p2, t2] = numbers(lines, 'v2');
    near(p1, l35P(1011.81), 1 / 4096 + 1e-4, 'p1 hPa');
    near(t1, l35T(26.37), 0.01 + 1e-4, 't1');
    near(p2, l35P(870.06), 1 / 4096 + 1e-4, 'p2 hPa');
    near(t2, l35T(-11.42), 0.01 + 1e-4, 't2');
    assert.equal(r.devices.part.level, 'device');
    assert.equal(r.devices.part.state.unmodeled, 0);
  });
}
