/**
 * [INPUT]: 依赖 ESP 主机 W 帧、手动时钟和通用舵机电路。
 * [OUTPUT]: 复现高电平期间改占空比造成的假峰值，检查下一周期、独立引脚与停机。
 * [POS]: test/sim 的波形时序回归。只给定合法的占空比，不限制设备测得的角度。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createEspPort } from '../../src/sim/esp/port.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function bench() {
  let now = 0;
  const hw = { nowUs: () => now, input() {}, analog() {}, boot() {}, halt() {}, idleTo() {} };
  const { port, hostlink } = createEspPort({ engine: 'fake-esp', chip: 'esp32s3', hw, write() {}, onConsole() {} });
  port.powered = true;
  const devices = [7, 8].map((pin) => ({
    id: 's' + pin, type: 'servo', pins: { signal: 'GPIO' + pin }, minUs: 500, maxUs: 2500, range: 180,
  }));
  const world = createWorld({ circuit: await loadCircuit({ devices }), port });
  const advance = (end) => {
    while (port.nextDueUs() <= end) { now = port.nextDueUs(); port.fireDue(); }
    now = end;
  };
  const pwm = (pin, duty, freq = 50) => {
    const bytes = Buffer.alloc(10);
    bytes[0] = pin;
    bytes.writeUInt32LE(freq, 1);
    bytes.writeUInt32LE(duty, 5);
    bytes[9] = 16;
    hostlink.feed('\x1eW' + bytes.toString('hex') + '\n');
  };
  return { advance, pwm, port, state: (pin) => world.report()['s' + pin].state };
}

test('ESP32-S3: an in-flight servo pulse cannot absorb the next duty update', async () => {
  const { advance, pwm, state } = await bench();
  // 16 位 50 Hz。两路分别先发 954.6 微秒，再写入 926.5 微秒。
  // 改写时刻是重现观测峰值的合成输入，不代表原固件实际写入时刻。
  pwm(7, 3128);
  pwm(8, 3128);
  advance(40078.9);
  pwm(8, 3036);
  advance(40095.6);
  pwm(7, 3036);
  const snapshot = () => [7, 8].map((pin) => {
    const { pulseUs, angle, periodUs } = state(pin);
    return [pulseUs, angle, periodUs];
  });
  advance(41500);
  assert.deepEqual(snapshot(), [[954.6, 40.9, 20000], [954.6, 40.9, 20000]]);
  advance(61500);
  assert.deepEqual(snapshot(), [[926.5, 38.4, 20000], [926.5, 38.4, 20000]]);
});

test('a real high command survives low-phase writes without an extra rising edge', async () => {
  const { advance, pwm, port, state } = await bench();
  const rises = [];
  port.onPin('GPIO7', (level, us) => { if (level === 1) rises.push(us); });
  pwm(7, 3128);
  advance(42000);
  pwm(7, 3036);
  advance(43900);
  pwm(7, 4096);
  advance(62000);
  assert.deepEqual(rises, [0, 20000, 40000, 60000]);
  assert.equal(state(7).pulseUs, 1250);
  assert.equal(state(7).angle, 67.5);
});

test('zero duty cancels queued changes and a new frequency starts its own train', async () => {
  const { advance, pwm, port } = await bench();
  const edges = [];
  port.onPin('GPIO7', (level, us) => edges.push([level, us]));
  pwm(7, 4096);
  advance(100);
  pwm(7, 3128);
  advance(200);
  pwm(7, 0);
  advance(25000);
  assert.deepEqual(edges, [[1, 0], [0, 200]]);
  pwm(7, 4096);
  advance(27000);
  pwm(7, 8192, 100);
  advance(39000);
  assert.deepEqual(edges.slice(-4), [[1, 27000], [0, 28250], [1, 37000], [0, 38250]]);
});
