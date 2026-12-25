/**
 * [INPUT]: 依赖 ./uart-harness 与普通 PWM 舵机；不需要固件、工具链与网络。
 * [OUTPUT]: serial-servo-board（RTrobot 32 路串口舵机控制板）离线回归。期望值取自 RTrobot《Servo Motor Controller Instructions for use》Ver 3.15：
 *           p.2 32 路、六档波特率、精度 1 µs、初值 1500；p.4 默认 9600 8N1、`#1P1500T1000D800\r\n` 与多路写法、P 500–2500、T 与 D 0–9999、`G1F3`、`~ST`、`~RE`、执行完回 "OK"。
 * [POS]: test/sim 的外设模型证据，npm test 必跑。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { MS, uartWorld } from './uart-harness.mjs';

const PINS = { tx: 'TX', rx: 'RX' };
async function board(pins = {}, extra = []) {
  const b = await uartWorld([{ id: 'd', type: 'serial-servo-board', pins: { ...PINS, ...pins } }, ...extra], { caps: ['edges', 'pulses'] });
  b.unmodeled = () => b.events.filter((e) => e.kind === 'unmodeled').map((e) => e.data.line);
  return b;
}

test('one servo moves linearly over T and "OK" comes after it has finished (p.4)', async () => {
  const b = await board();
  b.send('#1P2500T1000D0\r\n');
  assert.equal(b.state('d').moving, true);
  b.advance(500 * MS);
  assert.deepEqual(b.state('d').pulses, { 1: 2000 });
  assert.equal(b.text(), '');
  b.advance(520 * MS);
  assert.deepEqual(b.state('d'), { activeChannels: 1, moving: false, commands: 1, pulses: { 1: 2500 }, unmodeled: 0 });
  assert.equal(b.text(), 'OK');
});

test('several servos share one T, and D holds back the next instruction (p.4)', async () => {
  const b = await board();
  b.send('#1P1000#32P2000T100D800\r\n');
  b.advance(110 * MS);
  assert.deepEqual(b.state('d').pulses, { 1: 1000, 32: 2000 });
  b.send('#1P2000T0D0\r\n');
  b.advance(700 * MS);
  assert.equal(b.state('d').pulses[1], 1000);
  b.advance(100 * MS);
  assert.equal(b.state('d').pulses[1], 2000);
  assert.equal(b.text(), 'OKOK');
  assert.equal(b.state('d').commands, 2);
});

test('outputs carry 1500 us from power-on and follow the command (pp.2, 4, 22)', async () => {
  const servo = (i) => ({ type: 'servo', id: `S${i}`, pins: { signal: `net:O${i}` }, minUs: 500, maxUs: 2500 });
  const b = await board({ out1: 'net:O1', out2: 'net:O2' }, [servo(1), servo(2)]);
  b.advance(100 * MS);
  assert.equal(b.state('S1').pulseUs, 1500);
  b.send('#2P501T0D0\r\n');
  b.advance(100 * MS);
  assert.equal(b.state('S1').pulseUs, 1500);
  assert.equal(b.state('S2').pulseUs, 501);
  b.send('~RE');
  b.advance(100 * MS);
  assert.equal(b.state('S2').pulseUs, 1500);
  assert.equal(b.state('d').activeChannels, 0);
  b.act({ device: 'd', power: false });
  b.advance(200 * MS);
  assert.equal(b.state('S1').attached, false);
});

test('values outside the printed ranges and undocumented lines do nothing and are reported (p.4)', async () => {
  const b = await board();
  const bad = ['#0P1500T0D0', '#33P1500T0D0', '#1P499T0D0', '#1P2501T0D0', '#1P1500T10000D0', '#1P1500', '#1P1500#1P1600T0D0', 'G1F3', 'hello'];
  for (const line of bad) b.send(`${line}\r\n`);
  b.send('#1P1600T0D0\n');
  b.advance(100 * MS);
  assert.deepEqual(b.unmodeled(), [...bad, '#1P1600T0D0']);
  assert.equal(b.text(), '');
  assert.equal(b.state('d').commands, 0);
  b.send('~ST\r\n');
  assert.equal(b.state('d').unmodeled, bad.length + 1, 'there is no action group to stop');
});

test('an instruction sent while another still moves waits, and that assumption is reported', async () => {
  const b = await board();
  b.send('#1P2000T100D0\r\n#1P1000T100D0\r\n');
  b.advance(150 * MS);
  assert.equal(b.state('d').pulses[1], 1500);
  assert.deepEqual(b.unmodeled(), ['#1P1000T100D0']);
});

test('only the documented baud rates and 1-based channels are accepted (p.2, p.4)', async () => {
  const load = (extra) => loadCircuit({ devices: [{ id: 'd', type: 'serial-servo-board', pins: PINS, ...extra }] });
  for (const baud of [4800, 9600, 19200, 38400, 57600, 115200]) await load({ baud });
  await assert.rejects(load({ baud: 1_000_000 }), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(load({ zeroBased: true }), { code: 'SIM_CIRCUIT_INVALID' });
  await load({ zeroBased: false });
});
