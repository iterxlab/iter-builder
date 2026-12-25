/**
 * [INPUT]: 依赖 ./described-harness；不需要固件、工具链与网络。
 * [OUTPUT]: cst816d（CST816D / CST816S 触摸）离线回归。期望值取自海栎创《CST816S register declaration》（5 页，无版本号）：
 *           p.1 手势码、点数、坐标；p.2 ChipID 在 0xA7；p.3 中断低脉冲宽度 0xED（单位 0.1 ms，默认 10）、扫描周期 0xEE（单位 10 ms，默认 1）；
 *           pp.4–5 IrqCtl 0xFA；《CST816D Data Sheet》V1.3 p.4 复位（低有效，复位后 100 ms 初始化）、p.6 地址 0x15、pp.6–7 连续读写。
 * [POS]: test/sim 的外设模型证据，npm test 必跑。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { world } from './described-harness.mjs';

const MS = 1000;
const A = 0x15;
const PINS = { sda: 'SDA', scl: 'SCL', int: 'N', rst: 'R' };
async function panel(extra = {}) {
  const b = await world([{ id: 'd', type: 'cst816d', pins: PINS, ...extra }]);
  b.touch = (args) => b.send({ device: 'd', action: 'touch', ...args });
  b.release = () => b.send({ device: 'd', action: 'release' });
  /* 数 ms 毫秒内 INT 的低脉冲：[起点, 宽度]（µs） */
  b.pulses = (ms, act = () => {}) => {
    const out = []; let since = null; const from = b.now();
    act();
    for (let i = 0; i <= ms * 10; i++) {
      const low = b.level('N') === 0;
      if (low && since === null) since = b.now();
      if (!low && since !== null) { out.push([since - from, b.now() - since]); since = null; }
      b.advance(100);
    }
    return out;
  };
  b.unmodeled = () => b.events.filter((e) => e.kind === 'unmodeled').map((e) => e.data);
  b.advance(100 * MS);
  return b;
}

test('a touch fills gesture, finger count and 12-bit coordinates from register 0x01 (p.1)', async () => {
  const b = await panel({ width: 1024, height: 600 });
  assert.deepEqual(b.readReg(A, 0x01, 2), [0x00, 0x00]);
  b.touch({ x: 0x2a5, y: 0x123 });
  assert.deepEqual(b.readReg(A, 0x01, 6), [0x00, 1, 0x02, 0xa5, 0x01, 0x23]);
  b.touch({ x: 10, y: 20, gesture: 'left' });
  assert.deepEqual(b.readReg(A, 0x01, 6), [0x03, 1, 0, 10, 0, 20]);
  b.release();
  assert.equal(b.readReg(A, 0x02, 1)[0], 0);
  assert.equal(b.state().touches, 1);
  assert.equal(b.state().unmodeled, 0);
});

test('every documented gesture code (p.1); a double click needs EnDClick', async () => {
  const b = await panel();
  for (const [gesture, code] of [['up', 1], ['down', 2], ['left', 3], ['right', 4], ['click', 5], ['long-press', 0x0c]]) {
    b.touch({ x: 1, y: 1, gesture });
    assert.equal(b.readReg(A, 0x01, 1)[0], code, gesture);
  }
  b.touch({ x: 1, y: 1, gesture: 'double-click' });
  assert.equal(b.readReg(A, 0x01, 1)[0], 0);
  b.write(A, [0xec, 0x01]);
  b.touch({ x: 1, y: 1, gesture: 'double-click' });
  assert.equal(b.readReg(A, 0x01, 1)[0], 0x0b);
});

test('INT is a 1 ms low pulse by default and follows IrqPulseWidth (p.3)', async () => {
  const b = await panel();
  assert.deepEqual(b.pulses(20, () => b.touch({ x: 5, y: 5 })), [[0, 1 * MS]]);
  b.write(A, [0xed, 50]);
  assert.deepEqual(b.pulses(20, () => b.release()), [[0, 5 * MS]]);
  assert.deepEqual(b.readReg(A, 0xed, 1), [50]);
});

test('IrqCtl selects what pulses: touch, change or gesture (pp.4-5)', async () => {
  const b = await panel();
  b.write(A, [0xfa, 0x40]);
  /* 默认扫描周期 10 ms：按住 35 ms 里在 0、10、20、30 ms 各报一次 */
  assert.deepEqual(b.pulses(35, () => b.touch({ x: 5, y: 5 })).map(([at]) => at), [0, 10 * MS, 20 * MS, 30 * MS]);
  assert.deepEqual(b.pulses(35, () => b.release()), []);
  b.write(A, [0xfa, 0x10]);
  assert.deepEqual(b.pulses(20, () => b.touch({ x: 5, y: 5 })), []);
  assert.equal(b.pulses(20, () => b.touch({ x: 5, y: 9, gesture: 'down' })).length, 1);
  b.write(A, [0xfa, 0x20]);
  assert.equal(b.pulses(20, () => b.release()).length, 1);
});

test('RST low resets the chip, and talking to it within 100 ms is reported (CST816D p.4)', async () => {
  const b = await panel();
  b.write(A, [0xed, 50]);
  b.touch({ x: 5, y: 5 });
  b.drive('R', 0);
  assert.equal(b.read(A, 1), null);
  b.drive('R', 1);
  b.advance(100 * MS);
  assert.deepEqual(b.readReg(A, 0xed, 1), [10]);
  assert.equal(b.state().unmodeled, 0);
  b.drive('R', 0); b.drive('R', 1);
  b.advance(40 * MS);
  b.readReg(A, 0x01, 6);
  assert.deepEqual(b.unmodeled(), [{ reason: 'accessed before the documented initialization time elapsed', atUs: 40 * MS, maxUs: 100 * MS }]);
});

test('registers without a published value, unknown registers and out-of-range settings are reported', async () => {
  const b = await panel();
  assert.deepEqual(b.readReg(A, 0xa7, 1), [0xb6]);
  b.readReg(A, 0xa9, 1);
  b.write(A, [0xe5, 0x03]);
  b.write(A, [0xed, 0]);
  b.write(A, [0xfa, 0x80]);
  assert.deepEqual(b.unmodeled().map((e) => e.register), [0xa9, 0xe5, 0xed, 0xfa]);
  b.write(A, [0xfe, 0x01]);
  assert.equal(b.state().unmodeled, 4, 'the model never enters standby, so disabling it has nothing to change');
});

test('touches outside the panel, unknown gestures and the CST816T are refused', async () => {
  const b = await panel();
  for (const args of [{ x: 240, y: 0 }, { x: 1 }, {}, { x: 1, y: 1, gesture: 'pinch' }]) assert.throws(() => b.touch(args), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(loadCircuit({ devices: [{ id: 'd', type: 'cst816d', pins: PINS, intPulseUs: 30_000 }] }), { code: 'SIM_CIRCUIT_INVALID' });
  const { describeDevices } = await import('../../src/sim/devices/index.mjs');
  assert.deepEqual(describeDevices().find((d) => d.type === 'cst816d').chips, ['CST816D', 'CST816S']);
});
