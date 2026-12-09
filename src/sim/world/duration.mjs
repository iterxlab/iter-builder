/**
 * [INPUT]: 同一仿真时钟给出的状态边沿与查询时刻（微秒）。
 * [OUTPUT]: DurationMeter 工作次数、当前 / 最近完成 / 最长 / 累计的工作时长与转换时刻（毫秒）、按开始顺序的工作区间表 intervals（[{atMs, ms, ongoing?}]，最多 INTERVAL_HISTORY 段，更早的计入 intervalsDropped）；
 *           ACTIVE_TIME_OBSERVATIONS 声明设备可观测属性；
 *           ACTIVE_TIME_PATHS 是同一组时长属性名（led、switch-actuator 与 speaker 共用一套名字：onCount / onMs / lastOnMs / longestOnMs / totalOnMs / lastOnAtMs / lastOffAtMs）。
 *           intervals / intervalsDropped 是 state() 的普通字段（结束报告与断言回执里能对照实际节奏）；逐边沿发事件的设备用 withoutIntervals 去掉它，事件流不随区间数增长。
 * [POS]: LED、开关执行器、扬声器发声段及引脚高低电平共用的区间计量，不依赖事件发布频率或边沿日志。
 *        区间的起止由使用者按自己的“工作”定义给出（电平导通、或扬声器的一段声音从第一个上升沿到最后一个边沿），计量规则只有这一份。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
const ms = (us) => (us === null ? null : us / 1000);

export const ACTIVE_TIME_PATHS = ['onCount', 'onMs', 'lastOnMs', 'longestOnMs', 'totalOnMs', 'lastOnAtMs', 'lastOffAtMs'];

export const ACTIVE_TIME_OBSERVATIONS = [
  { path: 'onCount', type: 'number', unit: null },
  ...ACTIVE_TIME_PATHS.slice(1).map((path) => ({ path, type: 'number', unit: 'ms', requiresControlledClock: true })),
  { path: 'intervals', type: 'array', unit: 'ms', requiresControlledClock: true },
  { path: 'intervalsDropped', type: 'number', unit: null },
  { path: 'timing', type: 'string', unit: null },
];

/** 区间表保留的段数：一次验收的节奏（几声提示音、几次闪烁）远少于此；超出时丢最早的段并计数，不静默截断 */
export const INTERVAL_HISTORY = 256;

export class DurationMeter {
  count = 0;
  totalUs = 0;
  /** 正在进行的区间的起点；不在工作时为 null */
  startUs = null;
  lastLengthUs = null;
  longestUs = 0;
  lastStartUs = null;
  lastEndUs = null;
  /** 已完成的区间环形缓冲（按开始顺序，避免每边沿 shift 与数组分配） */
  _starts = new Float64Array(INTERVAL_HISTORY);
  _ends = new Float64Array(INTERVAL_HISTORY);
  _head = 0;
  _len = 0;
  dropped = 0;

  get on() { return this.startUs !== null; }

  /** 进入（on=true）或结束（on=false）一个区间；状态没变返回 false */
  set(on, us) {
    if (on === this.on) return false;
    if (on) {
      this.count++;
      this.lastStartUs = this.startUs = us;
    } else {
      const len = us - this.startUs;
      this.lastLengthUs = len;
      this.totalUs += len;
      if (len > this.longestUs) this.longestUs = len;
      this.lastEndUs = us;
      const idx = (this._head + this._len) & (INTERVAL_HISTORY - 1);
      this._starts[idx] = this.startUs;
      this._ends[idx] = us;
      if (this._len < INTERVAL_HISTORY) {
        this._len++;
      } else {
        this._head = (this._head + 1) & (INTERVAL_HISTORY - 1);
        this.dropped++;
      }
      this.startUs = null;
    }
    return true;
  }

  /** 正在进行的区间到 untilUs 为止的长度；不在工作时为 0 */
  currentUs(untilUs) { return this.on ? untilUs - this.startUs : 0; }
  totalMs(untilUs) { return ms(this.totalUs + this.currentUs(untilUs)); }
  lastMs() { return ms(this.lastLengthUs); }

  /** 按开始顺序的区间（毫秒）；正在进行的那段长度算到 untilUs，标 ongoing */
  intervals(untilUs) {
    const n = this._len;
    const out = new Array(this.on ? n + 1 : n);
    const starts = this._starts;
    const ends = this._ends;
    for (let i = 0; i < n; i++) {
      const idx = (this._head + i) & (INTERVAL_HISTORY - 1);
      const a = starts[idx];
      out[i] = { atMs: ms(a), ms: ms(ends[idx] - a) };
    }
    if (this.on) out[n] = { atMs: ms(this.startUs), ms: ms(this.currentUs(untilUs)), ongoing: true };
    return out;
  }

  /** 逐边沿事件用的摘要：与 state 相同但不构造 intervals 数组 */
  summary(untilUs, timing) {
    const current = this.currentUs(untilUs);
    return {
      on: this.on,
      onCount: this.count,
      onMs: ms(current),
      lastOnMs: this.lastMs(),
      longestOnMs: ms(Math.max(this.longestUs, current)),
      totalOnMs: this.totalMs(untilUs),
      lastOnAtMs: ms(this.lastStartUs),
      lastOffAtMs: ms(this.lastEndUs),
      timing,
    };
  }

  /** untilUs：正在进行的区间算到哪一刻（电平区间是读取时刻；扬声器的一段声音是它最近的边沿） */
  state(untilUs, timing) {
    const current = this.currentUs(untilUs);
    return {
      on: this.on,
      onCount: this.count,
      onMs: ms(current),
      lastOnMs: this.lastMs(),
      longestOnMs: ms(Math.max(this.longestUs, current)),
      totalOnMs: this.totalMs(untilUs),
      lastOnAtMs: ms(this.lastStartUs),
      lastOffAtMs: ms(this.lastEndUs),
      intervals: this.intervals(untilUs),
      intervalsDropped: this.dropped,
      timing,
    };
  }
}

/** 事件数据：状态去掉区间表（事件按边沿发，区间表在结束报告与断言里看） */
export const withoutIntervals = ({ intervals, intervalsDropped, ...rest }) => rest;
