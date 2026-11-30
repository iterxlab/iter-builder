/**
 * [INPUT]: 无依赖。
 * [OUTPUT]: 对外提供 serialTimeline({cap}) → {push(chunk, us), report()}：把固件串口输出按行切段，每段带首字符到达时的固件时刻 us；
 *           report() → {segments: [{us, text}], truncated}。各段 text 依次拼接与结果的 serial 逐字相同（含换行），所以宿主按场景步骤的时间区间切片断言即可。
 * [POS]: sim/world 的串口时间线；会话层在电路接上后（有 McuPort 时钟）记录，没有时钟的运行不产生时间线。
 *        时刻是字节交到主机时的固件时间：AVR / RP2040 / Renode 逐字节到达，ESP 族按 UART 批次到达，最多比固件写出晚一个运行时间片（约 3 ms）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
export function serialTimeline({ cap = 5000 } = {}) {
  const segments = []; let open = null; let truncated = false;
  return {
    push(chunk, us) {
      if (!chunk) return;
      let rest = String(chunk);
      while (rest) {
        if (!open) {
          if (segments.length >= cap) { truncated = true; return; }
          open = { us: Math.round(us), text: '' };
          segments.push(open);
        }
        const nl = rest.indexOf('\n');
        if (nl < 0) { open.text += rest; return; }
        open.text += rest.slice(0, nl + 1);
        open = null;
        rest = rest.slice(nl + 1);
      }
    },
    report: () => ({ segments: segments.map((s) => ({ ...s })), truncated }),
  };
}
