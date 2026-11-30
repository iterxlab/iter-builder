/**
 * [INPUT]: 依赖 node:perf_hooks 的 performance（默认时钟）；log 为 core/log 的完整日志接口（phase / units / discovery）。
 * [OUTPUT]: 对外提供 UNITS_INTERVAL_MS、NO_UNITS（不报告的单元进度，compileUnits 的缺省）、NO_DISCOVERY（不报告的发现进度，discoverLibraries 的缺省）、
 *           buildProgress(log, {variant, sketch, fqbn, intervalMs?, now?, timers?}) → {phase(name, label?), units(phase, total) → tracker, discovery() → finder}；
 *           tracker = {owner, begin(name), wait(name, leaderOwner?), end(name, outcome: 'compiled'|'restored'|'shared'|'upToDate'), finish()}；
 *           finder = {queued(n), begin(name), end(name, origin: 'cache'|'shared'|'run'), compiled(), finish()}。
 * [POS]: build 的进度出口。一次构建一个实例：phase 事件在进入阶段时立即发出；units / discovery 事件同一构建合计每 intervalMs 至多一个
 *        （窗口里被压下的变化在窗口结束时补发最新值，不会停在过时的计数上），finish 必发最终计数并取消待补发。
 *        units 的 shared = 等同一进程里并行的构建（设备版 / 仿真版）编完同一单元后复制的，不算 restored（restored 只是缓存里本来就有的）；
 *        waiting / waitingFor = 此刻正在等并行构建的单元数与被等的构建 variant（去重排序），等完（shared）或改为自己编（begin）即移出。
 *        discovery：发现阶段逐文件的进度——done = 结论已定的源文件数，total = 目前已入队的源文件数（导入新库时增长），
 *        cached / shared / probed = 这些文件的结论全部来自发现缓存 / 有一步等了并行构建的同一预处理 / 有一步由本构建自己跑了预处理或编译，
 *        compiled = 发现期间已真正编译好的库源文件数（两遍合一遍，见 build/early），current = 主循环正在等结论的源文件名。
 *        事件只带 variant / sketch 名 / fqbn 区分并行的构建，不带任何路径。时钟与定时器可注入，供单测用假时钟。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { performance } from 'node:perf_hooks';

export const UNITS_INTERVAL_MS = 500;

/** 不报告：调用方没给单元进度（如单测直接调用 compileUnits）时的缺省。 */
export const NO_UNITS = Object.freeze({ owner: undefined, begin() {}, wait() {}, end() {}, finish() {} });

/** 不报告：调用方没给发现进度（如单测直接调用 discoverLibraries）时的缺省。 */
export const NO_DISCOVERY = Object.freeze({ queued() {}, begin() {}, end() {}, compiled() {}, finish() {} });

export function buildProgress(log, {
  variant, sketch, fqbn, intervalMs = UNITS_INTERVAL_MS, now = () => performance.now(),
  timers = { setTimeout, clearTimeout },
} = {}) {
  const tag = { scope: 'build', variant, sketch, fqbn };
  let lastAt = -Infinity; // 本构建上一次 units / discovery 事件的时刻（跨阶段共用一个窗口）
  let trailing = null; // 待补发的定时器
  let pending = null; // 待补发的快照来源

  const send = (snapshot) => { lastAt = now(); const { type, ...e } = snapshot(); log[type]({ ...tag, ...e }); };
  const cancelTrailing = () => { if (trailing) { timers.clearTimeout(trailing); trailing = null; pending = null; } };
  const throttled = (snapshot) => {
    const wait = lastAt + intervalMs - now();
    if (wait <= 0) { cancelTrailing(); send(snapshot); return; }
    pending = snapshot;
    if (trailing) return;
    trailing = timers.setTimeout(() => { const s = pending; trailing = null; pending = null; if (s) send(s); }, wait);
    trailing.unref?.();
  };
  /* 收尾：必发最终计数；待补发的若是本跟踪器的快照就不再补发（已被最终计数取代） */
  const final = (snapshot) => { if (pending === snapshot) cancelTrailing(); send(snapshot); };

  return {
    phase(phase, label) {
      log.phase({ ...tag, phase, ...(label ? { label } : {}) });
    },
    units(phase, total) {
      let compiled = 0; let restored = 0; let shared = 0; let upToDate = 0; let finished = false;
      const active = []; // 正在编译的单元短名，按开始顺序；current 取最近开始、仍在编的那个
      const waiting = []; // [短名, 被等的构建 variant]：正在等并行构建编同一单元
      const unwait = (name) => { const i = waiting.findIndex(([n]) => n === name); if (i >= 0) waiting.splice(i, 1); };
      const snapshot = () => ({
        type: 'units', phase, done: compiled + restored + shared + upToDate, total, compiled, restored, shared, upToDate,
        waiting: waiting.length, waitingFor: [...new Set(waiting.map(([, o]) => o).filter(Boolean))].sort(), current: active.at(-1) ?? null,
      });
      throttled(snapshot);
      return {
        owner: variant,
        begin(name) {
          if (finished) return;
          unwait(name);
          active.push(name);
          throttled(snapshot);
        },
        wait(name, leader) {
          if (finished) return;
          waiting.push([name, leader]);
          throttled(snapshot);
        },
        end(name, outcome) {
          if (finished) return;
          const i = active.lastIndexOf(name);
          if (i >= 0) active.splice(i, 1);
          unwait(name);
          if (outcome === 'compiled') compiled++; else if (outcome === 'restored') restored++; else if (outcome === 'shared') shared++; else upToDate++;
          throttled(snapshot);
        },
        finish() {
          if (finished) return;
          finished = true;
          active.length = 0; waiting.length = 0;
          final(snapshot);
        },
      };
    },
    discovery() {
      let total = 0; let cached = 0; let shared = 0; let probed = 0; let compiled = 0; let finished = false;
      const active = [];
      const snapshot = () => ({
        type: 'discovery', phase: 'discover', done: cached + shared + probed, total, cached, shared, probed, compiled, current: active.at(-1) ?? null,
      });
      return {
        queued(n) { if (finished || !n) return; total += n; throttled(snapshot); },
        begin(name) { if (finished) return; active.push(name); throttled(snapshot); },
        end(name, origin) {
          if (finished) return;
          const i = active.lastIndexOf(name);
          if (i >= 0) active.splice(i, 1);
          if (origin === 'cache') cached++; else if (origin === 'shared') shared++; else probed++;
          throttled(snapshot);
        },
        compiled() { if (finished) return; compiled++; throttled(snapshot); },
        finish() {
          if (finished) return;
          finished = true;
          active.length = 0;
          final(snapshot);
        },
      };
    },
  };
}
