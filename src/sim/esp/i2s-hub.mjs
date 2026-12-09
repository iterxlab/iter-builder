/**
 * [INPUT]: 无依赖。
 * [OUTPUT]: 对外提供 I2sHub：固件替身与 I2S 设备模型之间的样本枢纽（configure、write、read、onWrite、onRead）。
 * [POS]: sim/esp 的 I2S 汇合点；把线上字节按配置解成 16 位样本交设备，把设备样本按配置编回字节交固件，位宽与声道只在这里出现。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
const toSample16 = { 8: (b, i) => b.readInt8(i) << 8, 16: (b, i) => b.readInt16LE(i), 24: (b, i) => (b.readIntLE(i, 3) >> 8), 32: (b, i) => b.readInt32LE(i) >> 16 };
const fromSample16 = { 8: (b, i, v) => b.writeInt8(v >> 8, i), 16: (b, i, v) => b.writeInt16LE(v, i), 24: (b, i, v) => b.writeIntLE(v << 8, i, 3), 32: (b, i, v) => b.writeInt32LE(v << 16, i) };

export class I2sHub {
  /* slotBits：标准模式每个声道槽的位宽（AUTO 时等于 bits），只用来算 BCLK */
  config = { rate: 0, bits: 16, channels: 2, slotBits: 16 };
  writers = [];
  reader = null;

  configure(config) { this.config = config; }

  onWrite(listener) { this.writers.push(listener); }

  /* 麦克风只占一个声道；立体声配置下另一声道线上就是 0（经典 ESP32 的 DMA 永远是立体声，单声道靠固件丢弃一路） */
  onRead(reader, channel = 0) { this.reader = reader; this.readChannel = channel; }

  write(bytes) {
    const { rate, bits, channels } = this.config;
    const step = bits >> 3;
    const count = Math.floor(bytes.length / step);
    const samples = new Array(count);
    if (bits === 16) {
      for (let i = 0, o = 0; i < count; i++, o += 2) samples[i] = ((bytes[o] | (bytes[o + 1] << 8)) << 16) >> 16;
    } else if (bits === 32) {
      for (let i = 0, o = 0; i < count; i++, o += 4) samples[i] = ((bytes[o + 2] | (bytes[o + 3] << 8)) << 16) >> 16;
    } else if (bits === 24) {
      for (let i = 0, o = 0; i < count; i++, o += 3) samples[i] = ((bytes[o + 1] | (bytes[o + 2] << 8)) << 16) >> 16;
    } else if (bits === 8) {
      for (let i = 0; i < count; i++) samples[i] = (bytes[i] << 24) >> 16;
    } else {
      const fn = toSample16[bits];
      for (let i = 0, o = 0; i < count; i++, o += step) samples[i] = fn(bytes, o);
    }
    const writers = this.writers;
    for (let i = 0; i < writers.length; i++) writers[i]({ rate, channels, samples });
  }

  read(byteCount) {
    const { bits, channels } = this.config;
    const step = bits >> 3;
    const out = Buffer.alloc(byteCount);
    const samples = this.reader?.(Math.floor(byteCount / (step * channels))) ?? [];
    const len = samples.length;
    if (!len) return out;
    const slot = Math.min(this.readChannel, channels - 1);
    const stride = channels * step;
    let off = slot * step;
    if (bits === 16) {
      for (let i = 0; i < len; i++, off += stride) {
        const v = samples[i];
        out[off] = v & 0xff; out[off + 1] = (v >> 8) & 0xff;
      }
    } else if (bits === 32) {
      for (let i = 0; i < len; i++, off += stride) {
        const v = samples[i];
        out[off + 2] = v & 0xff; out[off + 3] = (v >> 8) & 0xff;
      }
    } else if (bits === 24) {
      for (let i = 0; i < len; i++, off += stride) {
        const v = samples[i];
        out[off + 1] = v & 0xff; out[off + 2] = (v >> 8) & 0xff;
      }
    } else if (bits === 8) {
      for (let i = 0; i < len; i++, off += stride) out[off] = (samples[i] >> 8) & 0xff;
    } else {
      const fn = fromSample16[bits];
      for (let i = 0; i < len; i++, off += stride) fn(out, off, samples[i]);
    }
    return out;
  }
}
