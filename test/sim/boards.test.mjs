/**
 * [INPUT]: 依赖 src/index 的 simulate/createContext，./follow 的 followFirmware（墙钟引擎跟随固件进度注入），test/sim/sketches 下的真实固件，联网安装平台与库（首次）。
 * [OUTPUT]: 创客常用板的端到端证据：Mega、Leonardo、ESP32 全系、XIAO RP2040 上外设世界的数据与固件意图一致；真实 FastLED、DHT、pulseIn、VC0706 经替身接管后的数据；ESP32 单核与双核的仿真时钟与固件 millis() 是同一个时钟；Serial1 写出的字节按波特率到达设备，write 在 FIFO 满后阻塞、flush 等到最后一个停止位；接不了的组合启动前就失败（含链接审计）。
 *           没有芯片分支的接管路径（DHT/pulseIn、Serial1、链接审计的 ble/parlio 规则）每种芯片架构只留一块（C3/S3/经典，或 C6 一份真实 ELF），C5/C6/H2/P4 只跑各自的逐芯片冒烟与用到芯片独有表项的用例；
 *           只取决于能力表的判定（C6 接 BLE 手机）在离线 capabilities.test.mjs。
 * [POS]: test/sim 的板卡矩阵回归；ITERB_E2E=1（npm run test:sim）才运行。设备协议本身的证据在 firmware.test.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, install, simCapabilities, simulate } from '../../src/index.mjs';
import { adcReadingOk, adcSpecText } from './esp-adc-spec.mjs';
import { followFirmware } from './follow.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const enabled = process.env.ITERB_E2E === '1';
const sketch = (name) => path.join(HERE, 'sketches', name);

async function run(name, board, circuit, duration, until) {
  const ctx = await createContext({ quiet: true });
  return simulate(ctx, { sketch: sketch(name), fqbn: board, duration, circuit, ...(until ? { until } : {}) });
}

/* 经典 ESP32 走 QEMU，仿真时间就是墙钟：只是启动到 setup() 空闲时就约 3.3 s，宿主忙时更久，固定时长里固件走到哪一步随宿主负载变。
 * 断言“固件走到了某处”的用例等固件自己的标记（until），时长只是防挂死的上限 */
const QEMU_HANG_CAP = '60s';
async function runQemuUntil(name, circuit, marker) {
  const r = await run(name, 'esp32:esp32:esp32', circuit, QEMU_HANG_CAP, marker);
  assert.equal(r.stoppedBy, 'until', `the firmware never printed "${marker}" within ${QEMU_HANG_CAP}: ${r.serial.slice(-300)}`);
  return r;
}

const near = (actual, want, tolerance, label) => assert.ok(Math.abs(actual - want) <= tolerance, `${label}: ${actual}, want ${want}`);

test('Mega: Servo on Timer5, tone on Timer2, PWM on Timer0/1/3/4 land on the right pins', { skip: !enabled }, async () => {
  const r = await run('mega_periph', 'arduino:avr:mega', {
    devices: [
      { id: 'btn', type: 'button', pins: { pin: 'D2' } },
      { id: 'led', type: 'led', pins: { pin: 'D13' } },
      { id: 'arm', type: 'servo', pins: { signal: 'D22' } },
      { id: 'spk', type: 'speaker', pins: { pin: 'D30' } },
      ...['D4', 'D11', 'D5', 'D6'].map((pin) => ({ id: `pwm${pin}`, type: 'led', pins: { pin } })),
      { id: 'imu', type: 'i2c-regs', pins: { sda: 'D20', scl: 'D21' }, address: '0x68', registers: { '0x75': '0x71' } },
      { id: 'tft', type: 'st7789', pins: { mosi: 'D51', sck: 'D52', cs: 'D53', dc: 'D49', rst: 'D48' } },
      { id: 'pot', type: 'analog', pins: { pin: 'A0' }, volts: 2.5 },
    ],
    stimuli: [{ at: '2900ms', device: 'btn', action: 'press' }],
  }, '3s');
  assert.match(r.serial, /who=71/);
  assert.match(r.serial, /a0=51\d/);
  assert.match(r.serial, /ready/);
  near(r.devices.arm.state.angle, 90, 1, 'servo angle');
  near(r.devices.spk.state.frequencyHz, 1000, 10, 'tone');
  for (const [pin, freq] of [['D4', 976], ['D11', 490], ['D5', 490], ['D6', 490]]) {
    near(r.devices[`pwm${pin}`].state.dutyPct, 25, 1.5, `${pin} duty`);
    near(r.devices[`pwm${pin}`].state.frequencyHz, freq, 15, `${pin} freq`);
  }
  assert.equal(r.devices.led.state.on, true);
  assert.equal(Buffer.from(r.devices.tft.state.frame.data, 'base64').readUInt16BE(0), 0x07e0, 'panel is green');
});

test('Leonardo: USB CDC serial, Servo, tone, Wire, SPI, ADC, USART1 and console input', { skip: !enabled }, async () => {
  const r = await run('leo_periph', 'arduino:avr:leonardo', {
    devices: [
      { id: 'btn', type: 'button', pins: { pin: 'D12' } },
      { id: 'led', type: 'led', pins: { pin: 'D13' } },
      { id: 'arm', type: 'servo', pins: { signal: 'D9' } },
      { id: 'spk', type: 'speaker', pins: { pin: 'D4' } },
      { id: 'cam', type: 'vc0706', pins: { tx: 'D1', rx: 'D0' } },
      { id: 'imu', type: 'i2c-regs', pins: { sda: 'D2', scl: 'D3' }, address: '0x68', registers: { '0x75': '0x71' } },
      { id: 'tft', type: 'st7789', pins: { mosi: 'D16', sck: 'D15', cs: 'D10', dc: 'D8', rst: 'D7' } },
      { id: 'pot', type: 'analog', pins: { pin: 'A0' }, volts: 2.5 },
    ],
    stimuli: [{ at: '3500ms', device: 'btn', action: 'press' }, { at: '3500ms', console: 'Q' }],
  }, '4s');
  assert.match(r.serial, /usb-cdc/);
  assert.match(r.serial, /who=71/);
  assert.match(r.serial, /a0=51\d/);
  assert.match(r.serial, /VC0703 1\.00/, 'USART1 reply is forwarded to USB');
  assert.match(r.serial, /ready/);
  assert.match(r.serial, /echo:Q/);
  near(r.devices.arm.state.angle, 90, 1, 'servo angle');
  near(r.devices.spk.state.frequencyHz, 1000, 10, 'tone');
  assert.equal(r.devices.led.state.on, true);
  assert.equal(Buffer.from(r.devices.tft.state.frame.data, 'base64').readUInt16BE(0), 0x07e0, 'panel is green');
  assert.doesNotMatch(r.serial, /V\x00\x11/, 'the command going out on USART1 is device traffic, not user serial');
});

test('Leonardo: analogWrite on a Timer0 pin (D3 and I2C SCL share it, so run without Wire devices)', { skip: !enabled }, async () => {
  const r = await run('leo_periph', 'arduino:avr:leonardo', { devices: [{ id: 'pwm', type: 'led', pins: { pin: 'D3' } }] }, '1s');
  assert.match(r.serial, /usb-cdc/);
  assert.ok(r.devices.pwm.state.transitions > 0, 'D3 toggles');
});

const espPeriph = (adcPin) => ({
  devices: [
    { id: 'led', type: 'led', pins: { pin: 'GPIO5' } },
    { id: 'pwm', type: 'led', pins: { pin: 'GPIO6' } },
    { id: 'strip', type: 'ws2812', pins: { din: 'GPIO3' }, count: 2 },
    { id: 'imu', type: 'i2c-regs', pins: { sda: 'GPIO8', scl: 'GPIO9' }, address: '0x68', registers: { '0x75': '0x71' } },
    { id: 'pot', type: 'analog', pins: { pin: adcPin }, volts: 1.25 },
    { id: 'tft', type: 'st7789', pins: { mosi: 'GPIO11', sck: 'GPIO10', cs: 'GPIO12', dc: 'GPIO13' } },
  ],
});

/* 1.25 V 读成的毫伏：esp-emu 芯片上 Arduino 核心经 IDF 曲线校准读模拟器焊盘，按芯片规格书的 12 dB 校准误差判（esp-adc-spec.mjs），不抄某次运行的读数；
 * 经典 ESP32（QEMU）由替身原样回主机给的毫伏，所以正好 1250。
 * H2 在 esp-emu 1.2.0 上因模拟 eFuse 块版本 v0.01 拿不到校准、读 0（espressif/esp-emulator#77），1.3.0 修好，与其他芯片同样按规格书判。 */
const ADC_CHIP = { 'esp32-c5': 'esp32c5', 'esp32-c6': 'esp32c6', 'esp32-h2': 'esp32h2', 'esp32-p4': 'esp32p4', 'xiao-esp32c3': 'esp32c3', 'xiao-esp32s3': 'esp32s3' };
async function checkEspFamily(board, total, adcPin = 'GPIO1') {
  const r = await run('esp_periph', board, espPeriph(adcPin), total);
  assert.match(r.serial, /who=71/);
  const mv = Number(/mv=(?:E \(\d+\) adc_cali: .*\r?\n)?(\d+)\r?\n/.exec(r.serial)?.[1]);
  const chip = ADC_CHIP[board];
  if (chip) assert.ok(adcReadingOk(chip, 1250, mv), `${board}: read ${mv} mV, want ${adcSpecText(chip, 1250)}`);
  else assert.equal(mv, 1250, `${board} (QEMU shim returns the host millivolts)`);
  assert.match(r.serial, /ready/);
  assert.deepEqual(r.devices.strip.state.pixels, [[9, 8, 7], [100, 0, 200]]);
  near(r.devices.pwm.state.dutyPct, 25, 1, 'PWM duty');
  assert.equal(r.devices.tft.state.on, true);
}

for (const board of ['esp32-c5', 'esp32-c6', 'esp32-h2', 'esp32-p4', 'xiao-esp32c3', 'xiao-esp32s3']) {
  test(`${board}: Wire, SPI, LEDC, RMT and ADC through the shim`, { skip: !enabled }, () => checkEspFamily(board, '3s', board === 'esp32-p4' ? 'GPIO16' : 'GPIO1'));
}

test('m5stack-core (QEMU): Wire, SPI, LEDC, RMT and ADC through the shim', { skip: !enabled }, () => checkEspFamily('m5stack-core', '10s', 'GPIO32'));

/* ESP32-S2 没有模拟器（编译、烧录不受影响）：能力查询不编译就给出答案，simulate 编译后报 SIM_UNSUPPORTED，不静默。 */
test('esp32:esp32:esp32s2: simCapabilities says there is no simulator', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  await install(ctx, 'esp32:esp32:esp32s2');
  const caps = await simCapabilities(ctx, { fqbn: 'esp32:esp32:esp32s2' });
  assert.equal(caps.engine, null);
  assert.equal(caps.circuit.code, 'SIM_UNSUPPORTED');
});

test('ESP32-S2: simulate reports SIM_UNSUPPORTED after the build', { skip: !enabled }, async () => {
  await assert.rejects(run('esp_periph', 'esp32-s2', espPeriph('GPIO1'), '1s'), (e) => e.code === 'SIM_UNSUPPORTED');
});

/* ESP8266 走受控虚拟时钟 WASM 引擎（esp8266-wasm）：支持无头与接电路仿真 */
test('esp8266:esp8266:nodemcuv2: simCapabilities reports esp8266-wasm with controlled clock and circuit support', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  await install(ctx, 'esp8266:esp8266:nodemcuv2');
  const caps = await simCapabilities(ctx, { fqbn: 'esp8266:esp8266:nodemcuv2' });
  assert.equal(caps.engine, 'esp8266-wasm');
  assert.deepEqual(caps.clock, { controlled: true });
  assert.equal(caps.circuit.supported, true);
  assert.ok(caps.capabilities.includes('wifi') && caps.deviceTypes.includes('wifi-ap'));
});

test('NodeMCU (esp8266-wasm): simulate runs gpio sketch on controlled clock', { skip: !enabled }, async () => {
  const r = await run('gpio', 'nodemcu', null, '500ms');
  assert.equal(r.engine, 'esp8266-wasm');
  assert.equal(r.clock.controlled, true);
});

/* C6 上接虚拟手机（ble-central）启动前失败只取决于能力表（C6 的 BLE 栈不走 VHCI，CHIP_CAPS 没有 ble），与固件无关：离线断言在 capabilities.test.mjs */

/* 经典 ESP32 现跑在 esp-emu 上，完整支持 Wi-Fi STA 连虚拟局域网 */
const JUST_A_LED = { devices: [{ id: 'led', type: 'led', pins: { pin: 'GPIO5' } }] };

test('ESP32 classic (esp-emu): Wi-Fi joins the virtual LAN', { skip: !enabled }, async () => {
  const r = await run('esp_wifi', 'esp32:esp32:esp32', {
    devices: [{ id: 'net', type: 'wifi-ap', ssid: 'lab-net', password: 'secret-pass', dns: { 'device.lan': '10.0.0.5' }, http: { '/hello': 'world' }, udpEcho: [7777] }],
  }, '10s');
  assert.equal(r.engine, 'esp-emu');
  assert.match(r.serial, /http=world/);
});

/* ble 阻断规则对 C5/C6/H2 相同（link-audit.mjs 的规则表，逐芯片判定由离线 audit.test.mjs 覆盖）；真实 NimBLE ELF 的证据留 C6 一块 */
test('esp32-c6: BLE firmware fails up front instead of looping on "NimBLE: Received status 0"', { skip: !enabled }, async () => {
  await assert.rejects(run('esp_ble', 'esp32-c6', JUST_A_LED, '1s'), (e) => e.code === 'SIM_FIRMWARE_UNSUPPORTED' && /NimBLE/.test(e.message));
});

test('ESP32-C6: Wi-Fi joins the virtual LAN', { skip: !enabled }, async () => {
  const r = await run('esp_wifi', 'esp32-c6', {
    devices: [{ id: 'net', type: 'wifi-ap', ssid: 'lab-net', password: 'secret-pass', dns: { 'device.lan': '10.0.0.5' }, http: { '/hello': 'world' }, udpEcho: [7777] }],
  }, '14s');
  assert.match(r.serial, /http=world/);
});

/* ---------------- 真实 FastLED：IDF RMT 发送 API 由替身接管，四帧连发不串 ---------------- */
const STRIP = { devices: [{ id: 'strip', type: 'ws2812', pins: { din: 'GPIO4' }, count: 3 }] };

function checkFastLed(name, board, total) { return checkStrip(run(name, board, STRIP, total)); }
async function checkStrip(running) {
  const r = await running;
  assert.match(r.serial, /shown/);
  assert.doesNotMatch(r.serial, /ChannelManager: Timeout/);
  const { pixels, frames, errors } = r.devices.strip.state;
  assert.deepEqual(pixels, [[10, 20, 30], [200, 0, 100], [1, 2, 6]]);
  assert.deepEqual({ frames, errors }, { frames: 4, errors: 0 });
  assert.equal(r.warnings, undefined);
}

/* 停在 "shown" 上时四帧都已放完：经典 ESP32 的替身每帧等主机放完再返回（hostlink 的 R 帧确认位），QEMU 串口批量到达也不会让文字跑到灯带前面 */
test('ESP32 classic (QEMU): real FastLED drives the strip through the RMT takeover', { skip: !enabled }, () => checkStrip(runQemuUntil('fastled_strip', STRIP, 'shown')));

test('ESP32-S3: real FastLED drives the strip through the RMT takeover', { skip: !enabled }, () => checkFastLed('fastled_strip', 'esp32:esp32:esp32s3', '3s'));

/* FastLED 3.10.8 在 RISC-V 芯片上自身编不过（声明与定义的 noexcept 不一致，arduino-cli 同样报错）；库自带的 FL_NO_EXCEPT 覆盖能绕过，sketch 的 build_opt.h 里给 */
test('ESP32-C3: FastLED with the library\'s own FL_NO_EXCEPT override drives the strip', { skip: !enabled }, () => checkFastLed('fastled_c3', 'esp32:esp32:esp32c3', '3s'));

/* C5/C6/H2/P4 上 FastLED 选并行 IO 驱动是库自身的行为，parlio 规则对这几块芯片相同（judgeSymbols 由离线 audit.test.mjs 覆盖）；真实 ELF 的证据留 C6 一块 */
test('esp32-c6: FastLED picks the parallel-IO driver, so a strip fails up front', { skip: !enabled }, async () => {
  await assert.rejects(run('fastled_c3', 'esp32-c6', STRIP, '1s'), (e) => e.code === 'SIM_DEVICE_UNSUPPORTED' && e.details.driver === 'parlio');
});

test('UNO and Pico: the same FastLED firmware needs no takeover, its waveform is decoded from real edges', { skip: !enabled }, async () => {
  const uno = await run('fastled_strip', 'arduino:avr:uno', { devices: [{ id: 'strip', type: 'ws2812', pins: { din: 'D4' }, count: 3 }] }, '300ms');
  const pico = await run('fastled_strip', 'rp2040:rp2040:rpipico', { devices: [{ id: 'strip', type: 'ws2812', pins: { din: 'GP4' }, count: 3 }] }, '1500ms');
  for (const r of [uno, pico]) {
    assert.deepEqual(r.devices.strip.state.pixels, [[10, 20, 30], [200, 0, 100], [1, 2, 6]]);
    assert.equal(r.devices.strip.state.frames, 4);
  }
});

/* 符号来自真实链接：固件引用了绕开替身的 IDF 驱动，受影响的设备启动前报错，其余情况写进 warnings */
for (const [driver, devices] of [
  ['spi-device', [{ id: 'd', type: 'st7789', pins: { mosi: 'GPIO11', sck: 'GPIO10', cs: 'GPIO12', dc: 'GPIO13' } }]],
  ['i2c-idf', [{ id: 'd', type: 'ssd1306', pins: { sda: 'GPIO8', scl: 'GPIO9' } }]],
  ['i2s-legacy', [{ id: 'd', type: 'i2s-amp', pins: { bclk: 'GPIO4', ws: 'GPIO5', din: 'GPIO6' } }]],
  ['rmt-legacy', [{ id: 'd', type: 'ws2812', pins: { din: 'GPIO3' }, count: 1 }]],
]) {
  test(`ESP32-C3: ${driver} in the firmware fails up front when a device depends on it`, { skip: !enabled }, async () => {
    await assert.rejects(run('esp_idf_bypass', 'esp32:esp32:esp32c3', { devices }, '1s'), (e) => e.code === 'SIM_DEVICE_UNSUPPORTED' && e.details.driver === driver);
  });
}

/* 旧版 I2S 驱动自带“与新驱动冲突”的启动检查（弱引用 i2s_del_channel）：这个固件没用新驱动，设备构建照常进 setup()，仿真构建也必须如此。
 * 替身的新版 I2S 接管入口曾总在固件里，检查被骗成“冲突”，固件在 setup() 之前 abort（结果多一条 boot 警告）；接管入口按需链接之后两边一致 */
test('ESP32-C3: the same firmware with an unrelated device is not blocked, and every bypass is in warnings', { skip: !enabled }, async () => {
  const r = await run('esp_idf_bypass', 'esp32:esp32:esp32c3', JUST_A_LED, '500ms');
  assert.deepEqual(r.warnings.map((w) => w.driver).sort(), ['i2c-idf', 'i2s-legacy', 'rmt-legacy', 'spi-device']);
  assert.doesNotMatch(r.serial, /CONFLICT/);
  assert.match(r.serial, /linked/);
  assert.equal(r.boot.setup, true);
});

test('ESP32-C3: no warnings on a firmware that stays on the HAL', { skip: !enabled }, async () => {
  const r = await run('esp_periph', 'esp32:esp32:esp32c3', JUST_A_LED, '500ms');
  assert.equal(r.warnings, undefined);
});

/* ---------------- ESP32 族的时序器件：DHT 库入口与 pulseIn 交给主机，手写时序诚实拒绝 ---------------- */
const TIMED_DEVICES = {
  devices: [
    { id: 'air', type: 'dht', pins: { data: 'GPIO4' }, temperature: -12.3, humidity: 45.6 },
    { id: 'sonar', type: 'hcsr04', pins: { trig: 'GPIO5', echo: 'GPIO7' }, cm: 50 },
  ],
};

async function checkEspTiming(board, total) {
  const r = await run('esp_timing', board, TIMED_DEVICES, total);
  assert.match(r.serial, /t=-12\.3 h=45\.6 f=9\.9/);
  assert.match(r.serial, /us=2900\b/, 'pulseIn answers cm x 58 from the device model');
  assert.match(r.serial, /long=2900\b/);
  assert.match(r.serial, /short-timeout=0\b/, 'a timeout shorter than the echo times out');
  assert.match(r.serial, /no-trigger=0\b/, 'no echo without a trigger');
  assert.match(r.serial, /read=1 t2=-12\.3/);
  assert.equal(r.devices.air.state.reads, 2, 'the library caches reads inside 2 s; the forced read is the second one');
  assert.equal(r.devices.sonar.state.pings, 3);
}

/* DHT / pulseIn 接管没有芯片分支：单核 RISC-V（C3）、双核 Xtensa（S3，替身只轮询）、QEMU 墙钟（经典）各一块；C5/C6/H2/P4 各自的芯片差异由上面的逐芯片冒烟与 P4 时钟用例覆盖 */
for (const [board, total] of [['esp32:esp32:esp32c3', '5s'], ['esp32:esp32:esp32s3', '5s'], ['esp32:esp32:esp32', '10s']]) {
  test(`${board}: Adafruit DHT and pulseIn get their answers from the device models`, { skip: !enabled }, () => checkEspTiming(board, total));
}

/* 仿真时钟就是固件的时钟：固件在 millis() 每个 250 ms 整数倍翻转 GPIO6，主机时间线上的边沿落在同一时刻（容差 1 ms：millis 的分辨率加 loop 轮询）。
 * 双核的 S3、P4 曾经按“每批至少请求量”记时间：替身让两个核都转起来后 run_batch 的周期预算由两核平分，主机时钟比固件快一倍，固件在规定时长里只跑了一半 */
for (const board of ['esp32:esp32:esp32c3', 'esp32:esp32:esp32s3', 'esp32-p4']) {
  test(`${board}: firmware millis() and the simulation clock are the same clock`, { skip: !enabled }, async () => {
    const r = await run('esp_clock', board, { devices: [{ id: 'tick', type: 'led', pins: { pin: 'GPIO6' } }] }, '2100ms');
    /* setup() 里的 digitalWrite(LOW) 是第一个边沿（从未驱动到低），之后才是按 millis 翻转的边沿 */
    const edges = r.pins.filter((e) => e.pin === 'GPIO6').slice(1);
    assert.deepEqual(edges.map((e) => e.level), [1, 0, 1, 0, 1, 0, 1, 0], JSON.stringify(edges));
    edges.forEach((e, i) => near(e.ms, 250 * (i + 1), 1, `edge ${i + 1}`));
  });
}

/* 固件写出的串口字节在线上按波特率走：9600 波特一个字节 1.0417 ms，500 ms 写出的 64 字节到 566.7 ms 才全部到达（DFPlayer 的 play() 帧曾在同一毫秒内全部到达） */
test('ESP32-C3: Serial1 bytes reach the device at the baud rate, not all at the moment of the write', { skip: !enabled }, async () => {
  const r = await run('esp_uart_tx', 'esp32:esp32:esp32c3', {
    devices: [{ id: 'peer', type: 'uart-peer', pins: { tx: 'GPIO6', rx: 'GPIO7' }, baud: 9600 }],
    probes: [{ device: 'peer', path: 'received', at: '530ms' }, { device: 'peer', path: 'received', at: '600ms' }],
  }, '700ms');
  const [mid, end] = r.probes.map((p) => p.values[0].value);
  near(mid, Math.floor(30 / (10 / 9.6)), 1, 'bytes on the device 30 ms after the write: 30 ms / 1.0417 ms per byte, less the loop latency before the write');
  assert.equal(end, 64);
  assert.match(r.devices.peer.state.text, /^ABCDEFGHIJKLMNOPQRSTUVWXYZ/);
});

/* 发送侧的阻塞与 flush 按 IDF 的语义：没有发送环形缓冲时 write() 在全部字节进了 128 字节硬件 FIFO 才返回，flush() 忙等到最后一个停止位走完 */
test('ESP32-C3: Serial1.write blocks only once the 128-byte FIFO is full, and flush returns when the last stop bit is out', { skip: !enabled }, async () => {
  const r = await run('esp_uart_flush', 'esp32:esp32:esp32c3', {
    devices: [{ id: 'peer', type: 'uart-peer', pins: { tx: 'GPIO6', rx: 'GPIO7' }, baud: 9600 }],
  }, '1s');
  const byteUs = 1e7 / 9600;
  const [, small, big, flushed] = /small=(\d+) big=(\d+) flushed=(\d+)/.exec(r.serial).map(Number);
  assert.ok(small < byteUs, `64 bytes fit the FIFO: write returned after ${small} us`);
  /* 264 字节排队：未发完的降到 128 时返回，即第 136 个字节的停止位；flush 在第 264 个（各留 1 ms：write 前后几条指令与等待的唤醒粒度） */
  near(big, 136 * byteUs, 1000, 'write of 200 more bytes returns when 128 remain');
  near(flushed, 264 * byteUs, 1000, 'flush returns after the last byte');
  assert.equal(r.devices.peer.state.received, 264);
});

test('ESP32-C3: without a sensor the DHT library reads NaN and pulseIn really times out', { skip: !enabled }, async () => {
  const r = await run('esp_timing', 'esp32:esp32:esp32c3', JUST_A_LED, '3s');
  assert.match(r.serial, /t=nan h=nan/);
  assert.match(r.serial, /us=0\b/);
});

test('ESP32-C3: a timed device without the takeover path fails up front and says why', { skip: !enabled }, async () => {
  await assert.rejects(run('esp_periph', 'esp32:esp32:esp32c3', { devices: [{ id: 'air', type: 'dht', pins: { data: 'GPIO4' } }] }, '1s'), (e) => e.code === 'SIM_DEVICE_UNSUPPORTED' && /Adafruit DHT/.test(e.message));
  await assert.rejects(run('esp_periph', 'esp32:esp32:esp32c3', { devices: [{ id: 'sonar', type: 'hcsr04', pins: { trig: 'GPIO14', echo: 'GPIO15' } }] }, '1s'), (e) => e.code === 'SIM_DEVICE_UNSUPPORTED' && /pulseIn/.test(e.message));
});

/* ---------------- ESP32 族第二路串口：真实 VC0706 库走 Serial1/Serial2，UART0 的控制台输入共存 ---------------- */
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);

const CAM_UART = { devices: [{ id: 'cam', type: 'vc0706', pins: { tx: 'GPIO5', rx: 'GPIO4' } }], stimuli: [{ at: 0, device: 'cam', action: 'frame', data: JPEG.toString('base64') }] };

/* consoleAt = null：墙钟引擎（QEMU）的时间线含启动开销且随宿主负载漂移，控制台输入跟着固件打印的 ready 注入，而不是写绝对时刻 */
async function checkEspUart(board, consoleAt, total) {
  const follow = consoleAt ? null : followFirmware([{ name: 'ready', serial: /ready/, send: [{ console: 'Q' }] }, { name: 'echoed', serial: /echo:Q/ }]);
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, { sketch: sketch('esp_uart'), fqbn: board, duration: total, ...(follow ? { control: follow.control, signal: follow.signal, onSerial: follow.onSerial } : {}),
    circuit: follow ? CAM_UART : { ...CAM_UART, stimuli: [...CAM_UART.stimuli, { at: consoleAt, console: 'Q' }] } });
  if (follow) assert.equal(r.stoppedBy, 'followed');
  assert.match(r.serial, /ver=ok/);
  assert.match(r.serial, /size=0\b/);
  assert.match(r.serial, /len=10\b/);
  assert.match(r.serial, /head=FF,D8/);
  assert.match(r.serial, /echo:Q/, 'console input on UART0 still reaches Serial');
  assert.doesNotMatch(r.serial, /\x1e/, 'protocol frames must not leak into user serial');
  assert.equal(r.devices.cam.state.captures, 1);
}

/* Serial1 接管同样没有芯片分支（各芯片的 uart 能力相同）：C3 / S3 / 经典各一块 */
for (const [board, consoleAt, total] of [['esp32:esp32:esp32c3', '1500ms', '2500ms'], ['esp32:esp32:esp32s3', '1500ms', '2500ms'], ['esp32:esp32:esp32', null, '60s']]) {
  test(`${board}: Adafruit VC0706 over Serial1 captures the injected JPEG`, { skip: !enabled }, () => checkEspUart(board, consoleAt, total));
}

test('ESP32-C3: a UART device whose pins no firmware UART opened is reported in warnings', { skip: !enabled }, async () => {
  const r = await run('esp_uart', 'esp32:esp32:esp32c3', { devices: [{ id: 'cam', type: 'vc0706', pins: { tx: 'GPIO7', rx: 'GPIO6' } }] }, '1500ms');
  assert.match(r.serial, /cam-fail/);
  assert.equal(r.warnings[0].driver, 'uart-silent');
});

for (const [board, total] of [['esp32:esp32:esp32', '10s'], ['esp32:esp32:esp32s3', '3s']]) {
  test(`${board}: Serial1 and Serial2 are independent lines`, { skip: !enabled }, async () => {
    const r = await run('uart_two', board, {
      devices: [{ id: 'a', type: 'vc0706', pins: { tx: 'GPIO17', rx: 'GPIO16' } }, { id: 'b', type: 'vc0706', pins: { tx: 'GPIO19', rx: 'GPIO18' } }],
      stimuli: [{ at: 0, device: 'a', action: 'frame', data: JPEG.toString('base64') }, { at: 0, device: 'b', action: 'frame', data: JPEG.subarray(0, 6).toString('base64') }],
    }, total);
    assert.match(r.serial, /first=10\b/);
    assert.match(r.serial, /second=6\b/);
  });
}

/* ---------------- 其余面板与音频：常用板上的补充验证 ---------------- */
function checkPanels(r) {
  assert.match(r.serial, /before-refresh[\s\S]*after-refresh[\s\S]*ready/);
  const [a, b] = r.devices.m.state.modules;
  assert.deepEqual([a.shutdown, a.intensity], [false, 3]);
  assert.deepEqual([b.shutdown, b.intensity], [false, 4]);
  /* MD_MAX72XX 的 GENERIC_HW 行列互换：setRow 在器件寄存器上是一列 */
  assert.deepEqual(a.segments, [0, 128, 0, 128, 0, 128, 0, 128]);
  assert.deepEqual(b.segments, [1, 1, 1, 1, 0, 0, 0, 0]);
  assert.deepEqual(r.devices.lcd.state.lines, ['parallel        ', '   line2        ']);
  assert.equal(r.devices.ink.state.refreshes, 1);
  const bw = Buffer.from(r.devices.ink.state.bw.data, 'base64');
  assert.deepEqual([bw[0], bw[1]], [0x00, 0xff]);
}

const ESP_PANELS = {
  devices: [
    { id: 'm', type: 'max7219', pins: { mosi: 'GPIO2', sck: 'GPIO18', cs: 'GPIO19' }, count: 2 },
    { id: 'lcd', type: 'hd44780', pins: { rs: 'GPIO4', e: 'GPIO5', d4: 'GPIO6', d5: 'GPIO7', d6: 'GPIO8', d7: 'GPIO9' } },
    { id: 'ink', type: 'ssd1680', pins: { mosi: 'GPIO11', sck: 'GPIO10', cs: 'GPIO12', dc: 'GPIO13', rst: 'GPIO14', busy: 'GPIO15' }, refreshMs: 200 },
  ],
};

test('ESP32-C3: MD_MAX72XX, LiquidCrystal parallel and SSD1680', { skip: !enabled }, async () => checkPanels(await run('panels_more', 'esp32:esp32:esp32c3', ESP_PANELS, '3s')));

test('ESP32 classic (QEMU): MD_MAX72XX, LiquidCrystal parallel and SSD1680', { skip: !enabled }, async () => checkPanels(await run('panels_more', 'esp32:esp32:esp32', ESP_PANELS, '10s')));

test('Pico: MD_MAX72XX, LiquidCrystal parallel and SSD1680', { skip: !enabled }, async () => checkPanels(await run('panels_more', 'rp2040:rp2040:rpipico', {
  devices: [
    { id: 'm', type: 'max7219', pins: { mosi: 'GP2', sck: 'GP3', cs: 'GP4' }, count: 2 },
    { id: 'lcd', type: 'hd44780', pins: { rs: 'GP6', e: 'GP7', d4: 'GP8', d5: 'GP9', d6: 'GP10', d7: 'GP11' } },
    { id: 'ink', type: 'ssd1680', pins: { mosi: 'GP19', sck: 'GP18', cs: 'GP17', dc: 'GP20', rst: 'GP21', busy: 'GP22' }, refreshMs: 200 },
  ],
}, '3s')));

test('ESP32-S3: ESP_I2S write reaches the amplifier and the microphone samples reach the firmware', { skip: !enabled }, async () => {
  const r = await run('esp_i2s', 'esp32:esp32:esp32s3', {
    devices: [
      { id: 'amp', type: 'i2s-amp', pins: { bclk: 'GPIO4', ws: 'GPIO5', din: 'GPIO6' } },
      { id: 'mic', type: 'i2s-mic', pins: { bclk: 'GPIO7', ws: 'GPIO8', dout: 'GPIO9' } },
    ],
    stimuli: [{ at: 0, device: 'mic', action: 'samples', data: [321, -654] }],
  }, '1500ms');
  assert.match(r.serial, /mic=321,-654/);
  assert.equal(r.devices.amp.state.samples, 64);
  assert.equal(r.devices.amp.state.peak, 1200);
  assert.equal(r.devices.amp.state.rateHz, 16000);
});

test('Pico: arduino-pico I2S input reads a microphone over PIO', { skip: !enabled }, async () => {
  const samples = [321, -654, 777, 888, 999, 1234, 4321, 5555, 6666, 7777, 8888, 9999];
  const r = await run('rp_i2s_in', 'rp2040:rp2040:rpipico', {
    devices: [{ id: 'mic', type: 'i2s-mic', pins: { bclk: 'GP10', ws: 'GP11', dout: 'GP12' }, bits: 16 }],
    stimuli: [{ at: 0, device: 'mic', action: 'samples', data: samples }],
  }, '1500ms');
  assert.match(r.serial, /mic-ok/);
  assert.deepEqual([...r.serial.matchAll(/l=(-?\d+)/g)].map((m) => Number(m[1])), samples);
});

/* TFT_eSPI 直接写 SPI 外设寄存器；接管代价高，这里只保证它被链接审计报出来，而不是屏幕静默全黑 */
const TFT = { devices: [{ id: 'tft', type: 'ili9341', pins: { mosi: 'GPIO11', sck: 'GPIO10', cs: 'GPIO12', dc: 'GPIO13' } }] };

test('ESP32 classic (QEMU): TFT_eSPI is an error with a panel and a warning without one', { skip: !enabled }, async () => {
  await assert.rejects(run('tft_espi', 'esp32:esp32:esp32', TFT, '1s'), (e) => e.code === 'SIM_DEVICE_UNSUPPORTED' && e.details.driver === 'tft-espi');
  const r = await runQemuUntil('tft_espi', JUST_A_LED, 'tft-done');
  assert.equal(r.warnings[0].driver, 'tft-espi');
  assert.match(r.serial, /tft-done/);
});

/* 同一个库在 C3 上崩溃重启：模拟器每次重启周期归零，时钟不能跟着倒退，否则主机永远等不到结束时刻 */
test('ESP32-C3: TFT_eSPI is reported, and its crash loop no longer hangs the host', { skip: !enabled }, async () => {
  await assert.rejects(run('tft_espi', 'esp32:esp32:esp32c3', TFT, '1s'), (e) => e.code === 'SIM_DEVICE_UNSUPPORTED' && e.details.driver === 'tft-espi');
  const r = await run('tft_espi', 'esp32:esp32:esp32c3', JUST_A_LED, '500ms');
  assert.equal(r.warnings[0].driver, 'tft-espi');
  assert.ok(r.simulatedMs >= 500, `simulated ${r.simulatedMs} ms`);
  assert.match(r.serial, /Rebooting/, 'the crash is visible in the serial log');
  /* 屏的数据收不到，但 sketch 构造的 TFT_eSPI 对象被替身接管：文字层可观测（这个固件没画字），没有看不见的文字库 */
  assert.deepEqual([r.text.level, r.text.libraries, r.text.surfaces, r.text.blind], ['library', ['tft-espi'], [], undefined]);
  assert.ok(!r.warnings.some((w) => w.driver === 'text-unobservable'));
});

test('XIAO RP2040: silk-screen pin names resolve to the right GPIO', { skip: !enabled }, async () => {
  const r = await run('xiao_rp', 'xiao-rp2040', {
    devices: [
      { id: 'imu', type: 'i2c-regs', pins: { sda: 'D4', scl: 'D5' }, address: '0x68', registers: { '0x75': '0x71' } },
      { id: 'pot', type: 'analog', pins: { pin: 'D0' }, volts: 1.65 },
      { id: 'strip', type: 'ws2812', pins: { din: 'D1' }, count: 1 },
    ],
  }, '1500ms');
  assert.match(r.serial, /who=71/);
  near(Number(/adc=(\d+)/.exec(r.serial)?.[1]), 2048, 16, 'adc');
  assert.deepEqual(r.devices.strip.state.pixels, [[10, 20, 30]]);
});
