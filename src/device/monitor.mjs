/**
 * [INPUT]: 依赖 ./pluggable 的 ensureBuiltinTool/PluggableClient，core/proc 的 longTimeout，node:net。
 * [OUTPUT]: 对外提供 openMonitor(ctx, {port, baud, timeout, until, signal, onData, input}) → {port, baud, output, matched, reason}、parseDuration。
 * [POS]: device 的串口监视层；官方 serial-monitor 经本机 TCP 回传数据，支持有界读取（--until 正则 / --timeout），
 *        数据经 onData 实时交给调用方、input（可读流）转发到端口，结束时返回完整输出；
 *        库不碰宿主进程：Ctrl+C、屏幕回显与键盘输入都由调用方接（CLI 把 Ctrl+C 变成 abort('interrupt')）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import net from 'node:net';
import { fail, EXIT } from '../core/errors.mjs';
import { longTimeout } from '../core/proc.mjs';
import { ensureBuiltinTool, PluggableClient } from './pluggable.mjs';

/** "10s" / "500ms" / "2m" / 纯数字（秒）→ 毫秒。 */
export function parseDuration(v, fallbackMs) {
  if (v === undefined || v === true) return fallbackMs;
  const m = /^(\d+(?:\.\d+)?)(ms|s|m)?$/.exec(String(v).trim());
  if (!m) throw fail('USAGE', `invalid duration "${v}" (e.g. 500ms, 10s, 2m)`, { exit: EXIT.USAGE });
  return Math.round(Number(m[1]) * { ms: 1, s: 1000, m: 60_000 }[m[2] ?? 's']);
}

function listen() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

/* 默认时长：有 signal 或接了输入流（人在终端前）就一直开着，否则有界 10 s，避免无人值守时永不返回 */
export async function openMonitor(ctx, { port, baud = 115200, timeout, until, signal, onData, input }) {
  const limitMs = parseDuration(timeout, signal ? 0 : until || !input ? 10_000 : 0);
  const re = until ? new RegExp(until, 'm') : null; // 串口是行文本：^ $ 按行匹配
  const client = new PluggableClient(await ensureBuiltinTool(ctx, 'serial-monitor'));
  const server = await listen();
  let output = ''; let reason = 'timeout';
  try {
    await client.call('HELLO 1 "iterb"', 'hello');
    await client.call(`CONFIGURE baudrate ${baud}`, 'configure');
    const conn = new Promise((resolve) => server.once('connection', resolve));
    await client.call(`OPEN 127.0.0.1:${server.address().port} ${port}`, 'open');
    const sock = await conn;
    const forward = (d) => sock.write(d);
    ctx.log.step(`monitor ${port} @ ${baud}${limitMs ? ` for ${limitMs} ms` : ' until stopped'}`);
    await new Promise((resolve) => {
      const done = (why) => { reason = why; resolve(); };
      const stopTimer = limitMs ? longTimeout(() => done('timeout'), limitMs) : null;
      sock.setEncoding('utf8').on('data', (s) => {
        output += s;
        onData?.(s);
        if (re?.test(output)) { stopTimer?.(); done('matched'); }
      });
      sock.on('close', () => { stopTimer?.(); done('closed'); });
      const onAbort = () => { stopTimer?.(); done(signal.reason === 'interrupt' ? 'interrupted' : 'stopped'); };
      if (signal?.aborted) onAbort(); else signal?.addEventListener('abort', onAbort, { once: true });
      input?.on('data', forward);
    });
    input?.off('data', forward);
    sock.destroy();
  } finally { client.close(); server.close(); }
  return { port, baud: Number(baud), output, matched: reason === 'matched', reason };
}
