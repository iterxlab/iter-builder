/**
 * [INPUT]: 虚拟局域网 TCP 收到的 HTTP/1.1 请求与电路声明的路由。
 * [OUTPUT]: 请求头、正文分帧、路由校验及最终应答。正文观测由路由显式开启。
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

/* Transfer coding is shared with the virtual HTTP client. A body is complete only after the trailer section. */
export function decodeChunkedBody(raw) {
  const parts = []; let at = 0;
  for (;;) {
    const eol = raw.indexOf('\r\n', at);
    if (eol < 0) break;
    const token = raw.toString('latin1', at, eol).split(';')[0].trim();
    const size = Number.parseInt(token, 16);
    if (!/^[0-9a-f]+$/i.test(token) || !Number.isSafeInteger(size)) return { malformed: true };
    at = eol + 2;
    if (size === 0) return { body: Buffer.concat(parts), done: raw.toString('latin1', at, at + 2) === '\r\n' || raw.indexOf(HEADER_END, at) >= 0 };
    if (size > raw.length - at - 2) break;
    if (raw.toString('latin1', at + size, at + size + 2) !== '\r\n') return { malformed: true };
    parts.push(raw.subarray(at, at + size));
    at += size + 2;
  }
  return { body: Buffer.concat(parts), done: false };
}

export function httpRequestHead(bytes) {
  const end = bytes.indexOf(HEADER_END);
  if ((end < 0 ? bytes.length : end) > MAX_HEADER) return { status: 431 };
  if (end < 0) return null;
  const [line, ...fields] = bytes.toString('latin1', 0, end).split('\r\n');
  const match = REQUEST_LINE.exec(line);
  if (!match || !TOKEN.test(match[1])) return { status: 400 };
  const [, method, path] = match;
  const request = { method, path, bodyAt: end + 4 };
  const headers = new Map();
  for (const field of fields) {
    const colon = field.indexOf(':');
    const name = field.slice(0, colon).toLowerCase();
    const fieldValue = field.slice(colon + 1);
    if (colon <= 0 || !TOKEN.test(name) || BAD_HEADER_VALUE.test(fieldValue)) return { ...request, status: 400 };
    const value = fieldValue.replace(/^[ \t]+|[ \t]+$/g, '');
    headers.set(name, headers.has(name) ? `${headers.get(name)}, ${value}` : value);
  }
  const coding = headers.get('transfer-encoding')?.toLowerCase();
  const lengthText = headers.get('content-length');
  if (coding !== undefined && lengthText !== undefined) return { ...request, status: 400 };
  if (coding !== undefined && coding !== 'chunked') return { ...request, status: 501 };
  const length = lengthText === undefined ? 0 : Number(lengthText);
  if (lengthText !== undefined && !/^\d+$/.test(lengthText)) return { ...request, status: 400 };
  if (length > MAX_BODY) return { ...request, status: 413 };
  const expectation = headers.get('expect')?.toLowerCase();
  if (expectation !== undefined && expectation !== '100-continue') return { ...request, status: 417 };
  return { ...request, chunked: coding === 'chunked', length, continue: expectation === '100-continue' && match[0].endsWith('HTTP/1.1') };
}

export function createHttpRequestBody(request) {
  if (request.status) return () => ({ status: request.status });
  if (request.chunked) {
    let raw = EMPTY;
    return (fragment) => {
      if (raw.length + fragment.length > MAX_BODY) return { status: 413 };
      raw = Buffer.concat([raw, fragment]);
      const result = decodeChunkedBody(raw);
      if (result.malformed) return { status: 400 };
      return result.done ? { body: result.body } : null;
    };
  }
  const parts = [];
  let remaining = request.length;
  return (fragment) => {
    const part = fragment.subarray(0, remaining);
    if (part.length) parts.push(part);
    remaining -= part.length;
    return remaining === 0 ? { body: Buffer.concat(parts, request.length) } : null;
  };
}

export function httpResponse(routes, request, { status: error, body: requestBody = EMPTY }) {
  const { method, path } = request;
  const keys = [`${method} ${path}`, ...(method === 'HEAD' ? [`GET ${path}`] : []), path];
  const key = !error && keys.find((name) => Object.hasOwn(routes, name));
  const configured = key ? routes[key] : undefined;
  const route = configured && typeof configured === 'object' ? configured : { body: key ? String(configured ?? 'not found') : undefined };
  const status = error ?? route.status ?? (key ? 200 : 404);
  const text = Buffer.from(route.body ?? (key ? '' : status === 404 ? 'not found' : STATUS_CODES[status] ?? ''));
  const noBody = status === 204 || status === 205 || status === 304;
  const fields = { ...route.headers, ...(status === 204 || status === 304 ? {} : { 'Content-Length': noBody ? 0 : text.length }), Connection: 'close' };
  const lines = Object.entries(fields).map(([name, value]) => `${name}: ${value}`);
  const head = Buffer.from(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ''}\r\n${lines.join('\r\n')}\r\n\r\n`, 'latin1');
  const requestData = route.captureBody ? { body: requestBody.subarray(0, CAPTURE_LIMIT).toString('utf8'), bodyBytes: requestBody.length, truncated: requestBody.length > CAPTURE_LIMIT } : {};
  return { entry: { method, path, status, ...requestData }, bytes: noBody || method === 'HEAD' ? head : Buffer.concat([head, text]) };
}
