/**
 * [INPUT]: 依赖 ./packets 的 TCP/IP 编码、./http-host 的 chunked 解码、./tcp-sender 的发送半边，device/monitor 的 parseDuration；帧经 wifi-ap 的发送口进模拟器。
 * [OUTPUT]: 对外提供 createLanClient({send, hostMac, address, nowUs, after, emit}) → {request(args, station), onSegment(rx, seg) → 是否属于客户端, state(), clear()}（hostMac / address 可以是函数；station 为 {ip, mac} | {ip, resolve} | {blocked} | null）、
 *           requestProblem(args)（动作参数校验，规范化电路时调用）、HTTP_CLIENT_DEFAULTS。
 * [POS]: sim/devices/net 的虚拟局域网 HTTP 客户端：局域网上的一台电脑（wifi-ap）或连固件热点的虚拟手机（wifi-client）主动连固件自己的 HTTP 服务器（WebServer、ESPAsyncWebServer、esp_http_server），
 *        按刺激时间发一条请求，记下状态码、响应头与（截断的）正文。TCP 是最小的主动打开：SYN → 收 SYN-ACK → 按对方窗口与 MSS 发请求 → 逐段确认 → 对方 FIN / 正文齐了就关闭。
 *        请求与 FIN 经 tcp-sender（与 wifi-ap 的虚拟主机同一条发送路径）：固件的 TCP 栈丢掉的段按 RFC 6298 超时重传；对方不应答时请求停在 pending（或到了调用方给的 timeout 记 timeout），不猜结局。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { parseDuration } from '../../../device/monitor.mjs';
import { createChunkedDecoder } from './http-host.mjs';
import { ipBytes, ipv4Frame, mssOption, PROTO, TCP_FLAG, tcpPayload } from './packets.mjs';
import { createTcpSender } from './tcp-sender.mjs';

/* 请求的缺省值：bodyLimit 只决定结果里留多少正文（bodyBytes 是已收正文未截短的长度），不影响传输 */
export const HTTP_CLIENT_DEFAULTS = Object.freeze({ port: 80, method: 'GET', path: '/', bodyLimit: 4096 });
/* RFC 9293 §3.7.1：对方没给 MSS 选项时按 536 发；临时端口取 IANA 动态端口段（RFC 6335） */
const DEFAULT_MSS = 536;
const EPHEMERAL_BASE = 49152;
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/; // RFC 9110 token：方法与头名
const DURATION = /^\d+(\.\d+)?(ms|s|m)?$/;
const HEADER_END = '\r\n\r\n';
const EMPTY = Buffer.alloc(0);
const ipEq = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];

const isText = (v) => typeof v === 'string' && !/[\r\n]/.test(v);

/** 动作参数校验：返回问题描述或 null（规范化电路时调用，坏参数在固件启动前失败）。 */
export function requestProblem(a) {
  if (a.method !== undefined && !(typeof a.method === 'string' && TOKEN.test(a.method))) return `method ${JSON.stringify(a.method)} is not an HTTP method token`;
  if (a.path !== undefined && !(isText(a.path) && a.path.startsWith('/') && !/\s/.test(a.path))) return `path ${JSON.stringify(a.path)} must start with "/" and contain no spaces or line breaks (percent-encode them)`;
  if (a.port !== undefined && !(Number.isInteger(a.port) && a.port >= 1 && a.port <= 65535)) return `port ${JSON.stringify(a.port)} is not 1..65535`;
  if (a.host !== undefined && !(typeof a.host === 'string' && IPV4.test(a.host))) return `host ${JSON.stringify(a.host)} is not an IPv4 address`;
  if (a.headers !== undefined) {
    if (!a.headers || typeof a.headers !== 'object' || Array.isArray(a.headers)) return 'headers must be an object {name: value}';
    for (const [k, v] of Object.entries(a.headers)) if (!TOKEN.test(k) || !isText(v)) return `header ${JSON.stringify(k)}: ${JSON.stringify(v)} is not a header name with a one-line string value`;
  }
  if (a.auth !== undefined && !(a.auth && typeof a.auth.user === 'string' && !a.auth.user.includes(':') && typeof a.auth.password === 'string')) return 'auth must be {user, password} (strings; user without ":")';
  if (a.body !== undefined && typeof a.body !== 'string') return 'body must be a string (sent as UTF-8)';
  if (a.timeout !== undefined && !((typeof a.timeout === 'number' && Number.isFinite(a.timeout) && a.timeout > 0) || (typeof a.timeout === 'string' && DURATION.test(a.timeout.trim()) && parseDuration(a.timeout) > 0))) {
    return `timeout ${JSON.stringify(a.timeout)} is not a positive duration (milliseconds, or "500ms" / "2s")`;
  }
  if (a.bodyLimit !== undefined && !(Number.isInteger(a.bodyLimit) && a.bodyLimit >= 0)) return `bodyLimit ${JSON.stringify(a.bodyLimit)} is not an integer >= 0`;
  if (a.id !== undefined && typeof a.id !== 'string') return 'id must be a string';
  return null;
}

/* 请求报文：调用方的头按名字（不分大小写）覆盖缺省头；有正文或方法通常带正文时给 Content-Length */
function requestBytes(a, host, port) {
  const body = a.body ? Buffer.from(a.body, 'utf8') : EMPTY;
  const userHeaders = a.headers;
  let hasHost = false; let hasConn = false; let hasAuth = false; let hasLen = false;
  let extra = '';
  if (userHeaders) {
    for (const k in userHeaders) {
      if (!Object.hasOwn(userHeaders, k)) continue;
      const kl = k.toLowerCase();
      if (kl === 'host') hasHost = true;
      else if (kl === 'connection') hasConn = true;
      else if (kl === 'authorization') hasAuth = true;
      else if (kl === 'content-length') hasLen = true;
      extra += `${k}: ${userHeaders[k]}\r\n`;
    }
  }
  let headStr = `${a.method} ${a.path} HTTP/1.1\r\n`;
  if (!hasHost) headStr += `Host: ${port === 80 ? host : `${host}:${port}`}\r\n`;
  if (!hasConn) headStr += 'Connection: close\r\n';
  if (a.auth && !hasAuth) headStr += `Authorization: Basic ${Buffer.from(`${a.auth.user}:${a.auth.password}`, 'utf8').toString('base64')}\r\n`;
  if (!hasLen && (a.body !== undefined || a.method === 'POST' || a.method === 'PUT' || a.method === 'PATCH')) {
    headStr += `Content-Length: ${body.length}\r\n`;
  }
  headStr += `${extra}\r\n`;
  const headBuf = Buffer.from(headStr, 'latin1');
  return body.length === 0 ? headBuf : Buffer.concat([headBuf, body], headBuf.length + body.length);
}

const STATUS_LINE_RE = /^HTTP\/(\d\.\d) (\d{3})(?: (.*))?$/;

/* 响应头：状态行 + 头字段（名字小写，同名多次按 RFC 9110 §5.3 用 ", " 合并） */
function parseHead(head) {
  const str = head.toString('latin1');
  const len = str.length;
  const lineEnd = str.indexOf('\r\n');
  const statusLine = lineEnd < 0 ? str : str.slice(0, lineEnd);
  const m = STATUS_LINE_RE.exec(statusLine);
  if (!m) return null;
  const headers = {};
  if (lineEnd >= 0) {
    let pos = lineEnd + 2;
    while (pos < len) {
      let nl = str.indexOf('\r\n', pos);
      if (nl < 0) nl = len;
      const at = str.indexOf(':', pos);
      if (at > pos && at < nl) {
        const name = str.slice(pos, at).trim().toLowerCase();
        if (TOKEN.test(name)) {
          const value = str.slice(at + 1, nl).trim();
          headers[name] = Object.hasOwn(headers, name) ? `${headers[name]}, ${value}` : value;
        }
      }
      pos = nl + 2;
    }
  }
  return { version: m[1], status: Number(m[2]), statusText: m[3] ?? '', headers };
}

/* 增量 HTTP 响应累加器：响应头只解一次，正文按 chunked / Content-Length / close-delimited O(N) 累加 */
function createResponseAccumulator(method) {
  let headerBuf = EMPTY;
  let head = null;
  let mode = null; // 'none' | 'chunked' | 'length' | 'close'
  let expected = 0;
  let decoder = null;
  const bodyParts = [];
  let bodyLen = 0;
  let complete = false;
  let malformed = false;
  let closeDelimited = false;

  const pushBody = (chunk) => {
    if (complete || malformed || !chunk.length) return;
    if (mode === 'chunked') {
      const state = decoder.push(chunk);
      if (state.malformed) malformed = true;
      else if (state.done) complete = true;
    } else if (mode === 'length') {
      const remaining = expected - bodyLen;
      if (remaining > 0) {
        const take = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        bodyParts.push(take);
        bodyLen += take.length;
      }
      if (bodyLen >= expected) complete = true;
    } else if (mode === 'close') {
      bodyParts.push(chunk);
      bodyLen += chunk.length;
    }
  };

  return {
    get complete() { return complete; },
    get malformed() { return malformed; },
    push(chunk) {
      if (complete || malformed || !chunk.length) return;
      if (head !== null) { pushBody(chunk); return; }
      headerBuf = headerBuf.length === 0 ? chunk : Buffer.concat([headerBuf, chunk]);
      let offset = 0;
      for (;;) {
        const end = headerBuf.indexOf(HEADER_END, offset);
        if (end < 0) {
          if (offset > 0) headerBuf = headerBuf.subarray(offset);
          return;
        }
        const parsed = parseHead(headerBuf.subarray(offset, end));
        if (!parsed || parsed.status === 101) { malformed = true; headerBuf = EMPTY; return; }
        offset = end + 4;
        if (parsed.status >= 100 && parsed.status < 200) continue;
        head = parsed;
        const raw = offset < headerBuf.length ? headerBuf.subarray(offset) : EMPTY;
        headerBuf = EMPTY;
        const noBody = method === 'HEAD' || head.status === 204 || head.status === 304;
        if (noBody) { mode = 'none'; complete = true; return; }
        if (head.headers['transfer-encoding'] !== undefined) {
          if (head.headers['transfer-encoding'].toLowerCase() !== 'chunked') { malformed = true; return; }
          mode = 'chunked';
          decoder = createChunkedDecoder();
          if (raw.length) pushBody(raw);
          return;
        }
        if (head.headers['content-length'] !== undefined) {
          const value = head.headers['content-length'];
          const length = Number(value);
          if (!/^\d+$/.test(value) || !Number.isSafeInteger(length)) { malformed = true; return; }
          mode = 'length';
          expected = length;
          if (expected === 0) { complete = true; return; }
          if (raw.length) pushBody(raw);
          return;
        }
        mode = 'close';
        closeDelimited = true;
        if (raw.length) pushBody(raw);
        return;
      }
    },
    snapshot() {
      if (malformed) return { malformed: true };
      if (!head) return null;
      const body = mode === 'none'
        ? EMPTY
        : mode === 'chunked'
          ? decoder.body()
          : (bodyParts.length === 1 ? bodyParts[0] : Buffer.concat(bodyParts, bodyLen));
      return closeDelimited
        ? { ...head, body, complete, closeDelimited: true }
        : { ...head, body, complete };
    },
  };
}

export function createLanClient({ send, hostMac, address, nowUs, after, emit }) {
  /* address / hostMac：客户端自己的 IPv4 与 MAC；可以是函数（虚拟手机的地址来自 DHCP、MAC 来自关联，挂上时还没有） */
  const addressOf = typeof address === 'function' ? address : () => address;
  const hostMacOf = typeof hostMac === 'function' ? hostMac : () => hostMac;
  const requests = []; const conns = new Map(); let opened = 0;
  const us = () => Math.round(nowUs());

  /* seq 缺省是发送半边的下一个序号（建立前是 SYN 的 ISS） */
  const segment = (c, flags, data, seq = c.tx ? c.tx.nxt() : c.iss) => {
    const src = c.src;
    send(ipv4Frame({ dstMac: c.mac, srcMac: hostMacOf(), src, dst: c.dst, proto: PROTO.TCP, payload: tcpPayload({ src, dst: c.dst, srcPort: c.localPort, dstPort: c.port, seq, ack: c.rcvNxt, flags, data }) }));
  };

  /* 一条请求的结局只定一次：response / refused / reset / timeout / no-station / malformed / incomplete；pending 是运行结束时还没结局 */
  const settle = (c, outcome, response) => {
    const r = c.record;
    if (r.outcome !== 'pending') return;
    r.outcome = outcome; r.doneUs = us();
    if (response && !response.malformed) {
      const limit = c.args.bodyLimit;
      Object.assign(r, { status: response.status, statusText: response.statusText, headers: response.headers, body: response.body.subarray(0, limit).toString('utf8'), bodyBytes: response.body.length, truncated: response.body.length > limit });
    }
    emit('request', { ...r });
  };

  /* 结局之后连接只剩收尾：对方的 FIN 照样确认，不再发数据 */
  const abort = (c, outcome) => { c.state = 'closed'; c.tx?.stop(); settle(c, outcome, c.rx.snapshot()); };

  return {
    /** 一次请求（刺激 / 运行中注入）：目标是 host（缺省 = station.ip）的 port。
     *  station：{ip, mac}（目标的链路地址已知：wifi-ap 后面的固件站点）| {ip, resolve(ip, cb(mac))}（先按 ARP 解析：虚拟手机）| {blocked: 结局}（链路不通，如实记下发不出去的原因）| null（no-station） */
    request(raw, station) {
      const args = { ...HTTP_CLIENT_DEFAULTS, ...raw, method: (raw.method ?? HTTP_CLIENT_DEFAULTS.method).toUpperCase() };
      const host = args.host ?? station?.ip ?? null;
      const record = {
        ...(args.id !== undefined ? { id: args.id } : {}), at: us(), to: host ? `${host}:${args.port}` : null, method: args.method, path: args.path,
        outcome: 'pending', status: null, statusText: null, headers: {}, body: '', bodyBytes: 0, truncated: false, doneUs: null,
      };
      requests.push(record);
      /* 局域网上还没有固件（没关联、没拿到地址），或客户端自己的链路不通（station.blocked）：请求如实发不出去 */
      const blocked = station?.blocked ?? (!host || !(station?.mac || station?.resolve) ? 'no-station' : null);
      if (blocked) {
        record.outcome = blocked; record.doneUs = record.at;
        emit('request', { ...record });
        return;
      }
      const localPort = EPHEMERAL_BASE + (opened++ % (65536 - EPHEMERAL_BASE));
      const c = {
        args, record, localPort, port: args.port, dst: ipBytes(host), src: ipBytes(addressOf()), mac: null,
        out: requestBytes(args, host, args.port), rx: createResponseAccumulator(args.method), iss: 1000 * opened, rcvNxt: 0, tx: null, state: 'resolving',
      };
      conns.set(localPort, c);
      /* 链路地址到手才发 SYN；解析期间到了 timeout 或断电同样有结局 */
      const open = (mac) => {
        if (c.state !== 'resolving' || record.outcome !== 'pending') return;
        const macBuf = Buffer.allocUnsafe(6);
        let mp = 0;
        for (let i = 0; i < 6; i++) {
          const next = mac.indexOf(':', mp);
          macBuf[i] = parseInt(next < 0 ? mac.slice(mp) : mac.slice(mp, next), 16);
          mp = next < 0 ? mac.length : next + 1;
        }
        c.mac = macBuf; c.state = 'syn-sent';
        segment(c, TCP_FLAG.SYN);
      };
      if (station.mac) open(station.mac); else station.resolve(host, open);
      if (args.timeout !== undefined) {
        const ms = typeof args.timeout === 'number' ? args.timeout : parseDuration(args.timeout.trim());
        after(ms * 1000, () => {
          if (record.outcome !== 'pending') return;
          if (c.mac) segment(c, TCP_FLAG.RST | TCP_FLAG.ACK);
          abort(c, 'timeout');
        });
      }
    },

    /** 固件发来的 TCP 段：目的端口是客户端开的临时端口才归这里，返回 true；否则交还虚拟服务器 */
    onSegment(rx, seg, tcpBytes) {
      const c = conns.get(seg.dstPort);
      if (!c || !ipEq(rx.ip.src, c.dst) || seg.srcPort !== c.port || !ipEq(rx.ip.dst, c.src)) return false;
      if (c.state === 'closed' || c.state === 'resolving') return true;
      if (seg.flags & TCP_FLAG.RST) { if (c.state === 'closing') { c.state = 'closed'; c.tx.stop(); } else abort(c, c.state === 'syn-sent' ? 'refused' : 'reset'); return true; }
      if (c.state === 'syn-sent') {
        if ((seg.flags & (TCP_FLAG.SYN | TCP_FLAG.ACK)) !== (TCP_FLAG.SYN | TCP_FLAG.ACK) || seg.ack !== c.iss + 1) return true;
        c.state = 'established'; c.rcvNxt = seg.seq + 1;
        c.tx = createTcpSender({ start: seg.ack, wnd: tcpBytes.readUInt16BE(14), mss: mssOption(tcpBytes) ?? DEFAULT_MSS, after,
          transmit: (flags, seq, data) => { if (c.state !== 'closed') segment(c, flags, data, seq); } });
        segment(c, TCP_FLAG.ACK);
        c.tx.write(c.out);
        return true;
      }
      if (seg.flags & TCP_FLAG.ACK) c.tx.onAck(seg.ack, tcpBytes.readUInt16BE(14));
      /* 按序的数据收下；乱序或重传的只重新确认当前位置 */
      if (seg.data.length && seg.seq === c.rcvNxt) { c.rcvNxt += seg.data.length; c.rx.push(seg.data); }
      const fin = Boolean(seg.flags & TCP_FLAG.FIN) && seg.seq + seg.data.length === c.rcvNxt;
      if (fin) c.rcvNxt += 1;
      if (seg.data.length || fin) segment(c, TCP_FLAG.ACK);
      if (c.state !== 'established') { if (c.tx.done()) { c.state = 'closed'; c.tx.stop(); } return true; }
      c.tx.pump();
      /* 正文齐了（Content-Length / chunked 终止块）或对方关了：结局已定，我们这边也关；头都不成形就被关是 malformed */
      if (fin || c.rx.complete || c.rx.malformed) {
        const res = c.rx.snapshot();
        c.state = 'closing'; c.tx.close();
        settle(c, !res || res.malformed ? 'malformed' : res.complete || res.closeDelimited ? 'response' : 'incomplete', res);
      }
      return true;
    },

    state: () => requests,
    /* 断电：在途的连接作废（对方看到的是无应答），已记下的请求照旧 */
    clear() { for (const c of conns.values()) { if (c.state !== 'closed') abort(c, 'reset'); c.tx?.stop(); } conns.clear(); },
  };
}
