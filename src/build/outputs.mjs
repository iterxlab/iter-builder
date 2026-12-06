/**
 * [INPUT]: 依赖 ./recipe 的 runRecipe/buildRecipeContext（Windows 产物路径相对构建目录），core/fsx。
 * [OUTPUT]: 对外提供 measureSize(props, opts)、mergeBootloader(props)、mergeHexFiles/parseMergehexArgs（内置 mergehex）、writeCompileCommands、listArtifacts。
 * [POS]: build 的产物层；容量统计（recipe.size.* 正则求和 + 上限门禁）、bootloader 合并（.with_bootloader.hex/.bin）、
 *        compile_commands.json（clangd/VS Code 直接可用）与产物清单（sha256）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fail, EXIT } from '../core/errors.mjs';
import { exists, sha256File, writeFileAtomic, writeJsonAtomic } from '../core/fsx.mjs';
import { buildRecipeContext, runRecipe } from './recipe.mjs';

/* Go 正则 → JS：去掉 (?m) 之类内联标志，统一按多行匹配 */
function sumMatches(text, pattern) {
  if (!pattern) return null;
  const re = new RegExp(pattern.replace(/^\(\?[a-z]+\)/, ''), 'gm');
  let total = 0; let hit = false;
  for (const m of text.matchAll(re)) { hit = true; total += parseInt(m[1], 10) || 0; }
  return hit ? total : 0;
}

export async function measureSize(props, opts) {
  if (!props.get('recipe.size.pattern')) return null;
  const context = buildRecipeContext(props, opts);
  const r = await runRecipe(context.props, 'recipe.size.pattern', {}, { ...context.opts, label: 'size' });
  const out = r.stdout + r.stderr;
  const size = {
    program: sumMatches(out, props.get('recipe.size.regex')),
    data: sumMatches(out, props.get('recipe.size.regex.data')),
    eeprom: sumMatches(out, props.get('recipe.size.regex.eeprom')),
    maxProgram: Number(props.resolve('upload.maximum_size')) || null,
    maxData: Number(props.resolve('upload.maximum_data_size')) || null,
  };
  if (size.maxProgram && size.program > size.maxProgram) {
    throw fail('SKETCH_TOO_BIG', `sketch uses ${size.program} bytes, maximum is ${size.maxProgram}`, { exit: EXIT.VERIFY, details: size });
  }
  if (size.maxData && size.data > size.maxData) {
    throw fail('DATA_TOO_BIG', `global variables use ${size.data} bytes, maximum is ${size.maxData}`, { exit: EXIT.VERIFY, details: size });
  }
  return size;
}

/* ------------------------------------------------------------------ *
 *  Intel HEX：解析为内存段 → 合并 → 规范化重写（扩展线性地址 + 16 字节/行）
 * ------------------------------------------------------------------ */
/* 逐文件写入同一张稀疏内存图：后写的覆盖先写的（bootloader 盖在 sketch 重叠处之上） */
function loadHex(memory, text) {
  let base = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith(':')) continue;
    const b = Buffer.from(line.trim().slice(1), 'hex');
    const [len, addr, type] = [b[0], b.readUInt16BE(1), b[3]];
    if (type === 0) for (let i = 0; i < len; i++) memory.set(base + addr + i, b[4 + i]);
    if (type === 2) base = b.readUInt16BE(4) << 4;
    if (type === 4) base = b.readUInt16BE(4) << 16;
  }
  return memory;
}

function segments(memory) {
  const segs = []; let run = null;
  for (const at of [...memory.keys()].sort((a, b) => a - b)) {
    if (run && run.at + run.bytes.length === at) run.bytes.push(memory.get(at));
    else { run = { at, bytes: [memory.get(at)] }; segs.push(run); }
  }
  return segs.map((s) => ({ at: s.at, data: Buffer.from(s.bytes) }));
}

function record(type, addr, data) {
  const b = Buffer.concat([Buffer.from([data.length, (addr >> 8) & 0xff, addr & 0xff, type]), data]);
  const sum = (0x100 - (b.reduce((s, x) => s + x, 0) & 0xff)) & 0xff;
  return `:${Buffer.concat([b, Buffer.from([sum])]).toString('hex').toUpperCase()}`;
}

function dumpHex(segs) {
  const out = []; let upper = -1;
  for (const { at, data } of segs) {
    for (let off = 0; off < data.length; off += 16) {
      const addr = at + off;
      if (addr >>> 16 !== upper) { upper = addr >>> 16; out.push(record(4, 0, Buffer.from([upper >> 8, upper & 0xff]))); }
      out.push(record(0, addr & 0xffff, data.subarray(off, off + 16)));
    }
  }
  out.push(':00000001FF');
  return `${out.join('\n')}\n`;
}

function hexToBin(segs) {
  const lo = segs[0]?.at ?? 0; const hi = Math.max(lo, ...segs.map((s) => s.at + s.data.length));
  const out = Buffer.alloc(hi - lo, 0xff);
  for (const s of segs) s.data.copy(out, s.at - lo);
  return out;
}

export async function mergeBootloader(props) {
  const buildPath = props.get('build.path'); const project = props.get('build.project_name');
  const file = props.resolve('bootloader.noblink') || props.resolve('bootloader.file');
  const sketchHex = path.join(buildPath, `${project}.hex`);
  const boot = file && path.join(props.get('runtime.platform.path'), 'bootloaders', file);
  if (!boot) return null;
  const [hasSketch, hasBoot] = await Promise.all([exists(sketchHex), exists(boot)]);
  if (!hasSketch || !hasBoot) return null;
  const isBinBoot = boot.toLowerCase().endsWith('.bin');
  const [sketchText, bootData] = await Promise.all([
    fs.readFile(sketchHex, 'utf8'),
    isBinBoot ? fs.readFile(boot) : fs.readFile(boot, 'utf8'),
  ]);
  const memory = loadHex(new Map(), sketchText);
  /* bootloader 可以是 Intel HEX，也可以是从地址 0 起的原始 .bin（SAMD 系） */
  if (isBinBoot) bootData.forEach((b, i) => memory.set(i, b));
  else loadHex(memory, bootData);
  const segs = segments(memory);
  const out = path.join(buildPath, `${project}.with_bootloader.hex`);
  await Promise.all([
    writeFileAtomic(out, dumpHex(segs)),
    writeFileAtomic(path.join(buildPath, `${project}.with_bootloader.bin`), hexToBin(segs)),
  ]);
  return out;
}

/* ------------------------------------------------------------------ *
 *  内置 mergehex：Nordic 的 mergehex 只做“多份 Intel HEX 叠加成一份”，格式公开、语义简单；
 *  用同一套稀疏内存图实现，免去宿主安装与架构问题（其 macOS 版在 Apple 芯片上会挂起）
 * ------------------------------------------------------------------ */
export async function mergeHexFiles(inputs, output) {
  const texts = await Promise.all(inputs.map((f) => fs.readFile(f, 'utf8')));
  const memory = new Map();
  for (const text of texts) loadHex(memory, text);
  await writeFileAtomic(output, dumpHex(segments(memory)));
  return output;
}

/** mergehex 命令行 → {inputs, output}；不认识的参数（--quiet 等）忽略。 */
export function parseMergehexArgs(args) {
  const inputs = []; let output = null; let mode = null;
  for (const a of args) {
    if (a === '--merge' || a === '-m') { mode = 'in'; continue; }
    if (a === '--output' || a === '-o') { mode = 'out'; continue; }
    if (a.startsWith('-')) { mode = null; continue; }
    if (mode === 'in') inputs.push(a);
    else if (mode === 'out') { output = a; mode = null; }
  }
  return inputs.length && output ? { inputs, output } : null;
}

export async function writeCompileCommands(buildDir, commands) {
  /* directory：编译实际的工作目录（固定工作目录或 Windows 非 ASCII 时的构建目录）；没有时退回构建目录 */
  const db = commands.map((c) => ({ directory: c.cwd ?? buildDir, arguments: c.argv, file: c.file }));
  await writeJsonAtomic(path.join(buildDir, 'compile_commands.json'), db);
}

/** 构建根目录下 <project>.* 产物 + sha256。 */
export async function listArtifacts(buildDir, project) {
  const names = (await fs.readdir(buildDir)).filter((n) => n.startsWith(`${project}.`) && !n.endsWith('.cpp')).sort();
  return Promise.all(names.map(async (n) => {
    const p = path.join(buildDir, n);
    const [st, digest] = await Promise.all([fs.stat(p), sha256File(p)]);
    return { name: n, path: p, size: st.size, sha256: digest };
  }));
}
