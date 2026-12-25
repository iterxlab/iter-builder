/**
 * [INPUT]: 依赖 src/sim 的 McuPort、电路合同、设备世界与 h-bridge 模型；手动时钟，不需要固件与工具链。
 * [OUTPUT]: AT8236、TC1508A/TC1508S、MX1919、HG7881C、L6201、EG2104 与两种分立 H 桥板的真值表回归：每一行的两端电平、悬空输入、PWM 占空比与多余引脚。
 * [POS]: test/sim 的 h-bridge 芯片证据；期望值逐行抄自各手册的真值表（页码写在表里），不取自实现。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';
import { simDevices } from '../../src/index.mjs';

async function bridge(chip, pins, extra = {}) {
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const port = new McuPort({ engine: 'fake', caps: ['gpio-out', 'gpio-in', 'edges', 'pulses'], resolve: (n) => (/^D\d+$/.test(n) ? n : null), hw });
  port.powered = true;
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'drv', type: 'h-bridge', chip, pins, ...extra }] }), port, onEvent: () => {} });
  return {
    set: (levels) => { for (const [pin, level] of Object.entries(levels)) port.driver(pin, level, null); },
    advance(us) { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; },
    out: (...names) => names.map((n) => port.level(`net:${n}`)),
    state: () => w.report().drv.state,
  };
}

const Z = null;
const INVALID = (pattern) => (e) => e.code === 'SIM_CIRCUIT_INVALID' && pattern.test(e.message);

/* 双路两输入：每路四行，[输入 1, 输入 2, 输出 1, 输出 2] */
const COAST_LOW_BRAKE_HIGH = [[0, 0, Z, Z], [1, 0, 1, 0], [0, 1, 0, 1], [1, 1, 0, 0]];
const TWO_INPUT = {
  /* 杭州中科微 AT8236-S409-V1.1 第 5 页 H-bridge Control Logic Table；第 2 页 IN1/IN2 built-in pull-down。单桥芯片，小板用两颗，分 a、b 两路 */
  at8236: { a: ['ain1', 'ain2', 'aout1', 'aout2'], b: ['bin1', 'bin2', 'bout1', 'bout2'], rows: COAST_LOW_BRAKE_HIGH, floating: [Z, Z] },
  /* 富满 TC1508A（S&CIC2159 V1.0）第 2 页“输入/输出逻辑表”，TC1508S（S&CIC1061）第 2 页同表；下拉电阻 1.5 MΩ */
  tc1508a: { a: ['in1', 'in2', 'out1', 'out2'], b: ['in3', 'in4', 'out3', 'out4'], rows: COAST_LOW_BRAKE_HIGH, floating: [Z, Z] },
  /* MX1919 Rev1.0（2016-03-30）第 3 页真值表；第 2 页输入下拉 */
  mx1919: { a: ['in1', 'in2', 'out1', 'out2'], b: ['in3', 'in4', 'out3', 'out4'], rows: COAST_LOW_BRAKE_HIGH, floating: [Z, Z] },
  /* 海歌 HG7881C Ver 1.0 第 1 页 Input truth table（FI, BI → FO, BO）；一颗芯片一路，小板用两颗 */
  hg7881: { a: ['in1', 'in2', 'out1', 'out2'], b: ['in3', 'in4', 'out3', 'out4'], rows: COAST_LOW_BRAKE_HIGH, floating: [Z, Z] },
  /* 10 A 双路四输入分立板商品页 “Motor Driver Logic Truth Table”：0 0 Stop、1 1 Brake，未接信号默认 0 */
  'discrete-hbridge-2ch': { a: ['in1', 'in2', 'out1', 'out2'], b: ['in3', 'in4', 'out3', 'out4'], rows: COAST_LOW_BRAKE_HIGH, floating: [Z, Z] },
};
for (const [chip, { a, b, rows, floating }] of Object.entries(TWO_INPUT)) {
  test(`h-bridge ${chip}: both channels follow every documented input row independently`, async () => {
    const pins = Object.fromEntries([...a.slice(0, 2), ...b.slice(0, 2)].map((pin, i) => [pin, `D${i + 2}`]));
    for (const pin of [...a.slice(2), ...b.slice(2)]) pins[pin] = `net:${pin}`;
    const d = await bridge(chip, pins);
    assert.deepEqual(d.out(a[2], a[3]), floating, 'undriven inputs');
    for (const [i1, i2, o1, o2] of rows) {
      d.set({ D2: i1, D3: i2, D4: i2, D5: i1 });
      assert.deepEqual(d.out(a[2], a[3]), [o1, o2], `a: ${i1}${i2}`);
      const mirrored = rows.find(([x, y]) => x === i2 && y === i1);
      assert.deepEqual(d.out(b[2], b[3]), mirrored.slice(2), `b: ${i2}${i1}`);
    }
  });
}

test('h-bridge at8236: IN1 PWM with IN2 low is fast decay, IN2 PWM with IN1 high is slow decay (V1.1 p. 5 Function Logic Table)', async () => {
  const d = await bridge('at8236', { ain1: 'D2', ain2: 'D3', aout1: 'net:aout1', aout2: 'net:aout2' });
  d.set({ D3: 0 });
  for (let i = 0; i < 20; i++) { d.set({ D2: 1 }); d.advance(300); d.set({ D2: 0 }); d.advance(700); }
  assert.deepEqual(d.out('aout1', 'aout2'), [Z, Z], 'off phase releases the bridge');
  assert.deepEqual(d.state().a, { direction: 'forward', dutyPct: 30, frequencyHz: 1000 });
  d.set({ D2: 1 });
  for (let i = 0; i < 20; i++) { d.set({ D3: 0 }); d.advance(300); d.set({ D3: 1 }); d.advance(700); }
  assert.deepEqual(d.out('aout1', 'aout2'), [0, 0], 'off phase shorts the motor');
  assert.deepEqual(d.state().a, { direction: 'forward', dutyPct: 30, frequencyHz: 1000 });
});

/* ST L6201/L6202/L6203 第 10 页 Table 1：VEN = H 时 LL → Sink 1, Sink 2；LH → Sink 1, Source 2；HL → Source 1, Sink 2；HH → Source 1, Source 2；VEN = L 全部关断 */
test('h-bridge l6201p: Table 1 rows, ENABLE low turns every transistor off', async () => {
  const d = await bridge('l6201p', { in1: 'D2', in2: 'D3', en: 'D4', out1: 'net:o1', out2: 'net:o2' });
  for (const [i1, i2, o1, o2] of [[0, 0, 0, 0], [0, 1, 0, 1], [1, 0, 1, 0], [1, 1, 1, 1]]) {
    d.set({ D2: i1, D3: i2, D4: 1 });
    assert.deepEqual(d.out('o1', 'o2'), [o1, o2], `enabled ${i1}${i2}`);
    d.set({ D4: 0 });
    assert.deepEqual(d.out('o1', 'o2'), [Z, Z], `disabled ${i1}${i2}`);
  }
});

test('h-bridge l6201p: ENABLE has no documented default, so it is wired or tied', async () => {
  await assert.rejects(bridge('l6201p', { in1: 'D2', in2: 'D3' }), INVALID(/needs en/));
  const d = await bridge('l6201p', { in1: 'D2', in2: 'D3', out1: 'net:o1', out2: 'net:o2' }, { tied: { en: 1 } });
  d.set({ D2: 1, D3: 0 });
  assert.deepEqual(d.out('o1', 'o2'), [1, 0]);
});

/* 屹晶微 EG2104 V1.1 第 10 页逻辑图与真值表：SD = 1 时 IN = 1 → HO、IN = 0 → LO；SD = 0 → HO、LO 都为 0。一颗是一个半桥，两颗组成 H 桥 */
test('h-bridge eg2104: two half bridges follow IN1 and IN2, SD low switches both off', async () => {
  const d = await bridge('eg2104', { in1: 'D2', in2: 'D3', sd: 'D4', out1: 'net:o1', out2: 'net:o2' });
  for (const [i1, i2] of [[0, 0], [0, 1], [1, 0], [1, 1]]) {
    d.set({ D2: i1, D3: i2, D4: 1 });
    assert.deepEqual(d.out('o1', 'o2'), [i1, i2]);
    d.set({ D4: 0 });
    assert.deepEqual(d.out('o1', 'o2'), [Z, Z]);
  }
});

test('h-bridge eg2104: an unconnected SD is held low by its 200 kΩ pull-down (V1.1 p. 6), the bridge stays off', async () => {
  const d = await bridge('eg2104', { in1: 'D2', in2: 'D3', out1: 'net:o1', out2: 'net:o2' });
  d.set({ D2: 1, D3: 0 });
  assert.deepEqual(d.out('o1', 'o2'), [Z, Z]);
  const tied = await bridge('eg2104', { in1: 'D2', in2: 'D3', out1: 'net:o1', out2: 'net:o2' }, { tied: { sd: 1 } });
  tied.set({ D2: 1, D3: 0 });
  assert.deepEqual(tied.out('o1', 'o2'), [1, 0]);
});

/* XY-160D（7 A / 160 W，6.5–27 V）商品页 “Control signal logic”：0 0 × brake、1 1 × floating、1 0 1 正转全速、0 1 1 反转全速、1 0 PWM 正转调速；悬空为高 */
test('h-bridge discrete-hbridge-en-2ch: 00 brakes and 11 floats whatever ENA is; ENA PWM sets the speed', async () => {
  const d = await bridge('discrete-hbridge-en-2ch', {
    in1: 'D2', in2: 'D3', ena1: 'D4', in3: 'D5', in4: 'D6', out1: 'net:o1', out2: 'net:o2', out3: 'net:o3', out4: 'net:o4',
  });
  for (const ena of [0, 1]) {
    d.set({ D4: ena, D2: 0, D3: 0 });
    assert.deepEqual(d.out('o1', 'o2'), [0, 0], `brake, ENA ${ena}`);
    d.set({ D2: 1, D3: 1 });
    assert.deepEqual(d.out('o1', 'o2'), [Z, Z], `floating, ENA ${ena}`);
  }
  d.set({ D4: 1, D2: 1, D3: 0 });
  assert.deepEqual(d.out('o1', 'o2'), [1, 0]);
  d.set({ D2: 0, D3: 1 });
  assert.deepEqual(d.out('o1', 'o2'), [0, 1]);
  for (let i = 0; i < 20; i++) { d.set({ D4: 1 }); d.advance(250); d.set({ D4: 0 }); d.advance(750); }
  assert.deepEqual(d.state().a, { direction: 'reverse', dutyPct: 25, frequencyHz: 1000 });
  d.set({ D5: 1, D6: 0 });
  assert.deepEqual(d.out('o3', 'o4'), [1, 0], 'ENA2 not wired reads high');
});

test('h-bridge: the discrete boards say which part of their table is not documented, and boards without a table are refused', async () => {
  const { variants, params } = simDevices().find(({ type }) => type === 'h-bridge');
  assert.match(variants.pins['discrete-hbridge-2ch'].unverified, /Stop/);
  assert.match(variants.pins['discrete-hbridge-en-2ch'].unverified, /ENA/);
  assert.equal(variants.pins.at8236.unverified, undefined);
  for (const chip of ['btn7971b', 'eg2104-en-low', 'discrete-hbridge-1ch']) {
    assert.doesNotMatch(params.chip.hint, new RegExp(`(^|\\| )${chip}( |$)`));
    await assert.rejects(bridge(chip, { in1: 'D2', in2: 'D3' }), INVALID(new RegExp(chip)));
  }
});
