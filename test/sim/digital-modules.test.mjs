/**
 * [INPUT]: 依赖 src/sim 的 McuPort、电路合同、世界装配与 digital-sensor / touch-key / pir / timing-relay 设备模型；手动时钟，不需要固件与工具链。
 * [OUTPUT]: A 层数字模块的离线回归：比较器/霍尔/施密特输出级（集电极开路 + 板载上拉随模块电源、推挽）、有效电平、断电释放与恢复；
 *           TTP223 的 0.5 s 上电稳定时间、低功耗 220 ms / 快速 60 ms 响应与 12 s 快速保持、AHLB/TOG、短触摸、最长输出 100 s；
 *           PIR 的保持时间、封锁时间、可重复与不可重复触发；NE555 单稳态继电器的定时、不可重复触发、触发保持、高电平触发与断电。
 * [POS]: test/sim 的 A 层通用族证据，npm test 必跑。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { simDevices } from '../../src/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function world(devices, stimuli = []) {
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const port = new McuPort({ engine: 'fake', caps: ['gpio-out', 'gpio-in', 'edges', 'pulses'], resolve: (n) => n, hw });
  port.powered = true;
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices, stimuli }), port, onEvent: (e) => events.push(e) });
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  return {
    port, w, events, advance,
    ms: (n) => advance(n * 1000),
    send: (s) => { w.send(s); w.pump(); },
    level: (pin) => port.level(pin),
    state: (id) => w.report()[id].state,
  };
}
const set = (device, args) => ({ device, action: 'set', ...args });

/* ================================ digital-sensor ================================ */
test('digital-sensor LM393 module: open collector with the board pull-up, active low by default', async () => {
  const b = await world([{ id: 's', type: 'digital-sensor', pins: { out: 'D2' } }]);
  assert.equal(b.level('D2'), 1, 'not detected: transistor off, pull-up holds DO high');
  b.ms(10);
  b.send(set('s', { detected: true }));
  assert.equal(b.level('D2'), 0);
  b.ms(25);
  b.send(set('s', { detected: false }));
  assert.equal(b.level('D2'), 1);
  const s = b.state('s');
  assert.deepEqual([s.detected, s.on, s.onCount, s.lastOnMs, s.totalOnMs], [false, false, 1, 25, 25]);
  assert.deepEqual(s.intervals, [{ atMs: 10, ms: 25 }]);
});

test('digital-sensor open collector without a pull-up floats when released; the MCU pull decides', async () => {
  const b = await world([{ id: 's', type: 'digital-sensor', chip: 'a3144', activeLevel: 'low', pullup: false, pins: { out: 'D2' } }]);
  assert.equal(b.level('D2'), null, 'no field: output off, nothing pulls the line');
  b.port.driver('D2', null, 1);
  assert.equal(b.level('D2'), 1, 'INPUT_PULLUP');
  b.send(set('s', { detected: true }));
  assert.equal(b.level('D2'), 0, 'B > BOP: output sinks');
  /* 高有效的集电极开路：有效 = 晶体管关断，高电平来自上拉 */
  const high = await world([{ id: 's', type: 'digital-sensor', chip: 'lm393', activeLevel: 'high', pins: { out: 'D2' } }]);
  assert.equal(high.level('D2'), 0, 'slot open: comparator sinks');
  high.send(set('s', { detected: true }));
  assert.equal(high.level('D2'), 1, 'slot blocked: released to the pull-up');
});

test('digital-sensor 74HC14 is push-pull: both levels are driven over the MCU pull', async () => {
  const b = await world([{ id: 's', type: 'digital-sensor', chip: '74hc14', activeLevel: 'high', pullup: false, pins: { out: 'D2' } }]);
  b.port.driver('D2', null, 1);
  assert.equal(b.level('D2'), 0, 'driven low over INPUT_PULLUP');
  b.send(set('s', { detected: true }));
  assert.equal(b.level('D2'), 1);
});

test('digital-sensor without power releases DO and its pull-up; the condition persists and returns with power', async () => {
  const b = await world([{ id: 's', type: 'digital-sensor', detected: true, pins: { out: 'D2' } }],
    [{ at: 10, device: 's', power: false }, { at: 30, device: 's', power: true }]);
  assert.equal(b.level('D2'), 0);
  b.ms(15);
  assert.equal(b.level('D2'), null, 'module unpowered: no sink, no pull-up');
  assert.deepEqual([b.state('s').detected, b.state('s').on], [true, false]);
  b.send(set('s', { detected: false }));
  b.send(set('s', { detected: true }));
  assert.equal(b.level('D2'), null, 'scenario changes while unpowered do not reach the pin');
  b.ms(20);
  assert.equal(b.level('D2'), 0);
  assert.deepEqual([b.state('s').on, b.state('s').onCount, b.state('s').lastOnMs], [true, 2, 10]);
  assert.ok(b.events.some((e) => e.kind === 'digital-sensor'), 'published on change');
});

test('digital-sensor directory: chips, the chip parameter mapping and set input', () => {
  const d = simDevices().find(({ type }) => type === 'digital-sensor');
  assert.deepEqual(d.chipsBy, { param: 'chip', values: {
    lm393: ['LM393', 'LM2903'], lm339: ['LM339', 'LM2901'], a3144: ['A3141', 'A3142', 'A3143', 'A3144'], '74hc14': ['74HC14', '74HCT14'],
  } });
  assert.deepEqual(d.chips, Object.values(d.chipsBy.values).flat());
  assert.deepEqual(d.setParams.map((p) => [p.name, p.type, p.required]), [['detected', 'boolean', true]]);
  assert.equal(d.params.activeLevel.default, 'low');
});

/* ================================ touch-key (TTP223) ================================ */
const touch = (extra = {}, stimuli = []) => world([{ id: 't', type: 'touch-key', pins: { out: 'D3' }, ...extra }], stimuli);

test('touch-key TTP223: 0.5 s stable time, 220 ms first response in low power, 60 ms while in fast mode, 12 s fast hold', async () => {
  const b = await touch();
  assert.equal(b.level('D3'), 0, 'CMOS output, active high, idle low');
  b.ms(100);
  b.send(set('t', { touched: true }));
  b.ms(400);
  assert.equal(b.level('D3'), 0, 'touch during the 0.5 s stable time is not detected');
  b.ms(219);
  assert.equal(b.level('D3'), 0);
  b.ms(1);
  assert.equal(b.level('D3'), 1, 'recognized 220 ms after the stable time ends');
  b.send(set('t', { touched: false }));
  b.ms(59);
  assert.equal(b.level('D3'), 1);
  b.ms(1);
  assert.equal(b.level('D3'), 0, 'release: 60 ms');
  b.ms(5_000);
  b.send(set('t', { touched: true }));
  b.ms(60);
  assert.equal(b.level('D3'), 1, 'within 12 s of the release the chip is still in fast mode');
  b.send(set('t', { touched: false }));
  b.ms(60 + 12_000);
  b.send(set('t', { touched: true }));
  b.ms(60);
  assert.equal(b.level('D3'), 0, 'back in low power mode');
  b.ms(160);
  assert.equal(b.level('D3'), 1);
  assert.equal(b.state('t').onCount, 3);
});

test('touch-key fast mode, and a touch shorter than the response time is never recognized', async () => {
  const b = await touch({ lowPower: false });
  b.ms(600);
  b.send(set('t', { touched: true }));
  b.ms(40);
  b.send(set('t', { touched: false }));
  b.ms(200);
  assert.equal(b.state('t').onCount, 0);
  b.send(set('t', { touched: true }));
  b.ms(60);
  assert.equal(b.level('D3'), 1);
});

test('touch-key AHLB = active low, TOG = toggle on each recognized touch', async () => {
  const b = await touch({ ahlb: true, tog: true, lowPower: false });
  assert.equal(b.level('D3'), 1, 'active low: idle high');
  b.ms(600);
  const tap = () => { b.send(set('t', { touched: true })); b.ms(100); b.send(set('t', { touched: false })); b.ms(100); };
  tap();
  assert.equal(b.level('D3'), 0, 'first touch: on, stays on after release');
  tap();
  assert.equal(b.level('D3'), 1, 'second touch: off');
  tap();
  assert.deepEqual([b.level('D3'), b.state('t').onCount], [0, 2]);
});

test('touch-key MOTB maximum on time: after 100 s the output returns inactive until the next touch', async () => {
  const b = await touch({ maxOn: true, lowPower: false });
  b.ms(600);
  b.send(set('t', { touched: true }));
  b.ms(60);
  assert.equal(b.level('D3'), 1);
  b.ms(99_999);
  assert.equal(b.level('D3'), 1);
  b.ms(1);
  assert.equal(b.level('D3'), 0, 'held past the maximum on time');
  b.ms(10_000);
  assert.equal(b.level('D3'), 0, 'the covering object is the new baseline');
  b.send(set('t', { touched: false }));
  b.ms(100);
  b.send(set('t', { touched: true }));
  b.ms(60);
  assert.equal(b.level('D3'), 1);
  const unlimited = await touch({ lowPower: false });
  unlimited.ms(600);
  unlimited.send(set('t', { touched: true }));
  unlimited.ms(200_000);
  assert.equal(unlimited.level('D3'), 1, 'MOTB = VDD (TTP223-BA6): no limit');
});

test('touch-key power cycle releases the output and restarts the stable time', async () => {
  const b = await touch({ lowPower: false, touched: true }, [{ at: 1000, device: 't', power: false }, { at: 2000, device: 't', power: true }]);
  b.ms(560);
  assert.equal(b.level('D3'), 1, 'touched from the start: recognized when the stable time ends');
  b.ms(500);
  assert.deepEqual([b.level('D3'), b.state('t').on], [null, false]);
  b.ms(1000 + 499);
  assert.equal(b.level('D3'), 0, 'powered again: inactive during the stable time');
  b.ms(61);
  assert.equal(b.level('D3'), 1);
});

/* ================================ pir ================================ */
test('pir AS312 defaults: output high 2.3 s after the last trigger, then 2.3 s lock time', async () => {
  const b = await world([{ id: 'p', type: 'pir', pins: { out: 'D4' } }]);
  assert.equal(b.level('D4'), 0, 'push-pull, idle low');
  b.ms(100);
  b.send(set('p', { motion: true }));
  assert.equal(b.level('D4'), 1);
  b.ms(5000);
  assert.equal(b.level('D4'), 1, 'retriggerable: continuous motion keeps it high');
  b.send(set('p', { motion: false }));
  b.ms(2299);
  assert.equal(b.level('D4'), 1);
  b.ms(1);
  assert.equal(b.level('D4'), 0, 'TOH after the motion ends');
  b.ms(1000);
  b.send(set('p', { motion: true }));
  b.send(set('p', { motion: false }));
  assert.equal(b.level('D4'), 0, 'inside TOL: ignored');
  b.send(set('p', { motion: true }));
  b.ms(1299);
  assert.equal(b.level('D4'), 0);
  b.ms(1);
  assert.equal(b.level('D4'), 1, 'motion still present when the lock time ends: triggers');
  const s = b.state('p');
  assert.deepEqual([s.onCount, s.lastOnMs], [2, 7300]);
});

test('pir BISS0001 non-retriggerable: continuous motion gives Tx pulses separated by Ti', async () => {
  const b = await world([{ id: 'p', type: 'pir', retrigger: false, holdMs: 1000, blockMs: 500, pins: { out: 'D4' } }]);
  b.send(set('p', { motion: true }));
  b.ms(3999);
  b.send(set('p', { motion: false }));
  b.ms(2000);
  assert.deepEqual(b.state('p').intervals, [{ atMs: 0, ms: 1000 }, { atMs: 1500, ms: 1000 }, { atMs: 3000, ms: 1000 }]);
});

test('pir power off drops the output and the lock; motion present at power-on triggers', async () => {
  const b = await world([{ id: 'p', type: 'pir', motion: true, pins: { out: 'D4' } }],
    [{ at: 100, device: 'p', power: false }, { at: 200, device: 'p', power: true }]);
  assert.equal(b.level('D4'), 1);
  b.ms(150);
  assert.deepEqual([b.level('D4'), b.state('p').on], [null, false]);
  b.ms(100);
  assert.deepEqual([b.level('D4'), b.state('p').onCount], [1, 2]);
});

/* ================================ timing-relay (NE555) ================================ */
const relay = (extra = {}, stimuli = []) => world([{ id: 'r', type: 'timing-relay', delayMs: 1000, pins: { trigger: 'D8' }, ...extra }], stimuli);

test('timing-relay NE555 monostable: a low trigger pulse closes the relay for tw; retriggering inside tw does not extend it', async () => {
  const b = await relay();
  b.port.driver('D8', 1, null);
  b.ms(100);
  b.port.driver('D8', 0, null);
  b.ms(10);
  b.port.driver('D8', 1, null);
  assert.equal(b.state('r').on, true);
  b.ms(500);
  b.port.driver('D8', 0, null);
  b.ms(10);
  b.port.driver('D8', 1, null);
  b.ms(479);
  assert.equal(b.state('r').on, true);
  b.ms(1);
  const s = b.state('r');
  assert.deepEqual([s.on, s.onCount, s.lastOnMs, s.lastOnAtMs], [false, 1, 1000, 100]);
  assert.deepEqual(b.events.filter((e) => e.kind === 'timing-relay').map((e) => e.data.on), [false, true, false], 'initial state, then each change');
});

test('timing-relay: a trigger held past tw keeps the output high until it is released', async () => {
  const b = await relay();
  b.port.driver('D8', 0, null);
  b.ms(1500);
  assert.equal(b.state('r').on, true, 'TRIG overrides THRES');
  b.port.driver('D8', 1, null);
  assert.deepEqual([b.state('r').on, b.state('r').lastOnMs], [false, 1500]);
});

test('timing-relay: high-level trigger boards, a floating trigger never fires, power loss opens the relay', async () => {
  const b = await relay({ triggerLevel: 'high' }, [{ at: 300, device: 'r', power: false }]);
  b.ms(50);
  assert.equal(b.state('r').on, false, 'floating input');
  b.port.driver('D8', 1, null);
  b.ms(5);
  b.port.driver('D8', 0, null);
  assert.equal(b.state('r').on, true);
  b.ms(300);
  assert.deepEqual([b.state('r').on, b.state('r').lastOnMs], [false, 250]);
  b.ms(2000);
  assert.equal(b.state('r').onCount, 1, 'the cancelled timer does not fire after power returns');
  await assert.rejects(world([{ id: 'r', type: 'timing-relay', pins: { trigger: 'D8' } }]), (e) => e.code === 'SIM_CIRCUIT_INVALID' && /delayMs/.test(e.message));
});
