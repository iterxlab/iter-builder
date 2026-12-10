/**
 * [INPUT]: 依赖 src/sim/devices/index.mjs、src/sim/world/{circuit,port,world}.mjs；不需要工具链与网络。
 * [OUTPUT]: 离线回归：4 份彩屏驱动（dcs: st7789/ili9341/gc9a01/st7796s、ili9486、ili9225、oled-ext: ssd1331）的 framePublisher 帧事件 bgr 标志透出与仅切 BGR 位触发新帧发布；
 *           PCA9685A 芯片别名注册；ADXL345（I2C / SPI）可选中断引脚 int / int2 路由与极性反转。
 * [POS]: test/ 下的彩屏 BGR 透出与器件小缺口闭环回归套件。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeDevices } from '../src/sim/devices/index.mjs';
import { loadCircuit } from '../src/sim/world/circuit.mjs';
import { McuPort } from '../src/sim/world/port.mjs';
import { createWorld } from '../src/sim/world/world.mjs';

const CAPS = ['gpio-out', 'gpio-in', 'edges', 'i2c', 'spi'];

async function spiDisplayBench(device) {
  let t = 0;
  const hw = {
    nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {},
    boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0,
  };
  const port = new McuPort({ engine: 'fake', caps: CAPS, resolve: (n) => n, hw, buses: { i2c: 1, spi: 1 } });
  port.powered = true;
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'd', ...device }] }), port, onEvent: (e) => events.push(e) });
  const spi = port.spiBus('SCK', 'MOSI');
  const pin = (name, level) => port.driver(name, level, null);
  const dcCmd = (op, ...data) => {
    pin('DC', 0);
    spi.transfer(op);
    if (data.length) {
      pin('DC', 1);
      for (const b of data) spi.transfer(b);
    }
  };
  const dcCmdOnly = (...bytes) => { pin('DC', 0); for (const b of bytes) spi.transfer(b); };
  const dcData = (...bytes) => { pin('DC', 1); for (const b of bytes) spi.transfer(b); };
  const publishAll = () => {
    w.finish();
    return events.filter((e) => e.device === 'd' && e.kind === 'frame');
  };
  return { port, pin, dcCmd, dcCmdOnly, dcData, publishAll, state: () => w.report().d.state };
}

test('dcs displays (st7789, ili9341, gc9a01, st7796s) emit bgr flag in frame events and republish on BGR-only toggle', async () => {
  for (const type of ['st7789', 'ili9341', 'gc9a01', 'st7796s']) {
    const s = await spiDisplayBench({ type, pins: { mosi: 'MOSI', sck: 'SCK', dc: 'DC', cs: 'CS', rst: 'RST' } });
    s.pin('RST', 1);
    s.pin('CS', 0);
    s.dcCmd(0x11); // SLPOUT
    s.dcCmd(0x29); // DISPON
    s.dcCmd(0x3a, 0x55); // RGB565
    s.dcCmd(0x36, 0x00); // MADCTL RGB (BGR=0)
    s.dcCmd(0x2a, 0, 0, 0, 0);
    s.dcCmd(0x2b, 0, 0, 0, 0);
    s.dcCmd(0x2c, 0xf8, 0x00);
    const f1 = s.publishAll();
    assert.equal(f1.length, 1, `${type}: initial frame emitted`);
    assert.equal(f1[0].data.bgr, false, `${type}: MADCTL=0x00 must emit bgr=false`);

    // Toggle only MADCTL.BGR (bit 3 = 0x08) without touching pixel RAM -> must emit new frame with bgr=true
    s.dcCmd(0x36, 0x08);
    const f2 = s.publishAll();
    assert.equal(f2.length, 2, `${type}: BGR-only change must publish a new frame event`);
    assert.equal(f2[1].data.bgr, true, `${type}: MADCTL=0x08 must emit bgr=true`);
    assert.equal(f2[1].data.sha256, f1[0].data.sha256, `${type}: pixel bytes unchanged while bgr toggled`);
  }
});

test('ili9486 emits bgr flag in frame events and republishes on MADCTL.BGR toggle', async () => {
  const s = await spiDisplayBench({ type: 'ili9486', pins: { mosi: 'MOSI', sck: 'SCK', dc: 'DC', cs: 'CS', rst: 'RST' } });
  s.pin('RST', 1);
  s.pin('CS', 0);
  s.dcCmd(0x11);
  s.dcCmd(0x29);
  s.dcCmd(0x3a, 0x55);
  s.dcCmd(0x36, 0x00);
  s.dcCmd(0x2a, 0, 0, 0, 0);
  s.dcCmd(0x2b, 0, 0, 0, 0);
  s.dcCmd(0x2c, 0xf8, 0x00);
  const f1 = s.publishAll();
  assert.equal(f1.length, 1);
  assert.equal(f1[0].data.bgr, false);

  s.dcCmd(0x36, 0x48); // MX + BGR
  const f2 = s.publishAll();
  assert.equal(f2.length, 2);
  assert.equal(f2[1].data.bgr, true);
});

test('ili9225 emits bgr flag from ENTRY_MODE bit12 (0x1000) and republishes on BGR toggle', async () => {
  const s = await spiDisplayBench({ type: 'ili9225', pins: { mosi: 'MOSI', sck: 'SCK', dc: 'DC', cs: 'CS', rst: 'RST' } });
  s.pin('RST', 1);
  s.pin('CS', 0);
  const writeReg16 = (reg, val) => { s.dcCmdOnly(0x00, reg); s.dcData(val >> 8, val & 0xff); };
  writeReg16(0x03, 0x0030); // BGR=0
  writeReg16(0x07, 0x1017); // Display ON
  writeReg16(0x37, 0); writeReg16(0x36, 1); writeReg16(0x39, 0); writeReg16(0x38, 0);
  writeReg16(0x20, 0); writeReg16(0x21, 0);
  s.dcCmd(0x22, 0xf8, 0x00);
  const f1 = s.publishAll();
  assert.equal(f1.length, 1);
  assert.equal(f1[0].data.bgr, false);

  writeReg16(0x03, 0x1030); // BGR=1
  const f2 = s.publishAll();
  assert.equal(f2.length, 2);
  assert.equal(f2[1].data.bgr, true);
});

test('ssd1331 emits bgr flag from remap bit2 (0x04) and ssd1322 grayscale does not emit bgr', async () => {
  const color = await spiDisplayBench({ type: 'ssd1331', pins: { mosi: 'MOSI', sck: 'SCK', dc: 'DC', cs: 'CS', rst: 'RST' } });
  color.pin('RST', 1);
  color.pin('CS', 0);
  color.dcCmdOnly(0xa0, 0x72, 0x15, 0, 0, 0x75, 0, 0, 0xaf); // bit2=0 -> RGB
  color.dcData(0xf8, 0x00);
  const f1 = color.publishAll();
  assert.equal(f1.length, 1);
  assert.equal(f1[0].data.bgr, false);

  color.dcCmdOnly(0xa0, 0x76); // bit2=1 -> BGR
  const f2 = color.publishAll();
  assert.equal(f2.length, 2);
  assert.equal(f2[1].data.bgr, true);

  const gray = await spiDisplayBench({ type: 'ssd1322', pins: { mosi: 'MOSI', sck: 'SCK', dc: 'DC', cs: 'CS' } });
  gray.pin('CS', 0);
  gray.dcCmd(0xfd, 0x12);
  gray.dcCmd(0xaf);
  const gf = gray.publishAll();
  assert.equal(gf.length, 1);
  assert.equal('bgr' in gf[0].data, false, 'grayscale ssd1322 must not emit bgr');
});

test('pca9685 registers PCA9685A chip alias and loads in circuit', async () => {
  const pca = describeDevices().find((d) => d.type === 'pca9685');
  assert.ok(pca, 'pca9685 registered');
  assert.ok(pca.chips.includes('PCA9685A'), `PCA9685A missing from pca9685.chips: ${JSON.stringify(pca.chips)}`);
  const circuit = await loadCircuit({ devices: [{ id: 'pwm', type: 'pca9685', pins: { sda: 'SDA', scl: 'SCL' } }] });
  assert.equal(circuit.devices.length, 1);
});

test('adxl345 (I2C and SPI) drives optional int / int2 pins according to INT_ENABLE, INT_MAP, and DATA_FORMAT.INT_INVERT', async () => {
  let t = 0;
  const hw = {
    nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {},
    boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0,
  };
  const port = new McuPort({ engine: 'fake', caps: CAPS, resolve: (n) => n, hw, buses: { i2c: 1, spi: 1 } });
  port.powered = true;
  const w = createWorld({
    circuit: await loadCircuit({
      devices: [
        { id: 'acc_i2c', type: 'adxl345', pins: { sda: 'SDA', scl: 'SCL', int: 'I2C_INT1', int2: 'I2C_INT2' } },
        { id: 'acc_spi', type: 'adxl345-spi', pins: { mosi: 'M', sck: 'S', cs: 'C', miso: 'I', int: 'SPI_INT1', int2: 'SPI_INT2' } },
      ],
    }),
    port,
    onEvent: () => {},
  });
  const i2c = port.i2c[0];
  const spi = port.spiBus('S', 'M');
  const select = (on) => port.driver('C', on ? 0 : 1, null);
  select(false);
  const i2cWrite = (reg, val) => { i2c.start(); i2c.connect(0x53, true); i2c.write(reg); i2c.write(val); i2c.stop(); };
  const i2cRead = (reg, n) => {
    i2c.start(); i2c.connect(0x53, true); i2c.write(reg); i2c.start(); i2c.connect(0x53, false);
    const out = Array.from({ length: n }, (_, i) => i2c.read(i < n - 1)); i2c.stop(); return out;
  };
  const spiTxn = (bytes) => { select(true); const back = bytes.map((b) => spi.transfer(b, { mode: 3, duplex: true })); select(false); return back; };
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };

  // Reset state: INT_ENABLE=0, INT_INVERT=0 (active-high) -> both pins idle LOW (0)
  assert.equal(port.level('I2C_INT1'), 0);
  assert.equal(port.level('I2C_INT2'), 0);
  assert.equal(port.level('SPI_INT1'), 0);
  assert.equal(port.level('SPI_INT2'), 0);

  // Enable DATA_READY interrupt (bit 7 = 0x80) mapped to INT1 (INT_MAP=0x00), start measuring (POWER_CTL=0x08)
  i2cWrite(0x2e, 0x80);
  i2cWrite(0x2f, 0x00);
  i2cWrite(0x2d, 0x08);
  spiTxn([0x2e, 0x80]);
  spiTxn([0x2f, 0x00]);
  spiTxn([0x2d, 0x08]);

  advance(11_100); // first sample ready (10ms + 1.1ms at default 100 Hz)
  assert.equal(port.level('I2C_INT1'), 1, 'I2C INT1 asserts high on DATA_READY');
  assert.equal(port.level('I2C_INT2'), 0, 'I2C INT2 stays low');
  assert.equal(port.level('SPI_INT1'), 1, 'SPI INT1 asserts high on DATA_READY');
  assert.equal(port.level('SPI_INT2'), 0, 'SPI INT2 stays low');

  // Route DATA_READY to INT2 via INT_MAP=0x80
  i2cWrite(0x2f, 0x80);
  spiTxn([0x2f, 0x80]);
  assert.equal(port.level('I2C_INT1'), 0);
  assert.equal(port.level('I2C_INT2'), 1);
  assert.equal(port.level('SPI_INT1'), 0);
  assert.equal(port.level('SPI_INT2'), 1);

  // Enable INT_INVERT (DATA_FORMAT bit 5 = 0x20, active-low)
  i2cWrite(0x31, 0x20);
  spiTxn([0x31, 0x20]);
  assert.equal(port.level('I2C_INT1'), 1, 'active-low inactive INT1 drives high');
  assert.equal(port.level('I2C_INT2'), 0, 'active-low active INT2 drives low');
  assert.equal(port.level('SPI_INT1'), 1);
  assert.equal(port.level('SPI_INT2'), 0);

  // Reading data registers clears DATA_READY -> INT2 returns to inactive high (active-low mode)
  i2cRead(0x32, 6);
  spiTxn([0x80 | 0x40 | 0x32, 0, 0, 0, 0, 0, 0]);
  assert.equal(port.level('I2C_INT2'), 1, 'I2C INT2 cleared after data read');
  assert.equal(port.level('SPI_INT2'), 1, 'SPI INT2 cleared after data read');
  assert.equal(w.report().acc_i2c.state.unmodeled, 0);
  assert.equal(w.report().acc_spi.state.unmodeled, 0);
});
