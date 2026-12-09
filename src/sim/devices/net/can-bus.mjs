/**
 * [INPUT]: 依赖 ./mcp2515 的 canFrameBits（CAN 2.0B 位长与仲裁位）与 canFrameProblem（frame 动作校验）。
 *          协议依据 Bosch《CAN Specification Version 2.0 Part B》（标准/扩展帧格式、逐位显隐性仲裁、CRC-15 多项式 0x4599、
 *          连续 5 同值位填充、ACK 槽与 7 位 EOF、3 位间歇 IFS）及 Microchip DS20001801J §5.6（节点间位速率容差 1.7%）。
 * [OUTPUT]: 对外提供 CAN_RATE_TOLERANCE、CAN_IFS_BITS、canArbitrate、canBitrateCompatible、normalizeCanFrame、formatCanFrameView、
 *           encodeCanBitStream、decodeCanBitStream、createCanBus（多节点共享虚拟 CAN 2.0B 总线）。
 * [POS]: sim/devices/net 的共享 CAN 2.0B 虚拟总线与帧位流编解码层；供 can-transceiver 与多节点 CAN 闭环仿真复用，
 *        统一处理逐位显隐性仲裁、1.7% 位速率容差校验、环回/静默/待机/关断模式语义、场景 frame 注入、3 位 IFS 与 EOF 交付。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { canFrameBits, canFrameProblem } from './mcp2515.mjs';

/* Bosch CAN 2.0B §2.6：帧间间歇（Intermission）为 3 位隐性 */
export const CAN_IFS_BITS = 3;
/* MCP2515 §5.6 / CAN 2.0B：节点间最大振荡器位速率偏差 1.7% */
export const CAN_RATE_TOLERANCE = 0.017;

const CRC15_POLY = 0x4599;
const HEX_TABLE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const hex = (bytes) => {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += HEX_TABLE[bytes[i] & 0xff];
  return out;
};

const ENCODE_RAW = new Uint8Array(128);
const DECODE_RAW = new Uint8Array(128);

function writeBits(out, pos, value, count) {
  for (let i = count - 1; i >= 0; i--) out[pos++] = (value >>> i) & 1;
  return pos;
}

function computeCrc15(bits, len = bits.length) {
  let crc = 0;
  for (let i = 0; i < len; i++) {
    const next = bits[i] ^ ((crc >> 14) & 1);
    crc = (crc << 1) & 0x7fff;
    if (next) crc ^= CRC15_POLY;
  }
  return crc;
}

function parseFrameBytes(data) {
  if (data === undefined) return [];
  if (typeof data === 'string') {
    const digits = data.replace(/\s+/g, '');
    return /^([0-9a-fA-F]{2})*$/.test(digits) ? Array.from(Buffer.from(digits, 'hex')) : null;
  }
  if (data instanceof Uint8Array) return Array.from(data);
  return Array.isArray(data) && data.every((b) => Number.isInteger(b) && b >= 0 && b <= 255) ? data.slice() : null;
}

/** 将场景动作或对象参数规范化为内部 CAN 2.0B 帧结构 {id, ext, rtr, dlc, data, bitrate}。 */
export function normalizeCanFrame(args) {
  const bytes = parseFrameBytes(args.data) ?? [];
  const ext = Boolean(args.ext ?? false);
  const rtr = Boolean(args.rtr ?? false);
  const dlc = args.dlc ?? bytes.length;
  const data = rtr ? [] : bytes.slice(0, Math.min(dlc, 8));
  const bitrate = args.bitrate ?? null;
  return { id: args.id, ext, rtr, dlc, data, bitrate };
}

/** 面向状态观测与事件的 CAN 帧视图。 */
export function formatCanFrameView(frame) {
  return {
    id: frame.id,
    ext: Boolean(frame.ext),
    rtr: Boolean(frame.rtr),
    dlc: frame.dlc,
    data: hex(frame.rtr ? [] : frame.data),
  };
}

/**
 * 按 CAN 2.0B 逐位显隐性仲裁：显性 0 胜于隐性 1。
 * 返回 < 0 表示 a 胜，> 0 表示 b 胜，0 表示两帧仲裁场完全相同（总线冲突）。
 */
export function canArbitrate(aBits, bBits) {
  const n = Math.min(aBits.length, bBits.length);
  for (let i = 0; i < n; i++) {
    if (aBits[i] !== bBits[i]) return aBits[i] - bBits[i];
  }
  return aBits.length - bBits.length;
}

/** 位速率 1.7% 容差校验：任一侧位速率无效时返回 false。 */
export function canBitrateCompatible(txBitrate, rxBitrate, tolerance = CAN_RATE_TOLERANCE) {
  if (!(Number.isFinite(txBitrate) && txBitrate > 0 && Number.isFinite(rxBitrate) && rxBitrate > 0)) return false;
  return Math.abs(txBitrate - rxBitrate) <= tolerance * rxBitrate;
}

/**
 * 编码 CAN 2.0B 真实线上位流（SOF..CRC 位填充 + CRC 界定符 + ACK 槽 + ACK 界定符 + 7 位 EOF）。
 * 返回位串长度与 mcp2515.mjs 的 canFrameBits(frame).bits 严格一致。
 */
export function encodeCanBitStream(frame, { ack = 0 } = {}) {
  const raw = ENCODE_RAW;
  let pos = 0;
  raw[pos++] = 0; // SOF (dominant 0)
  if (frame.ext) {
    pos = writeBits(raw, pos, frame.id >>> 18, 11);
    raw[pos++] = 1; raw[pos++] = 1; // SRR=1, IDE=1
    pos = writeBits(raw, pos, frame.id & 0x3ffff, 18);
    raw[pos++] = frame.rtr ? 1 : 0; raw[pos++] = 0; raw[pos++] = 0; // RTR, r1, r0
  } else {
    pos = writeBits(raw, pos, frame.id, 11);
    raw[pos++] = frame.rtr ? 1 : 0; raw[pos++] = 0; raw[pos++] = 0; // RTR, IDE=0, r0
  }
  pos = writeBits(raw, pos, frame.dlc & 0x0f, 4);
  const count = frame.rtr ? 0 : Math.min(frame.dlc, 8);
  for (let i = 0; i < count; i++) pos = writeBits(raw, pos, (frame.data[i] ?? 0) & 0xff, 8);
  const crc = computeCrc15(raw, pos);
  pos = writeBits(raw, pos, crc, 15);

  const bits = new Array(pos + 36);
  let bi = 0;
  let stuffBits = 0;
  let run = 0;
  let last = -1;
  for (let i = 0; i < pos; i++) {
    const bit = raw[i];
    bits[bi++] = bit;
    if (bit === last) run++;
    else { run = 1; last = bit; }
    if (run === 5) {
      const stuffed = 1 - bit;
      bits[bi++] = stuffed;
      stuffBits++;
      last = stuffed;
      run = 1;
    }
  }
  const ackSlotIndex = bi + 1;
  /* 固定格式尾部（不填充）：CRC 界定符 1、ACK 槽、ACK 界定符 1、7 位 EOF */
  bits[bi++] = 1;
  bits[bi++] = ack ? 1 : 0;
  bits[bi++] = 1;
  bits[bi++] = 1; bits[bi++] = 1; bits[bi++] = 1; bits[bi++] = 1; bits[bi++] = 1; bits[bi++] = 1; bits[bi++] = 1;
  bits.length = bi;
  return { bits, stuffBits, crc, ackSlotIndex };
}

const readBitsValue = (bits, start, count) => {
  let value = 0;
  const end = start + count;
  for (let i = start; i < end; i++) value = (value << 1) | (bits[i] ? 1 : 0);
  return value;
};

/**
 * 渐进式 / 完整位串解码器（供 CAN 收发器 TXD 引脚实时采样与离线解码共用）。
 * 逐位喂入 feed(bit) 直到返回非 null 结果：{ ok: true, frame, acked, stuffBits, totalBits } 或 { ok: false, error }。
 */
export function createCanBitDecoder() {
  const raw = new Uint8Array(128);
  let rawLen = 0;
  let totalBits = 0;
  let stuffBits = 0;
  let run = 0;
  let last = -1;
  let expectStuff = false;
  let inTailPhase = false;
  let expectedBodyBits = -1;
  let meta = null;
  let tailLen = 0;
  let ackBit = 1;
  let pendingTailAfterStuff = false;

  function parseHeaderIfReady() {
    if (meta) return;
    if (rawLen < 19) return;
    const ext = raw[13] === 1;
    if (!ext) {
      const id = readBitsValue(raw, 1, 11);
      const rtr = raw[12] === 1;
      const dlc = readBitsValue(raw, 15, 4);
      const dataLen = rtr ? 0 : Math.min(dlc, 8);
      meta = { id, ext: false, rtr, dlc, dataOffset: 19, dataLen };
      expectedBodyBits = 19 + dataLen * 8 + 15;
      return;
    }
    if (rawLen < 39) return;
    const baseId = readBitsValue(raw, 1, 11);
    const extId = readBitsValue(raw, 14, 18);
    const id = (baseId << 18) | extId;
    const rtr = raw[32] === 1;
    const dlc = readBitsValue(raw, 35, 4);
    const dataLen = rtr ? 0 : Math.min(dlc, 8);
    meta = { id, ext: true, rtr, dlc, dataOffset: 39, dataLen };
    expectedBodyBits = 39 + dataLen * 8 + 15;
  }

  return {
    inTail: () => inTailPhase,
    tailIndex: () => tailLen,
    feed(rawBit) {
      const bit = rawBit ? 1 : 0;
      totalBits++;
      if (!inTailPhase) {
        if (totalBits === 1 && bit !== 0) return { ok: false, error: 'sof' };
        if (expectStuff) {
          if (bit === last) return { ok: false, error: 'stuff' };
          stuffBits++;
          expectStuff = false;
          last = bit;
          run = 1;
          if (pendingTailAfterStuff) {
            pendingTailAfterStuff = false;
            inTailPhase = true;
          }
          return null;
        }
        raw[rawLen++] = bit;
        if (bit === last) run++;
        else { run = 1; last = bit; }
        if (run === 5) expectStuff = true;
        if (!meta) parseHeaderIfReady();
        if (expectedBodyBits >= 0 && rawLen === expectedBodyBits) {
          const crcOffset = expectedBodyBits - 15;
          const expectedCrc = computeCrc15(raw, crcOffset);
          const gotCrc = readBitsValue(raw, crcOffset, 15);
          if (gotCrc !== expectedCrc) return { ok: false, error: 'crc', expectedCrc, gotCrc };
          if (expectStuff) pendingTailAfterStuff = true;
          else inTailPhase = true;
        }
        return null;
      }
      /* 固定尾部 10 位：CRC Delimiter(1), ACK Slot(0/1), ACK Delimiter(1), 7×EOF(1) */
      tailLen++;
      if (tailLen === 2) ackBit = bit;
      if (tailLen === 1 && bit !== 1) return { ok: false, error: 'delimiter' };
      if (tailLen === 3 && bit !== 1) return { ok: false, error: 'delimiter' };
      if (tailLen >= 4 && bit !== 1) return { ok: false, error: 'eof' };
      if (tailLen < 10) return null;
      const data = new Array(meta.dataLen);
      for (let i = 0; i < meta.dataLen; i++) data[i] = readBitsValue(raw, meta.dataOffset + i * 8, 8);
      const frame = { id: meta.id, ext: meta.ext, rtr: meta.rtr, dlc: meta.dlc, data, bitrate: null };
      return { ok: true, frame, acked: ackBit === 0, stuffBits, totalBits };
    },
  };
}

/** 一次性解码完整 CAN 2.0B 位串。 */
export function decodeCanBitStream(bits) {
  const raw = DECODE_RAW;
  let rawLen = 0;
  let totalBits = 0;
  let stuffBits = 0;
  let run = 0;
  let last = -1;
  let expectStuff = false;
  let inTailPhase = false;
  let expectedBodyBits = -1;
  let id = 0; let ext = false; let rtr = false; let dlc = 0; let dataOffset = 0; let dataLen = 0;
  let tailLen = 0;
  let ackBit = 1;
  let pendingTailAfterStuff = false;

  for (let i = 0; i < bits.length; i++) {
    const bit = bits[i] ? 1 : 0;
    totalBits++;
    if (!inTailPhase) {
      if (totalBits === 1 && bit !== 0) return { ok: false, error: 'sof' };
      if (expectStuff) {
        if (bit === last) return { ok: false, error: 'stuff' };
        stuffBits++;
        expectStuff = false;
        last = bit;
        run = 1;
        if (pendingTailAfterStuff) {
          pendingTailAfterStuff = false;
          inTailPhase = true;
        }
        continue;
      }
      raw[rawLen++] = bit;
      if (bit === last) run++;
      else { run = 1; last = bit; }
      if (run === 5) expectStuff = true;
      if (expectedBodyBits < 0 && rawLen >= 19) {
        ext = raw[13] === 1;
        if (!ext) {
          id = readBitsValue(raw, 1, 11);
          rtr = raw[12] === 1;
          dlc = readBitsValue(raw, 15, 4);
          dataLen = rtr ? 0 : Math.min(dlc, 8);
          dataOffset = 19;
          expectedBodyBits = 19 + dataLen * 8 + 15;
        } else if (rawLen >= 39) {
          id = (readBitsValue(raw, 1, 11) << 18) | readBitsValue(raw, 14, 18);
          rtr = raw[32] === 1;
          dlc = readBitsValue(raw, 35, 4);
          dataLen = rtr ? 0 : Math.min(dlc, 8);
          dataOffset = 39;
          expectedBodyBits = 39 + dataLen * 8 + 15;
        }
      }
      if (expectedBodyBits >= 0 && rawLen === expectedBodyBits) {
        const crcOffset = expectedBodyBits - 15;
        const expectedCrc = computeCrc15(raw, crcOffset);
        const gotCrc = readBitsValue(raw, crcOffset, 15);
        if (gotCrc !== expectedCrc) return { ok: false, error: 'crc', expectedCrc, gotCrc };
        if (expectStuff) pendingTailAfterStuff = true;
        else inTailPhase = true;
      }
      continue;
    }
    tailLen++;
    if (tailLen === 2) ackBit = bit;
    if (tailLen === 1 && bit !== 1) return { ok: false, error: 'delimiter' };
    if (tailLen === 3 && bit !== 1) return { ok: false, error: 'delimiter' };
    if (tailLen >= 4 && bit !== 1) return { ok: false, error: 'eof' };
    if (tailLen < 10) continue;
    const data = new Array(dataLen);
    for (let j = 0; j < dataLen; j++) data[j] = readBitsValue(raw, dataOffset + j * 8, 8);
    return { ok: true, frame: { id, ext, rtr, dlc, data, bitrate: null }, acked: ackBit === 0, stuffBits, totalBits };
  }
  return { ok: false, error: 'length' };
}

/**
 * 创建多节点共享虚拟 CAN 2.0B 总线。
 * @param {{nowUs: () => number, at: (us: number, fn: () => void) => () => void, bitrate?: number, tolerance?: number, keep?: number, id?: string, autoAck?: boolean}} opts
 */
export function createCanBus({
  nowUs,
  at,
  bitrate: defaultBitrate = 500_000,
  tolerance = CAN_RATE_TOLERANCE,
  keep = 64,
  id = 'can0',
  autoAck = true,
}) {
  const nodes = new Map();
  let injected = []; let injectedHead = 0;
  let history = []; let historyHead = 0;

  let nextTxId = 1;
  let current = null;
  let busFreeAt = 0;
  let busWait = null;

  let txCount = 0;
  let injectedCount = 0;
  let arbitrationLosses = 0;
  let collisions = 0;
  let bitrateMismatches = 0;
  let dropped = 0;

  const currentDefaultBitrate = () => (typeof defaultBitrate === 'function' ? defaultBitrate() : defaultBitrate);
  const remember = (entry) => {
    history.push(entry);
    if (history.length - historyHead > keep) {
      history[historyHead++] = undefined;
      if (historyHead >= 64 && historyHead * 2 >= history.length) {
        history = history.slice(historyHead);
        historyHead = 0;
      }
    }
  };

  const nodeBitrate = (node) => {
    const r = typeof node.getBitrate === 'function' ? node.getBitrate() : node.bitrate;
    return Number.isFinite(r) && r > 0 ? r : null;
  };
  const nodeMode = (node) => (typeof node.getMode === 'function' ? node.getMode() : node.mode ?? 'normal');
  const nodePowered = (node) => (typeof node.isPowered === 'function' ? Boolean(node.isPowered()) : node.powered !== false);

  const pickBestQueued = (queue) => {
    let bestIndex = -1;
    for (let i = 0; i < queue.length; i++) {
      if (bestIndex < 0 || (queue[i].priority ?? 0) > (queue[bestIndex].priority ?? 0)) bestIndex = i;
    }
    return bestIndex;
  };

  /* 环回节点：本地独立时间线（不上共享总线、不阻塞其他节点，遵循帧位长 + 3 位 IFS + EOF 交付） */
  function kickLoopback(node) {
    if (node.loopbackCurrent || !nodePowered(node) || nodeMode(node) !== 'loopback') return;
    const idx = pickBestQueued(node.txQueue);
    if (idx < 0) return;
    const now = nowUs();
    if (now < node.loopbackFreeAt) {
      if (!node.loopbackWait) {
        node.loopbackWait = at(node.loopbackFreeAt, () => {
          node.loopbackWait = null;
          kickLoopback(node);
        });
      }
      return;
    }
    const rate = nodeBitrate(node);
    if (!rate) return;
    const entry = node.txQueue.splice(idx, 1)[0];
    const bitUs = 1e6 / rate;
    const { bits, arbitration, stuffBits } = canFrameBits(entry.frame);
    const startUs = now;
    const endUs = startUs + bits * bitUs;
    const info = {
      busId: id, senderId: node.id, bitrate: rate, bitUs, bits, stuffBits,
      arbitration, startUs, endUs, loopback: true, acked: true,
    };
    node.onTxStart?.(entry, info);
    node.onRxStart?.(entry.frame, info);
    const cancel = at(endUs, () => {
      node.loopbackCurrent = null;
      node.loopbackFreeAt = endUs + CAN_IFS_BITS * bitUs;
      if (nodePowered(node)) {
        node.onTxComplete?.(entry, info);
        node.onRxFrame?.(entry.frame, info);
      }
      kickLoopback(node);
    });
    node.loopbackCurrent = { entry, info, cancel };
  }

  function deliverToPeers(senderId, frame, txBitrate, baseInfo) {
    let realAckers = 0;
    for (const node of nodes.values()) {
      if (node.id === senderId) continue;
      if (!nodePowered(node)) continue;
      const mode = nodeMode(node);
      if (mode === 'shutdown' || mode === 'loopback') {
        dropped++;
        node.onRxDrop?.(mode, frame, baseInfo);
        continue;
      }
      if (mode === 'standby') {
        dropped++;
        node.onRxDrop?.('standby', frame, baseInfo);
        continue;
      }
      const rxBitrate = nodeBitrate(node);
      if (!canBitrateCompatible(txBitrate, rxBitrate, tolerance)) {
        bitrateMismatches++;
        dropped++;
        node.onRxDrop?.('bitrate-mismatch', frame, { ...baseInfo, rxBitrate });
        continue;
      }
      realAckers++;
      node.onRxFrame?.(frame, { ...baseInfo, acked: true });
    }
    return realAckers > 0 || autoAck;
  }

  function notifyPeersStart(senderId, frame, txBitrate, baseInfo) {
    for (const node of nodes.values()) {
      if (node.id === senderId) continue;
      if (!nodePowered(node)) continue;
      const mode = nodeMode(node);
      if (mode === 'shutdown' || mode === 'loopback') continue;
      if (mode === 'standby') {
        node.onWake?.(frame, baseInfo);
        continue;
      }
      const rxBitrate = nodeBitrate(node);
      if (!canBitrateCompatible(txBitrate, rxBitrate, tolerance)) continue;
      node.onRxStart?.(frame, baseInfo);
    }
  }

  function kick() {
    for (const node of nodes.values()) {
      if (nodeMode(node) === 'loopback') kickLoopback(node);
    }
    if (current) return;
    const now = nowUs();
    if (now < busFreeAt) {
      if (!busWait) {
        busWait = at(busFreeAt, () => {
          busWait = null;
          kick();
        });
      }
      return;
    }

    const candidates = [];
    for (const node of nodes.values()) {
      if (!nodePowered(node) || nodeMode(node) !== 'normal') continue;
      const idx = pickBestQueued(node.txQueue);
      if (idx < 0) continue;
      const rate = nodeBitrate(node);
      if (!rate) continue;
      const entry = node.txQueue[idx];
      const timing = canFrameBits(entry.frame);
      candidates.push({ kind: 'node', node, queueIndex: idx, entry, frame: entry.frame, bitrate: rate, ...timing });
    }
    if (injectedHead < injected.length) {
      const entry = injected[injectedHead];
      const rate = entry.frame.bitrate ?? currentDefaultBitrate();
      const timing = canFrameBits(entry.frame);
      candidates.push({ kind: 'scene', node: null, queueIndex: 0, entry, frame: entry.frame, bitrate: rate, ...timing });
    }
    if (!candidates.length) return;

    /* 逐位显隐性仲裁：显性 0 胜出 */
    let winner = candidates[0];
    const tied = [];
    for (let i = 1; i < candidates.length; i++) {
      const cand = candidates[i];
      const cmp = canArbitrate(cand.arbitration, winner.arbitration);
      if (cmp < 0) {
        winner = cand;
        tied.length = 0;
      } else if (cmp === 0) {
        tied.push(cand);
      }
    }

    if (tied.length) {
      collisions++;
      const collisionInfo = { busId: id, id: winner.frame.id, contenders: [winner, ...tied].map((c) => c.node?.id ?? 'scene') };
      if (winner.kind === 'node') winner.node.onTxCollision?.(winner.entry, collisionInfo);
      for (const peer of tied) {
        if (peer.kind === 'node') peer.node.onTxCollision?.(peer.entry, collisionInfo);
      }
    }

    /* 仲裁失败者处理：oneShot 放弃出队，否则保留等待下一次总线空闲重试 */
    const winnerRef = {
      busId: id,
      winnerId: winner.node?.id ?? 'scene',
      winnerFrame: formatCanFrameView(winner.frame),
    };
    for (const cand of candidates) {
      if (cand === winner) continue;
      arbitrationLosses++;
      if (cand.kind === 'node') {
        if (cand.entry.oneShot) {
          const pos = cand.node.txQueue.indexOf(cand.entry);
          if (pos >= 0) cand.node.txQueue.splice(pos, 1);
        }
        cand.node.onTxLostArbitration?.(cand.entry, winnerRef);
      }
    }

    /* 胜者出队并占据总线直到 EOF */
    if (winner.kind === 'node') {
      const pos = winner.node.txQueue.indexOf(winner.entry);
      if (pos >= 0) winner.node.txQueue.splice(pos, 1);
    } else {
      injected[injectedHead++] = undefined;
      if (injectedHead === injected.length) { injected.length = 0; injectedHead = 0; }
      else if (injectedHead >= 64 && injectedHead * 2 >= injected.length) { injected = injected.slice(injectedHead); injectedHead = 0; }
    }

    const bitUs = 1e6 / winner.bitrate;
    const startUs = now;
    const endUs = startUs + winner.bits * bitUs;
    const senderId = winner.node?.id ?? 'scene';
    const info = {
      busId: id,
      senderId,
      bitrate: winner.bitrate,
      bitUs,
      bits: winner.bits,
      stuffBits: winner.stuffBits,
      arbitration: winner.arbitration,
      startUs,
      endUs,
      loopback: false,
      acked: true,
    };

    if (winner.kind === 'node') winner.node.onTxStart?.(winner.entry, info);
    notifyPeersStart(senderId, winner.frame, winner.bitrate, info);

    const cancel = at(endUs, () => finish());
    current = { winner, info, cancel };
  }

  function finish() {
    const done = current;
    current = null;
    const { winner, info } = done;
    busFreeAt = info.endUs + CAN_IFS_BITS * info.bitUs;
    txCount++;
    if (winner.kind === 'scene') injectedCount++;
    const acked = deliverToPeers(info.senderId, winner.frame, info.bitrate, info);
    const completedInfo = { ...info, acked };
    remember({
      sender: info.senderId,
      ...formatCanFrameView(winner.frame),
      bitrate: info.bitrate,
      bits: info.bits,
      startMs: info.startUs / 1000,
      endMs: info.endUs / 1000,
      acked,
    });
    if (winner.kind === 'node' && nodePowered(winner.node)) {
      winner.node.onTxComplete?.(winner.entry, completedInfo);
    }
    kick();
  }

  function attach(config) {
    const nodeId = config.id;
    if (!nodeId) throw new Error('CAN bus node requires an id');
    const node = {
      ...config,
      txQueue: [],
      loopbackCurrent: null,
      loopbackFreeAt: 0,
      loopbackWait: null,
    };
    nodes.set(nodeId, node);

    return {
      id: nodeId,
      transmit(rawFrame, { priority = 0, oneShot = false, meta = null, queueWhileMuted = false } = {}) {
        const problem = canFrameProblem(rawFrame);
        if (problem) throw new Error(`invalid CAN frame: ${problem}`);
        const mode = nodeMode(node);
        if (!nodePowered(node)) return { accepted: false, reason: 'unpowered' };
        if (!queueWhileMuted && (mode === 'silent' || mode === 'standby' || mode === 'shutdown')) {
          return { accepted: false, reason: mode };
        }
        const entry = { txId: nextTxId++, frame: normalizeCanFrame(rawFrame), priority, oneShot, meta };
        node.txQueue.push(entry);
        kick();
        return { accepted: true, txId: entry.txId };
      },
      /* 用于物理 TXD 引脚实时电平广播给同总线的其他收发器节点 */
      driveRawBit(level, us = nowUs()) {
        if (!nodePowered(node) || nodeMode(node) !== 'normal') return;
        for (const peer of nodes.values()) {
          if (peer.id === nodeId || !nodePowered(peer)) continue;
          const mode = nodeMode(peer);
          if (mode === 'shutdown' || mode === 'loopback') continue;
          if (mode === 'standby') {
            if (level === 0) peer.onRawWake?.(us, nodeId);
            continue;
          }
          peer.onRawBit?.(level, us, nodeId);
        }
      },
      /* 用于物理 TXD 引脚已经按位完成发送后的帧交付（避免重复占用帧时长） */
      deliverBitStreamTx(frame, { startUs, endUs, bitrate: txRate }) {
        const { bits, stuffBits, arbitration } = canFrameBits(frame);
        const bitUs = 1e6 / txRate;
        busFreeAt = Math.max(busFreeAt, endUs + CAN_IFS_BITS * bitUs);
        txCount++;
        const baseInfo = {
          busId: id, senderId: nodeId, bitrate: txRate, bitUs, bits, stuffBits,
          arbitration, startUs, endUs, loopback: false, acked: true,
        };
        const acked = deliverToPeers(nodeId, frame, txRate, baseInfo);
        remember({
          sender: nodeId,
          ...formatCanFrameView(frame),
          bitrate: txRate,
          bits,
          startMs: startUs / 1000,
          endMs: endUs / 1000,
          acked,
        });
        kick();
        return { ...baseInfo, acked };
      },
      cancel(txId) {
        const idx = node.txQueue.findIndex((e) => e.txId === txId);
        if (idx >= 0) { node.txQueue.splice(idx, 1); return true; }
        return false;
      },
      flush() {
        node.txQueue.length = 0;
        node.loopbackCurrent?.cancel();
        node.loopbackCurrent = null;
        node.loopbackWait?.();
        node.loopbackWait = null;
      },
      kick,
      detach() {
        node.txQueue.length = 0;
        node.loopbackCurrent?.cancel();
        node.loopbackCurrent = null;
        node.loopbackWait?.();
        node.loopbackWait = null;
        nodes.delete(nodeId);
      },
    };
  }

  function inject(args) {
    const problem = canFrameProblem(args);
    if (problem) throw new Error(`invalid CAN frame: ${problem}`);
    const frame = normalizeCanFrame(args);
    injected.push({ txId: nextTxId++, frame });
    kick();
    return frame;
  }

  function reset() {
    current?.cancel();
    current = null;
    busWait?.();
    busWait = null;
    injected.length = 0; injectedHead = 0;
    busFreeAt = nowUs();
    for (const node of nodes.values()) {
      node.txQueue.length = 0;
      node.loopbackCurrent?.cancel();
      node.loopbackCurrent = null;
      node.loopbackWait?.();
      node.loopbackWait = null;
      node.loopbackFreeAt = nowUs();
    }
  }

  function state() {
    let queued = injected.length - injectedHead;
    for (const node of nodes.values()) queued += node.txQueue.length;
    return {
      id,
      bitrate: currentDefaultBitrate(),
      busy: current !== null,
      busFreeAtUs: busFreeAt,
      nodeCount: nodes.size,
      queued,
      txCount,
      injectedCount,
      arbitrationLosses,
      collisions,
      bitrateMismatches,
      dropped,
      lastFrame: history.length > historyHead ? history[history.length - 1] : null,
      history: history.slice(historyHead),
    };
  }

  return { attach, inject, kick, reset, state };
}
