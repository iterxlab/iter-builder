/**
 * [INPUT]: 一份 iter-builder 实现（--impl 指向其仓库根，缺省为本仓库；--builder 是构建产物的实现，缺省为本仓库，对照旧实现时两边运行同一份固件字节）、ITERB_HOME（--home，需已装 esp32 平台与 fixtures 用到的库）、fixtures/ 下 4 个真实 ESP32-C3 工程（第 4 轮一句话交付的盆栽、手环、时钟、贪吃蛇）。
 * [OUTPUT]: 每个（工程 × 次）一行 NDJSON 写到 --out：墙钟、宿主 CPU（user + system）、结果摘要（events、devices.state、checks、probes、random、串口、firmware、boot、sleep 各自的 sha256）；
 *           --results 把每个工程第一次运行的完整结果（同一组字段）写成 JSON，--ref 与一份旧的 --results 逐项比对，任何一项不同即退出码 1。
 * [POS]: scripts/bench-e7 的测速工具（E7 引擎热点剖析，本机验收工具，不进 npm test）：无头 simulate 5 s 虚拟时间、接真实电路，场景形状与桌面端方案 A（shared scenario）相同——
 *        步界（boundaries）上的 at 探针、步内不带 every 的时间窗断言（缺省 1 ms 网格）。构建一次（prepareSimulation），之后每次只运行同一产物。
 *        node --cpu-prof 跑它即可得到火焰图（--runs 1 --only <name>）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const IMPL = path.resolve(arg('impl', path.join(HERE, '..', '..')));
/* 构建产物的实现：缺省就是本仓库。对照旧实现时两边必须跑同一份固件字节（替身源码路径进了固件，路径不同就差一批周期），所以旧实现只运行、不构建 */
const BUILDER = path.resolve(arg('builder', path.join(HERE, '..', '..')));
const HOME = arg('home') && path.resolve(arg('home'));
const OUT = arg('out') && path.resolve(arg('out'));
const RESULTS = arg('results') && path.resolve(arg('results'));
const REF = arg('ref') && path.resolve(arg('ref'));
const WORK = path.resolve(arg('work', path.join(HERE, '.work')));
const LABEL = arg('label', path.basename(IMPL));
const RUNS = Number(arg('runs', '5'));
const DURATION = arg('duration', '5s');
const ONLY = arg('only', '')?.split(',').filter(Boolean);
const FQBN = arg('fqbn', 'esp32:esp32:esp32c3');
const PLATFORM = arg('platform', '3.3.11');
const { FIXTURES, circuitOf } = await import(pathToFileURL(path.join(HERE, 'fixtures.mjs')).href);
/* 逐项相同的对象（events、devices 的 state、checks、probes、random、串口、firmware、boot、sleep、停止原因与仿真时长）与其摘要：与 scripts/bench-esp 共用一份定义 */
const { resultOf, digestOf } = await import(pathToFileURL(path.join(HERE, '..', 'bench-esp', 'lib.mjs')).href);

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

async function main() {
  if (HOME) process.env.ITERB_HOME = HOME;
  const api = await import(pathToFileURL(path.join(IMPL, 'src', 'index.mjs')).href);
  const builder = await import(pathToFileURL(path.join(BUILDER, 'src', 'index.mjs')).href);
  const ctx = await api.createContext({ env: process.env, onEvent: () => {} });
  const buildCtx = await builder.createContext({ env: process.env, onEvent: () => {} });
  const out = OUT ? await fs.open(OUT, 'a') : null;
  const ref = REF ? JSON.parse(await fs.readFile(REF, 'utf8')) : null;
  const kept = {};
  const summary = [];
  let mismatch = false;
  for (const name of Object.keys(FIXTURES).filter((n) => (ONLY?.length ? ONLY.includes(n) : !FIXTURES[n].extra))) {
    const fx = FIXTURES[name];
    /* 与桌面端相同：sketch 都叫 main；构建目录按工程分开，产物只构建一次 */
    const project = fx.fixture ?? name;
    const sketch = path.join(WORK, project, 'main');
    await fs.mkdir(sketch, { recursive: true });
    await fs.copyFile(path.join(HERE, 'fixtures', project, 'main.ino'), path.join(sketch, 'main.ino'));
    const artifact = await builder.prepareSimulation(buildCtx, { sketch, fqbn: FQBN, platformVersion: PLATFORM, buildDir: path.join(WORK, project, 'sim-build'), wired: true });
    const circuit = circuitOf(fx);
    const walls = []; const cpus = [];
    for (let run = 0; run < RUNS; run++) {
      const events = []; const powerWall = [];
      const cpu0 = process.cpuUsage(); const t0 = performance.now();
      /* 主控上下电事件到达时的墙钟：断电这一段花了多少墙钟（不进结果比对） */
      const onDeviceEvent = (e) => { events.push(e); if (e.kind === 'power') powerWall.push(Math.round(performance.now() - t0)); };
      const r = await api.simulate(ctx, { sketch, fqbn: FQBN, artifact, circuit, duration: fx.duration ?? DURATION, unsupported: 'report', onDeviceEvent })
        .catch((e) => { if (e?.code === 'SIM_EXPECTATION_FAILED') return e.details; throw e; });
      const wallMs = performance.now() - t0; const c = process.cpuUsage(cpu0);
      /* esp-emu 1.0.0 时期空闲快进闹钟的事实（结果的 clock.idleFastForward；1.1.0 起的实现与其余引擎没有），对照旧实现时照样记下 */
      const alarm = r.clock?.idleFastForward;
      const cpuMs = (c.user + c.system) / 1000;
      const res = resultOf(r, events);
      const digest = digestOf(res);
      if (run === 0) kept[name] = res;
      walls.push(wallMs); cpus.push(cpuMs);
      const row = { label: LABEL, fixture: name, run, wallMs: Math.round(wallMs), cpuMs: Math.round(cpuMs), simulatedMs: r.simulatedMs, events: events.length, ...(alarm ? { alarm } : {}), ...(powerWall.length ? { powerWallMs: powerWall } : {}), digest };
      out?.write(`${JSON.stringify(row)}\n`);
      console.log(`${LABEL} ${name} #${run}: wall ${(wallMs / 1000).toFixed(2)} s, cpu ${(cpuMs / 1000).toFixed(2)} s, ${events.length} events, checks ${res.checks.map((x) => x.ok).join('/')}${powerWall.length ? `, power events at wall ${powerWall.join('/')} ms` : ''}${alarm ? `, idle fast-forward ${JSON.stringify(alarm)}` : ''}`);
      if (run > 0 && JSON.stringify(digest) !== JSON.stringify(digestOf(kept[name]))) {
        mismatch = true;
        console.error(`${name} #${run} differs from #0 in the same process: ${Object.keys(digest).filter((k) => digest[k] !== digestOf(kept[name])[k]).join(', ')}`);
      }
    }
    if (ref?.[name]) {
      const theirs = digestOf(ref[name]); const ours = digestOf(kept[name]);
      const diff = Object.keys(ours).filter((k) => ours[k] !== theirs[k]);
      if (diff.length) { mismatch = true; console.error(`${name}: differs from --ref in ${diff.join(', ')}`); } else console.log(`${name}: identical to --ref (${Object.keys(ours).join(', ')})`);
    }
    summary.push({ fixture: name, medianWallMs: Math.round(median(walls)), medianCpuMs: Math.round(median(cpus)) });
  }
  await out?.close();
  if (RESULTS) await fs.writeFile(RESULTS, JSON.stringify(kept));
  console.table(summary);
  const mean = summary.reduce((s, x) => s + x.medianWallMs, 0) / summary.length;
  console.log(`${LABEL}: mean of medians ${(mean / 1000).toFixed(2)} s`);
  if (mismatch) process.exit(1);
}

main().catch((e) => { console.error(e?.stack ?? e); if (e?.details) console.error(JSON.stringify(e.details).slice(0, 2000)); process.exit(1); });
