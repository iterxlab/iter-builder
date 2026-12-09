/**
 * [INPUT]: 依赖 ./recipe 的 runRecipe/buildRecipeContext（Windows 产物路径相对构建目录），core/fsx。
 * [OUTPUT]: 对外提供 measureSize(props, opts)、mergeBootloader(props)、mergeHexFiles/parseMergehexArgs（内置 mergehex）、writeCompileCommands（内容不变跳过写盘）、listArtifacts(buildDir, project, knownFiles?)。
 * [POS]: build 的产物层；容量统计（recipe.size.* 正则求和 + 上限门禁）、bootloader 合并（.with_bootloader.hex/.bin）、
 *        compile_commands.json（clangd/VS Code 直接可用）与产物清单（sha256）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fail, EXIT } from '../core/errors.mjs';
import { exists, sha256File, writeFileAtomic } from '../core/fsx.mjs';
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
 *  Intel HEX：4 KB 分页稀疏内存图 → 合并 → 规范化重写（扩展线性地址 + 16 字节/行）
 * ------------------------------------------------------------------ */
const PAGE_BITS = 12;
const PAGE_SIZE = 1 << PAGE_BITS;
const PAGE_MASK = PAGE_SIZE - 1;

const HEX_VAL = new Int8Array(128).fill(-1);
for (let i = 0; i < 10; i++) HEX_VAL[48 + i] = i;
for (let i = 0; i < 6; i++) { HEX_VAL[65 + i] = 10 + i; HEX_VAL[97 + i] = 10 + i; }

const HEX_HI = new Uint8Array(256);
const HEX_LO = new Uint8Array(256);
const HEX_CHARS = '0123456789ABCDEF';
for (let i = 0; i < 256; i++) {
  HEX_HI[i] = HEX_CHARS.charCodeAt(i >> 4);
  HEX_LO[i] = HEX_CHARS.charCodeAt(i & 0x0f);
}

function hexByte(text, i) {
  const hi = text.charCodeAt(i);
  const lo = text.charCodeAt(i + 1);
  return (HEX_VAL[hi] << 4) | HEX_VAL[lo];
}

function getPage(pages, pageId) {
  let page = pages.get(pageId);
  if (!page) {
    page = { data: new Uint8Array(PAGE_SIZE), present: new Uint8Array(PAGE_SIZE), count: 0 };
    pages.set(pageId, page);
  }
  return page;
}

function writeBufferToPages(pages, startAddr, buf) {
  let addr = startAddr;
  let src = 0;
  const end = buf.length;
  while (src < end) {
    const pageId = Math.floor(addr / PAGE_SIZE);
    const off = addr & PAGE_MASK;
    const take = Math.min(PAGE_SIZE - off, end - src);
    const page = getPage(pages, pageId);
    if (take === PAGE_SIZE) {
      page.data.set(buf.subarray(src, src + PAGE_SIZE), 0);
      page.present.fill(1);
      page.count = PAGE_SIZE;
    } else {
      for (let i = 0; i < take; i++) {
        const p = off + i;
        page.data[p] = buf[src + i];
        if (!page.present[p]) { page.present[p] = 1; page.count++; }
      }
    }
    addr += take;
    src += take;
  }
}

/* 逐文件写入同一张分页稀疏内存图：后写的覆盖先写的（bootloader 盖在 sketch 重叠处之上） */
function loadHex(pages, text) {
  let base = 0;
  const textLen = text.length;
  let pos = 0;
  let curPageId = -1;
  let curPage = null;
  while (pos < textLen) {
    let nl = text.indexOf('\n', pos);
    if (nl === -1) nl = textLen;
    let end = nl > pos && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    const lineStart = pos;
    pos = nl + 1;
    if (lineStart >= end || text.charCodeAt(lineStart) !== 58 /* ':' */) continue;
    while (end > lineStart + 1 && text.charCodeAt(end - 1) <= 32) end--;
    if (end - (lineStart + 1) < 8) continue;
    const len = hexByte(text, lineStart + 1);
    const addr = (hexByte(text, lineStart + 3) << 8) | hexByte(text, lineStart + 5);
    const type = hexByte(text, lineStart + 7);
    if (type === 0) {
      const startAddr = base + addr;
      const dataStart = lineStart + 9;
      const startOff = startAddr & PAGE_MASK;
      if (startOff + len <= PAGE_SIZE) {
        const pageId = Math.floor(startAddr / PAGE_SIZE);
        if (pageId !== curPageId) { curPageId = pageId; curPage = getPage(pages, pageId); }
        const data = curPage.data;
        const present = curPage.present;
        let added = 0;
        for (let i = 0, off = startOff, p = dataStart; i < len; i++, off++, p += 2) {
          data[off] = (HEX_VAL[text.charCodeAt(p)] << 4) | HEX_VAL[text.charCodeAt(p + 1)];
          if (!present[off]) { present[off] = 1; added++; }
        }
        curPage.count += added;
      } else {
        for (let i = 0; i < len; i++) {
          const a = startAddr + i;
          const pageId = Math.floor(a / PAGE_SIZE);
          if (pageId !== curPageId) { curPageId = pageId; curPage = getPage(pages, pageId); }
          const off = a & PAGE_MASK;
          curPage.data[off] = hexByte(text, dataStart + (i << 1));
          if (!curPage.present[off]) { curPage.present[off] = 1; curPage.count++; }
        }
      }
    } else if (type === 2) {
      base = ((hexByte(text, lineStart + 9) << 8) | hexByte(text, lineStart + 11)) << 4;
    } else if (type === 4) {
      base = (((hexByte(text, lineStart + 9) << 8) | hexByte(text, lineStart + 11)) << 16) >>> 0;
    }
  }
  return pages;
}

function segments(pages) {
  const pageIds = [...pages.keys()].sort((a, b) => a - b);
  const runs = [];
  let run = null;
  const pushRange = (at, slice) => {
    if (run && run.at + run.len === at) {
      run.chunks.push(slice);
      run.len += slice.length;
    } else {
      run = { at, chunks: [slice], len: slice.length };
      runs.push(run);
    }
  };
  for (let p = 0; p < pageIds.length; p++) {
    const pageId = pageIds[p];
    const page = pages.get(pageId);
    const base = pageId * PAGE_SIZE;
    if (page.count === PAGE_SIZE) {
      pushRange(base, page.data);
      continue;
    }
    const { data, present } = page;
    let i = 0;
    while (i < PAGE_SIZE) {
      while (i < PAGE_SIZE && !present[i]) i++;
      if (i >= PAGE_SIZE) break;
      const start = i;
      while (i < PAGE_SIZE && present[i]) i++;
      pushRange(base + start, data.subarray(start, i));
    }
  }
  return runs.map((r) => ({
    at: r.at,
    data: r.chunks.length === 1
      ? Buffer.from(r.chunks[0].buffer, r.chunks[0].byteOffset, r.chunks[0].byteLength)
      : Buffer.concat(r.chunks, r.len),
  }));
}

const EOF_LINE = Buffer.from(':00000001FF\n', 'ascii');

function dumpHex(segs) {
  let upper = -1;
  let totalBytes = EOF_LINE.length;
  for (let s = 0; s < segs.length; s++) {
    const { at, data } = segs[s];
    const dlen = data.length;
    for (let off = 0; off < dlen; off += 16) {
      const u = (at + off) >>> 16;
      if (u !== upper) { upper = u; totalBytes += 16; /* :02000004XXXXCC\n */ }
      totalBytes += 12 + (Math.min(16, dlen - off) << 1); /* :LLAAAATT<2*n>CC\n */
    }
  }
  const out = Buffer.allocUnsafe(totalBytes);
  let pos = 0;
  upper = -1;
  for (let s = 0; s < segs.length; s++) {
    const { at, data } = segs[s];
    const dlen = data.length;
    for (let off = 0; off < dlen; off += 16) {
      const addr = at + off;
      const u = addr >>> 16;
      if (u !== upper) {
        upper = u;
        const uhi = (u >> 8) & 0xff;
        const ulo = u & 0xff;
        const ucs = (0x100 - ((6 + uhi + ulo) & 0xff)) & 0xff;
        out[pos++] = 58; /* ':' */
        out[pos++] = 48; out[pos++] = 50; /* 02 */
        out[pos++] = 48; out[pos++] = 48; /* 00 */
        out[pos++] = 48; out[pos++] = 48; /* 00 */
        out[pos++] = 48; out[pos++] = 52; /* 04 */
        out[pos++] = HEX_HI[uhi]; out[pos++] = HEX_LO[uhi];
        out[pos++] = HEX_HI[ulo]; out[pos++] = HEX_LO[ulo];
        out[pos++] = HEX_HI[ucs]; out[pos++] = HEX_LO[ucs];
        out[pos++] = 10; /* '\n' */
      }
      const len = Math.min(16, dlen - off);
      const hi = (addr >> 8) & 0xff;
      const lo = addr & 0xff;
      let sum = len + hi + lo;
      out[pos++] = 58; /* ':' */
      out[pos++] = HEX_HI[len]; out[pos++] = HEX_LO[len];
      out[pos++] = HEX_HI[hi]; out[pos++] = HEX_LO[hi];
      out[pos++] = HEX_HI[lo]; out[pos++] = HEX_LO[lo];
      out[pos++] = 48; out[pos++] = 48; /* 00 */
      for (let i = 0; i < len; i++) {
        const b = data[off + i];
        sum += b;
        out[pos++] = HEX_HI[b];
        out[pos++] = HEX_LO[b];
      }
      const cs = (0x100 - (sum & 0xff)) & 0xff;
      out[pos++] = HEX_HI[cs]; out[pos++] = HEX_LO[cs];
      out[pos++] = 10; /* '\n' */
    }
  }
  EOF_LINE.copy(out, pos);
  return out;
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
  if (isBinBoot) writeBufferToPages(memory, 0, bootData);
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
  const file = path.join(buildDir, 'compile_commands.json');
  const text = JSON.stringify(db);
  const old = await fs.readFile(file, 'utf8').catch(() => null);
  if (old === text) return;
  await writeFileAtomic(file, text);
}

/** 构建根目录下 <project>.* 产物 + sha256（knownFiles 由 linkKey 传入时直接复用已算出的 size/sha256，免重复哈希）。 */
export async function listArtifacts(buildDir, project, knownFiles = null) {
  const names = (await fs.readdir(buildDir)).filter((n) => n.startsWith(`${project}.`) && !n.endsWith('.cpp')).sort();
  return Promise.all(names.map(async (n) => {
    const p = path.join(buildDir, n);
    const known = knownFiles?.[n];
    if (known) return { name: n, path: p, size: known.size, sha256: known.sha256 };
    const st = await fs.stat(p);
    const digest = await sha256File(p, st);
    return { name: n, path: p, size: st.size, sha256: digest };
  }));
}
