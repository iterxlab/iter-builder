/**
 * [INPUT]: --in out/results.jsonl [--out out/REPORT.md]；notes/*.mjs（人工复核后的根因判断，键 "用例|板" 或 "用例"）。
 * [OUTPUT]: REPORT.md：总览（各板各类计数）、模型 × 板矩阵、按“编译失败 / 读不到 / unmodeled / 通过 / 不适用 / 跳过”分类的明细；
 *           失败项附根因第一判断（自动线索：编译器首条错误、引擎拒绝码、未应答地址、unmodeled 事件、库实际访问的寄存器 / 命令；有人工复核的以 notes 为准并注明）。
 * [POS]: scripts/model-matrix 的报告生成器；只读结果，不重跑。同一组合多行时取最后一行。
 * [PROTOCOL]: 变更时更新此头部，然后检查 scripts/AGENTS.md
 */
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BOARDS, BOARD_KEYS } from './boards.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const arg = (name, def) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : def; };
const IN = path.resolve(arg('in', path.join(HERE, 'out', 'results.jsonl')));
const OUT = path.resolve(arg('out', path.join(path.dirname(IN), 'REPORT.md')));

const KINDS = [
  ['compile-fail', '编译失败', '✗编译'],
  ['no-data', '读不到 / 断言不过 / 运行失败', '✗读'],
  ['runner-error', '跑器错误（进程崩溃、超时）', '✗跑器'],
  ['unmodeled', '通过但模型报 unmodeled', '△um'],
  ['pass', '通过', '✓'],
  ['n/a', '该板不适用（如实标注，未运行）', 'n/a'],
  ['skipped', '整个模型跳过', '—'],
];
const label = Object.fromEntries(KINDS.map(([k, , s]) => [k, s]));
const md = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

function hints(r) {
  const out = [];
  const k = r.category?.kind;
  if (k === 'compile-fail') {
    const e = r.compile?.firstError ?? r.compile?.message ?? '';
    if (/No such file or directory/.test(e)) out.push(`缺头文件：${(/([\w./-]+\.h)/.exec(e) ?? [])[1] ?? e}（库只支持特定架构，或闭包缺依赖）`);
    else if (/LIBRARY_/.test(r.compile?.code ?? '')) out.push(`库解析失败：${r.compile?.message}`);
    else out.push(`编译器首条错误：${e}`);
    return out;
  }
  if (r.sim && r.sim.ok === false) out.push(`仿真抛 ${r.sim.code}：${(r.sim.message ?? '').slice(0, 200)}`);
  for (const u of r.unsupported ?? []) out.push(`引擎没接上 ${u.device}：${u.code}${u.reason ? `（${u.reason.slice(0, 160)}）` : ''}`);
  if (r.sim?.boot?.setup === false) out.push('固件没进 setup()');
  if (r.sim?.boot?.panics?.length) out.push(`固件 panic：${md(JSON.stringify(r.sim.boot.panics[0]).slice(0, 200))}`);
  for (const [addr, b] of Object.entries(r.bus ?? {})) {
    if (b.acked === 0 && b.nacked > 0) out.push(`地址 ${addr} 全部 NACK（${b.nacked} 次）`);
  }
  if (r.unmodeled?.count) out.push(`模型 unmodeled ${r.unmodeled.count} 次：${md([...new Set((r.unmodeled.events ?? []).map((e) => JSON.stringify(e.data)))].slice(0, 4).join('；'))}`);
  if (k === 'no-data' || k === 'unmodeled') {
    for (const [addr, b] of Object.entries(r.bus ?? {})) if (b.acked) {
      out.push(`${addr} 库访问的寄存器/命令首字节：${Object.keys(b.pointers).join(' ')}${b.writes?.length ? `；写入：${b.writes.slice(0, 10).join(' / ')}` : ''}`);
    }
  }
  for (const w of r.warnings ?? []) out.push(`警告 ${w.driver}：${md(w.message).slice(0, 200)}`);
  return out;
}

async function main() {
  const rows = new Map();
  for (const line of (await fs.readFile(IN, 'utf8')).split('\n')) {
    if (!line.trim()) continue;
    try { const r = JSON.parse(line); rows.set(`${r.case}|${r.board}`, r); } catch { /* 截断行 */ }
  }
  /* notes/*.mjs：export default {"用例|板" | "用例": "根因判断"}，按文件名顺序合并 */
  const notes = {};
  const notesDir = path.join(HERE, 'notes');
  if (existsSync(notesDir)) for (const f of (await fs.readdir(notesDir)).filter((x) => x.endsWith('.mjs')).sort()) {
    Object.assign(notes, (await import(pathToFileURL(path.join(notesDir, f)).href)).default);
  }
  const all = [...rows.values()];
  const cases = [...new Set(all.map((r) => r.case))].sort();
  const byCase = (id, b) => rows.get(`${id}|${b}`);
  const L = [];
  L.push('# 外设模型 × 常用 Arduino 库 × 三块板 真实固件矩阵', '');
  L.push(`生成时间：${new Date().toISOString()}；结果：\`${path.relative(HERE, IN).replace(/\\/g, '/')}\`（${all.length} 行）。`);
  L.push(`板卡：${BOARD_KEYS.map((b) => `${BOARDS[b].label} \`${BOARDS[b].fqbn}\`@${BOARDS[b].platformVersion}`).join('，')}。`);
  L.push('判定：编译（仿真版构建）→ 仿真（`unsupported: report`，串口 `MM done` 结束）→ 串口读数与注入值逐项比对（容差写在用例里）+ 设备状态断言 + 用例核对；任何一项不过即“读不到”。全部通过但设备 `unmodeled` 计数或事件非零归“unmodeled”。', '');
  L.push('## 总览', '', `| 类别 | ${BOARD_KEYS.map((b) => BOARDS[b].label).join(' | ')} | 合计 |`, `| --- | ${BOARD_KEYS.map(() => '---').join(' | ')} | --- |`);
  for (const [k, name] of KINDS) {
    const n = BOARD_KEYS.map((b) => all.filter((r) => r.board === b && r.category?.kind === k).length);
    if (n.some(Boolean)) L.push(`| ${name} | ${n.join(' | ')} | ${n.reduce((a, b) => a + b, 0)} |`);
  }
  const wall = all.reduce((s, r) => s + (r.processWallMs ?? 0), 0);
  L.push('', `运行组合的进程墙钟合计 ${(wall / 3600000).toFixed(2)} h。`, '');
  L.push('## 矩阵', '', `| 用例 | 模型 | 库 | ${BOARD_KEYS.map((b) => BOARDS[b].label).join(' | ')} |`, `| --- | --- | --- | ${BOARD_KEYS.map(() => '---').join(' | ')} |`);
  for (const id of cases) {
    const any = BOARD_KEYS.map((b) => byCase(id, b)).find(Boolean);
    const lib = any?.library ? `${any.library.name}@${any.library.version}` : '';
    L.push(`| ${id} | ${any?.model ?? ''} | ${md(lib)} | ${BOARD_KEYS.map((b) => { const r = byCase(id, b); return r ? `${label[r.category?.kind] ?? r.category?.kind}${r.timing?.wallMs ? ` ${Math.round(r.timing.wallMs / 1000)}s` : ''}` : '未跑'; }).join(' | ')} |`);
  }
  L.push('');
  for (const [k, name] of KINDS) {
    const list = all.filter((r) => r.category?.kind === k).sort((a, b) => a.case.localeCompare(b.case) || a.board.localeCompare(b.board));
    if (!list.length) continue;
    L.push(`## ${name}（${list.length}）`, '');
    if (k === 'pass') { L.push(list.map((r) => `${r.case}/${r.board}`).join('，'), ''); continue; }
    if (k === 'skipped') {
      const seen = new Set();
      for (const r of list) if (!seen.has(r.case)) { seen.add(r.case); L.push(`- **${r.case}**：${md(r.category.reasons[0])}`); }
      L.push(''); continue;
    }
    if (k === 'n/a') { for (const r of list) L.push(`- **${r.case} / ${r.board}**：${md(r.category.reasons[0])}`); L.push(''); continue; }
    for (const r of list) {
      L.push(`### ${r.case} / ${BOARDS[r.board]?.label ?? r.board}（${r.libs?.join(', ') || '只用核心'}）`, '');
      for (const reason of (r.category?.reasons ?? []).slice(0, 8)) L.push(`- 现象：${md(reason).slice(0, 400)}`);
      const note = notes[`${r.case}|${r.board}`] ?? notes[r.case];
      if (note) L.push(`- 根因判断（人工复核）：${md(note)}`);
      for (const h of hints(r)) L.push(`- 线索：${md(h).slice(0, 500)}`);
      if (r.serial) L.push(`- 串口尾部：\`${md(r.serial.split(/\r?\n/).filter((l) => l.trim()).slice(-4).join(' ⏎ ')).slice(0, 300)}\``);
      L.push('');
    }
  }
  /* 覆盖核对：simDevices() 的每个模型都必须在矩阵里（用例或 skipped），缺的如实列出 */
  const api = await import(pathToFileURL(path.join(HERE, '..', '..', 'src', 'index.mjs')).href);
  const types = (await api.simDevices()).map((d) => d.type);
  const covered = new Set(all.map((r) => r.model));
  const missing = types.filter((t) => !covered.has(t));
  L.push('## 覆盖核对', '', `simDevices() 共 ${types.length} 个模型；矩阵覆盖 ${types.length - missing.length} 个${missing.length ? `；未纳入：${missing.join('、')}` : '，无遗漏'}。`, '');
  await fs.writeFile(OUT, L.join('\n'));
  console.log(`report: ${OUT}`);
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
