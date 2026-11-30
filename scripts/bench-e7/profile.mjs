/**
 * [INPUT]: node --cpu-prof 写出的 .cpuprofile 文件（命令行参数，可多个）。
 * [OUTPUT]: 每个文件：按自身时间排序的前 N 个函数（--top，缺省 12），以及若干关注函数的包含时间（自身 + 被它调用的全部），都给占总采样时间的百分比。
 * [POS]: scripts/bench-e7 的剖析汇总（E7 第 3 步“前 5 个热点并量化占比”）；只读 profile，不跑仿真。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const args = process.argv.slice(2);
const topAt = args.indexOf('--top');
const TOP = topAt >= 0 ? Number(args.splice(topAt, 2)[1]) : 12;
/* 关注的调用点（包含时间）：WASM 的 CPU 批、各 WASM 接口、运行循环、定时器、时间窗与探针的采样、深拷贝、行协议、帧编码、事件发布 */
const FOCUS = [
  'run_until', 'run_batch', 'wifi_tx_drain', 'needs_restart', 'cycles', 'hart_pc', 'step', 'runPort', 'fireDue', 'at', 'retarget',
  'sample', 'structuredClone', 'readPath', 'state', 'view', 'feed', 'frame', 'publish', 'sha256', 'encode', 'toString', 'onEvent', 'sink',
];

const label = (f) => `${f.functionName || '(anonymous)'} ${f.url ? path.basename(f.url.replace(/^file:\/\/\//, '')) : ''}:${f.lineNumber + 1}`;

for (const file of args) {
  const prof = JSON.parse(await fs.readFile(file, 'utf8'));
  const byId = new Map(prof.nodes.map((n) => [n.id, n]));
  const parent = new Map();
  for (const n of prof.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
  const self = new Map();
  const dt = prof.timeDeltas;
  let total = 0;
  for (let i = 0; i < prof.samples.length; i++) {
    const d = dt[i + 1] ?? 0; total += d;
    self.set(prof.samples[i], (self.get(prof.samples[i]) ?? 0) + d);
  }
  const selfByFn = new Map();
  for (const [id, t] of self) { const k = label(byId.get(id).callFrame); selfByFn.set(k, (selfByFn.get(k) ?? 0) + t); }
  /* 包含时间：一个样本对它调用栈上每个不同的关注函数名各记一次 */
  const incl = new Map();
  for (const [id, t] of self) {
    const seen = new Set();
    for (let cur = id; cur !== undefined; cur = parent.get(cur)) {
      const name = byId.get(cur).callFrame.functionName;
      if (FOCUS.includes(name) && !seen.has(name)) { seen.add(name); incl.set(name, (incl.get(name) ?? 0) + t); }
    }
  }
  const pct = (t) => `${(100 * t / total).toFixed(1)}%`;
  console.log(`\n== ${file}: ${(total / 1e6).toFixed(1)} s sampled`);
  console.log('  self time:');
  for (const [k, t] of [...selfByFn].sort((a, b) => b[1] - a[1]).slice(0, TOP)) console.log(`    ${pct(t).padStart(6)}  ${(t / 1000).toFixed(0).padStart(6)} ms  ${k}`);
  console.log('  inclusive time of focus functions:');
  for (const [k, t] of [...incl].sort((a, b) => b[1] - a[1])) console.log(`    ${pct(t).padStart(6)}  ${(t / 1000).toFixed(0).padStart(6)} ms  ${k}`);
}
