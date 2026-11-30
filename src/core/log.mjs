/**
 * [INPUT]: 依赖 process.stderr。
 * [OUTPUT]: 对外提供 LOGGER_METHODS、createLogger({quiet, verbose}) → {info, step, verbose, progress, plan, phase, units, discovery, simtime, done}、silentLogger、
 *           eventLogger(onEvent, {verbose}) 同形结构化事件（plan：本次还要下载的归档清单与总字节数，complete 表示清单已完整；
 *           phase / units / discovery：构建阶段、编译单元进度与发现阶段逐文件进度，simtime：仿真运行中的时钟，形状见 eventLogger 前的说明）、
 *           completeLogger(log) 宿主自带的日志对象缺哪个方法就补成空操作、ndjson(stream) 事件 → NDJSON 行。
 * [POS]: core 的输出通道；人读与事件两种形态同一接口，只写 stderr，stdout 永远留给结果（--json 信封或产物路径）。
 *        节流不在这里做：phase / units / discovery / simtime 的频率由产生方（build/progress、sim/simtime）决定，两种形态看到同一串调用。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/** 日志接口的全部方法；宿主经 createContext({log}) 传入的对象按它补全。 */
export const LOGGER_METHODS = ['info', 'step', 'verbose', 'progress', 'plan', 'phase', 'units', 'discovery', 'simtime', 'done'];

const tagOf = (e) => (e.variant ? `[${e.variant}] ` : '');
const seconds = (ms) => `${(ms / 1000).toFixed(1)} s`;

export function createLogger({ quiet = false, verbose = false, stream = process.stderr } = {}) {
  const tty = Boolean(stream.isTTY);
  let live = false;
  const clear = () => { if (live) { stream.write('\r\x1b[K'); live = false; } };
  const write = (s) => { if (!quiet) { clear(); stream.write(`${s}\n`); } };
  /* 单行刷新：非 TTY 不刷屏；下一次 write 或 done 时擦掉 */
  const liveLine = (s) => {
    if (quiet || !tty) return;
    stream.write(`\r\x1b[K  ${s}`);
    live = true;
  };
  return {
    info: write,
    step: (s) => write(tty ? `\x1b[36m›\x1b[0m ${s}` : `> ${s}`),
    verbose: (s) => { if (verbose) write(tty ? `\x1b[2m${s}\x1b[0m` : s); },
    progress: (label, done, total) => liveLine(`${label} ${total ? Math.floor((done / total) * 100) : 0}%`),
    /* 下载清单：人读形态只给一行汇总 */
    plan: ({ items, bytes }) => { if (items.length) write(`  ${items.length} download(s), ${(bytes / 1048576).toFixed(1)} MB`); },
    /* 构建阶段：TTY 上是单行状态；--verbose 时另记一行（非 TTY 也看得到走到了哪一段） */
    phase: (e) => {
      const text = `${tagOf(e)}${e.phase}${e.label ? `: ${e.label}` : ''}`;
      if (verbose) write(tty ? `\x1b[2m${text}\x1b[0m` : text); else liveLine(text);
    },
    units: (e) => liveLine(`${tagOf(e)}${e.phase} ${e.done}/${e.total}${e.restored ? ` (${e.restored} cached)` : ''}${e.shared ? ` (${e.shared} shared)` : ''}`
      + `${e.waiting ? ` (waiting for ${e.waitingFor?.length ? e.waitingFor.join('/') : 'a parallel build'}: ${e.waiting})` : ''}${e.current ? ` ${e.current}` : ''}`),
    discovery: (e) => liveLine(`${tagOf(e)}discover ${e.done}/${e.total}${e.cached ? ` (${e.cached} cached)` : ''}${e.compiled ? ` (${e.compiled} compiled)` : ''}${e.current ? ` ${e.current}` : ''}`),
    simtime: (e) => liveLine(`sim ${seconds(e.virtualMs)}${e.targetMs === null ? '' : ` / ${seconds(e.targetMs)}`}${e.speed === null ? '' : ` (${e.speed}x)`}`),
    done: clear,
  };
}

export const silentLogger = createLogger({ quiet: true });

/* ------------------------------------------------------------------ *
 *  机器可读事件：同一组 step/info/progress 调用变成结构化事件交给 onEvent
 *  （CLI --json 时写成 stderr 上的 NDJSON；Node API 由调用方自取），下载进度按整百分比节流。
 *  每个事件都带 t（Date.now()）。新增的三类（字段只增不改，宿主忽略不认识的字段）：
 *  {type:'phase', scope:'build', variant:'device'|'sim', sketch, fqbn, phase, label?}
 *    构建进入一个阶段：phase ∈ 'discover'（prebuild 钩子 + 库发现预处理）| 'sketch' | 'libraries' | 'core' | 'link' |
 *    'image'（objcopy / size / postbuild 钩子；data 镜像另发一次，label 不同）| 'done'，按实际执行顺序发出；
 *    链接戳命中（无改动重编）时没有 link / image；失败或取消时没有 done（结果以抛出的错误为准）。
 *  {type:'units', scope:'build', variant, sketch, fqbn, phase, done, total, compiled, restored, shared, upToDate, waiting, waitingFor, current}
 *    phase 的编译单元进度：done = compiled + restored + shared + upToDate；restored = 从全局目标文件缓存复制（缓存里本来就有）；
 *    shared = 等同一进程里并行的构建编完同一单元后复制的；waiting = 此刻正在等并行构建的单元数，waitingFor = 被等的构建 variant（去重排序）；
 *    upToDate = 构建目录里已是最新、没动；current = 正在编译的单元的短名（库阶段是库名，其余是源文件名），没有则 null。
 *    同一构建合计每 500 ms 至多一个（其间的变化在窗口结束时补发最新值），每个阶段结束时必发一次最终计数。
 *    core 缓存命中时不编译、没有 units；发现阶段没有 units，另发 discovery。
 *  {type:'discovery', scope:'build', variant, sketch, fqbn, phase:'discover', done, total, cached, shared, probed, compiled, current}
 *    发现阶段逐文件：done = cached + shared + probed = 结论已定的源文件数；total = 目前已入队的源文件数（导入新库时增长）；
 *    cached = 结论全部来自发现缓存，shared = 有一步等了并行构建的同一预处理，probed = 有一步由本构建自己预处理或编译；
 *    compiled = 发现期间已真正编译好的库源文件数（库阶段直接采纳）；current = 正在等结论的源文件名。与 units 共用节流窗口，结束时必发最终计数。
 *  {type:'simtime', clock:'virtual'|'wall', virtualMs, targetMs, speed}
 *    仿真运行中约每秒一次（墙钟），结束时再发一次最终值：virtualMs = 仿真时刻；targetMs = 要求的时长（--gdb 等无限时为 null）；
 *    speed = 上一间隔内 仿真时间 / 墙钟时间（间隔为 0 时 null）。clock 'wall' 的引擎（QEMU）仿真时间就是运行的墙钟，speed ≈ 1。
 * ------------------------------------------------------------------ */
export function eventLogger(onEvent, { verbose = false } = {}) {
  const last = new Map();
  const emit = (e) => onEvent({ t: Date.now(), ...e });
  return {
    info: (message) => emit({ type: 'info', message }),
    step: (message) => emit({ type: 'step', message }),
    verbose: (message) => { if (verbose) emit({ type: 'verbose', message }); },
    progress: (label, done, total) => {
      const percent = total ? Math.floor((done / total) * 100) : null;
      if (last.get(label) === percent) return;
      last.set(label, percent); emit({ type: 'progress', label, done, total: total ?? null, percent });
    },
    /* items[].fileName 与随后 progress 事件的 label 相同，宿主据此汇总整体进度 */
    plan: ({ items, bytes, complete = true }) => emit({ type: 'plan', items, bytes, complete }),
    phase: (e) => emit({ type: 'phase', ...e }),
    units: (e) => emit({ type: 'units', ...e }),
    discovery: (e) => emit({ type: 'discovery', ...e }),
    simtime: (e) => emit({ type: 'simtime', ...e }),
    done: () => {},
  };
}

/* 宿主经 createContext({log}) 传入自己的日志对象时，接口里后来加的方法（plan、phase、units、simtime…）它未必有：
 * 合同是“没实现的方法 = 不关心这类输出”，在这里补成空操作，模块内部总能调用完整接口 */
const noop = () => {};
export function completeLogger(log) {
  return Object.fromEntries(LOGGER_METHODS.map((m) => [m, typeof log[m] === 'function' ? log[m].bind(log) : noop]));
}

export const ndjson = (stream = process.stderr) => (e) => stream.write(`${JSON.stringify(e)}\n`);
