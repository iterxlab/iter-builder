/**
 * [INPUT]: 依赖 ./errors 的 fail。
 * [OUTPUT]: 对外提供 withSignal(ctx, signal) → 带 signal 的上下文、abortError(signal, what) → IterError('ABORTED')、throwIfAborted(signal, what)、
 *           anySignal(signals) → 任一触发即触发的合并信号（undefined 项忽略）。
 * [POS]: core 的取消语义；宿主的 AbortSignal 从 build / upload / prepare / simulate 入口挂到 ctx.signal，下载、解包、等锁都从 ctx 取同一个信号，
 *        不再各自只认自己的超时。取消一律是 IterError ABORTED（details.reason = abort 的字符串 reason），不是网络错误，也不重试。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { EXIT, fail } from './errors.mjs';

/** 调用级取消：给上下文挂上这次调用的 signal（原 ctx 不变，可被并发调用复用）。 */
export const withSignal = (ctx, signal) => (signal && ctx.signal !== signal ? { ...ctx, signal } : ctx);

const reasonOf = (signal) => (typeof signal?.reason === 'string' ? signal.reason : 'stopped');

export const abortError = (signal, what) => fail('ABORTED', `${what} cancelled (${reasonOf(signal)})`, { exit: EXIT.ERROR, details: { reason: reasonOf(signal) } });

export function throwIfAborted(signal, what) {
  if (signal?.aborted) throw abortError(signal, what);
}

/** 合并信号：Node 20.3+ 有 AbortSignal.any，更早的 20.x 手工转发（engines 是 >=20）。 */
export function anySignal(signals) {
  const list = signals.filter(Boolean);
  if (list.length === 1) return list[0];
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(list);
  const ac = new AbortController();
  for (const s of list) {
    if (s.aborted) { ac.abort(s.reason); break; }
    s.addEventListener('abort', () => ac.abort(s.reason), { once: true });
  }
  return ac.signal;
}
