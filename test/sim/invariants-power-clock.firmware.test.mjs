/**
 * [INPUT]: 依赖 src/index 的 createContext/prepareSimulation/simulate/simCapabilities，test/sim/sketches 下的 inv_avr_clock（AVR，EEPROM 上电计数 + millis 节拍）、inv_esp_clock（ESP32-C3，Preferences 计数 + RTC 计数 + millis/esp_timer 节拍 + 定时深睡）、inv_esp_idle_race（ESP32-C3，只报节拍相位后一直 delay）与 inv_esp_idle（ESP32-C3/S3，delay() 节拍 + esp_timer 微秒 + 按键镜像 + 定时深睡），联网安装平台（首次）。
 * [OUTPUT]: 电源与时钟不变量的固件级证据（受控时钟：avr8js、esp-emu）：
 *           同一固件、电路、刺激、种子两次运行逐项相同；多加一批无关观测定时器（探针）不改变固件行为；
 *           断电→上电的任意间隔（0、1 µs、跨定时器、终点前 1 µs）都是一次冷启动，断电期间与深睡期间没有任何串口输出与引脚边沿；
 *           固件可见时间（millis / esp_timer）与宿主时钟同速：每次启动内“宿主时刻 − 这次启动时刻 − millis”落在引擎的到达精度内（AVR 逐字节、millis 按 1.024 ms 溢出计；ESP 按批次，≤ 一个时间片）；
 *           esp-emu 上加探针连固件看到的时间也逐周期相同（主机回复与入睡落在固件自己的批网格上，§4.1 clock），串口时间线、引脚边沿时刻、睡眠记录逐项相同；
 *           esp-emu 醒着空闲（inv_esp_idle，delay() 为主，C3 与 S3）：加 40 个探针与一条时间窗断言之后，固件读到的 esp_timer、串口时间线、引脚边沿时刻、启动、深睡与网格点上的 CPU 采样逐项相同，
 *           CPU 采样里每个核最热的是空闲任务的等待（S3 两个核都在等），落在空闲里的按键在按下期间被看到；
 *           节拍唤醒附近的截止（inv_esp_idle_race，C3）：601 个相位上的输入截止 run_until 都停得住、都生效；
 *           存储按 simCapabilities 声明：AVR EEPROM 跨电源循环保留；ESP Flash（Preferences）跨断电与深睡保留，RTC_DATA_ATTR 深睡保留、断电清零；
 *           深睡按定时唤醒（C3 原生睡眠：IDF 给 RTC 定时器的时长 = 定时 − 唤醒开销补偿 400 µs；S3 主机接管：正好按定时），睡眠中断电以 power-off 结束且不再唤醒；终点前 1 µs 上电算一次启动但没进 setup()（boot.setup=false + driver 'boot' 警告）。
 * [POS]: test/sim 的固件级回归；ITERB_E2E=1 开启，一次只跑这一个文件（--test-concurrency=1）。世界层的随机序列不变量在 invariants-power-clock.test.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, prepareSimulation, simCapabilities, simulate } from '../../src/index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const enabled = process.env.ITERB_E2E === '1';
const sketch = (name) => path.join(HERE, 'sketches', name);

/* 固定种子的伪随机时刻：额外的观测定时器 */
function scatter(seed, n, durationMs) {
  let a = seed >>> 0; const out = [];
  for (let i = 0; i < n; i++) { a = (Math.imul(a, 1664525) + 1013904223) >>> 0; out.push(+((a / 2 ** 32) * durationMs).toFixed(3)); }
  return out;
}

/* 整机电源的有效翻转（与当前状态相同的刺激不算） */
function powerFlips(stimuli) {
  const out = []; let on = true;
  for (const s of stimuli) if (s.device === undefined && s.power !== undefined && s.power !== on) { on = s.power; out.push({ us: Math.round(s.at * 1000), on }); }
  return out;
}

const offIntervals = (stimuli, endUs) => {
  const flips = powerFlips(stimuli); const out = [];
  for (let i = 0; i < flips.length; i++) if (!flips[i].on) out.push([flips[i].us, flips[i + 1]?.us ?? endUs]);
  return out;
};

/* 串口段按“启动”分组：段属于最后一个不晚于它的启动时刻 */
function byBoot(segments, bootsUs) {
  const groups = bootsUs.map((us) => ({ us, lines: [] }));
  for (const seg of segments) {
    const g = groups.filter((x) => x.us <= seg.us).at(-1);
    g?.lines.push(seg);
  }
  return groups;
}

/* ================================================================== *
 *  AVR（avr8js）
 * ================================================================== */

const AVR = 'arduino:avr:uno';
const AVR_MS = 600;
const AVR_POWER = [
  { at: 100, power: false }, { at: 100, power: true },              // 间隔 0
  { at: 200, power: false }, { at: 200.001, power: true },          // 间隔 1 µs
  { at: 300, power: false }, { at: 380, power: true },              // 跨定时器（关电期间有探针）
  { at: 500, power: false }, { at: AVR_MS - 0.001, power: true },   // 终点前 1 µs
];
const avrProbes = (extra) => [
  { pin: 'D13', path: 'level', at: 320 }, { pin: 'D13', path: 'level', at: 340 },
  ...extra.map((at, i) => ({ pin: i % 2 ? 'D13' : 'D7', path: 'level', at })),
];

test('AVR (avr8js): power cycles of every gap are cold boots, EEPROM survives them, nothing runs while off, millis() runs at host speed, runs repeat exactly and extra observation timers change nothing', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const artifact = await prepareSimulation(ctx, { sketch: sketch('inv_avr_clock'), fqbn: AVR, wired: true });
  const caps = await simCapabilities(ctx, { fqbn: AVR });
  assert.equal(caps.lifecycle.powerCycle.supported, true);
  assert.equal(caps.lifecycle.storage.eeprom.preservedOnPowerCycle, true);
  const run = async (extra = []) => {
    const power = [];
    const r = await simulate(ctx, {
      artifact, duration: `${AVR_MS}ms`, circuit: { devices: [], stimuli: AVR_POWER, probes: avrProbes(extra) },
      onDeviceEvent: (e) => { if (e.kind === 'power') power.push([e.us, e.data.on]); },
    });
    return { r, power };
  };
  const { r, power } = await run();
  assert.equal(r.clock.controlled, true);
  assert.equal(r.stoppedBy, 'duration');
  assert.equal(r.simulatedMs, AVR_MS, 'the run ends at the requested duration');
  assert.deepEqual(power, AVR_POWER.map((s) => [Math.round(s.at * 1000), s.power]), 'each power stimulus is published at its own instant');

  /* 上电时刻（首次 0）；终点前 1 µs 的那次来不及进 setup。
     每次上电后 MCU 被复位按住熔丝决定的时长（UNO 低熔丝 0xFF：16K CK + 14 CK + 65 ms = 66.025 ms，HOST_CONTRACT §4.1 boot.startup）才执行第一条指令，
     所以固件的时间零点是复位释放（runAt），不是上电 */
  const powerOns = [0, ...powerFlips(AVR_POWER).filter((f) => f.on).map((f) => f.us)];
  const startupUs = (16384 + 14) / 16 + 65000;
  /* at 是端口真正上电的时刻（刺激到期后的第一个指令边界，不超过一条指令：AVR 最长 4 个周期 = 0.25 µs），事件里同一时刻按整微秒发布 */
  assert.equal(r.boot.startup.powerOns.length, powerOns.length, JSON.stringify(r.boot.startup.powerOns));
  for (const [i, p] of r.boot.startup.powerOns.entries()) assert.ok(p.at >= powerOns[i] && p.at < powerOns[i] + 1, `power-on ${i} at ${p.at} us, stimulus at ${powerOns[i]} us`);
  for (const p of r.boot.startup.powerOns) assert.ok(Math.abs(p.runAt - p.at - startupUs) < 1e-6, `power-on at ${p.at} us released at ${p.runAt} us`);
  const boots = r.boot.startup.powerOns.map((p) => p.runAt);
  const segs = r.serialTimeline.segments;
  const bootLines = segs.filter((s) => s.text.startsWith('boot '));
  assert.deepEqual(bootLines.map((s) => s.text.trim()), ['boot 1 ms=0', 'boot 2 ms=0', 'boot 3 ms=0', 'boot 4 ms=0'], r.serial);
  assert.equal(parseInt(r.eeprom.hex.slice(0, 2), 16), 4, 'EEPROM byte 0 counts the boots that reached setup(), across every power cycle');
  for (const [i, line] of bootLines.entries()) assert.ok(line.us >= boots[i] && line.us < boots[i] + 1000, `boot ${i + 1} printed at ${line.us} us, reset released at ${boots[i]} us`);

  /* 关电期间：没有串口、没有引脚边沿；探针读到的是释放后的电平 */
  for (const [from, to] of offIntervals(AVR_POWER, AVR_MS * 1000)) {
    assert.deepEqual(segs.filter((s) => s.us > from && s.us < to), [], `serial while powered off [${from}, ${to})`);
    assert.deepEqual(r.pins.filter((p) => p.ms * 1000 > from && p.ms * 1000 < to), [], `pin edges while powered off [${from}, ${to})`);
  }
  assert.deepEqual(r.probes.slice(0, 2).map((p) => p.values.map((v) => v.value)), [[null], [null]], 'D13 is released while the MCU is off');

  /* millis() 与宿主时钟同速：宿主时刻 − 复位释放时刻 − millis ∈ [0, 1.3] ms（millis 按 1.024 ms 的 Timer0 溢出走、落后至多一个溢出；首字符停止位到达 + 87 µs） */
  for (const g of byBoot(segs, boots)) {
    for (const s of g.lines.filter((x) => x.text.startsWith('t '))) {
      const ms = Number(s.text.slice(2));
      const lag = (s.us - g.us) / 1000 - ms;
      assert.ok(lag >= 0 && lag <= 1.3, `boot at ${g.us} us: "t ${ms}" arrived ${lag.toFixed(3)} ms after millis said`);
    }
    const edges = r.pins.filter((p) => p.pin === 'D13' && p.ms * 1000 > g.us).filter((p) => p.ms * 1000 < (boots.find((b) => b > g.us) ?? Infinity));
    for (const [k, e] of edges.slice(1).entries()) {
      const lag = e.ms - g.us / 1000 - 20 * (k + 1);
      assert.ok(lag >= 0 && lag <= 1.3, `boot at ${g.us} us: edge ${k + 1} at ${e.ms} ms, millis multiple ${20 * (k + 1)}`);
    }
  }

  /* 同一刺激再跑一次逐项相同；多加 40 个无关探针（关电区间里也有）固件行为逐项相同 */
  const again = await run();
  const facts = (x) => ({ serial: x.serial, timeline: x.serialTimeline, pins: x.pins, eeprom: x.eeprom, simulatedMs: x.simulatedMs, probes: x.probes.slice(0, 2) });
  assert.deepEqual(facts(again.r), facts(r), 'same firmware, circuit and stimuli: identical run');
  const crowded = await run(scatter(7, 40, AVR_MS));
  assert.deepEqual(facts(crowded.r), facts(r), 'extra observation timers do not change what the firmware does');
});

/* e54ed32 的缺陷（agent/pump-same-instant 1dba8bc 修复，已是真实断言）：宿主跟着固件走——串口出现 "t 100" 就断电，在断电事件回调里立即上电。
 * 期望：两条 power 事件同一时刻，固件在那一刻冷启动（EEPROM 计数 2 的 boot 行紧随其后）；缺陷时上电被关电快进推到下一个定时器或终点 */
test('same instant (HOST_CONTRACT §5.2; e54ed32 defect fixed by agent/pump-same-instant 1dba8bc): AVR, a power-on sent from the power-off callback (host following the serial output) is a same-instant cold boot', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const artifact = await prepareSimulation(ctx, { sketch: sketch('inv_avr_clock'), fqbn: AVR, wired: true });
  const control = {}; const power = []; let serial = ''; let cut = false;
  const r = await simulate(ctx, {
    artifact, duration: '400ms', circuit: { devices: [] }, control,
    onSerial: (chunk) => { serial += chunk; if (!cut && /t 100\r\n/.test(serial)) { cut = true; control.send({ power: false }); } },
    onDeviceEvent: (e) => { if (e.kind !== 'power') return; power.push([e.us, e.data.on]); if (!e.data.on) control.send({ power: true }); },
  });
  assert.equal(power.length, 2, JSON.stringify(power));
  assert.equal(power[1][0], power[0][0], `power-on at ${power[1][0]} us, sent from the callback of the power-off at ${power[0][0]} us`);
  /* 同刻上电后照样先过 66.025 ms 的复位时间（HOST_CONTRACT §4.1 boot.startup）：第二次启动从那次上电的复位释放算起 */
  const second = r.boot.startup.powerOns[1];
  assert.equal(Math.round(second?.at), power[1][0], `the power event (whole µs) and boot.startup are the same instant: ${JSON.stringify(r.boot.startup.powerOns)}`);
  const boot2 = r.serialTimeline.segments.find((s) => s.text.startsWith('boot ') && s.us >= power[0][0]);
  assert.ok(boot2 && boot2.us >= second.runAt && boot2.us < second.runAt + 1000, `the second boot printed at ${boot2?.us} us, reset released at ${second.runAt} us`);
});

/* ================================================================== *
 *  ESP32-C3（esp-emu）
 * ================================================================== */

const C3 = 'esp32:esp32:esp32c3';
const ESP_MS = 1200;
/* C3 只配定时唤醒的深睡在 esp-emu 1.2.0 上原生运行（esp/sleep.mjs 的 ESPEMU_NATIVE_WAKE）：IDF 的 esp_deep_sleep_start 给 RTC 定时器的是
 * 定时 − DEEP_SLEEP_TIME_OVERHEAD_US（IDF b774170ff46 components/esp_hw_support/sleep_modes.c：250 + 100 × 240 / CONFIG_ESP_DEFAULT_CPU_FREQ_MHZ，
 * arduino-esp32 的 C3 sdkconfig 是 160 MHz → 400 µs，补的是唤醒后 ROM 与启动的时间），所以从入睡请求到模拟器请求复位比定时短约 400 µs；
 * 再加上 IDF 记下入睡起点之后到入睡请求交给主机的那一段（< 100 µs）与模拟器 RTC 慢时钟的偏差（C3 实测约 60 ppm，这里放 100 ppm）。 */
const C3_DEEP_SLEEP_OVERHEAD_US = 250 + (100 * 240) / 160;
const nativeTimerSleep = (us, timerUs) => us >= timerUs - C3_DEEP_SLEEP_OVERHEAD_US && us <= timerUs - C3_DEEP_SLEEP_OVERHEAD_US + 100 + timerUs * 100e-6;
/* 不接刺激时：冷启动 ~19 ms 进 setup，~100 ms 入睡 150 ms，唤醒后一直醒着（试跑得出，受控时钟下确定） */
const ESP_POWER = [
  { at: 400, power: false }, { at: 400, power: true },            // 醒着时间隔 0 的电源循环 → 冷启动，~500 ms 入睡
  { at: 560, power: false }, { at: 560.001, power: true },        // 深睡中断电（power-off 结束睡眠，不再唤醒）+ 1 µs 后上电
  { at: 900, power: false }, { at: 1000, power: true },           // 跨定时器（关电期间有探针）；~1100 ms 入睡
  { at: 1150, power: false }, { at: ESP_MS - 0.001, power: true }, // 深睡中断电 + 终点前 1 µs 上电
];
const espProbes = (extra) => [
  { pin: 'GPIO6', path: 'level', at: 950 },
  ...extra.map((at, i) => ({ pin: i % 2 ? 'GPIO6' : 'GPIO7', path: 'level', at })),
];
const parseBoot = (text) => { const m = /boot flash=(\d+) rtc=(\d+) cause=(\d+) ms=(\d+)/.exec(text); return m && m.slice(1).map(Number); };

/* 一次构建、三次运行（基准、同刺激再跑、加 40 个无关探针），两条用例共用 */
let espRuns = null;
function esp() {
  espRuns ??= (async () => {
    const ctx = await createContext({ quiet: true });
    const artifact = await prepareSimulation(ctx, { sketch: sketch('inv_esp_clock'), fqbn: C3, wired: true });
    const caps = await simCapabilities(ctx, { fqbn: C3 });
    const run = async (extra = []) => {
      const power = [];
      const r = await simulate(ctx, {
        artifact, duration: `${ESP_MS}ms`, seed: 1, circuit: { devices: [], stimuli: ESP_POWER, probes: espProbes(extra) },
        onDeviceEvent: (e) => { if (e.kind === 'power') power.push([e.us, e.data.on]); },
      });
      return { r, power };
    };
    const base = await run();
    const again = await run();
    const crowded = await run(scatter(11, 40, ESP_MS));
    return { caps, base, again, crowded };
  })();
  return espRuns;
}

const espFacts = (x) => ({ serial: x.serial, timeline: x.serialTimeline, pins: x.pins, boot: x.boot, sleep: x.sleep, simulatedMs: x.simulatedMs, probe: x.probes[0] });
const clockLines = (r) => r.serialTimeline.segments.map((s) => /^t (\d+) us (\d+)/.exec(s.text)).filter(Boolean).map((m) => [Number(m[1]), Number(m[2])]);

test('ESP32-C3 (esp-emu): Flash survives power cycles and deep sleeps, RTC memory only deep sleeps; every power-on is a start, timer wakes follow the IDF timer (native sleep), power cuts end a sleep; millis/esp_timer run at host speed; runs repeat exactly', { skip: !enabled }, async () => {
  const { caps, base: { r, power }, again, crowded } = await esp();
  assert.equal(caps.lifecycle.storage.flash.preservedOnPowerCycle, true);
  assert.equal(caps.lifecycle.deepSleep.rtcMemoryPreserved, true);
  assert.equal(r.engine, 'esp-emu');
  assert.equal(r.clock.controlled, true);
  assert.equal(r.stoppedBy, 'duration');
  assert.equal(r.simulatedMs, ESP_MS);
  assert.deepEqual(power, ESP_POWER.map((s) => [Math.round(s.at * 1000), s.power]));

  /* 启动：上电 5 次（含首次）+ 定时唤醒 2 次 = 7；终点前 1 µs 的那次没进 setup */
  const segs = r.serialTimeline.segments;
  const lines = segs.map((s) => ({ ...s, boot: parseBoot(s.text) })).filter((s) => s.boot);
  assert.deepEqual(lines.map((s) => s.boot.slice(0, 3)), [[1, 1, 0], [2, 2, 4], [3, 1, 0], [4, 1, 0], [5, 2, 4], [6, 1, 0]], r.serial.slice(-3000));
  assert.equal(r.boot.starts, 7);
  assert.equal(r.boot.setupEntries, 6);
  assert.equal(r.boot.setup, false, 'the last start (1 us before the end) never reached setup()');
  assert.ok(r.warnings?.some((w) => w.driver === 'boot'), 'and the result says so');
  assert.deepEqual(r.boot.restarts.map((x) => [x.cause, x.wake?.source, x.unexpected]), [['deep-sleep', 'timer', false], ['deep-sleep', 'timer', false]]);

  /* 睡眠：定时唤醒按 IDF 交给 RTC 定时器的时长（150 ms − 唤醒开销补偿，原生睡眠）；睡眠中断电在断电时刻以 power-off 结束 */
  const sleeps = r.sleep.deepSleeps;
  assert.deepEqual(sleeps.map((s) => s.wake?.source), ['timer', 'power-off', 'timer', 'power-off']);
  assert.deepEqual(sleeps.map((s) => s.native), [true, true, true, true]);
  for (const s of sleeps.filter((x) => x.wake.source === 'timer')) assert.ok(nativeTimerSleep(s.toUs - s.fromUs, 150_000), `timer sleep lasted ${s.toUs - s.fromUs} us`);
  assert.deepEqual(sleeps.filter((x) => x.wake.source === 'power-off').map((s) => s.toUs), [560_000, 1_150_000]);
  assert.ok(Math.abs(r.sleep.sleptUs + r.sleep.awakeUs - r.simulatedMs * 1000) <= 500, 'slept + awake = simulated time');

  /* 关电与睡眠中：没有串口、没有引脚边沿 */
  const quiet = [...offIntervals(ESP_POWER, ESP_MS * 1000), ...sleeps.map((s) => [s.fromUs, s.toUs ?? ESP_MS * 1000])];
  for (const [from, to] of quiet) {
    assert.deepEqual(segs.filter((s) => s.us > from && s.us < to), [], `serial while off or asleep (${from}, ${to})`);
    assert.deepEqual(r.pins.filter((p) => p.ms * 1000 > from && p.ms * 1000 < to), [], `pin edges while off or asleep (${from}, ${to})`);
  }
  assert.deepEqual(r.probes[0].values.map((v) => v.value), [null], 'GPIO6 is released while the MCU is off');

  /* 固件时间与宿主同速：每次启动（上电时刻或唤醒时刻）之后，宿主时刻 − 启动时刻 − millis ∈ [0, 3.1] ms（ESP 按批次到达，≤ 一个时间片），esp_timer 与 millis 相差 < 1 ms */
  const starts = [0, ...powerFlips(ESP_POWER).filter((f) => f.on).map((f) => f.us), ...sleeps.filter((s) => s.wake.source === 'timer').map((s) => s.toUs)].sort((a, b) => a - b);
  let checked = 0;
  for (const g of byBoot(segs, starts)) {
    for (const s of g.lines) {
      const m = /^t (\d+) us (\d+)/.exec(s.text);
      if (!m) continue;
      const [ms, us] = [Number(m[1]), Number(m[2])];
      const lag = (s.us - g.us) / 1000 - ms;
      assert.ok(lag >= 0 && lag <= 3.1, `start at ${g.us} us: "t ${ms}" arrived ${lag.toFixed(3)} ms after millis said`);
      assert.ok(Math.abs(us / 1000 - ms) < 1, `esp_timer ${us} us vs millis ${ms}`);
      checked++;
    }
  }
  /* 默认 fast-80 时冷启动进 setup 约 25 ms（native 160 MHz 约 19 ms），6 次上电内共打印 27+ 行 20 ms 节拍，逐行核对宿主/固件时钟一致 */
  assert.ok(checked >= 25, `checked ${checked} clock lines`);

  /* 同一刺激与种子再跑一次：逐项相同 */
  assert.deepEqual(espFacts(again.r), espFacts(r), 'same firmware, circuit, stimuli and seed: identical run');

  /* 多加 40 个无关探针（关电与睡眠区间里也有）：主机对固件输出的处理只落在固件自己的批网格上（HOST_CONTRACT §4.1 clock、§18.1），
   * 所以除了探针本身，串口、串口时间线、引脚边沿时刻、启动、睡眠与唤醒时刻逐项相同（固件看到的 esp_timer 见下一条） */
  const without = (x) => ({ ...espFacts(x), probe: null });
  assert.deepEqual(without(crowded.r), without(r), 'extra observation timers do not change anything the run reports');
});

/* 曾是合同空白（agent/power-clock-fixes 改为固定批网格后是真实断言）：纯观测（探针）是否允许改变固件看到的时间。
 * 修复前的事实（试跑，对 esp-emu 包了一层记录 uart_input / run_batch 的代理）：esp-emu 自身对批次切分不敏感——同一启动里只要主机没有往固件写字节，被截止切碎的批次执行出的指令流逐周期相同；
 * 但替身向主机发请求（b：唤醒原因、j：RTC 段、随机数种子……）后，主机的回复要等发出请求的那一批跑完才写回（hostlink.feed → write → uart_input），
 * 那一批在哪个周期结束取决于下一个截止——探针、断言、刺激都是截止。冷启动里只在 16.443 ms 放一个探针，回复就从第 2632000 周期提前到 2630880 周期，固件随后读到的 esp_timer 差 1 µs；
 * 入睡（z 帧）同理落在那一批的末尾（§18.1 已声明 ≤ 25 µs），唤醒时刻随之移动。所以加观测会让固件看到的微秒级时间变化（至多一批：C3 25 µs）。
 * 合同（§4 clock：“因果对照只应在 controlled: true 的引擎上做精确时刻比较”，§6.1 探针“只读”）没有说观测定时器能否扰动固件；
 * 按 vs 不按的对照里，刺激本身也是截止，两次运行在刺激之前就可能在微秒级上不同。
 * 修复：主机回复与入睡的生效点只由固件自己的周期数决定（每次启动以来请求周期数的 4000 整数倍，src/sim/engines/espemu.mjs createEmuPort），截止只决定一步跑到哪 */
test('esp-emu (HOST_CONTRACT §4.1 clock): extra observation timers do not change what the firmware sees — host replies and sleep entry land on the fixed batch grid, not on deadline-dependent batch ends', { skip: !enabled }, async () => {
  const { base, crowded } = await esp();
  /* 只比固件看到并打印出来的东西（串口文字含 millis 与 esp_timer）与入睡时刻；宿主记下的引脚 / 串口到达时刻按批次量化，不在这条里 */
  assert.equal(crowded.r.serial, base.r.serial);
  assert.deepEqual(crowded.r.sleep.deepSleeps.map((s) => [s.fromUs, s.toUs]), base.r.sleep.deepSleeps.map((s) => [s.fromUs, s.toUs]));
});

/* ================================================================== *
 *  esp-emu 醒着空闲时的等待（HOST_CONTRACT §4.1 clock：run_until 把 WAITI / WFI 停在请求的周期上）
 * ================================================================== */

/* delay() 为主的固件（inv_esp_idle）：CPU 大部分时间在 IDF 空闲任务的 WAITI / WFI 里，esp-emu 1.1.0 的 run_until 快进到唤醒或截止、先到者为准。
 * 主机仍只按网格处理输出、观测不切批：加 40 个散落的探针与一条时间窗断言之后，固件打印的 esp_timer 微秒、串口时间线、引脚边沿时刻、启动与深睡逐项相同；
 * 按键（输入阶段的截止）落在空闲里，CPU 停在按下与松开那一刻，固件在下一次轮询时看到。
 * 等待真的发生在模拟器里：CPU 采样（cpu: true，每个网格点记各核 PC）里每个核最热的函数是空闲任务的等待（S3 两个核都在等——1.0.0 时只许 0 号核等，1 号核空转） */
const IDLE_MS = 1200;
const IDLE_STIMULI = [{ at: 300, device: 'key', action: 'hold', ms: 100 }, { at: 803.217, device: 'key', action: 'hold', ms: 40 }];
const idleCircuit = (extra) => ({
  devices: [
    { id: 'key', type: 'button', pins: { pin: 'GPIO4' }, to: 'gnd', pull: 'none' },
    { id: 'tick', type: 'led', pins: { pin: 'GPIO5' } },
    { id: 'follow', type: 'led', pins: { pin: 'GPIO6' } },
  ],
  stimuli: IDLE_STIMULI,
  probes: [{ pin: 'GPIO5', path: 'level', at: 600 }, ...extra.map((at, i) => ({ pin: i % 2 ? 'GPIO5' : 'GPIO6', path: 'level', at }))],
  expect: extra.length ? [{ device: 'follow', path: 'on', from: 820, to: 840, mode: 'ever', equals: true, every: 0.37 }] : [],
});
const idleFacts = (x) => ({ serial: x.serial, timeline: x.serialTimeline, pins: x.pins, boot: x.boot, sleep: x.sleep, simulatedMs: x.simulatedMs, cpu: x.cpu });
const idleLines = (r) => r.serialTimeline.segments.map((s) => ({ us: s.us, m: /^t (\d+) us (\d+) key (\d)/.exec(s.text) })).filter((x) => x.m).map(({ us, m }) => ({ us, ms: Number(m[1]), fw: Number(m[2]), key: Number(m[3]) }));
/* IDF 空闲任务里等中断的函数（RISC-V 的 wfi、Xtensa 的 waiti 分别包在这几个函数里） */
const WAITING = /^(esp_cpu_wait_for_intr|rv_utils_wait_for_intr|esp_pm_impl_waiti|cpu_hal_waiti|xt_utils_wait_for_intr)$/;

async function idleInvariance(fqbn, harts) {
  const ctx = await createContext({ quiet: true });
  const artifact = await prepareSimulation(ctx, { sketch: sketch('inv_esp_idle'), fqbn, wired: true });
  const run = (extra = []) => simulate(ctx, { artifact, duration: `${IDLE_MS}ms`, seed: 1, cpu: true, circuit: idleCircuit(extra) });
  const base = await run();
  const crowded = await run(scatter(23, 40, IDLE_MS));
  assert.deepEqual(base.clock, { controlled: true });
  for (let hart = 0; hart < harts; hart++) {
    const top = base.cpu.hot.find((h) => h.hart === hart);
    assert.match(top?.function ?? '', WAITING, `hart ${hart} spends its time waiting: ${JSON.stringify(base.cpu.hot.filter((h) => h.hart === hart))}`);
  }
  assert.equal(base.stoppedBy, 'duration');
  assert.equal(base.simulatedMs, IDLE_MS);
  /* 固件的行为本身：深睡 50 ms 按定时唤醒（C3 原生睡眠：减去 IDF 的唤醒开销补偿，见 nativeTimerSleep；S3 主机接管：正好 50 ms）；按键在两段按下期间被看到，之外没有 */
  const [slept] = base.sleep.deepSleeps;
  assert.deepEqual(base.sleep.deepSleeps.map((s) => [s.wake?.source, Boolean(s.native)]), [['timer', fqbn === C3]]);
  if (fqbn === C3) assert.ok(nativeTimerSleep(slept.toUs - slept.fromUs, 50_000), `timer sleep lasted ${slept.toUs - slept.fromUs} us`);
  else assert.equal(slept.toUs - slept.fromUs, 50_000);
  const lines = idleLines(base);
  assert.ok(lines.length > 120, `${lines.length} lines`);
  for (const l of lines) {
    const held = IDLE_STIMULI.some((s) => l.us > s.at * 1000 + 7_500 && l.us < (s.at + s.ms) * 1000);
    const free = IDLE_STIMULI.every((s) => l.us < s.at * 1000 || l.us > (s.at + s.ms) * 1000 + 7_500);
    if (held) assert.equal(l.key, 1, `key at ${l.us} us`);
    if (free) assert.equal(l.key, 0, `key at ${l.us} us`);
    assert.ok(Math.abs(l.fw / 1000 - l.ms) < 1, `esp_timer ${l.fw} us vs millis ${l.ms}`);
  }
  assert.equal(crowded.checks[0].ok, true, JSON.stringify(crowded.checks[0]));
  /* 加观测：除了探针与断言本身，逐项相同——包括固件读到的 esp_timer（在串口里）与网格点上的 CPU 采样 */
  assert.deepEqual(idleFacts(crowded), idleFacts(base), 'extra observation timers do not change anything the firmware does while it idles');
  return { base, crowded };
}

test('esp-emu ESP32-C3 idle (HOST_CONTRACT §4.1 clock): the CPU waits in WFI and run_until stops it at input deadlines, so 40 extra probes and a window check change nothing — esp_timer readings, serial timeline, pin edges, boot and sleep are identical', { skip: !enabled }, async () => {
  await idleInvariance(C3, 1);
});

test('esp-emu ESP32-S3 idle: the same invariance on the dual-core Xtensa chip, with both cores waiting', { skip: !enabled }, async () => {
  await idleInvariance('esp32:esp32:esp32s3', 2);
});

/* 截止落在节拍唤醒附近（inv_esp_idle_race）：固件先报节拍中断的 esp_timer 相位，第二次运行把 601 个输入截止排在“节拍 − 5 µs … 节拍 + 25 µs”的相位上（步长 0.05 µs，每毫秒一个），
 * 覆盖截止落在 CPU 等待中、被节拍叫醒的那一刻与醒后回到空闲之间的每个位置：run_until 停在每个截止上，全程不越过任何截止，每次按下与松开都生效。
 * （1.0.0 时这条用来钉住替身闹钟与 WAITI 之间的竞争；闹钟删除后它检验的是 run_until 的边界本身） */
test('esp-emu ESP32-C3 idle: input deadlines at every phase around a tick wake are all honoured', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const artifact = await prepareSimulation(ctx, { sketch: sketch('inv_esp_idle_race'), fqbn: C3, wired: true });
  const circuit = (stimuli) => ({ devices: [{ id: 'key', type: 'button', pins: { pin: 'GPIO4' }, to: 'gnd', pull: 'up' }], stimuli });
  const probe = await simulate(ctx, { artifact, duration: '60ms', circuit: circuit([]) });
  const tickUs = Number(/tick (\d+)/.exec(probe.serial)?.[1]);
  assert.ok(tickUs > 0, probe.serial);
  const first = Math.ceil(tickUs / 1000) + 20; const n = 601;
  const stimuli = Array.from({ length: n }, (_, k) => ({ at: first + k + ((tickUs % 1000) - 5 + k * 0.05) / 1000, device: 'key', action: k % 2 ? 'release' : 'press' }));
  const r = await simulate(ctx, { artifact, duration: `${first + n + 5}ms`, circuit: circuit(stimuli) });
  assert.equal(r.stoppedBy, 'duration');
  assert.equal(r.devices.key.state.presses, Math.ceil(n / 2));
});
