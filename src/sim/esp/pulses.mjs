/**
 * [INPUT]: 依赖 McuPort 的 driverAt 与定时器。
 * [OUTPUT]: 对外提供 PwmTrains、RmtTrains（各引脚的有序 RMT 发送，定时生效并可取消）、playRmt（一次 RMT 波形）、bytesToSymbols（IDF 字节编码器的位型展开）。
 * [POS]: sim/esp 的波形合成；ESP 引擎没有周期精确的 GPIO，LEDC/RMT 的波形却是确定的，这里按理想时刻回放到引脚上，舵机、LED、灯带、扬声器不需要知道波形从哪来。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
const RMT_SYMBOL_BYTES = 4;

/* 一路 PWM：占空比 0 或 100% 没有边沿，直接定电平；其余逐周期排两个边沿，时间戳用理想时刻 */
export class PwmTrains {
  constructor(port) { this.port = port; this.trains = new Map(); }

  set(pin, freq, duty, res) {
    const current = this.trains.get(pin);
    if (current?.freq === freq && current.duty === duty && current.res === res) return;
    this.stop(pin);
    const full = 2 ** res;
    if (!freq || !res || duty <= 0) { this.port.driver(pin, 0, null); return; }
    if (duty >= full) { this.port.driver(pin, 1, null); return; }
    const train = { freq, duty, res, periodUs: 1e6 / freq, highUs: (1e6 / freq) * (duty / full), at: this.port.nowUs(), cancel: null };
    this.trains.set(pin, train);
    this.period(pin, train);
  }

  period(pin, train) {
    const { port } = this;
    port.driverAt(pin, 1, null, train.at);
    train.cancel = port.at(train.at + train.highUs, () => {
      port.driverAt(pin, 0, null, train.at + train.highUs);
      train.at += train.periodUs;
      train.cancel = port.at(train.at, () => this.period(pin, train));
    });
  }

  stop(pin) { this.trains.get(pin)?.cancel?.(); this.trains.delete(pin); }

  stopAll() { for (const pin of [...this.trains.keys()]) this.stop(pin); }
}

/* IDF rmt_bytes_encoder：每个数据位换成 bit0 或 bit1 这个符号；线上只传位型和原始字节 */
export function bytesToSymbols(bit0, bit1, msbFirst, bytes) {
  const out = Buffer.alloc(bytes.length * 8 * RMT_SYMBOL_BYTES);
  let at = 0;
  for (const byte of bytes) {
    for (let i = 0; i < 8; i++, at += RMT_SYMBOL_BYTES) {
      const bit = (byte >> (msbFirst ? 7 - i : i)) & 1;
      out.writeUInt32LE(bit ? bit1 : bit0, at);
    }
  }
  return out;
}

/* RMT 符号：duration0:15 level0:1 duration1:15 level1:1（小端 32 位），时长以 tick 计。 */
function* rmtSteps(symbols) {
  for (let i = 0; i + RMT_SYMBOL_BYTES <= symbols.length; i += RMT_SYMBOL_BYTES) {
    const v = symbols.readUInt32LE(i);
    const first = v & 0x7fff; const second = (v >>> 16) & 0x7fff;
    if (first) yield [(v >>> 15) & 1, first];
    if (second) yield [v >>> 31, second];
  }
}

/* Each pin has just one pending edge timer. Queued frames start after the previous
 * frame's end-of-transmission level, even when both edges have the same timestamp. */
export class RmtTrains {
  constructor(port) { this.port = port; this.trains = new Map(); }

  play(pin, tickHz, symbols, startUs = this.port.nowUs()) {
    const train = this.trains.get(pin) ?? { frames: [], endUs: startUs, cancel: null };
    const start = Math.max(startUs, train.endUs); const tickUs = 1e6 / tickHz;
    let ticks = 0;
    for (const [, duration] of rmtSteps(symbols)) ticks += duration;
    train.endUs = start + ticks * tickUs;
    train.frames.push({ steps: rmtSteps(symbols), start, tickUs, ticks: 0, endUs: train.endUs });
    if (!this.trains.has(pin)) {
      this.trains.set(pin, train);
      this.schedule(pin, train);
    }
    return train.endUs;
  }

  schedule(pin, train) {
    const frame = train.frames[0];
    if (!frame) { this.trains.delete(pin); return; }
    const { value, done } = frame.steps.next();
    if (done) {
      train.cancel = this.port.at(frame.endUs, () => {
        this.port.driverAt(pin, 0, null, frame.endUs);
        train.frames.shift();
        this.schedule(pin, train);
      });
      return;
    }
    const [level, duration] = value;
    const at = frame.start + frame.ticks * frame.tickUs;
    frame.ticks += duration;
    train.cancel = this.port.at(at, () => {
      this.port.driverAt(pin, level, null, at);
      this.schedule(pin, train);
    });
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
