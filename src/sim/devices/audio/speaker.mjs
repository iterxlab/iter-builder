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
    let boundary = (this.index + 1) * sampleUs;
    while (us >= boundary) {
      if (this.fill === 0 && this.level === 0 && this.area === 0 && this.prevIn === 0 && Math.abs(this.prevOut) < 1e-9) {
        const remaining = Math.floor(us / sampleUs) - this.index;
        const fullBlocks = Math.floor(remaining / this.blockSize);
        if (fullBlocks > 0) {
          const skip = fullBlocks * this.blockSize;
          this.samples += skip;
          this.silent += skip;
          this.index += skip;
          this.cursor = this.index * sampleUs;
          this.prevOut *= Math.pow(DC_POLE, skip);
          boundary = (this.index + 1) * sampleUs;
          continue;
        }
      }
      this.area += this.level * (boundary - this.cursor);
      this.push(this.area / sampleUs);
      this.area = 0; this.cursor = boundary; this.index++;
      boundary = (this.index + 1) * sampleUs;
    }
    this.area += this.level * (us - this.cursor);
    this.cursor = us;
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
