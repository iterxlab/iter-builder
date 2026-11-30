/**
 * [INPUT]: 依赖 src/index 的 simulate/prepareSimulation/createContext，./follow 的 followFirmware（墙钟引擎跟随固件进度注入），test/sim/sketches 下的真实固件，联网安装平台与库（首次）。
 * [OUTPUT]: 端到端证据：真实库编译的固件跑在真实引擎上，ESP32-S3/C3 全局构造函数里（调度器启动前）的引脚读取拿到主机回复、固件进 setup()，卡在构造函数里时 boot.setup false + boot 警告；外设世界得到的数据与固件意图一致（含 spi-monitor 在 UNO 与 ESP32-C3/S3/经典上按 CS 归属事务、模式与 MISO 应答）；ESP32-S3 联网固件经虚拟局域网校时（NTP）、按域名取 HTTP、HTTPS 如实被拒，ESP32-C3 上 PubSubClient 连 IP:1883 记成带协议的 unanswered（虚拟局域网没有 broker）、发往无人端口的 UDP answered false，SSID 不匹配时结果给出固件尝试的凭据与原因码；WiFiManager 用预置进 NVS 的凭据连网（凭据来源 stored），没预置时开配网热点；ESP32-C3 与 Pico（RP2040，BKPT 通道）上 Adafruit GFX 与 U8g2 的屏上文字（文字接管家族无关，ESP 族只跑 C3）、Pico 上 pico-sdk panic 的消息（warnings driver panic）、Pico 上 I2C 扫描的零长度写（引脚级解码）（坐标、字号、归属的屏，与像素互相印证）；ESP32-C3/S3 上 I2C 事务按总线时钟占用固件时间（主机往返不计入，应答与读回照旧来自设备）；ESP32-C3 上低有效蜂鸣器的开机毛刺不与第一次报警凑成周期（稳态拉低 = 响，节奏重复后才报 25 %/0.5 Hz）；
 *           ESP32-S3 上 TFT_eSPI 的屏上文字（print/drawString/drawNumber，坐标、字号、基准、颜色，sprite 如实报看不见）；
 *           ESP32-C3/S3 上硬件随机数由运行种子决定（同一种子串口与时间线逐字节相同、每个数等于独立 SplitMix64 参考实现的期望值，换种子不同，不给种子用默认值，关电再开电后序列不同而整次运行可复现；
 *           全局构造函数、定时器中断、两个任务 / 两个核同时取数都覆盖），经典 ESP32（QEMU）上序列同样由种子决定；
 *           ESP32-S3 上 Adafruit GFX + ESP32Servo 3.2.1 卡在 attach（库自身越界读 timerCount[-1]），cpu 采样把各核 PC 与热点指到 ESP32PWM::checkFrequencyForSideEffects；
 *           ESP32-S3 上先读引脚再 attach 舵机照常返回（替身排在 sketch 之前链接，那个越界读碰到的是设备构建里的同一个变量）；
 *           ESP32-C3 上 Serial.begin() 之前的主机调用不替 sketch 安装 UART0 驱动（回复照样拿到，之后崩溃的 panic 文字只出现一次）；
 *           ESP32-S3 全局构造函数里用 float 照常进 setup()（esp-emu 1.1.0 起 CPENABLE 复位与硅片相同；C3 软浮点没有这条路径，不跑）；C3 中断看门狗 panic 的 PC 落在空转函数里（不再是 0）；
 *           全局构造函数里 attachInterrupt：S3 装不上（实物同样）、warnings 有 gpio-isr、setup() 里的照常，C3 两处都工作；
 *           ESP32-C3 无头 esp-emu 开着 cpu 采样时运行中照样约每秒一个 simtime（循环让出事件循环），宿主 signal 在运行中途就能停下它；esp-emu 自己的日志不进 stdout（--json 一个信封），--verbose 时是 stderr 的 verbose 事件。
 *           经典 ESP32（QEMU 墙钟）的 BLE 用例跟着手机的连接、写入、订阅与两个通知结束，不写固定时长。
 * [POS]: test/sim 的固件级回归；设置 ITERB_E2E=1（npm run test:sim）才运行，普通 npm test 跳过。只取决于能力表的判定（经典 ESP32 接 wifi-ap）离线在 capabilities.test.mjs；UNO 同刻上电冷启动在 invariants-power-clock.firmware.test.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, prepareSimulation, simulate } from '../../src/index.mjs';
import { elfFunctions } from '../../src/sim/esp/link-audit.mjs';
import { adcReadingOk, adcSpecText } from './esp-adc-spec.mjs';
import { followFirmware } from './follow.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const enabled = process.env.ITERB_E2E === '1';
const LIBS = ['Adafruit NeoPixel', 'Adafruit SSD1306', 'Servo', 'Adafruit ST7735 and ST7789 Library', 'LedControl', 'LiquidCrystal', 'LiquidCrystal I2C', 'Adafruit VC0706 Serial Camera Library', 'DHT sensor library', 'FastLED@3.10.8', 'MD_MAX72XX', 'TFT_eSPI', 'U8g2', 'WiFiManager@2.0.17', 'ESP32Servo@3.2.1', 'PubSubClient@2.8.0'];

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

test('UNO: button through INPUT_PULLUP, hardware PWM duty, ADC reading', { skip: !enabled }, async () => {
  const r = await run('gpio', 'arduino:avr:uno', {
    devices: [
      { id: 'btn', type: 'button', pins: { pin: 'D2' } },
      { id: 'led', type: 'led', pins: { pin: 'D13' } },
      { id: 'pwm', type: 'led', pins: { pin: 'D9' } },
      { id: 'pot', type: 'analog', pins: { pin: 'A0' }, volts: 2.5 },
    ],
    stimuli: [{ at: '100ms', device: 'btn', action: 'hold', ms: 100 }],
    expect: [
      { at: '80ms', device: 'led', path: 'on', equals: false },
      { at: '150ms', device: 'led', path: 'on', equals: true },
      { at: '250ms', device: 'led', path: 'on', equals: false },
      { device: 'pwm', path: 'dutyPct', near: [25, 1] },
    ],
  }, '400ms');
  assert.match(r.serial, /A0=51[0-9]/);
  assert.equal(r.devices.btn.state.presses, 1);
});

/* 宿主合同（docs/HOST_CONTRACT.md）：时间窗断言、unsupported='report'、clock、firmware 指纹、level */
test('UNO: time-window checks, unsupported report, clock and firmware fingerprint', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, { sketch: sketch('gpio'), fqbn: 'arduino:avr:uno', duration: '400ms', unsupported: 'report', circuit: {
    devices: [
      { id: 'btn', type: 'button', pins: { pin: 'D2' } },
      { id: 'led', type: 'led', pins: { pin: 'D13' } },
      { id: 'pwm', type: 'led', pins: { pin: 'D9' } },
      { id: 'amp', type: 'i2s-amp', pins: { bclk: 'D3', ws: 'D4', din: 'D5' } },
    ],
    stimuli: [{ at: '100ms', device: 'btn', action: 'hold', ms: 100 }, { at: '300ms', device: 'amp', power: false }],
    /* 固件在 UNO 低熔丝 0xFF 的上电复位时间之后才开跑（16K CK + 14 CK + 65 ms = 66.025 ms，HOST_CONTRACT §4.1 boot.startup），窗口从 70 ms 起；PWM 占空比要三个上升沿（约 490 Hz，释放后约 4 ms）才成立，从 80 ms 起 */
    expect: [
      { device: 'led', path: 'on', from: '70ms', to: '95ms', mode: 'never', equals: true },
      { device: 'led', path: 'on', from: '105ms', to: '195ms', mode: 'always', equals: true },
      { device: 'led', path: 'on', from: 0, to: '400ms', mode: 'ever', equals: true },
      { device: 'pwm', path: 'dutyPct', from: '80ms', to: '300ms', every: '10ms', mode: 'always', near: [25, 1] },
      { device: 'amp', path: 'samples', min: 1 },
    ],
  } });
  const [never, always, ever, duty, amp] = r.checks;
  assert.deepEqual([never.ok, never.level], [true, 'device']);
  assert.ok(never.samples >= 26, `1 ms steps over 70..95 ms plus device events: ${never.samples}`);
  assert.deepEqual([always.ok, always.firstAt], [true, undefined]);
  assert.equal(ever.ok, true);
  assert.ok(ever.firstAt >= 100_000 && ever.firstAt <= 101_000, `first lit at ${ever.firstAt} us`);
  assert.equal(duty.ok, true);
  assert.ok(duty.samples >= 23, `10 ms steps over 80..300 ms: ${duty.samples}`);
  assert.deepEqual([amp.ok, amp.level, amp.code], [null, 'unverifiable', 'DEVICE_CAPABILITY_MISSING']);
  assert.deepEqual(r.unsupported.map((u) => [u.device, u.type, u.code]), [['amp', 'i2s-amp', 'DEVICE_CAPABILITY_MISSING']]);
  assert.deepEqual(Object.keys(r.devices), ['btn', 'led', 'pwm']);
  assert.deepEqual([r.devices.led.level, r.devices.led.via], ['device', undefined]);
  assert.deepEqual(r.clock, { controlled: true });
  assert.equal(r.firmware.fqbn, r.fqbn);
  assert.match(r.firmware.image.path, /\.hex$/);
  assert.match(r.firmware.elf.path, /\.elf$/);
  const { createHash } = await import('node:crypto'); const { readFileSync } = await import('node:fs');
  assert.equal(r.firmware.image.sha256, createHash('sha256').update(readFileSync(r.firmware.image.path)).digest('hex'));
});

test('UNO: the same circuit without report mode still fails on the capability gap', { skip: !enabled }, async () => {
  await assert.rejects(run('gpio', 'arduino:avr:uno', { devices: [{ id: 'amp', type: 'i2s-amp', pins: { bclk: 'D3', ws: 'D4', din: 'D5' } }] }, '50ms'),
    (e) => e.code === 'SIM_DEVICE_UNSUPPORTED' && e.details.gaps[0].needs === 'i2s');
});

test('UNO: a violated time window fails the run with the first violation', { skip: !enabled }, async () => {
  await assert.rejects(run('gpio', 'arduino:avr:uno', {
    devices: [{ id: 'btn', type: 'button', pins: { pin: 'D2' } }, { id: 'led', type: 'led', pins: { pin: 'D13' } }],
    /* 按键落在 66.025 ms 复位释放之后，固件才看得到 */
    stimuli: [{ at: '80ms', device: 'btn', action: 'hold', ms: 5 }],
    expect: [{ device: 'led', path: 'on', from: 0, to: '100ms', mode: 'never', equals: true }],
  }, '110ms'), (e) => e.code === 'SIM_EXPECTATION_FAILED' && /led\.on never in \[0, 100ms\] \(at 8\d{4} us\) = true/.test(e.message));
});

test('UNO: Adafruit NeoPixel pixels and Servo angle are decoded from pin edges', { skip: !enabled }, async () => {
  const r = await run('leds_servo', 'arduino:avr:uno', {
    devices: [
      { id: 'strip', type: 'ws2812', pins: { din: 'D6' }, count: 3 },
      { id: 'arm', type: 'servo', pins: { signal: 'D9' } },
    ],
  }, '300ms');
  assert.deepEqual(r.devices.strip.state.pixels, [[255, 0, 0], [0, 128, 0], [1, 2, 3]]);
  assert.equal(r.devices.strip.state.errors, 0);
  const { angle, pulseUs, periodUs } = r.devices.arm.state;
  assert.ok(Math.abs(angle - 90) <= 1, `angle ${angle} pulse ${pulseUs} period ${periodUs}`);
  assert.ok(Math.abs(periodUs - 20000) < 200);
});

/* ESP32Servo 3.x 在 ESP32-S3 上走 ESP-IDF 旧版 MCPWM：替身接管后舵机收到 50 Hz 脉冲，固件也不再卡在 attach、能走完 setup() */
test('ESP32-S3: ESP32Servo on MCPWM drives both servos and setup completes', { skip: !enabled }, async () => {
  const r = await run('esp_servo_mcpwm', 'esp32:esp32:esp32s3', {
    devices: [
      { id: 'pan', type: 'servo', pins: { signal: 'GPIO7' }, minUs: 500, maxUs: 2400 },
      { id: 'tilt', type: 'servo', pins: { signal: 'GPIO15' }, minUs: 500, maxUs: 2400 },
    ],
  }, '1s');
  assert.match(r.serial, /servo-ok/);
  /* 实际脉宽按库自己的量化：write(角度) → map 到 500..2400 µs → 10 位定时器的 tick（20000/1024 µs 一格，向下取整）→
   * 占空百分比交给 mcpwm_set_duty。90° = 1450 µs → 74 tick = 1445.3 µs；30° = 816 µs → 41 tick = 800.8 µs，与实物一致 */
  const tick = 20000 / 1024;
  for (const [id, ticks] of [['pan', 74], ['tilt', 41]]) {
    const { attached, angle, pulseUs, periodUs } = r.devices[id].state;
    assert.equal(attached, true, id);
    assert.ok(Math.abs(pulseUs - ticks * tick) < 1, `${id} pulse ${pulseUs} angle ${angle}`);
    assert.ok(Math.abs(angle - ((ticks * tick - 500) / 1900) * 180) < 0.2, `${id} angle ${angle}`);
    assert.ok(Math.abs(periodUs - 20000) < 200, `${id} period ${periodUs}`);
  }
});

/* 同一个越界读（见下一条）碰到的必须是设备构建里的那个变量：固件替身排在 sketch 之前链接，timerCount 前一个字是 sketch 自己的 pan，
 * 而不是替身的互斥量指针。替身夹在 sketch 与库之间时，attach 之前只要有过一次需要主机回复的调用（这里是 digitalRead），attach 就空转约 10 亿次、卡住；设备构建没有这个现象 */
test('ESP32-S3: ESP32Servo attaches after a pin read; its out-of-bounds read sees the sketch\'s own variable as in the device build, not a shim variable', { skip: !enabled }, async () => {
  const r = await run('esp_servo_read', 'esp32:esp32:esp32s3', {
    devices: [{ id: 'pan', type: 'servo', pins: { signal: 'GPIO7' }, minUs: 500, maxUs: 2400 }, { id: 'btn', type: 'button', pins: { pin: 'GPIO4' } }],
  }, '1s');
  assert.match(r.serial, /level=1\r?\n/);
  assert.match(r.serial, /servo-ok/, 'attach() returned');
  assert.equal(r.devices.pan.state.attached, true);
});

/* ESP32Servo 3.2.1 自身的越界读：MCPWM 路径把 timerNum 置 -1 后 checkFrequencyForSideEffects 仍以 timerCount[timerNum] 为循环上界。
 * 链进 Adafruit GFX（带进 SPI）时 timerCount 前一个字是全局 SPI 对象的 paramLock（构造时创建的互斥量指针，约 0x3fc9xxxx），循环约 10.7 亿次，
 * attach 卡住，实物同样如此（没有 GFX 时前一个字是小数或 0，循环几乎不跑）。cpu 采样必须把卡住的位置指到这两个函数上 */
test('ESP32-S3: cpu sampling shows ESP32Servo attach spinning in checkFrequencyForSideEffects when Adafruit GFX is linked', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, { sketch: sketch('esp_servo_gfx'), fqbn: 'esp32:esp32:esp32s3', duration: '1s', cpu: true, circuit: {
    devices: [{ id: 'pan', type: 'servo', pins: { signal: 'GPIO7' }, minUs: 500, maxUs: 2400 }],
  } });
  assert.equal(r.boot.setup, true);
  assert.match(r.serial, /a0/);
  assert.doesNotMatch(r.serial, /a1/);
  assert.equal(r.devices.pan.state.attached, false);
  const stuck = new Set(['_ZN8ESP32PWM28checkFrequencyForSideEffectsEd', '_ZN8ESP32PWM22timerAndIndexToChannelEii']);
  assert.equal(r.cpu.level, 'sampled');
  assert.ok(r.cpu.samples > 100, `samples ${r.cpu.samples}`);
  const core = r.cpu.harts.find((h) => stuck.has(h.function));
  assert.ok(core, `no core ended in ESP32PWM: ${JSON.stringify(r.cpu.harts)}`);
  const share = r.cpu.hot.filter((h) => h.hart === core.hart && stuck.has(h.function)).reduce((sum, h) => sum + h.share, 0);
  assert.ok(share > 0.95, `hot ${JSON.stringify(r.cpu.hot)}`);
  assert.equal(r.cpu.recent.find((x) => x.hart === core.hart).pcs.length, 16);
});

test('UNO: Adafruit SSD1306 over Wire produces the drawn pixels', { skip: !enabled }, async () => {
  const r = await run('oled_i2c', 'arduino:avr:uno', {
    devices: [
      { id: 'oled', type: 'ssd1306', pins: { sda: 'A4', scl: 'A5' } },
      { id: 'bus', type: 'i2c-monitor', pins: { sda: 'A4', scl: 'A5' } },
    ],
  }, '1s');
  assert.match(r.serial, /oled-ok/);
  const { on, frame } = r.devices.oled.state;
  assert.equal(on, true);
  const bits = Buffer.from(frame.data, 'base64');
  assert.equal(bits.length, 1024);
  for (let y = 0; y < 4; y++) assert.equal(bits[y * 16], 0xf0, `row ${y}`);
  assert.equal(bits[4 * 16], 0, 'row 4 stays dark');
  assert.equal(bits.reduce((n, b) => n + b.toString(2).split('1').length - 1, 0), 16);
  assert.ok(r.devices.bus.state.addresses['0x3c'].acked > 0);
});

test('UNO: power cycle is a cold boot; MCU-powered devices lose state, external ones keep it', { skip: !enabled }, async () => {
  const r = await run('power', 'arduino:avr:uno', {
    devices: [
      { id: 'led', type: 'led', pins: { pin: 'D13' } },
      { id: 'kept', type: 'i2c-regs', pins: { sda: 'A4', scl: 'A5' }, address: '0x50', power: 'external', registers: { '0x00': '0x11' } },
    ],
    stimuli: [{ at: '100ms', power: false }, { at: '200ms', power: true }],
    /* 每次上电都要过 66.025 ms 的复位时间（UNO 低熔丝 0xFF，HOST_CONTRACT §4.1 boot.startup）才进 setup()：首次约 66 ms、再上电约 266 ms 点亮 */
    expect: [
      { at: '80ms', device: 'led', path: 'on', equals: true },
      { at: '150ms', device: 'led', path: 'on', equals: false },
      { at: '300ms', device: 'led', path: 'on', equals: true },
    ],
  }, '400ms');
  assert.equal(r.serial.match(/boot=1/g)?.length, 2, r.serial);
  assert.equal(r.serial.includes('boot=2'), false, 'RAM must not survive a power cycle');
  assert.equal(r.devices.kept.powered, true);
});

/* 受控时钟上断电回调里立即上电、同一仿真时刻冷启动（HOST_CONTRACT §5.2 同刻追加）的固件证据在 invariants-power-clock.firmware.test.mjs 的 same instant 用例 */

/* i2c_regs 在 UNO 上的唯一一份证据（ACK / NACK、重复起始读、写入保留，三行按这个顺序打印） */
test('UNO: I2C ACK/NACK, repeated-start register read and write through i2c-regs', { skip: !enabled }, async () => {
  const r = await run('i2c_regs', 'arduino:avr:uno', {
    devices: [
      { id: 'imu', type: 'i2c-regs', pins: { sda: 'A4', scl: 'A5' }, address: '0x68', registers: { '0x75': '0x68', '0x76': '0x42' } },
      { id: 'bus', type: 'i2c-monitor', pins: { sda: 'A4', scl: 'A5' } },
    ],
  }, '100ms');
  assert.match(r.serial, /ack68=0\r?\nack20=2\r?\nwho=68 next=42/);
  assert.equal(r.devices.imu.state.registers[0x10], 0xab);
  assert.equal(r.devices.bus.state.addresses['0x20'].nacked, 1);
});

test('UNO: Adafruit ST7789 over hardware SPI fills RAM with the drawn colours', { skip: !enabled }, async () => {
  const r = await run('st7789_spi', 'arduino:avr:uno', {
    devices: [{ id: 'tft', type: 'st7789', pins: { mosi: 'D11', sck: 'D13', cs: 'D10', dc: 'D9', rst: 'D8' }, mount: 'flip-xy' }],
  }, '3s');
  assert.match(r.serial, /tft-ok/);
  const { frame, on, sleep, inverted } = r.devices.tft.state;
  assert.deepEqual({ on, sleep, inverted }, { on: true, sleep: false, inverted: true });
  const px = Buffer.from(frame.data, 'base64');
  assert.equal(px.readUInt16BE(0), 0xf800, 'background is red');
  assert.equal(px.readUInt16BE((20 * 240 + 10) * 2), 0xffff, 'pixel (10,20) is white');
});

test('UNO: LedControl through shiftOut drives two cascaded MAX7219', { skip: !enabled }, async () => {
  const r = await run('max7219_soft', 'arduino:avr:uno', {
    devices: [{ id: 'm', type: 'max7219', pins: { mosi: 'D11', sck: 'D13', cs: 'D10' }, count: 2 }],
  }, '200ms');
  const [a, b] = r.devices.m.state.modules;
  assert.deepEqual([a.shutdown, a.intensity, a.scanLimit], [false, 3, 7]);
  assert.deepEqual([b.shutdown, b.intensity, b.scanLimit], [false, 4, 7]);
  assert.equal(a.segments[0], 0b10101010);
  assert.equal(b.segments[7], 0b00001111);
  assert.equal(a.segments[7], 0);
});

test('UNO: spi-monitor attributes hardware SPI transactions by CS, with the MCU mode, wire bit order and a fixed MISO reply', { skip: !enabled }, async () => {
  const r = await run('spi_monitor', 'arduino:avr:uno', {
    devices: [
      { id: 'a', type: 'spi-monitor', pins: { mosi: 'D11', sck: 'D13', cs: 'D10', miso: 'D12' }, mode: 3, reply: '0x5a' },
      { id: 'b', type: 'spi-monitor', pins: { mosi: 'D11', sck: 'D13', cs: 'D7', miso: 'D12' }, mode: 3, reply: '0x12' },
    ],
    expect: [{ device: 'a', path: 'transactions', equals: 1 }, { device: 'b', path: 'last.mosi', equals: [0x80] }],
  }, '200ms');
  assert.match(r.serial, /id=5A/);
  assert.match(r.serial, /lsb=48/, 'the wire byte 0x12 arrives LSB first, so SPDR holds it bit-reversed');
  const { a, b } = r.devices;
  assert.deepEqual([a.level, b.level], ['interface', 'interface']);
  assert.deepEqual([a.state.last.mosi, a.state.last.miso, a.state.last.mode, a.state.last.modeOk], [[0x9f, 0x00], [0x5a, 0x5a], 3, true]);
  assert.deepEqual([b.state.last.mosi, b.state.last.miso, b.state.last.mode, b.state.last.modeOk], [[0x80], [0x12], 0, false]);
  assert.deepEqual([a.state.commands, b.state.commands, b.state.mode.mismatches], [{ '0x9f': 1 }, { '0x80': 1 }, 1]);
  assert.deepEqual(r.checks.map((c) => [c.ok, c.level]), [[true, 'interface'], [true, 'interface']]);
});

test('UNO: LiquidCrystal parallel and LiquidCrystal_I2C backpack both yield text', { skip: !enabled }, async () => {
  const r = await run('lcd_both', 'arduino:avr:uno', {
    devices: [
      { id: 'par', type: 'hd44780', pins: { rs: 'D7', e: 'D6', d4: 'D5', d5: 'D4', d6: 'D3', d7: 'D2' } },
      { id: 'i2c', type: 'hd44780-i2c', pins: { sda: 'A4', scl: 'A5' } },
    ],
  }, '1500ms');
  assert.deepEqual(r.devices.par.state.lines, ['parallel        ', '   line2        ']);
  assert.deepEqual(r.devices.i2c.state.lines, ['over i2c        ', 'OK              ']);
  assert.equal(r.devices.i2c.state.backlight, true);
});

test('UNO: Adafruit VC0706 over SoftwareSerial captures the injected JPEG', { skip: !enabled }, async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);
  const r = await run('vc0706_soft', 'arduino:avr:uno', {
    devices: [{ id: 'cam', type: 'vc0706', pins: { tx: 'D3', rx: 'D2' } }],
    stimuli: [{ at: 0, device: 'cam', action: 'frame', data: jpeg.toString('base64') }],
  }, '1500ms');
  assert.match(r.serial, /ver=ok/);
  assert.match(r.serial, /size=0/);
  assert.match(r.serial, /len=10/);
  assert.match(r.serial, /head=FF,D8/);
  assert.equal(r.devices.cam.state.captures, 1);
});

test('UNO: DHT22 and HC-SR04 respond to real library timing', { skip: !enabled }, async () => {
  const r = await run('sensors_pin', 'arduino:avr:uno', {
    devices: [
      { id: 'air', type: 'dht', pins: { data: 'D4' }, temperature: -12.3, humidity: 45.6 },
      { id: 'sonar', type: 'hcsr04', pins: { trig: 'D7', echo: 'D8' }, cm: 50 },
    ],
  }, '3s');
  assert.match(r.serial, /t=-12\.3 h=45\.6/);
  const us = Number(/us=(\d+)/.exec(r.serial)?.[1]);
  assert.ok(Math.abs(us - 2900) < 60, `echo ${us}`);
});

test('UNO: tone() on a speaker pin reports frequency and PCM', { skip: !enabled }, async () => {
  const blocks = [];
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, {
    sketch: sketch('tone_speaker'), fqbn: 'arduino:avr:uno', duration: '200ms',
    circuit: { devices: [{ id: 'spk', type: 'speaker', pins: { pin: 'D5' } }] },
    onDeviceEvent: (e) => { if (e.kind === 'audio') blocks.push(e.data); },
  });
  const { frequencyHz, peak, samples } = r.devices.spk.state;
  assert.ok(Math.abs(frequencyHz - 1000) < 5, `freq ${frequencyHz}`);
  assert.ok(peak > 8000);
  assert.ok(samples > 8000);
  assert.ok(blocks.length >= 5);
  assert.equal(Buffer.from(blocks[0].pcm16le, 'base64').length, blocks[0].samples * 2);
});

test('UNO: SSD1680 panel only changes after refresh, BUSY blocks firmware, panel survives power loss', { skip: !enabled }, async () => {
  const r = await run('epaper_ssd1680', 'arduino:avr:uno', {
    devices: [{ id: 'ink', type: 'ssd1680', pins: { mosi: 'D11', sck: 'D13', cs: 'D10', dc: 'D9', rst: 'D8', busy: 'D7' }, refreshMs: 200 }],
    stimuli: [{ at: '2s', power: false }, { at: '2100ms', power: true }],
    expect: [
      { device: 'ink', path: 'refreshes', min: 1 },
    ],
  }, '2200ms');
  assert.match(r.serial, /before-refresh[\s\S]*after-refresh/);
  const bw = Buffer.from(r.devices.ink.state.bw.data, 'base64');
  assert.equal(bw[0], 0x00, 'first byte written black is on the panel');
  assert.equal(bw[1], 0xff);
});

test('Mega: USART1 profile carries VC0706 traffic, Arduino pin names resolve', { skip: !enabled }, async () => {
  const r = await run('mega_uart1', 'arduino:avr:mega', {
    devices: [
      { id: 'cam', type: 'vc0706', pins: { tx: 'D18', rx: 'D19' } },
      { id: 'led', type: 'led', pins: { pin: '13' } },
    ],
  }, '200ms');
  assert.match(r.serial, /VC0703 1\.00/);
  assert.equal(r.devices.led.state.on, true);
});

test('Pico: Wire, ADC, INPUT_PULLUP and PIO NeoPixel all reach the device world', { skip: !enabled }, async () => {
  const r = await run('rp_all', 'rp2040:rp2040:rpipico', {
    devices: [
      { id: 'imu', type: 'i2c-regs', pins: { sda: 'GP4', scl: 'GP5' }, address: '0x68', registers: { '0x75': '0x71' } },
      { id: 'pot', type: 'analog', pins: { pin: 'GP26' }, volts: 1.65 },
      { id: 'btn', type: 'button', pins: { pin: 'GP14' } },
      { id: 'led', type: 'led', pins: { pin: 'GP25' } },
      { id: 'strip', type: 'ws2812', pins: { din: 'GP15' }, count: 2 },
    ],
    stimuli: [{ at: '2s', device: 'btn', action: 'press' }],
    expect: [
      { at: '1900ms', device: 'led', path: 'on', equals: false },
      { device: 'led', path: 'on', equals: true },
    ],
  }, '2200ms');
  assert.match(r.serial, /who=71/);
  assert.match(r.serial, /ack20=[1-5]/);
  const adc = Number(/adc=(\d+)/.exec(r.serial)?.[1]);
  assert.ok(Math.abs(adc - 2048) < 16, `adc ${adc}`);
  assert.deepEqual(r.devices.strip.state.pixels, [[10, 20, 30], [200, 0, 100]]);
});

test('Pico: I2S PIO output is decoded to the firmware samples', { skip: !enabled }, async () => {
  const r = await run('rp_i2s', 'rp2040:rp2040:rpipico', {
    devices: [{ id: 'amp', type: 'i2s-amp', pins: { bclk: 'GP10', ws: 'GP11', din: 'GP12' } }],
  }, '1200ms');
  assert.match(r.serial, /i2s-ok/);
  const { samples, peak, rateHz } = r.devices.amp.state;
  assert.ok(samples > 100, `samples ${samples}`);
  assert.equal(peak, 1000);
  assert.ok(Math.abs(rateHz - 16000) < 200, `rate ${rateHz}`);
});

const espCircuit = (adcPin = 'GPIO1') => ({
  devices: [
    { id: 'btn', type: 'button', pins: { pin: 'GPIO4' } },
    { id: 'led', type: 'led', pins: { pin: 'GPIO5' } },
    { id: 'pwm', type: 'led', pins: { pin: 'GPIO6' } },
    { id: 'arm', type: 'servo', pins: { signal: 'GPIO7' } },
    { id: 'strip', type: 'ws2812', pins: { din: 'GPIO3' }, count: 2 },
    { id: 'imu', type: 'i2c-regs', pins: { sda: 'GPIO8', scl: 'GPIO9' }, address: '0x68', registers: { '0x75': '0x71' } },
    { id: 'pot', type: 'analog', pins: { pin: adcPin }, volts: 1.25 },
    { id: 'tft', type: 'st7789', pins: { mosi: 'GPIO11', sck: 'GPIO10', cs: 'GPIO12', dc: 'GPIO13' } },
    /* 没有模型的 SPI 器件由 spi-monitor 兜底；彩屏的片选上也挂一个，证明事务只按自己的 CS 归属 */
    { id: 'flash', type: 'spi-monitor', pins: { mosi: 'GPIO11', sck: 'GPIO10', cs: 'GPIO0', miso: 'GPIO2' }, mode: 3, reply: '0x5a' },
    { id: 'tftbus', type: 'spi-monitor', pins: { mosi: 'GPIO11', sck: 'GPIO10', cs: 'GPIO12' } },
  ],
});

/* 受控时钟（esp-emu）：时间线可复现，按绝对时刻按键并在该时刻断言 */
async function checkEspPeripherals(fqbn, timing) {
  const r = await run('esp_periph', fqbn, {
    ...espCircuit(),
    stimuli: [
      { at: timing.press, device: 'btn', action: 'press' },
      { at: timing.release, device: 'btn', action: 'release' },
      { at: timing.release, console: 'Q' },
    ],
    expect: [
      { at: timing.pressedCheck, device: 'led', path: 'on', equals: true },
      { device: 'led', path: 'on', equals: false },
    ],
  }, timing.total);
  assertEspPeripherals(r, fqbn);
}

/* 墙钟（QEMU）：时间线含模拟器启动开销且随宿主负载漂移（实测 3.5–8 s 才进 setup），绝对时刻会和启动赛跑（HOST_CONTRACT §4 clock）；
 * 同样的按键 → 亮 → 松开 → 灭 → 回显，改为跟着固件的可观察进度注入，trace 的顺序就是因果证据；duration 只是兜底上限 */
async function checkEspPeripheralsFollowing(fqbn) {
  const follow = followFirmware([
    { name: 'ready', serial: /ready/, send: [{ device: 'btn', action: 'press' }] },
    { name: 'lit', event: (e) => e.device === 'led' && e.kind === 'light' && e.data.on, send: [{ device: 'btn', action: 'release' }] },
    { name: 'dark', event: (e) => e.device === 'led' && e.kind === 'light' && !e.data.on, send: [{ console: 'Q' }] },
    { name: 'echoed', serial: /echo:Q/ },
  ]);
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, { sketch: sketch('esp_periph'), fqbn, duration: '60s', control: follow.control, signal: follow.signal,
    onSerial: follow.onSerial, onDeviceEvent: follow.onDeviceEvent,
    circuit: { ...espCircuit('GPIO32'), expect: [{ device: 'led', path: 'on', equals: false }] } });
  assert.equal(r.clock.controlled, false);
  assert.deepEqual(follow.trace.map((t) => t.step), ['ready', 'lit', 'dark', 'echoed']);
  assert.equal(r.stoppedBy, 'followed');
  assert.equal(r.devices.btn.state.presses, 1);
  assertEspPeripherals(r, fqbn);
}

/* 1.25 V 读成的毫伏：esp-emu 上 IDF 曲线校准读模拟器焊盘，按芯片规格书的 12 dB 校准误差判（esp-adc-spec.mjs）；经典 ESP32（QEMU）由替身原样回主机给的 1250 */
const ADC_CHIP = { 'esp32:esp32:esp32c3': 'esp32c3', 'esp32:esp32:esp32s3': 'esp32s3' };
function assertEspPeripherals(r, fqbn) {
  assert.match(r.serial, /who=71/);
  assert.match(r.serial, /ack21=2/);
  assert.match(r.serial, /ack21w=4/);
  const mv = Number(/mv=(\d+)\r?\n/.exec(r.serial)?.[1]);
  if (ADC_CHIP[fqbn]) assert.ok(adcReadingOk(ADC_CHIP[fqbn], 1250, mv), `read ${mv} mV, want ${adcSpecText(ADC_CHIP[fqbn], 1250)}`);
  else assert.equal(mv, 1250, 'QEMU shim returns the host millivolts');
  assert.match(r.serial, /ready/);
  assert.match(r.serial, /echo:Q/);
  assert.doesNotMatch(r.serial, /\x1e/, 'protocol frames must not leak into user serial');
  assert.deepEqual(r.devices.strip.state.pixels, [[9, 8, 7], [100, 0, 200]]);
  assert.ok(Math.abs(r.devices.pwm.state.dutyPct - 25) < 0.5, `duty ${r.devices.pwm.state.dutyPct}`);
  assert.ok(Math.abs(r.devices.pwm.state.frequencyHz - 1000) < 5);
  assert.ok(Math.abs(r.devices.arm.state.pulseUs - 1500) < 5, `pulse ${r.devices.arm.state.pulseUs}`);
  assert.equal(r.devices.tft.state.on, true);
  assertSpiMonitors(r);
}

/* spi-monitor 在真实固件上：MODE3 读 ID 的事务只归到 GPIO0，MISO 的固定应答真的回到固件；彩屏片选上只有 DISPON，模式 0 */
function assertSpiMonitors(r) {
  assert.match(r.serial, /spiid=5A/);
  const { flash, tftbus } = r.devices;
  assert.equal(flash.level, 'interface');
  assert.deepEqual([flash.state.transactions, flash.state.commands, flash.state.mode], [1, { '0x9f': 1 }, { expected: 3, observed: 3, mismatches: 0 }]);
  assert.deepEqual([flash.state.last.mosi, flash.state.last.miso, flash.state.last.mode, flash.state.last.modeOk], [[0x9f, 0x00], [0x5a, 0x5a], 3, true]);
  assert.deepEqual([tftbus.state.transactions, tftbus.state.commands, tftbus.state.last.mosi, tftbus.state.last.mode], [1, { '0x29': 1 }, [0x29], 0]);
}

test('ESP32-C3 (esp-emu): real Wire/SPI/LEDC/RMT/ADC calls reach device models through the shim', { skip: !enabled }, () => (
  checkEspPeripherals('esp32:esp32:esp32c3', { press: '1500ms', pressedCheck: '1700ms', release: '1800ms', total: '2100ms' })
));

/* 宿主合同在 ESP 上：level/via 来自接管路径，缺接管入口在 report 下逐设备列出而不是整次失败 */
test('ESP32-C3: level and via follow the takeover path; a missing takeover is reported per device', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const timed = {
    devices: [
      { id: 'air', type: 'dht', pins: { data: 'GPIO4' }, temperature: -12.3, humidity: 45.6 },
      { id: 'sonar', type: 'hcsr04', pins: { trig: 'GPIO5', echo: 'GPIO7' }, cm: 50 },
      { id: 'led', type: 'led', pins: { pin: 'GPIO6' } },
      { id: 'net', type: 'wifi-ap' },
    ],
    expect: [{ device: 'air', path: 'reads', from: '100ms', to: '3s', every: '50ms', mode: 'ever', min: 1 }, { device: 'sonar', path: 'pings', min: 2 }],
  };
  const r = await simulate(ctx, { sketch: sketch('esp_timing'), fqbn: 'esp32:esp32:esp32c3', duration: '3s', circuit: timed, unsupported: 'report' });
  assert.match(r.serial, /t=-12\.3 h=45\.6/);
  assert.deepEqual([r.devices.air.level, r.devices.air.via], ['library', 'dht-library-takeover']);
  assert.deepEqual([r.devices.sonar.level, r.devices.sonar.via], ['device', 'pulsein-takeover']);
  assert.deepEqual([r.devices.led.level, r.devices.led.via], ['device', 'hal-shim']);
  assert.deepEqual([r.devices.net.level, r.devices.net.via], ['device', 'esp-emu-radio']);
  assert.deepEqual(r.checks.map((c) => [c.ok, c.level]), [[true, 'library'], [true, 'device']]);
  assert.deepEqual(r.unsupported, []);
  /* 受控时钟（HOST_CONTRACT §4.1 clock）：esp-emu 1.1.0 的 run_until 自己守住截止，结果的 clock 只有 controlled（1.0.0 时的 idleFastForward 信箱事实已随闹钟删除） */
  assert.deepEqual(r.clock, { controlled: true });
  /* firmware.image 是引擎实际装进模拟器的镜像（HOST_CONTRACT §4.1）：电路里的 wifi-ap 缺省 provisioned，
   * 合并镜像上叠了预置凭据的 nvs 分区，装进去的是构建目录下的 nvs/flash.bin（§16.1），不是 .merged.bin 本身 */
  assert.equal(r.radio.wifi.stored.seeded, true);
  assert.equal(r.firmware.image.path, path.join(path.dirname(r.firmware.elf.path), 'nvs', 'flash.bin'));
  const { createHash } = await import('node:crypto'); const { readFileSync } = await import('node:fs');
  assert.equal(r.firmware.image.sha256, createHash('sha256').update(readFileSync(r.firmware.image.path)).digest('hex'));

  const missing = await simulate(ctx, { sketch: sketch('esp_periph'), fqbn: 'esp32:esp32:esp32c3', duration: '500ms', unsupported: 'report', circuit: {
    devices: [{ id: 'air', type: 'dht', pins: { data: 'GPIO4' } }, { id: 'led', type: 'led', pins: { pin: 'GPIO5' } }],
    expect: [{ device: 'air', path: 'reads', min: 1 }],
  } });
  assert.deepEqual(missing.unsupported.map((u) => [u.device, u.code]), [['air', 'DEVICE_TAKEOVER_MISSING']]);
  assert.match(missing.unsupported[0].fix, /Adafruit "DHT sensor library"/);
  assert.deepEqual(missing.checks.map((c) => [c.ok, c.level, c.code]), [[null, 'unverifiable', 'DEVICE_TAKEOVER_MISSING']]);
  assert.deepEqual(Object.keys(missing.devices), ['led']);
});

test('ESP32-S3 (esp-emu): same firmware, same data', { skip: !enabled }, () => (
  checkEspPeripherals('esp32:esp32:esp32s3', { press: '1500ms', pressedCheck: '1700ms', release: '1800ms', total: '2100ms' })
));

test('ESP32 classic (QEMU): same firmware, same data', { skip: !enabled }, () => (
  checkEspPeripheralsFollowing('esp32:esp32:esp32')
));

async function checkWifi(fqbn) {
  const r = await run('esp_wifi', fqbn, {
    devices: [{ id: 'net', type: 'wifi-ap', ssid: 'lab-net', password: 'secret-pass', dns: { 'device.lan': '10.0.0.5' }, http: { '/hello': 'world' }, udpEcho: [7777] }],
  }, '14s');
  assert.match(r.serial, /ip=192\.168\.4\.\d+/);
  assert.match(r.serial, /dns=10\.0\.0\.5/);
  assert.match(r.serial, /nx=-\d+/);
  assert.match(r.serial, /http=world/);
  assert.match(r.serial, /udp=ping/);
  const { station, dns, http, udp } = r.devices.net.state;
  assert.match(station.ip, /^192\.168\.4\./);
  assert.deepEqual(dns.map((d) => d.answer), ['10.0.0.5', null]);
  assert.deepEqual(http, [{ host: '10.0.0.5', method: 'GET', path: '/hello', status: 200 }]);
  assert.equal(Buffer.from(udp[0].data, 'base64').toString(), 'ping');
}

test('ESP32-C3: real WiFi stack joins the AP, resolves DNS, fetches HTTP and exchanges UDP with the virtual LAN', { skip: !enabled }, () => checkWifi('esp32:esp32:esp32c3'));

test('ESP32-S3: same WiFi firmware on the same virtual LAN', { skip: !enabled }, () => checkWifi('esp32:esp32:esp32s3'));

test('ESP32-C3: a wrong WiFi password really fails to associate', { skip: !enabled }, async () => {
  const r = await run('esp_wifi', 'esp32:esp32:esp32c3', {
    devices: [{ id: 'net', type: 'wifi-ap', ssid: 'lab-net', password: 'different-pass' }],
  }, '6s');
  assert.doesNotMatch(r.serial, /ip=192/);
  assert.equal(r.devices.net.state.station, null);
});

/* 联网类固件：configTime 校时由虚拟时间服务器应答（时刻 = ntp.time + 仿真时钟），HTTP 按域名到达虚拟主机，HTTPS 如实被拒并记下 SNI；射频事实来自固件自己的驱动调用 */
const NET_LAB = { id: 'net', type: 'wifi-ap', ssid: 'lab-net', password: 'secret-pass', dns: { 'device.lan': '10.0.0.5', 'api.weather.lan': '10.0.0.6' }, http: { '/weather': 'sunny' }, ntp: { time: '2026-05-01T12:00:00Z' } };

test('ESP32-S3: configTime gets the virtual network time, HTTP by name reaches the LAN, TLS is reported and refused', { skip: !enabled }, async () => {
  const r = await run('esp_ntp', 'esp32:esp32:esp32s3', { devices: [NET_LAB] }, '20s');
  assert.match(r.serial, /ip=192\.168\.4\.\d+/);
  const time = /time=(2026-05-01 20:0\d:\d\d)/.exec(r.serial);
  assert.ok(time, `NTP time in UTC+8 near the scenario start:\n${r.serial}`);
  assert.match(r.serial, /http=sunny/);
  assert.match(r.serial, /tls=fail/);
  assert.match(r.serial, /done/);
  const s = r.devices.net.state;
  const answered = s.ntpRequests.filter((q) => q.answered);
  assert.ok(answered.length >= 1);
  assert.equal(answered[0].to, '203.0.113.123:123');
  assert.match(answered[0].name, /^(pool\.ntp\.org|time\.nist\.gov)$/);
  assert.deepEqual(s.http.map((h) => [h.host, h.path, h.status]), [['10.0.0.5', '/weather', 200]]);
  assert.deepEqual(s.tls.map((t) => [t.to, t.name, t.sni, t.answered]), [['10.0.0.6:443', 'api.weather.lan', 'api.weather.lan', false]]);
  assert.deepEqual(r.radio.linked.map((l) => l.use), ['wifi', 'sntp', 'tls']);
  const { wifi } = r.radio;
  assert.equal(wifi.observable, true);
  assert.deepEqual(wifi.credentials.map((c) => [c.interface, c.ssid, c.password, c.auth, c.matches]), [['sta', 'lab-net', 'secret-pass', 'wpa2-psk', ['net']]]);
  assert.equal(wifi.station.attempts.at(-1).ok, true);
  assert.equal(wifi.station.attempts.at(-1).ssid, 'lab-net');
  assert.match(wifi.station.ip, /^192\.168\.4\./);
});

/* 虚拟局域网没有 MQTT broker：PubSubClient 连 IP:1883 的结局如实进 connections（宿主据此报“对端没有模型”，不把没观测到变化当成项目问题） */
test('ESP32-C3: PubSubClient connecting to IP:1883 is reported as an unanswered MQTT peer, a stray UDP datagram as unanswered', { skip: !enabled }, async () => {
  const ap = { id: 'net', type: 'wifi-ap', ssid: 'lab-net', password: 'secret-pass', http: { '/': 'x' } };
  const r = await run('esp_mqtt', 'esp32:esp32:esp32c3', { devices: [ap] }, '8s');
  assert.match(r.serial, /mqtt=fail/);
  assert.match(r.serial, /done/);
  const s = r.devices.net.state;
  const mqtt = s.connections.filter((c) => c.to === '10.0.0.7:1883');
  assert.ok(mqtt.length >= 1, JSON.stringify(s.connections));
  assert.deepEqual(mqtt.map((c) => [c.outcome, c.protocol]), mqtt.map(() => ['unanswered', 'mqtt']));
  assert.match(Buffer.from(mqtt[0].head, 'base64').toString('latin1'), /^\x10.\x00\x04MQTT\x04/s);
  assert.deepEqual(s.udp.filter((u) => u.to === '10.0.0.7:1884').map((u) => [Buffer.from(u.data, 'base64').toString(), u.answered]), [['hello', false]]);
  assert.deepEqual(s.http, []);
});

test('ESP32-S3: an SSID the virtual AP does not broadcast fails to connect, and the result says what the firmware tried', { skip: !enabled }, async () => {
  const r = await run('esp_ntp', 'esp32:esp32:esp32s3', { devices: [{ ...NET_LAB, ssid: 'YOUR_SSID' }] }, '8s');
  assert.doesNotMatch(r.serial, /ip=192/);
  assert.equal(r.devices.net.state.station, null);
  const { wifi } = r.radio;
  assert.deepEqual(wifi.credentials.map((c) => [c.ssid, c.password, c.matches, c.wifiAp]), [['lab-net', 'secret-pass', [], { ssid: 'lab-net', password: 'secret-pass', auth: 'wpa2-psk' }]]);
  assert.deepEqual(wifi.virtualAps.map((a) => [a.device, a.ssid]), [['net', 'YOUR_SSID']]);
  const failed = wifi.station.attempts.filter((a) => !a.ok);
  assert.ok(failed.length >= 1, JSON.stringify(wifi.station));
  assert.equal(failed[0].ssid, 'lab-net');
  assert.match(failed[0].reason, /NO_AP_FOUND/);
  assert.equal(wifi.station.attempts.some((a) => a.ok), false);
  assert.equal(wifi.station.ip, null);
});

/* 已配网设备：wifi-ap 缺省 provisioned，凭据预置进 Wi-Fi 驱动的 NVS；WiFiManager.autoConnect 不改固件就连上，结果说明凭据来自存储。没预置时它开配网热点，结果如实给出 */
test('ESP32-S3: WiFiManager connects with the credentials seeded into NVS, and opens its portal when nothing is stored', { skip: !enabled }, async () => {
  const ap = { id: 'net', type: 'wifi-ap', ssid: 'lab-net', password: 'secret-pass' };
  const r = await run('esp_wifimanager', 'esp32:esp32:esp32s3', { devices: [ap] }, '10s');
  assert.match(r.serial, /wm=connected/);
  assert.match(r.serial, /ip=192\.168\.4\.\d+/);
  const { wifi } = r.radio;
  assert.deepEqual(wifi.stored, { seeded: true, device: 'net', ssid: 'lab-net', auth: 'wpa2-psk', partition: wifi.stored.partition });
  assert.equal(wifi.stored.partition.label, 'nvs');
  const sta = wifi.credentials.filter((c) => c.interface === 'sta');
  assert.ok(sta.length >= 1, JSON.stringify(wifi.credentials));
  assert.deepEqual([sta[0].ssid, sta[0].source, sta[0].matches], ['lab-net', 'stored', ['net']]);
  assert.equal(wifi.station.attempts.at(-1).ok, true);
  assert.equal(wifi.softAp.started, false);

  const portal = await run('esp_wifimanager', 'esp32:esp32:esp32s3', { devices: [{ ...ap, provisioned: false }] }, '10s');
  assert.match(portal.serial, /wm=portal-timeout/);
  const p = portal.radio.wifi;
  assert.deepEqual(p.stored, { seeded: false });
  assert.equal(p.softAp.started, true);
  assert.equal(p.softAp.ssid, 'iterb-setup');
  assert.equal(p.softAp.active, false, 'the portal timed out and was closed');
  assert.equal(p.station.ip, null);
});

async function checkEspI2s(fqbn, total) {
  const r = await run('esp_i2s', fqbn, {
    devices: [
      { id: 'amp', type: 'i2s-amp', pins: { bclk: 'GPIO4', ws: 'GPIO5', din: 'GPIO6' } },
      { id: 'mic', type: 'i2s-mic', pins: { bclk: 'GPIO7', ws: 'GPIO8', dout: 'GPIO9' } },
    ],
    stimuli: [{ at: 0, device: 'mic', action: 'samples', data: [321, -654] }],
  }, total);
  assert.match(r.serial, /mic=321,-654/);
  assert.equal(r.devices.amp.state.samples, 64);
  assert.equal(r.devices.amp.state.peak, 1200);
  assert.equal(r.devices.amp.state.rateHz, 16000);
}

test('ESP32-C3: ESP_I2S write reaches the amplifier and the microphone samples reach the firmware', { skip: !enabled }, () => checkEspI2s('esp32:esp32:esp32c3', '1500ms'));

test('ESP32 classic (QEMU): same I2S firmware, same samples', { skip: !enabled }, () => checkEspI2s('esp32:esp32:esp32', '8s'));

const BLE_UUID = 'beb5483e-36e1-4688-b7f5-ea07361b26';
/* 手机的读、写、订阅按协议排队（连上、发现完服务才执行），不依赖时刻 */
const BLE_PHONE = {
  devices: [{ id: 'phone', type: 'ble-central', autoConnect: true }],
  stimuli: [
    { at: 0, device: 'phone', action: 'read', uuid: `${BLE_UUID}a8` },
    { at: 0, device: 'phone', action: 'write', uuid: `${BLE_UUID}a9`, text: 'over-gatt' },
    { at: 0, device: 'phone', action: 'subscribe', uuid: `${BLE_UUID}aa` },
  ],
};

async function checkBle(fqbn, total) {
  assertBle(await run('esp_ble', fqbn, BLE_PHONE, total));
}

/* 墙钟（QEMU）：进 setup() 要 3.5–8 s、Bluedroid 初始化还要几秒，都随宿主负载漂移，固定时长会和启动赛跑（HOST_CONTRACT §4.1 clock）；
 * 结束改为跟着固件的可观察进度：手机连上、写入得到应答、订阅、收到两个通知（一条因果链上的设备事件）之后停下，duration 只是兜底上限。
 * 串口里的 adv-started / linked / wrote= 在第一个通知之前就已打印，第二个通知又晚 200 ms（固件 loop 的节拍），结束时都在 serial 里 */
async function checkBleFollowing(fqbn) {
  const phone = (kind) => (e) => e.device === 'phone' && e.kind === kind;
  const follow = followFirmware([
    { name: 'connected', event: phone('connected') },
    { name: 'written', event: phone('written') },
    { name: 'subscribed', event: phone('subscribed') },
    { name: 'notified', event: phone('notification') },
    { name: 'notified-again', event: phone('notification') },
  ]);
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, { sketch: sketch('esp_ble'), fqbn, duration: '60s', circuit: BLE_PHONE,
    signal: follow.signal, onSerial: follow.onSerial, onDeviceEvent: follow.onDeviceEvent });
  assert.equal(r.clock.controlled, false);
  assert.deepEqual(follow.trace.map((t) => t.step), ['connected', 'written', 'subscribed', 'notified', 'notified-again']);
  assert.equal(r.stoppedBy, 'followed');
  assertBle(r);
}

function assertBle(r) {
  assert.match(r.serial, /adv-started/);
  assert.match(r.serial, /linked/);
  assert.match(r.serial, /wrote=over-gatt/);
  const { advertising, connected, services, notifications } = r.devices.phone.state;
  assert.equal(advertising.enabled, true);
  assert.equal(advertising.name, 'iterb-ble');
  assert.equal(connected, true);
  const svc = services.find((s) => s.uuid === '4fafc201-1fb5-459e-8fcc-c5c9c331914b');
  assert.equal(svc.characteristics.length, 3);
  assert.equal(Buffer.from(svc.characteristics[0].value, 'base64').toString(), 'hello');
  assert.ok(notifications.length >= 2, `notifications ${notifications.length}`);
  const values = notifications.map((n) => Buffer.from(n.value, 'base64')[0]);
  assert.ok(values[1] === values[0] + 1, `counter ${values}`);
  assert.ok(r.radio.linked.some((l) => l.use === 'ble'), JSON.stringify(r.radio.linked));
  assert.deepEqual(r.radio.wifi.credentials, [], 'a BLE-only firmware hands no Wi-Fi credentials to the driver');
}

test('ESP32-C3: real BLE stack advertises, a virtual phone connects and uses GATT read/write/notify', { skip: !enabled }, () => (
  checkBle('esp32:esp32:esp32c3', '5s')
));

test('ESP32-S3: same BLE firmware through the same virtual phone', { skip: !enabled }, () => (
  checkBle('esp32:esp32:esp32s3', '5s')
));

test('ESP32 classic (QEMU + Bluedroid): same BLE firmware through the same virtual phone', { skip: !enabled }, () => (
  checkBleFollowing('esp32:esp32:esp32')
));

test('Pico: real Servo, tone, ST7789, DHT and VC0706 libraries; power cycle is a cold boot', { skip: !enabled }, async () => {
  const jpeg = Buffer.from([0xff, 0xd8, 9, 9, 0xff, 0xd9]).toString('base64');
  const frames = [];
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, { sketch: sketch('rp_more'), fqbn: 'rp2040:rp2040:rpipico', duration: '3s', onDeviceEvent: (e) => { if (e.device === 'tft' && e.kind === 'frame' && e.us < 2_500_000) frames.push(e.data); }, circuit: {
    devices: [
      /* arduino-pico 的 Servo 默认脉宽 1000..2000 µs，舵机的角度换算是器件参数 */
      { id: 'arm', type: 'servo', pins: { signal: 'GP3' }, minUs: 1000, maxUs: 2000 },
      { id: 'spk', type: 'speaker', pins: { pin: 'GP6' } },
      { id: 'pwm', type: 'led', pins: { pin: 'GP7' } },
      { id: 'tft', type: 'st7789', pins: { mosi: 'GP19', sck: 'GP18', cs: 'GP17', dc: 'GP20', rst: 'GP21' } },
      { id: 'air', type: 'dht', pins: { data: 'GP2' }, temperature: 18.5 },
      { id: 'cam', type: 'vc0706', pins: { tx: 'GP8', rx: 'GP9' } },
      { id: 'led', type: 'led', pins: { pin: 'GP25' } },
    ],
    stimuli: [{ at: 0, device: 'cam', action: 'frame', data: jpeg }, { at: '2500ms', power: false }, { at: '2600ms', power: true }],
    expect: [
      { at: '2300ms', device: 'arm', path: 'angle', near: [45, 2] },
      { at: '2300ms', device: 'spk', path: 'frequencyHz', near: [2000, 20] },
      { at: '2300ms', device: 'pwm', path: 'dutyPct', near: [25, 1] },
      { at: '2550ms', device: 'led', path: 'on', equals: false },
    ],
  } });
  assert.match(r.serial, /tft-ok/);
  assert.match(r.serial, /cam-len=6/);
  assert.match(r.serial, /t=18\.5/);
  assert.equal(r.serial.match(/boot/g)?.length, 2, 'power cycle restarts the firmware');
  assert.equal(Buffer.from(frames.at(-1).data, 'base64').readUInt16BE(0), 0x001f, 'the panel was blue before the power cut');
});

async function checkEspLibraries(fqbn, ms) {
  const r = await run('esp_libs', fqbn, {
    devices: [
      { id: 'oled', type: 'ssd1306', pins: { sda: 'GPIO8', scl: 'GPIO9' } },
      { id: 'lcd', type: 'hd44780-i2c', pins: { sda: 'GPIO8', scl: 'GPIO9' } },
      { id: 'tft', type: 'st7789', pins: { mosi: 'GPIO11', sck: 'GPIO10', cs: 'GPIO12', dc: 'GPIO13' }, mount: 'flip-xy' },
      { id: 'spk', type: 'speaker', pins: { pin: 'GPIO5' } },
    ],
  }, ms);
  assert.match(r.serial, /ready/);
  const bits = Buffer.from(r.devices.oled.state.frame.data, 'base64');
  for (let y = 0; y < 4; y++) assert.equal(bits[y * 16], 0xf0, `oled row ${y}`);
  assert.equal(r.devices.lcd.state.lines[0].trim(), 'esp lcd');
  assert.equal(r.devices.lcd.state.backlight, true);
  const px = Buffer.from(r.devices.tft.state.frame.data, 'base64');
  assert.equal(px.readUInt16BE(0), 0xf800, 'tft background is red');
  assert.equal(px.readUInt16BE((20 * 240 + 10) * 2), 0xffff, 'tft pixel (10,20) is white');
  assert.ok(Math.abs(r.devices.spk.state.frequencyHz - 1500) < 5, `tone ${r.devices.spk.state.frequencyHz}`);
  assert.ok(r.devices.spk.state.peak > 8000, 'tone reaches the PCM stream');
}

test('ESP32-C3: Adafruit SSD1306, ST7789, LiquidCrystal_I2C and tone, full frames', { skip: !enabled }, () => checkEspLibraries('esp32:esp32:esp32c3', '4s'));

test('ESP32 classic (QEMU): same libraries, same frames', { skip: !enabled }, () => checkEspLibraries('esp32:esp32:esp32', '15s'));

/*
 * 屏上文字（替身接管 Adafruit_GFX::write 与 U8g2 绘制入口）：两块 SSD1306 同一总线，Adafruit 画在 0x3C，U8g2 画在 0x3D。
 * 预期独立于实现：坐标与字号来自 sketch 的 setCursor/setTextSize/drawStr 参数（GFX 经典字体每字 6×8 像素乘倍数；U8g2 6x10 字体基线参考点），
 * 归属来自接线；再用像素核对——每块屏上点亮的每个像素都落在报告的文字框里，每个文字框里都有点亮的像素（绘制没有被改变、坐标与字号是真的）。
 */
const litPixels = (frame) => {
  const bits = Buffer.from(frame.data, 'base64'); const out = [];
  for (let y = 0; y < frame.height; y++) for (let x = 0; x < frame.width; x++) if (bits[y * (frame.width / 8) + (x >> 3)] & (0x80 >> (x & 7))) out.push([x, y]);
  return out;
};
const inRun = (run, [x, y]) => {
  const top = run.anchor === 'top-left' ? run.y : run.y - run.ascent;
  return x >= run.x && x < run.x + run.width && y >= top && y < top + run.height;
};

async function checkScreenText(fqbn, name = 'esp_text', pins = { sda: 'GPIO8', scl: 'GPIO9' }) {
  const r = await run(name, fqbn, {
    devices: [
      { id: 'oled', type: 'ssd1306', pins },
      { id: 'u8', type: 'ssd1306', pins, address: '0x3d' },
    ],
    expect: [
      { text: 'oled', path: 'text', matches: 'GAME OVER' },
      { text: 'oled', path: 'text', matches: '^Score: 3' },
      { text: 'u8', path: 'text', equals: 'Hello U8g2\nT=21' },
      { text: '*', path: 'recent', min: null, matches: 'Score: 1' },
    ].slice(0, 3),
    probes: [{ text: 'oled', path: 'text', at: '1500ms' }],
  }, '2s');
  assert.match(r.serial, /drawn[\s\S]*final/);
  assert.deepEqual(r.checks.map((c) => [c.ok, c.level]), [[true, 'library'], [true, 'library'], [true, 'library']]);
  assert.deepEqual([r.text.level, r.text.via, r.text.libraries], ['library', 'text-takeover', ['adafruit-gfx', 'u8g2']]);
  const gfx = r.text.surfaces.find((s) => s.library === 'adafruit-gfx');
  const u8 = r.text.surfaces.find((s) => s.library === 'u8g2');
  assert.deepEqual([gfx.devices, gfx.buffered, u8.devices, u8.buffered], [['oled'], true, ['u8'], true]);
  const pick = (s) => s.shown.map((x) => [x.text, x.x, x.y, x.width, x.height, x.scale, x.anchor]);
  /* GFX：setTextSize(2) 后 "GAME OVER" 9 字 × 12 宽、16 高，(10, 20) 左上角；"Score: 3" 8 字 × 6 宽、8 高，(0, 0) */
  assert.deepEqual(pick(gfx), [['GAME OVER', 10, 20, 108, 16, [2, 2], 'top-left'], ['Score: 3', 0, 0, 48, 8, [1, 1], 'top-left']]);
  /* U8g2 u8g2_font_6x10_tf：每字 6 宽，基线参考点 (0, 10)、(0, 30)，最大字高 10 */
  assert.deepEqual(pick(u8), [['Hello U8g2', 0, 10, 60, 10, [1, 1], 'baseline'], ['T=21', 0, 30, 24, 10, [1, 1], 'baseline']]);
  assert.match(r.probes[0].values[0].value, /Score: 3/);
  for (const [id, surface] of [['oled', gfx], ['u8', u8]]) {
    const px = litPixels(r.devices[id].state.frame);
    assert.ok(px.length > 0, `${id} has pixels`);
    assert.deepEqual(px.filter((p) => !surface.shown.some((run) => inRun(run, p))), [], `${id}: every lit pixel lies in a reported text box`);
    for (const run of surface.shown) assert.ok(px.some((p) => inRun(run, p)), `${id}: "${run.text}" has lit pixels in its box`);
  }
}

/* 启动：全局构造函数里读引脚（RotaryEncoder 构造时 digitalRead）发生在 FreeRTOS 调度器启动之前，替身等主机回复时不能阻塞，
 * 否则固件在 vListInsert 里死循环、永远进不了 setup()，是否卡住只取决于模拟器批次边界（计时器题目：多一行 delay(100) 就不启动） */
async function checkConstructorReads(fqbn) {
  const r = await run('esp_ctor_read', fqbn, { devices: [{ id: 'btn', type: 'button', pins: { pin: 'GPIO4' } }] }, '1s');
  assert.match(r.serial, /CTOR READ 64/, 'all 64 constructor reads got the host reply (INPUT_PULLUP, button released)');
  assert.equal(r.boot.setup, true);
  assert.equal(r.boot.level, 'library');
  assert.ok(r.boot.setupAt > 0 && r.boot.setupAt < 1000, `setupAt ${r.boot.setupAt}`);
  assert.deepEqual((r.warnings ?? []).filter((w) => w.driver === 'boot'), []);
}

test('ESP32-S3: pin reads in a global constructor (before the scheduler starts) get their reply and the firmware reaches setup()', { skip: !enabled }, () => checkConstructorReads('esp32:esp32:esp32s3'));

test('ESP32-C3: pin reads in a global constructor (before the scheduler starts) get their reply and the firmware reaches setup()', { skip: !enabled }, () => checkConstructorReads('esp32:esp32:esp32c3'));
/* UART0 两个核同时用：核 0 连续读引脚（每次 G 帧 + 主机回复），核 1 不停 Serial.println（驱动写发送 FIFO、驱动的中断在核 1）。
 * 协议帧与驱动写的用户字节不互斥时，字节落进帧中间（帧残缺、串口里出现半截帧）；回复与驱动的接收中断不互斥时，回复被驱动读走、这次读等满超时。
 * 两者都会让 BLE 的 HCI 命令或事件丢失（经典 ESP32 上 BLE 用例约六次挂一次的根因），这里不经 BLE 直接触发 */
const UART0_LINE = '0123456789abcdefghijklmnopqrstuvwxyz';
async function checkUart0Shared(fqbn, total) {
  const follow = followFirmware([{ name: 'summary', serial: /reads=\d+ bad=\d+ slow=\d+ slowest=\d+\r?\n/ }]);
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, { sketch: sketch('esp_uart0_share'), fqbn, duration: total, circuit: { devices: [{ id: 'btn', type: 'button', pins: { pin: 'GPIO4' } }] },
    signal: follow.signal, onSerial: follow.onSerial });
  const summary = /reads=(\d+) bad=(\d+) slow=(\d+) slowest=(\d+)/.exec(r.serial);
  assert.ok(summary, `the reader finished: ${JSON.stringify(r.serial.slice(-300))}`);
  assert.deepEqual(summary.slice(1, 4).map(Number), [1500, 0, 0], `every read got its own reply in time (slowest ${summary[4]} us)`);
  const lines = r.serial.slice(r.serial.indexOf(UART0_LINE), summary.index).split('\r\n').filter(Boolean);
  assert.ok(lines.length > 100, `lines ${lines.length}`);
  assert.deepEqual(lines.filter((l) => l !== UART0_LINE), [], 'no frame bytes inside the console text and no console bytes inside a frame');
}

test('ESP32 classic (QEMU): protocol frames and Serial share UART0 across both cores without interleaving or losing a reply', { skip: !enabled }, () => checkUart0Shared('esp32:esp32:esp32', '60s'));

test('ESP32-S3: protocol frames and Serial share UART0 across both cores without interleaving or losing a reply', { skip: !enabled }, () => checkUart0Shared('esp32:esp32:esp32s3', '10s'));


/* 替身等主机回复只轮询 UART0 的接收 FIFO，不需要、也不安装 UART0 驱动：它在 Serial.begin() 之前装驱动的话，sketch 的 Serial.begin() 只能卸掉重装，
 * 而 UART0 驱动被重装过之后，这个模拟器里崩溃时的 panic 文字会成两份逐段交错（PPanianic hac handlndler …），崩溃日志读不出来。
 * 这里在 Serial.begin() 之前读一次引脚再崩溃：回复照样拿到（上拉 = 1），panic 文字原样出现，固件随后重启 */
test('ESP32-C3: a host call before Serial.begin() leaves the UART0 driver to the sketch, so the panic text of a later crash is printed once', { skip: !enabled }, async () => {
  const r = await run('esp_crash_after_read', 'esp32:esp32:esp32c3', { devices: [{ id: 'btn', type: 'button', pins: { pin: 'GPIO4' } }] }, '300ms');
  assert.match(r.serial, /before-crash 1\r?\n/, 'the pin read before Serial.begin() got its reply');
  assert.doesNotMatch(r.serial, /after-crash/);
  /* 第一次崩溃到下一次引导之间的全部输出就是 IDF 的 panic 文字：Guru Meditation 开头、只出现一次、以 Rebooting... 结尾（交错成两份时是 PPanianic hac … Reboobootingting）。
   * esp-emu 1.0.0 的 panic 拦截关不掉，那时这段只有一行 “Panic handler entered multiple times … Rebooting ...”；1.1.0 起主机关掉拦截，固件自己的处理打印完整报告，与实物相同 */
  const panic = /before-crash 1\r?\n([\s\S]*?)ESP-ROM:/.exec(r.serial)?.[1];
  assert.ok(panic, 'the firmware crashed and booted again');
  assert.match(panic, /^Guru Meditation Error: Core {1,2}0 panic'ed \(Store access fault\)\. Exception was unhandled\.\r?\n[\s\S]*\r?\nRebooting\.\.\.\r?\n$/, `panic text printed once: ${JSON.stringify(panic)}`);
  assert.equal(panic.match(/Guru Meditation/g).length, 1);
  assert.doesNotMatch(panic, /entered multiple times/);
  assert.ok(r.boot.starts >= 2, `the firmware restarted after the crash: ${r.boot.starts} start(s)`);
  /* 结构化的崩溃事实：原因与 PC 来自替身的 panic 钩子；复位原因与实物相同是 panic（1.0.0 的拦截让 IDF 记成 sw）；固件自己处理了 panic，模拟器没有停机 */
  assert.deepEqual([r.boot.panics[0].reason, r.boot.panics[0].start], ['Store access fault', 1]);
  assert.deepEqual([r.boot.restarts[0].reason, r.boot.restarts[0].idfReason], ['panic', 'panic']);
  assert.equal(r.fault, undefined);
  assert.equal(r.stoppedBy, 'duration');
});

/* 模拟器停机（HOST_CONTRACT §18.3 fault）：sketch 把陷阱向量指向没有映射的地址再写空指针，CPU 进不了任何处理函数，esp-emu 停机（faulted）。
 * 运行在那一刻结束：停机前的串口在结果里，fault 带 fault_report() 的原因、PC 与带符号的回溯（接电路时装了 ELF），stoppedBy 'fault'，之后的时间窗断言没走到 */
test('ESP32-C3: a CPU fault that stops the emulator ends the run with the fault report (reason, PC, symbolised backtrace) and stoppedBy fault', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, { sketch: sketch('esp_vector_fault'), fqbn: 'esp32:esp32:esp32c3', duration: '500ms', circuit: {
    devices: [{ id: 'led', type: 'led', pins: { pin: 'GPIO5' } }],
    expect: [{ device: 'led', path: 'on', from: '400ms', to: '500ms', mode: 'never', equals: true }],
  } });
  assert.match(r.serial, /before vector fault\r?\n$/);
  assert.equal(r.stoppedBy, 'fault');
  assert.ok(r.simulatedMs < 400, `stopped at ${r.simulatedMs} ms`);
  assert.match(r.fault.reason, /^CPU fault at PC=0x[0-9A-Fa-f]+/);
  assert.match(r.fault.report, /^Backtrace:$/m);
  assert.ok(r.fault.backtrace.some((f) => f.function === '_Z8loopTaskPv' && f.file === 'main.cpp' && Number.isInteger(f.line)), JSON.stringify(r.fault.backtrace));
  /* 故障时刻就是运行停下的那一刻（fault.at 是仿真毫秒、保留一位小数；simulatedMs 取整，不能直接比） */
  assert.equal(r.fault.at, Math.round(r.stoppedAtUs / 100) / 10);
  assert.deepEqual(r.checks.map((c) => c.ok), [null], 'the window after the stop was never reached');
});

test('ESP32-S3: firmware stuck before setup() is reported as such (boot.setup false + boot warning), not as a silent screen', { skip: !enabled }, async () => {
  const r = await run('esp_ctor_stuck', 'esp32:esp32:esp32s3', { devices: [{ id: 'btn', type: 'button', pins: { pin: 'GPIO4' } }] }, '1s');
  assert.doesNotMatch(r.serial, /SETUP/);
  assert.equal(r.boot.setup, false);
  assert.equal(r.boot.setupAt, null);
  assert.equal(r.boot.setupEntries, 0);
  assert.ok(r.boot.starts >= 1);
  assert.match(r.warnings.find((w) => w.driver === 'boot').message, /never reached setup\(\)/);
});

/* panic 的 PC 来自异常帧（替身读 IDF 的 g_exc_frames）：PC 所在的函数（ELF 符号表） */
async function functionAtPc(artifact, pc) {
  const elf = artifact.artifacts.find((a) => a.name.endsWith('.elf'));
  const at = Number(pc);
  return elfFunctions(await fs.readFile(elf.path)).find((f) => at >= f.addr && at < f.addr + f.size)?.name ?? null;
}

/* esp-emu 1.0.0 把 Xtensa 的 CPENABLE 复位成 0，全局构造函数里的第一条 FPU 指令就协处理器异常，那时运行以 SIM_UNSUPPORTED（gap xtensa-cpenable-reset）结束。
 * 1.1.0 复位成 0xFF，与硅片相同（espressif/esp-emulator#60）：同一 sketch 在 S3 上照常进 setup()，算出的值正确，没有 panic——与实物一致的行为，取代了原来断言“拒绝”的用例 */
test('ESP32-S3: float in a C++ global constructor runs (no panic, the value reaches setup())', { skip: !enabled }, async () => {
  const r = await run('esp_float_ctor', 'esp32:esp32:esp32s3', { devices: [{ id: 'led', type: 'led', pins: { pin: 'GPIO5' } }] }, '300ms');
  assert.match(r.serial, /float-ctor 1000\r?\n/);
  assert.equal(r.boot.setup, true);
  assert.deepEqual(r.boot.panics, []);
});

/* C3 是软浮点，没有 FPU / CPENABLE 这条路径，替身也没有相关分支；C3 全局构造函数里的主机调用照常进 setup() 由上面的 pin reads in a global constructor 用例覆盖 */

/* 伪异常（中断看门狗）的 panic：IDF 的 panic_info_t.addr 不填，替身以前报 PC 0；现在取异常帧，PC 落在关着中断空转的函数里 */
test('ESP32-C3: an interrupt watchdog panic reports the PC where the firmware hung, not 0', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const artifact = await prepareSimulation(ctx, { sketch: sketch('esp_iwdt_spin'), fqbn: 'esp32:esp32:esp32c3', wired: true });
  const r = await simulate(ctx, { artifact, duration: '800ms', circuit: { devices: [{ id: 'led', type: 'led', pins: { pin: 'GPIO5' } }] } });
  const [first] = r.boot.panics;
  assert.ok(first, 'the interrupt watchdog fired');
  assert.match(first.reason, /^Interrupt wdt timeout on CPU0$/);
  assert.equal(first.schedulerStarted, true);
  assert.equal(await functionAtPc(artifact, first.pc), '_Z21spinWithInterruptsOffv', `PC ${first.pc}`);
});

/* attachInterrupt 在全局构造函数里（PJRC Encoder 全局对象的写法）：双核 S3 上 IDF 经 IPC 注册中断，调度器启动前装不上——实物同样如此（arduino-esp32 #7343）；
 * 结果如实给 gpio-isr 警告，setup() 里挂的中断照常工作。单核 C3 不走 IPC，两处都挂上 */
const isrCircuit = {
  devices: [{ id: 'a', type: 'button', pins: { pin: 'GPIO4' } }, { id: 'b', type: 'button', pins: { pin: 'GPIO6' } }],
  stimuli: [
    { at: '100ms', device: 'a', action: 'hold', ms: 10 }, { at: '150ms', device: 'a', action: 'hold', ms: 10 },
    { at: '100ms', device: 'b', action: 'hold', ms: 10 }, { at: '150ms', device: 'b', action: 'hold', ms: 10 },
  ],
};
test('ESP32-S3: attachInterrupt from a global constructor attaches nothing (as on hardware) and the result says why; attachInterrupt in setup() works', { skip: !enabled }, async () => {
  const r = await run('esp_isr_ctor', 'esp32:esp32:esp32s3', isrCircuit, '500ms');
  assert.match(r.serial, /edges early=0 late=4\r?\n/);
  const isr = r.warnings.filter((w) => w.driver === 'gpio-isr');
  assert.equal(isr.length, 1);
  assert.match(isr[0].message, /failed to install 1 time\(s\).*\(ESP_ERR_NOT_FOUND\).*before the FreeRTOS scheduler started/);
});

test('ESP32-C3: attachInterrupt from a global constructor and from setup() both work (single core, no IPC), no gpio-isr warning', { skip: !enabled }, async () => {
  const r = await run('esp_isr_ctor', 'esp32:esp32:esp32c3', isrCircuit, '500ms');
  assert.match(r.serial, /edges early=4 late=4\r?\n/);
  assert.deepEqual((r.warnings ?? []).filter((w) => w.driver === 'gpio-isr'), []);
});

/* 文字接管在家族无关的 iterb_text_hooks.h（只有 __has_include 条件），ESP 族留 C3 一块；Xtensa 上替身的等待分支由 S3 的 I2C 用例覆盖 */
test('ESP32-C3: Adafruit GFX and U8g2 text on two SSD1306 screens, with position, size and the screen it went to', { skip: !enabled }, () => checkScreenText('esp32:esp32:esp32c3'));

/* RP2040：外设是 rp2040js 的真实 I2C，文字经替身的 BKPT 通道到达；同一段绘制得到与 ESP 相同的文字、坐标、字号与归属 */
test('Pico (RP2040): Adafruit GFX and U8g2 text on two SSD1306 screens, with position, size and the screen it went to', { skip: !enabled }, () => checkScreenText('rp2040:rp2040:rpipico', 'pico_text', { sda: 'GP4', scl: 'GP5' }));

/* RP2040：I2C 扫描的零长度写走 SIO 翻引脚（Wire.cpp _probe），设备按引脚电平应答；两条总线各只扫到自己的设备 */
test('Pico (RP2040): an I2C scan (zero-length writes bit-banged by the core) finds exactly the devices on each bus', { skip: !enabled }, async () => {
  const r = await run('pico_i2c_scan', 'rp2040:rp2040:rpipico', { devices: [
    { id: 'oled', type: 'ssd1306', pins: { sda: 'GP4', scl: 'GP5' } },
    { id: 'oled2', type: 'ssd1306', pins: { sda: 'GP2', scl: 'GP3' }, address: '0x3d' },
  ] }, '2s');
  assert.match(r.serial, /scan done/);
  assert.match(r.serial, /^Wire: 0x3C\r?$/m);
  assert.match(r.serial, /^Wire1: 0x3D\r?$/m);
});

/* RP2040：引脚级解码只在 SIO 功能下工作；探测之后的外设写事务只经外设投递一次 */
test('Pico (RP2040): a probe followed by a normal write reaches the device once each (no double delivery from pin decoding)', { skip: !enabled }, async () => {
  const r = await run('pico_i2c_probe_write', 'rp2040:rp2040:rpipico', { devices: [
    { id: 'regs', type: 'i2c-regs', pins: { sda: 'GP4', scl: 'GP5' }, address: '0x3c' },
    { id: 'mon', type: 'i2c-monitor', pins: { sda: 'GP4', scl: 'GP5' } },
  ] }, '1s');
  assert.match(r.serial, /probe=0\r?\n[\s\S]*write=0\r?\n[\s\S]*done/);
  assert.deepEqual([r.devices.regs.state.writes, r.devices.regs.state.registers['16']], [1, 0x55]);
  assert.equal(r.devices.mon.state.transactions, 2, JSON.stringify(r.devices.mon.state));
});

/* RP2040：Wire 配到 I2C1 的引脚时 arduino-pico panic，文字默认不进 Serial；替身把 panic 消息报给主机，结果里是 driver 'panic' 的 warning */
test('Pico (RP2040): a pico-sdk panic (Wire on I2C1 pins) is reported with its message, not just a silent serial', { skip: !enabled }, async () => {
  const r = await run('pico_panic', 'rp2040:rp2040:rpipico', { devices: [{ id: 'oled', type: 'ssd1306', pins: { sda: 'GP2', scl: 'GP3' } }] }, '1s');
  assert.match(r.serial, /before/);
  assert.doesNotMatch(r.serial, /after/);
  const panic = (r.warnings ?? []).find((w) => w.driver === 'panic');
  assert.ok(panic, 'panic warning present');
  assert.match(panic.message, /Attempting to set Wire\.SDA to illegal pin 2/);
  assert.ok(panic.at > 0 && panic.at < 1_000_000, `panic at ${panic.at}`);
});

/*
 * I2C 事务的固件时间（替身）：每次事务占用它在线上的时长 = SCL 周期数 / Wire 设的总线时钟（起始 1 + 每字节 9 + 停止 1，写后读另加重复起始与地址头），
 * 主机往返本身不计入；状态与读回数据仍来自设备模型。预期由协议算出：100 kHz 地址探测 11 个周期 = 110 us（有应答 / 无应答相同），
 * 400 kHz 写 32 字节 1 + 9×33 + 1 = 299 个周期 = 748 us，400 kHz 写指针再读 2 字节 1 + 9×2 + 1 + 1 + 9×3 = 48 个周期 = 120 us。
 * 余量只给 Wire 库自己的代码（实测 3~8 us）；修复前每次事务是一次主机往返的时间（0.25~1 ms），与字节数和时钟无关。
 */
async function checkI2cTiming(fqbn) {
  const r = await run('esp_i2c_timing', fqbn, {
    devices: [
      { id: 'oled', type: 'ssd1306', pins: { sda: 'GPIO8', scl: 'GPIO9' } },
      { id: 'temp', type: 'tmp102', pins: { sda: 'GPIO8', scl: 'GPIO9' }, temperature: 21.5 },
    ],
  }, '1s');
  assert.match(r.serial, /done/);
  const line = (name) => new RegExp(`${name} us=(\\d+) st=(\\d+)`).exec(r.serial);
  for (const [name, busUs, status] of [['probe100', 110, 0], ['nack100', 110, 2], ['write400', 748, 0], ['read400', 120, 0]]) {
    const m = line(name);
    assert.ok(m, `${name} printed`);
    const us = Number(m[1]);
    assert.equal(Number(m[2]), status, `${name} status`);
    assert.ok(us >= busUs && us < busUs + 20, `${name}: ${us} us, bus time ${busUs} us`);
  }
  assert.match(r.serial, /read400 .* got=2 raw=1580/, 'TMP102 21.5 °C = 344 × 0.0625, left-justified 12 bits');
}

test('ESP32-C3: an I2C transaction takes its bus time in firmware time, not the host round trip', { skip: !enabled }, () => checkI2cTiming('esp32:esp32:esp32c3'));

test('ESP32-S3: an I2C transaction takes its bus time in firmware time, not the host round trip', { skip: !enabled }, () => checkI2cTiming('esp32:esp32:esp32s3'));

/*
 * I2C 事务占线期间让出 CPU（替身 holdUntil）：线上时长与上一条相同（400 kHz 写 32 字节 = 748 us），占线期间同核的低优先级任务得到运行（ran > 0；
 * 全程原地等时它一次也轮不到，模拟器却要把这 748 us 的读计时器指令逐条执行）。关着中断时不能让出：阻塞会让固件原地挂死并反复重启，
 * 所以事务照常完成、时长不变、别的任务不运行（ran = 0）。有两路 I2C 的芯片上两条总线同时有事务：先到的任务睡、后到的原地等，
 * 两边都不短于线上时长；后到的那个在到点前后会被先到的高优先级任务抢占，余量按一次任务收尾放宽到 100 us。
 */
async function checkI2cYield(fqbn, twoBuses) {
  const devices = [{ id: 'oled', type: 'ssd1306', pins: { sda: 'GPIO8', scl: 'GPIO9' } }];
  if (twoBuses) devices.push({ id: 'oled2', type: 'ssd1306', pins: { sda: 'GPIO10', scl: 'GPIO11' } });
  const r = await run('esp_i2c_yield', fqbn, { devices }, '1s');
  assert.match(r.serial, /done/, 'the firmware got through every case without hanging or restarting');
  assert.equal(r.boot.starts, 1, 'one start: blocking with interrupts masked would crash and restart the firmware');
  const BUS_US = 748;
  const line = (name) => new RegExp(`${name} us=(\\d+) st=(\\d+) ran=(\\d+)`).exec(r.serial);
  const yielded = line('yield');
  assert.ok(yielded, 'yield printed');
  assert.equal(Number(yielded[2]), 0, 'yield status');
  assert.ok(Number(yielded[1]) >= BUS_US && Number(yielded[1]) < BUS_US + 20, `yield: ${yielded[1]} us, bus time ${BUS_US} us`);
  assert.ok(Number(yielded[3]) > 0, 'a lower-priority task on the same core ran while the transaction was on the wire');
  const masked = line('masked');
  assert.ok(masked, 'masked printed');
  assert.equal(Number(masked[2]), 0, 'masked status');
  assert.ok(Number(masked[1]) >= BUS_US && Number(masked[1]) < BUS_US + 20, `masked: ${masked[1]} us, bus time ${BUS_US} us`);
  assert.equal(Number(masked[3]), 0, 'nothing else runs while interrupts are masked');
  if (!twoBuses) return;
  const both = /both us=(\d+) st=(\d+) other=(\d+) ost=(\d+)/.exec(r.serial);
  assert.ok(both, 'both printed');
  assert.equal(Number(both[2]), 0, 'first bus status');
  assert.equal(Number(both[4]), 0, 'second bus status');
  for (const us of [Number(both[1]), Number(both[3])]) assert.ok(us >= BUS_US && us < BUS_US + 100, `two buses at once: ${us} us, bus time ${BUS_US} us`);
}

test('ESP32-C3: an I2C transaction yields the CPU for its bus time, except with interrupts masked', { skip: !enabled }, () => checkI2cYield('esp32:esp32:esp32c3', false));

test('ESP32-S3: an I2C transaction yields the CPU for its bus time, also with both buses busy at once', { skip: !enabled }, () => checkI2cYield('esp32:esp32:esp32s3', true));

/*
 * 硬件随机数由运行种子决定（替身接管 esp_random / esp_fill_random，setup() 入口向主机取本次启动的种子）。
 * 草图 esp_random 的每一行是一种取法（见草图头部）：setup() 里依次取 hw 4、fill 3（11 字节）、arduino 4、seeded-adc 3、isr 4 共 18 次，
 * 然后两个任务同时各取 32 次（S3 上各占一个核）：两边合起来必须恰好是序列里接下来的 64 个数，各自按序列先后拿到——状态更新丢一次就会出现重复的数。
 * 期望值由下面独立于被测代码的 SplitMix64 参考实现（Sebastiano Vigna，公有领域，https://prng.di.unimi.it/splitmix64.c）算出：
 * 第 n 次启动的种子 = 以运行种子为初始状态的第 n 个输出；固件每取一次 32 位随机数 = 以启动种子为初始状态的下一个输出的高 32 位，
 * esp_fill_random 每 4 字节取一次、低字节在前。ctor 行在取种子之前（全局构造函数），走替身的上电常量，与种子无关。
 */
const U64 = (1n << 64n) - 1n;
function splitmix64(state) {
  return () => {
    state = (state + 0x9e3779b97f4a7c15n) & U64;
    let z = state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & U64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & U64;
    return z ^ (z >> 31n);
  };
}
/* newlib 的 random()（arduino-esp32 的 randomSeed(非 0) 调 srandom）：64 位 LCG，next = next × 6364136223846793005 + 1，取 (next >> 32) & RAND_MAX */
function newlibRandom(seed) {
  let next = BigInt(seed);
  return () => { next = (next * 6364136223846793005n + 1n) & U64; return Number((next >> 32n) & 0x7fffffffn); };
}
/* 未接脚的 analogRead 读到什么由引擎决定：经典 ESP32（QEMU）由替身回 0；esp-emu 芯片上 Arduino 核心原样读模拟器的浮空焊盘（模拟器的值，实物上是噪声）。
 * 期望按 Arduino 语义从固件自己打印的读数推出，不抄某次运行的数：randomSeed(0) 不生效，random() 仍走 esp_random（随运行种子）；
 * randomSeed(非 0) 调 srandom，之后是 newlib 的序列——不取 esp_random，与运行种子无关。padAdc 是这次读到的值 */
function expectedRandomLines(runSeed, boot, { padAdc = 0 } = {}) {
  const runStream = splitmix64(BigInt(runSeed));
  let bootSeed = 0n;
  for (let n = 0; n < boot; n++) bootSeed = runStream();
  const stream = splitmix64(bootSeed);
  const word = () => Number(stream() >> 32n);
  const hex = (v) => v.toString(16).padStart(8, '0');
  const words = (n) => Array.from({ length: n }, word);
  const hw = words(4).map(hex).join(' ');
  const fill = words(3).map((w) => hex(w).match(/../g).reverse().join('')).join('').slice(0, 22);
  const arduino = words(4).map((w) => w % 1000000).join(' ');
  const seededDraw = padAdc ? newlibRandom(padAdc) : word;
  const seeded = Array.from({ length: 3 }, seededDraw).map((w) => w % 1000000).join(' ');
  const isr = words(4).map(hex).join(' ');
  return { hw: `hw ${hw}`, fill: `fill ${fill}`, arduino: `arduino ${arduino}`, 'seeded-adc': `seeded-adc adc=${padAdc} ${seeded}`, isr: `isr n=4 ctx=1 ${isr}`, tasks: words(64).map(hex) };
}
const SEEDED_LINES = ['hw', 'fill', 'arduino', 'seeded-adc', 'isr'];
/* esp-emu 芯片上随运行种子变的行（浮空焊盘读数非 0 时 seeded-adc 之后是 newlib 的序列，见 expectedRandomLines） */
const FOLLOWS_SEED = SEEDED_LINES.filter((label) => label !== 'seeded-adc');
const serialLines = (serial, label) => serial.split(/\r?\n/).filter((line) => line.startsWith(`${label} `));
/* 两个任务的那两行：各自所在的核与取到的数 */
const taskDraws = (serial) => [0, 1].map((n) => {
  const m = new RegExp(`^task${n} core=(\\d)((?: [0-9a-f]{8}){32})\\r?$`, 'm').exec(serial);
  assert.ok(m, `task${n} line printed`);
  return { core: Number(m[1]), values: m[2].trim().split(' ') };
});
function assertTaskDraws(serial, stream, cores) {
  const [a, b] = taskDraws(serial);
  assert.deepEqual([a.core, b.core], cores);
  assert.deepEqual([...a.values, ...b.values].sort(), [...stream].sort(), 'together the two tasks drew exactly the next 64 numbers of the sequence');
  for (const { values } of [a, b]) {
    const at = values.map((v) => stream.indexOf(v));
    assert.deepEqual(at, [...at].sort((x, y) => x - y), 'each task got its numbers in sequence order');
  }
}

async function checkSeededRandom(fqbn, cores) {
  const ctx = await createContext({ quiet: true });
  const artifact = await prepareSimulation(ctx, { sketch: sketch('esp_random'), fqbn, wired: true });
  const led = { id: 'led', type: 'led', pins: { pin: 'GPIO5' } };
  const go = (seed, stimuli = []) => simulate(ctx, { artifact, duration: '400ms', circuit: { devices: [led], stimuli }, ...(seed === undefined ? {} : { seed }) });
  const SEED = 20261111;

  /* 同一种子两次：串口逐字节相同（含做完全部取数时的 micros），带固件时刻的串口时间线也相同；每一行都等于由种子算出的期望值 */
  const first = await go(SEED); const again = await go(SEED);
  assert.match(first.serial, /done/);
  assert.equal(again.serial, first.serial, 'same seed, same bytes');
  assert.deepEqual(again.serialTimeline, first.serialTimeline, 'same seed, same firmware times');
  assert.deepEqual(first.random, { level: 'library', via: 'hal-shim', seed: SEED });
  /* 固件读到的浮空焊盘（12 位读数）；非 0 才走 newlib 那条路，这条用例要的正是它 */
  const padAdc = Number(/^seeded-adc adc=(\d+) /m.exec(first.serial)?.[1]);
  assert.ok(Number.isInteger(padAdc) && padAdc > 0 && padAdc <= 4095, `floating pad read ${padAdc}`);
  const lines = (seed, boot) => expectedRandomLines(seed, boot, { padAdc });
  const expected = lines(SEED, 1);
  for (const label of SEEDED_LINES) assert.deepEqual(serialLines(first.serial, label), [expected[label]], label);
  assertTaskDraws(first.serial, expected.tasks, cores);
  const [ctor] = serialLines(first.serial, 'ctor');
  assert.match(ctor, /^ctor [0-9a-f]{8} [0-9a-f]{8}$/);

  /* 另一个种子：取 esp_random 的每一行都不同；全局构造函数里取的（取种子之前）与 randomSeed(浮空焊盘) 之后的 newlib 序列不随种子变 */
  const other = await go(7);
  for (const label of FOLLOWS_SEED) assert.notDeepEqual(serialLines(other.serial, label), serialLines(first.serial, label), label);
  assert.deepEqual(serialLines(other.serial, 'seeded-adc'), serialLines(first.serial, 'seeded-adc'));
  for (const label of SEEDED_LINES) assert.deepEqual(serialLines(other.serial, label), [lines(7, 1)[label]], label);
  assertTaskDraws(other.serial, lines(7, 1).tasks, cores);
  assert.deepEqual(serialLines(other.serial, 'ctor'), [ctor]);
  assert.equal(other.random.seed, 7);

  /* 不给种子：用固定默认值，两次相同，结果如实报告用的是哪个种子 */
  const unseeded = await go(); const unseededAgain = await go();
  assert.equal(unseededAgain.serial, unseeded.serial, 'no seed, same bytes');
  assert.deepEqual(unseeded.random, { level: 'library', via: 'hal-shim', seed: 0 });
  for (const label of SEEDED_LINES) assert.deepEqual(serialLines(unseeded.serial, label), [lines(0, 1)[label]], label);

  /* 关电再开电：第二次启动取到另一个种子，序列不同；第一次启动与不断电的那次相同；整次运行跑两遍逐字节相同 */
  const cycle = [{ at: '150ms', power: false }, { at: '200ms', power: true }];
  const cycled = await go(SEED, cycle); const cycledAgain = await go(SEED, cycle);
  assert.equal(cycled.boot.starts, 2);
  assert.equal(cycled.serial.match(/done/g)?.length, 2, cycled.serial.slice(-300));
  const second = lines(SEED, 2);
  for (const label of SEEDED_LINES) assert.deepEqual(serialLines(cycled.serial, label), [expected[label], second[label]], label);
  for (const label of FOLLOWS_SEED) assert.notEqual(second[label], expected[label], label);
  assert.deepEqual(serialLines(cycled.serial, 'ctor'), [ctor, ctor]);
  assert.equal(cycledAgain.serial, cycled.serial, 'same seed and stimuli, same bytes across the power cycle');
}

test('ESP32-C3: hardware random numbers follow the run seed (esp_random, esp_fill_random, random(), global constructor, timer ISR, two tasks, power cycle)', { skip: !enabled }, () => checkSeededRandom('esp32:esp32:esp32c3', [0, 0]));

test('ESP32-S3: hardware random numbers follow the run seed (esp_random, esp_fill_random, random(), global constructor, timer ISR, both cores, power cycle)', { skip: !enabled }, () => checkSeededRandom('esp32:esp32:esp32s3', [0, 1]));

/* 经典 ESP32 走 QEMU（墙钟）：同一份替身，随机数序列同样由种子决定；时序跟着宿主墙钟，不可复现（clock.controlled false），所以不比 micros 行。
 * QEMU 上这个草图的硬件定时器中断不触发（isr n=0），中断那一行不比 */
test('ESP32 classic (QEMU): the random sequence follows the run seed although the clock is the wall clock', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const artifact = await prepareSimulation(ctx, { sketch: sketch('esp_random'), fqbn: 'esp32:esp32:esp32', wired: true });
  const go = (seed) => simulate(ctx, { artifact, duration: '30s', until: 'done', seed, circuit: { devices: [{ id: 'led', type: 'led', pins: { pin: 'GPIO5' } }] } });
  const first = await go(20261111); const again = await go(20261111);
  assert.deepEqual([first.stoppedBy, first.clock.controlled], ['until', false]);
  assert.deepEqual(first.random, { level: 'library', via: 'hal-shim', seed: 20261111 });
  const expected = expectedRandomLines(20261111, 1);
  for (const label of ['hw', 'fill', 'arduino', 'seeded-adc']) {
    assert.deepEqual(serialLines(first.serial, label), [expected[label]], label);
    assert.deepEqual(serialLines(again.serial, label), [expected[label]], label);
  }
  assert.deepEqual(serialLines(again.serial, 'ctor'), serialLines(first.serial, 'ctor'));
});

/* TFT_eSPI 的屏配置走构建属性（库的 USER_SETUP_LOADED 机制）；USE_FSPI_PORT：TFT_eSPI 2.5.43 在 core 3.x 的 S3 上默认端口号算错（FSPI=0），真机同样崩溃 */
const TFT_SETUP = ['USER_SETUP_LOADED', 'ILI9341_DRIVER', 'TFT_MOSI=11', 'TFT_SCLK=12', 'TFT_CS=10', 'TFT_DC=9', 'TFT_RST=-1', 'USE_FSPI_PORT',
  'LOAD_GLCD', 'LOAD_FONT2', 'LOAD_FONT4', 'LOAD_GFXFF', 'SMOOTH_FONT', 'SPI_FREQUENCY=27000000'].map((d) => `-D${d}`).join(' ');

test('ESP32-S3: TFT_eSPI print/drawString/drawNumber text with position, size, datum and colour; sprite text reported as unobservable', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, {
    sketch: sketch('esp_tft_text'), fqbn: 'esp32:esp32:esp32s3', duration: '2s', properties: [`compiler.cpp.extra_flags=${TFT_SETUP}`],
    circuit: {
      devices: [{ id: 'led', type: 'led', pins: { pin: 'GPIO2' } }],
      expect: [{ text: '*', path: 'text', equals: 'Bye' }, { text: '*', path: 'draws', min: 6 }],
      probes: [{ text: '*', path: 'shown', at: '800ms' }],
    },
  });
  assert.match(r.serial, /tft-text-1[\s\S]*tft-text-2/);
  assert.deepEqual(r.checks.map((c) => [c.ok, c.level]), [[true, 'library'], [true, 'library']]);
  assert.deepEqual([r.text.level, r.text.via, r.text.libraries, r.text.blind.map((b) => b.library)], ['library', 'text-takeover', ['tft-espi'], ['tft-espi-sprite']]);
  /* TFT_eSPI 直接写 SPI 寄存器：文字看得见，但归不到哪块屏 */
  assert.deepEqual(r.text.surfaces.map((s) => [s.surface, s.devices, s.buffered]), [['tft-espi#1', [], false]]);
  assert.ok(r.warnings.some((w) => w.driver === 'tft-espi'), 'the panel bypass is still reported');
  const pick = (runs) => runs.map((x) => [x.text, x.x, x.y, x.width, x.height, x.scale, x.anchor, x.color]);
  /* GLCD 放大 2 倍：每字 12×16，print 与 println 接成一段、换行后 "Lives" 在 y=16；字库 4 高 26；
     drawNumber 居中基准 (120, 120)、字库 2 每字 8 宽 16 高 → 左上 (112, 112)；FreeSans9pt7b 左上基准 (10, 150) → 基线 y=163、行高 yAdvance 22；sprite 里的 "hidden" 不出现 */
  assert.deepEqual(pick(r.probes[0].values[0].value), [
    ['Score: 3', 0, 0, 96, 16, [2, 2], 'top-left', 0xffff],
    ['Lives', 0, 16, 60, 16, [2, 2], 'top-left', 0xffff],
    ['GAME OVER', 10, 60, 144, 26, [1, 1], 'top-left', 0xffe0],
    ['42', 112, 112, 16, 16, [1, 1], 'top-left', 0xffe0],
    ['Free', 10, 163, 37, 22, [1, 1], 'baseline', 0xffe0],
  ]);
  /* fillScreen 清屏后只剩 "Bye"（字库 2，绿色） */
  assert.deepEqual(pick(r.text.surfaces[0].shown), [['Bye', 0, 0, 22, 16, [1, 1], 'top-left', 0x07e0]]);
});

/* 真实项目的顺序：pinMode(OUTPUT) 先输出 0（开机毛刺），再写 HIGH 静音；约 2.1 s 起按响 500 ms / 停 1500 ms 拉低 */
test('ESP32-C3: an active-low buzzer held LOW is on, not a 0 % duty signal made of the pinMode glitch and the first beep', { skip: !enabled }, async () => {
  const r = await run('esp_beep_active_low', 'esp32:esp32:esp32c3', {
    devices: [{ id: 'bz', type: 'led', pins: { pin: 'GPIO10' }, activeLow: true }],
    expect: [
      { pin: 'GPIO10', path: 'level', from: '2200ms', to: '2550ms', mode: 'always', equals: 0 },
      { device: 'bz', path: 'on', from: '2200ms', to: '2550ms', mode: 'always', equals: true },
      { device: 'bz', path: 'dutyPct', from: '2150ms', to: '4050ms', every: '50ms', mode: 'always', equals: null },
      { device: 'bz', path: 'frequencyHz', from: '2150ms', to: '4050ms', every: '50ms', mode: 'always', equals: 0 },
      { device: 'bz', path: 'dutyPct', from: '4200ms', to: '5500ms', every: '100ms', mode: 'always', near: [25, 0.5] },
      { device: 'bz', path: 'frequencyHz', from: '4200ms', to: '5500ms', every: '100ms', mode: 'always', near: [0.5, 0.01] },
      { device: 'bz', path: 'on', at: '4300ms', equals: true },
      { device: 'bz', path: 'on', at: '5000ms', equals: false },
    ],
  }, '5600ms');
  assert.match(r.serial, /ALARM=1/);
  for (const c of r.checks) assert.equal(c.ok, true, JSON.stringify(c));
});

test('ESP32-C3: power cycle boots the firmware again and MCU-powered devices start clean', { skip: !enabled }, async () => {
  const r = await run('esp_libs', 'esp32:esp32:esp32c3', {
    devices: [{ id: 'lcd', type: 'hd44780-i2c', pins: { sda: 'GPIO8', scl: 'GPIO9' } }],
    stimuli: [{ at: '3s', power: false }, { at: '3100ms', power: true }],
    expect: [{ at: '3050ms', device: 'lcd', path: 'lines.0', matches: '^ +$' }],
  }, '6s');
  assert.equal(r.serial.match(/boot\r?\n/g)?.length, 2, r.serial.slice(-200));
  assert.equal(r.devices.lcd.state.lines[0].trim(), 'esp lcd');
});

test('ESP32 classic (QEMU): power cycle restarts the process and the firmware', { skip: !enabled }, async () => {
  const r = await run('esp_libs', 'esp32:esp32:esp32', {
    devices: [{ id: 'lcd', type: 'hd44780-i2c', pins: { sda: 'GPIO8', scl: 'GPIO9' } }],
    stimuli: [{ at: '7s', power: false }, { at: '7500ms', power: true }],
  }, '14s');
  assert.equal(r.serial.match(/boot\r?\n/g)?.length, 2, r.serial.slice(-200));
});

/* 经典 ESP32（QEMU 没有射频模型）接 wifi-ap 启动前失败只取决于能力表，与固件无关：离线断言在 capabilities.test.mjs；
 * 真实 Wi-Fi 固件在经典 ESP32 上启动前失败的证据在 boards.test.mjs */

test('CLI: circuit file, NDJSON event stream, live stimuli on stdin and exit code on a failed check', { skip: !enabled }, async () => {
  const fs = await import('node:fs'); const os = await import('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iterb-cli-'));
  const file = path.join(dir, 'circuit.json'); const events = path.join(dir, 'events.ndjson');
  fs.writeFileSync(file, JSON.stringify({
    devices: [{ id: 'btn', type: 'button', pins: { pin: 'D2' } }, { id: 'led', type: 'led', pins: { pin: 'D13' } }],
    expect: [{ device: 'btn', path: 'presses', equals: 1 }],
  }));
  const bin = path.join(HERE, '..', '..', 'bin', 'iterb.mjs');
  const args = [bin, 'sim', sketch('gpio'), '-b', 'arduino:avr:uno', '--duration', '1500ms', '--circuit', file, '--events', events, '--stdin', '--realtime', '--json'];
  const ok = await new Promise((resolve) => {
    const child = spawn(process.execPath, args, { stdio: ['pipe', 'pipe', 'ignore'] });
    let out = ''; child.stdout.on('data', (c) => { out += c; });
    child.on('close', (code) => resolve({ code, out }));
    /* --realtime 让固件运行约 1.5 秒，够这条实时指令在运行中到达 */
    setTimeout(() => child.stdin.end('{"device":"btn","action":"hold","ms":50}\n'), 800);
  });
  assert.equal(ok.code, 0, ok.out);
  const data = JSON.parse(ok.out).data;
  assert.equal(data.devices.btn.state.presses, 1);
  const lines = fs.readFileSync(events, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(lines.some((e) => e.device === 'btn' && e.kind === 'press'));
  const failed = spawnSync(process.execPath, [bin, 'sim', sketch('gpio'), '-b', 'arduino:avr:uno', '--duration', '100ms', '--circuit', file, '--json'], { encoding: 'utf8' });
  assert.equal(failed.status, 1);
  assert.equal(JSON.parse(failed.stdout).error.code, 'SIM_EXPECTATION_FAILED');
});

/* esp-emu 1.2.0 起模拟器自己的日志经胶水层的 console 输出（Node 里 console.log 写 stdout）：--json 的 stdout 仍只有一个信封，日志是运行日志——
 * 只在 --verbose 时作为 NDJSON 的 verbose 事件出现在 stderr，不带 --verbose 时哪里都不出现；接电路（装了 ELF）的运行同样 */
test("esp-emu's own log never reaches stdout: --json stays one envelope, the log lines are verbose events on stderr", { skip: !enabled }, async () => {
  const fs = await import('node:fs'); const os = await import('node:os');
  const bin = path.join(HERE, '..', '..', 'bin', 'iterb.mjs');
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'iterb-emulog-')), 'circuit.json');
  fs.writeFileSync(file, JSON.stringify({ devices: [{ id: 'led', type: 'led', pins: { pin: 'GPIO6' } }] }));
  for (const circuit of [[], ['--circuit', file]]) {
    const base = [bin, 'sim', sketch('esp_timing'), '-b', 'esp32:esp32:esp32c3', '--duration', '300ms', ...circuit, '--json'];
    const verbose = spawnSync(process.execPath, [...base, '--verbose'], { encoding: 'utf8' });
    assert.equal(verbose.status, 0, verbose.stderr.slice(-2000));
    assert.equal(JSON.parse(verbose.stdout).ok, true, 'stdout is exactly one JSON envelope');
    const events = verbose.stderr.trim().split('\n').map((l) => JSON.parse(l));
    const logLines = events.filter((e) => e.type === 'verbose' && e.message.startsWith('esp-emu: ['));
    assert.ok(logLines.some((e) => /ROM ELF/.test(e.message)), `emulator log as verbose events: ${JSON.stringify(logLines.slice(0, 3))}`);
    const quiet = spawnSync(process.execPath, base, { encoding: 'utf8' });
    assert.equal(JSON.parse(quiet.stdout).ok, true);
    assert.doesNotMatch(quiet.stdout + quiet.stderr, /esp_emu::/);
  }
});

/* 无头 esp-emu 的循环每 8 ms 让出事件循环：开着 CPU 采样时运行中的 simtime 照样送得出来，宿主的 abort 在运行中途生效（不让出时两者都要等整段跑完） */
test('ESP32-C3 headless esp-emu with cpu sampling: simtime while running, a host abort stops it mid-run', { skip: !enabled }, async () => {
  const events = [];
  const ac = new AbortController();
  const ctx = await createContext({ quiet: true, onEvent: (e) => {
    events.push(e);
    if (e.type === 'simtime' && e.virtualMs > 0 && e.virtualMs < e.targetMs) ac.abort();
  } });
  const r = await simulate(ctx, { sketch: sketch('esp_timing'), fqbn: 'esp32:esp32:esp32c3', duration: '60s', cpu: true, signal: ac.signal });
  const times = events.filter((e) => e.type === 'simtime');
  assert.ok(times.length >= 2, `simtime events ${JSON.stringify(times)}`);
  assert.ok(times.every((e) => e.clock === 'virtual' && e.targetMs === 60_000));
  assert.ok(r.simulatedMs < 60_000, `ran ${r.simulatedMs} ms`);
  assert.equal(r.cpu.level, 'sampled');
  assert.ok(r.cpu.samples > 0);
});
