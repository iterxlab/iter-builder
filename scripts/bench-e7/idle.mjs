/**
 * [INPUT]: 与 bench.mjs 相同的 fixtures 与 ITERB_HOME（--home）；bench.mjs 先跑过一次（.work/ 下有各工程的仿真产物）。
 * [OUTPUT]: 每个工程一张表：醒着时每一批 run_until（旧实现 run_batch）按 0 号核批后 PC 归类（空闲 = FreeRTOS 空闲任务 / WAITI·WFI 等待中断：RISC-V 按 PC 前一条是 wfi 认，替身等回复的 WFI 也算；其余 = 执行），
 *           各类的批数、虚拟时间（cycles() 实际前进量 / cycles_per_us）、批的墙钟；外加批之外的宿主墙钟。
 * [POS]: scripts/bench-e7 的诊断工具（E7 第 4 项“醒着时的空闲”）：在同一进程里给 esp-emu 的 WasmEmulator.prototype.run_until / run_batch 套一层计时，
 *        再经公开的 simulate 跑同一电路与场景；只读模拟器状态（cycles、hart_pc），不改变固件的执行与时钟。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const IMPL = path.resolve(arg('impl', path.join(HERE, '..', '..')));
const HOME = path.resolve(arg('home'));
const WORK = path.resolve(arg('work', path.join(HERE, '.work')));
const ONLY = arg('only', '')?.split(',').filter(Boolean);
process.env.ITERB_HOME = HOME;

/* 空闲：FreeRTOS 空闲任务与等待中断（RISC-V 的 wfi 包在 esp_cpu_wait_for_intr / rv_utils_wait_for_intr 里） */
const IDLE = /^(prvIdleTask|esp_cpu_wait_for_intr|rv_utils_wait_for_intr|esp_pm_impl_waiti|cpu_hal_waiti|vApplicationIdleHook|esp_vApplicationIdleHook|prvCheckTasksWaitingTermination)$/;
/* 停在等中断：RISC-V 上 0 号核的 PC 正好在一条 wfi 之后（esp-emu 停在 WFI 时 PC 指向下一条指令，run_until 把这段等待直接快进，几乎不花墙钟）。
 * 按指令认而不按函数名：替身等主机回复的 WFI 内联在 waitRxByte（旧版 readRxByte）里，按名字归类会把这段快进的等待算成“执行”（2026-11-26 贪吃蛇的“九成在 readRxByte”就是它）。
 * Xtensa（S3）停在 WAITI 时的 PC 没有核实过，仍只按上面的函数名认 */
const WFI = 0x10500073;
const waitingForInterrupt = (emu, pc) => {
  if (typeof emu.read_memory !== 'function' || emu.is_xtensa()) return false;
  const m = emu.read_memory(pc - 4, 4);
  return m.length === 4 && ((m[0] | (m[1] << 8) | (m[2] << 16) | (m[3] << 24)) >>> 0) === WFI;
};

const api = await import(pathToFileURL(path.join(IMPL, 'src', 'index.mjs')).href);
const engine = await import(pathToFileURL(path.join(IMPL, 'src', 'sim', 'engines', 'espemu.mjs')).href);
const { elfFunctions } = await import(pathToFileURL(path.join(IMPL, 'src', 'sim', 'esp', 'link-audit.mjs')).href);
const { functionAt } = await import(pathToFileURL(path.join(IMPL, 'src', 'sim', 'esp', 'cpu-trace.mjs')).href);
const { FIXTURES, circuitOf } = await import(pathToFileURL(path.join(HERE, 'fixtures.mjs')).href);
const ctx = await api.createContext({ env: process.env, onEvent: () => {} });
/* 引擎实际用的那份模块（esp-emu 1.2.0 起胶水层由引擎载入、日志接到运行日志）；更早的树直接用安装目录里的 esp_emu.js */
const mod = engine.espEmuModule ? await engine.espEmuModule(ctx) : await import(pathToFileURL((await engine.ensureEspEmu(ctx)).js).href);

let current = null;
/* 引擎每批调用的那个方法（1.1.0 起 run_until，之前 run_batch）都套上同一层计时；cycles 记实际前进量（run_until 不越过请求，run_batch 在等中断时会越过） */
for (const method of ['run_until', 'run_batch']) {
  const original = mod.WasmEmulator.prototype[method];
  mod.WasmEmulator.prototype[method] = function run(n) {
    const c0 = this.cycles(); const t0 = performance.now();
    const out = original.call(this, n);
    const wall = performance.now() - t0;
    const pc = this.hart_pc(0) >>> 0;
    const fn = functionAt(current.functions, pc) ?? '(no symbol)';
    const kind = IDLE.test(fn) || waitingForInterrupt(this, pc) ? 'idle' : 'run';
    const advanced = Math.max(0, this.cycles() - c0);
    const k = current.by[kind]; k.batches++; k.cycles += advanced; k.advanced += advanced; k.wallMs += wall;
    current.fns.set(fn, (current.fns.get(fn) ?? 0) + advanced);
    current.perUs = this.cycles_per_us();
    return out;
  };
}

for (const name of Object.keys(FIXTURES).filter((n) => (ONLY?.length ? ONLY.includes(n) : !FIXTURES[n].extra))) {
  const sketch = path.join(WORK, name, 'main');
  const artifact = await api.prepareSimulation(ctx, { sketch, fqbn: 'esp32:esp32:esp32c3', platformVersion: '3.3.11', buildDir: path.join(WORK, name, 'sim-build'), wired: true });
  const elf = await fs.readFile(path.join(WORK, name, 'sim-build', 'main.ino.elf'));
  current = { functions: elfFunctions(elf), by: { idle: { batches: 0, cycles: 0, advanced: 0, wallMs: 0 }, run: { batches: 0, cycles: 0, advanced: 0, wallMs: 0 } }, fns: new Map(), perUs: 160 };
  const t0 = performance.now();
  await api.simulate(ctx, { sketch, fqbn: 'esp32:esp32:esp32c3', artifact, circuit: circuitOf(FIXTURES[name]), duration: '5s', unsupported: 'report' }).catch((e) => { if (e?.code !== 'SIM_EXPECTATION_FAILED') throw e; });
  const totalMs = performance.now() - t0;
  const { idle, run } = current.by;
  const vms = (k) => k.cycles / current.perUs / 1000;
  const batchWall = idle.wallMs + run.wallMs;
  console.log(`\n== ${name}: simulate ${totalMs.toFixed(0)} ms wall, run_batch ${batchWall.toFixed(0)} ms (${(100 * batchWall / totalMs).toFixed(1)}%), outside run_batch ${(totalMs - batchWall).toFixed(0)} ms`);
  for (const [kind, k] of Object.entries(current.by)) {
    console.log(`  ${kind}: ${k.batches} batches, virtual ${vms(k).toFixed(0)} ms (${(100 * vms(k) / (vms(idle) + vms(run))).toFixed(1)}%), run_batch wall ${k.wallMs.toFixed(0)} ms (${(1000 * k.wallMs / Math.max(1, k.batches)).toFixed(1)} µs/batch), cycles() advanced ${(100 * k.advanced / Math.max(1, k.cycles)).toFixed(1)}% of requested`);
  }
  console.log('  top functions by requested cycles:', [...current.fns].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([f, c]) => `${f} ${(c / current.perUs / 1000).toFixed(0)}ms`).join(', '));
}
