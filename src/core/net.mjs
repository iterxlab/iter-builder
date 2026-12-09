/**
 * [INPUT]: 依赖 ./abort 的 abortError、anySignal、throwIfAborted。
 * [OUTPUT]: 对外提供 isRetryableHttpStatus(status)、retryBaseMs(env)、positiveMs(raw, fallback)、sleepAbortable(ms, signal)、
 *           formatFetchError(err, label, callerSignal)、raceAbort(promise, signal)、createStallController(callerSignal, {stallMs, hardMs})、
 *           readResponseBytes(res, {ctrl, onProgress})。
 * [POS]: core 的网络重试与超时诊断原语；被 store/libraries、store/indexes、store/download 共用，
 *        统一 HTTP 可重试状态判定（408/429/5xx）、可取消短退避、流式空闲超时控制，并把底层内部超时 / Electron ABORT_ERR 翻译为人读原因，绝不裸透传。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { abortError, anySignal, throwIfAborted } from './abort.mjs';

const DEFAULT_RETRY_BASE_MS = 250;
const TIMEOUT_CODES = new Set([
  'ABORT_ERR',
  'ETIMEDOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
]);

/* ------------------------------------------------------------------ *
 *  可重试状态与退避参数
 * ------------------------------------------------------------------ */
export function isRetryableHttpStatus(status) {
  return status === 408 || status === 429 || (status >= 500 && status <= 599);
}

export function retryBaseMs(env = process.env) {
  const raw = env?.ITERB_RETRY_BASE_MS;
  if (raw === undefined || raw === '') return DEFAULT_RETRY_BASE_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_RETRY_BASE_MS;
}

export function positiveMs(raw, fallback) {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** 可被 signal 立即打断的短暂退避等待；signal 已取消或等待期间取消统一抛 IterError('ABORTED')。 */
export function sleepAbortable(ms, signal) {
  throwIfAborted(signal, 'retry wait');
  if (!(ms > 0)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal, 'retry wait'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/* ------------------------------------------------------------------ *
 *  错误诊断：调用方未取消时，内部超时与 Electron ABORT_ERR 统一翻译为 timed out
 * ------------------------------------------------------------------ */
function isAbortOrTimeout(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.stallTimeout) return true;
  if (err.name === 'TimeoutError' || err.name === 'AbortError') return true;
  if (TIMEOUT_CODES.has(err.code)) return true;
  const msg = String(err.message ?? '');
  return /\bThe operation was aborted\b/i.test(msg) || /\btimed out\b/i.test(msg);
}

export function formatFetchError(err, label, callerSignal) {
  if (!callerSignal?.aborted && (isAbortOrTimeout(err) || isAbortOrTimeout(err?.cause))) {
    const detail = (err?.stallTimeout || err?.cause?.stallTimeout) ? 'timed out (no data received)' : 'timed out';
    return label ? `${label} ${detail}` : detail;
  }
  const msg = err instanceof Error ? err.message : (typeof err?.message === 'string' ? err.message : String(err ?? ''));
  if (msg === 'fetch failed' && err?.cause) {
    const causeMsg = err.cause.code || err.cause.message;
    if (causeMsg) return `fetch failed (${causeMsg})`;
  }
  if (msg) return msg;
  return typeof err?.code === 'string' && err.code ? err.code : 'network error';
}

/* ------------------------------------------------------------------ *
 *  空闲（stall）超时 + 硬上限 + 流式响应读取
 * ------------------------------------------------------------------ */
function abortReason(signal) {
  return signal.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR' });
}

export function raceAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch?.(() => {});
    return Promise.reject(abortReason(signal));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortReason(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => { signal.removeEventListener('abort', onAbort); resolve(v); },
      (e) => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

export function createStallController(callerSignal, { stallMs, hardMs }) {
  const ac = new AbortController();
  const signal = anySignal([callerSignal, ac.signal]);
  let stallTimer = null;
  let hardTimer = null;
  let disposed = false;

  const abortWith = (message, stallTimeout) => {
    if (disposed || ac.signal.aborted) return;
    const err = new Error(message);
    err.name = 'TimeoutError';
    if (stallTimeout) err.stallTimeout = true;
    ac.abort(err);
  };

  if (hardMs > 0) hardTimer = setTimeout(() => abortWith('timed out', false), hardMs);

  const touch = () => {
    if (disposed) return;
    if (stallTimer) clearTimeout(stallTimer);
    if (stallMs > 0) stallTimer = setTimeout(() => abortWith('timed out (no data received)', true), stallMs);
  };

  const dispose = () => {
    disposed = true;
    if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
    if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
  };

  touch();
  return { signal, touch, dispose };
}

export async function readResponseBytes(res, { ctrl, onProgress } = {}) {
  const signal = ctrl?.signal;
  const totalHeader = Number(res.headers?.get?.('content-length') || 0);
  const total = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : undefined;
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0;
    const onAbort = () => { reader.cancel(signal?.reason).catch(() => {}); };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      while (true) {
        const { done, value } = await raceAbort(reader.read(), signal);
        if (done) break;
        ctrl?.touch?.();
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        chunks.push(buf);
        got += buf.length;
        onProgress?.(got, total);
      }
      return Buffer.concat(chunks, got);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      try { reader.releaseLock(); } catch { /* 已被 cancel/释放 */ }
    }
  }
  const buf = Buffer.from(await raceAbort(res.arrayBuffer(), signal));
  ctrl?.touch?.();
  onProgress?.(buf.length, total ?? buf.length);
  return buf;
}
