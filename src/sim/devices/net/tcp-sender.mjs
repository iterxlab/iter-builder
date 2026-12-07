/**
 * [INPUT]: 无依赖（调用方给出发段函数与仿真定时器）。
 * [OUTPUT]: 对外提供 createTcpSender({start, wnd, mss, transmit, after}) → {write(bytes), close(), onAck(ack, wnd)（只更新确认与窗口，调用方处理完收到的数据再 pump()，好让发出的段带上最新确认号）, pump(), stop(), done(), nxt(), una()} 与 RTO_US。
 * [POS]: sim/devices/net 的虚拟主机 TCP 发送半边，被动打开（wifi.mjs 的 HTTP 主机与 MQTT broker）、主动打开（lan-client.mjs）与 AT 模组的站点协议栈（station.mjs）共用：
 *        按对方通告的接收窗口与 MSS 分段，未确认的字节留到确认为止，FIN 在待发数据之后。
 *        虚拟链路本身不丢帧，但固件的 TCP 栈会丢窗口内的段：lwIP 在上一段还交不给应用（refused_data）时丢掉新到的数据段、不确认（tcp_in.c），
 *        真实对端靠重传恢复，所以这里按 RFC 6298 重传：RTO 小于 1 s 时取 1 s（§2.4；虚拟局域网 RTT 远小于 1 s，RTO 因此恒为 1 s，不需要 RTT 估计），
 *        超时从最早未确认的字节重发（§5.4，go-back-N：之后按窗口照常发），每次超时 RTO 加倍（§5.5，上限 60 s），确认了新数据回到 1 s（§5.7 之后的新样本即下限）。
 *        窗口为 0 且还有待发数据、没有在途数据时，同一定时器到点发 1 字节窗口探测（RFC 9293 §3.8.6.1）。序号按 32 位回绕比较。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
export const RTO_US = 1_000_000;
const RTO_MAX_US = 60_000_000;
const FLAG = { FIN: 0x01, PSH: 0x08, ACK: 0x10 };
const EMPTY = Buffer.alloc(0);
const diff = (a, b) => ((a - b) | 0); // a - b，按 32 位序号空间

/**
 * @param {{start: number, wnd: number, mss: number, transmit: (flags: number, seq: number, data?: Buffer) => void, after: (us: number, fn: () => void) => (() => void)}} opts
 *   start：第一个数据字节的序号（SYN 之后）；transmit 由调用方带上当前确认号发出。
 */
export function createTcpSender({ start, wnd, mss, transmit, after }) {
  let una = start >>> 0; let nxt = una; let window = wnd;
  let data = EMPTY;                 // 从 una 起已展平的未确认数据字节
  const queued = [];                // 窗口已满或分批写入时暂存的后续数据片，避免每次 write() O(N²) 拷贝
  let queuedLen = 0;
  let closing = false; let finSent = false; let stopped = false;
  let rto = RTO_US; let cancel = null;

  const inFlight = () => diff(nxt, una);
  const disarm = () => { cancel?.(); cancel = null; };
  const arm = () => { disarm(); cancel = after(rto, timeout); };
  const send = (flags, seq, bytes) => transmit(flags, seq >>> 0, bytes);
  const flush = () => {
    if (!queued.length) return;
    if (data.length === 0 && queued.length === 1) {
      const only = queued[0];
      data = Buffer.isBuffer(only) ? only : Buffer.from(only);
    } else {
      data = data.length === 0
        ? Buffer.concat(queued, queuedLen)
        : Buffer.concat([data, ...queued], data.length + queuedLen);
    }
    queued.length = 0;
    queuedLen = 0;
  };

  function pump() {
    if (stopped) return;
    for (;;) {
      /* 已发出的数据字节数：FIN 只在数据全部发出之后发，所以发过 FIN 就是全部 */
      const total = data.length + queuedLen;
      const offset = finSent ? total : inFlight();
      if (offset < total) {
        const room = Math.min(mss, window - inFlight(), total - offset);
        if (room <= 0) break;
        if (offset + room > data.length) flush();
        send(FLAG.ACK | FLAG.PSH, nxt, data.subarray(offset, offset + room));
        nxt = (nxt + room) >>> 0;
        continue;
      }
      if (closing && !finSent) { send(FLAG.FIN | FLAG.ACK, nxt); nxt = (nxt + 1) >>> 0; finSent = true; }
      break;
    }
    /* 有在途字节、或零窗口下有待发数据：定时器在跑（已在跑就不重排，RTO 从最早未确认的那次发送算起） */
    if ((inFlight() > 0 || (window === 0 && data.length + queuedLen > 0)) && !cancel) arm();
  }

  function timeout() {
    cancel = null;
    if (stopped) return;
    const total = data.length + queuedLen;
    if (inFlight() === 0 && !(window === 0 && total > 0)) return;
    rto = Math.min(rto * 2, RTO_MAX_US);
    if (inFlight() === 0) {
      /* 零窗口探测：1 字节，不占窗口；对方收不下就丢掉并重新确认，窗口打开时随确认告诉我们 */
      if (data.length === 0) flush();
      send(FLAG.ACK | FLAG.PSH, nxt, data.subarray(0, 1));
      nxt = (nxt + 1) >>> 0;
      arm();
      return;
    }
    /* go-back-N：从最早未确认的字节重新发，之后的段按窗口照常发 */
    nxt = una; finSent = false;
    const first = Math.min(mss, total, Math.max(window, 1));
    if (first > data.length) flush();
    if (first > 0) { send(FLAG.ACK | FLAG.PSH, nxt, data.subarray(0, first)); nxt = (nxt + first) >>> 0; }
    arm();
    pump();
  }

  return {
    write(bytes) {
      if (closing || stopped) return;
      if (bytes.length) { queued.push(bytes); queuedLen += bytes.length; }
      pump();
    },
    close() { if (stopped) return; closing = true; pump(); },
    onAck(ack, wnd) {
      if (stopped) return;
      window = wnd;
      const advanced = diff(ack, una);
      if (advanced > 0 && diff(ack, nxt) <= 0) {
        const drop = Math.min(advanced, data.length);
        data = drop === data.length ? EMPTY : data.subarray(drop);
        una = ack >>> 0;
        rto = RTO_US;
        disarm();
      }
    },
    pump,
    stop() { stopped = true; disarm(); },
    /* FIN 已发且全部确认 */
    done: () => finSent && inFlight() === 0,
    nxt: () => nxt,
    /* 最早未确认的序号：之前的数据都已被对方确认（AT 模组的 SEND OK 等“已送达”事实据此判断） */
    una: () => una,
  };
}
