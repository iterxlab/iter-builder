/**
 * [INPUT]: Public simulate API, AccelStepper 1.64 and the stepper_accel sketch.
 * [OUTPUT]: UNO / ESP32-C3 evidence for the stepper-driver model (A4988 full step, DRV8825 1/16 via MODE2, TMC2209 1/64 via MS2 with its DIR-low-forward counter) and UNO evidence for uln2003-stepper (Arduino Stepper 1.1.3, AccelStepper HALF4WIRE: followed steps, and position ranges where a library releases the coils right after its last pattern):
 *           STEP/DIR position after two AccelStepper moves, and no steps while the active-low ENABLE is released.
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in to real board builds and controlled simulation.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/stepper_accel/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

for (const [board, fqbn, platformVersion, step, dir, en, ms3] of [
  ['UNO', 'arduino:avr:uno', '1.8.8', 'D3', 'D4', 'D5', 'D6'],
  ['ESP32-C3', 'esp32:esp32:esp32c3', '3.3.12', 'GPIO4', 'GPIO5', 'GPIO6', 'GPIO7'],
  /* S3 这一格曾为全局 AccelStepper 构造函数里的 float（Xtensa CPENABLE，espressif/esp-emulator#60）而设，与 firmware.test.mjs 的 S3 float-ctor 用例同一机制，步进模型断言与 C3 相同，不再单跑 */
]) {
  test(`${board}: AccelStepper drives A4988 and DRV8825 STEP/DIR; a released ENABLE counts no steps`, { skip: !enabled }, async () => {
    const ctx = await createContext({ quiet: true });
    const result = await simulate(ctx, {
      sketch, fqbn, platformVersion, lockedLibraries: ['AccelStepper@1.64'], duration: '3s', until: 'stepper done',
      circuit: {
        devices: [
          { id: 'a4988', type: 'stepper-driver', chip: 'a4988', pins: { step, dir, en } },
          { id: 'drv', type: 'stepper-driver', chip: 'drv8825', pins: { step, dir, en, ms3 } },
          // TMC2209 standalone on the same STEP/DIR/ENN, the MODE2 line on its MS2: MS2 high, MS1 pulled down = 1/64.
          { id: 'tmc', type: 'stepper-driver', chip: 'tmc2209', pins: { step, dir, en, ms2: ms3 } },
        ],
      },
    });
    assert.match(result.serial, /at 200\r?\nat -100\r?\nstepper done/);
    const a = result.devices.a4988.state; const d = result.devices.drv.state;
    assert.deepEqual([a.microsteps, a.position, a.steps, a.enabled], [1, -100, 500, false]);
    assert.deepEqual([d.microsteps, d.position, d.steps], [16, -100, 500], 'both drivers see the same STEP edges');
    const t = result.devices.tmc.state;
    // TMC2209: a step with DIR low increases the microstep counter, so AccelStepper's DIR-high moves count down on it.
    assert.deepEqual([t.microsteps, t.position, t.steps, t.enabled], [64, 100, 500, false]);
    assert.equal(result.devices.a4988.level, 'device');
  });
}

const uln2003Sketch = fileURLToPath(new URL('./sketches/uln2003_stepper/', import.meta.url));
test('UNO: Arduino Stepper and AccelStepper HALF4WIRE turn a 28BYJ-48 through a ULN2003 by the IN1..IN4 phase sequence', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const events = [];
  const result = await simulate(ctx, {
    sketch: uln2003Sketch, fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries: ['AccelStepper@1.64', 'Stepper@1.1.3'],
    duration: '5s', until: 'uln2003 done', onDeviceEvent: (e) => events.push(e),
    circuit: { devices: [{ id: 'motor', type: 'uln2003-stepper', pins: { in1: 'D8', in2: 'D9', in3: 'D10', in4: 'D11' } }] },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  const s = result.devices.motor.state;
  // Stepper.h steps every 2.93 ms (10 rpm x 2048), slower than the 600 Hz pull-in of the 28BYJ-48 datasheet, so each step is followed:
  // the first two-phase step (IN2+IN3) is the reference, 99 more forward = +198 half steps, 39 of the 40 back = -78 -> 120.
  // The 40th pattern is written and release() switches the coils off within microseconds (holds 5/16/10 µs): the datasheet does not say
  // whether the rotor moved toward it, so the model reports the range 118..120 and one unmodeled record instead of claiming either.
  const unmodeled = events.filter((e) => e.device === 'motor' && e.kind === 'unmodeled').map((e) => e.data);
  assert.deepEqual(unmodeled.map((u) => u.positionRange), [[118, 120], [416, 417]]);
  assert.ok(unmodeled.every((u) => u.holdsUs.every((us) => us < 1667)), JSON.stringify(unmodeled));
  /* 上电后 66.025 ms 的复位时间里（UNO 低熔丝 0xFF，HOST_CONTRACT §4.1 boot.startup）引脚高阻、线圈不通电，转子位置未知：发布的状态没有位置也没有范围 */
  const releaseUs = result.boot.startup.powerOns[0].runAt;
  const beforeFirmware = events.filter((e) => e.device === 'motor' && e.kind === 'stepper' && e.us < releaseUs);
  assert.ok(beforeFirmware.length > 0 && beforeFirmware.every((e) => !e.data.energized && e.data.position === null && e.data.positionRange === null), JSON.stringify(beforeFirmware));
  assert.ok(events.some((e) => e.device === 'motor' && e.kind === 'stepper' && e.data.position === null && e.data.energized === false
    && e.data.positionRange?.join() === '118,120'), 'released after Stepper.h: a range, not a position');
  // AccelStepper HALF4WIRE starts at its case 1 (IN1+IN2) with a slow first step: from anywhere in 118..120 the rotor ends on that field at 118,
  // so the range collapses. Cases 2..299 then run within the pull-out rate (≥ 1.25 ms a beat after a followed start): +298 -> 416.
  // The 300th pattern is again cut off at once by disableOutputs(): 416..417. The library's own counter says 300 (417).
  assert.deepEqual([s.position, s.positionRange, s.uncertain, s.unmodeled, s.energized, s.direction], [null, [416, 417], true, 2, false, 'forward']);
  assert.equal(s.steps, 198 + 78 + 298, 'half steps the datasheet guarantees, counted only between known positions');
  assert.match(result.serial, /stepper\.h done/);
  assert.equal(result.devices.motor.level, 'device');
});
