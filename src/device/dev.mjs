/**
 * [INPUT]: 依赖 build/index 的 build，./upload 的 uploadSketch，./monitor 的 openMonitor，sim/index 的 simulate，node:fs 的 watch。
 * [OUTPUT]: 对外提供 devLoop(ctx, {sketch, fqbn, port?, sim?, virtual?, baud?, duration?, signal?, onOutput?}) → {cycles}。
 * [POS]: device 的开发循环；“改代码 → 增量编译 → 烧录 + 串口 / 仿真”一条命令持续进行：
 *        保存即重来（防抖 200ms，进行中的编译、串口、仿真经同一个 signal 中止），外部 signal 退出（CLI 的 Ctrl+C）；
 *        串口与仿真输出经 onOutput 实时交给调用方，库不碰宿主进程。
 *        增量编译 + 链接戳 + 进程内 esptool 让一轮在秒级以内，这是这个循环成立的前提。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { watch } from 'node:fs';
import path from 'node:path';
import { build } from '../build/index.mjs';
import { simulate } from '../sim/index.mjs';
import { openMonitor } from './monitor.mjs';
import { uploadSketch } from './upload.mjs';

const DEBOUNCE_MS = 200;
const ignored = (f) => !f || f.split(/[\\/]/).some((p) => p.startsWith('.')) || /iterb\.lock\.json$|~$/.test(f);

/* 文件变化与外部结束合成一个事件源：next() 等下一次变化，stop 后永远立即返回 */
function changes(dir, onChange) {
  let wake = null; let timer = null; let stopped = false; let pending = false;
  const fire = () => { pending = true; onChange(); wake?.(); };
  const watcher = watch(dir, { recursive: true }, (_, f) => {
    if (ignored(f)) return;
    clearTimeout(timer); timer = setTimeout(fire, DEBOUNCE_MS);
  });
  return {
    get stopped() { return stopped; },
    next: () => (pending || stopped ? Promise.resolve() : new Promise((r) => { wake = r; })).then(() => { pending = false; wake = null; }),
    stop: () => { stopped = true; clearTimeout(timer); watcher.close(); wake?.(); },
  };
}

/* 一轮：有端口 → 烧录（含增量编译）+ 串口直到下一次变化；--sim → 仿真；否则只编译 */
async function cycle(ctx, req, signal) {
  const t0 = Date.now();
  if (req.port || req.virtual) {
    const r = await uploadSketch(ctx, { sketch: req.sketch, fqbn: req.fqbn, port: req.port, virtual: req.virtual });
    ctx.log.step(`uploaded in ${Date.now() - t0} ms${r.virtual ? ` (virtual ${r.virtual.identical ? 'verified' : 'MISMATCH'})` : ''}`);
    if (req.port) await openMonitor(ctx, { port: r.port ?? req.port, baud: req.baud ?? 115200, signal, onData: req.onOutput });
    return;
  }
  if (req.sim) {
    const r = await simulate(ctx, { sketch: req.sketch, fqbn: req.fqbn, duration: req.duration ?? '10s', signal, onSerial: req.onOutput });
    ctx.log.step(`${r.engine}: ${r.simulatedMs} ms simulated (${r.stoppedBy}), round trip ${Date.now() - t0} ms`);
    return;
  }
  const r = await build(ctx, { sketch: req.sketch, fqbn: req.fqbn, signal });
  ctx.log.step(`built in ${r.timings.total} ms${r.compiled.linkSkipped ? ' (up to date)' : ''}, ${r.size?.program ?? '?'} bytes`);
}

const brief = (e) => [`✗ ${e.code ?? 'ERROR'}: ${e.message}`, (e.details?.stderr || e.details?.stdout || '').trim(), e.details?.logPath ? `full output: ${e.details.logPath}` : '', e.fix ? `fix: ${e.fix}` : ''].filter(Boolean).join('\n');

export async function devLoop(ctx, req) {
  const sketch = path.resolve(req.sketch);
  let current = null; let cycles = 0;
  const src = changes(sketch, () => current?.abort());
  const onStop = () => { src.stop(); current?.abort(); };
  if (req.signal?.aborted) onStop(); else req.signal?.addEventListener('abort', onStop, { once: true });
  ctx.log.step(`dev ${path.basename(sketch)} on ${req.fqbn}: ${req.port ? `flash ${req.port} + monitor` : req.sim ? 'simulate' : req.virtual ? 'virtual flash' : 'build'} on every save until stopped`);
  try {
    while (!src.stopped) {
      current = new AbortController(); cycles++;
      try { await cycle(ctx, { ...req, sketch }, current.signal); } catch (e) { if (!current.signal.aborted) ctx.log.info(brief(e)); }
      if (src.stopped) break;
      ctx.log.step('watching for changes…');
      await src.next();
    }
  } finally { req.signal?.removeEventListener('abort', onStop); src.stop(); }
  return { cycles };
}
