/**
 * [INPUT]: 虚拟局域网 TCP 收到的 HTTP/1.1 请求与电路声明的路由。
 * [OUTPUT]: 请求头、正文分帧（含共享增量 chunked 解码器 createChunkedDecoder）、路由校验及最终应答。正文观测由路由显式开启。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { STATUS_CODES } from 'node:http';

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const REQUEST_LINE = /^(\S+) (\S+) HTTP\/1\.[01]$/;
const BAD_HEADER_VALUE = /[\x00-\x08\x0a-\x1f\x7f]/;
const HEADER_END = '\r\n\r\n';
const MAX_HEADER = 64 * 1024;
const MAX_BODY = 1024 * 1024;
const CAPTURE_LIMIT = 4096;
const EMPTY = Buffer.alloc(0);

export function httpRoutesProblem(routes) {
  if (!routes || typeof routes !== 'object' || Array.isArray(routes)) return 'must be a map of request paths to responses';
  for (const [key, route] of Object.entries(routes)) {
    const [first, path, extra] = key.split(' ');
    if (extra !== undefined || (path === undefined ? !first.startsWith('/') : !TOKEN.test(first) || !path.startsWith('/')) || /\s/.test(path ?? first)) return `invalid route ${JSON.stringify(key)}`;
    if (!route || typeof route !== 'object') continue; // legacy path-to-body shorthand
    if (Array.isArray(route)) return `${key}: expected a response object`;
    const unknown = Object.keys(route).find((name) => !['status', 'headers', 'body', 'captureBody'].includes(name));
    if (unknown !== undefined) return `${key}: unknown response field ${JSON.stringify(unknown)}`;
    if (route.status !== undefined && !(Number.isInteger(route.status) && route.status >= 200 && route.status <= 599)) return `${key}: status must be an integer from 200 to 599`;
    if (route.body !== undefined && typeof route.body !== 'string') return `${key}: body must be a string`;
    if (route.captureBody !== undefined && typeof route.captureBody !== 'boolean') return `${key}: captureBody must be a boolean`;
    if (route.headers === undefined) continue;
    if (!route.headers || typeof route.headers !== 'object' || Array.isArray(route.headers)) return `${key}: headers must be a map`;
    for (const [name, value] of Object.entries(route.headers)) {
      if (!TOKEN.test(name) || typeof value !== 'string' || BAD_HEADER_VALUE.test(value) || /[^\u0000-\u00ff]/.test(value)) return `${key}: invalid response header ${JSON.stringify(name)}`;
      if (['content-length', 'transfer-encoding', 'connection', 'upgrade'].includes(name.toLowerCase())) return `${key}: ${name} is managed by the virtual host`;
    }
  }
  return null;
}

/* 从字节区间 [start, end) 解析十六进制块长（支持 ;extension 与首尾空白），非法返回 -1 */
function parseChunkSize(buf, start, end) {
  let limit = start;
  while (limit < end && buf[limit] !== 59 /* ';' */) limit++;
  let s = start;
  while (s < limit && (buf[s] === 32 || buf[s] === 9 || buf[s] === 13)) s++;
  let e = limit;
  while (e > s && (buf[e - 1] === 32 || buf[e - 1] === 9 || buf[e - 1] === 13)) e--;
  if (s >= e) return -1;
  let size = 0;
  for (let i = s; i < e; i++) {
    const c = buf[i];
    let d;
    if (c >= 48 && c <= 57) d = c - 48;
    else if (c >= 65 && c <= 70) d = c - 55;
    else if (c >= 97 && c <= 102) d = c - 87;
    else return -1;
    size = size * 16 + d;
    if (!Number.isSafeInteger(size)) return -1;
  }
  return size;
}

/* Transfer coding is shared with the virtual HTTP client. A body is complete only after the trailer section. */
export function decodeChunkedBody(raw) {
  const parts = []; let bodyLen = 0; let at = 0;
  for (;;) {
    const eol = raw.indexOf('\r\n', at);
    if (eol < 0) break;
    const size = parseChunkSize(raw, at, eol);
    if (size < 0) return { malformed: true };
    at = eol + 2;
    if (size === 0) {
      const done = (at + 2 <= raw.length && raw[at] === 13 && raw[at + 1] === 10) || raw.indexOf(HEADER_END, at) >= 0;
      return { body: Buffer.concat(parts, bodyLen), done };
    }
    if (size > raw.length - at - 2) break;
    if (raw[at + size] !== 13 || raw[at + size + 1] !== 10) return { malformed: true };
    parts.push(raw.subarray(at, at + size));
    bodyLen += size;
    at += size + 2;
  }
  return { body: Buffer.concat(parts, bodyLen), done: false };
}

export function httpRequestHead(bytes) {
  const end = bytes.indexOf(HEADER_END);
  if ((end < 0 ? bytes.length : end) > MAX_HEADER) return { status: 431 };
  if (end < 0) return null;
  const raw = bytes.toString('latin1', 0, end);
  let lineEnd = raw.indexOf('\r\n');
  const line = lineEnd < 0 ? raw : raw.slice(0, lineEnd);
  const match = REQUEST_LINE.exec(line);
  if (!match || !TOKEN.test(match[1])) return { status: 400 };
  const method = match[1];
  const path = match[2];
  const bodyAt = end + 4;
  const headers = new Map();
  let pos = lineEnd < 0 ? raw.length : lineEnd + 2;
  while (pos < raw.length) {
    let next = raw.indexOf('\r\n', pos);
    if (next < 0) next = raw.length;
    const colon = raw.indexOf(':', pos);
    if (colon <= pos || colon >= next) return { method, path, bodyAt, status: 400 };
    const name = raw.slice(pos, colon).toLowerCase();
    const fieldValue = raw.slice(colon + 1, next);
    if (!TOKEN.test(name) || BAD_HEADER_VALUE.test(fieldValue)) return { method, path, bodyAt, status: 400 };
    let vs = 0; let ve = fieldValue.length;
    while (vs < ve && (fieldValue.charCodeAt(vs) === 32 || fieldValue.charCodeAt(vs) === 9)) vs++;
    while (ve > vs && (fieldValue.charCodeAt(ve - 1) === 32 || fieldValue.charCodeAt(ve - 1) === 9)) ve--;
    const value = vs === 0 && ve === fieldValue.length ? fieldValue : fieldValue.slice(vs, ve);
    const prev = headers.get(name);
    headers.set(name, prev !== undefined ? `${prev}, ${value}` : value);
    pos = next + 2;
  }
  const coding = headers.get('transfer-encoding')?.toLowerCase();
  const lengthText = headers.get('content-length');
  if (coding !== undefined && lengthText !== undefined) return { method, path, bodyAt, status: 400 };
  if (coding !== undefined && coding !== 'chunked') return { method, path, bodyAt, status: 501 };
  const length = lengthText === undefined ? 0 : Number(lengthText);
  if (lengthText !== undefined && !/^\d+$/.test(lengthText)) return { method, path, bodyAt, status: 400 };
  if (length > MAX_BODY) return { method, path, bodyAt, status: 413 };
  const expectation = headers.get('expect')?.toLowerCase();
  if (expectation !== undefined && expectation !== '100-continue') return { method, path, bodyAt, status: 417 };
  return { method, path, bodyAt, chunked: coding === 'chunked', length, continue: expectation === '100-continue' && match[0].endsWith('HTTP/1.1') };
}

/* 增量 O(N) 分块解码器：服务端（限长 MAX_BODY）与虚拟客户端共用，只保留未消费尾段，避免每片到达整包拼接重解 */
export function createChunkedDecoder({ maxBytes = Infinity } = {}) {
  const parts = [];
  let bodyLen = 0;
  let rawTotal = 0;
  let pending = EMPTY;
  let inTrailer = false;
  let done = false;
  let malformed = false;
  let overflow = false;

  return {
    push(fragment) {
      if (done || malformed || overflow) return { done, malformed, overflow };
      if (fragment.length) {
        rawTotal += fragment.length;
        if (rawTotal > maxBytes) { overflow = true; return { done: false, malformed: false, overflow: true }; }
        pending = pending.length === 0 ? fragment : Buffer.concat([pending, fragment]);
      }
      let at = 0;
      if (!inTrailer) {
        for (;;) {
          const eol = pending.indexOf('\r\n', at);
          if (eol < 0) break;
          const size = parseChunkSize(pending, at, eol);
          if (size < 0) { malformed = true; return { done: false, malformed: true, overflow: false }; }
          const dataStart = eol + 2;
          if (size === 0) {
            at = dataStart;
            inTrailer = true;
            break;
          }
          if (size > pending.length - dataStart - 2) break;
          if (pending[dataStart + size] !== 13 || pending[dataStart + size + 1] !== 10) {
            malformed = true;
            return { done: false, malformed: true, overflow: false };
          }
          parts.push(pending.subarray(dataStart, dataStart + size));
          bodyLen += size;
          at = dataStart + size + 2;
        }
      }
      if (at > 0) pending = at === pending.length ? EMPTY : pending.subarray(at);
      if (inTrailer) {
        if ((pending.length >= 2 && pending[0] === 13 && pending[1] === 10) || pending.indexOf(HEADER_END) >= 0) {
          done = true;
          pending = EMPTY;
        }
      }
      return { done, malformed, overflow };
    },
    body: () => (parts.length === 1 ? parts[0] : Buffer.concat(parts, bodyLen)),
  };
}

export function createHttpRequestBody(request) {
  if (request.status) return () => ({ status: request.status });
  if (request.chunked) {
    const decoder = createChunkedDecoder({ maxBytes: MAX_BODY });
    return (fragment) => {
      const state = decoder.push(fragment);
      if (state.overflow) return { status: 413 };
      if (state.malformed) return { status: 400 };
      return state.done ? { body: decoder.body() } : null;
    };
  }
  const parts = [];
  let remaining = request.length;
  return (fragment) => {
    const part = fragment.subarray(0, remaining);
    if (part.length) parts.push(part);
    remaining -= part.length;
    return remaining === 0 ? { body: parts.length === 1 ? parts[0] : Buffer.concat(parts, request.length) } : null;
  };
}

export function httpResponse(routes, request, { status: error, body: requestBody = EMPTY }) {
  const { method, path } = request;
  let key = null;
  if (!error) {
    const methodKey = `${method} ${path}`;
    if (Object.hasOwn(routes, methodKey)) key = methodKey;
    else if (method === 'HEAD' && Object.hasOwn(routes, `GET ${path}`)) key = `GET ${path}`;
    else if (Object.hasOwn(routes, path)) key = path;
  }
  const configured = key ? routes[key] : undefined;
  const isObj = configured && typeof configured === 'object';
  const status = error ?? (isObj ? configured.status : undefined) ?? (key ? 200 : 404);
  const bodyStr = isObj
    ? (configured.body ?? (key ? '' : status === 404 ? 'not found' : STATUS_CODES[status] ?? ''))
    : (key ? String(configured ?? 'not found') : (status === 404 ? 'not found' : STATUS_CODES[status] ?? ''));
  const bodyLen = Buffer.byteLength(bodyStr, 'utf8');
  const noBody = status === 204 || status === 205 || status === 304;
  let headStr = `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ''}\r\n`;
  if (isObj && configured.headers) {
    const hdrs = configured.headers;
    for (const name of Object.keys(hdrs)) headStr += `${name}: ${hdrs[name]}\r\n`;
  }
  if (status !== 204 && status !== 304) headStr += `Content-Length: ${noBody ? 0 : bodyLen}\r\n`;
  headStr += 'Connection: close\r\n\r\n';
  const headLen = headStr.length;
  const sendBody = !(noBody || method === 'HEAD') && bodyLen > 0;
  const bytes = Buffer.allocUnsafe(headLen + (sendBody ? bodyLen : 0));
  bytes.write(headStr, 0, headLen, 'latin1');
  if (sendBody) bytes.write(bodyStr, headLen, bodyLen, 'utf8');
  const entry = isObj && configured.captureBody
    ? { method, path, status, body: requestBody.subarray(0, CAPTURE_LIMIT).toString('utf8'), bodyBytes: requestBody.length, truncated: requestBody.length > CAPTURE_LIMIT }
    : { method, path, status };
  return { entry, bytes };
}
