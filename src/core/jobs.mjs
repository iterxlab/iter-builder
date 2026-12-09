/**
 * [INPUT]: 依赖 node:os 的 availableParallelism，./abort 的 abortError。
 * [OUTPUT]: 对外提供 COMPILER_PEAK_BYTES、defaultJobs({cpus?, freeBytes?})、buildJobs(configured, probe?) → 本次构建的子进程并发数、jobLimit(n) → {size, active, waiting, acquire(signal?, what?) → Promise<release()>}、processJobLimit(n) → 进程唯一的 jobLimit、
 *           createInflight() → {claim(key, owner?), size}、dedupe(registry, key, {lookup({waited}), work, signal, what, owner?, onWait?(leaderOwner)})。
 * [POS]: core 的进程级并发原语。
 *        jobLimit：计数信号量，只包住真正起子进程（编译器、链接器、预处理器、配方钩子）的那一段；取消时排队的请求立即 ABORTED、不占槽，
 *        持有者在 finally 里 release（重复 release 无效）。processJobLimit：同一进程里所有构建共用一个（设备版与仿真版并行构建时
 *        子进程总数不超过 jobs，而不是各自 jobs 个）；尺寸取第一次调用的 n（第一个构建的 cfg.jobs），之后传入不同的 n 不改尺寸。
 *        createInflight + dedupe：同一键的工作在进程内同一时刻只有一个领头者在做；跟随者等领头者结束（成功、失败、取消都结束）后重新查缓存，
 *        查到就用，查不到（领头者失败/被取消/结论不可共用）就重新认领——跟随者自己的取消立即生效，领头者的失败与取消从不传给跟随者。
 *        lookup 收到 waited（之前等过领头者）：调用方据此把“等并行构建做完再复制”与“本来就在缓存里”分开报告；owner 是领头者登记时的标签（构建的 variant），
 *        跟随者开始等之前经 onWait(owner) 得知在等谁。
 *        等待领头者时不持有任何 jobLimit 槽（槽只在起子进程时持有），所以领头者永远拿得到槽，不会死锁。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import os from 'node:os';
import { abortError } from './abort.mjs';

/* 一个编译子进程的内存峰值（缺省并发数按它分空闲内存）。2026-11-25 实测：把两份真实 ESP32 构建（S3 Xtensa、C3 RISC-V，各 98 个单元：
 * arduino-esp32 3.3.12 core + FastLED 3.10.8）的 compile_commands.json 逐个重放，每 100 ms 记 cc1 / cc1plus 的 PeakWorkingSetSize：
 * 中位约 100 MB、p90 约 375 MB、最大 701 MB（FastLED 的 unity 单元 fl.fx+.cpp；这几个大单元在构建顺序里相邻，会同时跑）。
 * 取最大值加约 14% 余量。以前缺省是逻辑核数（这台 12 核机器 12 路），冷构建 core 与库时峰值约 7 GB，超过 8–16 GB 机器的空闲内存，系统因内存不足杀掉进程。 */
export const COMPILER_PEAK_BYTES = 800 * 1024 ** 2;

/* 缺省并发数：min(逻辑核数, ⌊空闲内存 / 单个编译器峰值⌋)，至少 1。空闲内存取 os.freemem()：Windows 上它不含可回收的备用页（standby），
 * 比实际可用的少，所以这里偏保守（宁可少开几路，不让系统换页或杀进程）；Linux 上是 MemAvailable。 */
export function defaultJobs({ cpus = os.availableParallelism(), freeBytes = os.freemem() } = {}) {
  return Math.max(1, Math.min(cpus, Math.floor(freeBytes / COMPILER_PEAK_BYTES)));
}

/** 本次构建的子进程并发数：显式给的（ITERB_JOBS / config.json 的 jobs）优先，否则在构建开始时读一次空闲内存按 defaultJobs 定 */
export function buildJobs(configured, probe) {
  const n = Math.floor(Number(configured));
  return n >= 1 ? n : defaultJobs(probe);
}

/** 计数信号量：最多 n 个持有者；先到先得。 */
export function jobLimit(n) {
  const size = Math.max(1, Math.floor(Number(n)) || os.availableParallelism());
  let active = 0;
  let waiting = [];
  let head = 0;
  let count = 0;
  const grant = () => {
    active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active--;
      pump();
    };
  };
  const pump = () => {
    while (active < size && count > 0) {
      const next = waiting[head];
      waiting[head++] = undefined;
      if (head === waiting.length) { waiting.length = 0; head = 0; }
      else if (head >= 64 && head * 2 >= waiting.length) { waiting = waiting.slice(head); head = 0; }
      if (!next.admit) continue;
      count--;
      next.admit(grant());
    }
  };
  return {
    size,
    get active() { return active; },
    get waiting() { return count; },
    /** 拿到槽 → release()；signal 取消时排队的请求移出队列并以 ABORTED 拒绝。 */
    acquire(signal, what = 'command') {
      if (signal?.aborted) return Promise.reject(abortError(signal, what));
      if (active < size && count === 0) return Promise.resolve(grant());
      return new Promise((resolve, reject) => {
        const entry = {
          admit: (release) => {
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve(release);
          },
        };
        const onAbort = () => {
          if (!entry.admit) return;
          entry.admit = null;
          count--;
          reject(abortError(signal, what));
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        waiting.push(entry);
        count++;
      });
    },
  };
}

let shared = null;

/** 进程唯一的子进程并发上限；尺寸取第一次调用的 n，之后的 n 被忽略（见文件头）。 */
export function processJobLimit(n) {
  shared ??= jobLimit(n);
  return shared;
}

/** 进行中的工作登记：claim 同步完成“查有无领头者 + 登记自己”，中间没有 await，两个调用者不会同时成为领头者。 */
export function createInflight() {
  const pending = new Map();
  return {
    get size() { return pending.size; },
    /** → {leader: true, settle()} 或 {leader: false, done: Promise<void>, owner}（done 只会兑现，不会拒绝；owner = 领头者登记时给的标签）。 */
    claim(key, owner) {
      const current = pending.get(key);
      if (current) return { leader: false, done: current.done, owner: current.owner };
      let settle;
      const entry = { done: new Promise((r) => { settle = r; }), owner };
      pending.set(key, entry);
      return {
        leader: true,
        settle: () => {
          if (pending.get(key) === entry) pending.delete(key);
          settle();
        },
      };
    },
  };
}

/* 等领头者结束；本调用者自己的 signal 取消时立即 ABORTED（不等领头者） */
function waitFor(done, signal, what) {
  if (!signal) return done;
  if (signal.aborted) return Promise.reject(abortError(signal, what));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError(signal, what));
    signal.addEventListener('abort', onAbort, { once: true });
    done.then(() => { signal.removeEventListener('abort', onAbort); resolve(); });
  });
}

/**
 * 同一键的工作只让一个领头者做：lookup({waited}) 查共享缓存（命中返回非空值；waited = 本调用者之前等过领头者，命中的是它刚发布的结果）；work() 做实际工作，并在返回前把结果写进共享缓存。
 * 领头者在 work 前再查一次（登记之前刚有人发布完的情形），work 结束（无论成败）即解除登记。
 * 跟随者等到领头者结束后从头再来：查缓存 → 命中即返回；否则重新认领（领头者失败、被取消，或它的结论对本调用者不成立）。
 */
export async function dedupe(registry, key, { lookup, work, signal, what = 'work', owner, onWait }) {
  for (let waited = false; ;) {
    const hit = await lookup({ waited });
    if (hit) return hit;
    const claim = registry.claim(key, owner);
    if (!claim.leader) {
      onWait?.(claim.owner);
      await waitFor(claim.done, signal, what);
      waited = true;
      continue;
    }
    try {
      return (await lookup({ waited })) || (await work());
    } finally {
      claim.settle();
    }
  }
}
