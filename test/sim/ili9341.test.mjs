/**
 * [INPUT]: 依赖 src/index 的 createContext/simulate 与真实第三方库 Adafruit_ILI9341 + Adafruit_GFX + Adafruit_BusIO（test/sim/sketches/ili9341_adafruit）。
 * [OUTPUT]: UNO 与 Mega 2560 端到端真编译真仿真回归：验证 ili9341 在不手写 mount 时，配合标准 Adafruit_ILI9341（MADCTL=0x48）的 rgb565be 帧缓冲正向从左到右不镜像。
 * [POS]: test/sim 的 ILI9341 显示方向 E2E 回归；设置 ITERB_E2E=1 启用，普通 npm test 跳过。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const enabled = process.env.ITERB_E2E === '1';
const SKETCH = fileURLToPath(new URL('./sketches/ili9341_adafruit/', import.meta.url));
const LOCKED_LIBRARIES = [
  'Adafruit ILI9341@1.7.0',
  'Adafruit GFX Library@1.13.0',
  'Adafruit BusIO@1.17.4',
];

// Adafruit_GFX built-in 5x7 glcdfont.c column bitmaps (bit 0 = top row, bit 6 = bottom row).
const GLYPH_5X7 = {
  F: [0x7f, 0x09, 0x09, 0x09, 0x01],
  L: [0x7f, 0x40, 0x40, 0x40, 0x40],
};

function assertGlyph(px, width, ch, x0, y0, scale, color) {
  const cols = GLYPH_5X7[ch];
  for (let col = 0; col < 5; col++) {
    for (let row = 0; row < 7; row++) {
      const lit = Boolean((cols[col] >> row) & 1);
      const want = lit ? color : 0x0000;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const x = x0 + col * scale + dx;
          const y = y0 + row * scale + dy;
          const got = px.readUInt16BE((y * width + x) * 2);
          assert.equal(got, want, `glyph '${ch}' pixel (${x},${y}) expected 0x${want.toString(16)}, got 0x${got.toString(16)}`);
        }
      }
    }
  }
}

const BOARDS = [
  {
    label: 'UNO',
    fqbn: 'arduino:avr:uno',
    platformVersion: '1.8.8',
    pins: { mosi: 'D11', sck: 'D13', cs: 'D10', dc: 'D9', rst: 'D8' },
  },
  {
    label: 'Mega 2560',
    fqbn: 'arduino:avr:mega',
    platformVersion: '1.8.8',
    pins: { mosi: 'D51', sck: 'D52', cs: 'D53', dc: 'D49', rst: 'D48' },
  },
];

for (const board of BOARDS) {
  test(`${board.label}: real Adafruit_ILI9341 + Adafruit_GFX renders asymmetric L-block and "FL" left-to-right without mirroring`, { skip: !enabled }, async () => {
    const ctx = await createContext({ quiet: true });
    const r = await simulate(ctx, {
      sketch: SKETCH,
      fqbn: board.fqbn,
      platformVersion: board.platformVersion,
      lockedLibraries: LOCKED_LIBRARIES,
      duration: '5s',
      until: 'ili9341-ok',
      circuit: {
        // Deliberately omit `mount` to verify the default ili9341 model orientation.
        devices: [{ id: 'tft', type: 'ili9341', pins: board.pins }],
      },
    });
    assert.equal(r.stoppedBy, 'until', r.serial);
    assert.match(r.serial, /ili9341-ok/);

    const st = r.devices.tft.state;
    assert.deepEqual([st.on, st.sleep, st.madctl, st.bgr, st.colmod & 7], [true, false, 0x48, true, 5]);
    assert.deepEqual([st.frame.format, st.frame.width, st.frame.height], ['rgb565be', 240, 320]);

    const px = Buffer.from(st.frame.data, 'base64');
    const at = (x, y) => px.readUInt16BE((y * 240 + x) * 2);

    // 1. Asymmetric top-left L-shape reads upright and extends right (not mirrored to x=229).
    assert.equal(at(10, 10), 0x001f, 'top-left origin marker (10,10) is blue');
    assert.equal(at(11, 10), 0xf800, 'vertical bar right neighbor (11,10) is red');
    assert.equal(at(10, 20), 0xf800, 'vertical bar mid-height (10,20) is red');
    assert.equal(at(10, 27), 0x07e0, 'horizontal foot left corner (10,27) is green');
    assert.equal(at(24, 27), 0x07e0, 'horizontal foot right tip (24,27) is green');
    assert.equal(at(20, 15), 0x0000, 'empty space above foot (20,15) is black');
    assert.equal(at(229, 10), 0x0000, 'mirrored origin (229,10) must stay black');
    assert.equal(at(215, 27), 0x0000, 'mirrored foot tip (215,27) must stay black');

    // 2. Every scaled pixel of asymmetric glyphs "F" (left) and "L" (right) matches upright orientation.
    assertGlyph(px, 240, 'F', 16, 48, 2, 0xffff);
    assertGlyph(px, 240, 'L', 28, 48, 2, 0xffff);

    // 3. Entire right half of the panel (x >= 120) must be black (no horizontal-mirror leak).
    let rightHalfLit = 0;
    for (let y = 0; y < 320; y++) {
      for (let x = 120; x < 240; x++) {
        if (at(x, y) !== 0) rightHalfLit++;
      }
    }
    assert.equal(rightHalfLit, 0, 'right half of 240x320 frame must be completely blank');
  });
}
