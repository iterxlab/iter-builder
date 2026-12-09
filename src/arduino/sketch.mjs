/**
 * [INPUT]: 依赖 node:fs、core/fsx 的 walkFiles/writeFileAtomic/sha256/sha256FileCached。
 * [OUTPUT]: 对外提供 createSketch(dir)、loadSketch(pathOrDir)、mergeSketch(sketch)、generatePrototypes(code)、pruneSketchDir、stageSketch(sketch, sketchBuildDir)、
 *           sketchSourcesDigest(dir)（sketch 目录树全部源文件 相对路径:内容摘要 的摘要；仿真产物的 sources 与构建身份共用）。
 * [POS]: arduino 的 sketch 预处理层；.ino 合并（主文件在前）、顶层函数原型生成、#line 映射，
 *        以及把 sketch 附属源码（根目录 + src/ 递归）同步到构建目录——内容不变不改 mtime，增量编译才可靠。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fail, EXIT } from '../core/errors.mjs';
import { sha256, sha256FileCached, walkFiles, writeFileAtomic } from '../core/fsx.mjs';

const INO = /\.(ino|pde)$/i;
const SOURCE = /\.(c|cpp|cc|cxx|S|s|h|hpp|hh|hxx|tpp|ipp)$/;

/** 新建 sketch 脚手架：<dir>/<Name>/<Name>.ino（已存在则拒绝覆盖）。 */
export async function createSketch(dir) {
  const abs = path.resolve(dir); const name = path.basename(abs);
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name)) throw fail('SKETCH_NAME_INVALID', `invalid sketch name "${name}"`, { exit: EXIT.USAGE, fix: 'use letters, digits, _ . -' });
  const file = path.join(abs, `${name}.ino`);
  if (await fs.stat(file).then(() => true, () => false)) throw fail('SKETCH_EXISTS', `${file} already exists`, { exit: EXIT.USAGE });
  await fs.mkdir(abs, { recursive: true });
  await fs.writeFile(file, `#ifndef LED_BUILTIN\n#define LED_BUILTIN 2\n#endif\n\nvoid setup() {\n  Serial.begin(115200);\n  pinMode(LED_BUILTIN, OUTPUT);\n}\n\nvoid loop() {\n  digitalWrite(LED_BUILTIN, !digitalRead(LED_BUILTIN));\n  Serial.println("tick");\n  delay(500);\n}\n`);
  return { dir: abs, file };
}

/* sketch 源文件内容指纹：目录树里（不进 . 开头的目录，也不进 skipDirs——放在 sketch 里的构建目录是产物不是输入）
 * 全部源文件按相对路径排序的 路径:sha256，再取摘要。只认内容与相对位置、不认 sketch 所在位置：同一份源码暂存在两个目录得到同一摘要 */
const SKETCH_SOURCE = /\.(ino|pde|c|cc|cpp|cxx|h|hh|hpp|hxx|inc|S)$/;

export async function sketchSourcesDigest(sketchDir, skipDirs = []) {
  const skip = new Set(skipDirs.map((d) => path.resolve(d)));
  const walk = async (dir) => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const parts = await Promise.all(entries.map((e) => {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) return (!e.name.startsWith('.') && !skip.has(path.resolve(p))) ? walk(p) : [];
      return SKETCH_SOURCE.test(e.name) ? [p] : [];
    }));
    return parts.flat();
  };
  const files = (await walk(sketchDir)).sort();
  const parts = await Promise.all(files.map(async (f) => `${path.relative(sketchDir, f)}:${await sha256FileCached(f)}`));
  return sha256(parts.join('\n'));
}

/** 接受 sketch 目录或其中的 .ino；主文件必须与目录同名（Arduino 规则）。 */
export async function loadSketch(p) {
  const abs = path.resolve(p);
  const st = await fs.stat(abs).catch(() => null);
  if (!st) throw fail('SKETCH_NOT_FOUND', `sketch not found: ${abs}`, { exit: EXIT.USAGE });
  const dir = st.isDirectory() ? abs : path.dirname(abs);
  const name = path.basename(dir);
  const files = (await fs.readdir(dir)).sort();
  const main = files.find((f) => f === `${name}.ino`) ?? files.find((f) => f === `${name}.pde`);
  if (!main) {
    throw fail('SKETCH_INVALID', `${dir} has no ${name}.ino (the main file must match the folder name)`, {
      exit: EXIT.USAGE, fix: `rename the main .ino to ${name}.ino`,
    });
  }
  const others = files.filter((f) => INO.test(f) && f !== main);
  /* 规范化为真实路径（与 Arduino 相同）：路径会进 #line、-I 与调试信息，两边一致产物才逐字节相同 */
  return { dir: await fs.realpath(dir), name, mainFile: main, inoFiles: [main, ...others] };
}

/* ------------------------------------------------------------------ *
 *  词法清洗：注释/字符串/字符字面量/预处理行替换为空格，换行保留——行号不漂移
 * ------------------------------------------------------------------ */
function pushBlanked(out, code, from, to) {
  let pos = from;
  while (pos < to) {
    const nl = code.indexOf('\n', pos);
    if (nl < 0 || nl >= to) { out.push(' '.repeat(to - pos)); return; }
    if (nl > pos) out.push(' '.repeat(nl - pos));
    out.push('\n');
    pos = nl + 1;
  }
}

/* 单遍清洗，等价于先空白化注释与引号字面量、再空白化行首（仅前导空白）预处理指令（含 \\\n 续行） */
function scrub(code) {
  const n = code.length;
  const out = [];
  let seg = 0;
  let i = 0;
  let lineStart = true; // 当前行此前是否仅含空格/制表符（含已被空白化的注释/字符串）
  while (i < n) {
    const c = code.charCodeAt(i);
    if (c === 10) { // '\n'
      lineStart = true;
      i++;
      continue;
    }
    if (c === 32 || c === 9) { // ' ' | '\t'
      i++;
      continue;
    }
    if (c === 47) { // '/'
      const c2 = code.charCodeAt(i + 1);
      if (c2 === 47) { // '//'
        if (i > seg) out.push(code.slice(seg, i));
        let nl = code.indexOf('\n', i + 2);
        if (nl < 0) nl = n;
        out.push(' '.repeat(nl - i));
        i = nl; seg = nl;
        continue;
      }
      if (c2 === 42) { // '/*'
        const end = code.indexOf('*/', i + 2);
        if (end >= 0) {
          if (i > seg) out.push(code.slice(seg, i));
          const stop = end + 2;
          const hadNl = code.indexOf('\n', i + 2);
          if (hadNl >= 0 && hadNl < stop) {
            pushBlanked(out, code, i, stop);
            lineStart = true;
          } else {
            out.push(' '.repeat(stop - i));
          }
          i = stop; seg = stop;
          continue;
        }
      }
    }
    if (c === 34 || c === 39) { // '"' | '\''
      let j = i + 1;
      let closed = false;
      while (j < n) {
        const cc = code.charCodeAt(j);
        if (cc === 10) break;
        if (cc === 92) { j += 2; continue; }
        if (cc === c) { j++; closed = true; break; }
        j++;
      }
      if (closed) {
        if (i > seg) out.push(code.slice(seg, i));
        out.push(' '.repeat(j - i));
        i = j; seg = j;
        continue;
      }
    }
    if (lineStart && c === 35) { // 行首 '#'（跳过仅由空白/已空白化注释组成的前导）
      if (i > seg) out.push(code.slice(seg, i));
      let j = i + 1;
      while (j < n) {
        let nl = code.indexOf('\n', j);
        if (nl < 0) { j = n; break; }
        if (nl > i && code.charCodeAt(nl - 1) === 92) { j = nl + 1; continue; }
        j = nl;
        break;
      }
      pushBlanked(out, code, i, j);
      i = j; seg = j;
      lineStart = false;
      continue;
    }
    lineStart = false;
    i++;
  }
  if (seg === 0) return code;
  if (seg < n) out.push(code.slice(seg));
  return out.join('');
}

const NOT_FUNC = /^(if|else|for|while|switch|do|return|catch|struct|class|union|enum|namespace|typedef|template|extern|using|operator)\b/;
const SIG = /^([A-Za-z_][\w\s*&:<>,]*?[\s*&])([A-Za-z_]\w*)\s*\(([^()]*)\)\s*(const\b\s*)?$/;

function countNewlines(s, from, to) {
  let count = 0;
  let pos = from;
  while (pos < to) {
    const nl = s.indexOf('\n', pos);
    if (nl < 0 || nl >= to) break;
    count++;
    pos = nl + 1;
  }
  return count;
}

/**
 * 顶层函数定义 → 原型（含定义所在行）与首个定义的位置。跳过：已有声明、带默认参数、模板、静态成员定义。
 * @returns {{prototypes: {text: string, line: number}[], firstOffset: number}}
 */
export function generatePrototypes(code) {
  const clean = scrub(code);
  const defs = []; const declared = new Set();
  let depth = 0; let stmt = 0;
  const len = clean.length;
  for (let i = 0; i < len; i++) {
    const c = clean.charCodeAt(i);
    if (c === 123) { // '{'
      if (depth === 0) {
        let ws = stmt;
        while (ws < i && clean.charCodeAt(ws) <= 32) ws++;
        if (ws < i) {
          const open = clean.indexOf('(', ws);
          if (open > ws && open < i && clean.lastIndexOf(')', i - 1) > open) {
            const head = clean.slice(ws, i).trimEnd().replace(/\s+/g, ' ');
            const m = SIG.exec(head);
            if (m && !NOT_FUNC.test(head) && !m[1].includes('::') && !m[3].includes('=')) defs.push({ head, name: m[2], offset: ws });
          }
        }
      }
      depth++;
    } else if (c === 125) { // '}'
      if (depth > 0) depth--;
      if (depth === 0) stmt = i + 1;
    } else if (c === 59 && depth === 0) { // ';'
      let ws = stmt;
      while (ws < i && clean.charCodeAt(ws) <= 32) ws++;
      if (ws < i) {
        const open = clean.indexOf('(', ws);
        if (open > ws && open < i && clean.lastIndexOf(')', i - 1) > open) {
          const decl = SIG.exec(clean.slice(ws, i).trimEnd().replace(/\s+/g, ' '));
          if (decl) declared.add(decl[2]);
        }
      }
      stmt = i + 1;
    }
  }
  const prototypes = [];
  let line = 1;
  let prev = 0;
  for (let i = 0; i < defs.length; i++) {
    const d = defs[i];
    if (declared.has(d.name)) continue;
    line += countNewlines(code, prev, d.offset);
    prev = d.offset;
    prototypes.push({ text: `${d.head};`, line });
  }
  return { prototypes, firstOffset: defs[0]?.offset ?? -1 };
}

const lineAt = (s, offset) => 1 + countNewlines(s, 0, offset);
const lineDirective = (n, file) => `#line ${n} ${JSON.stringify(file.replace(/\\/g, '/'))}`;

/** 合并全部 .ino 为一个翻译单元，原型插在第一个函数定义之前。 */
export async function mergeSketch(sketch) {
  const parts = await Promise.all(sketch.inoFiles.map(async (f) => ({
    file: path.join(sketch.dir, f), text: (await fs.readFile(path.join(sketch.dir, f), 'utf8')).replace(/\r\n/g, '\n'),
  })));
  const chunks = [];
  let inserted = false;
  for (const { file, text } of parts) {
    const { prototypes, firstOffset } = inserted ? { prototypes: [], firstOffset: -1 } : generatePrototypes(text);
    if (firstOffset < 0) { chunks.push(lineDirective(1, file), text); continue; }
    const at = text.lastIndexOf('\n', firstOffset - 1) + 1;
    const n = lineAt(text, at);
    const protos = [...prototypes.map((p) => ({ ...p, file })), ...laterPrototypes(parts, file)];
    /* 与 Arduino 同形：每个原型前一行 #line 指向其定义处，整块结束后 #line 回到插入点 */
    const block = [...protos.flatMap((p) => [lineDirective(p.line, p.file), p.text]), lineDirective(n, file)];
    chunks.push(lineDirective(1, file), text.slice(0, at) + block.join('\n') + '\n' + text.slice(at));
    inserted = true;
  }
  return `#include <Arduino.h>\n${chunks.join('\n')}\n`;
}

/* 主文件之后的 .ino 里定义的函数，也要在主文件首个函数前可见 */
function laterPrototypes(parts, current) {
  const idx = parts.findIndex((p) => p.file === current);
  return parts.slice(idx + 1).flatMap((p) => generatePrototypes(p.text).prototypes.map((x) => ({ ...x, file: p.file })));
}

async function writeIfChanged(file, data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const old = await fs.readFile(file).catch(() => null);
  if (old && old.equals(buf)) return false;
  await writeFileAtomic(file, buf);
  return true;
}

async function copyIfChanged(src, dest) {
  const [srcBuf, destBuf] = await Promise.all([
    fs.readFile(src),
    fs.readFile(dest).catch(() => null),
  ]);
  if (destBuf && destBuf.equals(srcBuf)) return false;
  await writeFileAtomic(dest, srcBuf);
  return true;
}

const COMPILE = /\.(c|cpp|cc|cxx|S|s)$/;

async function sketchFiles(sketch) {
  const [rootFiles, srcFiles] = await Promise.all([
    walkFiles(sketch.dir, { recursive: false }),
    walkFiles(path.join(sketch.dir, 'src')),
  ]);
  return [...rootFiles, ...srcFiles].filter((f) => SOURCE.test(f));
}

/** 预构建前清掉 build/sketch 里不再属于 sketch 的旧源文件（.o/.d 保留给增量判定）。 */
export async function pruneSketchDir(sketch, outDir) {
  const [files, existing] = await Promise.all([sketchFiles(sketch), walkFiles(outDir)]);
  const keep = new Set([path.join(outDir, `${sketch.mainFile}.cpp`),
    ...files.map((f) => path.join(outDir, path.relative(sketch.dir, f)))]);
  const stale = existing.filter((f) => SOURCE.test(f) && !keep.has(f));
  if (stale.length) await Promise.all(stale.map((f) => fs.rm(f, { force: true })));
}

/**
 * 把 sketch 放进 build/sketch：<Main>.ino.cpp + 根目录源码 + src/ 递归。
 * 返回 build/sketch 下全部可编译文件（含预构建钩子生成的，如 STM32 的 requiredLibraries.cpp），合并文件在首位。
 * @returns {Promise<{mergedFile: string, sources: string[]}>}
 */
export async function stageSketch(sketch, outDir) {
  const mergedFile = path.join(outDir, `${sketch.mainFile}.cpp`);
  const [merged, files] = await Promise.all([
    mergeSketch(sketch),
    sketchFiles(sketch),
    fs.mkdir(outDir, { recursive: true }),
  ]);
  const tasks = [writeIfChanged(mergedFile, merged)];
  for (let i = 0; i < files.length; i++) {
    const src = files[i];
    tasks.push(copyIfChanged(src, path.join(outDir, path.relative(sketch.dir, src))));
  }
  await Promise.all(tasks);
  const all = (await walkFiles(outDir)).filter((f) => COMPILE.test(f) && f !== mergedFile);
  return { mergedFile, sources: [mergedFile, ...all] };
}
