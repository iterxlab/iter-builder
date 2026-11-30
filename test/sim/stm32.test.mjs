/**
 * [INPUT]: 依赖 src/index 的 simulate/build/createContext，test/sim/sketches 下的 STM32 固件；联网安装平台与库（首次）。
 * [OUTPUT]: STM32 端到端证据：真实核心库编译的固件跑在 Renode 芯片模型上，外设世界得到的数据与固件意图一致；bluepill（F103）全部外设用例，blackpill（F411）只留 GPIO/PWM/ADC/I2C、SPI + I2C 屏、HAL UART DMA 三块。
 * [POS]: test/sim 的 STM32 回归；设置 ITERB_E2E=1（npm run test:sim）才运行。设置 ITERB_STM32_PRODUCT=<CubeMX 工程目录> 再多跑一条真实产品固件。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, createContext, simulate } from '../../src/index.mjs';
import { ensureRenode } from '../../src/sim/engines/renode.mjs';
import { probeClocks } from '../../src/sim/engines/renode/session.mjs';
import { STM32_SERIES } from '../../src/sim/engines/renode/stm32.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const enabled = process.env.ITERB_E2E === '1';
const product = process.env.ITERB_STM32_PRODUCT;
const LIBS = ['Adafruit NeoPixel', 'Adafruit SSD1306', 'Servo', 'Adafruit VC0706 Serial Camera Library', 'DHT sensor library', 'Adafruit Unified Sensor'];
const BOARDS = ['blackpill', 'bluepill'];
/* bluepill（F103）每项都跑；blackpill（F411）只留三块：GPIO/PWM/ADC/I2C 应答与地址 NACK、SPI 屏 + I2C 屏、HAL UART 的 DMA 收发（F4 I2C 改址另在 tof.firmware.test.mjs）。
 * 数据字节 NACK 与 Sensirion/Adafruit 库、NeoPixel/Servo/tone、DHT22/HC-SR04、第二路 UART 的 VC0706、断电冷启动只在 bluepill 上跑 */
const f1Only = (board) => board === 'bluepill';

const sketch = (name) => path.join(HERE, 'sketches', name);

async function run(name, fqbn, circuit, duration) {
  const ctx = await createContext({ quiet: true });
  return simulate(ctx, { sketch: sketch(name), fqbn, duration, circuit });
}

test.before(() => {
  if (!enabled) return;
  const bin = path.join(HERE, '..', '..', 'bin', 'iterb.mjs');
  for (const lib of LIBS) execFileSync(process.execPath, [bin, 'lib', 'install', lib], { stdio: 'ignore' });
});

for (const board of BOARDS) {
  test(`${board}: serial, INPUT_PULLUP button, PWM, ADC scale, I2C ACK and NACK, millis`, { skip: !enabled }, async () => {
    const r = await run('stm32_periph', board, {
      devices: [
        { id: 'btn', type: 'button', pins: { pin: 'PB0' } },
        { id: 'led', type: 'led', pins: { pin: 'PC13' } },
        { id: 'tick', type: 'led', pins: { pin: 'PC14' } },
        { id: 'pwm', type: 'led', pins: { pin: 'PA0' } },
        { id: 'pot', type: 'analog', pins: { pin: 'PA1' }, volts: 1.65 },
        { id: 'imu', type: 'i2c-regs', pins: { sda: 'PB7', scl: 'PB6' }, address: '0x68', registers: { '0x75': '0x71' } },
      ],
      stimuli: [{ at: '500ms', device: 'btn', action: 'hold', ms: 100 }, { at: '700ms', device: 'pot', action: 'set', volts: 3.3 }],
      expect: [
        { at: '400ms', device: 'led', path: 'on', equals: false },
        { at: '550ms', device: 'led', path: 'on', equals: true },
        { at: '650ms', device: 'led', path: 'on', equals: false },
        { device: 'pwm', path: 'dutyPct', near: [25, 1] },
        { device: 'pwm', path: 'frequencyHz', near: [1000, 10] },
        { device: 'tick', path: 'frequencyHz', near: [10, 1] },
      ],
    }, '1s');
    assert.match(r.serial, /boot\r\nack68=0\r\nwho=71\r\nack20=2\r\nready/);
    const adc = [...r.serial.matchAll(/adc=(\d+)/g)].map((m) => Number(m[1]));
    assert.ok(Math.abs(adc[0] - 512) <= 2, `default analogRead is 10-bit: ${adc}`);
    assert.ok(adc.at(-1) >= 1021, `a new voltage reaches the firmware: ${adc}`);
    assert.equal(r.devices.btn.state.presses, 1);
    assert.ok(r.clocks.coreHz > 60_000_000, `clock read from the firmware: ${r.clocks.coreHz}`);
  });

  /* 设备模型的 NACK 经桥里的 I2C 控制器（IterbStm32I2c）置 AF：STM32duino twi 把写事务里的 AF 报成 I2C_NACK_DATA，endTransmission 返回 3；
     官方 Sensirion SCD4x 1.1.0 与 Adafruit SHT4x 1.0.5 照常读数（NACK 放在最后，见夹具注释） */
  if (f1Only(board)) test(`${board}: a NACKed data byte reaches the firmware; Sensirion SCD4x and Adafruit SHT4x read values`, { skip: !enabled }, async () => {
    const ctx = await createContext({ quiet: true });
    const r = await simulate(ctx, {
      sketch: sketch('stm32_i2c_nack'), fqbn: board, duration: '7s', until: 'done',
      lockedLibraries: ['Sensirion I2C SCD4x@1.1.0', 'Sensirion Core@0.7.3', 'Adafruit SHT4x Library@1.0.5', 'Adafruit BusIO@1.17.4', 'Adafruit Unified Sensor@1.1.15'],
      circuit: { devices: [
        { id: 'co2', type: 'scd41', pins: { sda: 'PB7', scl: 'PB6' }, co2: 900, temperature: 22, humidity: 40, selfHeating: 4 },
        { id: 'th', type: 'sht4x', pins: { sda: 'PB7', scl: 'PB6' }, temperature: 21.5, humidity: 45 },
      ] },
    });
    assert.match(r.serial, /start=0\r\nsht=1\r\n/, r.serial);
    const sht = /sht t=([-\d.]+) h=([-\d.]+)/.exec(r.serial);
    assert.ok(sht && Math.abs(Number(sht[1]) - 21.5) < 0.01 && Math.abs(Number(sht[2]) - 45) < 0.01, r.serial);
    assert.match(r.serial, /ready=0 1\r\nread=0 co2=900 t=22\.00 h=40\.00\r\nnack=3\r\ndone/, r.serial);
    assert.deepEqual(r.devices.co2.state.rejected, 1, 'only the set_temperature_offset sent during periodic measurement');
  });

  if (f1Only(board)) test(`${board}: Adafruit NeoPixel pixels, Servo angle and tone() are decoded from pin edges`, { skip: !enabled }, async () => {
    const r = await run('stm32_libs', board, {
      devices: [
        { id: 'strip', type: 'ws2812', pins: { din: 'PB1' }, count: 3 },
        { id: 'arm', type: 'servo', pins: { signal: 'PA8' } },
        { id: 'spk', type: 'speaker', pins: { pin: 'PB9' } },
      ],
    }, '300ms');
    assert.deepEqual(r.devices.strip.state.pixels, [[255, 0, 0], [0, 128, 0], [1, 2, 3]]);
    assert.equal(r.devices.strip.state.errors, 0);
    assert.ok(Math.abs(r.devices.arm.state.angle - 90) <= 2, `servo ${JSON.stringify(r.devices.arm.state)}`);
    assert.ok(Math.abs(r.devices.spk.state.frequencyHz - 1000) <= 20, `tone ${JSON.stringify(r.devices.spk.state)}`);
  });

  test(`${board}: ST7789 over SPI and Adafruit SSD1306 over I2C draw full frames`, { skip: !enabled }, async () => {
    const r = await run('stm32_display', board, {
      devices: [
        { id: 'tft', type: 'st7789', pins: { mosi: 'PA7', sck: 'PA5', cs: 'PA4', dc: 'PB0', rst: 'PB1' } },
        { id: 'oled', type: 'ssd1306', pins: { sda: 'PB7', scl: 'PB6' } },
      ],
    }, '3s');
    assert.match(r.serial, /tft-ok/);
    assert.match(r.serial, /oled-ok/);
    const px = Buffer.from(r.devices.tft.state.frame.data, 'base64');
    assert.equal(px.readUInt16BE(0), 0xf800, 'tft background is red');
    assert.equal(px.readUInt16BE((20 * 240 + 10) * 2), 0xffff, 'tft pixel (10,20) is white');
    const bits = Buffer.from(r.devices.oled.state.frame.data, 'base64');
    for (let y = 0; y < 4; y++) assert.equal(bits[y * 16], 0xf0, `oled row ${y}`);
  });

  if (f1Only(board)) test(`${board}: DHT22 one-wire timing and HC-SR04 pulseIn`, { skip: !enabled }, async () => {
    const r = await run('stm32_sensors', board, {
      devices: [
        { id: 'air', type: 'dht', pins: { data: 'PB3' }, temperature: -12.3, humidity: 45.6 },
        { id: 'sonar', type: 'hcsr04', pins: { trig: 'PB4', echo: 'PB5' }, cm: 50 },
      ],
    }, '3s');
    assert.match(r.serial, /t=-12\.3 h=45\.6/);
    const us = Number(/us=(\d+)/.exec(r.serial)?.[1]);
    assert.ok(Math.abs(us - 2900) < 60, `echo ${us}`);
  });

  if (f1Only(board)) test(`${board}: VC0706 camera on the second hardware UART`, { skip: !enabled }, async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 1, 2, 3, 4, 5, 6, 0xff, 0xd9]);
    const r = await run('stm32_uart', board, {
      devices: [{ id: 'cam', type: 'vc0706', pins: { tx: 'PA2', rx: 'PA3' } }],
      stimuli: [{ at: 0, device: 'cam', action: 'frame', data: jpeg.toString('base64') }],
    }, '1500ms');
    assert.match(r.serial, /len=10/);
    assert.match(r.serial, /head=FF,D8/);
    assert.equal(r.devices.cam.state.captures, 1);
  });

  test(`${board}: HAL UART with idle-line DMA receive and DMA transmit chained from the interrupt`, { skip: !enabled }, async () => {
    const r = await run('stm32_uart_dma', board, {
      stimuli: [{ at: '100ms', console: 'first\n' }, { at: '200ms', console: 'second-longer\n' }, { at: '300ms', console: 'x\n' }],
    }, '400ms');
    assert.equal(r.serial, 'ready\r\necho:first\necho:second-longer\necho:x\n');
  });

  if (f1Only(board)) test(`${board}: power cycle is a cold boot and external devices keep their state`, { skip: !enabled }, async () => {
    const r = await run('stm32_periph', board, {
      devices: [
        { id: 'tick', type: 'led', pins: { pin: 'PC14' } },
        { id: 'kept', type: 'i2c-regs', pins: { sda: 'PB7', scl: 'PB6' }, address: '0x68', power: 'external', registers: { '0x75': '0x71' } },
      ],
      stimuli: [{ at: '300ms', power: false }, { at: '400ms', power: true }],
    }, '800ms');
    assert.equal(r.serial.match(/ready/g)?.length, 2, r.serial);
    assert.equal(r.devices.kept.powered, true);
    assert.ok(r.devices.tick.state.transitions > 8);
  });
}

test('Nucleo-F401RE: the circuit can use board pin names (D13, A0), same sketch as the UNO', { skip: !enabled }, async () => {
  const r = await run('gpio', 'nucleo-f401re', {
    devices: [
      { id: 'btn', type: 'button', pins: { pin: 'D2' } },
      { id: 'led', type: 'led', pins: { pin: 'D13' } },
      { id: 'pwm', type: 'led', pins: { pin: 'D9' } },
      { id: 'pot', type: 'analog', pins: { pin: 'A0' }, volts: 2.5 },
    ],
    stimuli: [{ at: '100ms', device: 'btn', action: 'hold', ms: 100 }],
    expect: [
      { at: '50ms', device: 'led', path: 'on', equals: false },
      { at: '150ms', device: 'led', path: 'on', equals: true },
      { at: '250ms', device: 'led', path: 'on', equals: false },
      { device: 'pwm', path: 'dutyPct', near: [25, 1] },
    ],
  }, '400ms');
  assert.match(r.serial, /A0=77[0-9]/);
});

/* 芯片没有的引脚（PZ3）在固件运行前以 SIM_PIN_UNKNOWN 失败只取决于系列表的端口（series.ports）：离线断言在 stm32-data.test.mjs */

test('a broken platform fails fast with the Renode error, and leaves no process behind', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const { dir, exe } = await ensureRenode(ctx);
  const broken = { ...STM32_SERIES.f1, extra: 'bad: Miscellaneous.NotAThing @ sysbus 0x40030000\n' };
  const t0 = performance.now();
  await assert.rejects(probeClocks({ exe, renodeDir: dir, series: broken, elf: '/nonexistent.elf' }), (e) => {
    assert.equal(e.code, 'SIM_BRIDGE_FAILED');
    assert.match(e.details.log, /NotAThing/);
    return true;
  });
  assert.ok(performance.now() - t0 < 30_000, 'no connect timeout wait');
});

test('CMake fixture: managed toolchain, --define, chip from --chip, register-level firmware runs', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const fixture = path.join(HERE, 'fixtures', 'cmake_f103');
  const r = await simulate(ctx, {
    sketch: fixture, chip: 'STM32F103C8', defines: ['GREETING=hello-cmake'], duration: '100ms',
    circuit: { devices: [{ id: 'led', type: 'led', pins: { pin: 'PC13' } }] },
  });
  assert.match(r.serial, /hello-cmake\r\n/);
  assert.equal(r.clocks.coreHz, 8_000_000);
  assert.ok(r.devices.led.state.transitions > 10, JSON.stringify(r.devices.led.state));
  await assert.rejects(simulate(ctx, { sketch: fixture, defines: ['GREETING=x'], duration: '10ms' }), /does not say which chip/);
  await assert.rejects(simulate(ctx, { sketch: fixture, chip: 'STM32H743', defines: ['GREETING=x'], duration: '10ms' }), /no simulator for STM32H743/);
});

test('a CMake project builds without -b, and -b is refused rather than ignored', { skip: !enabled || !product }, async () => {
  const ctx = await createContext({ quiet: true });
  const r = await build(ctx, { sketch: product });
  assert.equal(r.kind, 'cmake');
  assert.match(r.chip, /^STM32F4/);
  assert.ok(r.artifacts.some((a) => a.name.endsWith('.elf')));
  await assert.rejects(build(ctx, { sketch: product, fqbn: 'uno' }), /CMake project/);
});

test('product firmware: FreeRTOS boots, DMA + idle-line UART answers several commands', { skip: !enabled || !product }, async () => {
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, {
    sketch: product, duration: '3s',
    circuit: { stimuli: [{ at: '1500ms', console: '/ping\n' }, { at: '2000ms', console: '/status\n' }, { at: '2500ms', console: '/ping\n' }] },
  });
  assert.equal(r.clocks.coreHz, 168_000_000);
  assert.match(r.serial, /\[CNC ready\]/);
  assert.equal(r.serial.match(/\[ok\] pong/g)?.length, 2, r.serial);
  assert.match(r.serial, /\[status\] x0\.0000 y0\.0000 z0\.0000 state=idle/);
});
