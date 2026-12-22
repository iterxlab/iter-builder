/**
 * [INPUT]: 依赖 src/index 的 createContext/prepareSimulation/simulate，临时草图目录，联网平台缓存（esp32s3 / esp32 / esp32c3）。
 * [OUTPUT]: ESP32 固件替身快路径与运行期 80 MHz 时钟回归测试（覆盖 esp32s3、esp32、esp32c3）：
 *           1) `pinMode(PIN, INPUT_PULLUP)` / `INPUT_PULLDOWN` 同批紧接 `digitalRead(PIN)` 必经脏同步读到 1/0；
 *           2) `digitalWrite(OUT_PIN, HIGH/LOW)` 经 `buffer` 器件回环至 `IN_PIN` 同批紧接 `digitalRead(IN_PIN)` 必经脏同步读到最新电平；
 *           3) `OUTPUT` 引脚回读与 `gpio_hold_en` / `gpio_hold_dis` 保持期间及解除后的回读语义；
 *           4) 直读快路径下紧循环轮询外部按钮按下/松开时刻精度与高轮询吞吐；
 *           5) 运行期 80 MHz（`fast-80`）与原生频率（`native`，同构建产物零重编）下 `delay(100)`、`delayMicroseconds(500)`、`millis()`、`esp_timer_get_time()` 及宿主时钟同步精度，以及 `setup()` 内用户显式调用 `setCpuFrequencyMhz(...)` 原样穿透。
 * [POS]: test/sim 的真实固件回归；ITERB_E2E=1 时启用，已登记在 package.json 的 test:sim 清单。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createContext, prepareSimulation, simulate } from '../../src/index.mjs';

const enabled = process.env.ITERB_E2E === '1';

const TARGETS = [
  {
    label: 'ESP32-S3',
    fqbn: 'esp32:esp32:esp32s3',
    nativeMhz: 240,
    pins: { pull: 4, out: 5, in: 6, hold: 7, btn: 8, led: 9 },
  },
  {
    label: 'ESP32 classic',
    fqbn: 'esp32:esp32:esp32',
    nativeMhz: 240,
    pins: { pull: 16, out: 17, in: 18, hold: 19, btn: 21, led: 22, inputOnly: 34 },
  },
  {
    label: 'ESP32-C3',
    fqbn: 'esp32:esp32:esp32c3',
    nativeMhz: 160,
    pins: { pull: 2, out: 3, in: 4, hold: 5, btn: 6, led: 7 },
  },
];

function gpioFastpathSketch(pins) {
  const inputOnlyBlock = pins.inputOnly !== undefined
    ? `
  pinMode(${pins.inputOnly}, INPUT);
  int io1 = digitalRead(${pins.inputOnly});
  int io2 = digitalRead(${pins.inputOnly});
  Serial.printf("INONLY=%d,%d\\n", io1, io2);`
    : '';
  return `
#include <Arduino.h>
#include <driver/gpio.h>

static const int PULL_PIN = ${pins.pull};
static const int OUT_PIN  = ${pins.out};
static const int IN_PIN   = ${pins.in};
static const int HOLD_PIN = ${pins.hold};
static const int BTN_PIN  = ${pins.btn};
static const int LED_PIN  = ${pins.led};

static int lastPressed = -1;
static uint32_t pollCount = 0;

void setup() {
  Serial.begin(115200);

  // Warm up direct fast path (clears initial boot hostPinSyncPending).
  pinMode(BTN_PIN, INPUT_PULLUP);
  int btnInit1 = digitalRead(BTN_PIN);
  int btnInit2 = digitalRead(BTN_PIN);

  // 1) pinMode(INPUT_PULLUP / INPUT_PULLDOWN) immediately followed by digitalRead() in the same batch.
  pinMode(PULL_PIN, INPUT_PULLUP);
  int pUp = digitalRead(PULL_PIN);
  int pUpFast = digitalRead(PULL_PIN);
  pinMode(PULL_PIN, INPUT_PULLDOWN);
  int pDn = digitalRead(PULL_PIN);
  int pDnFast = digitalRead(PULL_PIN);
  pinMode(PULL_PIN, INPUT_PULLUP);
  int pUp2 = digitalRead(PULL_PIN);
  int pUp2Fast = digitalRead(PULL_PIN);
  Serial.printf("PULL=%d,%d,%d,%d,%d,%d btnInit=%d,%d\\n", pUp, pUpFast, pDn, pDnFast, pUp2, pUp2Fast, btnInit1, btnInit2);

  // 2) digitalWrite(OUT_PIN, HIGH/LOW) -> buffer loopback -> digitalRead(IN_PIN) in the same batch.
  pinMode(OUT_PIN, OUTPUT);
  pinMode(IN_PIN, INPUT);
  digitalWrite(OUT_PIN, LOW);
  int lbInit1 = digitalRead(IN_PIN);
  int lbInit2 = digitalRead(IN_PIN); // clears hostPinSyncPending before the HIGH write
  digitalWrite(OUT_PIN, HIGH);
  int lbHi1 = digitalRead(IN_PIN);
  int lbHi2 = digitalRead(IN_PIN);
  digitalWrite(OUT_PIN, LOW);
  int lbLo1 = digitalRead(IN_PIN);
  int lbLo2 = digitalRead(IN_PIN);
  Serial.printf("LOOP=%d,%d,%d,%d,%d,%d\\n", lbInit1, lbInit2, lbHi1, lbHi2, lbLo1, lbLo2);

  // 3) OUTPUT pin readback (must stay accurate across consecutive reads when hostPinSyncPending is false).
  digitalWrite(OUT_PIN, HIGH);
  int outHi1 = digitalRead(OUT_PIN);
  int outHi2 = digitalRead(OUT_PIN);
  digitalWrite(OUT_PIN, LOW);
  int outLo1 = digitalRead(OUT_PIN);
  int outLo2 = digitalRead(OUT_PIN);
  Serial.printf("OUT=%d,%d,%d,%d\\n", outHi1, outHi2, outLo1, outLo2);

  // 4) gpio_hold_en / gpio_hold_dis readback (host holds HIGH during LOW write; release applies deferred LOW).
  pinMode(HOLD_PIN, OUTPUT);
  digitalWrite(HOLD_PIN, HIGH);
  gpio_hold_en((gpio_num_t)HOLD_PIN);
  digitalWrite(HOLD_PIN, LOW);
  int holdHi1 = digitalRead(HOLD_PIN);
  int holdHi2 = digitalRead(HOLD_PIN);
  gpio_hold_dis((gpio_num_t)HOLD_PIN);
  int holdLo1 = digitalRead(HOLD_PIN);
  int holdLo2 = digitalRead(HOLD_PIN);
  Serial.printf("HOLD=%d,%d,%d,%d\\n", holdHi1, holdHi2, holdLo1, holdLo2);
  ${inputOnlyBlock}

  // 5) Prepare tight-loop button mirroring under direct fast path.
  pinMode(LED_PIN, OUTPUT);
  digitalWrite(LED_PIN, LOW);
  lastPressed = (digitalRead(BTN_PIN) == LOW) ? 1 : 0;
  Serial.printf("READY pressed=%d ms=%lu\\n", lastPressed, (unsigned long)millis());
}

void loop() {
  int pressed = (digitalRead(BTN_PIN) == LOW) ? 1 : 0;
  pollCount++;
  if (pressed != lastPressed) {
    lastPressed = pressed;
    digitalWrite(LED_PIN, pressed ? HIGH : LOW);
    Serial.printf("EDGE state=%d ms=%lu us=%lld polls=%lu\\n",
      pressed, (unsigned long)millis(), (long long)esp_timer_get_time(), (unsigned long)pollCount);
  }
}
`;
}

function clockAccuracySketch() {
  return `
#include <Arduino.h>

void setup() {
  Serial.begin(115200);
  uint32_t fBoot = getCpuFrequencyMhz();
  long ccpm = clockCyclesPerMicrosecond();
  Serial.printf("BOOT freq=%lu fcpu=%lu ccpm=%ld\\n",
    (unsigned long)fBoot, (unsigned long)F_CPU, ccpm);

  uint32_t m0 = millis();
  int64_t u0 = esp_timer_get_time();
  Serial.printf("START ms=%lu us=%lld\\n", (unsigned long)m0, (long long)u0);
  delay(100);
  uint32_t m1 = millis();
  int64_t u1 = esp_timer_get_time();
  Serial.printf("D100 dms=%lu dus=%lld\\n", (unsigned long)(m1 - m0), (long long)(u1 - u0));

  int64_t du0 = esp_timer_get_time();
  delayMicroseconds(500);
  int64_t du1 = esp_timer_get_time();
  Serial.printf("D500US dus=%lld\\n", (long long)(du1 - du0));
}

void loop() {
  delay(20);
}
`;
}

function userOverrideClockSketch(targetMhz) {
  return `
#include <Arduino.h>

void setup() {
  Serial.begin(115200);
  uint32_t fBefore = getCpuFrequencyMhz();
  bool ok = setCpuFrequencyMhz(${targetMhz});
  uint32_t fAfter = getCpuFrequencyMhz();
  long ccpmAfter = clockCyclesPerMicrosecond();

  uint32_t m0 = millis();
  int64_t u0 = esp_timer_get_time();
  Serial.printf("START freq=%lu\\n", (unsigned long)fAfter);
  delay(100);
  uint32_t m1 = millis();
  int64_t u1 = esp_timer_get_time();

  int64_t du0 = esp_timer_get_time();
  delayMicroseconds(500);
  int64_t du1 = esp_timer_get_time();
  Serial.printf("OVERRIDE before=%lu ok=%d after=%lu ccpm=%ld dms=%lu dus=%lld d500us=%lld\\n",
    (unsigned long)fBefore, ok ? 1 : 0, (unsigned long)fAfter, ccpmAfter,
    (unsigned long)(m1 - m0), (long long)(u1 - u0), (long long)(du1 - du0));
}

void loop() {
  delay(20);
}
`;
}

async function withTempSketch(name, code, fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `iterb-fastpath-`));
  const dir = path.join(root, name);
  try {
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${name}.ino`), code, 'utf8');
    return await fn(dir);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

function hostLineUs(result, pattern) {
  const seg = result.serialTimeline.segments.find((s) => pattern.test(s.text));
  return seg ? seg.us : null;
}

for (const target of TARGETS) {
  test(`${target.label}: guarded direct GPIO fast-path preserves same-batch pull/loopback/output/hold semantics and tight-loop button timing`, { skip: !enabled }, async () => {
    const ctx = await createContext({ quiet: true });
    const { pins } = target;
    await withTempSketch(`gpio_${target.fqbn.split(':').at(-1)}`, gpioFastpathSketch(pins), async (sketchDir) => {
      const artifact = await prepareSimulation(ctx, { sketch: sketchDir, fqbn: target.fqbn, wired: true });
      const devices = [
        { id: 'loop', type: 'buffer', pins: { a1: `GPIO${pins.out}`, y1: `GPIO${pins.in}` } },
        { id: 'btn', type: 'button', pins: { pin: `GPIO${pins.btn}` }, to: 'gnd', pull: 'none' },
        { id: 'led', type: 'led', pins: { pin: `GPIO${pins.led}` } },
      ];
      if (pins.inputOnly !== undefined) {
        devices.push({ id: 'inonly', type: 'button', pins: { pin: `GPIO${pins.inputOnly}` }, to: 'gnd', pull: 'up' });
      }
      const stimuli = [
        { at: 120, device: 'btn', action: 'hold', ms: 80 },
        { at: 260, device: 'btn', action: 'hold', ms: 50 },
      ];
      const r = await simulate(ctx, { artifact, duration: '380ms', circuit: { devices, stimuli } });

      assert.equal(r.engine, 'esp-emu');
      assert.equal(r.stoppedBy, 'duration', r.serial);
      assert.equal(r.fault ?? null, null, JSON.stringify(r.fault));
      assert.equal(r.boot.panics.length, 0, JSON.stringify(r.boot.panics));

      // 1) INPUT_PULLUP / INPUT_PULLDOWN same-batch readback
      assert.match(r.serial, /PULL=1,1,0,0,1,1 btnInit=1,1/, r.serial);
      // 2) OUT_PIN -> buffer loopback -> IN_PIN same-batch readback
      assert.match(r.serial, /LOOP=0,0,1,1,0,0/, r.serial);
      // 3) OUTPUT pin readback
      assert.match(r.serial, /OUT=1,1,0,0/, r.serial);
      // 4) gpio_hold_en / gpio_hold_dis readback
      assert.match(r.serial, /HOLD=1,1,0,0/, r.serial);
      // Classic ESP32 input-only GPIO34 direct readback
      if (pins.inputOnly !== undefined) {
        assert.match(r.serial, /INONLY=1,1/, r.serial);
      }

      // 5) External button press/release timing accuracy under direct read
      const edges = [...r.serial.matchAll(/EDGE state=(\d) ms=(\d+) us=(\d+) polls=(\d+)/g)]
        .map((m) => ({ state: Number(m[1]), ms: Number(m[2]), us: Number(m[3]), polls: Number(m[4]) }));
      assert.equal(edges.length, 4, `expected 4 button edges, got: ${r.serial}`);
      assert.deepEqual(edges.map((e) => e.state), [1, 0, 1, 0]);
      assert.equal(r.devices.led.state.onCount, 2, JSON.stringify(r.devices.led.state));
      assert.equal(r.devices.led.state.intervals.length, 2, JSON.stringify(r.devices.led.state));
      assert.ok(Math.abs(r.devices.led.state.intervals[0].ms - 80) <= 1, JSON.stringify(r.devices.led.state));
      assert.ok(Math.abs(r.devices.led.state.intervals[1].ms - 50) <= 1, JSON.stringify(r.devices.led.state));

      // Verify press/release durations match stimuli (80ms and 50ms) tightly.
      const hold1Us = edges[1].us - edges[0].us;
      const hold2Us = edges[3].us - edges[2].us;
      assert.ok(hold1Us >= 79_000 && hold1Us <= 82_000, `first hold duration ${hold1Us} us (expected ~80000 us)`);
      assert.ok(hold2Us >= 49_000 && hold2Us <= 52_000, `second hold duration ${hold2Us} us (expected ~50000 us)`);

      // Verify host-side edge timestamps match stimuli (120ms, 200ms, 260ms, 310ms) within <= 2ms.
      const ledEdges = r.pins.filter((p) => p.pin === `GPIO${pins.led}`).slice(-4);
      assert.equal(ledEdges.length, 4, JSON.stringify(ledEdges));
      const expectedMs = [120, 200, 260, 310];
      for (let i = 0; i < 4; i++) {
        const lag = ledEdges[i].ms - expectedMs[i];
        assert.ok(lag >= 0 && lag <= 2.0, `edge ${i} at ${ledEdges[i].ms} ms vs stimulus ${expectedMs[i]} ms (lag=${lag} ms)`);
      }

      // Direct fast path must execute far more tight-loop polls than UART round-trips would allow (~50k+ vs ~2k).
      assert.ok(edges[3].polls > 10_000, `expected direct fast-path polling (>10k polls), got ${edges[3].polls}`);
    });
  });

  test(`${target.label}: runtime 80 MHz (fast-80) vs native (${target.nativeMhz} MHz) preserves delay/micros/millis timing accuracy on the same artifact, and explicit setup() setCpuFrequencyMhz(${target.nativeMhz}) passes through`, { skip: !enabled }, async () => {
    const ctx = await createContext({ quiet: true });

    // Part A: Same artifact under fast-80 (default) and native clockProfile.
    await withTempSketch(`clk_${target.fqbn.split(':').at(-1)}`, clockAccuracySketch(), async (sketchDir) => {
      const artifact = await prepareSimulation(ctx, { sketch: sketchDir, fqbn: target.fqbn, wired: true });

      const runProfile = async (clockProfile, expectedMhz) => {
        const r = await simulate(ctx, {
          artifact, duration: '350ms', circuit: { devices: [] },
          ...(clockProfile ? { clockProfile } : {}),
        });
        assert.equal(r.engine, 'esp-emu');
        assert.equal(r.stoppedBy, 'duration', r.serial);
        assert.equal(r.fault ?? null, null, JSON.stringify(r.fault));

        const boot = /BOOT freq=(\d+) fcpu=(\d+) ccpm=(\d+)/.exec(r.serial);
        assert.ok(boot, `missing BOOT line: ${r.serial}`);
        assert.equal(Number(boot[1]), expectedMhz, `getCpuFrequencyMhz() under ${clockProfile ?? 'default'}: ${r.serial}`);
        assert.equal(Number(boot[3]), expectedMhz, `clockCyclesPerMicrosecond() under ${clockProfile ?? 'default'}: ${r.serial}`);

        const d100 = /D100 dms=(\d+) dus=(\d+)/.exec(r.serial);
        assert.ok(d100, `missing D100 line: ${r.serial}`);
        const dms = Number(d100[1]);
        const dus = Number(d100[2]);
        assert.ok(dms >= 98 && dms <= 105, `${target.label} (${expectedMhz} MHz): delay(100) millis delta=${dms} ms`);
        assert.ok(dus >= 98_000 && dus <= 105_000, `${target.label} (${expectedMhz} MHz): delay(100) esp_timer delta=${dus} us`);

        const d500 = /D500US dus=(\d+)/.exec(r.serial);
        assert.ok(d500, `missing D500US line: ${r.serial}`);
        const d500us = Number(d500[1]);
        assert.ok(d500us >= 490 && d500us <= 600, `${target.label} (${expectedMhz} MHz): delayMicroseconds(500) delta=${d500us} us`);

        // Verify host virtual clock aligns 1:1 with firmware delay(100).
        const startUs = hostLineUs(r, /^START /);
        const endUs = hostLineUs(r, /^D100 /);
        assert.ok(startUs !== null && endUs !== null, `missing serialTimeline markers: ${r.serial}`);
        const hostDeltaMs = (endUs - startUs) / 1000;
        assert.ok(hostDeltaMs >= 95 && hostDeltaMs <= 110, `${target.label} (${expectedMhz} MHz): host virtual delta=${hostDeltaMs.toFixed(2)} ms`);
      };

      await runProfile(undefined, 80);
      await runProfile('fast-80', 80);
      await runProfile('native', target.nativeMhz);
    });

    // Part B: Explicit user setCpuFrequencyMhz(nativeMhz) inside setup() passes through untouched.
    await withTempSketch(`clk_override_${target.fqbn.split(':').at(-1)}`, userOverrideClockSketch(target.nativeMhz), async (sketchDir) => {
      const artifact = await prepareSimulation(ctx, { sketch: sketchDir, fqbn: target.fqbn, wired: true });
      const r = await simulate(ctx, { artifact, duration: '350ms', circuit: { devices: [] } });
      assert.equal(r.engine, 'esp-emu');
      assert.equal(r.stoppedBy, 'duration', r.serial);
      assert.equal(r.fault ?? null, null, JSON.stringify(r.fault));

      const m = /OVERRIDE before=(\d+) ok=(\d) after=(\d+) ccpm=(\d+) dms=(\d+) dus=(\d+) d500us=(\d+)/.exec(r.serial);
      assert.ok(m, `missing OVERRIDE line: ${r.serial}`);
      assert.equal(Number(m[1]), 80, `boot should start at 80 MHz before user override: ${r.serial}`);
      assert.equal(Number(m[2]), 1, `user setCpuFrequencyMhz(${target.nativeMhz}) must succeed`);
      assert.equal(Number(m[3]), target.nativeMhz, `getCpuFrequencyMhz() after user override must be ${target.nativeMhz}`);
      assert.equal(Number(m[4]), target.nativeMhz, `clockCyclesPerMicrosecond() after user override must be ${target.nativeMhz}`);

      const dms = Number(m[5]);
      const dus = Number(m[6]);
      const d500us = Number(m[7]);
      assert.ok(dms >= 98 && dms <= 105, `post-override delay(100) dms=${dms}`);
      assert.ok(dus >= 98_000 && dus <= 105_000, `post-override delay(100) dus=${dus}`);
      assert.ok(d500us >= 490 && d500us <= 600, `post-override delayMicroseconds(500) dus=${d500us}`);

      const startUs = hostLineUs(r, /^START /);
      const endUs = hostLineUs(r, /^OVERRIDE /);
      assert.ok(startUs !== null && endUs !== null);
      const hostDeltaMs = (endUs - startUs) / 1000;
      assert.ok(hostDeltaMs >= 95 && hostDeltaMs <= 110, `post-override host virtual delta=${hostDeltaMs.toFixed(2)} ms`);
    });
  });
}
