/**
 * [INPUT]: 依赖 src/sim/devices/display/{dcs,phase2-displays}.mjs、src/sim/devices/index.mjs 及 src/sim/world/{circuit,port,world}.mjs；不需要工具链或网络。
 * [OUTPUT]: Phase 2C 显示器全量离线回归：gc9a01 默认 flip-x 方向修复与 ili9488 不变合同、st7789 ST7789V2、st7796s、ili9225、ssd1327(I2C/SPI)、ssd1331、ssd1322、ch1115(I2C/SPI)、uc8151、jd79667、st7920、uc1701 的真实像素帧、状态观测与协议边界测试。
 * [POS]: test/ 下的 Phase 2C 显示模型测试套件；测试期间临时向 DEVICE_TYPES 注册新设备并在 after 中清理，不修改 src/sim/devices/index.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { gc9a01, ili9488, st7789, st7796s } from '../src/sim/devices/display/dcs.mjs';
import {
  PHASE2_DISPLAYS,
  ch1115,
  ch1115Spi,
  ili9225,
  jd79667,
  ssd1322,
  ssd1327,
  ssd1327Spi,
  ssd1331,
  st7920,
  uc1701,
  uc8151,
} from '../src/sim/devices/display/phase2-displays.mjs';
import { DEVICE_TYPES } from '../src/sim/devices/index.mjs';
import { loadCircuit } from '../src/sim/world/circuit.mjs';
import { McuPort } from '../src/sim/world/port.mjs';
import { createWorld } from '../src/sim/world/world.mjs';

const ALL_CAPS = ['gpio-out', 'gpio-in', 'edges', 'i2c', 'spi'];
const temporarilyRegistered = [];

before(() => {
  for (const def of PHASE2_DISPLAYS) {
    if (!DEVICE_TYPES.has(def.type)) {
      DEVICE_TYPES.set(def.type, def);
      temporarilyRegistered.push(def.type);
    }
  }
});

after(() => {
  for (const type of temporarilyRegistered) DEVICE_TYPES.delete(type);
  temporarilyRegistered.length = 0;
});

async function bench(device) {
  let t = 0;
  const hw = {
    nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {},
    boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0,
  };
  const port = new McuPort({ engine: 'fake', caps: ALL_CAPS, resolve: (n) => n, hw, buses: { i2c: 1, spi: 1 } });
  port.powered = true;
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'd', ...device }] }), port, onEvent: (e) => events.push(e) });
  const advance = (us) => {
    const end = t + us;
    while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); }
    t = end;
  };
  const spi = port.spiBus('SCK', 'MOSI');
  const i2c = port.i2c[0];
  const pin = (name, level) => port.driver(name, level, null);
  const dcCmd = (op, ...data) => {
    pin('DC', 0);
    spi.transfer(op);
    if (data.length) {
      pin('DC', 1);
      for (const b of data) spi.transfer(b);
    }
  };
  const dcData = (...bytes) => {
    pin('DC', 1);
    for (const b of bytes) spi.transfer(b);
  };
  const dcCmdOnly = (...bytes) => {
    pin('DC', 0);
    for (const b of bytes) spi.transfer(b);
  };
  const i2cWrite = (addr, bytes) => {
    i2c.start();
    const ack = i2c.connect(addr, true);
    for (const b of bytes) i2c.write(b);
    i2c.stop();
    return ack;
  };
  const publishFrame = () => {
    w.finish();
    return events.filter((e) => e.device === 'd' && e.kind === 'frame').at(-1);
  };
  return {
    port, w, events, advance, spi, i2c, pin, dcCmd, dcData, dcCmdOnly, i2cWrite, publishFrame,
    state: () => w.report().d.state,
    power: (on) => { w.send({ device: 'd', power: on }); w.pump(); },
  };
}

const rgb565At = (frame, x, y) => Buffer.from(frame.data, 'base64').readUInt16BE((y * frame.width + x) * 2);
const monoBitAt = (frame, x, y) => {
  const stride = Math.ceil(frame.width / 8);
  const buf = Buffer.from(frame.data, 'base64');
  return (buf[y * stride + (x >> 3)] >> (7 - (x & 7))) & 1;
};

/* ---------------- 1. DCS 修复与扩展：gc9a01 / ili9488 / st7789 / st7796s ---------------- */
test('dcs: gc9a01 defaults to flip-x so MADCTL=0x48 renders upright; ili9488 stays normal; st7789 lists ST7789V2', async () => {
  assert.equal(gc9a01.params.mount.default, 'flip-x');
  assert.equal(ili9488.params.mount.default, 'normal');
  assert.deepEqual(st7789.chips, ['ST7789V', 'ST7789V2', 'ST7789V3']);
  assert.equal(st7796s.params.mount.default, 'flip-x');
  assert.deepEqual(st7796s.chips, ['ST7796', 'ST7796S']);

  // GC9A01 default mount ('flip-x') + all 4 standard MADCTL rotations (0x48, 0x28, 0x88, 0xE8)
  const g = await bench({ type: 'gc9a01', pins: { mosi: 'MOSI', sck: 'SCK', dc: 'DC', cs: 'CS', rst: 'RST' } });
  g.pin('RST', 1); g.pin('CS', 0);
  g.dcCmd(0x11); g.dcCmd(0x29); g.dcCmd(0x3a, 0x55);
  const put1 = (d, col, row, word) => {
    d.dcCmd(0x2a, col >> 8, col & 0xff, col >> 8, col & 0xff);
    d.dcCmd(0x2b, row >> 8, row & 0xff, row >> 8, row & 0xff);
    d.dcCmd(0x2c, word >> 8, word & 0xff);
  };
  // Rotation 0 (0x48 = MX|BGR): upright left-to-right
  g.dcCmd(0x36, 0x48);
  put1(g, 10, 20, 0xf800); put1(g, 11, 20, 0x07e0); put1(g, 10, 21, 0x001f);
  const gf = g.state().frame;
  assert.equal(gf.format, 'rgb565be');
  assert.deepEqual([rgb565At(gf, 10, 20), rgb565At(gf, 11, 20), rgb565At(gf, 10, 21), rgb565At(gf, 229, 20)], [0xf800, 0x07e0, 0x001f, 0x0000]);
  // Rotation 1 (0x28 = MV|BGR): 90 deg CW (origin top-right)
  g.dcCmd(0x36, 0x28);
  put1(g, 0, 0, 0x1111); put1(g, 1, 0, 0x2222);
  assert.deepEqual([rgb565At(g.state().frame, 239, 0), rgb565At(g.state().frame, 239, 1)], [0x1111, 0x2222]);
  // Rotation 2 (0x88 = MY|BGR): 180 deg (origin bottom-right)
  g.dcCmd(0x36, 0x88);
  put1(g, 0, 0, 0x3333);
  assert.equal(rgb565At(g.state().frame, 239, 239), 0x3333);
  // Rotation 3 (0xE8 = MX|MY|MV|BGR): 270 deg CW (origin bottom-left)
  g.dcCmd(0x36, 0xe8);
  put1(g, 0, 0, 0x4444);
  assert.equal(rgb565At(g.state().frame, 0, 239), 0x4444);
  // Explicit mount: 'normal' override
  const gNorm = await bench({ type: 'gc9a01', mount: 'normal', width: 4, height: 4, pins: { mosi: 'MOSI', sck: 'SCK', dc: 'DC' } });
  gNorm.dcCmd(0x3a, 0x55); put1(gNorm, 0, 0, 0xabcd);
  assert.equal(rgb565At(gNorm.state().frame, 0, 0), 0xabcd);

  // ILI9488 stays normal mount: MADCTL=0x08 renders unmirrored.
  const i = await bench({ type: 'ili9488', pins: { mosi: 'MOSI', sck: 'SCK', dc: 'DC' } });
  i.dcCmd(0x11); i.dcCmd(0x29); i.dcCmd(0x3a, 0x55); i.dcCmd(0x36, 0x08);
  i.dcCmd(0x2a, 0, 5, 0, 6); i.dcCmd(0x2b, 0, 10, 0, 10);
  i.dcCmd(0x2c, 0x00, 0x1f, 0xff, 0xe0);
  assert.equal(rgb565At(i.state().frame, 5, 10), 0x001f);
  assert.equal(rgb565At(i.state().frame, 6, 10), 0xffe0);
  assert.equal(rgb565At(i.state().frame, 314, 10), 0x0000);
});

test('st7796s: 320x480 MIPI-DCS supports RGB565/RGB666, MADCTL=0x48 upright orientation, SWRESET retention and frame events', async () => {
  const s = await bench({ type: 'st7796s', pins: { mosi: 'MOSI', sck: 'SCK', dc: 'DC', cs: 'CS', rst: 'RST' } });
  s.pin('RST', 1); s.pin('CS', 0);
  s.dcCmd(0x11); s.dcCmd(0x29); s.dcCmd(0x3a, 0x55); s.dcCmd(0x36, 0x48);
  s.dcCmd(0x2a, 0, 20, 0, 21); s.dcCmd(0x2b, 0, 30, 0, 30);
  s.dcCmd(0x2c, 0xf8, 0x00, 0x00, 0x1f);
  const ev = s.publishFrame();
  assert.equal(ev.data.on, true);
  assert.deepEqual([ev.data.width, ev.data.height, ev.data.format], [320, 480, 'rgb565be']);
  assert.equal(rgb565At(ev.data, 20, 30), 0xf800);
  assert.equal(rgb565At(ev.data, 21, 30), 0x001f);
  assert.equal(rgb565At(ev.data, 299, 30), 0x0000);
  s.dcCmd(0x01); // SWRESET keeps MADCTL & COLMOD
  assert.deepEqual([s.state().madctl, s.state().colmod, s.state().on], [0x48, 0x55, false]);
});

/* ---------------- 2. ILI9225 ---------------- */
test('ili9225: 176x220 RS/DC register index (1-byte & 2-byte), window wrap, Entry Mode and RGB565BE frame', async () => {
  const b = await bench({ type: 'ili9225', pins: { mosi: 'MOSI', sck: 'SCK', dc: 'DC', cs: 'CS', rst: 'RST' } });
  b.pin('RST', 1); b.pin('CS', 0);
  const writeReg16 = (reg, val) => { b.dcCmdOnly(0x00, reg); b.dcData(val >> 8, val & 0xff); };
  writeReg16(0x03, 0x1030); // BGR=1, H+, V+, horizontal
  writeReg16(0x07, 0x1017); // Display ON
  writeReg16(0x37, 10); // HSA
  writeReg16(0x36, 11); // HEA
  writeReg16(0x39, 20); // VSA
  writeReg16(0x38, 21); // VEA
  writeReg16(0x20, 10); // ACX
  writeReg16(0x21, 20); // ACY
  b.dcCmd(0x22, 0xf8, 0x00, 0x07, 0xe0, 0x00, 0x1f); // 1-byte index 0x22 + 3 pixels wrapping to next row
  const ev = b.publishFrame();
  assert.deepEqual([ev.data.on, ev.data.width, ev.data.height, ev.data.format], [true, 176, 220, 'rgb565be']);
  assert.equal(rgb565At(ev.data, 10, 20), 0xf800);
  assert.equal(rgb565At(ev.data, 11, 20), 0x07e0);
  assert.equal(rgb565At(ev.data, 10, 21), 0x001f);
  assert.equal(b.state().bgr, true);
  assert.equal(b.state().pixelBytes, 6);

  // Sleep & SW reset
  writeReg16(0x10, 0x0001);
  assert.equal(b.state().sleep, true);
  writeReg16(0x28, 0x00ce);
  assert.deepEqual([b.state().on, b.state().sleep], [false, false]);
  b.power(false);
  assert.equal(rgb565At(b.state().frame, 10, 20), 0x0000);
});

/* ---------------- 3. SSD1327 (I2C & SPI) ---------------- */
test('ssd1327 (I2C & SPI): 128x128 4-bit grayscale unpacks 2px/byte to RGB565BE, obeys remap and FDh lock', async () => {
  const i2c = await bench({ type: 'ssd1327', pins: { sda: 'SDA', scl: 'SCL' } });
  // Adafruit/U8g2 standard remap 0x51 (col remap + COM remap + COM split), window cols 0..1, row 0..0
  assert.equal(i2c.i2cWrite(0x3c, [0x00, 0xa0, 0x51, 0x15, 0x00, 0x01, 0x75, 0x00, 0x00, 0xaf]), true);
  i2c.i2cWrite(0x40, [0xf8]); // wrong addr NACK
  assert.equal(i2c.i2cWrite(0x3c, [0x40, 0xf8, 0x40]), true); // pixels: (0,0)=15, (1,0)=8, (2,0)=4, (3,0)=0
  const ev = i2c.publishFrame();
  assert.deepEqual([ev.data.on, ev.data.width, ev.data.height, ev.data.format], [true, 128, 128, 'rgb565be']);
  assert.equal(rgb565At(ev.data, 0, 0), 0xffff);
  assert.equal(rgb565At(ev.data, 1, 0), ((17 << 11) | (34 << 5) | 17)); // gray=8 -> r5=17, g6=34, b5=17
  assert.equal(rgb565At(ev.data, 2, 0), ((8 << 11) | (17 << 5) | 8)); // gray=4 -> r5=8, g6=17, b5=8
  assert.equal(rgb565At(ev.data, 3, 0), 0x0000);

  // Command lock 0xFD 0x16 blocks display off
  i2c.i2cWrite(0x3c, [0x00, 0xfd, 0x16, 0xae]);
  assert.deepEqual([i2c.state().locked, i2c.state().on], [true, true]);
  i2c.i2cWrite(0x3c, [0x00, 0xfd, 0x12, 0xae]);
  assert.deepEqual([i2c.state().locked, i2c.state().on], [false, false]);

  // SPI variant
  const spi = await bench({ type: 'ssd1327-spi', pins: { mosi: 'MOSI', sck: 'SCK', dc: 'DC', cs: 'CS' } });
  spi.pin('CS', 0);
  spi.dcCmdOnly(0xa0, 0x51, 0x15, 0x00, 0x00, 0x75, 0x02, 0x02, 0xaf);
  spi.dcData(0x0f);
  assert.equal(rgb565At(spi.state().frame, 0, 2), 0x0000);
  assert.equal(rgb565At(spi.state().frame, 1, 2), 0xffff);
});

/* ---------------- 4. SSD1331 ---------------- */
test('ssd1331: 96x64 RGB565 SPI OLED renders pixel streams and hardware line/rect/clear commands', async () => {
  const b = await bench({ type: 'ssd1331', pins: { mosi: 'MOSI', sck: 'SCK', dc: 'DC', cs: 'CS', rst: 'RST' } });
  b.pin('RST', 1); b.pin('CS', 0);
  // 0xA0 0x72 = 16-bit RGB565 + col remap + COM remap
  b.dcCmdOnly(0xa0, 0x72, 0x15, 1, 2, 0x75, 1, 1, 0xaf);
  b.dcData(0xf8, 0x00, 0x07, 0xe0);
  // Hardware draw filled rect (10,10)..(12,12): outline blue (0,0,62), fill green (0,63,0)
  b.dcCmdOnly(0x26, 0x01, 0x22, 10, 10, 12, 12, 0, 0, 62, 0, 63, 0);
  // Hardware draw line (20,20)..(22,20) red (62,0,0)
  b.dcCmdOnly(0x21, 20, 20, 22, 20, 62, 0, 0);
  const ev = b.publishFrame();
  assert.deepEqual([ev.data.on, ev.data.width, ev.data.height, ev.data.format], [true, 96, 64, 'rgb565be']);
  assert.equal(rgb565At(ev.data, 1, 1), 0xf800);
  assert.equal(rgb565At(ev.data, 2, 1), 0x07e0);
  assert.equal(rgb565At(ev.data, 10, 10), 0x001f);
  assert.equal(rgb565At(ev.data, 11, 11), 0x07e0);
  assert.equal(rgb565At(ev.data, 21, 20), 0xf800);
  // Clear window (11,11)..(11,11)
  b.dcCmdOnly(0x25, 11, 11, 11, 11);
  assert.equal(rgb565At(b.state().frame, 11, 11), 0x0000);
});

/* ---------------- 5. SSD1322 ---------------- */
test('ssd1322: 256x64 4-bit wide SPI OLED uses DC=1 args and 0x5C 4px/col RAM writes', async () => {
  const b = await bench({ type: 'ssd1322', pins: { mosi: 'MOSI', sck: 'SCK', dc: 'DC', cs: 'CS' } });
  b.pin('CS', 0);
  b.dcCmd(0xfd, 0x12);
  b.dcCmd(0xa0, 0x14, 0x11); // COM remap + nibble remap + dual COM
  b.dcCmd(0x15, 0x1c, 0x5b); // 64 columns = 256 pixels starting at default colOffset=28
  b.dcCmd(0x75, 0x00, 0x3f);
  b.dcCmd(0xc1, 0x9f);
  b.dcCmd(0xaf);
  b.dcCmd(0x5c, 0xf0, 0x84); // 4 pixels at x=0..3, y=0: [15, 0, 8, 4]
  const ev = b.publishFrame();
  assert.deepEqual([ev.data.on, ev.data.width, ev.data.height, ev.data.format], [true, 256, 64, 'rgb565be']);
  assert.equal(b.state().contrast, 0x9f);
  assert.equal(rgb565At(ev.data, 0, 0), 0xffff);
  assert.equal(rgb565At(ev.data, 1, 0), 0x0000);
  assert.equal(rgb565At(ev.data, 2, 0), ((17 << 11) | (34 << 5) | 17));
  assert.equal(rgb565At(ev.data, 3, 0), ((8 << 11) | (17 << 5) | 8));
});

/* ---------------- 6. CH1115 (I2C & SPI) ---------------- */
test('ch1115 (I2C & SPI): 128x64 mono page addressing with SH1106-style xOffset and display flags', async () => {
  const i2c = await bench({ type: 'ch1115', xOffset: 2, pins: { sda: 'SDA', scl: 'SCL' } });
  assert.equal(i2c.i2cWrite(0x3c, [0x00, 0xa1, 0xc8, 0xb0, 0x02, 0x10, 0xaf]), true);
  assert.equal(i2c.i2cWrite(0x3c, [0x40, 0x05]), true); // column 2 -> panel x=0, rows 0 and 2 lit
  const ev = i2c.publishFrame();
  assert.deepEqual([ev.data.on, ev.data.width, ev.data.height, ev.data.format], [true, 128, 64, 'mono1-msb-rows']);
  assert.deepEqual([monoBitAt(ev.data, 0, 0), monoBitAt(ev.data, 0, 1), monoBitAt(ev.data, 0, 2)], [1, 0, 1]);

  const spi = await bench({ type: 'ch1115-spi', pins: { mosi: 'MOSI', sck: 'SCK', dc: 'DC' } });
  spi.dcCmdOnly(0xa1, 0xc8, 0xb1, 0x03, 0x10, 0xa7, 0xaf);
  spi.dcData(0x80); // page 1 bit 7 -> y=15, x=3
  const sf = spi.publishFrame();
  assert.deepEqual([sf.data.on, sf.data.inverted], [true, true]);
  assert.equal(monoBitAt(sf.data, 3, 15), 1);
  assert.equal(monoBitAt(sf.data, 3, 14), 0);
});

/* ---------------- 7. UC8151 & JD79667 E-Paper ---------------- */
test('uc8151: tri-color B/W/Red SPI e-paper commits DTM1/DTM2 on 0x12 DRF, drives active-low BUSY and retains ink across power-off', async () => {
  const b = await bench({ type: 'uc8151', width: 16, height: 2, refreshMs: 10, pins: { mosi: 'MOSI', sck: 'SCK', dc: 'DC', cs: 'CS', rst: 'RST', busy: 'BUSY' } });
  b.pin('RST', 1); b.pin('CS', 0);
  assert.equal(b.port.level('BUSY'), 1, 'UC8151 BUSY_N idles high');
  b.dcCmd(0x04); // PON
  b.dcCmd(0x00, 0x0f); // PSR tri-color
  // Row 0: DTM1=0x0F (left 4px black, right 4px white), DTM2=0x3F (left 2px red overriding black)
  b.dcCmd(0x10, 0x0f, 0xff, 0xff, 0xff);
  b.dcCmd(0x13, 0x3f, 0xff, 0xff, 0xff);
  // Before refresh, panel is still white
  assert.equal(rgb565At(b.state().frame, 0, 0), 0xffff);
  b.dcCmd(0x12); // DRF
  assert.equal(b.state().busy, true);
  assert.equal(b.port.level('BUSY'), 0, 'BUSY_N pulled low during refresh');
  b.advance(9_999);
  assert.equal(b.state().refreshes, 0);
  b.advance(1);
  assert.equal(b.state().busy, false);
  assert.equal(b.port.level('BUSY'), 1);
  assert.equal(b.state().refreshes, 1);
  const f = b.publishFrame().data;
  assert.equal(f.format, 'rgb565be');
  assert.equal(rgb565At(f, 0, 0), 0xf800, 'DTM2=0 -> red');
  assert.equal(rgb565At(f, 1, 0), 0xf800, 'DTM2=0 -> red');
  assert.equal(rgb565At(f, 2, 0), 0x0000, 'DTM2=1, DTM1=0 -> black');
  assert.equal(rgb565At(f, 4, 0), 0xffff, 'DTM2=1, DTM1=1 -> white');
  assert.ok(b.events.some((e) => e.kind === 'refresh' && e.data.refreshes === 1));

  // Panel ink survives power loss
  b.power(false);
  b.power(true);
  assert.equal(rgb565At(b.state().frame, 0, 0), 0xf800);
  assert.equal(rgb565At(b.state().frame, 2, 0), 0x0000);

  // CDI DDX[0]=0 (0x07) reverses red polarity; deep sleep 0x07 0xA5 ignores commands until RST=0
  b.dcCmd(0x50, 0x07);
  b.dcCmd(0x10, 0xff, 0xff, 0xff, 0xff);
  b.dcCmd(0x13, 0x80, 0x00, 0x00, 0x00); // bit7=1 -> Red when DDX[0]=0
  b.dcCmd(0x12);
  b.advance(10_000);
  assert.equal(rgb565At(b.state().frame, 0, 0), 0xf800);
  assert.equal(rgb565At(b.state().frame, 1, 0), 0xffff);
  b.dcCmd(0x07, 0xa5);
  assert.equal(b.state().sleeping, true);
  b.dcCmd(0x04); // ignored in deep sleep
  assert.equal(b.state().powerOn, false);
  b.pin('RST', 0); b.pin('RST', 1);
  assert.equal(b.state().sleeping, false);
});

test('jd79667: 4-color B/W/Yellow/Red 2-bit/pixel e-paper renders all 4 colors and accepts 0x12 with optional 0x00 arg', async () => {
  const b = await bench({ type: 'jd79667', width: 8, height: 2, refreshMs: 5, pins: { mosi: 'MOSI', sck: 'SCK', dc: 'DC', cs: 'CS', busy: 'BUSY' } });
  b.pin('CS', 0);
  b.dcCmd(0x04);
  // Byte 0 = 0b00_01_10_11 = 0x1B -> [Black, White, Yellow, Red]; Byte 1 = 0b11_10_01_00 = 0xE4 -> [Red, Yellow, White, Black]
  b.dcCmd(0x10, 0x1b, 0xe4, 0x55, 0x55);
  b.dcCmd(0x12, 0x00); // DRF with trailing 0x00 data byte
  assert.equal(b.port.level('BUSY'), 0);
  b.advance(5_000);
  assert.equal(b.port.level('BUSY'), 1);
  assert.equal(b.state().refreshes, 1);
  const f = b.publishFrame().data;
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6, 7].map((x) => rgb565At(f, x, 0)),
    [0x0000, 0xffff, 0xffe0, 0xf800, 0xf800, 0xffe0, 0xffff, 0x0000],
  );
  b.power(false);
  b.power(true);
  assert.equal(rgb565At(b.state().frame, 2, 0), 0xffe0, 'yellow ink survives power cycle');
});

/* ---------------- 8. ST7920 & UC1701 Mono LCD ---------------- */
test('st7920: 3-wire 0xF8/0xFA sync protocol decodes GDRAM upper/lower halves, streaming nibbles, DDRAM and active-high RS', async () => {
  const b = await bench({ type: 'st7920', pins: { mosi: 'MOSI', sck: 'SCK', rs: 'RS', rst: 'RST' } });
  b.pin('RST', 1);
  const sendBytes = (...arr) => { for (const x of arr) b.spi.transfer(x); };
  const stCmd = (v) => sendBytes(0xf8, v & 0xf0, (v << 4) & 0xf0);
  const stDataStream = (...vals) => {
    sendBytes(0xfa);
    for (const v of vals) sendBytes(v & 0xf0, (v << 4) & 0xf0);
  };

  // While RS=0 (deselected), traffic is ignored
  b.pin('RS', 0);
  stCmd(0x0c);
  assert.equal(b.state().on, false);

  // Select with active-high RS=1
  b.pin('RS', 1);
  stCmd(0x30); // basic instruction set
  stCmd(0x0c); // display on
  stCmd(0x80); // DDRAM addr 0
  stDataStream(0x48, 0x69); // "Hi"
  assert.equal(b.state().ddram, 'Hi');

  // Switch to extended graphic mode (0x36) and write GDRAM upper half (y=2, x=0) and lower half (y=2, x=8 -> panel y=34)
  stCmd(0x36);
  stCmd(0x80 | 2); stCmd(0x80 | 0);
  stDataStream(0x80, 0x01); // top half y=2: pixel x=0 and pixel x=15 lit
  stCmd(0x80 | 2); stCmd(0x80 | 8);
  stDataStream(0x40, 0x02); // bottom half y=34: pixel x=1 and pixel x=14 lit

  const ev = b.publishFrame();
  assert.deepEqual([ev.data.on, ev.data.graphic, ev.data.width, ev.data.height, ev.data.format], [true, true, 128, 64, 'mono1-msb-rows']);
  assert.deepEqual([monoBitAt(ev.data, 0, 2), monoBitAt(ev.data, 15, 2), monoBitAt(ev.data, 1, 2)], [1, 1, 0]);
  assert.deepEqual([monoBitAt(ev.data, 1, 34), monoBitAt(ev.data, 14, 34), monoBitAt(ev.data, 0, 34)], [1, 1, 0]);
});

test('uc1701: JLX12864G 128x64 SPI LCD supports 0xA0+0xC8 upright mapping, multi-byte commands and 0xE2 soft reset', async () => {
  const b = await bench({ type: 'uc1701', pins: { mosi: 'MOSI', sck: 'SCK', dc: 'DC', cs: 'CS', rst: 'RST' } });
  b.pin('RST', 1); b.pin('CS', 0);
  // Standard JLX12864G / U8g2 init
  b.dcCmdOnly(0xe2, 0x40, 0xa0, 0xc8, 0xa2, 0x2c, 0x2e, 0x2f, 0xf8, 0x00, 0x81, 0x24, 0xac, 0x00, 0xa6, 0xaf);
  b.dcCmdOnly(0xb0, 0x00, 0x10); // page 0, col 0
  b.dcData(0x03, 0x80); // col 0: y=0,1 lit; col 1: y=7 lit
  const ev = b.publishFrame();
  assert.deepEqual([ev.data.on, ev.data.width, ev.data.height, ev.data.format], [true, 128, 64, 'mono1-msb-rows']);
  assert.equal(b.state().contrast, 0x24);
  assert.deepEqual([monoBitAt(ev.data, 0, 0), monoBitAt(ev.data, 0, 1), monoBitAt(ev.data, 0, 2), monoBitAt(ev.data, 1, 7)], [1, 1, 0, 1]);

  // 0xE2 soft reset resets registers (contrast -> 0x20, on -> false) while retaining RAM
  b.dcCmdOnly(0xe2, 0xc8);
  assert.deepEqual([b.state().on, b.state().contrast], [false, 0x20]);
  assert.equal(monoBitAt(b.state().frame, 0, 0), 1);
});

/* ---------------- 9. Barrel & Observation Contract Check ---------------- */
test('PHASE2_DISPLAYS exports all 12 new displays with valid JSON observations and checkParams bounds', async () => {
  assert.deepEqual(
    PHASE2_DISPLAYS.map((d) => d.type),
    ['st7796s', 'ili9225', 'ssd1327', 'ssd1327-spi', 'ssd1331', 'ssd1322', 'ch1115', 'ch1115-spi', 'uc8151', 'jd79667', 'st7920', 'uc1701'],
  );
  assert.deepEqual(
    [st7796s, ili9225, ssd1327, ssd1327Spi, ssd1331, ssd1322, ch1115, ch1115Spi, uc8151, jd79667, st7920, uc1701],
    PHASE2_DISPLAYS,
  );
  for (const def of PHASE2_DISPLAYS) {
    const pins = Object.fromEntries(def.pins.map((p) => [p, p.toUpperCase()]));
    const b = await bench({ type: def.type, pins });
    const state = b.state();
    assert.deepEqual(JSON.parse(JSON.stringify(state)), state, `${def.type} state must be JSON serializable`);
    const declared = def.observations.map((o) => o.path);
    for (const key of Object.keys(state)) {
      assert.ok(declared.includes(key), `${def.type}: state key "${key}" missing from observations`);
    }
    for (const { path, type } of def.observations) {
      const val = path.split('.').reduce((s, k) => s?.[k], state);
      assert.equal(Array.isArray(val) ? 'array' : typeof val, type, `${def.type}.${path}`);
    }
    assert.ok(['rgb565be', 'mono1-msb-rows'].includes(state.frame.format), `${def.type} frame format`);
    assert.ok(state.frame.sha256.length === 64, `${def.type} sha256`);
    // Snapshot immutability: mutating returned frame must not poison cached frame
    const originalSha = state.frame.sha256;
    state.frame.data = 'corrupt';
    state.frame.sha256 = 'corrupt';
    assert.equal(b.state().frame.sha256, originalSha, `${def.type} frame snapshot isolated`);
  }
  // Parameter overflow checks
  await assert.rejects(loadCircuit({ devices: [{ id: 'a', type: 'ili9225', pins: { mosi: 'M', sck: 'S', dc: 'D' }, xOffset: 1 }] }), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(loadCircuit({ devices: [{ id: 'a', type: 'ssd1322', pins: { mosi: 'M', sck: 'S', dc: 'D' }, colOffset: 60 }] }), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(loadCircuit({ devices: [{ id: 'a', type: 'ch1115', pins: { sda: 'A', scl: 'B' }, xOffset: 10 }] }), { code: 'SIM_CIRCUIT_INVALID' });
});
