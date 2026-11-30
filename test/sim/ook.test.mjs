/**
 * [INPUT]: rc-switch 协议表与 NEC 时序的纯函数；真实 McuPort + 外设世界（测试自己当 MCU 在给定时刻驱动引脚、推进时钟）。
 * [OUTPUT]: OOK / 红外离线回归：rcWaveform 按 RCSwitch::send（MSB 先、同步在后、反相协议、结尾拉低）、12 种协议都能被 receiveProtocol 规则解回、
 *           第一遍（前面是任意空闲）解不出、最后一帧在空闲超过 4300 µs 时解；rf-transmitter 把固件的 DATA 波形解成一次发送（frames 计数）；
 *           rf-receiver 的 send 在 DATA 上按时序给出波形、排队；NEC 解码（扩展地址、反码不符记 raw）与 ir-transmitter 从 38 kHz 载波解出地址、命令、重复码与载波频率。
 * [POS]: test/sim 中无需工具链的射频 / 红外发码行为测试；依据见 src/sim/devices/output/ook.mjs 文件头。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { necFrame } from '../../src/sim/devices/input/ir-receiver.mjs';
import { createRcDecoder, decodeNec, RC_PROTOCOLS, rcWaveform } from '../../src/sim/devices/output/ook.mjs';
import { MS, uartWorld } from './uart-harness.mjs';

/* 电平序列 → 边沿时刻（从 t0 起），只在电平真的变化时算边沿 */
const edgesOf = (steps, t0 = 100_000, level0 = 0) => {
  const out = []; let t = t0; let level = level0;
  for (const [l, us] of steps) { if (l !== level) { out.push([t, l]); level = l; } t += us; }
  return out;
};

test('catalog entries', () => {
  const d = Object.fromEntries(describeDevices().map((e) => [e.type, e]));
  assert.deepEqual(d['rf-transmitter'].chips, ['FS1000A']);
  assert.deepEqual(d['rf-receiver'].chips, ['XD-RF-5V', 'RXB6']);
  assert.deepEqual(d['rf-receiver'].actions, ['send']);
});

test('RCSwitch::send waveform: MSB first, data then sync, repeats, ends low', () => {
  const w = rcWaveform({ code: 0b101, bits: 3, protocol: 1, repeats: 1 });
  assert.deepEqual(w, [[1, 1050], [0, 350], [1, 350], [0, 1050], [1, 1050], [0, 350], [1, 350], [0, 10850], [0, 0]]);
  const inv = rcWaveform({ code: 1, bits: 1, protocol: 6, repeats: 1 });
  assert.deepEqual(inv, [[0, 900], [1, 450], [0, 10350], [1, 450], [0, 0]], 'inverted: low first');
  assert.match(rcWaveform({ code: 8, bits: 3 }), /does not fit/);
});

test('every rc-switch protocol decodes back; the first repeat is lost like on a real receiver', () => {
  for (let p = 1; p <= RC_PROTOCOLS.length; p++) {
    /* 协议 4 的同步低电平只有 6 × 380 = 2280 µs，短于 nSeparationLimit 4300 µs：rc-switch 的接收规则分不出帧，解不出（与库相同） */
    if (p === 4) {
      const frames = []; const dec = createRcDecoder((f) => frames.push(f));
      for (const [t] of edgesOf(rcWaveform({ code: 0x5a3c1, bits: 20, protocol: 4, repeats: 4 }))) dec.edge(t);
      dec.idle();
      assert.deepEqual(frames, []);
      continue;
    }
    const frames = [];
    const dec = createRcDecoder((f) => frames.push(f));
    for (const [t] of edgesOf(rcWaveform({ code: 0x5a3c1, bits: 20, protocol: p, repeats: 4 }))) dec.edge(t);
    dec.idle();
    const ok = frames.filter(Boolean);
    /* 4 遍：普通协议第 2、3 遍前后都是同步间隔；反相协议的长低电平在同步开头，第 4 遍之后还有一个间隔，所以多解一遍 */
    assert.equal(ok.length, RC_PROTOCOLS[p - 1].inverted ? 3 : 2, `protocol ${p}: ${JSON.stringify(frames)}`);
    for (const f of ok) assert.ok(f.candidates.some((c) => c.protocol === p && c.code === 0x5a3c1 && c.bits === 20), `protocol ${p}: ${JSON.stringify(f)}`);
    assert.equal(frames.length, ok.length, `protocol ${p}: no undecodable frames`);
  }
});

async function pinWorld(device) {
  const h = await uartWorld([device], { caps: ['pulses'] });
  const drive = (pin, edges) => { for (const [t, l] of edges) { h.advance(t - h.now()); h.port.driverAt(pin, l, null, t); } };
  return { ...h, drive };
}

test('rc-switch reports the first protocol that decodes; aliases are listed as candidates', () => {
  const frames = []; const dec = createRcDecoder((f) => frames.push(f));
  for (const [t] of edgesOf(rcWaveform({ code: 0x5a3c1, bits: 20, protocol: 5, repeats: 3 }))) dec.edge(t);
  dec.idle();
  assert.equal(frames[0].protocol, 2);
  assert.deepEqual(frames[0].candidates.map((c) => c.protocol), [2, 5]);
});

test('rf-transmitter: the firmware DATA waveform is one transmission with frames counted', async () => {
  const h = await pinWorld({ id: 'tx', type: 'rf-transmitter', pins: { data: 'D10' } });
  h.drive('D10', edgesOf(rcWaveform({ code: 5393, bits: 24, protocol: 1, repeats: 10 }), 100_000));
  h.advance(50 * MS);
  const s = h.state('tx');
  assert.equal(s.sends, 1);
  assert.deepEqual({ ...s.last, startedAtMs: undefined }, { protocol: 1, code: 5393, bits: 24, pulseUs: 350, candidates: [{ protocol: 1, code: 5393, bits: 24 }], frames: 8, startedAtMs: undefined });
  assert.equal(s.undecoded, 0);
});

test('rf-receiver: send drives DATA with the RCSwitch timing and queues', async () => {
  const h = await uartWorld([{ id: 'rx', type: 'rf-receiver', pins: { data: 'D2' } }]);
  const edges = [];
  h.port.onPin('D2', (level, us) => edges.push([us ?? h.now(), level]));
  h.act({ device: 'rx', action: 'send', code: 3, bits: 2, protocol: 1, repeats: 1 });
  h.act({ device: 'rx', action: 'send', code: 0, bits: 1, protocol: 1, repeats: 1 });
  h.advance(100 * MS);
  const t0 = edges[0][0];
  assert.deepEqual(edges.map(([t, l]) => [t - t0, l]), [[0, 1], [1050, 0], [1400, 1], [2450, 0], [2800, 1], [3150, 0],
    [14000, 1], [14350, 0], [15400, 1], [15750, 0]]);
  assert.equal(h.state('rx').sends, 2);
});

test('NEC decoding of mark/space segments', () => {
  const toSegs = (steps) => { const segs = []; for (const [l, us] of steps) { if (l === 0) segs.push([us, null]); else if (segs.length) segs.at(-1)[1] = us; } segs.at(-1)[1] = null; return segs; };
  const one = necFrame({ address: 0x04, command: 0x08 });
  const frame = toSegs(one.slice(0, 68));
  assert.deepEqual(decodeNec(frame), { address: 0x04, command: 0x08 });
  assert.deepEqual(decodeNec(toSegs(necFrame({ address: 0x1234, command: 0x55 }).slice(0, 68))), { address: 0x1234, command: 0x55 });
  assert.deepEqual(decodeNec([[9000, 2250], [562, null]]), { repeat: true });
  frame[20][1] = frame[20][1] > 1000 ? 562 : 1687; // 弄坏命令反码里的一位
  assert.equal(decodeNec(frame), null);
});

test('ir-transmitter: 38 kHz carrier bursts → NEC address, command, repeat and carrier frequency', async () => {
  const h = await pinWorld({ id: 'ir', type: 'ir-transmitter', pins: { in: 'D3' } });
  /* 载波：周期 26 µs（38.46 kHz），高 9 µs；NEC 电平序列里 0 = 载波段（接收头的 OUT 低），1 = 空闲 */
  const steps = necFrame({ address: 0x10, command: 0x2f, repeats: 1 });
  const edges = []; let t = 100_000;
  for (const [l, us] of steps) {
    if (l === 0) for (let c = 0; c + 26 <= us + 13; c += 26) { edges.push([t + c, 1], [t + c + 9, 0]); }
    t += us;
  }
  h.drive('D3', edges);
  h.advance(200 * MS);
  const s = h.state('ir');
  assert.equal(s.presses, 1);
  assert.deepEqual({ ...s.last, startedAtMs: undefined }, { protocol: 'nec', address: 0x10, command: 0x2f, repeats: 1, carrierHz: 38462, startedAtMs: undefined });
});
