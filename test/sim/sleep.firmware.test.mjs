/**
 * [INPUT]: 依赖 src/index 的 simulate/createContext，./follow 的 followFirmware（崩溃固件跟着重启次数结束），test/sim/sketches 下的真实固件（esp_deep_sleep_timer、esp_deep_sleep_wake、esp_plant_sleep、esp_crash_after_read、esp_light_sleep_timer、esp_light_sleep_gpio、esp_light_after_deep），联网安装平台（首次）。
 * [OUTPUT]: 端到端证据（esp-emu，ESP32-C3 与 S3）：每 30 分钟定时唤醒的固件仿真 2 小时虚拟时间，串口 5 行、RTC_DATA_ATTR 计数递增、普通全局变量每次从 1 开始、唤醒原因 TIMER、复位原因 DEEPSLEEP，
 *           墙钟远小于 2 小时（C3 是 esp-emu 1.2.0 的原生深睡：ROM 打印 rst:0x5 (DSLEEP)、睡眠长度由模拟的 RTC 决定；S3 由主机接管、正好等于定时）；引脚唤醒（C3 深睡 GPIO 唤醒、S3 ext0）在按键那一刻唤醒、唤醒原因与状态位图如实，保持的脚睡眠中电平不变、不保持的脚高阻，睡眠中的时间窗断言与探针按时刻求值；
 *           真实基准的盆栽固件（gpio_hold_en 后深睡）不再崩溃重启，三次测量都是深睡唤醒；崩溃的固件在 boot.restarts 里是一次 panic 的意外重启（带 panic 原因）。
 *           浅睡（esp-emu 1.2.0）：C3 的 Arduino loop() 4 次 30 s + 1 次 30 min 定时浅睡都返回 ESP_OK、唤醒原因 TIMER、RAM 计数与 GPIO4 输出保持、不复位、esp_timer / millis() 连续、睡眠算 sleptUs；
 *           浅睡配了 GPIO 唤醒、S3 上的浅睡如实停在入睡时刻（light-sleep-unsupported）；主机接管的深睡 GPIO 唤醒之后，浅睡的唤醒原因是定时器、复位原因仍是深睡。
 * [POS]: test/sim 的固件级回归；设置 ITERB_E2E=1 才运行（普通 npm test 跳过）。离线的规则与快进 / 逐片对照在 sleep.test.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';
import { followFirmware } from './follow.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const enabled = process.env.ITERB_E2E === '1';
const sketch = (name) => path.join(HERE, 'sketches', name);
/* esp_sleep_source_t / esp_reset_reason_t 的取值（ESP-IDF esp_sleep.h、esp_system.h） */
const CAUSE = { undefined: 0, ext0: 2, timer: 4, gpio: 7 };
const RESET = { powerOn: 1, deepSleep: 8 };

async function run(name, fqbn, circuit, duration, extra = {}) {
  const ctx = await createContext({ quiet: true });
  const events = [];
  const started = performance.now();
  const r = await simulate(ctx, { sketch: sketch(name), fqbn, duration, circuit, onDeviceEvent: (e) => { if (e.device === null) events.push(e); }, ...extra });
  return { r, events, wallMs: Math.round(performance.now() - started) };
}

/* 盆栽这类低功耗设计：2 小时虚拟时间里第 1、2、3、4、5 次启动分别在 0、30、60、90、120 分钟（每次醒着约 20 ms，累计后第 5 次落在 2 h 之后几十到几百毫秒，所以多跑 1 s）。
 * C3（esp-emu 1.2.0 原生深睡）：模拟器自己睡、按它的 RTC 定时器叫醒芯片（ROM 打印 rst:0x5 (DSLEEP)，RTC 内存、唤醒原因、复位原因都来自模拟的硬件），
 * 一次 30 分钟的睡眠实测长 107 ms（IDF 按自己校准的慢时钟周期换算定时，模拟的 RTC 慢时钟与校准值差约 60 ppm），所以按 RTC 的精度断言（不短于定时、长出不超过 100 ppm）；
 * S3（主机接管）：主机在入睡时刻 + 定时唤醒，正好 30 分钟，ROM 打印的是软件复位 */
async function checkTimerWakes(t, fqbn) {
  const native = fqbn.endsWith('esp32c3');
  const { r, events, wallMs } = await run('esp_deep_sleep_timer', fqbn, { devices: [] }, '7201s');
  t.diagnostic(`${fqbn}: 7201 s of firmware time in ${wallMs} ms of wall time (build included); slept ${r.sleep.sleptUs} us, awake ${r.sleep.awakeUs} us`);
  const lines = [...r.serial.matchAll(/wake n=(\d+) ram=(\d+) cause=(\d+) reset=(\d+)/g)].map((m) => m.slice(1).map(Number));
  assert.deepEqual(lines, [
    [1, 1, CAUSE.undefined, RESET.powerOn],
    [2, 1, CAUSE.timer, RESET.deepSleep], [3, 1, CAUSE.timer, RESET.deepSleep], [4, 1, CAUSE.timer, RESET.deepSleep], [5, 1, CAUSE.timer, RESET.deepSleep],
  ], r.serial.slice(-1500));
  assert.doesNotMatch(r.serial, /Guru Meditation|Panic handler|abort\(\)/);
  const sleeps = r.sleep.deepSleeps;
  assert.equal(sleeps.length, 5, 'the fifth boot went back to sleep before the end');
  const TIMER_US = 30 * 60 * 1e6;
  for (const s of sleeps.slice(0, 4)) {
    if (native) assert.ok(s.toUs - s.fromUs >= TIMER_US && s.toUs - s.fromUs <= TIMER_US * (1 + 1e-4), `the emulator's RTC wakes the chip after the timer, within RTC accuracy: ${s.toUs - s.fromUs} us`);
    else assert.equal(s.toUs - s.fromUs, TIMER_US, 'each sleep lasts exactly the timer');
    assert.deepEqual([s.wake, s.fastForward, s.native], [{ source: 'timer' }, true, native]);
  }
  /* 唤醒那次启动的 ROM 复位行：原生是真机的深睡复位，主机接管是软件复位（HOST_CONTRACT §18.4） */
  assert.equal((r.serial.match(/rst:0x5 \(DSLEEP\)/g) ?? []).length, native ? 4 : 0, r.serial.slice(0, 1500));
  assert.equal(sleeps[4].toUs, null);
  assert.ok(r.sleep.awakeUs < 1_000_000, `the CPU ran only while awake: ${r.sleep.awakeUs} us`);
  assert.deepEqual(r.boot.restarts.map((x) => [x.cause, x.reason, x.idfReason, x.unexpected]), new Array(4).fill(['deep-sleep', 'deep-sleep', 'deep-sleep', false]));
  assert.equal(r.boot.panics.length, 0);
  assert.deepEqual(events.filter((e) => e.kind === 'sleep-skip').map((e) => e.data.toUs - e.data.fromUs), sleeps.slice(0, 4).map((s) => s.toUs - s.fromUs));
  assert.ok(wallMs < 5 * 60 * 1000, `two hours of firmware time took ${wallMs} ms of wall time`);
  assert.equal(r.stoppedBy, 'duration');
}

test('ESP32-C3 (native deep sleep on esp-emu 1.2.0): a 30-minute timer deep sleep runs 2 hours of firmware time in seconds; the RTC counter counts every wake, the wake cause is the timer, the ROM prints the deep-sleep reset', { skip: !enabled }, (t) => checkTimerWakes(t, 'esp32:esp32:esp32c3'));
test('ESP32-S3: a 30-minute timer deep sleep runs 2 hours of firmware time in seconds; the RTC counter counts every wake, the wake cause is the timer', { skip: !enabled }, (t) => checkTimerWakes(t, 'esp32:esp32:esp32s3'));

/* 引脚唤醒 + 保持：按键在 3 s 按下（睡眠中），固件在那一刻醒；睡眠中 GPIO5 一直是高（保持）、GPIO6 高阻（不保持），断言与探针都在各自的时刻求值 */
async function checkPinWake(fqbn, button, { wakePin, cause, status }) {
  const { r, events } = await run('esp_deep_sleep_wake', fqbn, {
    devices: [{ id: 'btn', type: 'button', pins: { pin: wakePin }, ...button }],
    stimuli: [{ at: '3s', device: 'btn', action: 'hold', ms: 200 }],
    expect: [
      { pin: 'GPIO5', path: 'level', from: '500ms', to: '2900ms', every: '100ms', mode: 'always', equals: 1 },
      { device: 'btn', path: 'presses', at: '2900ms', equals: 0 },
      { device: 'btn', path: 'presses', at: '3500ms', equals: 1 },
    ],
    probes: [{ pin: 'GPIO6', path: 'level', from: '500ms', to: '2900ms', every: '400ms' }],
  }, '4s');
  const lines = [...r.serial.matchAll(/boot n=(\d+) cause=(\d+) status=(0x[0-9a-f]+) reset=(\d+)/g)].map((m) => m.slice(1));
  assert.deepEqual(lines, [['1', '0', '0x0', String(RESET.powerOn)], ['2', String(cause), status, String(RESET.deepSleep)]], r.serial.slice(-1500));
  const [sleep] = r.sleep.deepSleeps;
  /* C3 的 GPIO 唤醒 esp-emu 1.3.0 起是模拟器自己的（#75）：它在按键生效的那一批里复位，唤醒落在按下之后一批（25 µs）之内；S3 的 ext0 仍由主机接管，正好在按下那一刻 */
  const native = fqbn.endsWith(':esp32c3');
  if (native) assert.ok(sleep.toUs >= 3_000_000 && sleep.toUs <= 3_000_025, `woken at the press, not by the 60 s timer: ${sleep.toUs} us`);
  else assert.equal(sleep.toUs, 3_000_000, 'woken at the press, not by the 60 s timer');
  assert.deepEqual(sleep.wake, { source: cause === CAUSE.gpio ? 'gpio' : 'ext0', pins: [wakePin] });
  assert.deepEqual(sleep.held, ['GPIO5']);
  assert.equal(sleep.native, native);
  assert.deepEqual(r.checks.map((c) => c.ok), [true, true, true], JSON.stringify(r.checks));
  assert.ok(r.probes[0].values.every((v) => v.value === null), `GPIO6 floats while asleep: ${JSON.stringify(r.probes[0].values)}`);
  assert.deepEqual(events.filter((e) => e.kind === 'sleep-skip').map((e) => [e.us, e.data.wake.source]), [[sleep.toUs, sleep.wake.source]]);
  const wakeLine = r.serialTimeline.segments.find((s) => s.text.startsWith('boot n=2'));
  assert.ok(wakeLine.us > 3_000_000 && wakeLine.us < 3_200_000, `the woken boot prints right after the press: ${wakeLine.us} us`);
}

test('ESP32-C3: a deep-sleep GPIO wake fires at the button press; the deep-sleep-held pin stays high, the other one floats', { skip: !enabled }, () => checkPinWake('esp32:esp32:esp32c3', { to: 'vcc', pull: 'down' }, { wakePin: 'GPIO2', cause: CAUSE.gpio, status: '0x4' }));
test('ESP32-S3: an ext0 wake fires at the button press; the held RTC pin stays high, the other one floats', { skip: !enabled }, () => checkPinWake('esp32:esp32:esp32s3', { to: 'gnd', pull: 'up' }, { wakePin: 'GPIO4', cause: CAUSE.ext0, status: '0x0' }));

/* 真实基准的盆栽固件：改动前约 1.4 s 崩溃重启（Panic handler entered multiple times / rst:0xc）；现在每次都是深睡唤醒。
 * 探头接在 GPIO5：C3 上它是 ADC2_CH0，固定的 SDK 默认不开 ADC2 单次采样（esp/adc-pins.json 的 defaultOneshotDisabledUnits），
 * 实物上这块固件同样读到 0 mV、判成“湿度正常”、不响——结果如实带 SIM_ADC_ONESHOT_UNSUPPORTED 的警告。
 * 每次醒着约 0.3 s（探头稳定 200 ms + 16 次采样），第 3 次测量在 2 × 1800 s 之后不久，跑 3610 s */
test('ESP32-C3: the plant benchmark firmware (gpio_hold_en, then deep sleep) measures every 30 minutes without crashing (its ADC2 probe reads 0 as on the real SDK); its digital pins are not held in deep sleep', { skip: !enabled }, async () => {
  const { r } = await run('esp_plant_sleep', 'esp32:esp32:esp32c3', {
    devices: [{ id: 'soil', type: 'analog', pins: { pin: 'GPIO5' }, volts: 2.5 }, { id: 'buzzer', type: 'led', pins: { pin: 'GPIO6' }, activeLow: true }, { id: 'probe', type: 'led', pins: { pin: 'GPIO7' } }],
    probes: [{ pin: 'GPIO6', path: 'level', from: '10s', to: '1700s', every: '100s' }],
  }, '3610s');
  assert.doesNotMatch(r.serial, /Panic handler|Guru Meditation|RTC_SW_CPU_RST/);
  assert.equal((r.serial.match(/探头 0 mV，湿度指数 100%\r?\n土壤湿度正常/g) ?? []).length, 3, r.serial.slice(-1500));
  assert.ok(r.warnings?.some((w) => w.message.startsWith('SIM_ADC_ONESHOT_UNSUPPORTED: GPIO5')), JSON.stringify(r.warnings));
  assert.deepEqual(r.boot.restarts.map((x) => [x.reason, x.unexpected]), [['deep-sleep', false], ['deep-sleep', false]]);
  assert.equal(r.boot.panics.length, 0);
  assert.ok(!r.warnings?.some((w) => w.driver === 'restart'));
  for (const s of r.sleep.deepSleeps) assert.deepEqual([s.held, s.native], [[], true], 'GPIO6/7 are digital pads: gpio_hold_en alone does not hold them in deep sleep on the C3; a timer-only sleep is the emulator\'s own');
  assert.ok(r.probes[0].values.every((v) => v.value === null), 'the buzzer pin floats while the C3 sleeps');
});

/* 固件读一次引脚就崩溃、复位后再来：运行在第 3 次重启那一刻结束（跟着固件的进度，不用固定时长）。固定时长的终点会随固件的快慢落进某次 panic 与随后的复位之间，
 * 那时多出来的一条 panic 只是还没来得及复位，不是第二次崩溃；300 ms 只是兜底上限 */
const RESTARTS = 3;
test('ESP32-C3: a crashing firmware shows up as an unexpected panic restart with the panic reason, not as a silent new boot', { skip: !enabled }, async () => {
  const follow = followFirmware(Array.from({ length: RESTARTS }, (_, i) => ({ name: `restart ${i + 1}`, event: (e) => e.kind === 'firmware-restart' })));
  const events = [];
  const { r } = await run('esp_crash_after_read', 'esp32:esp32:esp32c3', { devices: [{ id: 'btn', type: 'button', pins: { pin: 'GPIO4' } }] }, '300ms', {
    signal: follow.signal,
    onDeviceEvent: (e) => { if (e.device === null) events.push(e); follow.onDeviceEvent(e); },
  });
  assert.ok(follow.done(), `followed ${JSON.stringify(follow.trace)}`);
  assert.equal(r.boot.restarts.length, RESTARTS);
  const [first] = r.boot.restarts;
  assert.equal(first.cause, 'firmware');
  assert.equal(first.reason, 'panic');
  assert.equal(first.unexpected, true);
  assert.match(first.panic.reason, /\S/, `panic reason: ${JSON.stringify(first.panic)}`);
  /* 每次崩溃一条：esp-emu 的 panic 拦截让处理函数再进一次，那不是第二次崩溃 */
  assert.deepEqual(r.boot.panics.map((p) => p.start), r.boot.restarts.map((x) => x.start - 1));
  assert.ok(events.some((e) => e.kind === 'firmware-restart' && e.data.reason === 'panic'));
  assert.ok(r.warnings.some((w) => w.driver === 'restart'));
});

/* 浅睡（esp-emu 1.2.0 起，HOST_CONTRACT §18.5）。C3 只配定时唤醒：模拟器自己睡、按 RTC 定时器叫醒，esp_light_sleep_start 返回 ESP_OK 后接着执行——
 * RAM 与 GPIO 输出保持、不复位、唤醒原因 TIMER；esp_timer / millis() 由 IDF 按 RTC 补偿，跨睡眠连续（模拟的 RTC 与 IDF 校准的慢时钟差约 60 ppm，读数比定时短几百微秒到长几十 ppm）；
 * 睡着的时间记进 sleep.sleptUs、不算 awakeUs，30 分钟的浅睡墙钟几秒。S3 等不从浅睡返回的芯片、配了模拟器不建模的唤醒源（GPIO、UART）时运行如实停在入睡时刻 */
test('ESP32-C3 (native light sleep on esp-emu 1.2.0): an Arduino loop() that light-sleeps 4 x 30 s and then 30 min returns ESP_OK every time with the timer cause, keeps RAM and the output pin, is not a reset, and its slept time is sleep, not awake time', { skip: !enabled }, async (t) => {
  const { r, events, wallMs } = await run('esp_light_sleep_timer', 'esp32:esp32:esp32c3', {
    devices: [],
    expect: [{ pin: 'GPIO4', path: 'level', from: '100ms', to: '1915s', every: '5s', mode: 'always', equals: 1 }],
  }, '1925s');
  t.diagnostic(`1925 s of firmware time in ${wallMs} ms of wall time (build included); slept ${r.sleep.sleptUs} us, awake ${r.sleep.awakeUs} us`);
  const lines = [...r.serial.matchAll(/light n=(\d+) ret=(-?\d+) cause=(\d+) dt_us=(\d+) dms=(\d+) reset=(\d+)/g)].map((m) => m.slice(1).map(Number));
  assert.deepEqual(lines.map(([n, ret, cause, , , reset]) => [n, ret, cause, reset]), [1, 2, 3, 4, 5].map((n) => [n, 0, CAUSE.timer, RESET.powerOn]), r.serial.slice(-1500));
  const timers = [30e6, 30e6, 30e6, 30e6, 1800e6];
  /* 固件自己的时钟跨睡眠连续：读数与定时相差不超过 2 ms + 100 ppm（IDF 浅睡的入睡 / 退出补偿与模拟 RTC 的偏差） */
  for (const [i, [, , , dtUs, dms]] of lines.entries()) {
    assert.ok(Math.abs(dtUs - timers[i]) <= 2000 + timers[i] * 1e-4, `esp_timer across sleep ${i + 1}: ${dtUs} us for ${timers[i]} us`);
    assert.ok(Math.abs(dms * 1000 - timers[i]) <= 3000 + timers[i] * 1e-4, `millis() across sleep ${i + 1}: ${dms} ms`);
  }
  assert.doesNotMatch(r.serial, /Guru Meditation|Panic handler|rst:0x[^1]/);
  const sleeps = r.sleep.lightSleeps;
  assert.equal(sleeps.length, 6, 'the sixth sleep began before the end');
  for (const [i, s] of sleeps.slice(0, 5).entries()) {
    assert.ok(s.toUs - s.fromUs >= timers[i] - 2000 && s.toUs - s.fromUs <= timers[i] * (1 + 1e-4) + 2000, `sleep ${i + 1} lasts the timer within RTC accuracy: ${s.toUs - s.fromUs} us`);
    assert.deepEqual([s.wake, s.result, s.native, s.fastForward, s.sources], [{ source: 'timer' }, 0, true, true, [{ source: 'timer', modelled: true }]]);
  }
  assert.deepEqual([sleeps[5].toUs, sleeps[5].native], [null, true]);
  assert.deepEqual(r.sleep.deepSleeps, []);
  assert.ok(Math.abs(r.sleep.sleptUs + r.sleep.awakeUs - r.simulatedMs * 1000) <= 500, 'slept + awake = simulated time');
  assert.ok(r.sleep.awakeUs < 1_000_000, `the CPU ran only while awake: ${r.sleep.awakeUs} us`);
  assert.deepEqual([r.boot.restarts, r.boot.panics], [[], []], 'light sleep is not a reset');
  assert.deepEqual(r.checks.map((c) => c.ok), [true], JSON.stringify(r.checks));
  assert.deepEqual(events.filter((e) => e.kind === 'sleep-skip').map((e) => [e.data.light, e.data.toUs - e.data.fromUs]), sleeps.slice(0, 5).map((s) => [true, s.toUs - s.fromUs]));
  assert.equal(events.filter((e) => e.kind === 'light-sleep').length, 6);
  assert.ok(wallMs < 5 * 60 * 1000, `32 minutes of firmware time took ${wallMs} ms of wall time`);
  assert.equal(r.stoppedBy, 'duration');
});

test('ESP32-C3: a light sleep that also armed a GPIO wake stops the run at the sleep (esp-emu 1.3.0 wakes it, but the next run_until makes no progress: see the FIXME in esp/sleep.mjs), instead of sleeping through the button press', { skip: !enabled }, async () => {
  const { r } = await run('esp_light_sleep_gpio', 'esp32:esp32:esp32c3', {
    devices: [{ id: 'btn', type: 'button', pins: { pin: 'GPIO3' }, to: 'gnd', pull: 'up' }],
    stimuli: [{ at: '1s', device: 'btn', action: 'hold', ms: 200 }],
    expect: [{ device: 'btn', path: 'presses', at: '2s', equals: 1 }],
  }, '6s');
  assert.equal(r.stoppedBy, 'light-sleep-unsupported');
  assert.match(r.serial, /sleeping/);
  assert.doesNotMatch(r.serial, /after cause=/);
  const [s] = r.sleep.lightSleeps;
  assert.deepEqual([s.native, s.toUs, s.unsupported.gap, s.unsupported.sources], [false, null, 'light-sleep-wake-source', ['gpio']]);
  assert.deepEqual(s.sources.map((x) => [x.source, x.modelled]), [['timer', true], ['gpio', false]]);
  assert.ok(r.simulatedMs < 100, `stopped at the sleep: ${r.simulatedMs} ms`);
  assert.equal(r.checks[0].code, 'CHECK_NOT_REACHED');
});

test('ESP32-C3: after a native deep-sleep GPIO wake, a timer light sleep reports its own wake cause (timer) while the reset reason stays deep sleep', { skip: !enabled }, async () => {
  const { r } = await run('esp_light_after_deep', 'esp32:esp32:esp32c3', {
    devices: [{ id: 'btn', type: 'button', pins: { pin: 'GPIO2' }, to: 'vcc', pull: 'down' }],
    stimuli: [{ at: '1s', device: 'btn', action: 'hold', ms: 100 }],
  }, '3s');
  assert.deepEqual([...r.serial.matchAll(/boot n=(\d+) cause=(\d+) reset=(\d+)/g)].map((m) => m.slice(1).map(Number)), [[1, CAUSE.undefined, RESET.powerOn], [2, CAUSE.gpio, RESET.deepSleep]], r.serial.slice(-1500));
  assert.deepEqual([...r.serial.matchAll(/light ret=(-?\d+) cause=(\d+) reset=(\d+)/g)].map((m) => m.slice(1).map(Number)), [[0, CAUSE.timer, RESET.deepSleep]], r.serial.slice(-1500));
  assert.deepEqual(r.sleep.deepSleeps.map((s) => [s.native, s.wake?.source]), [[true, 'gpio']]);
  assert.deepEqual(r.sleep.lightSleeps.map((s) => [s.native, s.wake?.source, s.result]), [[true, 'timer', 0]]);
});

test('ESP32-S3: esp-emu 1.2.0 does not return from light sleep (interrupt watchdog on CPU1), so the run stops at the sleep with the probed fact instead of looping through panics', { skip: !enabled }, async () => {
  const { r } = await run('esp_light_sleep_timer', 'esp32:esp32:esp32s3', { devices: [] }, '10s');
  assert.equal(r.stoppedBy, 'light-sleep-unsupported');
  const [s] = r.sleep.lightSleeps;
  assert.deepEqual([s.native, s.unsupported.gap], [false, 'light-sleep-chip']);
  assert.match(s.unsupported.reason, /Interrupt wdt timeout on CPU1/);
  assert.doesNotMatch(r.serial, /Guru Meditation|light n=/);
  assert.deepEqual([r.boot.restarts, r.boot.panics], [[], []]);
});
