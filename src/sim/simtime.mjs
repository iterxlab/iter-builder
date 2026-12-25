/**
 * [INPUT]: 依赖 node:perf_hooks 的 performance（默认墙钟），core/errors 的 fail/EXIT；log 为 core/log 的完整日志接口（simtime）。
 * [OUTPUT]: 对外提供 SIMTIME_INTERVAL_MS、NO_SIMTIME（不报告；引擎被直接调用时的缺省）、
 *           STALL_MS、stallWatch(wallMs) → (virtualMs, wallMs) => 是否卡死、stallError(engine, details)、
 *           simClock(log, {targetMs, clock, intervalMs?, now?, timers?}) → start(read) → stop()。
 * [POS]: sim 的运行进度出口，引擎无关。引擎在固件开跑时调用 start(read)（read() → 当前仿真时刻 ms），结束时（finally）调用 stop()。
 *        开跑时先发一次，运行中每 intervalMs 墙钟读一次时钟发 simtime 事件，stop 时再发一次最终值；speed 是上一间隔内 仿真时间增量 / 墙钟增量。
 *        定时器 unref，不拖住进程；读时钟要求引擎让出事件循环（runPort 每 8 ms 让一次，esp-emu 无头循环同样让出）。
 *        clock：'virtual'（周期/虚拟时钟引擎）或 'wall'（QEMU：仿真时间就是运行的墙钟）。
 *        卡死只看虚拟时间走没走：跑得慢、跑得久都不算，所以引擎不再按总墙钟掐断。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { performance } from 'node:perf_hooks';
import { EXIT, fail } from '../core/errors.mjs';

export const SIMTIME_INTERVAL_MS = 1000;

/** 这么久（墙钟）没有任何进展就是引擎卡死。 */
export const STALL_MS = 120_000;

/** 卡死看守：运行循环每次检查时交出虚拟时刻与墙钟，虚拟时刻 STALL_MS 没往前走时返回 true。 */
export function stallWatch(wallMs) {
  let movedAt = wallMs; let movedTo = 0;
  return (virtualMs, nowWall) => {
    if (virtualMs > movedTo) { movedTo = virtualMs; movedAt = nowWall; }
    return nowWall - movedAt >= STALL_MS;
  };
}

export const stallError = (engine, details) => fail('SIM_TIMEOUT', `${engine} made no progress for ${STALL_MS / 1000} s`, { exit: EXIT.ENV, details });

/** 不报告：引擎被直接调用（单测、旧调用方）时的缺省。 */
export const NO_SIMTIME = () => () => {};

const round3 = (x) => Math.round(x * 1000) / 1000;

/**
 * @param {{simtime: (e: object) => void}} log
 * @param {{targetMs: number|null, clock: 'virtual'|'wall', intervalMs?: number, now?: () => number, timers?: {setInterval: Function, clearInterval: Function}}} o
 * @returns {(read: () => number) => () => void}
 */
export function simClock(log, { targetMs, clock, intervalMs = SIMTIME_INTERVAL_MS, now = () => performance.now(), timers = { setInterval, clearInterval } }) {
  const target = Number.isFinite(targetMs) ? targetMs : null;
  return (read) => {
    let wallAt = now(); let virtualAt = read();
    const emit = () => {
      const wall = now(); const virtual = read();
      const dWall = wall - wallAt;
      const speed = dWall > 0 ? round3((virtual - virtualAt) / dWall) : null;
      wallAt = wall; virtualAt = virtual;
      log.simtime({ clock, virtualMs: Math.round(virtual), targetMs: target, speed });
    };
    /* 第一步就卡死时，宿主也已经知道固件开跑了 */
    log.simtime({ clock, virtualMs: Math.round(virtualAt), targetMs: target, speed: null });
    const timer = timers.setInterval(emit, intervalMs);
    timer.unref?.();
    let stopped = false;
    return () => {
      if (stopped) return;
      stopped = true;
      timers.clearInterval(timer);
      emit();
    };
  };
}
