/**
 * [INPUT]: McuPort 定时与驱动事实、HU-M35 厂商固定格式命令和单线释放时序。
 * [OUTPUT]: 核对虚拟端口实际位序、方向、位置、暂停与广播边界。
 * [POS]: 串口总线舵机专测。普通 PWM 波形不得当成字节，虚拟位置不代表实物负载。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadCircuit } from '../src/sim/world/circuit.mjs';
import { createWorld } from '../src/sim/world/world.mjs';
import { McuPort } from '../src/sim/world/port.mjs';

async function fixture(params = {}) {
  let now = 0;
  const port = new McuPort({
    engine: 'fixture', resolve: (id) => id, caps: ['edges', 'gpio-in', 'gpio-out'],
    hw: { nowUs: () => now, input() {}, boot() {}, halt() {}, idleTo() {} },
  });
  port.powered = true;
  const events = [];
  const circuit = await loadCircuit({ devices: [{ id:'M1', type:'hu-servo', pins:{signal:'D9'}, ...params }] });
  const world = createWorld({ circuit, port, onEvent: e => events.push(e) });
  const advance = us => {
    const end = now + us;
    while (port.nextDueUs() <= end) {
      now = Math.max(now, port.nextDueUs());
      port.fireDue();
    }
    now = end;
  };
  const bit = 1e6 / (params.baud ?? 115200);
  const write = (text, released = true, stop = 1) => {
    port.driver('D9', 1, null);
    advance(bit * 2);
    for (const byte of Buffer.from(text)) {
      for (const v of [0, ...Array.from({ length: 8 }, (_, i) => (byte >> i) & 1), stop]) {
        port.driver('D9', v, null);
        advance(bit);
      }
    }
    if (released) port.driver('D9', null, 1);
  };
  const read = len => {
    const until = now + 30 * bit;
    while (port.level('D9') !== 0 && now < until) advance(bit / 8);
    assert.equal(port.level('D9'), 0, '起始位');
    advance(bit / 2);
    let text = '';
    for (let i = 0; i < len; i++) {
      assert.equal(port.level('D9'), 0, '帧起始位');
      let byte = 0;
      for (let b = 0; b < 8; b++) { advance(bit); byte |= port.level('D9') << b; }
      advance(bit);
      assert.equal(port.level('D9'), 1, '帧停止位');
      text += String.fromCharCode(byte);
      advance(bit);
    }
    advance(bit * 2);
    return text;
  };
  return { port, world, events, advance, write, read, state:()=>world.report().M1.state };
}

test('真实单线指令按仿真时钟定位，释放后 8N1 读回', async () => {
  const d = await fixture();
  assert.equal(d.state().attached, false);
  d.write('#000P2500T1000!');
  d.advance(500000);
  assert.equal(d.state().position, 2000);
  assert.equal(d.state().attached, true);
  d.advance(500000);
  assert.equal(d.state().angle, 270);
  assert.equal(d.state().axisDegrees, -135);
  d.write('#000PRAD!');
  assert.equal(d.read(10), '#000P2500!');
  d.port.driver('D9', null, null);
  assert.equal(d.port.level('D9'), null, '回读结束时高阻');
});

test('模式、编号切换、广播、位序和无回读控制', async () => {
  const d = await fixture({ baud: 9600 });
  d.write('#000PID007!');
  assert.equal(d.read(6), '#007P!');
  d.write('#000P2500T0000!');
  d.advance(5000); assert.equal(d.state().attached, false);
  d.write('#007PMOD4!');
  assert.equal(d.read(10), '#007PMOD4!');
  d.write('#255P0500T0000!');
  d.advance(3000);
  assert.equal(d.state().axisDegrees, -90);
  assert.equal(d.state().angle, 0);
  d.write('#007PRAD!');
  assert.equal(d.read(10), '#007P0500!');
  d.write('#255PRAD!');
  d.advance(1100); assert.equal(d.port.level('D9'), 1);
});

test('按剩余时间续行、停止不再续行、释力和恢复', async () => {
  const d = await fixture();
  d.write('#000P2500T1000!');
  d.advance(200000);
  d.write('#000PDPT!');
  assert.equal(d.read(4), '#OK!');
  const p = d.state().position;
  d.advance(1800000); assert.equal(d.state().position, p);
  d.write('#000PDCT!'); assert.equal(d.read(4), '#OK!');
  d.advance(180000);
  d.write('#000PDST!'); assert.equal(d.read(4), '#OK!');
  const stopped = d.state().position;
  assert.ok(stopped > p && stopped < 2500);
  d.write('#000PDCT!'); assert.equal(d.read(4), '#OK!');
  d.advance(2000000); assert.equal(d.state().position, stopped);
  d.write('#000PULK!'); assert.equal(d.read(4), '#OK!');
  assert.equal(d.state().attached, false);
  d.write('#000PULR!'); assert.equal(d.read(4), '#OK!');
  assert.equal(d.state().attached, true);
});

test('不响应 PWM、坏帧、未知地址或无效命令。推挽保持时不给回读', async () => {
  const d = await fixture();
  for (let i = 0; i < 6; i++) {
    d.port.driver('D9', 1, null); d.advance(1800);
    d.port.driver('D9', 0, null); d.advance(18200);
  }
  d.write('#7P2000T0000!#000P2499T05!#256P2400T1000!#001P2499T0020!#000P0499T0000!#000P2501T1000!');
  d.write('#000P0500T0000!', true, 0);
  d.advance(2000);
  assert.equal(d.state().attached, false);
  assert.equal(d.state().position, 1500);
  d.write('#000PRAD!', false);
  d.advance(180); d.port.driver('D9', null, 1);
  d.advance(220); assert.equal(d.port.level('D9'), 1);
  d.write('#000P2400T0000!');
  d.advance(250);
  assert.equal(d.state().position, 2400);
});
