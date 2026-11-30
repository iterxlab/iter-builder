/**
 * [INPUT]: 真实 McuPort、电路合同与外设世界；测试自己推进时钟、自己当 MCU 往雷达串口送命令帧。
 * [OUTPUT]: ld2450 离线回归：手册例子帧的符号-数值编码、每 100 ms 30 字节上报、空目标全 0、单/多目标切换与查询、区域过滤（只测区域内 / 不测区域内，补码坐标）读回、
 *           配置模式外失败 ACK、固件版本、rd-03d 的 360 mm 分辨率与命令一律 unmodeled。
 * [POS]: test/sim 中无需工具链的 LD2450 / Rd-03D 模型测试；依据见 src/sim/devices/input/ld2450.mjs 文件头。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { signMagnitude } from '../../src/sim/devices/input/ld2450.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const MS = 1000;
async function radar(params = {}) {
  let t = 0;
  const port = new McuPort({ engine: 'fake', caps: ['uart', 'gpio-in', 'gpio-out'], resolve: (pin) => pin,
    hw: { nowUs: () => t, input() {}, uartIndex: () => 0, boot() {}, halt() {}, idleTo() {} }, buses: { uart: 1 } });
  port.powered = true;
  const out = [];
  port.uart[0].feed = (byte) => { out.push(byte); return true; };
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'r', type: 'ld2450', pins: { tx: 'TX', rx: 'RX' }, ...params }] }), port });
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  const command = (word, ...value) => { const data = [word & 0xff, word >> 8, ...value]; for (const b of [0xfd, 0xfc, 0xfb, 0xfa, data.length, 0, ...data, 4, 3, 2, 1]) port.uart[0].fromMcu(b); };
  const reports = () => { const f = []; for (let i = 0; i + 30 <= out.length; i++) if (out[i] === 0xaa && out[i + 1] === 0xff && out[i + 28] === 0x55 && out[i + 29] === 0xcc) { f.push(out.slice(i + 4, i + 28)); i += 29; } return f; };
  const acks = () => { const f = []; for (let i = 0; i + 6 <= out.length; i++) if (out[i] === 0xfd && out[i + 1] === 0xfc) { const n = out[i + 4]; f.push(out.slice(i + 6, i + 6 + n)); i += 9 + n; } return f; };
  return { advance, command, reports, acks, out, state: () => w.report().r.state, set: (a) => { w.send({ device: 'r', action: 'set', ...a }); w.pump(); } };
}
const le = (v) => [v & 0xff, v >> 8];

test('reports carry the manual example encoding: 0E 03 = −782, B1 86 = 1713, 10 00 = −16, 40 01 = 320 mm', async () => {
  assert.deepEqual([signMagnitude(-782), signMagnitude(1713), signMagnitude(-16)], [0x030e, 0x86b1, 0x0010]);
  const r = await radar({ t1: true, t1x: -782, t1y: 1713, t1speed: -16 });
  r.advance(250 * MS);
  const f = r.reports();
  assert.equal(f.length, 3, 'every 100 ms from boot');
  assert.deepEqual(f[0], [0x0e, 0x03, 0xb1, 0x86, 0x10, 0x00, 0x40, 0x01, ...new Array(16).fill(0)], 'the manual example frame');
  assert.deepEqual([r.state().targets, r.state().tracking], [1, 'multi']);
});

test('single-target mode, zone filtering with two’s-complement corners, refusals outside configuration mode', async () => {
  const r = await radar({ t1: true, t1x: 500, t1y: 2000, t2: true, t2x: -1500, t2y: 3000 });
  r.command(0x0080); r.advance(20 * MS);
  assert.deepEqual(r.acks().at(-1), [0x80, 0x01, 1, 0], 'outside configuration mode: failure ACK');
  r.command(0x00ff, 1, 0); r.command(0x0080); r.command(0x0091); r.command(0x00a0);
  const zone = [...le(1), ...le(1000), ...le(1000), ...le(-1000 & 0xffff), ...le(5000), ...new Array(16).fill(0)];
  r.command(0x00c2, ...zone); r.command(0x00c1); r.command(0x00fe);
  r.advance(60 * MS);
  const a = r.acks();
  assert.deepEqual(a.slice(2, 5), [[0x80, 0x01, 0, 0], [0x91, 0x01, 0, 0, 1, 0], [0xa0, 0x01, 0, 0, 0, 0, 0x02, 0x01, 0x16, 0x24, 0x06, 0x22]]);
  assert.deepEqual(a[6], [0xc1, 0x01, 0, 0, ...zone], 'read back as written');
  r.out.length = 0; r.advance(150 * MS);
  assert.deepEqual(r.reports().at(-1).slice(0, 4), [...le(0x8000 | 500), ...le(0x8000 | 2000)], 'single: the first target, inside the zone');
  r.command(0x00ff, 1, 0); r.command(0x0090); r.command(0x00c2, ...[2, 0], ...zone.slice(2)); r.command(0x00fe);
  r.out.length = 0; r.advance(150 * MS);
  const last = r.reports().at(-1);
  assert.deepEqual(last.slice(0, 4), [...le(1500), ...le(0x8000 | 3000)], 'exclude the zone: only target 2 is left, in slot 1');
  assert.deepEqual(last.slice(8), new Array(16).fill(0));
});

test('rd-03d reports the same frame with a 360 mm resolution and leaves commands unmodeled', async () => {
  const r = await radar({ model: 'rd-03d', t2: true, t2x: 100, t2y: 900 });
  r.command(0x00ff, 1, 0); r.advance(150 * MS);
  assert.deepEqual(r.acks(), []);
  assert.equal(r.state().unmodeled, 1);
  assert.deepEqual(r.reports().at(-1).slice(0, 8), [...le(0x8000 | 100), ...le(0x8000 | 900), 0, 0x80, ...le(360)]);
});
