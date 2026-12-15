/**
 * [INPUT]: 依赖 McuPort 的 driverAt 与定时器。
 * [OUTPUT]: 对外提供 PwmTrains（同频同分辨率的连续 PWM 在周期起点采纳最新占空比）、RmtTrains（各引脚的有序 RMT 发送，定时生效并可取消）、playRmt（一次 RMT 波形）、bytesToSymbols（IDF 字节编码器的位型展开）。
 * [POS]: sim/esp 的波形合成；ESP 引擎没有周期精确的 GPIO，LEDC/RMT 的波形却是确定的，这里按理想时刻回放到引脚上，舵机、LED、灯带、扬声器不需要知道波形从哪来。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
const RMT_SYMBOL_BYTES = 4;

/* 一路 PWM：占空比 0 或 100% 没有边沿，直接定电平；其余逐周期排两个边沿，时间戳用理想时刻 */
export class PwmTrains {
  constructor(port) { this.port = port; this.trains = new Map(); }

  set(pin, freq, duty, res) {
    const current = this.trains.get(pin);
    const full = 2 ** res;
    // 运行中的高电平有自己的下降时刻。重启计时会把已输出的部分叠加到新脉宽上。
    if (current && current.freq === freq && current.res === res && duty > 0 && duty < full) {
      current.duty = duty;
      return;
    }
    this.stop(pin);
    if (!freq || !res || duty <= 0) { this.port.driver(pin, 0, null); return; }
    if (duty >= full) { this.port.driver(pin, 1, null); return; }
    const periodUs = 1e6 / freq;
    const { port } = this;
    const train = { freq, duty, res, periodUs, highUs: 0, at: port.nowUs(), cancel: null, onFall: null, onRise: null };
    train.onFall = () => {
      port.driverAt(pin, 0, null, train.at + train.highUs);
      train.at += periodUs;
      train.cancel = port.at(train.at, train.onRise);
    };
    train.onRise = () => {
      train.highUs = periodUs * (train.duty / full);
      port.driverAt(pin, 1, null, train.at);
      train.cancel = port.at(train.at + train.highUs, train.onFall);
    };
    this.trains.set(pin, train);
    train.onRise();
  }

  stop(pin) {
    if (this.trains.size === 0) return;
    const t = this.trains.get(pin);
    if (t) { t.cancel?.(); this.trains.delete(pin); }
  }

  stopAll() { for (const pin of [...this.trains.keys()]) this.stop(pin); }
}

/* IDF rmt_bytes_encoder：每个数据位换成 bit0 或 bit1 这个符号；线上只传位型和原始字节 */
export function bytesToSymbols(bit0, bit1, msbFirst, bytes) {
  const len = bytes.length;
  const out = Buffer.allocUnsafe(len * 8 * RMT_SYMBOL_BYTES);
  const b00 = bit0 & 0xff; const b01 = (bit0 >>> 8) & 0xff; const b02 = (bit0 >>> 16) & 0xff; const b03 = (bit0 >>> 24) & 0xff;
  const b10 = bit1 & 0xff; const b11 = (bit1 >>> 8) & 0xff; const b12 = (bit1 >>> 16) & 0xff; const b13 = (bit1 >>> 24) & 0xff;
  let at = 0;
  if (msbFirst) {
    for (let j = 0; j < len; j++) {
      const byte = bytes[j];
      for (let shift = 7; shift >= 0; shift--, at += RMT_SYMBOL_BYTES) {
        if ((byte >> shift) & 1) { out[at] = b10; out[at + 1] = b11; out[at + 2] = b12; out[at + 3] = b13; }
        else { out[at] = b00; out[at + 1] = b01; out[at + 2] = b02; out[at + 3] = b03; }
      }
    }
  } else {
    for (let j = 0; j < len; j++) {
      const byte = bytes[j];
      for (let shift = 0; shift < 8; shift++, at += RMT_SYMBOL_BYTES) {
        if ((byte >> shift) & 1) { out[at] = b10; out[at + 1] = b11; out[at + 2] = b12; out[at + 3] = b13; }
        else { out[at] = b00; out[at + 1] = b01; out[at + 2] = b02; out[at + 3] = b03; }
      }
    }
  }
  return out;
}

/* RMT 符号：duration0:15 level0:1 duration1:15 level1:1（小端 32 位），时长以 tick 计。 */
function sumRmtTicks(symbols) {
  let ticks = 0;
  const limit = symbols.length - (symbols.length & 3);
  for (let i = 0; i < limit; i += RMT_SYMBOL_BYTES) {
    const v = (symbols[i] | (symbols[i + 1] << 8) | (symbols[i + 2] << 16) | (symbols[i + 3] << 24)) >>> 0;
    ticks += (v & 0x7fff) + ((v >>> 16) & 0x7fff);
  }
  return ticks;
}

/* Each pin has just one pending edge timer. Queued frames start after the previous
 * frame's end-of-transmission level, even when both edges have the same timestamp. */
export class RmtTrains {
  constructor(port) { this.port = port; this.trains = new Map(); }

  play(pin, tickHz, symbols, startUs = this.port.nowUs()) {
    let train = this.trains.get(pin);
    const fresh = !train;
    if (fresh) {
      train = { frames: [], frameHead: 0, endUs: startUs, cancel: null, curLevel: 0, curAt: 0, onStep: null, onEnd: null };
      train.onStep = () => {
        this.port.driverAt(pin, train.curLevel, null, train.curAt);
        this.schedule(pin, train);
      };
      train.onEnd = () => {
        const f = train.frames[train.frameHead];
        this.port.driverAt(pin, 0, null, f.endUs);
        train.frames[train.frameHead++] = undefined;
        if (train.frameHead === train.frames.length) { train.frames.length = 0; train.frameHead = 0; }
        this.schedule(pin, train);
      };
    }
    const start = Math.max(startUs, train.endUs); const tickUs = 1e6 / tickHz;
    const ticks = sumRmtTicks(symbols);
    train.endUs = start + ticks * tickUs;
    const limit = symbols.length - (symbols.length & 3);
    train.frames.push({ symbols, limit, offset: 0, half: 0, word: 0, start, tickUs, ticks: 0, endUs: train.endUs });
    if (fresh) {
      this.trains.set(pin, train);
      this.schedule(pin, train);
    }
    return train.endUs;
  }

  schedule(pin, train) {
    const frame = train.frames[train.frameHead];
    if (!frame) { this.trains.delete(pin); return; }
    let level = 0;
    let duration = 0;
    while (duration === 0) {
      if (frame.half === 0) {
        if (frame.offset >= frame.limit) {
          train.cancel = this.port.at(frame.endUs, train.onEnd);
          return;
        }
        const syms = frame.symbols;
        const off = frame.offset;
        const v = (syms[off] | (syms[off + 1] << 8) | (syms[off + 2] << 16) | (syms[off + 3] << 24)) >>> 0;
        frame.word = v;
        frame.offset = off + RMT_SYMBOL_BYTES;
        frame.half = 1;
        duration = v & 0x7fff;
        if (duration) level = (v >>> 15) & 1;
      } else {
        const v = frame.word;
        frame.half = 0;
        duration = (v >>> 16) & 0x7fff;
        if (duration) level = v >>> 31;
      }
    }
    const at = frame.start + frame.ticks * frame.tickUs;
    frame.ticks += duration;
    train.curLevel = level;
    train.curAt = at;
    train.cancel = this.port.at(at, train.onStep);
  }

  /* release(pin)：停下后是否释放这只脚的驱动（固件复位释放、但 gpio_hold_en 锁住的脚不放；关电与入睡由端口 / 睡眠逻辑统一处理，不在这里放） */
  stopAll(release = () => false) {
    const pins = [...this.trains.keys()].filter(release);
    for (const train of this.trains.values()) train.cancel?.();
    this.trains.clear();
    if (pins.length) this.port.drivers(pins.map((pin) => [pin, null, null]));
  }
}

export function playRmt(port, pin, tickHz, symbols, startUs) {
  return new RmtTrains(port).play(pin, tickHz, symbols, startUs);
}
