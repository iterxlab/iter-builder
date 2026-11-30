/**
 * [INPUT]: --mode build|run|profile、--impl <iter-builder 树>、--fixture <chip/name>[,…]（build 可多个，run / profile 一个）、--sketches 与 --builds 根目录、
 *          --virtual-ms、--platform、--out <json>，run 时可加 --full（把完整结果写进输出，供两边逐项比对）；ITERB_HOME 由 compare.mjs 给。
 * [OUTPUT]: --out 写一个 JSON：
 *           build → {built: [{fixture, ms}]}；
 *           run → {fixture, wallMs, cpuMs, simulatedMs, eventCount, digest, full?} 或 {fixture, error: {code, message, gap}}（iterb 的 IterError 如实记下，交给 compare.mjs 判失败）；
 *           profile → {fixture, totalWallMs, batchWallPct, idlePct, top: [{name, virtualMs}]}（idlePct：批后 0 号核在空闲任务或停在等中断——RISC-V 按 PC 前一条是 wfi 认，替身等主机回复的 WFI 也算）。
 * [POS]: scripts/bench-esp 的单边执行器：compare.mjs 为每次（树 × 样本 × 轮）起一个新进程跑它，进程只加载 --impl 那棵树的 src/index.mjs，
 *        电路与场景一律取本脚本所在树的 scripts/bench-e7/fixtures.mjs（两边跑同一份场景）。计时只包住 simulate 一次调用（构建已在 build 阶段做完，run 里的 prepareSimulation 只是取产物）。
 *        profile 给 esp-emu 的 WasmEmulator.prototype.run_until / run_batch 套一层计时（做法同 bench-e7/idle.mjs），只读 cycles / hart_pc，不改变固件执行；剖析运行不进中位数。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { PROFILE_TOP, digestOf, parseFixtures, resultOf } from './lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { values: opt } = parseArgs({
  options: {
    mode: { type: 'string' }, impl: { type: 'string' }, fixture: { type: 'string' },
    sketches: { type: 'string' }, builds: { type: 'string' }, 'virtual-ms': { type: 'string' },
    platform: { type: 'string' }, out: { type: 'string' }, full: { type: 'boolean', default: false },
  },
  strict: true,
});
for (const k of ['mode', 'impl', 'fixture', 'sketches', 'builds', 'platform', 'out']) if (!opt[k]) throw new Error(`side.mjs: missing --${k}`);

const { FIXTURES, circuitOf } = await import(pathToFileURL(path.join(HERE, '..', 'bench-e7', 'fixtures.mjs')).href);
const IMPL = path.resolve(opt.impl);
const api = await import(pathToFileURL(path.join(IMPL, 'src', 'index.mjs')).href);
const ctx = await api.createContext({ env: process.env, onEvent: () => {} });
const fixtures = parseFixtures(opt.fixture.split(','), Object.keys(FIXTURES));

/* 与桌面端相同：sketch 都叫 main；sketch 目录两边共用（#line 路径相同），构建目录按树分开 */
const placeOf = (f) => {
  const project = FIXTURES[f.name].fixture ?? f.name;
  return { sketch: path.join(opt.sketches, f.chip, project, 'main'), buildDir: path.join(opt.builds, f.chip, project) };
};
const prepare = (f) => {
  const { sketch, buildDir } = placeOf(f);
  return api.prepareSimulation(ctx, { sketch, fqbn: f.fqbn, platformVersion: opt.platform, buildDir, wired: true });
};
const durationOf = (f) => FIXTURES[f.name].duration ?? `${Number(opt['virtual-ms'])}ms`;

/* 一次 simulate：断言没过（SIM_EXPECTATION_FAILED）照样有完整结果；其余 IterError 记成 error 交给比对层，非 IterError 是本工具或实现的缺陷，直接抛出 */
async function simulateOnce(f, artifact, onDeviceEvent) {
  const { sketch } = placeOf(f);
  try {
    return { r: await api.simulate(ctx, { sketch, fqbn: f.fqbn, artifact, circuit: circuitOf(FIXTURES[f.name]), duration: durationOf(f), unsupported: 'report', onDeviceEvent }) };
  } catch (e) {
    if (!(e instanceof api.IterError)) throw e;
    if (e.code === 'SIM_EXPECTATION_FAILED') return { r: e.details };
    return { error: { code: e.code, message: e.message, gap: e.details?.gap ?? null } };
  }
}

async function build() {
  const built = [];
  for (const f of fixtures) {
    const t0 = performance.now();
    await prepare(f);
    built.push({ fixture: f.id, ms: Math.round(performance.now() - t0) });
  }
  return { built };
}

async function run() {
  const [f] = fixtures;
  const artifact = await prepare(f);
  const events = [];
  const cpu0 = process.cpuUsage(); const t0 = performance.now();
  const { r, error } = await simulateOnce(f, artifact, (e) => events.push(e));
  const wallMs = performance.now() - t0; const c = process.cpuUsage(cpu0);
  if (error) return { fixture: f.id, wallMs, error };
  const res = resultOf(r, events);
  return { fixture: f.id, wallMs, cpuMs: (c.user + c.system) / 1000, simulatedMs: r.simulatedMs, eventCount: events.length, digest: digestOf(res), ...(opt.full ? { full: res } : {}) };
}

/* 空闲：FreeRTOS 空闲任务与等待中断（RISC-V 的 wfi、Xtensa 的 waiti 都包在 esp_cpu_wait_for_intr 一类函数里）；与 bench-e7/idle.mjs 同一张表 */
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

async function profile() {
  const [f] = fixtures;
  const engine = await import(pathToFileURL(path.join(IMPL, 'src', 'sim', 'engines', 'espemu.mjs')).href);
  const { elfFunctions } = await import(pathToFileURL(path.join(IMPL, 'src', 'sim', 'esp', 'link-audit.mjs')).href);
  const { functionAt } = await import(pathToFileURL(path.join(IMPL, 'src', 'sim', 'esp', 'cpu-trace.mjs')).href);
  /* 引擎实际用的那份模块（esp-emu 1.2.0 起胶水层由引擎载入、日志接到运行日志）；更早的树直接用安装目录里的 esp_emu.js */
  const mod = engine.espEmuModule ? await engine.espEmuModule(ctx) : await import(pathToFileURL((await engine.ensureEspEmu(ctx)).js).href);
  const artifact = await prepare(f);
  const elfFile = path.join(placeOf(f).buildDir, 'main.ino.elf');
  const functions = elfFunctions(await fs.readFile(elfFile));
  const acc = { idle: 0, all: 0, wallMs: 0, perUs: null, fns: new Map() };
  /* 引擎每批调用的那个方法（esp-emu 1.1.0 起 run_until，之前 run_batch）：批后 0 号核 PC 所在函数记这一批实际前进的周期 */
  for (const method of ['run_until', 'run_batch']) {
    const original = mod.WasmEmulator.prototype[method];
    if (!original) continue;
    mod.WasmEmulator.prototype[method] = function timed(n) {
      const c0 = this.cycles(); const t0 = performance.now();
      const out = original.call(this, n);
      acc.wallMs += performance.now() - t0;
      const pc = this.hart_pc(0) >>> 0;
      const fn = functionAt(functions, pc) ?? '(no symbol)';
      const advanced = Math.max(0, this.cycles() - c0);
      acc.all += advanced; if (IDLE.test(fn) || waitingForInterrupt(this, pc)) acc.idle += advanced;
      acc.fns.set(fn, (acc.fns.get(fn) ?? 0) + advanced);
      acc.perUs = this.cycles_per_us();
      return out;
    };
  }
  const t0 = performance.now();
  const { error } = await simulateOnce(f, artifact, () => {});
  const totalWallMs = performance.now() - t0;
  if (error) return { fixture: f.id, error };
  if (!acc.perUs) throw new Error(`profile ${f.id}: no run_until / run_batch call was seen; the engine no longer drives esp-emu through these methods`);
  const top = [...acc.fns].sort((a, b) => b[1] - a[1]).slice(0, PROFILE_TOP).map(([name, cycles]) => ({ name, virtualMs: cycles / acc.perUs / 1000 }));
  return { fixture: f.id, totalWallMs, batchWallPct: (100 * acc.wallMs) / totalWallMs, idlePct: acc.all ? (100 * acc.idle) / acc.all : 0, top };
}

const modes = { build, run, profile };
if (!modes[opt.mode]) throw new Error(`side.mjs: --mode must be one of ${Object.keys(modes).join(', ')}`);
if (opt.mode !== 'build' && fixtures.length !== 1) throw new Error(`side.mjs: --mode ${opt.mode} takes exactly one fixture`);
await fs.writeFile(opt.out, JSON.stringify(await modes[opt.mode]()));
