/**
 * [INPUT]: 一份 iter-builder 实现（--impl 指向其仓库根）、独立 ITERB_HOME（--home）、fixtures/ 下的 4 个 ESP32-S3 样本。
 * [OUTPUT]: 每个（样本 × 步骤）一行 NDJSON 写到 --out：墙钟耗时、构建次数、各次运行耗时、结果摘要（串口 + 断言 + 探针 + 设备终态的 sha256）。
 * [POS]: scripts/bench-s3 的测试流程脚本（本机验收工具，不进 npm test）；模拟桌面端“一次仿真验证”：设备编译 1 次 + 自由观测 1 次 + 每个脉冲各一次“按 / 不按”对照。
 *        实现有 prepareSimulation 时走“构建一次、多次运行”，否则每次运行都由 simulate 自己构建（修改前的行为）。
 *        不是单元测试（文件名不以 .test.mjs 结尾，npm test 不会收进来）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const IMPL = path.resolve(arg('impl'));
const HOME = path.resolve(arg('home'));
const OUT = path.resolve(arg('out'));
const LABEL = arg('label', path.basename(IMPL));
const ROUND = Number(arg('round', '1'));
const ONLY = arg('only', '')?.split(',').filter(Boolean);
const COLD = process.argv.includes('--cold');

/* 与桌面端相同：设备编译与仿真都只给板卡（esp32:esp32:esp32s3），菜单由 iterb 按引擎补 */
const SIM_FQBN = 'esp32:esp32:esp32s3';
const DEVICE_FQBN = SIM_FQBN;

/* 样本：电路设备 + 验收场景（观测窗口 baselineMs，脉冲 = 按键 + 保持 + 稳定，before 是先行按键） */
const btn = (id, pin) => ({ id, type: 'button', pins: { pin }, to: 'gnd', pull: 'none' });
const FIXTURES = {
  busy: {
    devices: [btn('btn', 'GPIO4'), { id: 'led', type: 'led', pins: { pin: 'GPIO5' } }],
    probe: { device: 'led', path: 'on' }, baselineMs: 1000,
    pulses: [{ device: 'btn', holdMs: 150, settleMs: 300 }, { device: 'btn', holdMs: 150, settleMs: 300 }],
  },
  idle: {
    devices: [btn('btn', 'GPIO4'), { id: 'led', type: 'led', pins: { pin: 'GPIO5' } }],
    probe: { device: 'led', path: 'on' }, baselineMs: 1000,
    pulses: [{ device: 'btn', holdMs: 150, settleMs: 300 }, { device: 'btn', holdMs: 150, settleMs: 300 }],
  },
  heartband: {
    devices: [btn('btn', 'GPIO1'), { id: 'oled', type: 'ssd1306', pins: { sda: 'GPIO5', scl: 'GPIO6' }, address: 0x3c },
      { id: 'hr', type: 'max30102', pins: { sda: 'GPIO5', scl: 'GPIO6' }, address: 0x57 }],
    probe: { device: 'oled', path: 'frame.sha256' }, baselineMs: 3000,
    pulses: [{ device: 'btn', holdMs: 150, settleMs: 500 }, { device: 'btn', holdMs: 150, settleMs: 500 }],
  },
  tetris: {
    devices: [btn('center', 'GPIO1'), btn('down', 'GPIO2'), btn('left', 'GPIO3'), btn('right', 'GPIO4'), btn('rotate', 'GPIO43'),
      { id: 'lcd', type: 'st7789', pins: { sck: 'GPIO7', mosi: 'GPIO9', dc: 'GPIO44', cs: 'GPIO5', rst: 'GPIO8' }, width: 170, height: 320, xOffset: 35 }],
    probe: { device: 'lcd', path: 'frame.sha256' }, baselineMs: 500,
    pulses: [{ device: 'center', holdMs: 120, settleMs: 300 },
      { device: 'left', holdMs: 120, settleMs: 300, before: [{ device: 'center', holdMs: 120, releaseMs: 250 }] }],
  },
};

/* 一次验证的全部运行：自由观测 + 每个脉冲的“按 / 不按”。shift 只挪刺激时刻（步骤 4：只改场景） */
function verifyRuns(fx, shift = 0) {
  const runs = [{ name: 'observe', stimuli: [], durationMs: fx.baselineMs + shift }];
  let t = fx.baselineMs + shift; const pre = [];
  for (const [i, p] of fx.pulses.entries()) {
    for (const b of p.before ?? []) { pre.push({ at: `${t}ms`, device: b.device, action: 'hold', ms: b.holdMs }); t += b.holdMs + b.releaseMs; }
    const end = t + p.holdMs + p.settleMs;
    runs.push({ name: `pulse${i + 1}-press`, stimuli: [...pre, { at: `${t}ms`, device: p.device, action: 'hold', ms: p.holdMs }], durationMs: end });
    runs.push({ name: `pulse${i + 1}-control`, stimuli: [...pre], durationMs: end });
    pre.push({ at: `${t}ms`, device: p.device, action: 'hold', ms: p.holdMs });
    t = end;
  }
  return runs;
}

const circuitOf = (fx, run) => ({
  devices: fx.devices, stimuli: run.stimuli,
  probes: [{ ...fx.probe, from: 0, to: `${run.durationMs}ms`, every: '50ms' }],
});

const sha = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16);
/* 结果摘要：串口、探针取值、断言、设备终态（去掉事件流里的时间戳无关项不需要——同一固件同一场景应逐值一致） */
/* 串口从应用开始算：二级引导的 load/entry 行随 Flash 模式（QIO / DIO）的引导程序不同而不同，属于预期差异，其后的应用输出必须逐字一致 */
const appSerial = (text) => { const m = /^entry 0x[0-9a-f]+\r?$/m.exec(text); return m ? text.slice(m.index + m[0].length) : text; };
const digestOf = (r) => ({
  serial: sha(appSerial(r.serial)),
  /* 探针比取值不比时刻：采样时刻落在引擎批次边界上，固件字节（如嵌入的构建路径）不同就会差几微秒，取值才是行为 */
  probes: sha((r.probes ?? []).map((p) => p.values.map((v) => v.value))), probeTimes: sha((r.probes ?? []).map((p) => p.values.map((v) => v.us))), checks: sha(r.checks ?? []),
  devices: sha(Object.fromEntries(Object.entries(r.devices ?? {}).map(([k, d]) => [k, d.state]))),
  simulatedMs: r.simulatedMs, stoppedBy: r.stoppedBy, unsupported: (r.unsupported ?? []).map((u) => `${u.device}:${u.code}`),
});

async function editSketch(sketchDir, value) {
  const file = path.join(sketchDir, `${path.basename(sketchDir)}.ino`);
  const text = await fs.readFile(file, 'utf8');
  await fs.writeFile(file, text.replace(/static const int benchEdit = \d+;/, `static const int benchEdit = ${value};`));
}

async function main() {
  process.env.ITERB_HOME = HOME;
  const api = await import(pathToFileURL(path.join(IMPL, 'src', 'index.mjs')).href);
  let builds = 0;
  const ctx = await api.createContext({ env: process.env, onEvent: (e) => { if (e.type === 'step' && /^build /.test(e.message ?? '')) builds++; } });
  const split = typeof api.prepareSimulation === 'function';
  const work = path.join(HOME, 'bench-work');
  if (COLD) await fs.rm(path.join(HOME, 'cache'), { recursive: true, force: true });
  await fs.rm(work, { recursive: true, force: true });
  const out = await fs.open(OUT, 'a');
  for (const name of Object.keys(FIXTURES).filter((n) => !ONLY?.length || ONLY.includes(n))) {
    const fx = FIXTURES[name];
    /* 与桌面端相同：每个项目的 sketch 都叫 main、在同一相对位置（arduino-esp32 的 core 编译命令带 sketch 目录，
     * 桌面端各项目因此共用 core 缓存）；构建目录仍按项目分开 */
    const sketch = path.join(work, 'project', 'main');
    await fs.rm(sketch, { recursive: true, force: true });
    await fs.mkdir(sketch, { recursive: true });
    await fs.copyFile(path.join(HERE, 'fixtures', name, `${name}.ino`), path.join(sketch, 'main.ino'));
    const steps = [['1-cold', 0, 0], ['2-unchanged', 0, 0], ['3-edit-line', 1, 0], ['4-scenario-only', 1, 200]];
    for (const [step, edit, shift] of steps) {
      if (edit) await editSketch(sketch, edit);
      builds = 0;
      const t0 = performance.now(); const phases = {};
      let t = performance.now();
      await api.build(ctx, { sketch, fqbn: DEVICE_FQBN, buildDir: path.join(work, `${name}-device-build`) });
      phases.deviceBuildMs = Math.round(performance.now() - t);
      const simBuildDir = path.join(work, `${name}-sim-build`);
      let artifact = null;
      if (split) {
        t = performance.now();
        artifact = await api.prepareSimulation(ctx, { sketch, fqbn: SIM_FQBN, buildDir: simBuildDir, wired: true });
        phases.prepareMs = Math.round(performance.now() - t);
      }
      const runs = [];
      for (const run of verifyRuns(fx, shift)) {
        t = performance.now();
        const req = { sketch, fqbn: SIM_FQBN, buildDir: simBuildDir, circuit: circuitOf(fx, run), duration: `${run.durationMs}ms`, unsupported: 'report' };
        const r = await api.simulate(ctx, artifact ? { ...req, artifact } : req);
        runs.push({ run: run.name, ms: Math.round(performance.now() - t), ...digestOf(r) });
      }
      const row = { label: LABEL, split, round: ROUND, fixture: name, step, wallMs: Math.round(performance.now() - t0), builds, ...phases, runs };
      await out.write(`${JSON.stringify(row)}\n`);
      console.log(`${LABEL} r${ROUND} ${name} ${step}: ${(row.wallMs / 1000).toFixed(1)}s builds=${builds} runs=[${runs.map((x) => (x.ms / 1000).toFixed(1)).join(', ')}]`);
    }
  }
  await out.close();
}

main().catch((e) => { console.error(e?.stack ?? e); if (e?.details) console.error(JSON.stringify(e.details).slice(0, 2000)); process.exit(1); });
