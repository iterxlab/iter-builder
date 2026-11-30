/**
 * [INPUT]: 依赖 ./invariants-fixtures 的假 MCU、随机序列、合同模型与最小化；src/sim/world/circuit 的 loadCircuit；button、keypad、rotary-encoder 设备。
 * [OUTPUT]: 电源不变量里“已知缺陷”与“合同没规定”的部分，以 test 的 todo 选项运行（照常执行并报告结果，失败不让套件变红，修好后去掉 todo）：
 *           1. 宿主在事件回调里同步发出的刺激在同一时刻生效（HOST_CONTRACT §5.2 / §6 同刻次序）：断电回调里立即上电，不能被关电快进推到下一个定时器或终点。
 *              e54ed32 上的缺陷（world.pump() 只处理进入时的收件箱快照），agent/pump-same-instant 1dba8bc 修复，已是真实断言。
 *           2. 器件自己的供电与整机供电互不干扰（§5.1：器件有电 = 自己的开关开着且供电来源有电）：单独断电的器件不因整机再上电而复电；整机无电时单独上电的 MCU 供电器件没有电。
 *              曾是 world.setPower 把共享供电器件统一设成整机状态（gateDevicePower），agent/power-clock-fixes 修复，已是真实断言。
 *           3. 保持输入（HOST_CONTRACT §12）：按键、键盘矩阵、编码器开关是机械触点，按住的状态与 hold 到点松开与供电无关；没电时触点不作用在引脚上，再有电时按当时的状态重新接上，
 *              有电时 pressed 与引脚电平一致。曾是 button.power(false) 松手、无电时按下只记 pressed 而 io.drive 释放引脚、上电不重驱（keypad 同样掉电松手），agent/power-clock-fixes 修复，已是真实断言。
 * [POS]: test/sim 的已知缺陷 / 合同空白登记处；不删、不 skip，修好的条目去掉 todo 留作回归。通过的不变量在 invariants-power-clock.test.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { minimize, model, randomStimuli, rng, runFake, us2ms } from './invariants-fixtures.mjs';

const DURATION_US = 12_000;

/* ---------------- 1. 回调里同步发出的刺激：同一时刻生效 ---------------- */

/* 宿主跟着固件走：看到 TICK 的第一个 pin 事件就断电，在断电事件回调里立即上电（同一时刻的一次电源循环）。
 * 期望：两条 power 事件同一 us，固件在那一刻冷启动，之后照常执行（TICK 继续翻转），而不是等到运行终点才上电 */
async function powerCycleFromCallbacks() {
  let cut = false;
  const circuit = await loadCircuit({ devices: [], observe: ['TICK'] });
  /* pin 事件按 33 ms 合并发布：跑 200 ms，第一次发布在 33 ms 左右 */
  const r = await runFake(circuit, 200_000, {
    onEvent: (e, world) => {
      if (!cut && e.kind === 'pin' && e.data.pin === 'TICK') { cut = true; world.send({ power: false }); }
      if (e.kind === 'power' && e.data.on === false) world.send({ power: true });
    },
  });
  return { power: r.events.filter((e) => e.kind === 'power').map((e) => [e.us, e.data.on]), boots: r.log.boots, timeline: r.timeline };
}

test('same instant (HOST_CONTRACT §5.2): a power-on sent from the power-off event callback takes effect at the same instant, not after a power-off fast-forward', async () => {
  const { power, boots, timeline } = await powerCycleFromCallbacks();
  assert.equal(power.length, 2, JSON.stringify(power));
  const [[offUs], [onUs, on]] = power;
  assert.equal(on, true);
  assert.equal(onUs, offUs, `power-on applied at ${onUs} us, the power-off callback sent it at ${offUs} us`);
  assert.deepEqual(boots, [0, offUs], 'the follow-up power-on cold-boots the firmware at the same instant');
  assert.ok(timeline.some((e) => e.ms * 1000 > offUs + 500), 'the firmware runs again after the same-instant power cycle');
});

/* 对照（e54ed32 上即成立）：断电来自电路刺激（定时器）时，回调里发出的上电在下一次 pump——同一时刻——生效 */
test('control: a power-on sent from the callback of a scheduled power-off takes effect at the same instant', async () => {
  const circuit = await loadCircuit({ devices: [], stimuli: [{ at: 3, power: false }] });
  const r = await runFake(circuit, DURATION_US, { onEvent: (e, world) => { if (e.kind === 'power' && !e.data.on) world.send({ power: true }); } });
  assert.deepEqual(r.events.filter((e) => e.kind === 'power').map((e) => [e.us, e.data.on]), [[3000, false], [3000, true]]);
  assert.deepEqual(r.log.boots, [0, 3000]);
});

/* ---------------- 2. 器件供电与整机供电互不干扰 ---------------- */

const lampCircuit = (stimuli, times) => ({
  devices: [{ id: 'lamp', type: 'led', pins: { pin: 'LED' } }, { id: 'btn', type: 'button', pins: { pin: 'BTN' }, to: 'gnd', pull: 'up' }],
  stimuli,
  probes: times.flatMap((t) => [{ device: 'lamp', path: 'on', at: us2ms(t) }, { pin: 'BTN', path: 'level', at: us2ms(t) }]),
});

async function independenceProblem(stimuli) {
  const times = [...new Set([...stimuli.map((s) => Math.round(s.at * 1000)), ...stimuli.map((s) => Math.round(s.at * 1000) + 600), DURATION_US])].filter((t) => t <= DURATION_US).sort((a, b) => a - b);
  const r = await runFake(await loadCircuit(lampCircuit(stimuli, times)), DURATION_US);
  const want = model(stimuli, DURATION_US);
  for (const [k, t] of times.entries()) {
    const lamp = r.probes[2 * k].values[0]?.value; const btn = r.probes[2 * k + 1].values[0]?.value;
    const wl = want.probe({ target: 'device', id: 'lamp', path: 'on' }, t); const wb = want.probe({ target: 'pin', id: 'BTN', path: 'level' }, t);
    if (lamp !== wl || btn !== wb) return `at ${t} us lamp.on=${lamp} BTN=${btn}, independent-supply model lamp.on=${wl} BTN=${wb}`;
  }
  return null;
}

test('device power: a device switched off on its own stays off when the MCU supply comes back, and is not powered while the MCU supply is off (HOST_CONTRACT §5.1: powered = own switch on and supply on)', async () => {
  const cases = [
    [{ at: 1, device: 'lamp', power: false }, { at: 3, power: false }, { at: 4, power: true }],
    [{ at: 3, power: false }, { at: 4, device: 'lamp', power: true }],
  ];
  for (const stimuli of cases) assert.equal(await independenceProblem(stimuli), null, JSON.stringify(stimuli));
  for (let i = 0; i < 30; i++) {
    const seed = 0x1d00 + i;
    const stimuli = randomStimuli(rng(seed), DURATION_US, { devicePower: true });
    const problem = await independenceProblem(stimuli);
    if (problem) assert.fail(`seed 0x${seed.toString(16)}: ${problem}\nminimal: ${JSON.stringify(await minimize(stimuli, async (s) => (await independenceProblem(s)) !== null))}`);
  }
});

/* ---------------- 3. 保持输入（机械触点）：按住的状态与供电无关，有电时触点作用在引脚上 ---------------- */

/* 期望写成 [时刻 µs, 目标, 路径, 值]：目标是设备 id 或 'pin:<引脚>'。按 HOST_CONTRACT §5.1 / §12：按住的状态（pressed、presses、hold 到点松开）是手与触点的事实，不随供电变化；
 * 设备有电时引脚 = 触点此刻的状态，没电时触点不作用在引脚上（引脚只剩板载电阻 / 浮空），再有电的那一刻按当时的触点重新接上，不等下一次按、松 */
async function holdInputProblems(devices, stimuli, want) {
  const probes = want.map(([t, target, path]) => (target.startsWith('pin:') ? { pin: target.slice(4), path, at: us2ms(t) } : { device: target, path, at: us2ms(t) }));
  const r = await runFake(await loadCircuit({ devices, stimuli, probes }), DURATION_US);
  return want.map(([t, target, path, value], i) => {
    const got = r.probes[i].values[0]?.value;
    return JSON.stringify(got) === JSON.stringify(value) ? null : `at ${t} us ${target}.${path} = ${JSON.stringify(got)}, want ${JSON.stringify(value)}`;
  }).filter(Boolean);
}

const BTN = [{ id: 'btn', type: 'button', pins: { pin: 'BTN' }, to: 'gnd', pull: 'up' }];
const btnAt = (t, pressed, level, presses) => [[t, 'btn', 'pressed', pressed], [t, 'pin:BTN', 'level', level], ...(presses === undefined ? [] : [[t, 'btn', 'presses', presses]])];

test('hold inputs: a button pressed while the MCU is off reports pressed, leaves the pin released while unpowered and closes it at power-on', async () => {
  const stimuli = [{ at: 2, power: false }, { at: 3, device: 'btn', action: 'press' }, { at: 4, power: true }];
  assert.deepEqual(await holdInputProblems(BTN, stimuli, [...btnAt(3500, true, 1, 1), ...btnAt(4500, true, 0, 1)]), []);
});

test('hold inputs: a button held through an MCU power cycle or its own power cycle stays pressed and closes the pin again at power-on', async () => {
  assert.deepEqual(await holdInputProblems(BTN, [{ at: 1, device: 'btn', action: 'press' }, { at: 2, power: false }, { at: 3, power: true }],
    [...btnAt(2500, true, 1, 1), ...btnAt(3500, true, 0, 1)]), [], 'MCU power cycle');
  assert.deepEqual(await holdInputProblems(BTN, [{ at: 1, device: 'btn', action: 'press' }, { at: 2, device: 'btn', power: false }, { at: 3, device: 'btn', power: true }],
    [...btnAt(2500, true, 1, 1), ...btnAt(3500, true, 0, 1)]), [], 'device power cycle');
});

test('hold inputs: a button hold ends at its own time whether or not the button is powered; a release while unpowered stays released', async () => {
  assert.deepEqual(await holdInputProblems(BTN, [{ at: 1, device: 'btn', action: 'hold', ms: 1.5 }, { at: 2, power: false }, { at: 4, power: true }],
    [...btnAt(2400, true, 1, 1), ...btnAt(2600, false, 1, 1), ...btnAt(4500, false, 1, 1)]), [], 'hold released while off');
  assert.deepEqual(await holdInputProblems(BTN, [{ at: 1, device: 'btn', action: 'hold', ms: 4 }, { at: 2, power: false }, { at: 3, power: true }],
    [...btnAt(3500, true, 0, 1), ...btnAt(4900, true, 0, 1), ...btnAt(5100, false, 1, 1)]), [], 'hold spanning the power cycle');
  assert.deepEqual(await holdInputProblems(BTN, [{ at: 1, device: 'btn', action: 'press' }, { at: 2, power: false }, { at: 3, device: 'btn', action: 'release' }, { at: 4, power: true }],
    [...btnAt(3500, false, 1, 1), ...btnAt(4500, false, 1, 1)]), [], 'release while off');
});

const KEYPAD = [{ id: 'kp', type: 'keypad', keys: '1x4', common: 'gnd', pins: { c1: 'K1', c2: 'K2', c3: 'K3', c4: 'K4' } }];
const kpAt = (t, pressed, levels) => [[t, 'kp', 'pressed', pressed], ...levels.map((level, i) => [t, `pin:K${i + 1}`, 'level', level])];

test('hold inputs: keypad keys are mechanical too — held through a power cycle, pressed or hold-released while off, connected per the keys down at power-on', async () => {
  assert.deepEqual(await holdInputProblems(KEYPAD, [{ at: 1, device: 'kp', action: 'press', key: '1' }, { at: 2, power: false }, { at: 3, power: true }],
    [...kpAt(2500, ['1'], [null, null, null, null]), ...kpAt(3500, ['1'], [0, null, null, null])]), [], 'held through the power cycle');
  assert.deepEqual(await holdInputProblems(KEYPAD, [{ at: 2, power: false }, { at: 3, device: 'kp', action: 'press', key: '2' }, { at: 4, power: true }],
    [...kpAt(3500, ['2'], [null, null, null, null]), ...kpAt(4500, ['2'], [null, 0, null, null])]), [], 'pressed while off');
  assert.deepEqual(await holdInputProblems(KEYPAD, [{ at: 1, device: 'kp', action: 'hold', key: '3', ms: 1.5 }, { at: 2, power: false }, { at: 4, power: true }],
    [...kpAt(2400, ['3'], [null, null, null, null]), ...kpAt(2600, [], [null, null, null, null]), ...kpAt(4500, [], [null, null, null, null])]), [], 'hold released while off');
});

const ENCODER = [{ id: 'enc', type: 'rotary-encoder', pins: { a: 'EA', b: 'EB', sw: 'ESW' } }];

test('hold inputs: the rotary encoder switch pressed while off closes its pin at power-on', async () => {
  assert.deepEqual(await holdInputProblems(ENCODER, [{ at: 2, power: false }, { at: 3, device: 'enc', action: 'press' }, { at: 4, power: true }],
    [[3500, 'enc', 'pressed', true], [3500, 'pin:ESW', 'level', null], [4500, 'enc', 'pressed', true], [4500, 'pin:ESW', 'level', 0]]), []);
});
