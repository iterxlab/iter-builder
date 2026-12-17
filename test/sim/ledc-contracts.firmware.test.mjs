/**
 * [INPUT]: 依赖 createContext、simulate、./follow 的 followFirmware 与 test/sim/sketches/esp_ledc_contracts 真实 ESP32 固件。
 * [OUTPUT]: 在 ESP32-C3 / ESP32-S3（esp-emu）与经典 ESP32（QEMU）上验证 LEDC 通道冲突、芯片通道/定时器/位宽上限、
 *           detach 释放与重新绑定、同定时器改频联动、按引脚独立的 analogWriteFrequency/Resolution、pinMode(INPUT) 停波，
 *           以及经典 ESP32 只读脚 GPIO34 的输出与上拉拒绝（由 followFirmware 按可观察电路进度推进阶段，避免墙钟抖动）。
 * [POS]: test/sim 的真实固件回归；ITERB_E2E=1 时启用，已登记在 package.json 的 test:sim 清单。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';
import { followFirmware } from './follow.mjs';

const enabled = process.env.ITERB_E2E === '1';
const sketch = fileURLToPath(new URL('./sketches/esp_ledc_contracts/', import.meta.url));

const isServoAt = (id, pulseUs, angle) => (e) =>
  e.device === id && e.kind === 'position' && e.data.attached
  && e.data.periodUs === 20000
  && Math.abs(e.data.pulseUs - pulseUs) <= 1.5
  && Math.abs(e.data.angle - angle) <= 0.2;

function createContractFollow(pwm2Pin) {
  let sawPwm2 = false;
  let sawServoPwm = false;
  const checkServoPwm = isServoAt('servoPwm', 2000, 135);
  const checkPwm2Live = (e) =>
    e.kind === 'pin' && e.data.pin === pwm2Pin
    && Math.abs(e.data.frequencyHz - 1000) <= 5
    && e.data.dutyPct !== null && Math.abs(e.data.dutyPct - 25) <= 1;
  return followFirmware([
    { name: 'servoA-live', event: isServoAt('servoA', 1500, 90), send: [{ console: '1' }] },
    { name: 'servoB-live', event: isServoAt('servoB', 1000, 45), send: [{ console: '2' }] },
    {
      name: 'perpin-live',
      event: (e) => {
        if (checkPwm2Live(e)) sawPwm2 = true;
        if (checkServoPwm(e)) sawServoPwm = true;
        return sawPwm2 && sawServoPwm;
      },
      send: [{ console: '3' }],
    },
    {
      name: 'pwm2-stopped',
      event: (e) => e.kind === 'pin' && e.data.pin === pwm2Pin
        && e.data.level === null && e.data.driven === false && e.data.frequencyHz === 0,
      send: [{ console: '4' }],
    },
    { name: 'done', serial: /contracts-done/ },
  ]);
}

function verifyCommon(result, follow, events, pwm2Pin) {
  assert.equal(follow.done(), true, `trace=${JSON.stringify(follow.trace)} serial=${result.serial}`);
  assert.equal(result.stoppedBy, 'followed', result.serial);
  assert.deepEqual(follow.trace.map((t) => t.step), ['servoA-live', 'servoB-live', 'perpin-live', 'pwm2-stopped', 'done']);
  assert.match(result.serial, /unattached=0,0,0,0,0 bounds=0,0,0,0/);
  assert.match(result.serial, /collision=1,1,0,0 readA=1229,50/);
  assert.match(result.serial, /reacquire=1,0,0,0,1,1,1/);
  assert.match(result.serial, /perpin=50,1000/);
  assert.match(result.serial, /inputstop=0/);

  // servoB must stay completely silent until host acknowledges servoA holding ch 0 and firmware detaches PIN_A.
  const servoATraceUs = follow.trace[0].us;
  const bFirstActive = events.find((e) => e.device === 'servoB' && e.kind === 'position' && e.data.attached);
  assert.ok(bFirstActive && bFirstActive.us > servoATraceUs,
    `servoB should stay silent until servoA detaches (servoATraceUs=${servoATraceUs}, bFirst=${JSON.stringify(bFirstActive)})`);

  // Per-pin analogWriteFrequency/Resolution: servoPwm stays at 50 Hz 14-bit ~2000 us (135 deg)
  // while pwm2 stopped cleanly on pinMode(INPUT).
  assert.equal(result.devices.servoPwm.level, 'device');
  assert.equal(result.devices.servoPwm.state.periodUs, 20000);
  assert.ok(Math.abs(result.devices.servoPwm.state.angle - 135) <= 0.2,
    `servoPwm final angle drifted: ${JSON.stringify(result.devices.servoPwm.state)}`);

  const pwm2Final = events.filter((e) => e.kind === 'pin' && e.data.pin === pwm2Pin).at(-1)?.data;
  assert.ok(pwm2Final && pwm2Final.level === null && pwm2Final.driven === false && pwm2Final.frequencyHz === 0,
    `${pwm2Pin} did not stay stopped in high-Z after pinMode(INPUT): ${JSON.stringify(pwm2Final)}`);
}

for (const [label, fqbn, pinA, pinB, pinPwm1, pinPwm2] of [
  ['ESP32-C3', 'esp32:esp32:esp32c3', 'GPIO4', 'GPIO5', 'GPIO2', 'GPIO3'],
  ['ESP32-S3', 'esp32:esp32:esp32s3', 'GPIO4', 'GPIO5', 'GPIO16', 'GPIO17'],
]) {
  test(`${label}: LEDC enforces channel/timer/bit-width contracts, per-pin analogWrite and INPUT PWM stop`, { skip: !enabled }, async () => {
    const ctx = await createContext({ quiet: true });
    const events = [];
    const follow = createContractFollow(pinPwm2);
    const result = await simulate(ctx, {
      sketch, fqbn, duration: '5s',
      control: follow.control, signal: follow.signal, onSerial: follow.onSerial,
      onDeviceEvent: (e) => { events.push(e); follow.onDeviceEvent(e); },
      circuit: {
        devices: [
          { id: 'servoA', type: 'servo', pins: { signal: pinA }, minUs: 500, maxUs: 2500 },
          { id: 'servoB', type: 'servo', pins: { signal: pinB }, minUs: 500, maxUs: 2500 },
          { id: 'servoPwm', type: 'servo', pins: { signal: pinPwm1 }, minUs: 500, maxUs: 2500 },
        ],
        observe: [pinPwm2],
      },
    });
    assert.equal(result.clock.controlled, true);
    verifyCommon(result, follow, events, pinPwm2);
    assert.match(result.serial, /timers1g=1,1,1,1,0,1,500,550,550,1,1,1000,1/);
  });
}

test('ESP32 classic: LEDC 2-group/20-bit contracts and input-only GPIO34 output/pull-up rejection', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const events = [];
  const follow = createContractFollow('GPIO23');
  const result = await simulate(ctx, {
    sketch, fqbn: 'esp32:esp32:esp32', duration: '30s',
    control: follow.control, signal: follow.signal, onSerial: follow.onSerial,
    onDeviceEvent: (e) => { events.push(e); follow.onDeviceEvent(e); },
    circuit: {
      devices: [
        { id: 'servoA', type: 'servo', pins: { signal: 'GPIO16' }, minUs: 500, maxUs: 2500 },
        { id: 'servoB', type: 'servo', pins: { signal: 'GPIO17' }, minUs: 500, maxUs: 2500 },
        { id: 'servoPwm', type: 'servo', pins: { signal: 'GPIO22' }, minUs: 500, maxUs: 2500 },
        { id: 'led34', type: 'led', pins: { pin: 'GPIO34' } },
      ],
      observe: ['GPIO23'],
    },
  });
  verifyCommon(result, follow, events, 'GPIO23');
  assert.match(result.serial, /timers2g=1,1,1,1,1,1,550,550,1/);
  assert.match(result.serial, /inputonly=0,0,1/);
  assert.equal(result.devices.led34.state.on, false, 'GPIO34 is input-only and must not drive LED');
  assert.equal(result.devices.led34.state.transitions, 0, 'GPIO34 must record zero output transitions');
});
