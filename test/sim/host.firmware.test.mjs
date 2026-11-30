/**
 * [INPUT]: 依赖 src/index 的 simulate/simCapabilities/createContext，test/sim/sketches 下的 host_* 固件与 fixtures/extra_libs，联网安装 arduino:avr（首次）。
 * [OUTPUT]: 宿主集成补齐的固件级证据（UNO / avr8js）：只有板载 LED 的 Blink 靠 MCU 引脚观测验证（pin 事件 + 引脚时间窗断言 + 探针）、
 *           按键模块的板载上拉（固件用 INPUT）、uart-peer 经 SoftwareSerial 双向收发、额外库目录与构建属性透传、按 FQBN 查仿真能力。
 * [POS]: test/sim 的宿主集成固件回归；ITERB_E2E=1 时运行（npm run test:sim），离线语义在 host.test.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simCapabilities, simulate } from '../../src/index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const enabled = process.env.ITERB_E2E === '1';
const sketch = (name) => path.join(HERE, 'sketches', name);

test('UNO Blink with only the on-board LED: pin events, pin time-window checks and probes on D13', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const events = [];
  const r = await simulate(ctx, {
    sketch: sketch('host_blink'), fqbn: 'arduino:avr:uno', duration: '2200ms', onDeviceEvent: (e) => events.push(e),
    circuit: {
      devices: [], observe: ['D13'],
      /* 固件在 UNO 低熔丝 0xFF 的上电复位时间之后才开跑（16K CK + 14 CK + 65 ms = 66.025 ms，HOST_CONTRACT §4.1 boot.startup）：
         D13 约 66 ms 变高、约 566 ms 变低，之后每 500 ms 翻转 */
      expect: [
        { pin: 'D13', path: 'level', from: '100ms', to: '500ms', mode: 'always', equals: 1 },
        { pin: 'D13', path: 'level', from: '600ms', to: '1000ms', mode: 'always', equals: 0 },
        { pin: 'LED_BUILTIN', path: 'level', from: '500ms', to: '1150ms', mode: 'ever', equals: 0 },
        { pin: 'D13', path: 'frequencyHz', at: '2100ms', near: [1, 0.01] },
        { pin: 'D13', path: 'dutyPct', at: '2100ms', near: [50, 0.5] },
      ],
      probes: [{ pin: 'D13', path: 'level', from: '250ms', to: '1750ms', every: '500ms' }],
    },
  });
  for (const c of r.checks) assert.equal(c.ok, true, JSON.stringify(c));
  const ever = r.checks[2];
  const releaseUs = r.boot.startup.powerOns[0].runAt;
  assert.ok(Math.abs(releaseUs - ((16384 + 14) / 16 + 65000)) < 1e-6, `reset released at ${releaseUs} µs`);
  assert.ok(ever.firstAt >= releaseUs + 499_000 && ever.firstAt <= releaseUs + 502_000, `D13 falls about 500 ms after the reset is released: ${ever.firstAt}`);
  assert.deepEqual(r.probes[0].values.map((v) => v.value), [1, 0, 1, 0]);
  const pins = events.filter((e) => e.kind === 'pin' && e.device === null);
  assert.ok(pins.length >= 4, `one event per level change: ${pins.length}`);
  assert.deepEqual(pins.slice(0, 4).map((e) => e.data.level), [1, 0, 1, 0]);
  assert.ok(pins.every((e) => e.data.pin === 'D13' && e.data.driven === true));
});

test('UNO: a button module with an on-board pull-up reads HIGH released and LOW pressed with pinMode(INPUT)', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, {
    sketch: sketch('host_inputs'), fqbn: 'arduino:avr:uno', duration: '600ms',
    circuit: {
      devices: [{ id: 'key', type: 'button', pins: { pin: 'D4' }, pull: 'up' }],
      stimuli: [{ at: '200ms', device: 'key', action: 'hold', ms: 200 }],
      expect: [{ pin: 'D4', path: 'level', from: '250ms', to: '350ms', mode: 'always', equals: 0 }],
    },
  });
  assert.equal(r.checks[0].ok, true);
  assert.deepEqual(r.serial.match(/key=\d/g), ['key=1', 'key=0', 'key=1'], 'without the module pull-up the released pin would float and read 0');
});

test('UNO: uart-peer talks to the firmware over SoftwareSerial in both directions', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const events = [];
  const r = await simulate(ctx, {
    sketch: sketch('host_inputs'), fqbn: 'arduino:avr:uno', duration: '800ms', onDeviceEvent: (e) => events.push(e),
    circuit: {
      devices: [{ id: 'gps', type: 'uart-peer', pins: { tx: 'D3', rx: 'D2' }, baud: 9600 }],
      stimuli: [{ at: '300ms', device: 'gps', action: 'send', text: '$GPGGA,1*00\r\n' }, { at: '500ms', device: 'gps', action: 'send', hex: '4f 4b 0a' }],
      expect: [{ device: 'gps', path: 'lines.0', equals: 'hello peer' }],
    },
  });
  assert.equal(r.checks[0].ok, true, JSON.stringify(r.checks[0]));
  assert.match(r.serial, /got=\$GPGGA,1\*00\r?\n/);
  assert.match(r.serial, /got=OK/);
  assert.equal(r.devices.gps.state.sent, 16);
  const serial = events.filter((e) => e.device === 'gps' && e.kind === 'serial');
  assert.ok(serial.some((e) => e.data.direction === 'rx' && /hello/.test(e.data.text)));
  assert.equal(serial.filter((e) => e.data.direction === 'tx').length, 2);
});

test('UNO: simulate passes extra library directories and build properties to its build', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, {
    sketch: sketch('host_libs'), fqbn: 'arduino:avr:uno', duration: '300ms',
    libraries: [path.join(HERE, 'fixtures', 'extra_libs')], properties: ['build.extra_flags=-DHOST_FLAG=7'],
  });
  assert.match(r.serial, /extra=42/);
  assert.match(r.serial, /flag=7/);
});

test('simCapabilities answers from the board alone: UNO is clock-controlled avr8js with a 1 KiB EEPROM', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const c = await simCapabilities(ctx, { fqbn: 'arduino:avr:uno' });
  assert.deepEqual([c.engine, c.clock.controlled, c.circuit.supported, c.eeprom], ['avr8js', true, true, { size: 1024 }]);
  assert.ok(c.capabilities.includes('edges') && !c.capabilities.includes('i2s'));
  assert.ok(c.deviceTypes.includes('uart-peer') && c.deviceTypes.includes('led') && !c.deviceTypes.includes('i2s-amp'));
});
