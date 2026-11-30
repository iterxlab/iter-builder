/**
 * [INPUT]: 依赖 ./link-audit 的 elfFunctions（ELF 函数符号表）；esp-emu WasmEmulator 的 num_harts() / hart_pc(hart)。
 * [OUTPUT]: 对外提供 functionAt(functions, pc) → name|null、createCpuTrace({functions, every, depth}) → {sample(emu), report()}，
 *           report() → {level: 'sampled', every, samples, harts: [{hart, pc, function}], hot: [{hart, function, share}], recent: [{hart, pcs}]}。
 * [POS]: sim/esp 的 CPU 采样诊断（simulate 的 cpu: true，只在 esp-emu 上）：每批指令之后记下各核 PC，环形缓冲只留最近 depth 次，
 *        结束时给出各核最后的 PC 与所在函数、最近窗口里的热点函数、最近的原始 PC（交给 addr2line 定位到行）。
 *        它回答“固件卡在哪”：卡在 setup() 里某个调用、或忙等在某个循环时，热点就是那段代码。只读模拟器状态，不改变固件的执行与时钟；
 *        不开时引擎里不创建它，运行路径上只有一个空值判断。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const hex = (n) => `0x${(n >>> 0).toString(16).padStart(8, '0')}`;
const HOT = 5;
const RECENT = 16;

/* 按地址排序的函数表上二分：PC 落在 [addr, addr + size) 里才算该函数，落在函数之间（ROM、未带符号的代码）为 null */
export function functionAt(functions, pc) {
  let lo = 0; let hi = functions.length - 1; let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (functions[mid].addr <= pc) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  const f = functions[found];
  return f && pc < f.addr + f.size ? f.name : null;
}

/* every：两次采样之间的指令数（引擎的批大小），只用于结果里说明采样密度 */
export function createCpuTrace({ functions, every, depth = 512 }) {
  const ring = []; let next = 0; let total = 0;
  return {
    sample(emu) {
      const pcs = [];
      for (let h = 0; h < emu.num_harts(); h++) pcs.push(emu.hart_pc(h) >>> 0);
      if (ring.length < depth) ring.push(pcs); else ring[next] = pcs;
      next = (next + 1) % depth; total++;
    },
    report() {
      const window = ring.length < depth ? ring : [...ring.slice(next), ...ring.slice(0, next)];
      const last = window.at(-1) ?? [];
      const harts = last.map((pc, hart) => ({ hart, pc: hex(pc), function: functionAt(functions, pc) }));
      const hot = []; const recent = [];
      for (let hart = 0; hart < last.length; hart++) {
        const pcs = window.map((s) => s[hart]).filter((pc) => pc !== undefined);
        const counts = new Map();
        for (const pc of pcs) { const name = functionAt(functions, pc) ?? hex(pc); counts.set(name, (counts.get(name) ?? 0) + 1); }
        const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, HOT);
        for (const [name, n] of top) hot.push({ hart, function: name, share: +(n / pcs.length).toFixed(3) });
        recent.push({ hart, pcs: pcs.slice(-RECENT).map(hex) });
      }
      return { level: 'sampled', every, samples: window.length, total, harts, hot, recent };
    },
  };
}
