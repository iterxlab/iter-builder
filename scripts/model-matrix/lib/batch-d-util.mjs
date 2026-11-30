/**
 * [INPUT]: simulate 结果里设备 state（intervals、frame 等）。
 * [OUTPUT]: near(a, b, tol)；runsOk(intervals, {count, onMs, gapMs, minMs}) 检查开关量区间表；rgbFrameDiff(frame, pixels) 比对 RGB565 帧（其余像素须为 0）。
 * [POS]: scripts/model-matrix 批次 D（输出 / 显示）用例 verify 的共用助手。
 * [PROTOCOL]: 变更时更新此头部，然后检查 scripts/AGENTS.md
 */
export const near = (a, b, tol) => typeof a === 'number' && Math.abs(a - b) <= tol;

/* 取时长 ≥ minMs 的区间（滤掉 PWM 等短脉冲），核对段数、每段时长与段间隔 */
export function runsOk(intervals, { count, onMs, gapMs, minMs = 0 }) {
  const list = (intervals ?? []).filter((x) => x.ms >= minMs);
  const head = list.slice(0, count);
  const problems = [];
  if (list.length < count) problems.push(`only ${list.length} intervals ≥ ${minMs} ms`);
  head.forEach((x, i) => {
    if (onMs && !near(x.ms, onMs[0], onMs[1])) problems.push(`#${i} on ${x.ms} ms, want ${onMs[0]}±${onMs[1]}`);
    if (gapMs && i > 0) { const g = x.atMs - (head[i - 1].atMs + head[i - 1].ms); if (!near(g, gapMs[0], gapMs[1])) problems.push(`#${i} gap ${g} ms, want ${gapMs[0]}±${gapMs[1]}`); }
  });
  return { ok: problems.length === 0, detail: problems.length ? problems.join('; ') : head.map((x) => `${x.atMs}+${x.ms}`).join(' ') };
}

export function rgbFrameDiff(frame, pixels) {
  if (!frame?.data) return { ok: false, detail: 'no frame' };
  const got = Buffer.from(frame.data, 'base64');
  const want = Buffer.alloc(frame.width * frame.height * 2);
  for (const [x, y, c] of pixels) want.writeUInt16BE(c, (y * frame.width + x) * 2);
  const diffs = [];
  for (let i = 0; i < want.length && diffs.length < 8; i += 2) {
    if (got.readUInt16BE(i) !== want.readUInt16BE(i)) { const p = i / 2; diffs.push(`(${p % frame.width},${Math.floor(p / frame.width)}) got 0x${got.readUInt16BE(i).toString(16)} want 0x${want.readUInt16BE(i).toString(16)}`); }
  }
  return { ok: diffs.length === 0 && got.length === want.length, detail: diffs.length ? diffs.join(' ') : `${frame.width}x${frame.height} ok` };
}
