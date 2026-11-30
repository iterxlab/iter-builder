/**
 * [INPUT]: [--only id,id] [--boards uno,c3,s3] [--out out/results.jsonl] [--timeout-min 20] [--min-free-gb 2.5] [--no-report] [--retry-errors]；ITERB_HOME。
 * [OUTPUT]: 每个（用例 × 板）一行 JSONL（run-one.mjs 的结果 + 墙钟），已完成的组合跳过（可续跑）；整个模型 skip 与某板不适用的组合也各记一行（不运行）。
 *           跑完调用 report.mjs 生成 REPORT.md。进度写 stdout（每组合一行）。
 * [POS]: scripts/model-matrix 的批量跑器：严格串行，每个组合独立 node 进程；开跑前查可用物理内存，低于阈值就等（与同机其它仿真错开）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 scripts/AGENTS.md
 */
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BOARD_KEYS } from './boards.mjs';
import { loadCases, boardSkip, caseLibs } from './cases.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const ONLY = arg('only', '').split(',').filter(Boolean);
const BOARDS = arg('boards', BOARD_KEYS.join(',')).split(',').filter(Boolean);
const OUT = path.resolve(arg('out', path.join(HERE, 'out', 'results.jsonl')));
const TIMEOUT_MS = Number(arg('timeout-min', '20')) * 60_000;
const MIN_FREE_GB = Number(arg('min-free-gb', '2.5'));
const RETRY_ERRORS = process.argv.includes('--retry-errors');
const WORK = path.join(HERE, '.work');

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const freeGb = () => new Promise((resolve) => {
  execFile('powershell', ['-NoProfile', '-Command', '(Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory/1MB'], { windowsHide: true, timeout: 60_000 },
    (err, stdout) => resolve(err ? null : Number(String(stdout).trim())));
});

async function waitForMemory() {
  let waited = 0;
  for (;;) {
    const gb = await freeGb();
    if (gb === null || gb >= MIN_FREE_GB) return { freeGb: gb, waitedS: waited };
    if (waited % 300 === 0) log(`free memory ${gb.toFixed(2)} GB < ${MIN_FREE_GB} GB, waiting`);
    await new Promise((r) => setTimeout(r, 30_000));
    waited += 30;
  }
}

async function done() {
  const seen = new Map();
  if (!existsSync(OUT)) return seen;
  for (const line of (await fs.readFile(OUT, 'utf8')).split('\n')) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); seen.set(`${r.case}|${r.board}`, r); } catch { /* 截断的最后一行：重跑 */ }
  }
  return seen;
}

function runChild(id, board, out) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(HERE, 'run-one.mjs'), '--case', id, '--board', board, '--out', out, '--work', WORK],
      { env: process.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stderr = '';
    child.stdout.on('data', () => {});
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
    const timer = setTimeout(() => { child.kill('SIGKILL'); stderr += `\n[model-matrix] killed after ${TIMEOUT_MS / 60000} min`; }, TIMEOUT_MS);
    child.on('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal, stderr }); });
  });
}

async function main() {
  await fs.mkdir(path.dirname(OUT), { recursive: true });
  await fs.mkdir(WORK, { recursive: true });
  const cases = (await loadCases()).filter((c) => !ONLY.length || ONLY.includes(c.id));
  const seen = await done();
  const append = (rec) => fs.appendFile(OUT, JSON.stringify(rec) + '\n');
  const todo = [];
  for (const c of cases) for (const b of BOARDS) {
    const prev = seen.get(`${c.id}|${b}`);
    if (prev && !(RETRY_ERRORS && prev.category?.kind === 'runner-error')) continue;
    todo.push([c, b]);
  }
  log(`${cases.length} cases × ${BOARDS.length} boards; ${todo.length} combinations to run, ${seen.size} already in ${OUT}`);
  let i = 0;
  for (const [c, b] of todo) {
    i++;
    const base = { case: c.id, model: c.model, board: b, library: c.library ?? null, libs: caseLibs(c, b) };
    if (c.skip) { await append({ ...base, category: { kind: 'skipped', reasons: [c.skip] } }); continue; }
    const na = boardSkip(c, b);
    if (na) { await append({ ...base, category: { kind: 'n/a', reasons: [na] } }); continue; }
    const mem = await waitForMemory();
    const out = path.join(WORK, `${c.id}-${b}.result.json`);
    await fs.rm(out, { force: true });
    const t0 = Date.now();
    const { code, signal, stderr } = await runChild(c.id, b, out);
    const wallMs = Date.now() - t0;
    let rec;
    try { rec = JSON.parse(await fs.readFile(out, 'utf8')); }
    catch { rec = { case: c.id, board: b, crashed: true, category: { kind: 'runner-error', reasons: [`child exit ${code ?? signal}, no result file`] } }; }
    rec = { ...base, ...rec, library: c.library ?? null, exit: code ?? signal, stderrTail: code ? stderr.slice(-1500) : undefined, processWallMs: wallMs, memory: mem };
    await append(rec);
    await fs.rm(out, { force: true });
    await fs.rm(path.join(WORK, `${c.id}-${b}`), { recursive: true, force: true }).catch(() => {});
    log(`[${i}/${todo.length}] ${c.id} ${b}: ${rec.category?.kind} ${Math.round(wallMs / 1000)}s ${(rec.category?.reasons ?? []).slice(0, 1).join(' ').slice(0, 160)}`);
  }
  if (!process.argv.includes('--no-report')) {
    await new Promise((resolve) => spawn(process.execPath, [path.join(HERE, 'report.mjs'), '--in', OUT], { stdio: 'inherit' }).on('exit', resolve));
  }
  log('finished');
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
