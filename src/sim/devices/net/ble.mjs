/**
 * [INPUT]: 依赖 ../define 的 any、noArgs、observe，./gatt 的 ATT 编码与 UUID 规范化，引擎的虚拟 LE 控制器（attachPeer 得到的 link）；格式依据 Bluetooth Core Specification Vol 3（GAP/ATT/GATT）。
 * [OUTPUT]: 对外提供 canonicalUuid(text)（UUID 规范形式，见下）、bleCentral 设备定义（connect、disconnect、read、write、subscribe；读写订阅按特征 uuid 或按句柄 handle）。
 * [POS]: sim/devices/net 的“手机”；发起连接与 ATT 发现，按协商 MTU 分段读取和准备/执行写入长属性，读写订阅走固件真实协议。
 *        句柄只来自本设备自己发现的属性表（state.attributes 与 discovered 事件），不接受表外句柄。
 *        UUID 按 Bluetooth Core Spec Vol 3 Part B §2.5.1 规范化后比较与输出：16/32 位 UUID 与 SIG 基 UUID（0000xxxx-0000-1000-8000-00805F9B34FB）展开后的 128 位等价，
 *        所以固件用 128 位写的 2A37 与宿主写的 "2a37" 是同一个特征；规范形式是小写，SIG 基 UUID 缩成 4 位（xxxx 高 16 位为 0）或 8 位十六进制，其余保留带连字符的 128 位。
 *        动作找不到目标（没有这个 uuid / handle、不是特征值或 CCCD、没有 CCCD）不静默：发 error 事件并记进 state.log 与 state.failures，带 action、code、目标与 message。
 *        时序全程同步：ATT 过程是生成器，回应在 onAcl 里到达时同一仿真时刻就发出下一条请求、开始下一个动作，结果与主机负载无关；请求在途时断链记 BLE_LINK_LOST，之后的动作等下一次连接。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { any, noArgs, observe } from '../define.mjs';
import { ATT, ATT_CID, ATT_DEFAULT_MTU, ATT_ERROR, ATT_LOCAL_MTU, ATT_MAX_VALUE, GATT_UUID, attrValueBytes, attrValueProblem, canonicalUuid, parseAd, uuidText } from './gatt.mjs';

export { canonicalUuid };

const OP = { SET_ADV_PARAMS: 0x2006, SET_ADV_DATA: 0x2008, SET_SCAN_RSP: 0x2009, SET_ADV_ENABLE: 0x200a };
const UUID = GATT_UUID;
const END_HANDLE = 0xffff;
const PHONE_ADDRESS = [0x01, 0x70, 0x68, 0x6f, 0x6e, 0x65];
const u16 = (v) => [v & 0xff, v >> 8];
const parseAdvertised = (data) => { const { name, services } = parseAd(data); return { name, services }; };

/* ATT 客户端：同一时刻只有一个过程在跑。过程是生成器——yield 一条请求 PDU，得到的是它的回应；回应在 onAcl 里到达时同步续接，
 * 同一仿真时刻就发出下一条请求。不经 Promise：微任务只在运行循环按墙钟让出事件循环时才执行，续接落在哪个时间片会随主机负载变化，
 * 同一固件两次运行的订阅时刻与通知数就不一样了。done(error, value) 在过程结束（或抛错）时同步调用 */
function createAttClient(send) {
  let current = null;
  const advance = (input) => {
    const job = current; let step;
    try { step = job.gen.next(input); } catch (e) { current = null; job.done(e); return; }
    if (step.done) { current = null; job.done(null, step.value); return; }
    job.opcode = step.value[0];
    send(step.value);
  };
  return {
    get current() { return current; },
    run(gen, done, info = {}) { current = { gen, done, ...info }; advance(undefined); },
    response(pdu) {
      if (current && (pdu[0] === current.opcode + 1 || (pdu[0] === ATT.ERROR && pdu.length === 5 && pdu[1] === current.opcode))) advance(pdu);
    },
    /* 链路没了：在途的过程作废，返回它（调用方据此报告哪个动作没做完） */
    reset() { const job = current; current = null; return job; },
  };
}

/* 按 Read By Group Type / Read By Type 翻页直到 Attribute Not Found */
function* discoverServices() {
  const services = []; let start = 1;
  while (start <= END_HANDLE) {
    const r = yield [ATT.READ_GROUP_REQ, ...u16(start), ...u16(END_HANDLE), ...u16(UUID.PRIMARY)];
    if (r[0] !== ATT.READ_GROUP_RSP) break;
    const size = r[1];
    for (let i = 2; i + size <= r.length; i += size) {
      services.push({ start: r.readUInt16LE(i), end: r.readUInt16LE(i + 2), uuid: uuidText(r.subarray(i + 4, i + size)), characteristics: [] });
    }
    start = services.at(-1).end + 1;
    if (services.at(-1).end === END_HANDLE) break;
  }
  return services;
}

function* discoverCharacteristics(service) {
  let start = service.start;
  while (start <= service.end) {
    const r = yield [ATT.READ_TYPE_REQ, ...u16(start), ...u16(service.end), ...u16(UUID.CHARACTERISTIC)];
    if (r[0] !== ATT.READ_TYPE_RSP) return;
    const size = r[1];
    for (let i = 2; i + size <= r.length; i += size) {
      service.characteristics.push({ declaration: r.readUInt16LE(i), properties: r[i + 2], handle: r.readUInt16LE(i + 3), uuid: uuidText(r.subarray(i + 5, i + size)), value: null, notifications: 0, descriptors: [] });
    }
    start = service.characteristics.at(-1).handle + 1;
  }
}

/* 描述符在特征值之后、下一特征声明之前：Find Information 翻页直到 Attribute Not Found（格式 1 = 16 位 UUID，2 = 128 位） */
function* discoverDescriptors(service, ch, nextDecl) {
  const next = nextDecl ?? (service.end + 1);
  for (let start = ch.handle + 1; start < next;) {
    const r = yield [ATT.INFO_REQ, ...u16(start), ...u16(next - 1)];
    if (r[0] !== ATT.INFO_RSP) return;
    const pairSize = r[1] === 1 ? 4 : 18;
    for (let i = 2; i + pairSize <= r.length; i += pairSize) {
      ch.descriptors.push({ handle: r.readUInt16LE(i), uuid: uuidText(r.subarray(i + 2, i + pairSize)), value: null });
      start = r.readUInt16LE(i) + 1;
    }
  }
}

/* 属性表：发现到的每个句柄与它的 UUID、角色（service 声明 / characteristic 声明 / value 特征值 / descriptor 描述符），按句柄排序；按句柄的操作只认这张表里的句柄 */
function attributeTable(services) {
  const rows = services.flatMap((s) => [
    { handle: s.start, end: s.end, uuid: s.uuid, role: 'service' },
    ...s.characteristics.flatMap((c) => [
      { handle: c.declaration, uuid: c.uuid, role: 'characteristic' },
      { handle: c.handle, uuid: c.uuid, role: 'value', properties: c.properties },
      ...c.descriptors.map((d) => ({ handle: d.handle, uuid: d.uuid, role: 'descriptor', characteristic: c.uuid })),
    ]),
  ]);
  return rows.sort((a, b) => a.handle - b.handle);
}

const CCCD_UUID = UUID.CCCD.toString(16).padStart(4, '0');

/* 动作目标：uuid（特征值）或 handle（属性表里任意句柄）二选一 */
const targetProblem = (args) => ((args.uuid === undefined) === (args.handle === undefined) ? 'give exactly one of "uuid" (characteristic) or "handle" (from the discovered attribute table)' : null);
const uuidProblem = (args) => (args.uuid !== undefined && canonicalUuid(args.uuid) === null ? `uuid ${JSON.stringify(args.uuid)} is not a 16-, 32- or 128-bit UUID` : null);
const handleProblem = (args) => (args.handle !== undefined && !(Number.isInteger(args.handle) && args.handle >= 1 && args.handle <= END_HANDLE) ? `handle ${JSON.stringify(args.handle)} is not an ATT handle 1..65535` : null);
const checkTarget = (args) => targetProblem(args) ?? uuidProblem(args) ?? handleProblem(args);

function* readValue(handle, mtu) {
  let reply = yield [ATT.READ_REQ, ...u16(handle)];
  const parts = []; let length = 0;
  for (;;) {
    const expected = length === 0 ? ATT.READ_RSP : ATT.READ_BLOB_RSP;
    if (reply[0] !== expected) {
      const end = length > 0 && (reply[4] === ATT_ERROR.INVALID_OFFSET || (parts.length === 1 && reply[4] === ATT_ERROR.ATTRIBUTE_NOT_LONG));
      return end ? { value: Buffer.concat(parts, length) } : { reply };
    }
    const part = reply.subarray(1);
    length += part.length;
    if (reply.length > mtu || length > ATT_MAX_VALUE) return { problem: 'the read response exceeds the negotiated MTU or maximum attribute length' };
    parts.push(part);
    if (reply.length < mtu || length === ATT_MAX_VALUE) return { value: Buffer.concat(parts, length) };
    reply = yield [ATT.READ_BLOB_REQ, ...u16(handle), ...u16(length)];
  }
}

function* writeValue(handle, value, mtu) {
  if (value.length <= mtu - 3) {
    const reply = yield [ATT.WRITE_REQ, ...u16(handle), ...value];
    return reply[0] === ATT.WRITE_RSP ? {} : { reply };
  }
  for (let offset = 0; offset < value.length; offset += mtu - 5) {
    const part = value.subarray(offset, offset + mtu - 5);
    const fields = Buffer.from([...u16(handle), ...u16(offset), ...part]);
    const reply = yield [ATT.PREPARE_REQ, ...fields];
    if (reply[0] !== ATT.PREPARE_RSP || !reply.subarray(1).equals(fields)) {
      yield [ATT.EXECUTE_REQ, 0]; // discard every fragment queued by this write
      return reply[0] === ATT.ERROR ? { reply } : { problem: 'the server echoed a different handle, offset, or value for Prepare Write' };
    }
  }
  const reply = yield [ATT.EXECUTE_REQ, 1];
  return reply[0] === ATT.EXECUTE_RSP ? {} : { reply };
}

export const bleCentral = {
  type: 'ble-central', needs: ['ble'], pins: [], params: { autoConnect: any(false) }, actions: ['connect', 'disconnect', 'read', 'write', 'subscribe'],
  observations: observe({object: 'advertising', boolean: 'connected', number: 'mtu', array: 'services attributes notifications log failures'}, {mtu: 'bytes'}),
  validate: { connect: noArgs, disconnect: noArgs, read: checkTarget, write: (args) => checkTarget(args) ?? attrValueProblem(args), subscribe: checkTarget },
  create(io) {
    const controller = io.ble(); let link = null; const opLog = []; const failures = [];
    let adv = { enabled: false, name: null, services: [] }; let scanName = null; let connected = false; let services = []; let mtu = ATT_DEFAULT_MTU; let received = [];
    const sendAtt = (pdu) => {
      const n = pdu.length;
      const out = Buffer.allocUnsafe(4 + n);
      out.writeUInt16LE(n, 0);
      out.writeUInt16LE(ATT_CID, 2);
      if (Buffer.isBuffer(pdu)) pdu.copy(out, 4);
      else for (let i = 0; i < n; i++) out[4 + i] = pdu[i];
      return link.sendAcl(out);
    };
    const att = createAttClient(sendAtt);
    let charByHandle = new Map();
    let charByUuid = new Map();
    let targetByHandle = new Map();
    let cachedAttrTable = [];
    const rebuildIndex = () => {
      charByHandle = new Map();
      charByUuid = new Map();
      targetByHandle = new Map();
      for (let i = 0; i < services.length; i++) {
        const s = services[i];
        if (!targetByHandle.has(s.start)) targetByHandle.set(s.start, { handle: s.start, uuid: s.uuid, declaration: true });
        const chars = s.characteristics;
        for (let j = 0; j < chars.length; j++) {
          const c = chars[j];
          const entry = { s, c, handle: c.handle, uuid: c.uuid };
          charByHandle.set(c.handle, entry);
          if (!charByUuid.has(c.uuid)) charByUuid.set(c.uuid, entry);
          targetByHandle.set(c.handle, entry);
          targetByHandle.set(c.declaration, { s, handle: c.declaration, uuid: c.uuid, declaration: true });
          const descs = c.descriptors;
          for (let k = 0; k < descs.length; k++) {
            const d = descs[k];
            targetByHandle.set(d.handle, { s, c, d, handle: d.handle, uuid: d.uuid });
          }
        }
      }
      cachedAttrTable = attributeTable(services);
    };
    /* 目标解析：uuid → 特征值；handle → 属性表里的任意句柄（特征值时给出它的特征，描述符时给出所属特征与描述符记录，声明只读结构） */
    const resolve = ({ uuid, handle }) => {
      if (uuid !== undefined) {
        const want = canonicalUuid(uuid);
        const hit = charByUuid.get(want);
        if (hit) return hit;
        const names = [];
        for (let i = 0; i < services.length; i++) for (const c of services[i].characteristics) names.push(c.uuid);
        return { missing: 'BLE_TARGET_NOT_FOUND', uuid: want, message: `no characteristic ${want} in the discovered table (characteristics: ${names.join(', ') || 'none'})` };
      }
      const hit = targetByHandle.get(handle);
      return hit ?? { missing: 'BLE_TARGET_NOT_FOUND', handle, message: `no attribute at handle ${handle} in the discovered table` };
    };
    /* 读回的值记在它所在的位置：特征值记在特征上，描述符记在描述符上；声明是结构信息，不另存 */
    const remember = (t, value) => { if (t.d) t.d.value = value; else if (t.c) t.c.value = value; };
    const log = (kind, data) => { opLog.push({ kind, ...data }); io.emit(kind, data); };
    /* 动作失败的结构化事实：error 事件 + state.log + state.failures，宿主据此把“订阅失败”与原因回给用户 */
    const failed = (action, code, target, message) => { const f = { action, code, ...target, message }; failures.push(f); log('error', f); };
    const targetOf = (args) => ({ ...(args.uuid !== undefined ? { uuid: args.uuid } : {}), ...(args.handle !== undefined ? { handle: args.handle } : {}) });
    const missing = (action, t) => failed(action, t.missing, { ...(t.uuid !== undefined ? { uuid: t.uuid } : {}), ...(t.handle !== undefined ? { handle: t.handle } : {}) }, t.message);
    const reportAttError = (action, target, reply, problem) => {
      if (reply) log('att-error', { ...target, code: reply[4] });
      failed(action, 'BLE_ATT_ERROR', { ...target, ...(reply ? { attCode: reply[4], opcode: reply[1] } : {}) }, problem ?? `the server rejected ${action} with ATT error 0x${reply[4].toString(16)}`);
    };
    const setMtu = (peer) => { mtu = Math.max(ATT_DEFAULT_MTU, Math.min(ATT_LOCAL_MTU, peer)); };
    function* discover() {
      const m = yield [ATT.MTU_REQ, ...u16(ATT_LOCAL_MTU)];
      if (m[0] === ATT.MTU_RSP && m.length === 3) setMtu(m.readUInt16LE(1));
      services = yield* discoverServices();
      for (const s of services) yield* discoverCharacteristics(s);
      for (const s of services) {
        const chars = s.characteristics;
        for (let i = 0; i < chars.length; i++) {
          const c = chars[i];
          let nextDecl = s.end + 1;
          for (let j = i + 1; j < chars.length; j++) {
            if (chars[j].declaration > c.handle) { nextDecl = chars[j].declaration; break; }
          }
          yield* discoverDescriptors(s, c, nextDecl);
        }
      }
      rebuildIndex();
      log('discovered', { services: services.map((s) => s.uuid), attributes: cachedAttrTable });
    }
    /* 动作串行化：等连接和服务发现完成，再等上一个 ATT 回合结束；顺序来自协议，不靠猜测时间点（QEMU 是墙钟，启动快慢不定）。
     * 全程同步：上一个回合结束的那一刻（同一仿真时刻）就开始下一个动作 */
    const pending = []; let pendingHead = 0; let ready = false;
    const runNext = () => {
      if (!ready || att.current || pendingHead >= pending.length) return;
      const { action, args, body } = pending[pendingHead];
      pending[pendingHead++] = undefined;
      if (pendingHead === pending.length) { pending.length = 0; pendingHead = 0; }
      att.run(body(), (e) => { if (e) log('error', { message: e.message }); runNext(); }, { action, args });
    };
    const later = (action, args, body) => { pending.push({ action, args, body }); runNext(); };
    /* 链路没了：在途的动作没有回应，如实记为失败（之后排队的动作等下一次连接） */
    const linkLost = () => {
      connected = false; ready = false;
      mtu = ATT_DEFAULT_MTU;
      const job = att.reset();
      if (job?.action) failed(job.action, 'BLE_LINK_LOST', targetOf(job.args), `the link went down before the ${job.action} got its ATT response`);
    };
    const onAttPdu = (pdu) => {
      if (pdu[0] === ATT.NOTIFY || pdu[0] === ATT.INDICATE) {
        if (pdu.length < 3) return;
        const handle = pdu.readUInt16LE(1); const b64 = pdu.subarray(3).toString('base64');
        const hit = charByHandle.get(handle);
        if (hit) { hit.c.value = b64; hit.c.notifications++; }
        const rec = { uuid: hit ? hit.c.uuid : null, handle, value: b64 };
        received.push(rec);
        log('notification', rec);
        if (pdu[0] === ATT.INDICATE) sendAtt([ATT.CONFIRM]);
        return;
      }
      /* 服务器对客户端的 MTU 请求：照实回本机 MTU */
      if (pdu[0] === ATT.MTU_REQ && pdu.length === 3) { setMtu(pdu.readUInt16LE(1)); sendAtt([ATT.MTU_RSP, ...u16(ATT_LOCAL_MTU)]); return; }
      att.response(pdu);
    };
    const connect = () => {
      if (connected || !adv.enabled) { log('connect-refused', { advertising: adv.enabled, connected }); return; }
      connected = true;
      link.connect(PHONE_ADDRESS);
      log('connected', {});
      att.run(discover(), (e) => { if (e) { log('error', { message: e.message }); return; } ready = true; runNext(); });
    };
    link = controller.attachPeer({
      onCommand(opcode, params) {
        if (opcode === OP.SET_ADV_DATA) adv = { ...adv, ...parseAdvertised(params.subarray(1, 1 + params[0])) };
        if (opcode === OP.SET_SCAN_RSP) scanName = parseAd(params.subarray(1, 1 + params[0])).name ?? scanName;
        if (opcode === OP.SET_ADV_ENABLE) { adv.enabled = params[0] === 1; log('advertising', { enabled: adv.enabled }); if (adv.enabled && io.params.autoConnect) io.after(1000, connect); }
      },
      onAcl(l2cap) {
        if (l2cap.readUInt16LE(2) === ATT_CID) onAttPdu(l2cap.subarray(4));
      },
      /* 固件断开（Disconnect 命令）或控制器复位：链路没了，在途的 ATT 回合作废，之后的动作等下一次连接 */
      onLinkDown(reason) { if (!connected) return; linkLost(); log('disconnected', { by: reason }); },
    });
    return {
      state: () => ({
        advertising: { ...adv, name: adv.name ?? scanName }, connected, mtu,
        services: services.map(({ uuid, start, end, characteristics }) => ({
          uuid, start, end,
          characteristics: characteristics.map(({ uuid: id, handle, declaration, properties, value, notifications, descriptors }) => ({ uuid: id, handle, declaration, properties, value, notifications, descriptors: descriptors.map((d) => ({ ...d })) })),
        })),
        attributes: cachedAttrTable, notifications: [...received], log: [...opLog], failures: failures.map((f) => ({ ...f })),
      }),
      /* 手机掉电：链路消失（固件那边是监督超时），看到的广播与发现的属性表作废 */
      power: (on) => { if (!on) { link.drop(); linkLost(); adv = { enabled: false, name: null, services: [] }; services = []; received = []; charByHandle.clear(); charByUuid.clear(); targetByHandle.clear(); cachedAttrTable = []; } },
      actions: {
        connect: () => connect(),
        disconnect: () => { link.disconnect(); linkLost(); log('disconnected', { by: 'phone' }); },
        read: (args) => later('read', args, function* () {
          const t = resolve(args);
          if (t.missing) { missing('read', t); return; }
          const { value: bytes, reply, problem } = yield* readValue(t.handle, mtu);
          if (!bytes) { reportAttError('read', { uuid: t.uuid, handle: t.handle }, reply, problem); return; }
          const value = bytes.toString('base64');
          if (!t.declaration) remember(t, value);
          log('read', { uuid: t.uuid, handle: t.handle, value });
        }),
        write: (args) => later('write', args, function* () {
          const t = resolve(args);
          if (t.missing) { missing('write', t); return; }
          const { reply, problem } = yield* writeValue(t.handle, attrValueBytes(args), mtu);
          const target = { uuid: t.uuid, handle: t.handle };
          if (reply || problem) reportAttError('write', target, reply, problem);
          else log('written', target);
        }),
        /* 订阅：目标是特征值（uuid 或它的值句柄）或它的 CCCD 句柄；写 CCCD，通知 / 指示按特征属性选 */
        subscribe: (args) => later('subscribe', args, function* () {
          const t = resolve(args);
          if (t.missing) { missing('subscribe', t); return; }
          const isCccd = t.d?.uuid === CCCD_UUID;
          if (!t.c || t.declaration || (t.d && !isCccd)) { failed('subscribe', 'BLE_TARGET_NOT_SUBSCRIBABLE', { uuid: t.uuid, handle: t.handle }, `handle ${t.handle} is not a characteristic value or its CCCD`); return; }
          const cccd = isCccd ? t.d : t.c.descriptors.find((d) => d.uuid === CCCD_UUID);
          if (!cccd) { failed('subscribe', 'BLE_NO_CCCD', { uuid: t.c.uuid, handle: t.c.handle }, `${t.c.uuid} has no CCCD (Client Characteristic Configuration descriptor), so it cannot notify or indicate`); return; }
          const enable = t.c.properties & 0x10 ? 1 : 2;
          const r = yield [ATT.WRITE_REQ, ...u16(cccd.handle), enable, 0];
          const target = { uuid: t.c.uuid, handle: t.c.handle, cccd: cccd.handle };
          if (r[0] === ATT.WRITE_RSP) log('subscribed', target);
          else reportAttError('subscribe', target, r);
        }),
      },
    };
  },
};
