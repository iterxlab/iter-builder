/**
 * [INPUT]: simulate 结果里显示设备的 state.frame（mono1-msb-rows 或 rgb565be，data 为 base64）。
 * [OUTPUT]: monoFrom(points, w, h) 期望单色显存；frameDiff(frame, expected) 比对并给出前几个不同的像素；rgbAt(frame, x, y)。
 * [POS]: scripts/model-matrix 用例 verify 的共用像素工具。
 * [PROTOCOL]: 变更时更新此头部，然后检查 scripts/AGENTS.md
 */
export function monoFrom(points, w, h) {
  const stride = Math.ceil(w / 8); const b = Buffer.alloc(stride * h);
  for (const [x, y] of points) b[y * stride + (x >> 3)] |= 0x80 >> (x & 7);
  return b;
}
export const monoRect = (x0, y0, w, h) => { const pts = []; for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) pts.push([x, y]); return pts; };
export function monoDiff(frame, expected) {
  if (!frame?.data) return { ok: false, detail: 'no frame' };
  const got = Buffer.from(frame.data, 'base64');
  const stride = Math.ceil(frame.width / 8);
  const diffs = [];
  for (let y = 0; y < frame.height && diffs.length < 8; y++) for (let x = 0; x < frame.width && diffs.length < 8; x++) {
    const bit = (buf) => (buf[y * stride + (x >> 3)] >> (7 - (x & 7))) & 1;
    if (bit(got) !== bit(expected)) diffs.push(`(${x},${y}) got ${bit(got)}`);
  }
  const lit = [...got].reduce((n, v) => n + v.toString(2).split('1').length - 1, 0);
  return { ok: diffs.length === 0 && got.length === expected.length, detail: diffs.length ? `lit ${lit}; first diffs ${diffs.join(' ')}` : `lit ${lit}` };
}
export function rgbAt(frame, x, y) {
  const b = Buffer.from(frame.data, 'base64');
  return b.readUInt16BE((y * frame.width + x) * 2);
}
export function rgbCount(frame, value) {
  const b = Buffer.from(frame.data, 'base64'); let n = 0;
  for (let i = 0; i < b.length; i += 2) if (b.readUInt16BE(i) === value) n++;
  return n;
}
