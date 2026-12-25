/**
 * [INPUT]: 依赖 node:crypto。
 * [OUTPUT]: 对外提供 encodeFrame({format, width, height, bytes}) → {format, width, height, sha256, data}、framePublisher(buildFrame, flags?)（帧事件 = 帧 + 面板开关）、EdgeMeter（周期/占空比，expiresUs 是信号没有新边沿时算停的时刻；相邻两个完整周期属于同一信号才成立，孤立的毛刺加一次动作不算周期；信号停下之后的一个孤立边沿不让旧周期复活）。
 * [POS]: sim/world 的数据编码叶子；显示与波形类设备产出的字节统一成可比较（sha256）、可传输（base64）的 JSON 数据，不做任何渲染。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { createHash } from 'node:crypto';

export function encodeFrame({ format, width, height, bytes }) {
  const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { format, width, height, sha256: createHash('sha256').update(buf).digest('hex'), data: buf.toString('base64') };
}

const EMPTY_FLAGS = Object.freeze({});
function sameFlags(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  let ka = 0; let kb = 0;
  for (const k in a) {
    ka++;
    if (a[k] !== b[k] || !(k in b)) return false;
  }
  for (const _ in b) kb++;
  return ka === kb;
}

/* 帧发布：画面 = 显存内容 + 面板显示开关（显示开/关、休眠、反色等，由设备给出 flags）；两者任一变化才算新帧。
 * state 总能取到当前显存帧，publish 负责去重并把开关一起放进事件，宿主不必再查 state 才知道屏是不是亮着 */
export function framePublisher(buildFrame, flags = () => EMPTY_FLAGS) {
  let lastSha = null; let lastFlags = null; let frames = 0;
  return {
    current: buildFrame,
    count: () => frames,
    publish() {
      const frame = buildFrame(); const shown = flags();
      if (lastSha === frame.sha256 && sameFlags(lastFlags, shown)) return null;
      lastSha = frame.sha256; lastFlags = shown; frames++;
      return { kind: 'frame', data: { ...frame, ...shown } };
    },
  };
}

/* 信号停下的判据：多于这么多个周期没有边沿，就不再是那个周期信号。
 * 同一个尺度也用来判断相邻两个周期是否属于同一个信号：一个比另一个长到这么多倍，长的那个里面信号已经停过一次 */
const STOP_PERIODS = 3;

const sameSignal = (a, b) => (a >= b ? a < STOP_PERIODS * b : b < STOP_PERIODS * a);

/* 边沿计量：上升沿间隔 = 周期，上升到下降 = 高电平宽度；多于 STOP_PERIODS 个周期没有边沿视为信号已停。
 * 一个间隔只是候选：开机毛刺（pinMode 先输出 0 再被写成静音电平）加上很久之后的一次真实动作，
 * 也会凑出“上升—下降—上升”，可它们不是在重复。只有相邻两个完整周期属于同一个信号（sameSignal），周期才成立；
 * 不成立时 periodUs = null，读数退回稳态电平，不报频率与占空比 */
export class EdgeMeter {
  rise = null;
  intervalUs = null;
  periodUs = null;
  highUs = null;
  lastEdgeUs = null;
  edges = 0;

  edge(level, us) {
    /* 信号已停（多于 STOP_PERIODS 个周期没有边沿）之后的一个边沿不让旧周期复活：停在高电平的方波很久之后落下，不是又响了一个周期 */
    if (this.periodUs !== null && us - this.lastEdgeUs >= this.periodUs * STOP_PERIODS) this.periodUs = null;
    this.lastEdgeUs = us; this.edges++;
    if (level === 1) {
      if (this.rise !== null) {
        const interval = us - this.rise;
        this.periodUs = this.intervalUs !== null && sameSignal(interval, this.intervalUs) ? interval : null;
        this.intervalUs = interval;
      }
      this.rise = us;
      return;
    }
    if (this.rise !== null) this.highUs = us - this.rise;
  }

  /* 没有新边沿时，周期信号到这个时刻算停；周期不成立时为 null */
  get expiresUs() { return this.periodUs === null ? null : this.lastEdgeUs + this.periodUs * STOP_PERIODS; }

  active(nowUs) { return this.periodUs !== null && nowUs < this.expiresUs; }

  frequencyHz(nowUs) { return this.active(nowUs) ? +(1e6 / this.periodUs).toFixed(2) : 0; }

  dutyPct(nowUs) { return this.active(nowUs) && this.highUs !== null ? +((this.highUs / this.periodUs) * 100).toFixed(2) : null; }

  reset() { this.rise = null; this.intervalUs = null; this.periodUs = null; this.highUs = null; this.lastEdgeUs = null; }
}
