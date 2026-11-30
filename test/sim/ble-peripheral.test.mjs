/**
 * [INPUT]: 依赖 src/sim/esp 的 BleController 与 createEspPort、src/sim/world 的 loadCircuit/createWorld、src/sim/esp/link-audit 的 radioReach/classicBluetoothWarning；不需要固件、工具链与网络。
 * [OUTPUT]: 离线回归：虚拟控制器只有 LE（BR/EDR 命令如实拒绝、支持命令位图与命令表一致、扩展特性第 1 页来自主机写入）；ble-peripheral 的广播按扫描参数被收到（被动 / 主动、窗口、重复过滤、过滤接受列表），
 *           LE Create Connection 连上它，ATT 服务器的发现、读、写、订阅与场景通知，错误码；参数与动作在运行前校验；经典蓝牙的链接审计与警告。
 * [POS]: test/sim 的 BLE 单元回归；固件级证据在 ble-central.firmware.test.mjs（ESP32-C3 + 真实 BLE 库）与 bt-classic.firmware.test.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { BleController } from '../../src/sim/esp/ble-controller.mjs';
import { classicBluetoothWarning, radioReach } from '../../src/sim/esp/link-audit.mjs';
import { createEspPort } from '../../src/sim/esp/port.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const u16 = (v) => [v & 0xff, (v >> 8) & 0xff];
const cmd = (opcode, params = []) => Buffer.from([1, ...u16(opcode), params.length, ...params]);
const EVENT_MASK_ALL = cmd(0x0c01, [0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x3f]);
const drain = (c) => { const out = []; for (let e = c.nextEvent(); e.length; e = c.nextEvent()) out.push(e); return out; };
const commandComplete = (e) => ({ opcode: e.readUInt16LE(4), status: e[6], params: e.subarray(7) });

function bench() {
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const { port } = createEspPort({ engine: 'fake-esp', chip: 'esp32c3', hw, write: () => {}, onConsole: () => {} });
  port.powered = true;
  const advance = (us) => { const end = t + us; while (t < end) { t = Math.min(end, t + 1000); port.fireDue(); } };
  return { port, c: port.ble, advance, now: () => t };
}

async function peripheral(extra = {}, stimuli = []) {
  const b = bench(); const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'tag', type: 'ble-peripheral', ...extra }], stimuli }), port: b.port, onEvent: (x) => events.push(x) });
  b.c.fromHost(EVENT_MASK_ALL); drain(b.c);
  return { ...b, w, events, state: () => w.report().tag.state };
}

/* 固件的扫描：LE Set Scan Parameters（类型、间隔、窗口，单位 0.625 ms）+ LE Set Scan Enable */
const scan = (c, { active = false, interval = 0x60, window = 0x60, dup = false, filter = 0 } = {}) => {
  c.fromHost(cmd(0x200b, [active ? 1 : 0, ...u16(interval), ...u16(window), 0, filter]));
  c.fromHost(cmd(0x200c, [1, dup ? 1 : 0]));
};
const reports = (events) => events.filter((e) => e[1] === 0x3e && e[3] === 0x02).map((e) => {
  const len = e[13];
  return { type: e[5], addressType: e[6], address: [...e.subarray(7, 13)], data: e.subarray(14, 14 + len).toString('hex'), rssi: e.readInt8(14 + len) };
});

/* ---------------- 控制器：只有 LE，不装作有 BR/EDR ---------------- */
test('LE-only controller: BR/EDR commands are refused with Unknown HCI Command (Command Status for Link Control commands) and counted', () => {
  const c = new BleController();
  for (const op of [0x0c1a, 0x0c13, 0x0c24, 0x0c56]) c.fromHost(cmd(op, [1]));
  c.fromHost(cmd(0x0401, [0x33, 0x8b, 0x9e, 8, 0]));   // Inquiry：按规范是 Command Status 形态
  const ev = drain(c);
  assert.deepEqual(ev.slice(0, 4).map((e) => [e[1], commandComplete(e).status]), [[0x0e, 1], [0x0e, 1], [0x0e, 1], [0x0e, 1]]);
  assert.deepEqual([...ev[4]], [4, 0x0f, 4, 0x01, 1, 0x01, 0x04]);
  assert.deepEqual(c.refusedCommands().map((r) => r.name), ['Write_Scan_Enable', 'Write_Local_Name', 'Write_Class_Of_Device', 'Write_Simple_Pairing_Mode', 'Inquiry']);
  c.restart();
  assert.deepEqual(c.refusedCommands(), [], 'counted per boot');
});

test('LE-only controller: LMP features say BR/EDR Not Supported + LE Supported; supported-commands bitmap matches the command table', () => {
  const c = new BleController();
  c.fromHost(cmd(0x1003)); const features = commandComplete(c.nextEvent()).params;
  assert.equal(features[4], 0x60, 'bit 37 (BR/EDR Not Supported) and bit 38 (LE Supported (Controller))');
  assert.deepEqual([...features].filter((_, i) => i !== 4), [0, 0, 0, 0, 0, 0, 0]);
  c.fromHost(cmd(0x1002)); const bits = commandComplete(c.nextEvent()).params;
  const supported = (octet, bit) => Boolean(bits[octet] & (1 << bit));
  assert.ok(supported(26, 2) && supported(26, 3) && supported(26, 4), 'LE Set Scan Parameters / Enable / Create Connection');
  assert.ok(supported(5, 7) && supported(0, 5), 'Reset, Disconnect');
  assert.ok(!supported(0, 0) && !supported(0, 4), 'no Inquiry, no Create Connection (BR/EDR)');
  assert.ok(!supported(7, 0) && !supported(9, 1), 'no Write Local Name / Write Class Of Device');
  assert.ok(supported(14, 4), 'Read Local Supported Commands itself');
  /* 扩展特性第 1 页是主机写进来的主机特性 */
  c.fromHost(cmd(0x1004, [1])); assert.equal(commandComplete(c.nextEvent()).params[2], 0);
  c.fromHost(cmd(0x0c6d, [1, 0])); c.nextEvent();
  c.fromHost(cmd(0x1004, [1])); assert.deepEqual([...commandComplete(c.nextEvent()).params.subarray(0, 3)], [1, 1, 0x02]);
  c.fromHost(cmd(0x1004, [2])); assert.equal(commandComplete(c.nextEvent()).status, 0x12, 'page 2 does not exist');
});

test('controller: LE meta events honour the event masks; Reset drops links without a Disconnection Complete', () => {
  const c = new BleController(); const downs = [];
  const link = c.attachPeer({ onLinkDown: (r) => downs.push(r) });
  link.connect([1, 2, 3, 4, 5, 6]);
  assert.deepEqual(drain(c), [], 'LE Meta (bit 61) is off in the default event mask');
  c.fromHost(EVENT_MASK_ALL); drain(c);
  link.disconnect(); link.connect([1, 2, 3, 4, 5, 6]);
  assert.deepEqual(drain(c).map((e) => e[1]), [0x05, 0x3e]);
  c.fromHost(cmd(0x0c03));
  assert.deepEqual(drain(c).map((e) => e[1]), [0x0e]);
  assert.deepEqual(downs, ['reset']);
  assert.equal(link.connected, false);
});

/* ---------------- ble-peripheral：广播被扫描收到 ---------------- */
const IBEACON = '4c000215fda50693a4e24fb1afcfc6eb0764782500010002c5';
test('ble-peripheral: a passive scan reports the advertising data and RSSI; nothing arrives before the firmware scans', async () => {
  const p = await peripheral({ name: null, rssi: -48, manufacturerData: IBEACON, interval: 100, connectable: false });
  p.advance(500_000);
  assert.deepEqual(reports(drain(p.c)), [], 'not scanning yet');
  assert.ok(p.state().advertisingEvents >= 4);
  scan(p.c); drain(p.c);
  p.advance(350_000);
  const got = reports(drain(p.c));
  assert.ok(got.length >= 3, `${got.length} reports`);
  assert.deepEqual(got[0], { type: 0x03, addressType: 1, address: [1, 0, 0, 0, 0xde, 0xc0], data: `0201061aff${IBEACON}`, rssi: -48 });
  assert.equal(p.state().scanResponses, 0, 'passive scan sends no SCAN_REQ');
  p.c.fromHost(cmd(0x200c, [0, 0])); drain(p.c);
  p.advance(300_000);
  assert.deepEqual(reports(drain(p.c)), [], 'scan disabled');
});

test('ble-peripheral: an active scan also gets the scan response; duplicate filtering reports each once; the scan window is honoured', async () => {
  const p = await peripheral({ name: 'long-name-in-scan-response', nameIn: 'scan-response', advertisedServices: ['180f'] });
  scan(p.c, { active: true, dup: true }); drain(p.c);
  p.advance(1_000_000);
  const got = reports(drain(p.c));
  assert.deepEqual(got.map((r) => r.type), [0x00, 0x04], 'ADV_IND then SCAN_RSP, each once');
  assert.equal(got[0].data, '0201060303' + '0f18');
  assert.equal(Buffer.from(got[1].data, 'hex').subarray(2).toString(), 'long-name-in-scan-response');
  /* 窗口 10 ms / 间隔 1 s：大部分广播事件落在窗外 */
  const q = await peripheral({ interval: 20 });
  scan(q.c, { interval: 1600, window: 16 }); drain(q.c);
  q.advance(3_000_000);
  const n = reports(drain(q.c)).length; const sent = q.state().advertisingEvents;
  assert.ok(n > 0 && n < sent / 10, `${n} of ${sent} advertising events fall into a 1% scan window`);
  assert.equal(q.state().reported, n);
});

test('ble-peripheral: a scan with the filter accept list policy only reports listed devices', async () => {
  const p = await peripheral({});
  scan(p.c, { filter: 1 }); drain(p.c);
  p.advance(300_000);
  assert.deepEqual(reports(drain(p.c)), []);
  p.c.fromHost(cmd(0x200c, [0, 0])); p.c.fromHost(cmd(0x2011, [1, 1, 0, 0, 0, 0xde, 0xc0])); drain(p.c);
  scan(p.c, { filter: 1 }); drain(p.c);
  p.advance(300_000);
  assert.ok(reports(drain(p.c)).length > 0);
});

/* ---------------- 连接与 ATT 服务器 ---------------- */
const GATT = [{
  uuid: '180f', characteristics: [
    { uuid: '2a19', properties: ['read', 'notify'], data: Buffer.from([87]).toString('base64'), descriptors: [{ uuid: '2901', text: 'level' }] },
    { uuid: 'beb5483e-36e1-4688-b7f5-ea07361b26a8', properties: ['write', 'write-without-response'], text: '' },
    { uuid: '2a00', properties: ['indicate'], text: 'x' },
  ],
}];

/* 固件做中心：LE Create Connection 指向外设地址，之后 ATT 请求一来一回 */
async function connected(extra = {}, stimuli = []) {
  const p = await peripheral({ gatt: GATT, ...extra }, stimuli);
  p.c.fromHost(cmd(0x200d, [...u16(0x60), ...u16(0x60), 0, 1, 1, 0, 0, 0, 0xde, 0xc0, 0, ...u16(24), ...u16(40), ...u16(0), ...u16(400), 0, 0, 0, 0]));
  assert.deepEqual([...drain(p.c)[0]], [4, 0x0f, 4, 0, 1, 0x0d, 0x20], 'Command Status first');
  p.advance(300_000);
  const done = drain(p.c).find((e) => e[1] === 0x3e && e[3] === 0x01);
  assert.ok(done, 'LE Connection Complete');
  assert.deepEqual([done[4], done.readUInt16LE(5), done[7], done[8], [...done.subarray(9, 15)], done.readUInt16LE(15)], [0, 0x40, 0x00, 1, [1, 0, 0, 0, 0xde, 0xc0], 40], 'status, handle, role central, random address, interval = max');
  const att = (pdu) => {
    p.c.fromHost(Buffer.from([2, 0x40, 0x20, ...u16(pdu.length + 4), ...u16(pdu.length), 4, 0, ...pdu]));
    return drain(p.c).filter((e) => e[0] === 2).map((e) => e.subarray(9));
  };
  return { ...p, att };
}

test('ble-peripheral: LE Create Connection connects on the next connectable advertisement; discovery follows the declared table', async () => {
  const p = await connected();
  assert.equal(p.state().connected, true);
  assert.equal(p.state().advertising.enabled, false, 'legacy advertising stops on connection');
  assert.deepEqual([...p.att([0x02, ...u16(185)])[0]], [0x03, 247, 0]);
  assert.equal(p.state().mtu, 185);
  /* 服务：句柄 1..10 */
  assert.deepEqual([...p.att([0x10, 1, 0, 0xff, 0xff, 0x00, 0x28])[0]], [0x11, 6, 1, 0, 10, 0, 0x0f, 0x18]);
  assert.deepEqual([...p.att([0x10, 11, 0, 0xff, 0xff, 0x00, 0x28])[0]], [0x01, 0x10, 11, 0, 0x0a]);
  assert.deepEqual([...p.att([0x06, 1, 0, 0xff, 0xff, 0x00, 0x28, 0x0f, 0x18])[0]], [0x07, 1, 0, 10, 0], 'Find By Type Value: discovery by service UUID');
  /* 特征声明：16 位与 128 位的分两页 */
  assert.deepEqual([...p.att([0x08, 1, 0, 10, 0, 0x03, 0x28])[0]], [0x09, 7, 2, 0, 0x12, 3, 0, 0x19, 0x2a]);
  const long = p.att([0x08, 4, 0, 10, 0, 0x03, 0x28])[0];
  assert.deepEqual([long[1], long.readUInt16LE(2), long[4], long.readUInt16LE(5)], [21, 6, 0x0c, 7]);
  /* 描述符：CCCD 4、用户描述 5 */
  assert.deepEqual([...p.att([0x04, 4, 0, 5, 0])[0]], [0x05, 1, 4, 0, 0x02, 0x29, 5, 0, 0x01, 0x29]);
  assert.deepEqual(p.state().attributes.map((a) => [a.handle, a.role, a.uuid]), [
    [1, 'service', '180f'], [2, 'characteristic', '2a19'], [3, 'value', '2a19'], [4, 'descriptor', '2902'], [5, 'descriptor', '2901'],
    [6, 'characteristic', 'beb5483e-36e1-4688-b7f5-ea07361b26a8'], [7, 'value', 'beb5483e-36e1-4688-b7f5-ea07361b26a8'],
    [8, 'characteristic', '2a00'], [9, 'value', '2a00'], [10, 'descriptor', '2902'],
  ]);
});

test('ble-peripheral: reads, writes and subscriptions are recorded; permissions and handles follow ATT error codes', async () => {
  const p = await connected();
  assert.deepEqual([...p.att([0x0a, 3, 0])[0]], [0x0b, 87]);
  assert.deepEqual([...p.att([0x08, 1, 0, 0xff, 0xff, 0x19, 0x2a])[0]], [0x09, 3, 3, 0, 87], 'Read By Type of the value UUID');
  assert.deepEqual([...p.att([0x0a, 7, 0])[0]], [0x01, 0x0a, 7, 0, 0x02], 'Read Not Permitted');
  assert.deepEqual([...p.att([0x0a, 99, 0])[0]], [0x01, 0x0a, 99, 0, 0x01], 'Invalid Handle');
  assert.deepEqual([...p.att([0x12, 7, 0, ...Buffer.from('on')])[0]], [0x13]);
  assert.deepEqual(p.att([0x52, 7, 0, ...Buffer.from('cmd')]), [], 'Write Command has no response');
  assert.deepEqual([...p.att([0x12, 3, 0, 1])[0]], [0x01, 0x12, 3, 0, 0x03], 'Write Not Permitted');
  assert.deepEqual([...p.att([0x12, 4, 0, 1])[0]], [0x01, 0x12, 4, 0, 0x0d], 'CCCD needs two bytes');
  assert.deepEqual([...p.att([0x12, 4, 0, 1, 0])[0]], [0x13]);
  assert.deepEqual([...p.att([0x0a, 4, 0])[0]], [0x0b, 1, 0], 'the CCCD reads back');
  const s = p.state();
  assert.deepEqual(s.reads.map((r) => [r.uuid, r.handle]), [['2a19', 3], ['2a19', 3]]);
  assert.deepEqual(s.writes.map((x) => [x.handle, Buffer.from(x.value, 'base64').toString(), x.withResponse]), [[7, 'on', true], [7, 'cmd', false]]);
  assert.deepEqual(s.subscriptions.map(({ us, ...x }) => x), [{ uuid: '2a19', handle: 3, cccd: 4, notify: true, indicate: false }]);
  assert.equal(s.services[0].characteristics[1].writes, 2);
  assert.deepEqual([...p.att([0x0e, 3, 0, 9, 0])[0]], [0x01, 0x0e, 0, 0, 0x06], 'Read Multiple is not modeled');
  assert.equal(p.state().unmodeled, 1);
});

test('ble-peripheral: Prepare Write commits contiguous fragments atomically and rolls back the whole queue on an invalid offset', async () => {
  const p = await connected({ gatt: [{ uuid: '180f', characteristics: [
    { uuid: '2a19', properties: ['write', 'read'], text: 'first' },
    { uuid: '2a00', properties: ['write', 'read'], text: 'second' },
  ] }] });
  const queue = (handle, offset, text) => [...p.att([0x16, ...u16(handle), ...u16(offset), ...Buffer.from(text)])[0]];
  assert.equal(queue(3, 0, 'changed')[0], 0x17);
  assert.equal(queue(5, 12, 'gap')[0], 0x17);
  assert.deepEqual([...p.att([0x18, 1])[0]], [0x01, 0x18, 5, 0, 0x07]);
  assert.deepEqual(p.state().writes, []);
  assert.equal(p.att([0x0a, ...u16(3)])[0].subarray(1).toString(), 'first');

  queue(3, 0, 'abc'); queue(3, 3, 'def'); queue(5, 0, 'xy');
  assert.deepEqual([...p.att([0x18, 1])[0]], [0x19]);
  assert.deepEqual(p.state().writes.map(({ handle, value }) => [handle, Buffer.from(value, 'base64').toString()]), [[3, 'abcdef'], [5, 'xy']]);
  queue(3, 0, 'ignored');
  assert.deepEqual([...p.att([0x18, 0])[0]], [0x19]);
  assert.equal(p.att([0x0a, ...u16(3)])[0].subarray(1).toString(), 'abcdef');
});

test('ble-peripheral: a scenario notify reaches a subscribed central; unsubscribed or unconnected notifies are recorded as not sent', async () => {
  const p = await connected();
  p.w.send({ device: 'tag', action: 'notify', uuid: '2a19', data: Buffer.from([50]).toString('base64') }); p.w.pump();
  assert.deepEqual(drain(p.c).filter((e) => e[0] === 2), []);
  p.att([0x12, 4, 0, 1, 0]);
  p.w.send({ device: 'tag', action: 'notify', uuid: '2a19', data: Buffer.from([42]).toString('base64') }); p.w.pump();
  assert.deepEqual([...drain(p.c).find((e) => e[0] === 2).subarray(9)], [0x1b, 3, 0, 42]);
  /* 指示：同一时刻只有一个未确认 */
  p.att([0x12, 10, 0, 2, 0]);
  p.w.send({ device: 'tag', action: 'notify', uuid: '2a00', text: 'a' }); p.w.pump();
  p.w.send({ device: 'tag', action: 'notify', uuid: '2a00', text: 'b' }); p.w.pump();
  assert.deepEqual(drain(p.c).filter((e) => e[0] === 2).map((e) => [...e.subarray(9)]), [[0x1d, 9, 0, 0x61]]);
  p.att([0x1e]);
  p.w.send({ device: 'tag', action: 'value', uuid: '2a19', data: Buffer.from([7]).toString('base64') }); p.w.pump();
  assert.deepEqual([...p.att([0x0a, 3, 0])[0]], [0x0b, 7], 'value changes silently');
  assert.deepEqual(p.state().notifications.map((n) => [n.uuid, n.sent, n.via, n.reason ?? null]), [
    ['2a19', false, null, 'not-subscribed'], ['2a19', true, 'notification', null], ['2a00', true, 'indication', null], ['2a00', false, 'indication', 'indication-pending'],
  ]);
  /* 固件断开：订阅作废，重新广播 */
  p.c.fromHost(cmd(0x0406, [0x40, 0, 0x13]));
  assert.deepEqual(drain(p.c).map((e) => e[1]), [0x0f, 0x05]);
  const s = p.state();
  assert.deepEqual([s.connected, s.services[0].characteristics[0].subscribed.notify, s.log.at(-1).kind, s.log.at(-1).by], [false, false, 'disconnected', 'firmware']);
});

test('ble-peripheral: parameters and actions are checked before the run', async () => {
  const bad = async (dev, stimuli = [], pattern) => assert.rejects(loadCircuit({ devices: [{ id: 'tag', type: 'ble-peripheral', ...dev }], stimuli }), (e) => e.code === 'SIM_CIRCUIT_INVALID' && (!pattern || pattern.test(e.message)));
  await bad({ name: 'a-name-long-enough-to-overflow-31-bytes' }, [], /31/);
  await bad({ advertisingData: '00'.repeat(32) }, [], /31/);
  await bad({ gatt: [{ uuid: '180f', characteristics: [{ uuid: '2a19', properties: ['sign'] }] }] }, [], /property/);
  await bad({ gatt: [{ uuid: '180f', characteristics: [{ uuid: '2a19', properties: ['notify'], descriptors: [{ uuid: '2902' }] }] }] }, [], /automatically/);
  await bad({ gatt: GATT }, [{ at: 0, device: 'tag', action: 'notify', uuid: '2a99' }], /no characteristic/);
  await bad({ gatt: GATT }, [{ at: 0, device: 'tag', action: 'notify', uuid: 'beb5483e-36e1-4688-b7f5-ea07361b26a8' }], /neither "notify" nor "indicate"/);
  await bad({}, [{ at: 0, device: 'tag', action: 'set', name: 'x'.repeat(40) }], /31/);
  /* 原样给出的 iBeacon 与 Eddystone-UID 布局 */
  await loadCircuit({ devices: [{ id: 'b', type: 'ble-peripheral', name: null, connectable: false, advertisingData: `0201061aff${IBEACON}` }] });
  await loadCircuit({ devices: [{ id: 'e', type: 'ble-peripheral', name: null, connectable: false, advertisedServices: ['feaa'], serviceData: [{ uuid: 'feaa', data: `00e8${'00112233445566778899'}${'aabbccddeeff'}0000` }] }] });
});

test('ble-peripheral: set changes the advertisement the firmware sees', async () => {
  const p = await peripheral({ name: 'a', rssi: -70 }, [{ at: '200ms', device: 'tag', action: 'set', name: 'b', rssi: -40 }]);
  scan(p.c); drain(p.c);
  p.advance(400_000);
  const got = reports(drain(p.c));
  assert.deepEqual([got[0].rssi, got.at(-1).rssi], [-70, -40]);
  assert.ok(got.at(-1).data.endsWith(Buffer.from('b').toString('hex')));
});

test('one controller hosts a phone and a peripheral at once: separate handles, ACL routed by handle', async () => {
  const b = bench();
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'phone', type: 'ble-central' }, { id: 'tag', type: 'ble-peripheral', gatt: GATT }] }), port: b.port });
  b.c.fromHost(EVENT_MASK_ALL);
  b.c.fromHost(cmd(0x2008, [3, 2, 1, 6, ...new Array(28).fill(0)])); b.c.fromHost(cmd(0x200a, [1])); drain(b.c);
  w.send({ device: 'phone', action: 'connect' }); w.pump();
  b.c.fromHost(cmd(0x200d, [...u16(0x60), ...u16(0x60), 0, 1, 1, 0, 0, 0, 0xde, 0xc0, 0, ...u16(24), ...u16(40), ...u16(0), ...u16(400), 0, 0, 0, 0]));
  b.advance(300_000);
  const handles = drain(b.c).filter((e) => e[1] === 0x3e && e[3] === 0x01).map((e) => [e.readUInt16LE(5), e[7]]);
  assert.deepEqual(handles, [[0x40, 0x01], [0x41, 0x00]], 'phone → firmware is peripheral on 0x0040; firmware → tag is central on 0x0041');
  b.c.fromHost(Buffer.from([2, 0x41, 0x20, 7, 0, 3, 0, 4, 0, 0x0a, 3, 0]));
  assert.deepEqual([...drain(b.c).find((e) => e[0] === 2).subarray(1, 3)], [0x41, 0x20], 'the tag answers on its own handle');
  assert.equal(w.report().tag.state.reads.length, 1);
});

/* ---------------- 经典蓝牙：链接审计与警告 ---------------- */
/* 符号来自真实固件（arduino-esp32 3.3.12，经典 ESP32 接电路的仿真变体）：BluetoothSerial 的 SPP 固件与 Arduino BLE（Bluedroid）固件 */
test('classic Bluetooth is its own radio use, and BluetoothSerial is not counted as BLE', () => {
  const spp = new Set(['esp_bluedroid_init', 'esp_bluedroid_init_with_cfg', '__wrap_esp_bt_controller_init', 'esp_bt_gap_register_callback', 'esp_spp_enhanced_init', 'esp_spp_start_srv']);
  assert.deepEqual(radioReach(spp), [{ use: 'bt-classic', symbols: ['esp_bt_gap_register_callback', 'esp_spp_enhanced_init'] }]);
  const bluedroidBle = new Set(['esp_bluedroid_init', '__wrap_esp_bt_controller_init', 'esp_ble_gap_register_callback', 'esp_ble_gatts_register_callback', 'esp_ble_gattc_register_callback']);
  assert.deepEqual(radioReach(bluedroidBle).map((r) => r.use), ['ble']);
  const w = classicBluetoothWarning(radioReach(spp), [{ opcode: '0x0c1a', name: 'Write_Scan_Enable', count: 2 }, { opcode: '0xfd09', count: 1 }]);
  assert.equal(w.driver, 'bt-classic');
  assert.deepEqual(w.symbols, ['esp_bt_gap_register_callback', 'esp_spp_enhanced_init']);
  assert.match(w.message, /not modeled/);
  assert.match(w.message, /Write_Scan_Enable \(0x0c1a\)×2/);
  assert.doesNotMatch(w.message, /fd09/, 'vendor commands are not BR/EDR evidence');
  assert.match(classicBluetoothWarning(radioReach(spp)).message, /not observed/);
  assert.equal(classicBluetoothWarning(radioReach(bluedroidBle)), null);
});
