/**
 * [INPUT]: 依赖 ../define 的 int/observe，../../world/frame 的 EdgeMeter，../../world/duration 的 DurationMeter 与共用时长属性。
 * [OUTPUT]: 对外提供 PcmSink（电平积分为 PCM）、SoundSpans（一段段“在响”的起止与时长）、speaker 设备定义。
 * [POS]: sim/devices/audio 的扬声器；每个采样点取该时间窗内电平的面积平均，高频 PWM 与低频方波是同一公式，隔直后按固定块发布；静音块只计数不发布。
 *        state 另有“在响”的事实：active 与 EdgeMeter.active 同一定义（相邻两个完整周期属于同一信号即在响，多于 3 个周期没有边沿即停），随读取时刻求值，时间窗断言逐采样点可用；
 *        onCount / onMs / lastOnMs / longestOnMs / totalOnMs / lastOnAtMs / lastOffAtMs（与 LED、switch-actuator 同一个 DurationMeter、同一套名字）按一段段声音统计时长：一段从它第一个上升沿算起、到最后一个边沿为止，精度一个信号周期；timing 是时钟模式（wall 时不能证明精确时长）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { ACTIVE_TIME_OBSERVATIONS, DurationMeter } from '../../world/duration.mjs';
import { EdgeMeter } from '../../world/frame.mjs';
import { int, observe } from '../define.mjs';

const DC_POLE = 0.995;

export class PcmSink {
  constructor({ rate, blockMs = 20, onBlock }) {
    this.sampleUs = 1e6 / rate;
    this.blockSize = Math.round((rate * blockMs) / 1000);
    this.onBlock = onBlock;
    this.block = new Int16Array(this.blockSize);
    this.blockNonZero = false;
    this.fill = 0; this.level = 0; this.cursor = 0; this.index = 0; this.area = 0; this.prevIn = 0; this.prevOut = 0; this.samples = 0; this.silent = 0; this.peak = 0;
  }

  /* 把当前电平积分到时间 us；跨采样边界时吐出样本。边界由整数下标算出，浮点误差不会让循环停在原地 */
  advance(us) {
    const sampleUs = this.sampleUs;
    let index = this.index;
    let boundary = (index + 1) * sampleUs;
    if (us < boundary) {
      this.area += this.level * (us - this.cursor);
      this.cursor = us;
      return;
    }
    const level = this.level;
    const block = this.block;
    const blockSize = this.blockSize;
    let fill = this.fill;
    let blockNonZero = this.blockNonZero;
    let prevIn = this.prevIn;
    let prevOut = this.prevOut;
    let samples = this.samples;
    let silent = this.silent;
    let peak = this.peak;
    let cursor = this.cursor;
    let area = this.area;

    while (us >= boundary) {
      if (fill === 0 && level === 0 && area === 0 && prevIn === 0 && Math.abs(prevOut) < 1e-9) {
        const remaining = Math.floor(us / sampleUs) - index;
        const fullBlocks = Math.floor(remaining / blockSize);
        if (fullBlocks > 0) {
          const skip = fullBlocks * blockSize;
          samples += skip;
          silent += skip;
          index += skip;
          cursor = index * sampleUs;
          prevOut *= Math.pow(DC_POLE, skip);
          boundary = (index + 1) * sampleUs;
          continue;
        }
      }
      area += level * (boundary - cursor);
      const x0 = area / sampleUs;
      const y0 = x0 - prevIn + DC_POLE * prevOut;
      prevIn = x0; prevOut = y0;
      const raw0 = Math.round(y0 * 32767);
      const s0 = raw0 < -32768 ? -32768 : raw0 > 32767 ? 32767 : raw0;
      block[fill++] = s0;
      if (s0 !== 0) {
        blockNonZero = true;
        const a0 = s0 < 0 ? -s0 : s0;
        if (a0 > peak) peak = a0;
      }
      samples++;
      area = 0; cursor = boundary; index++;
      if (fill === blockSize) {
        if (!blockNonZero) {
          silent += blockSize;
          fill = 0;
        } else {
          this.index = index; this.cursor = cursor; this.area = 0;
          this.fill = 0; this.blockNonZero = false;
          this.prevIn = prevIn; this.prevOut = prevOut;
          this.samples = samples; this.silent = silent; this.peak = peak;
          this.onBlock(block.subarray(0, blockSize));
          index = this.index; cursor = this.cursor; area = this.area;
          fill = this.fill; blockNonZero = this.blockNonZero;
          prevIn = this.prevIn; prevOut = this.prevOut;
          samples = this.samples; silent = this.silent; peak = this.peak;
        }
      }
      boundary = (index + 1) * sampleUs;
      /* 剩余整采样点均为常电平 level：免去每点面积加乘与闭包分配 */
      while (us >= boundary) {
        if (fill === 0 && level === 0 && area === 0 && prevIn === 0 && Math.abs(prevOut) < 1e-9) break;
        if (area !== 0) break;
        const y = level - prevIn + DC_POLE * prevOut;
        prevIn = level; prevOut = y;
        const raw = Math.round(y * 32767);
        const s = raw < -32768 ? -32768 : raw > 32767 ? 32767 : raw;
        block[fill++] = s;
        if (s !== 0) {
          blockNonZero = true;
          const a = s < 0 ? -s : s;
          if (a > peak) peak = a;
        }
        samples++;
        cursor = boundary; index++;
        if (fill === blockSize) {
          if (!blockNonZero) {
            silent += blockSize;
            fill = 0;
          } else {
            this.index = index; this.cursor = cursor; this.area = 0;
            this.fill = 0; this.blockNonZero = false;
            this.prevIn = prevIn; this.prevOut = prevOut;
            this.samples = samples; this.silent = silent; this.peak = peak;
            this.onBlock(block.subarray(0, blockSize));
            index = this.index; cursor = this.cursor; area = this.area;
            fill = this.fill; blockNonZero = this.blockNonZero;
            prevIn = this.prevIn; prevOut = this.prevOut;
            samples = this.samples; silent = this.silent; peak = this.peak;
          }
        }
        boundary = (index + 1) * sampleUs;
      }
    }
    area += level * (us - cursor);
    this.index = index;
    this.cursor = us;
    this.area = area;
    this.fill = fill;
    this.blockNonZero = blockNonZero;
    this.prevIn = prevIn;
    this.prevOut = prevOut;
    this.samples = samples;
    this.silent = silent;
    this.peak = peak;
  }

  edge(level, us) { this.advance(us); this.level = level === 1 ? 1 : 0; }

  push(x) {
    const y = x - this.prevIn + DC_POLE * this.prevOut;
    this.prevIn = x; this.prevOut = y;
    const raw = Math.round(y * 32767);
    const sample = raw < -32768 ? -32768 : raw > 32767 ? 32767 : raw;
    this.block[this.fill++] = sample;
    if (sample !== 0) {
      this.blockNonZero = true;
      const abs = sample < 0 ? -sample : sample;
      if (abs > this.peak) this.peak = abs;
    }
    this.samples++;
    if (this.fill === this.blockSize) this.flush();
  }

  flush() {
    if (!this.fill) return;
    if (this.blockNonZero) this.onBlock(this.block.subarray(0, this.fill));
    else this.silent += this.fill;
    this.fill = 0;
    this.blockNonZero = false;
  }
}

/* 一段段声音：EdgeMeter 认出周期（第三个上升沿）时这段声音开始，起点回溯到它的第一个上升沿；信号停了（active 变假）这段在最后一个边沿结束。
 * 相邻两个周期差到 3 倍以上（EdgeMeter 的同一信号判据）算两段声音。区间计量与 LED、开关执行器同一个 DurationMeter，属性名同一套 */
export class SoundSpans {
  constructor(meter) { this.meter = meter; this.duration = new DurationMeter(); this.lastEdgeUs = null; }

  /* 边沿进来之前调用：信号此前已停，就在最后一个边沿结束那一段 */
  before(us) { if (this.duration.on && !this.meter.active(us)) this.close(); }

  /* 边沿进来之后调用：rise / interval 是 meter.edge 之前的上一个上升沿与上一个间隔 */
  after(us, rise, interval) {
    if (!this.duration.on && this.meter.active(us)) this.duration.set(true, rise !== null && interval !== null ? rise - interval : us);
    this.lastEdgeUs = us;
  }

  close() { this.duration.set(false, this.lastEdgeUs); }

  /* 正在响的一段只算到它最近的边沿：之后有没有声音要等下一个边沿或信号停下才知道 */
  report(nowUs, timing) {
    this.before(nowUs);
    const { on, ...spans } = this.duration.state(this.lastEdgeUs ?? nowUs, timing);
    return { active: this.meter.active(nowUs), ...spans };
  }
}

export const speaker = {
  type: 'speaker', needs: ['pulses'], pins: ['pin'], params: { rate: int(8000, 96000, 48000) },
  observations: [
    ...observe({boolean: 'active', number: 'frequencyHz dutyPct samples silentSamples peak blocks'}, {frequencyHz: 'Hz', dutyPct: '%'}),
    ...ACTIVE_TIME_OBSERVATIONS,
  ],
  create(io) {
    const meter = new EdgeMeter(); const spans = new SoundSpans(meter); let blocks = 0;
    const encode = (pcm) => { blocks++; io.emit('audio', { rate: io.params.rate, samples: pcm.length, pcm16le: Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString('base64') }); };
    const sink = new PcmSink({ rate: io.params.rate, onBlock: encode });
    io.onPin('pin', (level, us) => {
      spans.before(us);
      const { rise, intervalUs } = meter;
      meter.edge(level, us);
      spans.after(us, rise, intervalUs);
      sink.edge(level, us);
    });
    return {
      state: () => {
        const now = io.nowUs();
        sink.advance(now);
        return { ...spans.report(now, io.timing), frequencyHz: meter.frequencyHz(now), dutyPct: meter.dutyPct(now), samples: sink.samples, silentSamples: sink.silent, peak: sink.peak, blocks };
      },
      publish: () => { sink.advance(io.nowUs()); sink.flush(); return null; },
      /* 断电：正在响的那一段在最后一个边沿结束 */
      power: (on) => { if (!on) { if (spans.duration.on) spans.close(); meter.reset(); } },
    };
  },
};
