/**
 * [INPUT]: 依赖 ./directives 的 includeLookups，core/config 的 dirs，core/proc 的 run（binary），core/fsx 的 sha256/writeFileAtomic。
 * [OUTPUT]: 对外提供 searchScope(props, source)（GCC 系编译/发现预处理命令的 cmd.search 描述）、runSearched(cmd, exec, {signal, cacheDir?})（按缩短的搜索链执行，
 *           可变输入在运行期间变了就作废、以原命令为准）、searchPlan(cmd, {signal, builtin?, cacheDir?}) → {argv, chain, dropped, stale()}，
 *           以及供单测：parseResponseFile(text)、responseFileText(args)。
 * [POS]: build 的头文件搜索层：命令本身（日志、缓存键、命令指纹、compile_commands）不变，只缩短实际执行的 include 搜索链。
 *        ESP32 平台的 @flags/includes 给出约 325 个 SDK 目录，GCC 对每个 #include 从链首逐个目录尝试打开：
 *        BLEDevice.cpp 一次预处理约 23 万次失败的打开（Windows 上核心态 2.2 s / 3 s；失败的打开在内核里排队，12 路并行时单个文件 9–15 s），
 *        真正提供头文件的只有约 50 个目录。
 *        依据是静态闭包，不是预测：从源文件与 -include 出发，把每个可能被打开的文件里字面写出的全部查找名（#include / #include_next / #import /
 *        __has_include / #pragma GCC dependency 的操作数，死分支里的也算）在搜索链每个目录、以及该文件所在目录（引号形式先找那里）里的候选文件
 *        都并进闭包，直到不再增长。按处理顺序归纳：原命令打开的每个文件都在闭包里，它的每次查找的名字也就都在闭包名字里。
 *        命令里来自不可变目录（平台、core/variant 所在平台、工具安装目录：版本目录发布后不变）、存在、却没有任何闭包名字也没有 .gch 的搜索目录，
 *        拿掉后每一次查找（首个命中、#include_next 往后找、__has_include 的真假）都得到同一个文件、同一个路径写法——
 *        预处理结果、-H 列表、.d、诊断与目标文件逐字节相同；其余目录原样、原顺序保留（@参数文件里的写一份内容寻址的副本）。
 *        无法证明时（宏算出的名字、不认识的搜索类选项、@参数文件写法在各版本间有歧义、读不到文件、编译器内建目录取不到）照原命令执行。
 *        可变的文件与目录（sketch、构建目录、版本库以外的目录）记下 stat 与闭包名字的存在性，运行后再核对；运行期间变了，前提不再成立，以原命令为准。
 *        跨进程持久化只读缓存（<ITERB_HOME>/cache/search-index/）：仅限不可变目录（fixed(r) === true）的三类静态事实——
 *        编译器内建搜索目录（builtin/，按编译器真实路径、stat、probe 参数、lang、cwd/root、GCC_ENV 键控并复验目录存在且不可变）、
 *        按不可变根目录打包的目录递归清单与头文件查找名索引（roots/，按不可变根指纹、目录 mtimeMs 与文件 size+mtimeMs 核对，指向外部的符号链接不入盘）。
 *        严禁持久化任何可变路径；写盘用 writeFileAtomic，读盘损坏、版本不匹配、stat 不符或目录只读时安全无感回退重扫。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { dirs } from '../core/config.mjs';
import { sha256, writeFileAtomic } from '../core/fsx.mjs';
import { run } from '../core/proc.mjs';
import { includeLookups } from './directives.mjs';

const isWin = process.platform === 'win32';
const INDEX_VERSION = 1;
/* 名字与清单一律折叠大小写比较：Windows 与 macOS 缺省文件系统不区分大小写；区分大小写的文件系统上多算只会少拿掉目录 */
const fold = (s) => s.toLowerCase();
const absolute = (p) => path.isAbsolute(p) || /^[a-zA-Z]:/.test(p);
const statOf = (p) => fs.stat(p).catch(() => null);
const realOf = (p) => fs.realpath(p).catch(() => null);
/* 可变路径的 stat 印记：目录只记“是目录”（内容按闭包名字的存在性另行核对；编译器往构建目录写目标文件会改目录时间） */
const stampOf = (st) => (!st ? 'none' : st.isDirectory() ? 'dir' : `${st.isFile() ? 'f' : 'o'}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`);
const nonAscii = (s) => /[^\x00-\x7f]/.test(s);

/** 编译 / 发现预处理命令的搜索描述：source = argv 里源文件的写法；roots = 不可变目录；scratch = 改写的 @参数文件放处（构建目录下，可相对 cwd）。 */
export function searchScope(props, source) {
  const platformOf = (key) => { const v = props.get(key); return v ? path.dirname(path.dirname(v)) : null; };
  const roots = [props.get('runtime.platform.path'), platformOf('build.core.path'), platformOf('build.variant.path'),
    ...props.keys().filter((k) => /^runtime\.tools\..+\.path$/.test(k)).map((k) => props.get(k))];
  const build = props.resolve('build.path');
  const recipeCwd = props.get('iterb.recipe.cwd');
  const cacheDir = props.get('iterb.search.cache') || (recipeCwd ? path.join(path.dirname(recipeCwd), 'search-index') : undefined);
  return {
    source,
    roots: [...new Set(roots.filter((r) => r && absolute(r)))],
    scratch: build ? path.join(build, 'search') : null,
    ...(cacheDir !== undefined ? { cacheDir } : {}),
  };
}

function resolveCacheDir(scope, opts) {
  if (opts?.cacheDir !== undefined) return opts.cacheDir || null;
  if (scope?.cacheDir !== undefined) return scope.cacheDir || null;
  if (process.env.ITERB_HOME) return path.join(dirs(process.env).cache, 'search-index');
  return null;
}

const normPath = (p) => (isWin ? fold(p) : p);

function relKey(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal).split(path.sep).join('/');
  if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return isWin ? fold(rel) : rel;
}

/* ------------------------------------------------------------------ *
 *  跨进程只读持久化缓存（<ITERB_HOME>/cache/search-index/）：
 *  仅限不可变目录（fixed(r) === true）的静态事实；按不可变根打包索引避免小文件 IO 爆炸。
 *  损坏、版本不匹配、stat 不符或目录只读时一律无感回退重新扫描，绝不抛错阻断编译。
 * ------------------------------------------------------------------ */
const rootStores = new Map(); // `${cacheDir}\n${fp}` -> Promise<RootStore>
const rootFpPending = new Map(); // rootReal -> Promise<string|null>（并发去重）
const rootFpResolved = new Map(); // rootReal -> { mtimeMs, ctimeMs, fp }（快速复验）

async function rootFingerprint(rootReal) {
  const st = await statOf(rootReal);
  if (!st?.isDirectory()) return null;
  const cached = rootFpResolved.get(rootReal);
  if (cached && cached.mtimeMs === st.mtimeMs && cached.ctimeMs === st.ctimeMs) return cached.fp;
  let p = rootFpPending.get(rootReal);
  if (!p) {
    p = (async () => {
      const markers = await Promise.all(['iterb.json', 'installed.json', 'platform.txt'].map(async (f) => {
        const ms = await statOf(path.join(rootReal, f));
        return ms?.isFile() ? `${f}:${ms.size}:${ms.mtimeMs}` : null;
      }));
      const fp = sha256(JSON.stringify({
        v: INDEX_VERSION,
        p: process.platform,
        r: normPath(rootReal),
        d: `${st.mtimeMs}:${st.ctimeMs}`,
        m: markers.filter(Boolean),
      }));
      rootFpResolved.set(rootReal, { mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, fp });
      return fp;
    })().finally(() => { rootFpPending.delete(rootReal); });
    rootFpPending.set(rootReal, p);
  }
  return p;
}

async function loadRootIndexFile(file, fp, rootReal) {
  try {
    const [st, text] = await Promise.all([statOf(file), fs.readFile(file, 'utf8')]);
    const data = JSON.parse(text);
    if (!data || data.v !== INDEX_VERSION || data.platform !== process.platform || data.fp !== fp || data.root !== normPath(rootReal)) return null;
    const listings = data.listings && typeof data.listings === 'object' && !Array.isArray(data.listings) ? data.listings : {};
    const names = data.names && typeof data.names === 'object' && !Array.isArray(data.names) ? data.names : {};
    return { listings, names, diskStamp: st ? `${st.size}:${st.mtimeMs}` : null };
  } catch {
    return null;
  }
}

async function getRootStore(cacheDir, rootReal) {
  const fp = await rootFingerprint(rootReal);
  if (!fp) return null;
  const id = `${cacheDir}\n${fp}`;
  if (!rootStores.has(id)) {
    rootStores.set(id, (async () => {
      const file = path.join(cacheDir, 'roots', `${fp.slice(0, 32)}.json`);
      const loaded = await loadRootIndexFile(file, fp, rootReal);
      const listings = Object.assign(Object.create(null), loaded?.listings);
      const names = Object.assign(Object.create(null), loaded?.names);
      let lastDiskStamp = loaded?.diskStamp ?? null;
      let pendingListings = Object.create(null);
      let pendingNames = Object.create(null);
      let dirty = false;
      let flushing = null;
      let activePlans = 0;
      let wantFlush = false;
      const flush = async () => {
        if (!dirty) return;
        if (flushing) {
          await flushing;
          if (!dirty) return;
        }
        flushing = (async () => {
          while (dirty) {
            const nextListings = pendingListings;
            const nextNames = pendingNames;
            pendingListings = Object.create(null);
            pendingNames = Object.create(null);
            dirty = false;
            try {
              const curSt = await statOf(file);
              const curStamp = curSt ? `${curSt.size}:${curSt.mtimeMs}` : null;
              let mergedListings = listings;
              let mergedNames = names;
              if (curStamp !== null && curStamp !== lastDiskStamp) {
                const disk = await loadRootIndexFile(file, fp, rootReal);
                if (disk) {
                  mergedListings = Object.assign(Object.create(null), disk.listings, listings, nextListings);
                  mergedNames = Object.assign(Object.create(null), disk.names, names, nextNames);
                  Object.assign(listings, mergedListings);
                  Object.assign(names, mergedNames);
                }
              }
              const payload = JSON.stringify({
                v: INDEX_VERSION,
                platform: process.platform,
                root: normPath(rootReal),
                fp,
                listings: mergedListings,
                names: mergedNames,
              });
              await writeFileAtomic(file, payload);
              const afterSt = await statOf(file);
              lastDiskStamp = afterSt ? `${afterSt.size}:${afterSt.mtimeMs}` : null;
            } catch {
              /* 只读目录、权限不足或并发写异常：静默跳过，绝不阻断编译 */
            }
          }
        })().finally(() => { flushing = null; });
        return flushing;
      };
      return {
        file,
        fp,
        enter() { activePlans++; },
        leave(canFlush) {
          if (canFlush) wantFlush = true;
          activePlans = Math.max(0, activePlans - 1);
          if (activePlans === 0 && wantFlush) {
            wantFlush = false;
            if (dirty) return flush();
          }
          return null;
        },
        getListing(dirKey, dirMtimeMs) {
          const e = listings[dirKey];
          if (!e || typeof e !== 'object' || e.m !== dirMtimeMs || !Array.isArray(e.f) || !e.f.every((x) => typeof x === 'string')) return undefined;
          return new Set(e.f);
        },
        setListing(dirKey, dirMtimeMs, files) {
          const entry = { m: dirMtimeMs, f: files };
          listings[dirKey] = entry;
          pendingListings[dirKey] = entry;
          dirty = true;
        },
        getNames(fileKey, size, mtimeMs) {
          const e = names[fileKey];
          if (!e || typeof e !== 'object' || e.s !== size || e.m !== mtimeMs) return undefined;
          if (e.n !== null && (!Array.isArray(e.n) || !e.n.every((x) => typeof x === 'string'))) return undefined;
          return e.n;
        },
        setNames(fileKey, size, mtimeMs, list) {
          const entry = { s: size, m: mtimeMs, n: list };
          names[fileKey] = entry;
          pendingNames[fileKey] = entry;
          dirty = true;
        },
        flush,
      };
    })());
  }
  return rootStores.get(id);
}

/* ------------------------------------------------------------------ *
 *  @参数文件：GCC 驱动用 libiberty 的 buildargv 切分（空白分隔，单双引号成组，反斜杠转义下一个字符），展开出的 @file 再展开（expandargv）。
 *  各版本对引号里的反斜杠、反斜杠换行、未闭合引号的处理不同：遇到这些写法返回 null（无法确定），只认各版本一致的部分。
 *  按字节处理（latin1 与字节一一对应），改写时原样写回。
 * ------------------------------------------------------------------ */
const isSpace = (cc) => cc === 32 || cc === 9 || cc === 10 || cc === 13 || cc === 12 || cc === 11;

export function parseResponseFile(text) {
  const args = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    while (i < n && isSpace(text.charCodeAt(i))) i++;
    if (i >= n) break;
    let arg = '';
    let segStart = i;
    let sq = false;
    let dq = false;
    for (; i < n; i++) {
      const cc = text.charCodeAt(i);
      if (!sq && !dq && isSpace(cc)) break;
      if (cc === 92) { // '\\'
        if (sq || dq || i + 1 >= n) return null;
        const next = text.charCodeAt(i + 1);
        if (next === 10 || next === 13) return null;
        if (i > segStart) arg += text.slice(segStart, i);
        arg += text[++i];
        segStart = i + 1;
      } else if (sq) {
        if (cc === 39) {
          if (i > segStart) arg += text.slice(segStart, i);
          sq = false;
          segStart = i + 1;
        }
      } else if (dq) {
        if (cc === 34) {
          if (i > segStart) arg += text.slice(segStart, i);
          dq = false;
          segStart = i + 1;
        }
      } else if (cc === 39) {
        if (i > segStart) arg += text.slice(segStart, i);
        sq = true;
        segStart = i + 1;
      } else if (cc === 34) {
        if (i > segStart) arg += text.slice(segStart, i);
        dq = true;
        segStart = i + 1;
      }
    }
    if (sq || dq) return null;
    if (i > segStart) arg += text.slice(segStart, i);
    args.push(arg);
  }
  return args;
}

const RSP_NEWLINE = /[\r\n]/;
const RSP_NEEDS_ESCAPE = /[\s'"\\]/;
const RSP_ESCAPE_RE = /[\s'"\\]/g;

/** 参数 → @参数文件文本：特殊字符一律在引号外用反斜杠转义（各版本切分结果相同）；含换行的参数写不出无歧义的形式，返回 null。 */
export function responseFileText(args) {
  const len = args.length;
  if (len === 0) return '\n';
  const out = new Array(len);
  for (let i = 0; i < len; i++) {
    const a = args[i];
    if (a.length === 0) { out[i] = "''"; continue; }
    if (RSP_NEWLINE.test(a)) return null;
    out[i] = RSP_NEEDS_ESCAPE.test(a) ? a.replace(RSP_ESCAPE_RE, '\\$&') : a;
  }
  return `${out.join(' ')}\n`;
}

/* 按 (file, size, mtimeMs, ctimeMs) 记忆已解析的 @参数文件，附并发去重（仍每次 stat 并登记 watch，确保 stale 核对语义不变） */
const rspParsedCache = new Map();
const rspParsedPending = new Map();

/* 参数树：{value} 或 {ref（原 @参数）, file, items}；按原顺序展开。读不到的 @file GCC 当普通参数——不去猜，返回 null */
async function expandArgs(args, cwd, depth, watch) {
  const items = [];
  for (let idx = 0; idx < args.length; idx++) {
    const value = args[idx];
    if (!value.startsWith('@') || value.length === 1) { items.push({ value }); continue; }
    if (depth >= 8) return null;
    const file = path.resolve(cwd, value.slice(1));
    const st = await statOf(file);
    if (!st?.isFile()) return null;
    watch(file, st);
    const stamp = stampOf(st);
    const cached = rspParsedCache.get(file);
    let parsed;
    if (cached && cached.stamp === stamp) {
      parsed = cached.parsed;
    } else {
      const pk = `${file}\0${stamp}`;
      let p = rspParsedPending.get(pk);
      if (!p) {
        p = fs.readFile(file).then((bytes) => {
          const text = bytes.toString('latin1');
          const res = nonAscii(text) ? null : parseResponseFile(text);
          rspParsedCache.set(file, { stamp, parsed: res });
          return res;
        }, () => null).finally(() => { rspParsedPending.delete(pk); });
        rspParsedPending.set(pk, p);
      }
      parsed = await p;
      if (parsed === null) return null;
    }
    const sub = parsed && await expandArgs(parsed, cwd, depth + 1, watch);
    if (!sub) return null;
    items.push({ ref: value, file, items: sub });
  }
  return items;
}

const flatten = (items, out = []) => {
  for (const it of items) if (it.items) flatten(it.items, out); else out.push(it);
  return out;
};

/* ------------------------------------------------------------------ *
 *  选项分析：命令里的搜索目录（可拿掉的参数）、强制包含、源文件的语言、探测内建目录用的其余参数。
 *  不认识的搜索类选项、额外的输入文件、读不全的写法都按无法证明处理（null）。
 * ------------------------------------------------------------------ */
const DIR_FLAGS = ['-iwithprefixbefore', '-iwithprefix', '-idirafter', '-isystem', '-iquote', '-I']; // 长的在前
const VALUE_FLAGS = ['-iprefix', '-include', '-imacros', '-x'];
const KNOWN_I = ['-iprefix', '-isysroot', '-imultilib', '-imultiarch', '-iplugindir=', '-include', '-imacros', ...DIR_FLAGS];
/* 取独立参数值的其他常见选项：值不当作选项或输入文件看 */
const TAKES_VALUE = new Set(['-D', '-U', '-A', '-isysroot', '-imultilib', '-imultiarch', '-Xlinker', '-Xassembler', '-T', '-L', '-aux-info', '--param', '-e', '-u', '-z']);
const unprovableI = (v) => v.startsWith('-isystem-') || !KNOWN_I.some((k) => v.startsWith(k));
const LANGS = { '.c': 'c', '.cpp': 'c++', '.cc': 'c++', '.cxx': 'c++', '.c++': 'c++', '.cp': 'c++', '.CPP': 'c++', '.S': 'assembler-with-cpp', '.sx': 'assembler-with-cpp' };
/* 探测内建目录时去掉：输出、依赖、阶段开关（统一换成 -E -v，输入是空的标准输入） */
const PROBE_SKIP = new Set(['-c', '-E', '-S', '-M', '-MM', '-MD', '-MMD', '-MG', '-MP', '-H', '-v', '-P', '-C', '-CC']);
const PROBE_SKIP_VALUE = new Set(['-o', '-MF', '-MT', '-MQ']);

function analyze(flat, source, cwd) {
  let prefix = null; let lang = null; let sourceLang;
  const dirs = []; const forced = []; const probe = [];
  for (let i = 0; i < flat.length; i++) {
    const v = flat[i].value;
    if (v.charCodeAt(0) !== 45) {
      if (v !== source || sourceLang !== undefined) return null; // 额外的输入文件
      sourceLang = lang;
      continue;
    }
    if (v.length === 1) return null; // '-'
    const c1 = v.charCodeAt(1);
    let dirFlag = null;
    let valueFlag = null;
    if (c1 === 73) { // '-I...'
      if (v === '-I-') return null;
      dirFlag = '-I';
    } else if (c1 === 105) { // '-i...'
      if (unprovableI(v)) return null;
      dirFlag = DIR_FLAGS.find((f) => v.startsWith(f)) ?? null;
      if (!dirFlag) valueFlag = VALUE_FLAGS.find((f) => v.startsWith(f)) ?? null;
    } else if (c1 === 120) { // '-x...'
      valueFlag = '-x';
    } else if (
      (c1 === 114 && v === '-remap')
      || (c1 === 88 && v === '-Xpreprocessor')
      || (c1 === 87 && v.startsWith('-Wp,'))
      || (c1 === 45 && (v.startsWith('--include') || v.startsWith('--imacros')))
      || (c1 === 102 && (v === '-fmodules-ts' || v === '-fmodules' || v.startsWith('-fmodule-') || v === '-fpreprocessed'))
      || c1 === 70 // '-F...'
      || (c1 === 99 && v.startsWith('-cxx-isystem'))
    ) {
      return null;
    }
    const flag = dirFlag ?? valueFlag;
    if (flag) {
      const separate = v === flag;
      const value = separate ? flat[i + 1]?.value : v.slice(flag.length);
      if (value === undefined) return null;
      if (dirFlag) {
        if (value === '' || value.startsWith('=') || value.startsWith('$SYSROOT')) return null;
        if (dirFlag.startsWith('-iwithprefix') && prefix === null) return null; // GCC 自己的前缀：写法不可知
        const raw = dirFlag.startsWith('-iwithprefix') ? prefix + value : value;
        dirs.push({ raw: absolute(raw) ? raw : path.join(cwd, raw), items: separate ? [flat[i], flat[i + 1]] : [flat[i]] });
      } else if (flag === '-include' || flag === '-imacros') forced.push(value);
      else {
        if (flag === '-iprefix') prefix = value;
        else lang = value === 'none' ? null : value;
        if (separate) probe.push(v, value); else probe.push(v);
      }
      if (separate) i++;
      continue;
    }
    if (PROBE_SKIP.has(v) || (c1 === 115 && v.startsWith('-save-temps')) || ((c1 === 77 || c1 === 111) && /^-(M[FTQ]|o)./.test(v))) continue;
    if (PROBE_SKIP_VALUE.has(v)) { i++; continue; }
    probe.push(v);
    if (TAKES_VALUE.has(v)) {
      if (flat[i + 1] === undefined) return null;
      probe.push(flat[++i].value);
    }
  }
  if (sourceLang === undefined) return null;
  const language = sourceLang ?? LANGS[path.extname(source)] ?? null;
  return language ? { dirs, forced, lang: language, probe } : null;
}

/* ------------------------------------------------------------------ *
 *  编译器内建搜索目录（libstdc++、newlib、GCC 自带头文件）：同一命令去掉搜索目录、强制包含、源文件与输出，对空输入跑一次 -E -v；进程内按参数记忆。
 *  Windows 上旧 GCC 按 ANSI 代码页输出路径：另加 -idirafter <工具链根>（排在链尾），它的输出字节就是根目录的写法，
 *  内建目录以它开头的换回 Unicode 写法；对不上、或换出的目录不存在，就无法证明（null）。
 * ------------------------------------------------------------------ */
const builtinMemo = new Map();
const GCC_ENV = ['CPATH', 'C_INCLUDE_PATH', 'CPLUS_INCLUDE_PATH', 'OBJC_INCLUDE_PATH', 'GCC_EXEC_PREFIX', 'COMPILER_PATH'];

async function exeInfo(exe, cwd) {
  if (!/[\\/]/.test(exe)) return null;
  const abs = path.resolve(cwd, exe);
  const cands = isWin && !/\.exe$/i.test(abs) ? [abs, `${abs}.exe`] : [abs];
  for (const p of cands) {
    const st = await statOf(p);
    if (!st?.isFile()) continue;
    const real = await realOf(p);
    if (real) return { real, size: st.size, mtimeMs: st.mtimeMs };
  }
  return null;
}

async function readBuiltinCache(file, expectedKey, fixed) {
  try {
    const data = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!data || data.v !== INDEX_VERSION || data.key !== expectedKey || !Array.isArray(data.dirs)
      || !data.dirs.every((d) => typeof d === 'string')) return null;
    const ok = await Promise.all(data.dirs.map(async (d) => {
      const [st, r] = await Promise.all([statOf(d), realOf(d)]);
      return Boolean(st?.isDirectory() && r && fixed(r));
    }));
    return ok.every(Boolean) ? data.dirs : null;
  } catch {
    return null;
  }
}

function builtinDirs(exe, probe, lang, cwd, { cacheDir = null, fixed = () => false, exec = run } = {}) {
  const root = /[\\/]/.test(exe) ? path.dirname(path.dirname(path.resolve(cwd, exe))) : null;
  const args = [...probe, ...(root ? ['-idirafter', root] : []), '-E', '-v', '-x', lang, '-o', os.devNull, '-'];
  const envVals = GCC_ENV.map((k) => process.env[k] ?? null);
  const key = JSON.stringify([exe, args, cwd, envVals, cacheDir ?? '']);
  if (!builtinMemo.has(key)) {
    /* 不随调用者取消：结果进程内共用；空输入的 -E 很快结束，超时只兜住异常的编译器 */
    builtinMemo.set(key, (async () => {
      let diskFile = null;
      let diskKey = null;
      if (cacheDir) {
        const info = await exeInfo(exe, cwd);
        if (info && fixed(info.real)) {
          diskKey = JSON.stringify({
            v: INDEX_VERSION,
            p: process.platform,
            exe: normPath(info.real),
            s: info.size,
            m: info.mtimeMs,
            args,
            lang,
            cwd: normPath(cwd),
            root: root ? normPath(root) : null,
            env: envVals,
          });
          diskFile = path.join(cacheDir, 'builtin', `${sha256(diskKey).slice(0, 32)}.json`);
          const cached = await readBuiltinCache(diskFile, diskKey, fixed);
          if (cached) return cached;
        }
      }
      const r = await exec(exe, args, { cwd, input: '', timeoutMs: 60_000, binary: true });
      const result = r.code === 0 ? await searchList(r.stderr.toString('latin1'), root) : null;
      if (result && diskFile) {
        const allFixed = (await Promise.all(result.map(async (d) => fixed(await realOf(d))))).every(Boolean);
        if (allFixed) await writeFileAtomic(diskFile, JSON.stringify({ v: INDEX_VERSION, key: diskKey, dirs: result })).catch(() => {});
      }
      return result;
    })());
  }
  return builtinMemo.get(key);
}

async function searchList(text, root) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.startsWith('#include "..." search starts here:'));
  const end = lines.findIndex((l) => l.startsWith('End of search list.'));
  if (start < 0 || end < start) return null;
  const listed = lines.slice(start + 1, end).filter((l) => !l.startsWith('#include')).map((l) => l.replace(/^ /, ''));
  if (listed.some((l) => l.endsWith('(framework directory)'))) return null; // Darwin 框架目录：另一套查找规则
  const norm = (s) => s.replace(/\\/g, '/').replace(/\/+$/, '');
  const echo = root ? listed.pop() : null;
  if (root && (echo === undefined || (!nonAscii(echo) && fold(path.resolve(echo)) !== fold(path.resolve(root))))) return null;
  const out = [];
  for (const line of listed) {
    let dir = line;
    if (nonAscii(line)) {
      const e = norm(echo ?? ''); const n = norm(line);
      if (!e || !n.startsWith(`${e}/`) || nonAscii(n.slice(e.length))) return null;
      dir = root + n.slice(e.length);
    }
    if (!(await statOf(dir))?.isDirectory()) return null;
    out.push(dir);
  }
  return out;
}

/* ------------------------------------------------------------------ *
 *  目录清单（相对路径，折叠大小写，跟随链接；链接指回上层成环时为 null）与文件的查找名：不可变的进程级记忆，可变的每个计划重新取。
 * ------------------------------------------------------------------ */
async function scanDir(root, isFixed = null) {
  const out = new Set();
  let cyclic = false;
  let external = false;
  let rootRealPromise = null;
  const getRootStack = () => {
    rootRealPromise ??= realOf(root).then((r) => [r ?? root]);
    return rootRealPromise;
  };
  const visit = async (dir, rel, stack) => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    if (!entries.length) return;
    let pending = null;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const name = rel ? `${rel}/${e.name}` : e.name;
      if (e.isFile()) {
        out.add(fold(name));
      } else if (e.isDirectory()) {
        (pending ??= []).push(visit(path.join(dir, e.name), name, stack));
      } else if (e.isSymbolicLink()) {
        const full = path.join(dir, e.name);
        (pending ??= []).push((async () => {
          const [st, linkReal, curStack] = await Promise.all([statOf(full), realOf(full), stack ?? getRootStack()]);
          if (isFixed && (!linkReal || !isFixed(linkReal))) external = true;
          if (st?.isDirectory()) {
            if (linkReal) {
              const fl = fold(linkReal);
              if (curStack.some((s) => fold(s) === fl)) { cyclic = true; return; }
            }
            await visit(full, name, linkReal ? [...curStack, linkReal] : curStack);
          } else if (st?.isFile()) out.add(fold(name));
        })());
      }
    }
    if (pending) await Promise.all(pending);
  };
  await visit(root, '', null);
  return { list: cyclic ? null : out, external };
}

async function listDir(root) {
  return (await scanDir(root)).list;
}

/* 进程级记忆，只存不可变路径的事实（各计划按自己的 roots 再判断可变与否） */
const fixedListings = new Map(); // 目录（原样写法）→ Promise<Set|null>：递归清单
const fixedEntries = new Map(); // 目录 → Promise<Set|null>：只列一层（含 .. 的名字逐段走）
const fixedNames = new Map(); // 文件（实际路径）→ Promise<string[]|null>
const fixedNamesResolved = new Map(); // 文件（实际路径）→ string[]|null（已解析同步快路径）
const fixedReals = new Map(); // 路径 → 实际路径
const fixedRealsPending = new Map(); // 路径 → Promise<string|null>（并发去重 realpath）
const fixedFiles = new Map(); // 原样路径 → {file, dir, dirRaw, id, size, mtimeMs}（文件与所在目录的实际路径及 stat）
const fixedDirStats = new Map(); // 原样路径 → Promise<fs.Stats|null>：目录 stat（存在性 + mtimeMs）
const fixedDotted = new Map(); // 不可变锚点下拼出的路径 → Promise<boolean>：是不是文件
const fixedLocsPending = new Map(); // 不可变目录并发定位去重（raw → Promise<Loc>）
const fixedChainIndexes = new Map(); // 不可变搜索链键 → {locs, index: Map<key, Loc[]>}（O(1) 反查哪些不可变目录含该头文件）
const MAX_CHAIN_INDEXES = 16;

let lastChainEntry = null;
function getFixedChainIndex(fixedChain) {
  const len = fixedChain.length;
  if (!len) return null;
  if (lastChainEntry && lastChainEntry.locs.length === len) {
    let same = true;
    const locs = lastChainEntry.locs;
    for (let i = 0; i < len; i++) {
      if (locs[i] !== fixedChain[i]) { same = false; break; }
    }
    if (same) return lastChainEntry.index;
  }
  let key = fixedChain[0].folded;
  for (let i = 1; i < len; i++) key += `\n${fixedChain[i].folded}`;
  const cached = fixedChainIndexes.get(key);
  if (cached && cached.locs.length === len) {
    let same = true;
    for (let i = 0; i < len; i++) {
      if (cached.locs[i] !== fixedChain[i]) { same = false; break; }
    }
    if (same) { lastChainEntry = cached; return cached.index; }
  }
  const index = new Map();
  for (let i = 0; i < len; i++) {
    const loc = fixedChain[i];
    for (const k of loc.list) {
      const arr = index.get(k);
      if (arr) arr.push(loc);
      else index.set(k, [loc]);
    }
  }
  if (fixedChainIndexes.size >= MAX_CHAIN_INDEXES) {
    fixedChainIndexes.delete(fixedChainIndexes.keys().next().value);
  }
  const entry = { locs: fixedChain.slice(), index };
  fixedChainIndexes.set(key, entry);
  lastChainEntry = entry;
  return index;
}

const readNames = (file) => fs.readFile(file).then((b) => ({ ok: true, names: includeLookups(b.toString('utf8')) }), () => ({ ok: false, names: null }));
const mutableNamesMemo = new Map();
const MUTABLE_NAMES_MAX = 4096;
const NAMES_SETTLE_MS = 1000;
async function namesIn(file, knownSt = null, key = file) {
  const st = knownSt ?? await statOf(file);
  const stamp = st?.isFile() ? stampOf(st) : null;
  const settled = Boolean(stamp) && Math.max(st.mtimeMs, st.ctimeMs) < Date.now() - NAMES_SETTLE_MS;
  if (settled) {
    const hit = mutableNamesMemo.get(key);
    if (hit && hit.stamp === stamp) return hit.names;
  }
  const res = await readNames(file);
  if (res.ok && settled) {
    if (mutableNamesMemo.size >= MUTABLE_NAMES_MAX) mutableNamesMemo.clear();
    mutableNamesMemo.set(key, { stamp, names: res.names });
  }
  return res.names;
}
const entriesOf = (dir) => fs.readdir(dir).then((names) => new Set(names.map(fold)), () => null);

const shapeMemo = new Map();
/* 查找名的形状：普通相对名（清单里的键）、开头若干个 .. 再接普通路径（逐段走）、其余（中间夹 ..）无法证明 */
function shapeOf(n) {
  let hit = shapeMemo.get(n);
  if (hit !== undefined) return hit;
  const parts = (n.includes('\\') ? n.replace(/\\/g, '/') : n).split('/').filter((p) => p !== '' && p !== '.');
  const up = parts.findIndex((p) => p !== '..');
  if (up < 0 || parts.slice(up).includes('..')) {
    shapeMemo.set(n, null);
    return null;
  }
  const rest = parts.slice(up).join('/');
  hit = up === 0 ? { key: fold(rest) } : { up, rest };
  shapeMemo.set(n, hit);
  return hit;
}

const gchMemo = new WeakMap();
function hasGch(list) {
  let hit = gchMemo.get(list);
  if (hit !== undefined) return hit;
  hit = false;
  for (const f of list) {
    if (f.endsWith('.gch') || f.includes('.gch/')) { hit = true; break; }
  }
  gchMemo.set(list, hit);
  return hit;
}

const fixedLocs = new Map(); // 已解完的不可变目录位置（raw → {raw, real, fixed: true, exists, list, folded}），跨计划同步快路径

function stripTrailingSep(s) {
  let end = s.length;
  while (end > 0) {
    const cc = s.charCodeAt(end - 1);
    if (cc !== 47 && cc !== 92) break;
    end--;
  }
  return end === s.length ? s : s.slice(0, end);
}

/* ------------------------------------------------------------------ *
 *  计划：闭包 → 拿掉哪些搜索目录 → 改写后的 argv；可变事实留给 stale() 在运行后核对。
 * ------------------------------------------------------------------ */
const identity = (cmd) => ({ argv: cmd.argv, chain: 0, dropped: 0, stale: async () => false });

/** builtin：编译器内建目录（缺省对编译器跑一次 -E -v 探测；单测可直接给）。 */
export async function searchPlan(cmd, opts = {}) {
  const { signal, builtin: given } = opts;
  const scope = cmd.search;
  if (!scope?.scratch) return identity(cmd);
  const cwd = path.resolve(cmd.cwd ?? process.cwd());
  const resolveRealDedup = (abs) => {
    if (fixedReals.has(abs)) return Promise.resolve(fixedReals.get(abs));
    let p = fixedRealsPending.get(abs);
    if (!p) {
      p = realOf(abs).finally(() => { fixedRealsPending.delete(abs); });
      fixedRealsPending.set(abs, p);
    }
    return p;
  };
  const roots = (await Promise.all(scope.roots.map((r) => {
    const abs = path.resolve(cwd, r);
    const hit = fixedReals.get(abs);
    if (hit !== undefined) return hit;
    return resolveRealDedup(abs).then((res) => { if (res) fixedReals.set(abs, res); return res; });
  }))).filter(Boolean);
  const cacheDir = resolveCacheDir(scope, opts);
  const enteredStores = new Set();
  const rootInfos = [...new Set(roots)].map((r) => {
    const norm = stripTrailingSep(normPath(r));
    let storePromise = null;
    return {
      real: r,
      norm,
      prefix: norm + path.sep,
      store: () => {
        if (!cacheDir) return Promise.resolve(null);
        storePromise ??= getRootStore(cacheDir, r).then((s) => {
          if (s && !enteredStores.has(s)) { s.enter(); enteredStores.add(s); }
          return s;
        });
        return storePromise;
      },
      loadedStore: () => storePromise,
    };
  }).sort((a, b) => b.norm.length - a.norm.length);
  /* 实际路径（realpath 的规范写法）在不在某个根下：按前缀比较（Windows 不分大小写），本计划内记忆 */
  const owners = new Map();
  const ownerRoot = (r) => {
    if (!r) return null;
    let hit = owners.get(r);
    if (hit === undefined) {
      const k = stripTrailingSep(normPath(r)) + path.sep;
      hit = null;
      for (let i = 0; i < rootInfos.length; i++) {
        if (k.startsWith(rootInfos[i].prefix)) { hit = rootInfos[i]; break; }
      }
      owners.set(r, hit);
    }
    return hit;
  };
  const fixed = (r) => Boolean(ownerRoot(r));
  const flushStores = async () => {
    if (!cacheDir) return;
    const loaded = (await Promise.all(rootInfos.map((i) => i.loadedStore()).filter(Boolean))).filter(Boolean);
    const stores = [...new Set([...enteredStores, ...loaded])];
    const canFlush = !signal?.aborted;
    const flushes = [];
    for (let i = 0; i < stores.length; i++) {
      const s = stores[i];
      const f = enteredStores.has(s) ? s.leave(canFlush) : (canFlush ? s.flush() : null);
      if (f) flushes.push(f);
    }
    if (flushes.length) await Promise.all(flushes);
  };
  const reals = new Map();
  const real = (p) => {
    if (!reals.has(p)) {
      reals.set(p, (async () => {
        const abs = path.resolve(cwd, p);
        if (fixedReals.has(abs)) return fixedReals.get(abs);
        const r = await resolveRealDedup(abs);
        if (fixed(r)) fixedReals.set(abs, r);
        return r;
      })());
    }
    return reals.get(p);
  };

  try {
    /* 可变事实：文件 stat（含 @参数文件；不存在也记）与可变目录里闭包名字的存在性 */
    const watched = new Map();
    const watch = (file, st) => { if (!watched.has(file)) watched.set(file, stampOf(st)); };
    const tree = await expandArgs(cmd.argv.slice(1), cwd, 0, watch);
    const info = tree && analyze(flatten(tree), scope.source, cwd);
    if (!info) return identity(cmd);
    const builtin = given ?? await builtinDirs(cmd.argv[0], info.probe, info.lang, cwd, { cacheDir, fixed, exec: opts.execBuiltin });
    if (!builtin) return identity(cmd);

    /* 位置 = 一个会被拼上查找名去打开的目录：搜索链（命令里的目录 + 内建目录）与包含者所在目录 */
    const mutableListings = new Map();
    const locations = new Map();
    const locBatchKey = rootInfos.map((i) => i.norm).join('\0');
    const location = (raw) => {
      const fast = fixedLocs.get(raw);
      if (fast && ownerRoot(fast.real)) return fast;
      if (!locations.has(raw)) {
        const p = buildLocation(raw, `${locBatchKey}\0${raw}`);
        locations.set(raw, p);
      }
      return locations.get(raw);
    };
    const buildLocation = (raw, lk) => {
      let p = fixedLocsPending.get(lk);
      if (!p) {
        p = (async () => {
          const r = await real(raw);
          const owner = ownerRoot(r);
          if (owner) {
            const fast = fixedLocs.get(raw);
            if (fast && ownerRoot(fast.real)) return fast;
            if (!fixedDirStats.has(raw)) fixedDirStats.set(raw, statOf(raw));
            const st = await fixedDirStats.get(raw);
            const exists = Boolean(st?.isDirectory());
            if (!fixedListings.has(raw)) {
              if (!exists) {
                fixedListings.set(raw, Promise.resolve(new Set()));
              } else {
                fixedListings.set(raw, (async () => {
                  const store = await owner.store();
                  const dirKey = relKey(owner.real, r);
                  const cached = store && dirKey !== null ? store.getListing(dirKey, st.mtimeMs) : undefined;
                  if (cached !== undefined) return cached;
                  const { list, external } = await scanDir(raw, fixed);
                  if (list !== null && !external && store && dirKey !== null) store.setListing(dirKey, st.mtimeMs, [...list].sort());
                  return list;
                })());
              }
            }
            const loc = { raw, real: r, fixed: true, exists, list: await fixedListings.get(raw), folded: fold(raw) };
            fixedLocs.set(raw, loc);
            return loc;
          }
          return null;
        })().finally(() => { fixedLocsPending.delete(lk); });
        fixedLocsPending.set(lk, p);
      }
      return p.then(async (fixedHit) => {
        if (fixedHit) return fixedHit;
        const r = await real(raw);
        const st = await statOf(raw);
        const exists = Boolean(st?.isDirectory());
        watch(path.resolve(cwd, raw), st);
        if (!mutableListings.has(raw)) mutableListings.set(raw, exists ? listDir(raw) : Promise.resolve(new Set()));
        return { raw, real: r, fixed: false, exists, list: await mutableListings.get(raw), folded: fold(raw) };
      });
    };
    const chain = [];
    const seen = new Set();
    let hasPendingLoc = false;
    const addChainDir = (raw) => {
      const fast = fixedLocs.get(raw);
      const key = fast ? fast.folded : fold(raw);
      if (seen.has(key)) return;
      seen.add(key);
      if (fast && ownerRoot(fast.real)) { chain.push(fast); return; }
      const entry = location(raw);
      if (typeof entry?.then === 'function') hasPendingLoc = true;
      chain.push(entry);
    };
    for (let i = 0; i < info.dirs.length; i++) addChainDir(info.dirs[i].raw);
    for (let i = 0; i < builtin.length; i++) addChainDir(builtin[i]);
    const chainLocs = hasPendingLoc ? await Promise.all(chain) : chain;
    const fixedChain = [];
    const mutableChain = [];
    for (let i = 0; i < chainLocs.length; i++) {
      const loc = chainLocs[i];
      if (loc.list === null) return identity(cmd);
      if (loc.fixed) fixedChain.push(loc);
      else mutableChain.push(loc);
    }
    const fixedIndex = getFixedChainIndex(fixedChain);
    const matchedLocs = new Set();

    /* 含 .. 的名字：Windows 按字面规范化路径（Win32 的语义），POSIX 从目录的实际路径往上；之后逐段在一层清单里找，不逐个目录试打开 */
    /* 锚点 = 位置往上 up 层（同一位置、同一层数本计划内只算一次）；不可变锚点下的结论进程级记忆 */
    const anchors = new Map();
    const anchorOf = (loc, up) => {
      const id = `${loc.raw}\n${up}`;
      if (!anchors.has(id)) {
        anchors.set(id, (async () => {
          const base = isWin ? path.resolve(cwd, loc.raw) : loc.real;
          if (!base) return null;
          const anchor = path.resolve(base, ...Array(up).fill('..'));
          return { anchor, fixed: fixed(await real(anchor)) };
        })());
      }
      return anchors.get(id);
    };
    const dottedIn = async (a, shape) => {
      if (!a) return false;
      const target = a.anchor + path.sep + shape.rest.split('/').join(path.sep);
      if (!a.fixed) {
        const st = await statOf(target);
        watch(target, st);
        return Boolean(st?.isFile());
      }
      if (!fixedDotted.has(target)) {
        fixedDotted.set(target, (async () => {
          let dir = a.anchor;
          for (const seg of shape.rest.split('/')) {
            if (!fixedEntries.has(dir)) fixedEntries.set(dir, entriesOf(dir));
            if (!(await fixedEntries.get(dir))?.has(fold(seg))) return false;
            dir = path.join(dir, seg);
          }
          return Boolean((await statOf(target))?.isFile());
        })());
      }
      return fixedDotted.get(target);
    };
    const dottedAt = async (loc, n, shape) => dottedIn(await anchorOf(loc, shape.up), shape);
    /* 搜索链按锚点分组：几百个目录往上同样层数只落在几十个锚点上，含 .. 的名字每个锚点只问一次 */
    const groups = new Map();
    const groupsFor = (up) => {
      if (!groups.has(up)) {
        groups.set(up, Promise.all(chainLocs.map((loc) => anchorOf(loc, up))).then((as) => {
          const byAnchor = new Map();
          as.forEach((a, i) => { if (a) { if (!byAnchor.has(a.anchor)) byAnchor.set(a.anchor, { a, locs: [] }); byAnchor.get(a.anchor).locs.push(chainLocs[i]); } });
          return [...byAnchor.values()];
        }));
      }
      return groups.get(up);
    };
    const dottedHolders = new Set(); // 链上有含 .. 的闭包名字的目录

    /* 闭包：同一实际文件从不同目录到达时按（文件, 所在目录）各算一次——引号形式先找各自的所在目录 */
    const names = new Map(); // 普通名字的键 → 原写法
    const dotted = new Map(); // 含 .. 的名字 → 形状
    const usedLocations = new Map();
    const visited = new Set();
    const scanned = new Map();
    let work = [];
    let ok = true;
    const absolutes = [];
    const fresh = [];
    /* 名字登记：新名字之后要在整条搜索链里找；每个名字只展开一次 */
    const addName = (n) => {
      if (nonAscii(n)) { ok = false; return null; }
      if (absolute(n)) { absolutes.push(n); return null; }
      const shape = shapeOf(n);
      if (!shape) { ok = false; return null; }
      if (shape.key !== undefined) { if (!names.has(shape.key)) { names.set(shape.key, n); fresh.push(n); } }
      else if (!dotted.has(n)) { dotted.set(n, shape); fresh.push(n); }
      return shape;
    };
    const dottedPairs = [];
    const absPrefetch = new Map();
    const enqueueFound = (found, loc) => {
      for (let i = 0; i < found.length; i++) {
        const n = found[i];
        const shape = addName(n);
        if (!shape) continue;
        if (shape.key !== undefined) {
          if (loc.list.has(shape.key)) work.push(`${loc.raw}/${n}`);
        } else {
          dottedPairs.push({ n, loc, shape });
        }
      }
    };
    const visitSync = (p) => {
      const known = fixedFiles.get(p);
      if (!known || !ownerRoot(known.file) || !ownerRoot(known.dir)) return false;
      if (visited.has(known.id)) return true;
      const found = fixedNamesResolved.get(known.file);
      if (found === undefined) return false;
      const loc = fixedLocs.get(known.dirRaw);
      if (!loc || !ownerRoot(loc.real)) return false;
      visited.add(known.id);
      if (found === null || loc.list === null) { ok = false; return true; }
      enqueueFound(found, loc);
      return true;
    };
    const visit = async (p) => {
      let known = fixedFiles.get(p);
      let mutStat = null;
      if (!known || !fixed(known.file) || !fixed(known.dir)) {
        const pre = absPrefetch.get(p);
        if (pre) {
          known = pre.known;
          mutStat = pre.st;
        } else {
          const lst = await fs.lstat(p).catch(() => null);
          if (!lst) return null;
          const isSym = lst.isSymbolicLink();
          const st = isSym ? await statOf(p) : lst;
          if (!st?.isFile()) return null;
          const dirRaw = path.dirname(p);
          const dir = await real(dirRaw);
          const file = isSym ? await real(p) : (dir ? path.join(dir, path.basename(p)) : null);
          if (!file || !dir) { ok = false; return null; }
          known = { file, dir, dirRaw, id: `${fold(file)}\n${fold(dir)}`, size: st.size, mtimeMs: st.mtimeMs };
          mutStat = st;
          if (fixed(file) && fixed(dir)) fixedFiles.set(p, known);
          else if (!fixed(file)) watch(file, st);
        }
      }
      if (visited.has(known.id)) return null;
      visited.add(known.id);
      if (!scanned.has(known.file)) {
        const owner = ownerRoot(known.file);
        if (owner) {
          if (!fixedNames.has(known.file)) {
            const pending = (async () => {
              const store = await owner.store();
              const fileKey = relKey(owner.real, known.file);
              const cached = store && fileKey !== null ? store.getNames(fileKey, known.size, known.mtimeMs) : undefined;
              if (cached !== undefined) {
                fixedNamesResolved.set(known.file, cached);
                return cached;
              }
              const res = await readNames(p);
              if (!res.ok) { fixedNames.delete(known.file); return null; }
              if (store && fileKey !== null) store.setNames(fileKey, known.size, known.mtimeMs, res.names);
              fixedNamesResolved.set(known.file, res.names);
              return res.names;
            })();
            fixedNames.set(known.file, pending);
          }
          scanned.set(known.file, fixedNames.get(known.file));
        } else {
          scanned.set(known.file, namesIn(p, mutStat, known.file));
        }
      }
      const found = await scanned.get(known.file);
      if (found === null) { ok = false; return null; }
      const loc = await location(known.dirRaw);
      if (loc.list === null) { ok = false; return null; }
      if (!loc.fixed) usedLocations.set(loc.raw, loc);
      return { found, loc };
    };

    /* 起点：源文件；-include / -imacros 的相对名字先找 cwd（再走搜索链）；GCC 在 glibc 目标上隐式预包含的 stdc-predef.h 只走搜索链 */
    absolutes.push(path.resolve(cwd, scope.source));
    for (const n of info.forced) if (!absolute(n)) absolutes.push(path.resolve(cwd, n));
    for (const n of [...info.forced, 'stdc-predef.h']) addName(n);
    for (const loc of mutableChain) usedLocations.set(loc.raw, loc);
    while (ok && (work.length || fresh.length || dottedPairs.length || absolutes.length)) {
      if (signal?.aborted) return identity(cmd);
      if (absolutes.length) {
        const absBatch = absolutes.splice(0);
        const checked = await Promise.all(absBatch.map(async (p) => {
          const lst = await fs.lstat(p).catch(() => null);
          if (!lst) return { p, st: null, r: null, dir: null, dirRaw: null };
          const isSym = lst.isSymbolicLink();
          const st = isSym ? await statOf(p) : lst;
          if (!st) return { p, st: null, r: null, dir: null, dirRaw: null };
          const dirRaw = path.dirname(p);
          const dir = await real(dirRaw);
          const r = isSym ? await real(p) : (dir ? path.join(dir, path.basename(p)) : null);
          return { p, st, r, dir, dirRaw };
        }));
        for (const { p, st, r, dir, dirRaw } of checked) {
          if (!fixed(r)) watch(r ?? path.resolve(cwd, p), st);
          if (st?.isFile()) {
            if (r && dir) {
              const known = { file: r, dir, dirRaw, id: `${fold(r)}\n${fold(dir)}`, size: st.size, mtimeMs: st.mtimeMs };
              if (fixed(r) && fixed(dir)) fixedFiles.set(p, known);
              absPrefetch.set(p, { known, st });
            }
            work.push(p);
          }
        }
      }
      if (work.length) {
        const batch = work; work = [];
        let asyncWork = null;
        for (let i = 0; i < batch.length; i++) {
          const p = batch[i];
          if (!visitSync(p)) {
            if (!asyncWork) asyncWork = [p];
            else asyncWork.push(p);
          }
        }
        if (asyncWork) {
          const results = await Promise.all(asyncWork.map(visit));
          for (let i = 0; i < results.length; i++) {
            const r = results[i];
            if (r) enqueueFound(r.found, r.loc);
          }
        }
      }
      if (!ok) break;
      if (fresh.length) {
        const freshBatch = fresh.splice(0);
        for (let i = 0; i < freshBatch.length; i++) {
          const n = freshBatch[i];
          const shape = shapeOf(n);
          if (shape.key !== undefined) {
            if (fixedIndex) {
              const hits = fixedIndex.get(shape.key);
              if (hits) {
                for (let j = 0; j < hits.length; j++) {
                  const loc = hits[j];
                  matchedLocs.add(loc);
                  work.push(`${loc.raw}/${n}`);
                }
              }
            }
            for (let j = 0; j < mutableChain.length; j++) {
              const loc = mutableChain[j];
              if (loc.list.has(shape.key)) {
                matchedLocs.add(loc);
                work.push(`${loc.raw}/${n}`);
              }
            }
            continue;
          }
          for (const { a, locs } of await groupsFor(shape.up)) {
            if (!(await dottedIn(a, shape))) continue;
            for (const loc of locs) { dottedHolders.add(loc.raw); work.push(`${loc.raw}/${n}`); }
          }
        }
      }
      if (dottedPairs.length) {
        await Promise.all(dottedPairs.splice(0).map(async ({ n, loc, shape }) => {
          if (await dottedAt(loc, n, shape)) work.push(`${loc.raw}/${n}`);
        }));
      }
    }
    if (!ok) return identity(cmd);

    /* 拿掉：命令里来自不可变目录、存在、没有任何闭包名字（含 .. 的按拼出的路径问）、也没有预编译头的目录 */
    const needed = (loc) => matchedLocs.has(loc) || (loc.list.size > 0 && hasGch(loc.list)) || dottedHolders.has(loc.raw);
    const needs = new Map();
    let dropped = 0;
    const byRaw = new Map();
    for (let i = 0; i < chainLocs.length; i++) byRaw.set(chainLocs[i].folded, chainLocs[i]);
    for (let i = 0; i < info.dirs.length; i++) {
      const d = info.dirs[i];
      const fast = fixedLocs.get(d.raw);
      const key = fast ? fast.folded : fold(d.raw);
      const loc = byRaw.get(key);
      if (!loc.fixed || !loc.exists) continue; // 可变目录不动；不存在的留给 GCC 照常忽略（-Wmissing-include-dirs 等诊断不变）
      let isNeeded = needs.get(key);
      if (isNeeded === undefined) { isNeeded = needed(loc); needs.set(key, isNeeded); }
      if (isNeeded) continue;
      for (let j = 0; j < d.items.length; j++) d.items[j].dropped = true;
      dropped++;
    }
    if (!dropped) return identity(cmd);

    /* 改写：顶层参数直接去掉；@参数文件里有被拿掉的就写一份内容寻址的副本，放在原位置（GCC 相对 cwd 解析 @file） */
    const scratch = path.resolve(cwd, scope.scratch);
    const render = async (items) => {
      const out = [];
      for (const it of items) {
        if (!it.items) { if (!it.dropped) out.push(it.value); continue; }
        if (!flatten(it.items).some((x) => x.dropped)) { out.push(it.ref); continue; }
        const inner = await render(it.items);
        const text = inner && responseFileText(inner);
        if (!text) return null;
        const file = path.join(scratch, `${sha256(text).slice(0, 24)}.rsp`);
        if (!(await statOf(file))?.isFile()) await writeFileAtomic(file, Buffer.from(text, 'latin1'));
        /* 与 scratch 给出的写法相同：非 ASCII 构建目录时相对 cwd，否则绝对（固定工作目录下也保持绝对，不让旧 GCC 拼出超长路径） */
        out.push(`@${absolute(scope.scratch) ? file : path.relative(cwd, file).split(path.sep).join('/')}`);
      }
      return out;
    };
    const rendered = await render(tree);
    if (!rendered) return identity(cmd);

    /* 运行后核对：可变文件的 stat、可变目录里闭包名字的存在性（重新列目录） */
    const mutable = [...usedLocations.values()];
    const keys = mutable.length ? [...names.keys()] : [];
    const presence = (lists) => {
      const out = new Array(lists.length);
      for (let i = 0; i < lists.length; i++) {
        const l = lists[i];
        if (l === null) { out[i] = null; continue; }
        const hit = [];
        for (let j = 0; j < keys.length; j++) if (l.has(keys[j])) hit.push(j);
        out[i] = hit;
      }
      return out;
    };
    const samePresence = (a, b) => {
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) {
        const x = a[i]; const y = b[i];
        if (x === null || y === null) { if (x !== y) return false; continue; }
        if (x.length !== y.length) return false;
        for (let j = 0; j < x.length; j++) if (x[j] !== y[j]) return false;
      }
      return true;
    };
    const before = presence(mutable.map((l) => l.list));
    const stale = async () => {
      const watchedEntries = [...watched];
      const [watchedStats, mutableLists] = await Promise.all([
        Promise.all(watchedEntries.map(([file]) => statOf(file))),
        Promise.all(mutable.map((l) => (l.exists ? listDir(l.raw) : Promise.resolve(new Set())))),
      ]);
      for (let i = 0; i < watchedEntries.length; i++) {
        if (stampOf(watchedStats[i]) !== watchedEntries[i][1]) return true;
      }
      return !samePresence(presence(mutableLists), before);
    };
    return { argv: [cmd.argv[0], ...rendered], chain: chainLocs.length, dropped, stale };
  } finally {
    await flushStores();
  }
}

/**
 * 按缩短的搜索链执行 exec(argv)。运行后可变输入（stat、闭包名字的存在性）与计划时不同：缩短的前提不再成立，这次结果作废、以原命令执行的结果为准。
 * 没有 cmd.search、无法证明或没有可拿掉的目录时就是 exec(cmd.argv)。
 */
export async function runSearched(cmd, exec, opts = {}) {
  const { signal } = opts;
  const plan = await searchPlan(cmd, opts);
  const r = await exec(plan.argv);
  if (plan.argv === cmd.argv || signal?.aborted || !(await plan.stale())) return r;
  return exec(cmd.argv);
}
