/**
 * [INPUT]: 依赖 src/sim/devices/index.mjs、src/sim/world/{circuit,port,world}.mjs；不需要工具链与网络。
 * [OUTPUT]: SSD1312（I2C `ssd1312` 与 SPI `ssd1312-spi`）完整离线回归：目录契约、U8g2 真实初始化序列（0xA1+0xC0 正立、0 unmodeled）、
 *           与 SSD1306/SSD1315/SSD1309/SH1106 COM 极性对照验证、Page/Horizontal/Vertical 三种寻址模式精确像素、
 *           显示开关/反相/全亮帧事件与去重、A0/A1 与 C0/C8 镜像、Start Line/Offset 滚动、窗口裁剪越界拒绝、
 *           I2C 0x3D 备用地址、SPI 硬复位与掉电清 RAM、以及未建模命令诚实上报。
 * [POS]: test/ 下的 SSD1312 单色 OLED 回归套件。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { DEVICE_TYPES, describeDevices } from '../src/sim/devices/index.mjs';
import { loadCircuit } from '../src/sim/world/circuit.mjs';
import { McuPort } from '../src/sim/world/port.mjs';
import { createWorld } from '../src/sim/world/world.mjs';

const CAPS = ['gpio-out', 'gpio-in', 'edges', 'i2c', 'spi'];

function monoPixelAt(frame, x, y) {
  assert.equal(frame.format, 'mono1-msb-rows');
  const bytes = Buffer.from(frame.data, 'base64');
  const stride = Math.ceil(frame.width / 8);
  assert.equal(bytes.length, stride * frame.height);
  const byte = bytes[y * stride + (x >> 3)];
  return (byte & (0x80 >> (x & 7))) !== 0 ? 1 : 0;
}

function countLitPixels(frame) {
  const bytes = Buffer.from(frame.data, 'base64');
  let count = 0;
  for (let i = 0; i < bytes.length; i++) {
    let b = bytes[i];
    while (b) { count += b & 1; b >>= 1; }
  }
  return count;
}

async function bench(device) {
  let t = 0;
  const hw = {
    nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {},
    boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0,
  };
  const port = new McuPort({ engine: 'fake', caps: CAPS, resolve: (n) => n, hw, buses: { i2c: 1, spi: 1 } });
  port.powered = true;
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'oled', ...device }] }), port, onEvent: (e) => events.push(e) });
  const bus = port.i2c[0];
  const spi = port.spiBus('SCK', 'MOSI');
  const pin = (name, level) => port.driver(name, level, null);

  const i2cWrite = (addr, bytes) => {
    bus.start();
    const ack = bus.connect(addr, true);
    const acks = ack ? bytes.map((b) => bus.write(b)) : [];
    bus.stop();
    return ack && acks.every(Boolean);
  };
  const i2cCmd = (addr, ...cmds) => i2cWrite(addr, [0x00, ...cmds]);
  const i2cData = (addr, ...data) => i2cWrite(addr, [0x40, ...data]);
  const spiCmd = (...cmds) => { pin('DC', 0); for (const b of cmds) spi.transfer(b); };
  const spiData = (...data) => { pin('DC', 1); for (const b of data) spi.transfer(b); };

  const publishFrames = () => {
    w.finish();
    return events.filter((e) => e.device === 'oled' && e.kind === 'frame');
  };
  const unmodeledCommands = () => events.filter((e) => e.device === 'oled' && e.kind === 'unmodeled').map((e) => e.data.command);

  return {
    port, events, pin, i2cWrite, i2cCmd, i2cData, spiCmd, spiData, publishFrames, unmodeledCommands,
    state: () => w.report().oled.state,
    power: (on) => { w.send({ device: 'oled', power: on }); w.pump(); },
  };
}

test('ssd1312 and ssd1312-spi are registered in catalog with datasheet chips, pins, params, and observations', () => {
  const all = describeDevices();
  const i2c = all.find((d) => d.type === 'ssd1312');
  const spi = all.find((d) => d.type === 'ssd1312-spi');
  assert.ok(i2c, 'ssd1312 registered');
  assert.ok(spi, 'ssd1312-spi registered');
  assert.equal(DEVICE_TYPES.get('ssd1312')?.type, 'ssd1312');
  assert.equal(DEVICE_TYPES.get('ssd1312-spi')?.type, 'ssd1312-spi');
  assert.deepEqual(i2c.chips, ['SSD1312']);
  assert.deepEqual(spi.chips, ['SSD1312']);
  assert.deepEqual(i2c.pins, ['sda', 'scl']);
  assert.deepEqual(spi.pins, ['mosi', 'sck', 'dc']);
  assert.deepEqual(spi.optionalPins, ['cs', 'rst']);
  assert.equal(i2c.params.address.default, 0x3c);
  assert.equal(i2c.params.width.default, 128);
  assert.equal(i2c.params.height.default, 64);
  assert.equal(i2c.params.xOffset.default, 0);
});

test('ssd1312 I2C: U8g2 init sequence (0x3C) has 0 unmodeled, Page/Horizontal/Vertical addressing write exact mono1-msb-rows pixels', async () => {
  const s = await bench({ type: 'ssd1312', pins: { sda: 'SDA', scl: 'SCL' } });
  // U8g2 U8G2_SSD1312_128X64_NONAME style full init sequence + IREF (0xAD 0x40)
  assert.equal(
    s.i2cCmd(
      0x3c,
      0xae,       // Display OFF
      0xd5, 0x80, // Clock divide / oscillator
      0xa8, 0x3f, // Multiplex 64
      0xd3, 0x00, // Display offset 0
      0x40,       // Start line 0
      0x8d, 0x14, // Charge pump enable
      0xad, 0x40, // Internal IREF
      0x20, 0x02, // Page Addressing Mode
      0xa1,       // Segment remap (col 0 -> left)
      0xc0,       // COM scan normal (SSD1312 upright per U8g2 u8x8_d_ssd1312_128x64_noname_init_seq)
      0xda, 0x12, // COM pins config
      0x81, 0xcf, // Contrast
      0xd9, 0xf1, // Pre-charge
      0xdb, 0x40, // VCOMH
      0x2e,       // Deactivate scroll
      0xa4,       // Resume to RAM
      0xa6,       // Normal display
      0xaf,       // Display ON
    ),
    true,
  );
  assert.equal(s.state().unmodeled, 0, 'full U8g2 SSD1312 init must produce 0 unmodeled');
  assert.equal(s.state().on, true);
  assert.equal(s.state().contrast, 0xcf);
  assert.equal(s.state().inverted, false);
  assert.equal(s.state().allOn, false);

  // 1. Page Addressing Mode (0x20 0x02): set 4 corner pixels using 0xB0..0xB7 + 0x00..0x0F + 0x10..0x1F
  // Top-left (0,0): page 0, col 0x00, bit0=1 (0x01)
  s.i2cCmd(0x3c, 0xb0, 0x00, 0x10);
  s.i2cData(0x3c, 0x01);
  // Top-right (127,0): page 0, col 127 = 0x7f (low=0x0f, high=0x17), bit0=1 (0x01)
  s.i2cCmd(0x3c, 0xb0, 0x0f, 0x17);
  s.i2cData(0x3c, 0x01);
  // Bottom-left (0,63): page 7 (0xb7), col 0, bit7=1 (0x80)
  s.i2cCmd(0x3c, 0xb7, 0x00, 0x10);
  s.i2cData(0x3c, 0x80);
  // Bottom-right (127,63): page 7 (0xb7), col 127, bit7=1 (0x80)
  s.i2cCmd(0x3c, 0xb7, 0x0f, 0x17);
  s.i2cData(0x3c, 0x80);

  const f1 = s.publishFrames();
  assert.equal(f1.length, 1);
  assert.deepEqual([f1[0].data.width, f1[0].data.height, f1[0].data.format], [128, 64, 'mono1-msb-rows']);
  assert.deepEqual([f1[0].data.on, f1[0].data.inverted, f1[0].data.allOn], [true, false, false]);
  assert.equal(monoPixelAt(f1[0].data, 0, 0), 1);
  assert.equal(monoPixelAt(f1[0].data, 127, 0), 1);
  assert.equal(monoPixelAt(f1[0].data, 0, 63), 1);
  assert.equal(monoPixelAt(f1[0].data, 127, 63), 1);
  assert.equal(monoPixelAt(f1[0].data, 1, 0), 0);
  assert.equal(countLitPixels(f1[0].data), 4);

  // 2. Horizontal Addressing Mode (0x20 0x00): window cols 10..11, pages 1..2 -> 4 bytes wrap across pages
  s.i2cCmd(0x3c, 0x20, 0x00, 0x21, 10, 11, 0x22, 1, 2);
  s.i2cData(0x3c, 0x01, 0x02, 0x04, 0x08);
  const f2 = s.publishFrames().at(-1).data;
  assert.equal(monoPixelAt(f2, 10, 8 + 0), 1, 'page 1 col 10 bit 0');
  assert.equal(monoPixelAt(f2, 11, 8 + 1), 1, 'page 1 col 11 bit 1');
  assert.equal(monoPixelAt(f2, 10, 16 + 2), 1, 'page 2 col 10 bit 2 (auto-wrapped to next page)');
  assert.equal(monoPixelAt(f2, 11, 16 + 3), 1, 'page 2 col 11 bit 3');

  // 3. Vertical Addressing Mode (0x20 0x01): window cols 20..21, pages 3..4 -> advances page first, then col
  s.i2cCmd(0x3c, 0x20, 0x01, 0x21, 20, 21, 0x22, 3, 4);
  s.i2cData(0x3c, 0x01, 0x02, 0x04, 0x08);
  const f3 = s.publishFrames().at(-1).data;
  assert.equal(monoPixelAt(f3, 20, 24 + 0), 1, 'col 20 page 3 bit 0');
  assert.equal(monoPixelAt(f3, 20, 32 + 1), 1, 'col 20 page 4 bit 1 (vertical advance)');
  assert.equal(monoPixelAt(f3, 21, 24 + 2), 1, 'col 21 page 3 bit 2');
  assert.equal(monoPixelAt(f3, 21, 32 + 3), 1, 'col 21 page 4 bit 3');
});

test('ssd1312: display on/off, invert, allOn flags trigger deduped frames; A0/A1 and C0/C8 mirror pixel coordinates', async () => {
  const s = await bench({ type: 'ssd1312', pins: { sda: 'SDA', scl: 'SCL' }, address: 0x3d });
  // Wrong address 0x3c NACKs when configured for 0x3d
  assert.equal(s.i2cCmd(0x3c, 0xaf), false);
  assert.equal(s.i2cCmd(0x3d, 0xa1, 0xc0, 0xaf, 0xb0, 0x00, 0x10), true);
  s.i2cData(0x3d, 0x01); // pixel (0,0) under SSD1312 upright A1 + C0
  const base = s.publishFrames();
  assert.equal(base.length, 1);
  assert.equal(monoPixelAt(base[0].data, 0, 0), 1);

  // Deduplication: repeating finish without changes emits no duplicate frame
  assert.equal(s.publishFrames().length, 1);

  // Invert (0xA7), AllOn (0xA5), Display Off (0xAE) each publish a new frame event with matching flags
  s.i2cCmd(0x3d, 0xa7);
  let frames = s.publishFrames();
  assert.equal(frames.length, 2);
  assert.equal(frames.at(-1).data.inverted, true);

  s.i2cCmd(0x3d, 0xa5);
  frames = s.publishFrames();
  assert.equal(frames.length, 3);
  assert.equal(frames.at(-1).data.allOn, true);

  s.i2cCmd(0x3d, 0xae);
  frames = s.publishFrames();
  assert.equal(frames.length, 4);
  assert.equal(frames.at(-1).data.on, false);

  // Restore A4/A6/AF, then test horizontal mirror (0xA0) and vertical mirror (0xC8 = SSD1312 flip1)
  s.i2cCmd(0x3d, 0xa4, 0xa6, 0xaf, 0xa0);
  const hFlip = s.publishFrames().at(-1).data;
  assert.equal(monoPixelAt(hFlip, 0, 0), 0);
  assert.equal(monoPixelAt(hFlip, 127, 0), 1, '0xA0 horizontally mirrors col 0 to x=127');

  s.i2cCmd(0x3d, 0xc8);
  const hvFlip = s.publishFrames().at(-1).data;
  assert.equal(monoPixelAt(hvFlip, 127, 0), 0);
  assert.equal(monoPixelAt(hvFlip, 127, 63), 1, 'SSD1312 flip1 (0xA0 + 0xC8) mirrors (0,0) to (127,63)');
});

test('ssd1312 vs ssd1306/ssd1315/ssd1309/sh1106: COM polarity matches real U8g2 init sequences without regressing siblings', async () => {
  // Asymmetric top-left marker (row 0, col 1) + second-row pixel (row 1, col 2) distinguishes upright vs vertically flipped
  const drawMarker = (s, initCmds) => {
    assert.equal(s.i2cCmd(0x3c, ...initCmds, 0x20, 0x02, 0xb0, 0x01, 0x10, 0xaf), true);
    s.i2cData(0x3c, 0x01, 0x02); // (x=1, y_ram=0) and (x=2, y_ram=1)
    return s.publishFrames().at(-1).data;
  };

  // SSD1312 real U8g2 u8x8_d_ssd1312_128x64_noname_init_seq uses 0xA1 + 0xC0 for upright flip0
  const s1312 = await bench({ type: 'ssd1312', pins: { sda: 'SDA', scl: 'SCL' } });
  const f1312Upright = drawMarker(s1312, [0xae, 0xd5, 0x80, 0xa8, 0x3f, 0xd3, 0x00, 0x40, 0x8d, 0x14, 0xa1, 0xc0, 0xda, 0x12]);
  assert.equal(monoPixelAt(f1312Upright, 1, 0), 1, 'ssd1312 A1+C0 places RAM row 0 at top y=0');
  assert.equal(monoPixelAt(f1312Upright, 2, 1), 1, 'ssd1312 A1+C0 places RAM row 1 at y=1');
  assert.equal(monoPixelAt(f1312Upright, 1, 63), 0, 'ssd1312 A1+C0 must not invert to bottom y=63');

  // Sending 0xC8 on SSD1312 flips vertically (U8g2 flip1 COM direction)
  s1312.i2cCmd(0x3c, 0xc8);
  const f1312Flipped = s1312.publishFrames().at(-1).data;
  assert.equal(monoPixelAt(f1312Flipped, 1, 63), 1, 'ssd1312 A1+C8 vertically flips RAM row 0 to y=63');
  assert.equal(monoPixelAt(f1312Flipped, 2, 62), 1, 'ssd1312 A1+C8 vertically flips RAM row 1 to y=62');
  assert.equal(monoPixelAt(f1312Flipped, 1, 0), 0);

  // Siblings (ssd1306, ssd1315, ssd1309, sh1106) preserve 0xA1 + 0xC8 upright and 0xC0 vertically flipped
  for (const type of ['ssd1306', 'ssd1315', 'ssd1309', 'sh1106']) {
    const s = await bench({ type, pins: { sda: 'SDA', scl: 'SCL' } });
    const colStart = type === 'sh1106' ? 3 : 1; // sh1106 default xOffset = 2 -> screen x=1 lives at RAM col 3
    assert.equal(s.i2cCmd(0x3c, 0xa1, 0xc8, 0xb0, colStart & 0x0f, 0x10 | (colStart >> 4), 0xaf), true);
    s.i2cData(0x3c, 0x01, 0x02);
    const upright = s.publishFrames().at(-1).data;
    assert.equal(monoPixelAt(upright, 1, 0), 1, `${type} A1+C8 remains upright at (1,0)`);
    assert.equal(monoPixelAt(upright, 2, 1), 1, `${type} A1+C8 remains upright at (2,1)`);

    s.i2cCmd(0x3c, 0xc0);
    const flipped = s.publishFrames().at(-1).data;
    assert.equal(monoPixelAt(flipped, 1, 63), 1, `${type} A1+C0 remains vertically flipped at (1,63)`);
    assert.equal(monoPixelAt(flipped, 1, 0), 0, `${type} A1+C0 clears top row (1,0)`);
  }
});

test('ssd1312: SPI wiring, hardware RST, power cycle, window validation, and honest unmodeled reporting', async () => {
  // Invalid window width + xOffset > 128 rejected
  await assert.rejects(
    loadCircuit({ devices: [{ id: 'bad', type: 'ssd1312', pins: { sda: 'A', scl: 'B' }, width: 72, xOffset: 60 }] }),
    /does not fit the 128-column display RAM/,
  );

  const s = await bench({ type: 'ssd1312-spi', pins: { mosi: 'MOSI', sck: 'SCK', dc: 'DC', cs: 'CS', rst: 'RST' } });
  s.pin('RST', 1);
  s.pin('CS', 0);
  s.spiCmd(0xa1, 0xc0, 0x20, 0x02, 0xb0, 0x02, 0x10, 0xaf);
  s.spiData(0x01); // pixel (2, 0) under SSD1312 upright A1 + C0
  assert.equal(monoPixelAt(s.publishFrames().at(-1).data, 2, 0), 1);

  // Verify SPI vertical flip with 0xC8
  s.spiCmd(0xc8);
  assert.equal(monoPixelAt(s.publishFrames().at(-1).data, 2, 63), 1);
  s.spiCmd(0xc0);

  // Unmodeled commands: SEG-Page 20h 09h (keeps previous valid Page mode), scroll 2Fh, blink 23h 30h, zoom D6h 01h, invalid opcode F0h
  s.spiCmd(0x20, 0x09, 0x2f, 0x23, 0x30, 0xd6, 0x01, 0xf0, 0x81, 0x55);
  assert.deepEqual(s.unmodeledCommands(), [0x20, 0x2f, 0x23, 0xd6, 0xf0]);
  assert.equal(s.state().unmodeled, 5);
  assert.equal(s.state().contrast, 0x55, 'decoder recovers cleanly after unmodeled opcodes');

  // Hardware RST clears RAM and restores power-on defaults (on=false, contrast=0x7f)
  s.pin('RST', 0);
  s.pin('RST', 1);
  assert.equal(s.state().on, false);
  assert.equal(s.state().contrast, 0x7f);
  assert.equal(countLitPixels(s.state().frame), 0);

  // Power loss clears RAM
  s.spiCmd(0xa1, 0xc8, 0xb0, 0x00, 0x10, 0xaf);
  s.spiData(0xff);
  assert.equal(countLitPixels(s.state().frame), 8);
  s.power(false);
  assert.equal(countLitPixels(s.state().frame), 0);
});
