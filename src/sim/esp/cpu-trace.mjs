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
  let numHarts = 0;
  let ring = null;
  let count = 0;
  let next = 0;
  let total = 0;
  return {
    sample(emu) {
      if (ring === null) {
        numHarts = emu.num_harts();
        ring = new Uint32Array(depth * numHarts);
      }
      const base = next * numHarts;
      for (let h = 0; h < numHarts; h++) ring[base + h] = emu.hart_pc(h) >>> 0;
      if (count < depth) count++;
      next++;
      if (next === depth) next = 0;
      total++;
    },
    report() {
      if (count === 0) return { level: 'sampled', every, samples: 0, total, harts: [], hot: [], recent: [] };
      const start = count < depth ? 0 : next;
      const lastSlot = (next === 0 ? depth : next) - 1;
      const lastBase = lastSlot * numHarts;
      const pcName = new Map();
      const resolveName = (pc) => {
        let name = pcName.get(pc);
        if (name === undefined) {
          name = functionAt(functions, pc) ?? hex(pc);
          pcName.set(pc, name);
        }
        return name;
      };
      const harts = new Array(numHarts);
      for (let h = 0; h < numHarts; h++) {
        const pc = ring[lastBase + h];
        harts[h] = { hart: h, pc: hex(pc), function: functionAt(functions, pc) };
      }
      const hot = [];
      const recent = [];
      const recentStart = Math.max(0, count - RECENT);
      for (let hart = 0; hart < numHarts; hart++) {
        const counts = new Map();
        const recentPcs = [];
        for (let i = 0; i < count; i++) {
          const slot = (start + i) % depth;
          const pc = ring[slot * numHarts + hart];
          const name = resolveName(pc);
          counts.set(name, (counts.get(name) ?? 0) + 1);
          if (i >= recentStart) recentPcs.push(hex(pc));
        }
        const top = [...counts].sort((a, b) => b[1] - a[1]).slice(0, HOT);
        for (const [name, n] of top) hot.push({ hart, function: name, share: +(n / count).toFixed(3) });
        recent.push({ hart, pcs: recentPcs });
      }
      return { level: 'sampled', every, samples: count, total, harts, hot, recent };
    },
  };
}
