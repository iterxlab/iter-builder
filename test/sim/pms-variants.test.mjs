/**
 * [INPUT]: 真实 McuPort、电路合同与外设世界；测试自己推进时钟、自己当 MCU 往传感器串口送 7 字节命令。
 * [OUTPUT]: Plantower 型号离线回归：pms3003 的 24 字节帧（帧长 20、数据 7–9 保留）与命令一律 unmodeled；pms5003st 的 40 字节帧（甲醛、有符号温度、湿度、版本/错误码）
 *           与 0xE2 被动读；pms5003 / pms7003 的 chips 覆盖 PMS1003、PMS6003、PMSA003。
 * [POS]: test/sim 中无需工具链的 PMS 型号测试；依据见 src/sim/devices/input/pmsx003.mjs 文件头。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const MS = 1000;
const sum16 = (bytes) => bytes.reduce((a, b) => a + b, 0) & 0xffff;
const command = (cmd, data) => { const head = [0x42, 0x4d, cmd, 0, data]; const s = sum16(head); return [...head, s >> 8, s & 0xff]; };

async function pms(device) {
  let t = 0;
  const port = new McuPort({ engine: 'fake', caps: ['uart', 'gpio-in', 'gpio-out'], resolve: (pin) => pin,
    hw: { nowUs: () => t, input() {}, uartIndex: () => 0, boot() {}, halt() {}, idleTo() {} }, buses: { uart: 1 } });
  port.powered = true;
  const out = [];
  port.uart[0].feed = (byte) => { out.push(byte); return true; };
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'p', pins: { tx: 'TX', rx: 'RX' }, ...device }] }), port });
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  const send = (bytes) => { for (const b of bytes) port.uart[0].fromMcu(b); };
  return { advance, send, take: () => out.splice(0), state: () => w.report().p.state };
}

const words = (frame) => Array.from({ length: (frame.length - 6) / 2 }, (_, i) => (frame[4 + 2 * i] << 8) | frame[5 + 2 * i]);

test('pms3003 sends 24-byte frames with length 20, three reserved words, and has no command answers', async () => {
  const p = await pms({ type: 'pms3003', pm2_5: 35, atm2_5: 30 });
  p.advance(2400 * MS);
  const frame = p.take();
  assert.equal(frame.length, 24);
  assert.deepEqual(frame.slice(0, 4), [0x42, 0x4d, 0x00, 0x14]);
  assert.equal((frame[22] << 8) | frame[23], sum16(frame.slice(0, 22)));
  assert.deepEqual(words(frame).slice(1, 9), [35, 174, 68, 30, 116, 0, 0, 0]);
  p.send(command(0xe1, 0)); p.advance(20 * MS);
  assert.deepEqual([p.take(), p.state().unmodeled, p.state().mode], [[], 1, 'active']);
  assert.equal('n0_3' in p.state(), false);
});

test('pms5003st sends 40-byte frames with formaldehyde, signed temperature and humidity; 0xE2 answers 40 bytes', async () => {
  const p = await pms({ type: 'pms5003st', hcho: 12, temperature: -5.5, humidity: 61.2 });
  p.advance(2400 * MS);
  const frame = p.take();
  assert.equal(frame.length, 40);
  assert.equal((frame[2] << 8) | frame[3], 36);
  const w = words(frame);
  assert.deepEqual(w.slice(12, 17), [12, (-55) & 0xffff, 612, 0, (0x98 << 8)], 'data 13..17');
  p.send(command(0xe1, 0)); p.advance(20 * MS); p.take();
  p.send(command(0xe2, 0)); p.advance(60 * MS);
  assert.equal(p.take().length, 40);
});

test('pms5003 and pms7003 declare the same-frame family members they cover', () => {
  const chips = (type) => describeDevices().find((d) => d.type === type).chips;
  assert.deepEqual(chips('pms5003'), ['PMS5003', 'PMS1003', 'PMS6003']);
  assert.deepEqual(chips('pms7003'), ['PMS7003', 'PMSA003']);
  assert.deepEqual(chips('pms3003'), ['PMS3003']);
  assert.deepEqual(chips('pms5003st'), ['PMS5003ST']);
});
