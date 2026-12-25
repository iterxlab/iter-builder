/**
 * [INPUT]: 依赖 src/sim 的 McuPort、电路合同与世界装配；测试当 MCU 驱动 IR 脚、记录 ADC 引脚上的电压。
 * [OUTPUT]: ir-tracker-analog 离线回归。期望值取自元件库对八路模拟循迹模块的转引（出处与未核实之处见 src/sim/devices/input/ir-tracker.mjs 文件头）：
 *           原句“其中，IR引脚为关闭红外功能，低电平有效。”、D1–D8 为八路模拟输出；关闭后的输出电压资料没给，只能由场景给。
 * [POS]: test/sim 的外设模型证据，npm test 必跑。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function bench(params = {}, pins = { en: 'EN', ao1: 'A1', ao8: 'A8' }) {
  let t = 0;
  const adc = {}; const events = [];
  const port = new McuPort({ engine: 'fake', caps: ['adc', 'gpio-out', 'gpio-in'], resolve: (pin) => pin,
    hw: { nowUs: () => t, input() {}, adcPin: () => true, analog: (pin, volts) => { adc[pin] = volts; }, boot() {}, halt() {}, idleTo() {} } });
  port.powered = true;
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'd', type: 'ir-tracker-analog', pins, ...params }] }), port, onEvent: (e) => events.push(e) });
  return {
    adc,
    advance(us) { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; },
    en: (level) => port.driver('EN', level, null),
    send(s) { w.send({ device: 'd', ...s }); w.pump(); },
    state: () => w.report().d.state,
    last: () => events.filter((e) => e.kind === 'tracker').at(-1)?.data,
    unmodeled: () => events.filter((e) => e.kind === 'unmodeled').length,
  };
}

test('each wired channel carries its own scene voltage, whatever is not wired is ignored', async () => {
  const b = await bench({ ch1: 3.1, ch8: 2.2 });
  assert.deepEqual(b.adc, { A1: 3.1, A8: 2.2 });
  b.send({ action: 'set', ch1: 2.4 });
  assert.deepEqual(b.adc, { A1: 2.4, A8: 2.2 });
  b.advance(50_000);
  assert.equal(b.last().out1, 2.4);
  assert.equal(b.last().irEnabled, true);
});

test('a low level on IR turns the infrared function off (product data), high turns it on', async () => {
  const b = await bench({ ch1: 3.1, ch8: 2.2, darkVolts: 3 });
  b.en(1);
  assert.equal(b.state().irEnabled, true);
  b.en(0);
  assert.equal(b.state().irEnabled, false);
  assert.deepEqual(b.adc, { A1: 3, A8: 3 });
  b.send({ action: 'set', ch1: 2.5 });
  assert.equal(b.adc.A1, 3, 'the scene shows again only when infrared is on');
  b.en(1);
  assert.deepEqual(b.adc, { A1: 2.5, A8: 2.2 });
  assert.equal(b.unmodeled(), 0);
});

test('without a given dark voltage, shutting the infrared off is reported and the outputs stay as they were', async () => {
  const b = await bench({ ch1: 3.1 });
  b.en(0);
  assert.equal(b.state().irEnabled, false);
  assert.equal(b.adc.A1, 3.1);
  assert.equal(b.unmodeled(), 1);
  assert.equal(b.state().unmodeled, 1);
});

test('the module is active low only, needs an output, and has no output voltage without power', async () => {
  const load = (device) => loadCircuit({ devices: [{ id: 'd', type: 'ir-tracker-analog', ...device }] });
  await assert.rejects(load({ pins: { ao1: 'A1' }, disableLevel: 'high' }), { code: 'SIM_CIRCUIT_INVALID' });
  const b = await bench({ ch1: 3.1 }, { ao1: 'A1' });
  b.send({ power: false });
  assert.equal(b.adc.A1, 0);
  b.send({ power: true });
  assert.equal(b.adc.A1, 3.1);
});
