/**
 * [INPUT]: 依赖 Phase 3B 网络外设（src/sim/devices/net/{can-bus,can-transceiver,sx127x,phase3-net}.mjs）、mcp2515 的 canFrameBits/canFrameProblem，
 *          以及真实 McuPort、loadCircuit、createWorld 与 DEVICE_TYPES（测试前临时注册、结束后清理，不修改 devices/index.mjs）。
 * [OUTPUT]: Phase 3B 离线单元测试：覆盖共享 CAN 2.0B 总线（编解码/CRC/填充/逐位仲裁/1.7% 容差/IFS/EOF/模式语义）、
 *           原生 CAN 收发器（6 颗芯片 chipsBy、STBY/RS/SHDN 控制、TXD/RXD 实时位流编解码、frame 注入、published 遥测与多节点共享总线互通）、
 *           LoRa SX127x（6 颗芯片 chipsBy、SPI Mode 0 bit7=1 写/0 读、寄存器复位与突发访问、位翻转 SPI、ToA、TX/RX/CAD/DIO0/DIO1/W1C/RST、
 *           packet 校验、published 遥测与双节点 rfAir.lora 闭环互通）。
 * [POS]: test/ 根目录下的 Phase 3B 离线测试套件，零外部工具链依赖。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { DEVICE_TYPES, deviceSetParams } from '../src/sim/devices/index.mjs';
import {
  CAN_IFS_BITS, CAN_RATE_TOLERANCE, canArbitrate, canBitrateCompatible, createCanBus, decodeCanBitStream, encodeCanBitStream,
} from '../src/sim/devices/net/can-bus.mjs';
import { CAN_TRANSCEIVERS, canTransceiver } from '../src/sim/devices/net/can-transceiver.mjs';
import { canFrameBits } from '../src/sim/devices/net/mcp2515.mjs';
import { PHASE3_NET_DEVICES } from '../src/sim/devices/net/phase3-net.mjs';
import { SX127X, SX127X_CHIPS, loraAirtimeUs, sx127x } from '../src/sim/devices/net/sx127x.mjs';
import { loadCircuit } from '../src/sim/world/circuit.mjs';
import { McuPort } from '../src/sim/world/port.mjs';
import { createWorld } from '../src/sim/world/world.mjs';

const temporarilyRegistered = [];
before(() => {
  for (const def of PHASE3_NET_DEVICES) {
    if (!DEVICE_TYPES.has(def.type)) {
      DEVICE_TYPES.set(def.type, def);
      temporarilyRegistered.push(def.type);
    }
  }
});
after(() => {
  for (const type of temporarilyRegistered) DEVICE_TYPES.delete(type);
  temporarilyRegistered.length = 0;
});

function makeClock() {
  let now = 0;
  const timers = [];
  const at = (due, fn) => {
    const timer = { due, fn };
    const idx = timers.findIndex((t) => t.due > due);
    if (idx < 0) timers.push(timer);
    else timers.splice(idx, 0, timer);
    return () => {
      const i = timers.indexOf(timer);
      if (i >= 0) timers.splice(i, 1);
    };
  };
  const advance = (us) => {
    const end = now + us;
    while (timers.length && timers[0].due <= end + 1e-6) {
      const next = timers.shift();
      if (next.due > now) now = next.due;
      next.fn();
    }
    now = end;
  };
  return { nowUs: () => now, at, advance };
}

async function makePortWorld(devices, { caps = ['spi', 'gpio-in', 'gpio-out', 'edges', 'uart'], rfAir = null } = {}) {
  let now = 0;
  const port = new McuPort({
    engine: 'fixture',
    caps,
    resolve: (pin) => pin,
    hw: { nowUs: () => now, input() {}, spiIndex: () => 0, uartIndex: () => 0, boot() {}, halt() {}, idleTo() {} },
    buses: { spi: 1, uart: 1 },
  });
  port.powered = true;
  if (rfAir) port.rfAir = rfAir;
  const events = [];
  const circuit = await loadCircuit({ devices });
  const world = createWorld({ circuit, port, onEvent: (e) => events.push(e) });
  const advance = (us) => {
    const end = now + us;
    while (port.nextDueUs() <= end + 1e-6) {
      if (port.nextDueUs() > now) now = port.nextDueUs();
      port.fireDue();
    }
    now = end;
  };
  return { port, world, events, now: () => now, advance };
}

/* ==================== 1. Phase 3B 目录与发布契约测试 ==================== */

test('phase3-net exports, chipsBy, observations and published output contracts', async () => {
  assert.deepEqual(PHASE3_NET_DEVICES, [canTransceiver, sx127x]);

  const byType = new Map(PHASE3_NET_DEVICES.map((d) => [d.type, d]));
  const canDesc = byType.get('can-transceiver');
  const loraDesc = byType.get('sx127x');

  assert.deepEqual(Object.keys(canDesc.chipsBy.values), ['tja1050', 'sn65hvd230', 'mcp2551', 'sit1050', 'sit1051', 'max3051']);
  assert.equal(canDesc.chipsBy.param, 'chip');
  assert.deepEqual(canDesc.chips, [...new Set(Object.values(CAN_TRANSCEIVERS).flatMap((x) => x.chips))]);

  assert.deepEqual(Object.keys(loraDesc.chipsBy.values), ['sx1276', 'sx1278', 'rfm95w', 'rfm96w', 'ra01', 'ra02']);
  assert.equal(loraDesc.chipsBy.param, 'chip');
  assert.deepEqual(loraDesc.chips, [...new Set(Object.values(SX127X_CHIPS).flatMap((x) => x.chips))]);

  /* 与 device-description.test.mjs & published-outputs.test.mjs 同口径校验 */
  for (const def of PHASE3_NET_DEVICES) {
    for (const action of def.actions) {
      if (action !== 'set') assert.equal(typeof def.validate?.[action], 'function', `${def.type}.${action} validator`);
    }
    const paths = def.observations.map((o) => o.path);
    assert.equal(new Set(paths).size, paths.length, `${def.type}: unique observation paths`);
    const pub = def.observations.filter((o) => o.published !== undefined);
    assert.ok(pub.length > 0, `${def.type}: publishes telemetry`);
    assert.equal(new Set(pub.map((o) => o.published)).size, 1, `${def.type}: single published kind`);
    for (const o of pub) assert.ok(typeof o.description === 'string' && o.description.length > 20, `${def.type}.${o.path}`);

    const pins = Object.fromEntries(def.pins.map((p) => [p, p.toUpperCase()]));
    const { world, events, advance } = await makePortWorld([{ id: 'd', type: def.type, pins }]);
    advance(50_000);
    const state = world.report().d.state;
    assert.deepEqual(state, JSON.parse(JSON.stringify(state)), `${def.type}: JSON serializable state`);
    for (const key of Object.keys(state)) assert.ok(paths.includes(key), `${def.type}: state "${key}" documented`);
    for (const { path, type } of def.observations) {
      const value = state[path];
      if (value === undefined || value === null) continue;
      assert.equal(Array.isArray(value) ? 'array' : typeof value, type, `${def.type}.${path}`);
    }
    const kind = pub[0].published;
    const publishedEvents = events.filter((e) => e.device === 'd' && e.kind === kind);
    assert.equal(publishedEvents.length, 1, `${def.type}: initial publication emitted once`);
    assert.deepEqual(Object.keys(publishedEvents[0].data), pub.map((o) => o.path), `${def.type}: published keys order`);
    assert.deepEqual(publishedEvents[0].data, Object.fromEntries(pub.map((o) => [o.path, state[o.path]])));

    /* 状态不变不重复发布 */
    advance(200_000);
    assert.equal(events.filter((e) => e.device === 'd' && e.kind === kind).length, 1);

    /* setParams 契约校验（同 device-description.test.mjs） */
    const setSpecs = deviceSetParams(def, {});
    assert.equal(Object.keys(setSpecs).length > 0, def.actions.includes('set'), `${def.type}: setParams matches set action`);
    const setArgs = {};
    for (const [name, spec] of Object.entries(setSpecs)) {
      assert.ok(spec.description && 'unit' in spec, `${def.type}.${name}: setParam metadata`);
      setArgs[name] = spec.default ?? spec.min ?? (spec.type === 'boolean' ? false : spec.values?.[0]);
    }
    const setCircuit = await loadCircuit({
      devices: [{ id: 'd', type: def.type, pins }],
      stimuli: [{ device: 'd', action: 'set', ...setArgs }],
    });
    assert.deepEqual(setCircuit.stimuli[0].args, { device: 'd', action: 'set', ...setArgs }, `${def.type}: set stimulus round-trip`);

    /* chipsBy 与 enum 参数严格对应 */
    assert.equal(def.params[def.chipsBy.param]?.type, 'enum', `${def.type}: chipsBy param is enum`);
    assert.deepEqual(Object.keys(def.chipsBy.values), def.params[def.chipsBy.param].values);
    assert.deepEqual(def.chips, [...new Set(Object.values(def.chipsBy.values).flat())]);
  }
});

/* ==================== 2. 共享 CAN 2.0B 总线（can-bus.mjs） ==================== */

test('can-bus: bit-stream encoding matches mcp2515 canFrameBits and round-trips through decoder', () => {
  const frames = [
    { id: 0, ext: false, rtr: false, dlc: 0, data: [] },
    { id: 0x123, ext: false, rtr: false, dlc: 2, data: [0xde, 0xad] },
    { id: 0x7ff, ext: false, rtr: true, dlc: 8, data: [] },
    { id: 0x18daf110, ext: true, rtr: false, dlc: 8, data: [0x00, 0xff, 0x55, 0xaa, 0x01, 0x02, 0x03, 0x04] },
    { id: 0x1fffffff, ext: true, rtr: true, dlc: 4, data: [] },
    { id: 0x000, ext: false, rtr: false, dlc: 8, data: [0, 0, 0, 0, 0, 0, 0, 0] },
    { id: 0x7ff, ext: false, rtr: false, dlc: 8, data: [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff] },
  ];
  /* 额外覆盖多个 ID，确保命中 CRC 末位凑满 5 同值触发末尾填充位的场景 */
  for (let id = 0; id < 64; id++) frames.push({ id, ext: false, rtr: false, dlc: 1, data: [id & 0xff] });

  for (const frame of frames) {
    const encoded = encodeCanBitStream(frame, { ack: 0 });
    const ref = canFrameBits(frame);
    assert.equal(encoded.bits.length, ref.bits, `bit length for id=0x${frame.id.toString(16)}`);
    assert.equal(encoded.stuffBits, ref.stuffBits, `stuffBits for id=0x${frame.id.toString(16)}`);
    const decoded = decodeCanBitStream(encoded.bits);
    assert.equal(decoded.ok, true, `decode id=0x${frame.id.toString(16)} failed: ${decoded.error}`);
    assert.equal(decoded.acked, true);
    assert.deepEqual(
      { id: decoded.frame.id, ext: decoded.frame.ext, rtr: decoded.frame.rtr, dlc: decoded.frame.dlc, data: decoded.frame.data },
      frame,
    );
  }

  /* 篡改数据位导致 CRC 错误 */
  const badCrc = encodeCanBitStream({ id: 0x123, ext: false, rtr: false, dlc: 1, data: [0x5a] });
  badCrc.bits[20] ^= 1;
  const crcRes = decodeCanBitStream(badCrc.bits);
  assert.equal(crcRes.ok, false);
  assert.ok(crcRes.error === 'crc' || crcRes.error === 'stuff');

  /* 强造连续 6 个相同位触发位填充错误 */
  const badStuff = [0, 0, 0, 0, 0, 0, 1, 1, 1];
  assert.deepEqual(decodeCanBitStream(badStuff), { ok: false, error: 'stuff' });
});

test('can-bus: multi-node bitwise arbitration, EOF delivery, 3-bit IFS and oneShot loss', () => {
  const clk = makeClock();
  const bus = createCanBus({ nowUs: clk.nowUs, at: clk.at, bitrate: 500_000 });
  const log = [];
  const losses = [];

  const mkNode = (id) => bus.attach({
    id,
    bitrate: 500_000,
    mode: 'normal',
    onTxStart(entry, info) { log.push({ ev: 'tx-start', id, fid: entry.frame.id, startUs: info.startUs, endUs: info.endUs }); },
    onTxComplete(entry, info) { log.push({ ev: 'tx-done', id, fid: entry.frame.id, atUs: info.endUs }); },
    onTxLostArbitration(entry, w) { losses.push({ id, fid: entry.frame.id, winner: w.winnerId, oneShot: entry.oneShot }); },
    onRxFrame(frame, info) { log.push({ ev: 'rx', id, from: info.senderId, fid: frame.id, atUs: info.endUs }); },
  });

  const nA = mkNode('A');
  const nB = mkNode('B');
  const nC = mkNode('C');

  /* 先注入一帧占住总线，让 3 个节点的帧在总线释放时同刻公平仲裁 */
  bus.inject({ id: 0x700, data: 'aa' });
  const firstBits = canFrameBits({ id: 0x700, ext: false, rtr: false, dlc: 1, data: [0xaa] }).bits;
  const bitUs = 2; // 500 kbps => 2 µs/bit
  const firstEnd = firstBits * bitUs;

  /* 同刻排队：A 扩展帧 base=0x100，B 标准远程帧 0x100，C 标准数据帧 0x100（胜出顺序应为 C > B > A） */
  nA.transmit({ id: (0x100 << 18) | 0x01, ext: true, data: '01' });
  nB.transmit({ id: 0x100, ext: false, rtr: true, dlc: 0 }, { oneShot: true });
  nC.transmit({ id: 0x100, ext: false, rtr: false, data: '02' });

  /* 早于 EOF 1 µs 尚未交付 */
  clk.advance(firstEnd - 1);
  assert.equal(log.filter((e) => e.ev === 'rx').length, 0);

  /* 到达 EOF：注入帧交付给全部 3 个节点 */
  clk.advance(1);
  assert.equal(log.filter((e) => e.ev === 'rx' && e.fid === 0x700).length, 3);

  /* 经过 2 位（< 3 位 IFS），下一帧仍未开始 */
  clk.advance((CAN_IFS_BITS - 1) * bitUs);
  assert.equal(log.filter((e) => e.ev === 'tx-start').length, 0);

  /* 到达 3 位 IFS 终点：仲裁发生，C（标准数据帧 RTR=0）胜出！B（oneShot）被中止，A 保留重试 */
  clk.advance(bitUs);
  const starts = log.filter((e) => e.ev === 'tx-start');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].id, 'C');
  assert.equal(starts[0].startUs, firstEnd + CAN_IFS_BITS * bitUs);
  assert.equal(losses.length, 2);
  assert.ok(losses.some((l) => l.id === 'B' && l.winner === 'C'));
  assert.ok(losses.some((l) => l.id === 'A' && l.winner === 'C'));

  /* 跑完后续全部帧：C 完成后 A 重试并成功，B 因 oneShot 不再发送 */
  clk.advance(2000);
  const completedSenders = log.filter((e) => e.ev === 'tx-done').map((e) => e.id);
  assert.deepEqual(completedSenders, ['C', 'A']);
  assert.equal(bus.state().txCount, 3); // scene + C + A
  assert.equal(bus.state().arbitrationLosses, 2);
  assert.equal(canArbitrate([0, 1], [0, 1]), 0);
});

test('can-bus: 1.7% bitrate tolerance, loopback isolation, silent/standby/shutdown semantics', () => {
  assert.equal(canBitrateCompatible(500_000, 508_000, CAN_RATE_TOLERANCE), true); // 1.57%
  assert.equal(canBitrateCompatible(500_000, 510_000, CAN_RATE_TOLERANCE), false); // 1.96%

  const clk = makeClock();
  const bus = createCanBus({ nowUs: clk.nowUs, at: clk.at, bitrate: 500_000 });
  const rx = { ok: [], near: [], far: [], silent: [], standby: [], loop: [], shut: [] };
  const drops = [];
  const wakes = [];

  const mk = (id, bitrate, mode) => bus.attach({
    id, bitrate, mode,
    onRxFrame(f, info) { rx[id].push({ id: f.id, from: info.senderId, loopback: info.loopback }); },
    onRxDrop(reason, f) { drops.push({ node: id, reason, fid: f.id }); },
    onWake(f) { wakes.push({ node: id, fid: f.id }); },
  });

  const ok = mk('ok', 500_000, 'normal');
  mk('near', 508_000, 'normal');
  mk('far', 515_000, 'normal');
  const silent = mk('silent', 500_000, 'silent');
  const standby = mk('standby', 500_000, 'standby');
  const loop = mk('loop', 500_000, 'loopback');
  mk('shut', 500_000, 'shutdown');

  /* silent 与 standby 不允许发帧到总线 */
  assert.deepEqual(silent.transmit({ id: 0x11 }), { accepted: false, reason: 'silent' });
  assert.deepEqual(standby.transmit({ id: 0x12 }), { accepted: false, reason: 'standby' });

  /* loopback 帧只在本地自收，不泄露到外部节点 */
  assert.equal(loop.transmit({ id: 0x222, data: 'cafe' }).accepted, true);
  /* ok 节点同时在共享总线发帧 */
  assert.equal(ok.transmit({ id: 0x111, data: 'beef' }).accepted, true);

  clk.advance(2000);
  assert.deepEqual(rx.loop, [{ id: 0x222, from: 'loop', loopback: true }]);
  assert.equal(rx.ok.length, 0, 'loopback frame must not leak onto shared bus');
  assert.deepEqual(rx.near.map((r) => r.id), [0x111]);
  assert.deepEqual(rx.silent.map((r) => r.id), [0x111]);
  assert.deepEqual(rx.far, []);
  assert.deepEqual(rx.standby, []);
  assert.deepEqual(rx.shut, []);
  assert.deepEqual(wakes, [{ node: 'standby', fid: 0x111 }]);
  assert.ok(drops.some((d) => d.node === 'far' && d.reason === 'bitrate-mismatch'));
  assert.ok(drops.some((d) => d.node === 'standby' && d.reason === 'standby'));
  assert.ok(drops.some((d) => d.node === 'loop' && d.reason === 'loopback'));
  assert.ok(drops.some((d) => d.node === 'shut' && d.reason === 'shutdown'));
});

/* ==================== 3. 原生 CAN 收发器（can-transceiver.mjs） ==================== */

test('can-transceiver: TXD bit-stream decode, RXD waveform playback, frame injection and published telemetry', async () => {
  const { port, world, events, now, advance } = await makePortWorld([
    { id: 'can', type: 'can-transceiver', chip: 'tja1050', bitrate: 500_000, pins: { txd: 'TXD', rxd: 'RXD', stby: 'STBY' } },
  ]);
  port.driver('TXD', 1, null);
  port.driver('STBY', 0, null);
  assert.equal(port.level('RXD'), 1, 'idle RXD is recessive high');

  /* 场景 frame 注入 -> 采样 RXD 真实 CAN 2.0B 位流并用独立解码器还原！ */
  const rxFrame = { id: 0x321, ext: false, rtr: false, dlc: 3, data: [0x11, 0x22, 0x33] };
  const expectedBits = encodeCanBitStream(rxFrame, { ack: 0 }).bits;
  const bitUs = 2; // 500 kbps
  world.send({ device: 'can', action: 'frame', id: 0x321, data: '112233' });
  world.pump();

  const sampledRxd = [];
  for (let i = 0; i < expectedBits.length; i++) {
    const sampleAt = (i + 0.5) * bitUs;
    advance(sampleAt - now());
    sampledRxd.push(port.level('RXD'));
  }
  const decodedRxd = decodeCanBitStream(sampledRxd);
  assert.equal(decodedRxd.ok, true);
  assert.deepEqual(decodedRxd.frame.id, 0x321);
  assert.deepEqual(decodedRxd.frame.data, [0x11, 0x22, 0x33]);

  advance(50_000);
  let s = world.report().can.state;
  assert.equal(s.receivedCount, 1);
  assert.deepEqual(s.lastRx.id, 0x321);
  assert.equal(s.lastRx.data, '112233');
  assert.equal(port.level('RXD'), 1);

  /* MCU 通过 TXD 引脚按位驱动一帧扩展 CAN 帧 -> 收发器解码并回显 ACK 显性 0 */
  const txFrame = { id: 0x18fef100, ext: true, rtr: false, dlc: 2, data: [0xaa, 0x55] };
  const txEnc = encodeCanBitStream(txFrame, { ack: 1 }); // TX 端 ACK 槽发隐性 1
  let rxdAckSample = null;
  for (let i = 0; i < txEnc.bits.length; i++) {
    port.driver('TXD', txEnc.bits[i], null);
    advance(bitUs / 2);
    if (i === txEnc.ackSlotIndex) rxdAckSample = port.level('RXD');
    advance(bitUs / 2);
  }
  port.driver('TXD', 1, null);
  advance(50_000);

  assert.equal(rxdAckSample, 0, 'bus/transceiver pulls RXD dominant during ACK slot');
  s = world.report().can.state;
  assert.equal(s.sentCount, 1);
  assert.equal(s.lastTx.id, 0x18fef100);
  assert.equal(s.lastTx.ext, true);
  assert.equal(s.lastTx.data, 'aa55');

  /* 验证 published 事件 */
  const canPubs = events.filter((e) => e.device === 'can' && e.kind === 'can');
  assert.ok(canPubs.length >= 2);
  assert.equal(canPubs.at(-1).data.sentCount, 1);
  assert.equal(canPubs.at(-1).data.receivedCount, 1);

  /* STBY = 1 -> TJA1050 静音模式：TXD 发送被阻塞，但 RX 仍正常接收 */
  port.driver('STBY', 1, null);
  assert.equal(world.report().can.state.effectiveMode, 'silent');
  assert.equal(world.report().can.state.txEnabled, false);
  assert.equal(world.report().can.state.rxEnabled, true);

  const blockedEnc = encodeCanBitStream({ id: 0x10, ext: false, rtr: false, dlc: 1, data: [0x99] }, { ack: 1 });
  for (const bit of blockedEnc.bits) {
    port.driver('TXD', bit, null);
    advance(bitUs);
  }
  port.driver('TXD', 1, null);
  advance(100);
  assert.equal(world.report().can.state.sentCount, 1);
  assert.equal(world.report().can.state.txBlocked, 1);

  world.send({ device: 'can', action: 'frame', id: 0x444, data: '77' });
  world.pump();
  advance(2000);
  assert.equal(world.report().can.state.receivedCount, 2);
  assert.equal(world.report().can.state.lastRx.id, 0x444);

  /* 位速率动态 set 与 1.7% 容差过滤 */
  port.driver('STBY', 0, null);
  world.send({ device: 'can', action: 'set', bitrate: 250_000, mode: 'normal' });
  world.pump();
  world.send({ device: 'can', action: 'frame', id: 0x555, data: '01', bitrate: 500_000 }); // 超出容差
  world.send({ device: 'can', action: 'frame', id: 0x556, data: '02' }); // 默认匹配当前 250 kbps
  world.pump();
  advance(5000);
  s = world.report().can.state;
  assert.equal(s.bitrate, 250_000);
  assert.equal(s.bitrateMismatches, 1);
  assert.equal(s.receivedCount, 3);
  assert.equal(s.lastRx.id, 0x556);
});

test('can-transceiver: MAX3051 SHDN/RS priority, SN65HVD230 standby wake, loopback and shared bus between two transceivers', async () => {
  /* MAX3051 SHDN > RS 优先级 */
  const m = await makePortWorld([
    { id: 'c1', type: 'can-transceiver', chip: 'max3051', pins: { txd: 'T1', rxd: 'R1', rs: 'RS1', shdn: 'SH1' } },
  ]);
  m.port.driver('T1', 1, null);
  m.port.driver('RS1', 1, null);
  m.port.driver('SH1', 0, null);
  assert.equal(m.world.report().c1.state.effectiveMode, 'standby');
  m.world.send({ device: 'c1', action: 'frame', id: 0x20, data: '01' });
  m.world.pump();
  m.advance(2000);
  assert.equal(m.world.report().c1.state.wakeEvents, 1);
  assert.equal(m.world.report().c1.state.receivedCount, 0);

  m.port.driver('SH1', 1, null);
  assert.equal(m.world.report().c1.state.effectiveMode, 'shutdown');
  assert.equal(m.port.level('R1'), null, 'MAX3051 SHDN releases RXD to high-Z');

  /* tied 与接线冲突拒绝 */
  await assert.rejects(
    async () => makePortWorld([{ id: 'bad', type: 'can-transceiver', chip: 'mcp2551', pins: { txd: 'T', rxd: 'R', rs: 'RS' }, tied: { rs: 0 } }]),
    { code: 'SIM_CIRCUIT_INVALID' },
  );

  /* 两颗 can-transceiver 接入同一条 createCanBus 共享总线闭环互通 + 仲裁 */
  const clk = makeClock();
  const sharedBus = createCanBus({ nowUs: clk.nowUs, at: clk.at, bitrate: 500_000 });
  const rxdEdgesB = [];
  const makeStandaloneIo = (id, chip, mode = 'normal') => {
    const pinLevels = { txd: 1, rxd: 1 };
    const pinListeners = { txd: [] };
    return {
      io: {
        id,
        params: { chip, bitrate: 500_000, mode, bus: 'can0', keep: 64, tied: {} },
        pins: { txd: `${id}_TXD`, rxd: `${id}_RXD` },
        nowUs: clk.nowUs,
        at: clk.at,
        after: (us, fn) => clk.at(clk.nowUs() + us, fn),
        has: (k) => k === 'txd' || k === 'rxd',
        level: (k) => pinLevels[k],
        onPin: (k, fn) => { (pinListeners[k] ??= []).push(fn); },
        drive: (k, lv, us) => {
          pinLevels[k] = lv;
          if (id === 'nodeB' && k === 'rxd') rxdEdgesB.push({ us: us ?? clk.nowUs(), lv });
        },
        emit() {},
        mark() {},
        canBus: () => sharedBus,
      },
      driveTxd(lv) {
        pinLevels.txd = lv;
        for (const fn of pinListeners.txd) fn(lv, clk.nowUs());
      },
    };
  };

  const a = makeStandaloneIo('nodeA', 'tja1050');
  const b = makeStandaloneIo('nodeB', 'sit1051');
  const instA = canTransceiver.create(a.io);
  const instB = canTransceiver.create(b.io);

  /* 节点 A、B 并发发送：nodeB 的低 ID 0x050 应仲裁胜出先到达 nodeA，随后 nodeA 的 0x150 再到达 nodeB */
  instA.transmit({ id: 0x150, data: 'a1a2' });
  instB.transmit({ id: 0x050, data: 'b1b2' });
  clk.advance(5000);

  assert.equal(instA.state().sentCount, 1);
  assert.equal(instA.state().receivedCount, 1);
  assert.equal(instA.state().lastRx.id, 0x050);
  assert.equal(instA.state().lastRx.data, 'b1b2');
  assert.equal(instB.state().sentCount, 1);
  assert.equal(instB.state().receivedCount, 1);
  assert.equal(instB.state().lastRx.id, 0x150);
  assert.equal(instB.state().lastRx.data, 'a1a2');
  assert.ok(rxdEdgesB.length > 10, 'nodeB RXD received real CAN bit-stream edges from shared bus');
});

/* ==================== 4. LoRa SX1276/SX1278/RFM95W（sx127x.mjs） ==================== */

async function makeLoraFixture(params = {}, extraPins = {}) {
  const pins = { mosi: 'M', miso: 'I', sck: 'S', cs: 'C', dio0: 'D0', dio1: 'D1', rst: 'R', ...extraPins };
  const ctx = await makePortWorld([{ id: 'lora', type: 'sx127x', pins, ...params }]);
  ctx.port.driver('C', 1, null);
  ctx.port.driver('S', 0, null);
  if (pins.rst) ctx.port.driver('R', 1, null);
  const bus = ctx.port.spiBus('S', 'M');
  const txn = (bytes, mode = 0) => {
    ctx.port.driver('C', 0, null);
    const out = bytes.map((b) => bus.transfer(b, { mode, duplex: true }));
    ctx.port.driver('C', 1, null);
    return out;
  };
  /* Semtech Rev. 7 §4.3: bit7=0 READ, bit7=1 WRITE */
  const readReg = (addr, n = 1) => txn([addr & 0x7f, ...new Array(n).fill(0x00)]).slice(1);
  const writeReg = (addr, ...vals) => txn([(addr & 0x7f) | 0x80, ...vals]);
  return {
    ...ctx,
    txn,
    readReg,
    writeReg,
    state: () => ctx.world.report().lora.state,
    dio0: () => ctx.port.level('D0'),
    dio1: () => ctx.port.level('D1'),
  };
}

test('sx127x: SPI Mode 0 (bit7=1 write / 0 read), reset values, burst access, FIFO wrap and bit-banged SPI', async () => {
  const l = await makeLoraFixture({ chip: 'rfm95w' });
  const R = SX127X.REG;

  /* RegVersion = 0x12，Table 41 复位值 */
  assert.deepEqual(l.readReg(R.VERSION), [0x12]);
  assert.deepEqual(l.readReg(R.OP_MODE), [0x09]);
  assert.deepEqual(l.readReg(R.FR_MSB, 3), [0x6c, 0x80, 0x00]); // 突发读 3 字节：434 MHz
  assert.equal(l.state().freqHz, 434_000_000);
  assert.deepEqual(l.readReg(R.FIFO_TX_BASE_ADDR, 2), [0x80, 0x00]);
  assert.deepEqual(l.readReg(R.MODEM_CONFIG1, 2), [0x72, 0x70]);
  assert.deepEqual(l.readReg(R.SYNC_WORD), [0x12]);

  /* 非 SLEEP 模式下强行修改 LongRangeMode (bit7) 被忽略并记 unmodeled */
  l.writeReg(R.OP_MODE, 0x81);
  assert.equal(l.state().longRangeMode, false);
  assert.equal(l.state().unmodeled, 1);

  /* 进入 SLEEP 并开启 LoRa 模式 -> STDBY */
  l.writeReg(R.OP_MODE, 0x80);
  assert.equal(l.state().longRangeMode, true);
  assert.equal(l.state().mode, 'sleep');
  l.writeReg(R.OP_MODE, 0x81);
  assert.equal(l.state().mode, 'stdby');

  /* 突发写载波频率至 915.0 MHz: 915e6 * 2^19 / 32e6 = 14991360 = 0xE4C000 */
  l.writeReg(R.FR_MSB, 0xe4, 0xc0, 0x00);
  assert.equal(l.state().freqHz, 915_000_000);

  /* FIFO 突发写（地址 0x00 不自增，而是递增 RegFifoAddrPtr 并回绕 256 字节） */
  l.writeReg(R.FIFO_ADDR_PTR, 0xfe);
  l.writeReg(R.FIFO, 0xde, 0xad, 0xbe, 0xef);
  assert.deepEqual(l.readReg(R.FIFO_ADDR_PTR), [0x02]);
  l.writeReg(R.FIFO_ADDR_PTR, 0xfe);
  assert.deepEqual(l.readReg(R.FIFO, 4), [0xde, 0xad, 0xbe, 0xef]);

  /* 软件位翻转 SPI（bit-banged Mode 0）读取 RegVersion = 0x12 */
  const swBitBangRead = (addr) => {
    const xferByte = (outByte) => {
      let inByte = 0;
      for (let bit = 7; bit >= 0; bit--) {
        l.port.driver('M', (outByte >> bit) & 1, null);
        l.port.driver('S', 1, null);
        inByte = (inByte << 1) | (l.port.level('I') === 1 ? 1 : 0);
        l.port.driver('S', 0, null);
      }
      return inByte;
    };
    l.port.driver('C', 0, null);
    xferByte(addr & 0x7f);
    const val = xferByte(0x00);
    l.port.driver('C', 1, null);
    return val;
  };
  assert.equal(swBitBangRead(R.VERSION), 0x12, 'bit-banged SPI reads RegVersion');

  /* NRESET 低有效硬复位恢复全部默认值 */
  l.port.driver('R', 0, null);
  assert.equal(l.state().inReset, true);
  l.port.driver('R', 1, null);
  assert.equal(l.state().inReset, false);
  assert.equal(l.state().freqHz, 434_000_000);
  assert.equal(l.state().longRangeMode, false);
});

test('sx127x: exact LoRa airtime, TX->TxDone->DIO0, RX->RxDone->DIO0, CRC error, mismatch filter, RXSINGLE timeout, W1C and packet validation', async () => {
  /* 独立核对 Semtech LoRa Calculator 基准值：10B, SF7, BW 125 kHz, CR 4/5, Preamble 8, Explicit, CRC on => 41216 µs */
  assert.equal(Math.round(loraAirtimeUs({ payloadLen: 10, sf: 7, bwHz: 125_000, cr: 1, preambleLen: 8, explicitHeader: true, crcOn: true })), 41_216);

  const l = await makeLoraFixture({ chip: 'sx1276' });
  const R = SX127X.REG;

  /* 切 LoRa STDBY, 868 MHz, SF7, BW 125 kHz, CR 4/5, CRC on, PA_BOOST +20 dBm */
  l.writeReg(R.OP_MODE, 0x80);
  l.writeReg(R.OP_MODE, 0x81);
  l.writeReg(R.FR_MSB, 0xd9, 0x00, 0x00); // 868.0 MHz
  l.writeReg(R.PA_CONFIG, 0x8f); // PA_BOOST, OutputPower=15
  l.writeReg(R.PA_DAC, 0x87); // +20 dBm
  assert.equal(l.state().txPowerDbm, 20);
  l.writeReg(R.MODEM_CONFIG1, 0x72); // BW 125k, CR 4/5, Explicit
  l.writeReg(R.MODEM_CONFIG2, 0x74); // SF7, CRC on
  l.writeReg(R.DIO_MAPPING1, 0x40); // DIO0 -> TxDone

  const txPayload = [0x48, 0x65, 0x6c, 0x6c, 0x6f, 0x20, 0x4c, 0x6f, 0x52, 0x61]; // 10 bytes
  l.writeReg(R.FIFO_TX_BASE_ADDR, 0x80);
  l.writeReg(R.FIFO_ADDR_PTR, 0x80);
  l.writeReg(R.FIFO, ...txPayload);
  l.writeReg(R.PAYLOAD_LENGTH, txPayload.length);
  l.writeReg(R.OP_MODE, 0x83); // TX

  assert.equal(l.state().mode, 'tx');
  assert.equal(l.dio0(), 0);

  /* 早 10 µs 尚未完成 */
  l.advance(41_206);
  assert.equal(l.state().mode, 'tx');
  assert.equal(l.dio0(), 0);

  /* 到达 ToA：自动回 STDBY，TxDone 置位，DIO0 拉高 */
  l.advance(15);
  assert.equal(l.state().mode, 'stdby');
  assert.equal(l.readReg(R.IRQ_FLAGS)[0] & SX127X.IRQ.TX_DONE, SX127X.IRQ.TX_DONE);
  assert.equal(l.dio0(), 1);
  assert.equal(l.state().txCount, 1);
  assert.equal(l.state().lastTxHex, '48656c6c6f204c6f5261');

  /* W1C 写 1 清零 TxDone -> DIO0 拉低 */
  l.writeReg(R.IRQ_FLAGS, SX127X.IRQ.TX_DONE);
  assert.equal(l.readReg(R.IRQ_FLAGS)[0], 0);
  assert.equal(l.dio0(), 0);

  /* 进入 RXCONTINUOUS 并映射 DIO0 -> RxDone */
  l.writeReg(R.DIO_MAPPING1, 0x00);
  l.writeReg(R.FIFO_RX_BASE_ADDR, 0x20);
  l.writeReg(R.OP_MODE, 0x85); // RXCONTINUOUS

  /* 频点/SF/BW 不匹配的包被忽略 */
  l.world.send({ device: 'lora', action: 'packet', payload: 'aa', freqHz: 433_000_000 });
  l.world.send({ device: 'lora', action: 'packet', payload: 'bb', sf: 10 });
  l.world.send({ device: 'lora', action: 'packet', payload: 'cc', bwHz: 250_000 });
  l.world.send({ device: 'lora', action: 'packet', payload: 'dd', syncWord: 0x34 });
  l.world.pump();
  assert.equal(l.state().rxCount, 0);
  assert.equal(l.state().rxMismatch, 4);
  assert.equal(l.dio0(), 0);

  /* 注入匹配包（868 MHz, SF7, BW 125 kHz, RSSI -85 dBm, SNR +9.5 dB） */
  l.world.send({ device: 'lora', action: 'packet', payload: 'ca fe ba be', freqHz: 868_000_000, sf: 7, bwHz: 125_000, rssiDbm: -85, snrDb: 9.5 });
  l.world.pump();

  assert.equal(l.dio0(), 1);
  assert.equal(l.readReg(R.IRQ_FLAGS)[0] & SX127X.IRQ.RX_DONE, SX127X.IRQ.RX_DONE);
  assert.equal(l.readReg(R.RX_NB_BYTES)[0], 4);
  const rxCur = l.readReg(R.FIFO_RX_CURRENT_ADDR)[0];
  assert.equal(rxCur, 0x20);
  l.writeReg(R.FIFO_ADDR_PTR, rxCur);
  assert.deepEqual(l.readReg(R.FIFO, 4), [0xca, 0xfe, 0xba, 0xbe]);
  assert.equal(l.readReg(R.PKT_SNR_VALUE)[0], 38); // 9.5 * 4
  assert.equal(l.readReg(R.PKT_RSSI_VALUE)[0], -85 + 157); // HF offset -157

  /* RegIrqFlagsMask 屏蔽 RxDone -> DIO0 变低 */
  l.writeReg(R.IRQ_FLAGS_MASK, SX127X.IRQ.RX_DONE);
  assert.equal(l.dio0(), 0);
  l.writeReg(R.IRQ_FLAGS_MASK, 0x00);
  assert.equal(l.dio0(), 1);
  l.writeReg(R.IRQ_FLAGS, 0xff);
  assert.equal(l.dio0(), 0);

  /* 注入 CRC 错误包 -> PayloadCrcError 置位 */
  l.world.send({ device: 'lora', action: 'packet', payload: '1234', crcError: true });
  l.world.pump();
  assert.equal(l.readReg(R.IRQ_FLAGS)[0] & SX127X.IRQ.PAYLOAD_CRC_ERROR, SX127X.IRQ.PAYLOAD_CRC_ERROR);
  assert.equal(l.state().crcErrors, 1);
  l.writeReg(R.IRQ_FLAGS, 0xff);

  /* RXSINGLE 超时 -> RxTimeout 置位且 DIO1 拉高 */
  l.writeReg(R.SYMB_TIMEOUT_LSB, 10); // 10 * 1024 µs = 10240 µs
  l.writeReg(R.OP_MODE, 0x86); // RXSINGLE
  l.advance(11_000);
  assert.equal(l.state().mode, 'stdby');
  assert.equal(l.readReg(R.IRQ_FLAGS)[0] & SX127X.IRQ.RX_TIMEOUT, SX127X.IRQ.RX_TIMEOUT);
  assert.equal(l.dio1(), 1);
  assert.equal(l.state().rxTimeouts, 1);

  /* packet 动作参数校验 */
  for (const bad of [
    {},
    { payload: '' },
    { payload: 'zz' },
    { payload: '00'.repeat(256) },
    { payload: '01', freqHz: 50_000_000 },
    { payload: '01', sf: 13 },
    { payload: '01', bwHz: 999_999 },
    { payload: '01', cr: 5 },
    { payload: '01', syncWord: 300 },
    { payload: '01', rssiDbm: -200 },
    { payload: '01', unknownField: 1 },
  ]) {
    assert.throws(() => l.world.send({ device: 'lora', action: 'packet', ...bad }), { code: 'SIM_CIRCUIT_INVALID' });
  }
});

test('sx127x: two radios communicate closed-loop over rfAir.lora with modem matching and power gating', () => {
  const clk = makeClock();

  /* 严格按 Phase 3A rf-air.mjs (#181) 契约构造最小 LoRa 空口 */
  const loraPeers = new Set();
  const makeScopedRfAir = (id, isPowered) => ({
    lora: {
      attach(onPacket) {
        const entry = { id, isPowered, onPacket };
        loraPeers.add(entry);
        return {
          send(packet, { delayUs = 0 } = {}) {
            if (!isPowered()) return 0;
            const targets = [...loraPeers].filter((p) => p !== entry && p.isPowered());
            const cloned = { ...packet, payload: Uint8Array.from(packet.payload), from: packet.from ?? id };
            clk.at(clk.nowUs() + delayUs, () => {
              for (const t of targets) {
                if (t.isPowered()) t.onPacket({ ...cloned, payload: Uint8Array.from(cloned.payload) });
              }
            });
            return targets.length;
          },
          detach() { loraPeers.delete(entry); },
          peers() { return [...loraPeers].filter((p) => p !== entry && p.isPowered()).length; },
        };
      },
      peers() { return [...loraPeers].filter((p) => p.id !== id && p.isPowered()).length; },
    },
  });

  function mountNode(id, chip) {
    let powered = true;
    let spiPeer = null;
    const pinLevels = { dio0: 0, dio1: 0 };
    const io = {
      id,
      params: { chip, fxoscHz: 32_000_000, noiseRssiDbm: -115, cadDetected: false, linkLossDb: 70, keep: 32 },
      pins: { mosi: 'M', miso: 'I', sck: 'S', cs: 'C', dio0: 'D0', dio1: 'D1' },
      nowUs: clk.nowUs,
      at: clk.at,
      after: (us, fn) => clk.at(clk.nowUs() + us, fn),
      has: (k) => k === 'dio0' || k === 'dio1',
      level: (k) => pinLevels[k],
      drive: (k, lv) => { pinLevels[k] = lv; },
      onPin() {},
      spi(peer) { spiPeer = peer; },
      rfAir: makeScopedRfAir(id, () => powered),
      emit() {},
      mark() {},
    };
    const inst = sx127x.create(io);
    const txn = (bytes) => {
      spiPeer.select(true);
      const out = bytes.map((b) => spiPeer.byte(b, 0));
      spiPeer.select(false);
      return out;
    };
    return {
      inst,
      readReg: (addr, n = 1) => txn([addr & 0x7f, ...new Array(n).fill(0)]).slice(1),
      writeReg: (addr, ...vals) => txn([(addr & 0x7f) | 0x80, ...vals]),
      dio0: () => pinLevels.dio0,
      setPower(on) { powered = on; inst.power(on); },
    };
  }

  const R = SX127X.REG;
  const txNode = mountNode('txNode', 'sx1276');
  const rxNode = mountNode('rxNode', 'rfm95w');
  const otherSfNode = mountNode('otherSf', 'ra02');

  const configLoRa = (n, { fr = [0xe4, 0xc0, 0x00], mc1 = 0x82, mc2 = 0x94, sync = 0x34, mode = 0x81, dio0Map = 0x00 }) => {
    n.writeReg(R.OP_MODE, 0x80);
    n.writeReg(R.OP_MODE, 0x81);
    n.writeReg(R.FR_MSB, ...fr);
    n.writeReg(R.MODEM_CONFIG1, mc1); // 0x82 = BW 250k, CR 4/5, Explicit
    n.writeReg(R.MODEM_CONFIG2, mc2); // 0x94 = SF9, CRC on
    n.writeReg(R.SYNC_WORD, sync);
    n.writeReg(R.DIO_MAPPING1, dio0Map);
    n.writeReg(R.OP_MODE, mode);
  };

  configLoRa(txNode, { mode: 0x81, dio0Map: 0x40 }); // 915 MHz, BW 250k, SF9, Sync 0x34
  configLoRa(rxNode, { mode: 0x85, dio0Map: 0x00 }); // 匹配并监听 RXCONTINUOUS
  configLoRa(otherSfNode, { mc2: 0x74, mode: 0x85, dio0Map: 0x00 }); // SF7 失配

  /* txNode 写入负载并发送 */
  const msg = [0x4c, 0x6f, 0x52, 0x61, 0x2d, 0x50, 0x33, 0x42];
  txNode.writeReg(R.PA_CONFIG, 0x8f); // +17 dBm
  txNode.writeReg(R.FIFO_TX_BASE_ADDR, 0x80);
  txNode.writeReg(R.FIFO_ADDR_PTR, 0x80);
  txNode.writeReg(R.FIFO, ...msg);
  txNode.writeReg(R.PAYLOAD_LENGTH, msg.length);
  txNode.writeReg(R.OP_MODE, 0x83); // TX

  clk.advance(100_000); // 100 ms > SF9/250k ToA (~66 ms)

  assert.equal(txNode.inst.state().txCount, 1);
  assert.equal(txNode.dio0(), 1);
  assert.equal(rxNode.inst.state().rxCount, 1);
  assert.equal(rxNode.dio0(), 1);
  assert.equal(rxNode.inst.state().lastRx.from, 'txNode');
  assert.equal(rxNode.inst.state().lastRx.rssiDbm, 17 - 70);

  /* 从 rxNode FIFO 读出字节完全一致 */
  const rxLen = rxNode.readReg(R.RX_NB_BYTES)[0];
  assert.equal(rxLen, msg.length);
  rxNode.writeReg(R.FIFO_ADDR_PTR, rxNode.readReg(R.FIFO_RX_CURRENT_ADDR)[0]);
  assert.deepEqual(rxNode.readReg(R.FIFO, rxLen), msg);

  /* SF 失配的第三颗节点拒收 */
  assert.equal(otherSfNode.inst.state().rxCount, 0);
  assert.equal(otherSfNode.inst.state().rxMismatch, 1);
  assert.equal(otherSfNode.dio0(), 0);

  /* rxNode 断电后不接收第二包 */
  txNode.writeReg(R.IRQ_FLAGS, 0xff);
  rxNode.setPower(false);
  txNode.writeReg(R.OP_MODE, 0x83);
  clk.advance(100_000);
  assert.equal(txNode.inst.state().txCount, 2);
  assert.equal(rxNode.inst.state().rxCount, 1);
});

test('can-bus & can-transceiver: arbitration collision, loopback TXD self-receive and malformed TXD error counters', async () => {
  /* 仲裁场完全相同的总线冲突检测 */
  const clk = makeClock();
  const bus = createCanBus({ nowUs: clk.nowUs, at: clk.at, bitrate: 500_000 });
  const collisions = [];
  const n1 = bus.attach({ id: 'n1', bitrate: 500_000, mode: 'normal', onTxCollision: (_, info) => collisions.push(['n1', info.id]) });
  const n2 = bus.attach({ id: 'n2', bitrate: 500_000, mode: 'normal', onTxCollision: (_, info) => collisions.push(['n2', info.id]) });
  bus.inject({ id: 0x700 });
  n1.transmit({ id: 0x123, data: '01' });
  n2.transmit({ id: 0x123, data: '02' });
  clk.advance(3000);
  assert.equal(bus.state().collisions, 1);
  assert.deepEqual(collisions, [['n1', 0x123], ['n2', 0x123]]);

  /* can-transceiver loopback TXD 位流自发自收 + 畸形位填充错误计数 */
  const ctx = await makePortWorld([
    { id: 'c', type: 'can-transceiver', chip: 'sit1050', mode: 'loopback', bitrate: 500_000, pins: { txd: 'T', rxd: 'R' } },
  ]);
  ctx.port.driver('T', 1, null);
  const enc = encodeCanBitStream({ id: 0x222, ext: false, rtr: false, dlc: 2, data: [0x12, 0x34] }, { ack: 1 });
  for (const bit of enc.bits) {
    ctx.port.driver('T', bit, null);
    ctx.advance(2);
  }
  ctx.port.driver('T', 1, null);
  ctx.advance(50);
  let s = ctx.world.report().c.state;
  assert.equal(s.sentCount, 1);
  assert.equal(s.receivedCount, 1);
  assert.equal(s.lastRx.id, 0x222);
  assert.equal(s.lastRx.data, '1234');

  /* 连续 6 个显性 0 -> 触发 stuffErrors */
  for (let i = 0; i < 6; i++) {
    ctx.port.driver('T', 0, null);
    ctx.advance(2);
  }
  ctx.port.driver('T', 1, null);
  ctx.advance(50);
  s = ctx.world.report().c.state;
  assert.equal(s.stuffErrors, 1);
  assert.equal(s.dropped, 1);
});

test('sx127x: LF 433 MHz RSSI offset (-164), negative SNR two-complement, CAD mode, implicit header and noiseRssiDbm set', async () => {
  const l = await makeLoraFixture({ chip: 'sx1278', noiseRssiDbm: -120, cadDetected: true });
  const R = SX127X.REG;

  /* 434 MHz 默认 LF 频段：RegRssiValue 偏移 -164 */
  assert.equal(l.readReg(R.RSSI_VALUE)[0], -120 + 164);
  l.world.send({ device: 'lora', action: 'set', noiseRssiDbm: -104, cadDetected: true });
  l.world.pump();
  assert.equal(l.readReg(R.RSSI_VALUE)[0], -104 + 164);

  /* 进 LoRa STDBY 并测 CAD（DIO0=CadDone 10, DIO1=CadDetected 10） */
  l.writeReg(R.OP_MODE, 0x80);
  l.writeReg(R.OP_MODE, 0x81);
  l.writeReg(R.DIO_MAPPING1, 0xa0); // DIO0=10 (CadDone), DIO1=10 (CadDetected)
  l.writeReg(R.OP_MODE, 0x87); // CAD
  l.advance(5_000);
  assert.equal(l.state().mode, 'stdby');
  assert.equal(l.readReg(R.IRQ_FLAGS)[0] & (SX127X.IRQ.CAD_DONE | SX127X.IRQ.CAD_DETECTED), SX127X.IRQ.CAD_DONE | SX127X.IRQ.CAD_DETECTED);
  assert.equal(l.dio0(), 1);
  assert.equal(l.dio1(), 1);
  l.writeReg(R.IRQ_FLAGS, 0xff);

  /* 隐式头模式 + 负 SNR (-5.25 dB => -21 => 0xEB) + LF RSSI (-110 dBm => 54) */
  l.writeReg(R.MODEM_CONFIG1, 0x73); // BW 125k, CR 4/5, ImplicitHeader=1
  l.writeReg(R.PAYLOAD_LENGTH, 3);
  l.writeReg(R.DIO_MAPPING1, 0x00);
  l.writeReg(R.OP_MODE, 0x85); // RXCONTINUOUS
  l.world.send({ device: 'lora', action: 'packet', payload: '01020304', rssiDbm: -110, snrDb: -5.25, explicitHeader: false });
  l.world.pump();
  assert.equal(l.readReg(R.RX_NB_BYTES)[0], 3, 'implicit header truncates to RegPayloadLength');
  assert.equal(l.readReg(R.PKT_SNR_VALUE)[0], (-21) & 0xff);
  assert.equal(l.readReg(R.PKT_RSSI_VALUE)[0], -110 + 164);
  assert.equal(l.state().lastRxHex, '010203');
});

