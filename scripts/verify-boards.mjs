#!/usr/bin/env node
/**
 * [INPUT]: 依赖 src/arduino/boards.json 的常用板卡清单、bin/iterb.mjs（子进程）、网络（按需安装平台）。
 * [OUTPUT]: 逐板编译验证报告（OK/FAIL、程序大小、耗时）；--sim 改为编译 + 仿真（≥2 行串口输出才算通过）；--json 机器可读。
 * [POS]: scripts 的本机验收工具；按平台分组，--clean 时每组测完删除该组新装的包，磁盘紧张的机器也能跑全量。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(here, '..', 'bin', 'iterb.mjs');
const { boards } = JSON.parse(fs.readFileSync(path.join(here, '..', 'src', 'arduino', 'boards.json'), 'utf8'));
const args = process.argv.slice(2);
const clean = args.includes('--clean');
const only = args.filter((a) => !a.startsWith('--'));
const simMode = args.includes('--sim');
const env = { ...process.env, ITERB_HOME: process.env.ITERB_HOME || path.join(os.tmpdir(), 'iterb-verify') };

/* 每块板一份最小 sketch：LED 闪烁；有 Serial 的打印 tick；平台要求的头文件按清单补上 */
function sketchFor(alias, b) {
  const dir = path.join(os.tmpdir(), 'iterb-verify-sketch', alias.replace(/[^A-Za-z0-9_]/g, '_'));
  fs.mkdirSync(dir, { recursive: true });
  const serial = b.serial !== false;
  fs.writeFileSync(path.join(dir, `${path.basename(dir)}.ino`), [
    b.include ? `#include <${b.include}>` : '', '#ifndef LED_BUILTIN', '#define LED_BUILTIN 2', '#endif',
    `void setup() { ${serial ? 'Serial.begin(115200); ' : ''}pinMode(LED_BUILTIN, OUTPUT); }`,
    `void loop() { digitalWrite(LED_BUILTIN, !digitalRead(LED_BUILTIN)); ${serial ? 'Serial.println("tick"); ' : ''}delay(500); }`, '',
  ].join('\n'));
  return dir;
}

/* --sim：仿真验证用 sketch，往档案指定的串口每 200ms 打印 n= */
function simSketchFor(alias, b) {
  const dir = path.join(os.tmpdir(), 'iterb-verify-sim', alias.replace(/[^A-Za-z0-9_]/g, '_'));
  fs.mkdirSync(dir, { recursive: true });
  const port = b.sim;
  const body = [`void setup() { ${port}.begin(115200); }`, 'int n = 0;', `void loop() { ${port}.print("n="); ${port}.println(n++); delay(200); }`];
  fs.writeFileSync(path.join(dir, `${path.basename(dir)}.ino`), [b.include ? `#include <${b.include}>` : '', ...body, ''].join('\n'));
  return dir;
}

function simulate(alias, b) {
  const t = Date.now();
  const r = spawnSync(process.execPath, [BIN, 'sim', simSketchFor(alias, b), '-b', alias, '--duration', '2s', '--json'], { env, encoding: 'utf8', maxBuffer: 64 << 20 });
  let out; try { out = JSON.parse(r.stdout); } catch { out = { ok: false, error: { code: 'NO_OUTPUT', message: r.stderr.slice(-300) } }; }
  const secs = Math.round((Date.now() - t) / 1000);
  if (!out.ok) return { alias, ok: false, fqbn: b.fqbn, code: out.error.code, message: out.error.message, fix: out.error.fix, secs };
  const lines = (out.data.serial.match(/n=\d+/g) || []).length;
  return { alias, ok: lines >= 2, fqbn: b.fqbn, engine: out.data.engine, lines, gpio: out.data.pins.length, secs, code: lines >= 2 ? undefined : 'NO_SERIAL', message: `${lines} serial lines` };
}

function build(alias, b) {
  const t = Date.now();
  for (const lib of b.libraries ?? []) spawnSync(process.execPath, [BIN, 'lib', 'install', lib, '--json'], { env, encoding: 'utf8' });
  const r = spawnSync(process.execPath, [BIN, 'build', sketchFor(alias, b), '-b', alias, '--json'], { env, encoding: 'utf8', maxBuffer: 64 << 20 });
  let out; try { out = JSON.parse(r.stdout); } catch { out = { ok: false, error: { code: 'NO_OUTPUT', message: r.stderr.slice(-300) } }; }
  const secs = Math.round((Date.now() - t) / 1000);
  return out.ok ? { alias, ok: true, fqbn: b.fqbn, program: out.data.size?.program ?? null, secs }
    : { alias, ok: false, fqbn: b.fqbn, code: out.error.code, message: out.error.message, fix: out.error.fix, secs };
}

const groups = new Map();
for (const [alias, b] of Object.entries(boards)) {
  if (only.length && !only.includes(alias)) continue;
  if (simMode && !b.sim) continue;
  const key = b.fqbn.split(':').slice(0, 2).join(':');
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push([alias, b]);
}
const results = [];
for (const [platform, list] of groups) {
  for (const [alias, b] of list) {
    const r = simMode ? simulate(alias, b) : build(alias, b); results.push(r);
    const detail = simMode ? `${(r.engine ?? '').padEnd(10)} ${String(r.lines ?? 0).padStart(3)} lines ${String(r.gpio ?? 0).padStart(3)} gpio` : `${String(r.program).padStart(7)} B`;
    if (!args.includes('--json')) console.log(r.ok ? `✓ ${alias.padEnd(20)} ${platform.padEnd(28)} ${detail}  ${r.secs}s` : `✗ ${alias.padEnd(20)} ${platform.padEnd(28)} ${r.code}: ${r.message}${r.fix ? `  (fix: ${r.fix})` : ''}`);
  }
  if (clean) for (const d of ['packages', 'cache', 'downloads']) fs.rmSync(path.join(env.ITERB_HOME, d), { recursive: true, force: true });
}
const ok = results.filter((r) => r.ok).length;
if (args.includes('--json')) console.log(JSON.stringify({ ok, total: results.length, results }, null, 2));
else console.log(`\n${ok}/${results.length} boards ${simMode ? 'simulated' : 'built'}`);
process.exitCode = ok === results.length ? 0 : 1;
