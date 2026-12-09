/**
 * [INPUT]: 依赖 McuPort（port.after / port.nowUs，零轮询定时器调度）。
 * [OUTPUT]: 对外提供 rfAir(port)（同时挂到 port.rfAir）：零轮询闭环空口媒介，含四类信道：
 *           - ook：315/433 MHz OOK 载波实时耦合（±2 MHz 同频匹配，支持多发射端载波线或与供电门控）；
 *           - ir：红外载波包络实时解调 + NEC 解码帧通知（支持供电门控与多接收端）；
 *           - nrf24：2.4 GHz Enhanced ShockBurst 点对点/广播收发与同步 auto-ACK / ACK payload 返回（hasPeers 区分单器件虚拟对端与多器件闭环）；
 *           - lora：通用 Sub-GHz LoRa 广播信道（attach / broadcast / peers），通过同刻或延时定时器排队投递，供 Phase 3B sx127x 挂载。
 * [POS]: sim/world 的无线/红外空口媒介（与 wifi-air.mjs 对等）；全事件驱动、零轮询、无硬件依赖，断电节点不收不发且发送方不自回环。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const OOK_BAND_TOLERANCE_MHZ = 2;
const sameOokBand = (a, b) => Math.abs(a - b) <= OOK_BAND_TOLERANCE_MHZ;

const airs = new WeakMap();

function cloneBytes(bytes) {
  if (bytes instanceof Uint8Array || Array.isArray(bytes)) return new Uint8Array(bytes);
  return new Uint8Array(0);
}

/** 获取或创建挂载在指定 McuPort 上的零轮询闭环空口媒介（同时设置 port.rfAir）。 */
export function rfAir(port) {
  if (port.rfAir) return port.rfAir;
  if (airs.has(port)) {
    port.rfAir = airs.get(port);
    return port.rfAir;
  }

  /* 同刻排队投递：同一仿真时刻、按发出顺序执行，避免在发送方调用栈内重入接收方或发回回调 */
  const queue = [];
  let qHead = 0;
  let armed = false;
  const post = (fn) => {
    queue.push(fn);
    if (armed) return;
    armed = true;
    port.after(0, () => {
      while (qHead < queue.length) {
        const cb = queue[qHead];
        queue[qHead++] = undefined;
        cb();
      }
      queue.length = 0;
      qHead = 0;
      armed = false;
    });
  };

  /* ---------------- 1. OOK 315/433 MHz ---------------- */
  const ookTx = new Set();
  let ookTxList = [];
  const ookRx = new Set();
  let ookRxList = [];

  const syncOokReceivers = (freqMhz, us) => {
    const snap = ookRxList;
    const txSnap = ookTxList;
    for (let i = 0; i < snap.length; i++) {
      const rx = snap[i];
      if (!sameOokBand(rx.freqMhz, freqMhz)) continue;
      if (!rx.isPowered()) {
        rx.lastLevel = 0;
        continue;
      }
      let level = 0;
      for (let j = 0; j < txSnap.length; j++) {
        const tx = txSnap[j];
        if (tx.carrier !== 1) continue;
        if (tx.id != null && tx.id === rx.id) continue;
        if (tx.isPowered() && sameOokBand(tx.freqMhz, rx.freqMhz)) {
          level = 1;
          break;
        }
      }
      if (level !== rx.lastLevel) {
        rx.lastLevel = level;
        rx.onCarrier?.(level, us);
      }
    }
  };

  const ook = {
    attachTx({ id = null, freqMhz = 433, isPowered = () => true } = {}) {
      const node = { id, freqMhz: Number(freqMhz), isPowered, carrier: 0 };
      ookTx.add(node);
      ookTxList = [...ookTx];
      return {
        setCarrier(level, us = port.nowUs()) {
          const next = level ? 1 : 0;
          if (node.carrier === next) return;
          node.carrier = next;
          syncOokReceivers(node.freqMhz, us);
        },
        setFreq(nextFreq, us = port.nowUs()) {
          const prev = node.freqMhz;
          node.freqMhz = Number(nextFreq);
          syncOokReceivers(prev, us);
          syncOokReceivers(node.freqMhz, us);
        },
        detach() {
          node.carrier = 0;
          ookTx.delete(node);
          ookTxList = [...ookTx];
          syncOokReceivers(node.freqMhz, port.nowUs());
        },
      };
    },
    attachRx({ id = null, freqMhz = 433, isPowered = () => true, onCarrier } = {}) {
      const node = { id, freqMhz: Number(freqMhz), isPowered, onCarrier, lastLevel: 0 };
      ookRx.add(node);
      ookRxList = [...ookRx];
      return {
        setFreq(nextFreq) { node.freqMhz = Number(nextFreq); },
        reset() { node.lastLevel = 0; },
        detach() { ookRx.delete(node); ookRxList = [...ookRx]; },
      };
    },
    txCount: () => ookTx.size,
    rxCount: () => ookRx.size,
  };

  /* ---------------- 2. IR（红外载波包络 + NEC 帧） ---------------- */
  const irTx = new Set();
  let irTxList = [];
  const irRx = new Set();
  let irRxList = [];

  const syncIrReceivers = (us) => {
    const snap = irRxList;
    const txSnap = irTxList;
    for (let i = 0; i < snap.length; i++) {
      const rx = snap[i];
      if (!rx.isPowered()) {
        rx.lastMark = false;
        continue;
      }
      let marking = false;
      for (let j = 0; j < txSnap.length; j++) {
        const tx = txSnap[j];
        if (!tx.marking) continue;
        if (tx.id != null && tx.id === rx.id) continue;
        if (tx.isPowered()) {
          marking = true;
          break;
        }
      }
      if (marking !== rx.lastMark) {
        rx.lastMark = marking;
        rx.onMark?.(marking, us);
      }
    }
  };

  const ir = {
    attachTx({ id = null, isPowered = () => true } = {}) {
      const node = { id, isPowered, marking: false };
      irTx.add(node);
      irTxList = [...irTx];
      return {
        setMark(active, us = port.nowUs()) {
          const next = Boolean(active);
          if (node.marking === next) return;
          node.marking = next;
          syncIrReceivers(us);
        },
        emitFrame(frame) {
          if (!node.isPowered()) return 0;
          const snapshot = { ...frame };
          let count = 0;
          const snap = irRxList;
          for (let i = 0; i < snap.length; i++) {
            const rx = snap[i];
            if (node.id != null && rx.id === node.id) continue;
            if (rx.isPowered() && rx.onFrame) count++;
          }
          if (count > 0) {
            post(() => {
              const cur = irRxList;
              for (let i = 0; i < cur.length; i++) {
                const rx = cur[i];
                if (node.id != null && rx.id === node.id) continue;
                if (!rx.isPowered() || !rx.onFrame) continue;
                rx.onFrame({ ...snapshot });
              }
            });
          }
          return count;
        },
        detach() {
          node.marking = false;
          irTx.delete(node);
          irTxList = [...irTx];
          syncIrReceivers(port.nowUs());
        },
      };
    },
    attachRx({ id = null, isPowered = () => true, onMark, onFrame } = {}) {
      const node = { id, isPowered, onMark, onFrame, lastMark: false };
      irRx.add(node);
      irRxList = [...irRx];
      return {
        reset() { node.lastMark = false; },
        detach() { irRx.delete(node); irRxList = [...irRx]; },
      };
    },
    txCount: () => irTx.size,
    rxCount: () => irRx.size,
  };

  /* ---------------- 3. nRF24L01 2.4 GHz ESB ---------------- */
  const nrfNodes = new Set();
  let nrfList = [];

  const nrf24 = {
    attach({ id = null, isPowered = () => true, onPacket } = {}) {
      const node = { id, isPowered, onPacket };
      nrfNodes.add(node);
      nrfList = [...nrfNodes];
      const otherPoweredCount = () => {
        let count = 0;
        const snap = nrfList;
        for (let i = 0; i < snap.length; i++) {
          const peer = snap[i];
          if (peer === node) continue;
          if (node.id != null && peer.id === node.id) continue;
          if (peer.isPowered()) count++;
        }
        return count;
      };
      return {
        hasPeers: () => nrfNodes.size > 1,
        peers: otherPoweredCount,
        transmit(packet) {
          const hasPeers = nrfNodes.size > 1;
          if (!node.isPowered() || !hasPeers) {
            return { hasPeers, delivered: 0, acked: false, ackPayload: null };
          }
          const rawBytes = cloneBytes(packet.bytes);
          let delivered = 0;
          let acked = false;
          let ackPayload = null;
          const snap = nrfList;
          for (let i = 0; i < snap.length; i++) {
            const peer = snap[i];
            if (peer === node) continue;
            if (node.id != null && peer.id === node.id) continue;
            if (!peer.isPowered() || !peer.onPacket) continue;
            const res = peer.onPacket({ ...packet, bytes: rawBytes.slice() });
            if (res?.received) {
              delivered++;
              if (res.acked) {
                acked = true;
                if (res.ackPayload && !ackPayload) ackPayload = cloneBytes(res.ackPayload);
              }
            }
          }
          return { hasPeers, delivered, acked, ackPayload };
        },
        detach() { nrfNodes.delete(node); nrfList = [...nrfNodes]; },
      };
    },
    nodeCount: () => nrfNodes.size,
  };

  /* ---------------- 4. LoRa 通用 Sub-GHz 信道（供 Phase 3B sx127x 挂载） ---------------- */
  const loraNodes = new Set();
  let loraList = [];

  const countLoraPeers = (excludeNode, excludeId) => {
    let count = 0;
    const snap = loraList;
    for (let i = 0; i < snap.length; i++) {
      const peer = snap[i];
      if (peer === excludeNode) continue;
      if (excludeId != null && peer.id === excludeId) continue;
      if (peer.isPowered()) count++;
    }
    return count;
  };

  const dispatchLora = (packet, excludeNode, excludeId, delayUs = 0) => {
    const base = { ...packet, payload: cloneBytes(packet.payload), from: packet.from ?? excludeId ?? null };
    const targetCount = countLoraPeers(excludeNode, excludeId);
    const deliver = () => {
      const snap = loraList;
      for (let i = 0; i < snap.length; i++) {
        const peer = snap[i];
        if (peer === excludeNode) continue;
        if (excludeId != null && peer.id === excludeId) continue;
        if (!peer.isPowered() || !peer.onPacket) continue;
        peer.onPacket({ ...base, payload: base.payload.slice() });
      }
    };
    if (delayUs > 0) port.after(delayUs, deliver);
    else post(deliver);
    return targetCount;
  };

  const lora = {
    attach(onPacket, { id = null, isPowered = () => true } = {}) {
      const node = { id, isPowered, onPacket };
      loraNodes.add(node);
      loraList = [...loraNodes];
      return {
        send(packet, { delayUs = 0 } = {}) {
          if (!node.isPowered()) return 0;
          return dispatchLora(packet, node, node.id, delayUs);
        },
        detach() { loraNodes.delete(node); loraList = [...loraNodes]; },
        peers: () => countLoraPeers(node, node.id),
      };
    },
    broadcast(packet, { from = null, delayUs = 0 } = {}) {
      return dispatchLora(packet, null, from, delayUs);
    },
    peers: (excludeId = null) => countLoraPeers(null, excludeId),
  };

  const air = { ook, ir, nrf24, lora };
  airs.set(port, air);
  port.rfAir = air;
  return air;
}
