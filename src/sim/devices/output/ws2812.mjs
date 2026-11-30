/**
 * [INPUT]: 依赖 ../define 的 int、oneOf、num；时序依据 WS2812B 公开数据手册（T0H 0.4µs、T1H 0.8µs、复位低电平 ≥50µs）。
 * [OUTPUT]: 对外提供 ws2812 设备定义。
 * [POS]: sim/devices/output 的灯带；只认 DIN 边沿，位翻转、PIO、定时器产生的波形走同一解码；高脉宽超过上限记帧错误并丢弃到下次复位。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { int, num, oneOf, observe } from '../define.mjs';

const BIT_THRESHOLD_US = 0.6;
const MAX_HIGH_US = 5;

function pixelOf(bytes, offset, order) {
  const channel = {};
  for (let i = 0; i < order.length; i++) channel[order[i]] = bytes[offset + i];
  return order.length === 4 ? [channel.R, channel.G, channel.B, channel.W] : [channel.R, channel.G, channel.B];
}

export const ws2812 = {
  type: 'ws2812', needs: ['pulses'], pins: ['din'],
  observations: observe({array: 'pixels', number: 'frames errors'}),
  params: { count: int(1, 4096), order: oneOf(['GRB', 'RGB', 'BRG', 'RBG', 'GBR', 'BGR', 'GRBW', 'RGBW'], 'GRB'), resetUs: num(1, 1000, 50) },
  create(io) {
    const { count, order, resetUs } = io.params;
    const width = order.length; const capacity = count * width;
    let bytes = new Uint8Array(capacity); let shown = new Array(count).fill(null).map(() => new Array(width).fill(0));
    let n = 0; let cur = 0; let bits = 0; let riseUs = null; let lastFallUs = 0; let armed = false; let bad = false; let frames = 0; let errors = 0;
    const clearLatch = () => { n = 0; cur = 0; bits = 0; bad = false; };
    const latch = () => {
      if (n > 0 && !bad) {
        for (let i = 0; i * width < n && i < count; i++) shown[i] = pixelOf(bytes, i * width, order);
        frames++;
        io.emit('pixels', { pixels: shown, frames });
      }
      clearLatch();
    };
    const armLatch = (due) => {
      if (armed) return;
      armed = true;
      io.at(due, () => {
        armed = false;
        if (io.level('din') === 1) return; // The next falling edge arms a fresh timer.
        const resetAt = lastFallUs + resetUs;
        if (due < resetAt) { armLatch(resetAt); return; }
        latch();
      });
    };
    const takeBit = (highUs) => {
      if (highUs > MAX_HIGH_US) { if (!bad) errors++; bad = true; return; }
      cur = (cur << 1) | (highUs >= BIT_THRESHOLD_US ? 1 : 0);
      if (++bits < 8) return;
      if (n < capacity) bytes[n++] = cur;
      cur = 0; bits = 0;
    };
    io.onPin('din', (level, us) => {
      /* 复位低电平按波形时刻判断：波形可能成批到达，定时器还没轮到时下一帧已经来了 */
      if (level === 1) { if (us - lastFallUs >= resetUs) latch(); riseUs = us; return; }
      if (riseUs === null) return;
      takeBit(us - riseUs); riseUs = null; lastFallUs = us; armLatch(us + resetUs);
    });
    return {
      state: () => ({ pixels: shown, frames, errors }),
      power: (on) => { if (!on) { clearLatch(); bytes = new Uint8Array(capacity); shown = shown.map(() => new Array(width).fill(0)); } },
    };
  },
};
