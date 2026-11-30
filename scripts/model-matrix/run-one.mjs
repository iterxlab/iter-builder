/**
 * [INPUT]: --case <id> --board <uno|c3|s3> --out <结果 JSON> [--work <目录>] [--keep]；ITERB_HOME 指向已装平台与库的存储。
 * [OUTPUT]: 一个组合（模型用例 × 板）的结果 JSON：编译（失败给编译器首条错误）、仿真（停止原因、错误码、boot）、串口判定、断言、
 *           每个设备的 unmodeled 计数与事件、i2c 总线上库实际访问的寄存器 / 命令、墙钟分段耗时，以及归类 category 与原因。
 * [POS]: scripts/model-matrix 的单组合执行器；run.mjs 为每个组合起一个独立进程调用它（进程隔离：一个组合崩溃或泄漏不影响下一个）。
 *        只读设备模型与引擎、不改它们；判定严格按用例写的期望值与容差，不放宽。
 * [PROTOCOL]: 变更时更新此头部，然后检查 scripts/AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BOARDS } from './boards.mjs';
import { loadCases, caseLibs } from './cases.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..', '..');
const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const CASE = arg('case');
const BOARD = arg('board');
const OUT = path.resolve(arg('out'));
const WORK = path.resolve(arg('work', path.join(HERE, '.work')));
const KEEP = process.argv.includes('--keep');

const hex = (n) => `0x${Number(n).toString(16).padStart(2, '0')}`;
const firstError = (text) => {
  const lines = String(text ?? '').split(/\r?\n/);
  const i = lines.findIndex((l) => /\b(fatal )?error\b/i.test(l) && !/^\s*\d+\s*\|/.test(l));
  return i >= 0 ? lines[i].trim() : null;
};

/* 串口 "MM <tag> v1 v2 ..." → {tag: [字符串值...]}，同一 tag 取第一次 */
function parseLines(serial) {
  const tags = {};
  for (const line of serial.split(/\r?\n/)) {
    const m = /^MM (\S+)(.*)$/.exec(line.trim());
    if (!m || m[1] in tags) continue;
    tags[m[1]] = m[2].trim() ? m[2].trim().split(/\s+/) : [];
  }
  return tags;
}

function compareValues(c, tags) {
  const out = [];
  for (const [tag, want] of Object.entries(c.expect ?? {})) {
    const got = tags[tag];
    const tolSpec = Array.isArray(c.tol) ? c.tol : c.tol?.[tag];
    if (!got) { out.push({ tag, ok: false, want, got: null, why: `no "MM ${tag}" line` }); continue; }
    const items = want.map((w, i) => {
      const g = got[i];
      if (g === undefined) return { i, ok: false, want: w, got: null };
      if (typeof w === 'string') return { i, ok: g === w, want: w, got: g };
      const tol = Array.isArray(tolSpec) ? (tolSpec[i] ?? 0) : (tolSpec ?? 0);
      const n = Number(g);
      return { i, ok: Number.isFinite(n) && Math.abs(n - w) <= tol, want: w, got: g, tol };
    });
    const extra = got.length !== want.length;
    out.push({ tag, ok: items.every((x) => x.ok) && !extra, want, got, items: items.filter((x) => !x.ok), ...(extra ? { why: `expected ${want.length} values, got ${got.length}` } : {}) });
  }
  return out;
}

async function stage(c) {
  const name = c.sketch ?? c.id;
  const src = path.join(HERE, 'sketches', name);
  const dir = path.join(WORK, `${c.id}-${BOARD}`);
  await fs.rm(dir, { recursive: true, force: true });
  const sketch = path.join(dir, name);
  await fs.cp(src, sketch, { recursive: true });
  await fs.copyFile(path.join(HERE, 'common', 'mm_pins.h'), path.join(sketch, 'mm_pins.h'));
  return { dir, sketch, buildDir: path.join(dir, 'build') };
}

async function main() {
  const t0 = performance.now();
  const board = BOARDS[BOARD];
  if (!board) throw new Error(`unknown board ${BOARD}`);
  const c = (await loadCases()).find((x) => x.id === CASE);
  if (!c) throw new Error(`unknown case ${CASE}`);
  const pins = board.pins;
  const libs = caseLibs(c, BOARD);
  const rec = {
    case: c.id, model: c.model, board: BOARD, fqbn: board.fqbn, platformVersion: board.platformVersion, libs,
    started: new Date().toISOString(), compile: null, sim: null, values: [], serialChecks: [], checks: [], devices: {},
    unmodeled: { count: 0, events: [] }, bus: null, warnings: [], unsupported: [], timing: {},
  };
  const api = await import(pathToFileURL(path.join(ROOT, 'src', 'index.mjs')).href);
  const ctx = await api.createContext({ quiet: true, env: process.env, onEvent: () => {} });
  const { dir, sketch, buildDir } = await stage(c);

  /* 1. 编译（仿真版：ESP 接电路时带替身）*/
  let artifact = null;
  const tb = performance.now();
  try {
    artifact = await api.prepareSimulation(ctx, { sketch, fqbn: board.fqbn, platformVersion: board.platformVersion, wired: true, buildDir, lockedLibraries: libs });
    rec.compile = { ok: true };
  } catch (e) {
    const stderr = e.details?.stderr ?? '';
    rec.compile = { ok: false, code: e.code ?? null, message: String(e.message ?? e).slice(0, 600), firstError: firstError(stderr) ?? firstError(e.message), stderrTail: String(stderr).slice(0, 3000) };
  }
  rec.timing.compileMs = Math.round(performance.now() - tb);

  /* 2. 仿真 */
  if (artifact) {
    const device = { id: 'part', ...c.device(pins, BOARD) };
    const devices = [device, ...(c.extra?.(pins, BOARD) ?? [])];
    if (c.monitor === 'i2c') devices.push({ id: 'bus', type: 'i2c-monitor', pins: { sda: pins.SDA, scl: pins.SCL }, keep: 16 });
    const circuit = { devices, stimuli: c.stimuli?.(pins, BOARD) ?? [], expect: c.checks?.(pins, BOARD) ?? [] };
    const control = {};
    const steps = [...(c.change ? [{ on: '^MM first\\b[^\\r\\n]*\\r?\\n', send: { action: 'set', ...c.change } }] : []), ...(c.steps ?? [])]
      .map((s) => ({ re: new RegExp(s.on, 'm'), send: { device: 'part', ...s.send }, sentAtSerial: null }));
    let serial = '';
    const kinds = {};
    const busWrites = {};
    const onSerial = (chunk) => {
      serial += chunk;
      for (const s of steps) {
        if (s.sentAtSerial !== null) continue;
        if (!s.re.test(serial)) break;            // 依序：前一步没命中不看后一步
        try { control.send(s.send); s.sentAtSerial = serial.length; } catch (e) { s.error = `${e.code ?? ''} ${e.message}`; s.sentAtSerial = -1; }
      }
    };
    const onDeviceEvent = (e) => {
      const key = `${e.device ?? '-'}:${e.kind}`;
      kinds[key] = (kinds[key] ?? 0) + 1;
      if (e.kind === 'unmodeled' && rec.unmodeled.events.length < 40) rec.unmodeled.events.push({ us: e.us, device: e.device, data: e.data });
      if (e.device === 'bus' && e.kind === 'transaction') {
        const t = e.data; const a = hex(t.address);
        const b = (busWrites[a] ??= { acked: 0, nacked: 0, pointers: {}, writes: [], reads: 0 });
        b[t.ack ? 'acked' : 'nacked']++;
        if (!t.ack) return;
        if (t.write && t.bytes.length) {
          b.pointers[hex(t.bytes[0])] = (b.pointers[hex(t.bytes[0])] ?? 0) + 1;
          if (t.bytes.length > 1) {
            const w = t.bytes.slice(0, 8).map(hex).join(' ') + (t.bytes.length > 8 ? ` …(${t.bytes.length})` : '');
            if (!b.writes.includes(w) && b.writes.length < 40) b.writes.push(w);
          }
        } else if (!t.write) b.reads++;
      }
    };
    const ts = performance.now();
    let r = null;
    try {
      r = await api.simulate(ctx, { artifact, circuit, duration: c.duration ?? '6s', until: 'MM done', unsupported: 'report', control, onSerial, onDeviceEvent });
      rec.sim = { ok: true };
    } catch (e) {
      if (e.code === 'SIM_EXPECTATION_FAILED' && e.details) { r = e.details; rec.sim = { ok: true, expectationFailed: true }; }
      else rec.sim = { ok: false, code: e.code ?? null, message: String(e.message ?? e).slice(0, 800), details: JSON.stringify(e.details ?? null)?.slice(0, 1500) };
    }
    rec.timing.simMs = Math.round(performance.now() - ts);
    rec.steps = steps.map((s) => ({ on: s.re.source, sent: s.sentAtSerial !== null && s.sentAtSerial >= 0, error: s.error }));
    rec.eventKinds = kinds;
    if (Object.keys(busWrites).length) rec.bus = busWrites;
    if (r) {
      serial = r.serial ?? serial;
      rec.sim = { ...rec.sim, engine: r.engine, stoppedBy: r.stoppedBy, simulatedMs: r.simulatedMs, boot: r.boot ? { setup: r.boot.setup, level: r.boot.level, restarts: r.boot.restarts?.length ?? 0, panics: r.boot.panics ?? [] } : null };
      rec.warnings = (r.warnings ?? []).map((w) => ({ driver: w.driver, message: String(w.message).slice(0, 300) }));
      rec.unsupported = r.unsupported ?? [];
      rec.checks = (r.checks ?? []).map((k) => ({ device: k.device ?? k.pin, path: k.path, ok: k.ok, actual: JSON.stringify(k.actual)?.slice(0, 200), level: k.level, code: k.code, firstAt: k.firstAt }));
      for (const [id, d] of Object.entries(r.devices ?? {})) {
        const s = d.state ?? {};
        const um = typeof s.unmodeled === 'number' ? s.unmodeled : (Array.isArray(s.unmodeled) ? s.unmodeled.length : null);
        rec.devices[id] = { type: d.type, level: d.level, via: d.via, powered: d.powered, unmodeled: um, state: JSON.stringify(s, (k, v) => (k === 'data' && typeof v === 'string' && v.length > 64 ? `<${v.length} b64>` : v)).slice(0, 1500) };
        if (id !== 'bus' && um) rec.unmodeled.count += um;
      }
      rec.unmodeled.count = Math.max(rec.unmodeled.count, rec.unmodeled.events.filter((e) => e.device !== 'bus').length);
    }
    rec.serial = serial.slice(0, 4000);
    const tags = parseLines(serial);
    rec.values = compareValues(c, tags);
    rec.serialChecks = (c.serial ?? []).map((p) => ({ pattern: p, ok: new RegExp(p, 'm').test(serial) }));
    rec.done = 'done' in tags;
    /* 用例自带的结果核对（如显存像素、引脚状态），拿完整结果 r；抛错算核对失败 */
    if (c.verify) {
      try { rec.verify = (r ? await c.verify(r, pins, BOARD, tags) : [{ what: 'verify', ok: false, detail: 'no result' }]) ?? []; }
      catch (e) { rec.verify = [{ what: 'verify', ok: false, detail: `threw ${e.message}` }]; }
      rec.verify = rec.verify.map((v) => ({ what: v.what, ok: Boolean(v.ok), detail: v.detail === undefined ? undefined : String(typeof v.detail === 'string' ? v.detail : JSON.stringify(v.detail)).slice(0, 400) }));
    }
    rec.mmFail = tags.fail ? tags.fail.join(' ') : null;
  }
  rec.timing.wallMs = Math.round(performance.now() - t0);
  rec.category = classify(rec);
  await fs.writeFile(OUT, JSON.stringify(rec));
  if (!KEEP) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
}

/* 归类（优先级从高到低）：compile-fail → no-data（读不到 / 运行失败 / 断言不过）→ unmodeled（全部通过但模型报了 unmodeled）→ pass */
function classify(rec) {
  const reasons = [];
  if (!rec.compile?.ok) return { kind: 'compile-fail', reasons: [rec.compile?.firstError ?? rec.compile?.message ?? 'build failed'] };
  if (!rec.sim?.ok) reasons.push(`simulate threw ${rec.sim?.code}: ${rec.sim?.message}`);
  for (const u of rec.unsupported ?? []) reasons.push(`unsupported ${u.device}: ${u.code} ${u.reason ?? ''}`);
  if (rec.sim?.ok && rec.sim.boot && rec.sim.boot.setup === false) reasons.push('firmware never reached setup()');
  if (rec.mmFail) reasons.push(`sketch reported failure: ${rec.mmFail}`);
  if (rec.sim?.ok && !rec.done) reasons.push(`no "MM done" (stoppedBy ${rec.sim.stoppedBy}, ${rec.sim.simulatedMs} ms)`);
  for (const v of rec.values ?? []) if (!v.ok) reasons.push(`value ${v.tag}: want [${v.want}] got [${v.got ?? '-'}]${v.why ? ` (${v.why})` : ''}`);
  for (const s of rec.serialChecks ?? []) if (!s.ok) reasons.push(`serial /${s.pattern}/ not seen`);
  for (const v of rec.verify ?? []) if (!v.ok) reasons.push(`verify ${v.what} failed${v.detail ? `: ${v.detail}` : ''}`);
  for (const k of rec.checks ?? []) if (k.ok === false) reasons.push(`check ${k.device}.${k.path} failed (actual ${k.actual})`);
  for (const k of rec.checks ?? []) if (k.ok === null) reasons.push(`check ${k.device}.${k.path} unverifiable (${k.code})`);
  for (const s of rec.steps ?? []) if (!s.sent) reasons.push(`stimulus after /${s.on}/ never sent${s.error ? `: ${s.error}` : ''}`);
  if (reasons.length) return { kind: 'no-data', reasons, unmodeled: rec.unmodeled.count };
  if (rec.unmodeled.count > 0) return { kind: 'unmodeled', reasons: [...new Set(rec.unmodeled.events.map((e) => JSON.stringify(e.data)))].slice(0, 8) };
  return { kind: 'pass', reasons: [] };
}

main().catch(async (e) => {
  await fs.writeFile(OUT, JSON.stringify({ case: CASE, board: BOARD, crashed: true, error: String(e.stack ?? e).slice(0, 2000), category: { kind: 'runner-error', reasons: [String(e.message ?? e)] } })).catch(() => {});
  process.exitCode = 1;
});
