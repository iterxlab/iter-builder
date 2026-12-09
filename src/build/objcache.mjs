/**
 * [INPUT]: 依赖 core/fsx 的 sha256/sha256File/touch/rmrf/renameRetry，core/jobs 的 createInflight/dedupe，arduino/properties 的 splitQuoted，./lookups 的 include 解析事实与查找名记忆预热（hasNamesMemo/primeNamesMemo）。
 * [OUTPUT]: 对外提供 createObjectCache({root, identity, buildDir, sketchDir, sketchForms, immutableRoots, env, shared?}) → {key(cmd, source), lookup(cmd, unit), has(cmd, unit), store(cmd, unit, deps), share(cmd, unit, {compile, signal, owner?, onWait?}) → 'restored'|'shared'|'compiled'}，
 *          以及共享给依赖发现的 commandKeyer（含 listsAllOpened 与跨阶段 _shared 不可变记忆）、供单测的 scanContext（ASCII 路径走 C++ SIMD Buffer.indexOf 锚点快路径）、DEP_SETTLE_MS、inflightUnits()（进程内进行中的领头编译数）。
 * [POS]: build 的全局目标文件缓存（逐编译单元，ccache 直接模式语义）：同一单元、同样编译条件只编一次，跨构建目录、跨项目、设备版与仿真版共用。
 *        直接键 = 键版本 + 平台/工具身份 + 编译器可执行文件身份 + 规范化命令与实际 argv（构建目录、sketch 目录换占位符；命令带 includeDirs 时取不含 {includes} 的 shared 渲染）+ cwd 关系 + @参数文件内容
 *               + 可变 include 目录（不在平台/工具安装目录里的 -I 目录与源文件所在目录）的文件清单 + 影响 GCC 的环境变量；
 *        键下每个条目 = 一份清单：gcc .d 列出的每个依赖（规范化路径 + 内容摘要）+ 目标文件里实际嵌入的上下文路径（构建目录 / sketch 目录 / cwd；
 *        按编码无关的骨架查找，UTF-8、ANSI 代码页、? 替换都算，相对写法连带 cwd，压缩调试节全算嵌入）。
 *        {includes}（本项目导入的全部库目录）随项目而变，不进键：条目另记 include 解析事实（lookups：打开过的全部文件里的每个查找名按搜索顺序在哪些目录里有），
 *        别的项目多导入了不相干的库照样命中；遮蔽了同名头文件、让 __has_include 变真，事实就不同；.d 不全（-MMD）或名字靠宏算出时只与整份相同的列表匹配。
 *        命中 = 直接键相同、清单里每个依赖的当前内容摘要相同、嵌入的上下文路径与本次相同、include 解析事实相同；任何一条不满足就照常编译。
 *        条目只增不改：tmp 目录写好后 rename 发布，同名条目已存在就丢弃自己的（先到先写、后到读），读者永远看不到半截条目。
 *        进行中去重（share）：同一进程里并行的构建（设备版与仿真版）冷缓存时会同时未命中同一单元；按 缓存根 + 直接键 登记领头者，
 *        其余构建等它编译并入缓存后再 lookup（匹配规则不放宽：依赖摘要与嵌入上下文照样核对），命中记 'shared'（等的是并行构建的编译，不是缓存里本来就有的 'restored'），
 *        仍未命中就重新认领、自己编；owner（构建的 variant）随登记保存，跟随者经 onWait 得知在等哪个构建。
 *        登记身份另含源文件内容摘要（直接键不含源内容：设备版/仿真版暂存的 sketch 键同、内容不同，互不等待）；
 *        直接键为 null、或源文件本身入不了缓存（DEP_SETTLE_MS 之内刚写过）的单元不登记、不等待，与以前相同。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { renameRetry, rmrf, sha256, sha256File, touch } from '../core/fsx.mjs';
import { createInflight, dedupe } from '../core/jobs.mjs';
import { splitQuoted } from '../arduino/properties.mjs';
import { createLookups, forcedIncludes, hasNamesMemo, primeNamesMemo } from './lookups.mjs';

/* v2：键不含可变 include 目录列表（{includes}），条目另记 include 解析事实（lookups）；GCC 依赖文件取 -MD（含系统头文件） */
const KEY_VERSION = 'iterb-obj-v2';

/* 依赖在本实例创建前 DEP_SETTLE_MS 之后被改过 → 不知道编译器读到的是改前还是改后，不入缓存（文件时间戳精度与时钟粒度的余量） */
export const DEP_SETTLE_MS = 1000;

/* 同一直接键下最多保留的条目数（同一单元反复修改的历史版本），超出删最旧的 */
const MAX_ENTRIES = 8;

/* GCC 的环境输入：会改变搜索路径、依赖输出或嵌入内容 */
const GCC_ENV = ['CPATH', 'C_INCLUDE_PATH', 'CPLUS_INCLUDE_PATH', 'OBJC_INCLUDE_PATH', 'GCC_EXEC_PREFIX', 'COMPILER_PATH',
  'DEPENDENCIES_OUTPUT', 'SUNPRO_DEPENDENCIES', 'SOURCE_DATE_EPOCH', 'GCC_COMPARE_DEBUG'];

/* include 搜索能“看见”的文件：新增同名文件可能遮蔽原先命中的头文件。
 * 构建产物不算；sketch 主文件（.ino/.pde）不会被 #include（它们由构建合并成 .ino.cpp），不算——否则每个项目的清单都不同，库无法跨项目共用 */
const NOT_INCLUDABLE = /\.(o|d|cmd|a|elf|bin|map|hex|lst|json|tmp|ino|pde)$/i;

const isWin = process.platform === 'win32';
const fold = (p) => (isWin ? p.toLowerCase() : p);
const exists = (p) => fs.stat(p).then(() => true, () => false);

/* 只替换完整的路径记号（后面紧跟引号、空白、路径分隔符、= 或行尾），不误伤以它为前缀的其他路径；
 * = 是 -fdebug-prefix-map=<构建目录>=. 这类“路径=值”选项（compile.mjs 的 Windows 中文构建目录） */
function replacePath(line, target, token) {
  if (!target) return line;
  let idx = line.indexOf(target);
  if (idx < 0) return line;
  const tlen = target.length;
  const len = line.length;
  let out = '';
  let pos = 0;
  while (idx >= 0) {
    out += line.slice(pos, idx);
    const after = idx + tlen;
    let boundary = after === len;
    if (!boundary) {
      const c = line.charCodeAt(after);
      boundary = c === 34 || c === 47 || c === 92 || c === 61 || c === 32 || (c >= 9 && c <= 13) || (c > 127 && /\s/.test(line[after]));
    }
    out += boundary ? token : target;
    pos = after;
    idx = line.indexOf(target, pos);
  }
  return out + line.slice(pos);
}

/* 路径是否在 root 之下（含相等）；Windows 不分大小写（预计算带分隔符前缀，免每次 path.relative） */
function makeInside(root) {
  const base = fold(root);
  const prefix = base.endsWith(path.sep) ? base : base + path.sep;
  return (p) => {
    const fp = fold(p);
    return fp === base || fp.startsWith(prefix);
  };
}

/* ------------------------------------------------------------------ *
 *  文件内容摘要：进程级记忆（mtime + ctime + size 都没变才复用）；设备版与仿真版在同一进程里构建时 SDK 头文件只读一遍
 * ------------------------------------------------------------------ */
const digestMemo = new Map();
const SMALL_PRIME_BYTES = 512 * 1024;

async function fileState(p) {
  const st = await fs.stat(p).catch(() => null);
  return st?.isFile() ? st : null;
}

async function contentDigest(p, knownState = undefined, primeNames = false) {
  const st = knownState === undefined ? await fileState(p) : knownState;
  if (!st) return null;
  const stamp = `${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
  const memo = digestMemo.get(p);
  if (memo?.stamp === stamp) {
    if (!primeNames) return memo.digest;
    const sum = await memo.digest;
    if (sum && !hasNamesMemo(sum) && st.size <= SMALL_PRIME_BYTES) {
      const bytes = await fs.readFile(p).catch(() => null);
      if (bytes && sha256(bytes) === sum) primeNamesMemo(sum, bytes);
    }
    return sum;
  }
  const pending = (primeNames && st.size <= SMALL_PRIME_BYTES
    ? fs.readFile(p).then((bytes) => {
      const sum = sha256(bytes);
      primeNamesMemo(sum, bytes);
      return sum;
    }, () => null)
    : sha256File(p, st).catch(() => null));
  digestMemo.set(p, { stamp, digest: pending });
  return pending;
}

/* 单遍递归扫描目录：同时产出 lookups 所需的折叠文件集（含点文件）与 commandKeyer 直接键所需的排序排除摘要，免双次 readdir 树遍历 */
async function walkDirBoth(root) {
  const lookupSet = new Set();
  async function visit(dir, relSep, relSlash, dotOnly) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return dotOnly ? null : []; }
    if (!dotOnly) entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const slots = dotOnly ? null : [];
    let pending = null;
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const name = e.name;
      const isDot = dotOnly || name.charCodeAt(0) === 46;
      const full = path.join(dir, name);
      const nextSlash = relSlash ? `${relSlash}/${name}` : name;
      const nextSep = relSep ? `${relSep}${path.sep}${name}` : name;
      if (e.isDirectory()) {
        if (!isDot) {
          const idx = slots.length;
          slots.push(null);
          (pending ??= []).push(visit(full, nextSep, nextSlash, false).then((sub) => { slots[idx] = sub; }));
        } else {
          (pending ??= []).push(visit(full, nextSep, nextSlash, true));
        }
      } else if (e.isSymbolicLink()) {
        const idx = isDot ? -1 : slots.length;
        if (!isDot) slots.push(null);
        (pending ??= []).push(fs.stat(full).catch(() => null).then((st) => {
          if (st?.isDirectory()) {
            return visit(full, nextSep, nextSlash, isDot).then((sub) => { if (idx >= 0) slots[idx] = sub; });
          }
          if (st?.isFile()) lookupSet.add(fold(nextSlash));
          if (idx >= 0 && !NOT_INCLUDABLE.test(nextSep)) slots[idx] = nextSep;
        }));
      } else {
        if (e.isFile()) lookupSet.add(fold(nextSlash));
        if (!isDot && !NOT_INCLUDABLE.test(nextSep)) slots.push(nextSep);
      }
    }
    if (pending) await Promise.all(pending);
    if (dotOnly) return null;
    if (!pending) return slots;
    const out = [];
    for (let i = 0; i < slots.length; i++) {
      const item = slots[i];
      if (item === null) continue;
      if (typeof item === 'string') out.push(item);
      else for (let j = 0; j < item.length; j++) out.push(item[j]);
    }
    return out;
  }
  const keyFiles = await visit(root, '', '', false);
  return { lookupSet, keyDigest: sha256(keyFiles.join('\n')) };
}

/* ------------------------------------------------------------------ *
 *  目标文件嵌入了哪些上下文路径：-g 的 DW_AT_comp_dir（cwd）、源文件名与头文件表、__FILE__、#line。
 *  同一路径在目标文件里的字节随来源而不同：#line 与 __FILE__ 原样保留 UTF-8；Windows 上 MinGW GCC 的 getcwd 与 argv
 *  走 ANSI 代码页（本机 GBK/936；字符不在代码页里时是 ? 或近似字符）。所以按“编码无关的骨架”查找：
 *  ASCII 段逐字节匹配（ASCII 字母不分大小写、\ 与 / 等价），每段连续的非 ASCII 字符（n 个码点）匹配 n..4n 个非 NUL 字节
 *  ——UTF-8、任意单/双字节代码页、? 替换都落在其中（GBK 尾字节可以是 \ 或 ASCII 字母，所以这段不排除它们）。
 *  只会多判（无关字节恰好对上骨架 → 当作嵌入，只损失共用），不会漏判。
 *  相对写法（相对 cwd 解析）被找到时，嵌入的内容还取决于 cwd：cwd 一并算作嵌入。
 *  调试节被压缩（SHF_COMPRESSED / .zdebug）时字节里看不到路径：无法判断，全部算作嵌入。
 *  嵌入了的上下文路径进条目清单，只有路径相同的构建才能命中；没嵌入的才跨目录共用。
 * ------------------------------------------------------------------ */
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const relativeForm = (p) => !/^([a-zA-Z]:)?[\\/]/.test(p);

/* 字节级 ASCII 大小写与斜杠（/ 与 \）归一化表，配合原生 C++ SIMD Buffer.indexOf 锚点扫描 */
const NORM_BYTE = new Uint8Array(256);
for (let i = 0; i < 256; i++) NORM_BYTE[i] = i;
for (let i = 65; i <= 90; i++) NORM_BYTE[i] = i + 32; // A-Z -> a-z
NORM_BYTE[92] = 47; // '\\' -> '/'

/* 锚点优先级：非字母非斜杠字节（精确单字节 memchr，最高优先级）> 低频字母（双大小写 memchr） */
const BYTE_RANK = new Uint8Array(256);
BYTE_RANK.fill(200);
for (let i = 48; i <= 57; i++) BYTE_RANK[i] = 180; // 0-9
BYTE_RANK[58] = 250; // ':'
BYTE_RANK[64] = 248; // '@'
BYTE_RANK[126] = 245; // '~'
BYTE_RANK[46] = 170; // '.'
BYTE_RANK[95] = 165; // '_'
BYTE_RANK[45] = 160; // '-'
BYTE_RANK[32] = 120; // ' '
BYTE_RANK[47] = 0;   // '/'
BYTE_RANK[92] = 0;   // '\\'
const RARE_LETTERS = 'qzxjkvwybfghmpcdlunroitsa e';
for (let i = 0; i < RARE_LETTERS.length; i++) {
  const c = RARE_LETTERS.charCodeAt(i);
  if (c >= 97 && c <= 122) {
    const r = 100 - i * 3;
    BYTE_RANK[c] = r;
    BYTE_RANK[c - 32] = r;
  }
}

const ASCII_PLAN_CACHE = new Map();
const isTwoVariant = (b) => (b >= 97 && b <= 122) || b === 47;
const altByte = (b) => (b === 47 ? 92 : b - 32);

function buildAsciiPlan(str) {
  const m = str.length;
  const pat = new Uint8Array(m);
  for (let i = 0; i < m; i++) pat[i] = NORM_BYTE[str.charCodeAt(i)];
  if (m === 0) return { pat, len: 0, kind: 0 };

  /* Tier 1: 2..6 字节连续精确字节段（非字母、非斜杠）。Node.js Buffer.indexOf 对长度 <= 6 走 C++ LinearSearch（AVX2 memchr + C++ 内联校验），
   * >= 7 反而切换标量 Boyer-Moore 慢 4×，因此精确锁定 2..6 字节（首选 4 字节）以同时达到二进制 .o 与文本最高吞吐 */
  let bestRunStart = -1;
  let bestRunLen = 0;
  let bestRunScore = -1;
  let runStart = -1;
  for (let i = 0; i <= m; i++) {
    const exact = i < m && !isTwoVariant(pat[i]);
    if (exact) {
      if (runStart < 0) runStart = i;
    } else if (runStart >= 0) {
      const rlen = i - runStart;
      if (rlen >= 2) {
        const take = rlen > 4 ? 4 : rlen;
        let score = take * 1000;
        let allSpace = true;
        for (let j = runStart; j < runStart + take; j++) {
          const b = pat[j];
          score += BYTE_RANK[b];
          if (b !== 32) allSpace = false;
        }
        if (allSpace) score -= 5000;
        if (score > bestRunScore) { bestRunScore = score; bestRunStart = runStart; bestRunLen = take; }
      }
      runStart = -1;
    }
  }
  if (bestRunStart >= 0) {
    return { pat, len: m, kind: 1, anchorIdx: bestRunStart, n0: Buffer.from(pat.subarray(bestRunStart, bestRunStart + bestRunLen)) };
  }

  /* Tier 2 / Tier 3: 单字节 AVX2 memchr 锚点 + 紧邻 1 字节内联预判（跳过 99.6% 误触发免进 verifyAt） */
  let anchorIdx = 0;
  let bestRank = -1;
  for (let i = 0; i < m; i++) {
    const rank = BYTE_RANK[pat[i]];
    if (rank > bestRank) { bestRank = rank; anchorIdx = i; }
  }
  const b0 = pat[anchorIdx];
  const b1 = isTwoVariant(b0) ? altByte(b0) : -1;
  let checkOff = 0;
  let checkByte = -1;
  if (m > 1) {
    if (anchorIdx + 1 < m && (anchorIdx === 0 || BYTE_RANK[pat[anchorIdx + 1]] >= BYTE_RANK[pat[anchorIdx - 1]])) {
      checkOff = 1;
      checkByte = pat[anchorIdx + 1];
    } else {
      checkOff = -1;
      checkByte = pat[anchorIdx - 1];
    }
  }
  return { pat, len: m, kind: b1 < 0 ? 2 : 3, anchorIdx, b0, b1, checkOff, checkByte };
}

function verifyAt(bytes, start, pat, len) {
  for (let i = 0; i < len; i++) {
    if (NORM_BYTE[bytes[start + i]] !== pat[i]) return false;
  }
  return true;
}

function asciiMatch(bytes, plan) {
  const { pat, len, kind, anchorIdx } = plan;
  const blen = bytes.length;
  if (len === 0) return true;
  if (len > blen) return false;
  const limit = blen - (len - anchorIdx);
  if (kind === 1) {
    const needle = plan.n0;
    let pos = anchorIdx;
    while (pos <= limit) {
      const idx = bytes.indexOf(needle, pos);
      if (idx < 0 || idx > limit) return false;
      if (verifyAt(bytes, idx - anchorIdx, pat, len)) return true;
      pos = idx + 1;
    }
    return false;
  }
  if (kind === 2) {
    const { b0, checkOff, checkByte } = plan;
    let pos = anchorIdx;
    while (pos <= limit) {
      const idx = bytes.indexOf(b0, pos);
      if (idx < 0 || idx > limit) return false;
      if ((checkByte < 0 || NORM_BYTE[bytes[idx + checkOff]] === checkByte) && verifyAt(bytes, idx - anchorIdx, pat, len)) return true;
      pos = idx + 1;
    }
    return false;
  }
  const { b0, b1, checkOff, checkByte } = plan;
  let n0 = bytes.indexOf(b0, anchorIdx);
  let n1 = bytes.indexOf(b1, anchorIdx);
  for (;;) {
    let idx;
    if (n0 >= 0 && n0 <= limit) {
      if (n1 >= 0 && n1 <= limit && n1 < n0) {
        idx = n1;
        n1 = bytes.indexOf(b1, idx + 1);
      } else {
        idx = n0;
        n0 = bytes.indexOf(b0, idx + 1);
      }
    } else if (n1 >= 0 && n1 <= limit) {
      idx = n1;
      n1 = bytes.indexOf(b1, idx + 1);
    } else {
      return false;
    }
    if ((checkByte < 0 || NORM_BYTE[bytes[idx + checkOff]] === checkByte) && verifyAt(bytes, idx - anchorIdx, pat, len)) return true;
  }
}

const SKELETON_CACHE = new Map();
function skeleton(value) {
  let re = SKELETON_CACHE.get(value);
  if (re) return re;
  const body = value.replace(/[^\x00-\x7f]+/g, (run) => `\0${[...run].length}\0`).split('\0')
    .map((part, i) => (i % 2 ? `[^\\x00]{${part},${4 * part}}` : escapeRe(part).replace(/\\\\|\//g, '[\\\\/]')))
    .join('');
  re = new RegExp(body, 'i');
  if (SKELETON_CACHE.size >= 256) SKELETON_CACHE.clear();
  SKELETON_CACHE.set(value, re);
  return re;
}

function contextMatcher(value) {
  let entry = ASCII_PLAN_CACHE.get(value);
  if (entry) return entry;
  let pureAscii = true;
  let bestStart = 0;
  let bestLen = 0;
  let runStart = 0;
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) > 127) {
      pureAscii = false;
      if (i - runStart > bestLen) { bestLen = i - runStart; bestStart = runStart; }
      runStart = i + 1;
    }
  }
  if (!pureAscii && value.length - runStart > bestLen) {
    bestLen = value.length - runStart;
    bestStart = runStart;
  }
  if (pureAscii) {
    entry = { pureAscii: true, plan: buildAsciiPlan(value), anchor: null, re: null };
  } else {
    entry = {
      pureAscii: false,
      plan: null,
      anchor: bestLen >= 2 ? buildAsciiPlan(value.slice(bestStart, bestStart + bestLen)) : null,
      re: skeleton(value),
    };
  }
  if (ASCII_PLAN_CACHE.size >= 256) ASCII_PLAN_CACHE.clear();
  ASCII_PLAN_CACHE.set(value, entry);
  return entry;
}

/* ELF 里有被压缩的节（SHF_COMPRESSED）或 GNU 旧式 .zdebug 节：路径可能藏在压缩数据里 */
function opaque(bytes) {
  if (bytes.includes('.zdebug')) return true;
  if (bytes.length < 52 || bytes.readUInt32BE(0) !== 0x7f454c46) return false;
  const is64 = bytes[4] === 2; const le = bytes[5] === 1;
  const u16 = (o) => (le ? bytes.readUInt16LE(o) : bytes.readUInt16BE(o));
  const u32 = (o) => (le ? bytes.readUInt32LE(o) : bytes.readUInt32BE(o));
  const shoff = is64 ? Number(le ? bytes.readBigUInt64LE(0x28) : bytes.readBigUInt64BE(0x28)) : u32(0x20);
  const [entsize, shnum] = is64 ? [u16(0x3a), u16(0x3c)] : [u16(0x2e), u16(0x30)];
  if (shoff + (is64 ? 0x28 : 0x18) > bytes.length) return shoff !== 0;
  /* 节数 ≥ 0xff00 时 e_shnum 为 0，真实节数在 0 号节头的 sh_size 里（-ffunction-sections 的大单元） */
  const count = shnum || (shoff ? (is64 ? Number(le ? bytes.readBigUInt64LE(shoff + 0x20) : bytes.readBigUInt64BE(shoff + 0x20)) : u32(shoff + 0x14)) : 0);
  for (let i = 0; i < count; i++) {
    const at = shoff + i * entsize + 8; // sh_flags；SHF_COMPRESSED = 0x800 在低 32 位
    if (at + 4 > bytes.length) return true; // 节表读不全：无法判断
    if (u32(is64 && !le ? at + 4 : at) & 0x800) return true;
  }
  return false;
}

export function scanContext(objectBytes, context) {
  const unreadable = opaque(objectBytes);
  let hay = null;
  const embedded = {};
  /* 每种写法都要查：找到绝对写法后，同一目标文件里还可能有相对写法（例如 #line 是绝对 sketch 路径、调试信息的头文件目录表是相对 -I） */
  for (const kind in context) {
    if (!Object.hasOwn(context, kind)) continue;
    const values = context[kind];
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (!v) continue;
      if (!unreadable) {
        const m = contextMatcher(v);
        if (m.pureAscii) {
          if (!asciiMatch(objectBytes, m.plan)) continue;
        } else {
          if (m.anchor && !asciiMatch(objectBytes, m.anchor)) continue;
          if (hay === null) hay = objectBytes.toString('latin1');
          if (!m.re.test(hay)) continue;
        }
      }
      embedded[kind] = values[0];
      if (relativeForm(v) && context.cwd?.[0]) embedded.cwd = context.cwd[0];
    }
  }
  return embedded;
}

const DIR_FLAGS = ['-I', '-iquote', '-isystem', '-idirafter', '-iprefix'];
/* -isystem/-idirafter 下的头文件不进 -MMD 的 .d，-iprefix 下的目录由 -iwithprefix* 拼出：这些若指向可变目录就无法按依赖核对，不缓存 */
const UNTRACKED = new Set(['-isystem', '-idirafter', '-iprefix']);

function dirArgs(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const flag = a.startsWith('-I') ? '-I' : DIR_FLAGS.find((f) => a.startsWith(f));
    if (!flag) continue;
    const value = a === flag ? args[++i] : a.slice(flag.length);
    if (value !== undefined) out.push({ flag, dir: value });
  }
  return out;
}

/**
 * 一条编译器命令的直接键与依赖规范化（目标文件缓存与依赖发现缓存共用）。
 * @param {{identity: string, buildDir: string, sketchDir?: string|null, sketchForms?: string[], immutableRoots?: string[], env?: object}} o
 *   identity：平台与工具链身份；immutableRoots：平台/工具安装目录与库存储的版本目录（路径即版本身份，其中的文件不入清单、不逐个核对）。
 * @returns {{key(cmd, source): Promise<string|null>, normDep(abs): string, denormDep(n): string|null, digest(abs): Promise<string|null>,
 *            mutable(abs): boolean, inBuild(abs): boolean, since: number}}
 */
export function commandKeyer({ identity, buildDir, sketchDir = null, sketchForms = [], immutableRoots = [], env = process.env, shared = null }) {
  const since = Date.now(); // 之后被改过的依赖不入缓存（本实例的摘要记忆都在此之后算出）
  const build = path.resolve(buildDir);
  const forms = [...new Set(sketchForms.filter((f) => f && f !== '.'))].sort((a, b) => b.length - a.length);
  const sketchAbs = sketchDir ? path.resolve(sketchDir) : null;
  const envText = GCC_ENV.filter((k) => env[k] !== undefined).map((k) => `${k}=${env[k]}`).join('\n');
  const sharedState = shared ?? {
    immutableChecks: immutableRoots.filter(Boolean).map((r) => makeInside(path.resolve(r))),
    mutableMemo: new Map(),
    exeMemo: new Map(),
    immStateResolved: new Map(),
    immStatePending: new Map(),
    immDigestResolved: new Map(),
    immDigestPending: new Map(),
    immResponseMeta: new Map(),
    immResponseDirs: new Map(),
    lookupsVerdicts: new Map(),
  };
  const { immutableChecks, mutableMemo, exeMemo, immStateResolved, immStatePending, immDigestResolved, immDigestPending, immResponseMeta, immResponseDirs } = sharedState;
  const inBuild = makeInside(build);
  const inSketch = sketchAbs ? makeInside(sketchAbs) : null;
  const memo = new Map();
  const once = (k, fn) => { if (!memo.has(k)) memo.set(k, fn()); return memo.get(k); };
  const mutable = (abs) => {
    let hit = mutableMemo.get(abs);
    if (hit === undefined) {
      hit = !immutableChecks.some((check) => check(abs));
      mutableMemo.set(abs, hit);
    }
    return hit;
  };
  /* 同一构建实例内共享的 stat 与内容摘要：不可变路径跨阶段共享（discover/early/sketch/libraries/core），可变路径每阶段独立 */
  const stateResolved = new Map();
  const statePending = new Map();
  const stateOf = (abs) => {
    if (stateResolved.has(abs)) return Promise.resolve(stateResolved.get(abs));
    const isMut = mutable(abs);
    if (!isMut && immStateResolved.has(abs)) {
      const st = immStateResolved.get(abs);
      stateResolved.set(abs, st);
      return Promise.resolve(st);
    }
    const pendMap = isMut ? statePending : immStatePending;
    let p = pendMap.get(abs);
    if (!p) {
      p = fileState(abs).then((st) => {
        stateResolved.set(abs, st);
        if (!isMut) immStateResolved.set(abs, st);
        pendMap.delete(abs);
        return st;
      });
      pendMap.set(abs, p);
    }
    return p;
  };
  const digestResolved = new Map();
  const digestPending = new Map();
  const digest = (abs, primeNames = false) => {
    if (digestResolved.has(abs)) {
      const sum = digestResolved.get(abs);
      if (!primeNames || !sum || hasNamesMemo(sum)) return Promise.resolve(sum);
      return stateOf(abs).then((st) => contentDigest(abs, st, true));
    }
    const isMut = mutable(abs);
    if (!isMut && immDigestResolved.has(abs)) {
      const sum = immDigestResolved.get(abs);
      digestResolved.set(abs, sum);
      if (!primeNames || !sum || hasNamesMemo(sum)) return Promise.resolve(sum);
      return stateOf(abs).then((st) => contentDigest(abs, st, true));
    }
    const pendMap = isMut ? digestPending : immDigestPending;
    let p = pendMap.get(abs);
    if (!p) {
      p = stateOf(abs).then((st) => contentDigest(abs, st, primeNames)).then((sum) => {
        digestResolved.set(abs, sum);
        if (!isMut) immDigestResolved.set(abs, sum);
        pendMap.delete(abs);
        return sum;
      });
      pendMap.set(abs, p);
    } else if (primeNames) {
      return p.then((sum) => {
        if (!sum || hasNamesMemo(sum)) return sum;
        return stateOf(abs).then((st) => contentDigest(abs, st, true));
      });
    }
    return p;
  };

  const buildForms = [...new Set([buildDir, build])].sort((a, b) => b.length - a.length);
  const normalizeLine = (line) => forms.reduce((s, f) => replacePath(s, f, '<SKETCH>'), buildForms.reduce((s, f) => replacePath(s, f, '<BUILD>'), line));

  /* 依赖的绝对路径 ↔ 规范化路径（构建目录、sketch 目录之下的换占位符，其余原样） */
  const rel = (from, abs) => path.relative(from, abs).split(path.sep).join('/');
  const normDep = (abs) => {
    if (inBuild(abs)) return `<BUILD>/${rel(build, abs)}`;
    if (inSketch?.(abs)) return `<SKETCH>/${rel(sketchAbs, abs)}`;
    return abs;
  };
  const denormDep = (n) => {
    if (n.startsWith('<BUILD>/')) return path.join(build, n.slice(8));
    if (n.startsWith('<SKETCH>/')) return sketchAbs ? path.join(sketchAbs, n.slice(9)) : null;
    return n;
  };

  /* @参数文件：内容入键，其中的参数参与 include 目录分析（ESP32 的 build_opt.h 可以写 -I）；不可变 @file 跨阶段共享解析与目录分析 */
  const response = (abs) => once(`rsp:${abs}`, () => fs.readFile(abs).catch(() => Buffer.alloc(0)));
  const responseMeta = (abs) => {
    const isMut = mutable(abs);
    if (!isMut && immResponseMeta.has(abs)) return immResponseMeta.get(abs);
    const p = once(`rspmeta:${abs}`, async () => {
      const bytes = await response(abs);
      const digestHex = sha256(bytes);
      const text = bytes.toString('utf8').replace(/\s+/g, ' ').trim();
      const args = text ? splitQuoted(text) : [];
      const dirs = dirArgs(args);
      const hasMmd = args.some((a) => a === '-MMD' || a === '-MM');
      const forced = forcedIncludes(args);
      return { digestHex, args, dirs, hasMmd, forced };
    });
    if (!isMut) immResponseMeta.set(abs, p);
    return p;
  };
  /* 同一 @参数文件在同一 cwd 下的可变 include 目录分析只算一次（ESP32 @flags/includes 的 325 个不可变 SDK 目录免逐单元重扫） */
  const responseDirs = (abs, cwd) => {
    const k = `${cwd}\n${abs}`;
    const isMut = mutable(abs);
    if (!isMut && immResponseDirs.has(k)) return immResponseDirs.get(k);
    const p = once(`rspdirs:${k}`, async () => {
      const meta = await responseMeta(abs);
      let untrackedMutable = false;
      const watched = [];
      for (let i = 0; i < meta.dirs.length; i++) {
        const d = meta.dirs[i];
        const resolved = path.resolve(cwd, d.dir);
        if (!mutable(resolved)) continue;
        if (UNTRACKED.has(d.flag)) { untrackedMutable = true; break; }
        watched.push(resolved);
      }
      return { digestHex: meta.digestHex, untrackedMutable, watched };
    });
    if (!isMut) immResponseDirs.set(k, p);
    return p;
  };
  /* 可变目录单遍遍历：同一 commandKeyer 实例内 commandKeyer.listing 与 lookups.listDir 共享同一份遍历结果 */
  const dirWalk = (dir) => once(`walk:${dir}`, () => walkDirBoth(dir));
  const listing = (dir) => dirWalk(dir).then((w) => w.keyDigest);
  const exeIdentity = (exe) => {
    if (!exeMemo.has(exe)) {
      exeMemo.set(exe, (async () => {
        for (const p of isWin ? [exe, `${exe}.exe`] : [exe]) {
          const st = await fileState(p);
          if (st) return `${st.size}:${st.mtimeMs}`;
        }
        return 'unknown';
      })());
    }
    return exeMemo.get(exe);
  };

  /* 实际参数（@参数文件展开）与参数文件内容摘要 */
  async function expand(cmd) {
    const cwd = path.resolve(cmd.cwd ?? process.cwd());
    const args = [];
    const responses = [];
    const argv = cmd.argv;
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (!a.startsWith('@')) { args.push(a); continue; }
      const meta = await responseMeta(path.resolve(cwd, a.slice(1)));
      responses.push(`${normalizeLine(a)}=${meta.digestHex}`);
      for (let j = 0; j < meta.args.length; j++) args.push(meta.args[j]);
    }
    return { cwd, args, responses };
  }

  /**
   * 直接键；include 搜索里有无法按 .d 核对的可变目录时返回 null（不缓存）。
   * cmd.includeDirs（编译单元与发现预处理的 {includes}：本项目导入的库目录）给了时，键取 cmd.shared（同一配方、{includes} 为空的渲染）：
   * 这份列表随项目导入了哪些库而变，它对结果的影响只经由头文件查找，由条目里的解析事实核对（resolution / sameResolution），不进键。
   */
  async function key(cmd, source) {
    const variable = Boolean(cmd.includeDirs);
    if (variable) cmd = { ...cmd, ...cmd.shared };
    const cwd = path.resolve(cmd.cwd ?? process.cwd());
    const argv = cmd.argv;
    const directArgs = [];
    const responses = [];
    const watchedSet = new Set();
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (!a.startsWith('@')) { directArgs.push(a); continue; }
      const summary = await responseDirs(path.resolve(cwd, a.slice(1)), cwd);
      if (summary.untrackedMutable) return null;
      responses.push(`${normalizeLine(a)}=${summary.digestHex}`);
      for (let j = 0; j < summary.watched.length; j++) watchedSet.add(summary.watched[j]);
    }
    const directDirs = dirArgs(directArgs);
    for (let i = 0; i < directDirs.length; i++) {
      const d = directDirs[i];
      const abs = path.resolve(cwd, d.dir);
      if (!mutable(abs)) continue;
      if (UNTRACKED.has(d.flag)) return null;
      watchedSet.add(abs);
    }
    const srcDir = path.dirname(path.resolve(cwd, source));
    if (mutable(srcDir)) watchedSet.add(srcDir);
    const watched = [...watchedSet].sort();
    const lists = await Promise.all(watched.map(async (d) => `${normDep(d)}:${await listing(d)}`));
    // 按归一化后的路径排序；项目目录名不能改变它相对全局库目录的顺序。
    return sha256([KEY_VERSION, identity, `exe=${await exeIdentity(path.resolve(cwd, argv[0]))}`, normalizeLine(cmd.line),
      JSON.stringify(argv.map(normalizeLine)),
      `cwd=${fold(cwd) === fold(build) ? '<BUILD>' : '<CWD>'}`, `includes=${variable ? 'variable' : 'fixed'}`, ...responses, ...lists.sort(), envText].join('\n'));
  }

  const lookups = createLookups({
    mutable,
    normDir: normDep,
    digest,
    digestResolved,
    sharedVerdicts: sharedState.lookupsVerdicts,
    listDirFn: (dir) => dirWalk(dir).then((w) => w.lookupSet),
  });
  const includeDirs = (cmd) => cmd.includeDirs.map((d) => path.resolve(cmd.cwd ?? process.cwd(), d));

  /** 命令（含 @参数文件）是否含 -MMD/-MM 或存在读不到的 @参数文件（供 early.mjs 复用已解析的 responseMeta，免逐单元重读磁盘）。 */
  async function listsAllOpened(cmd) {
    if (!cmd.argv.includes('-MD')) return false;
    const cwd = path.resolve(cmd.cwd ?? process.cwd());
    const argv = cmd.argv;
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (a === '-MMD' || a === '-MM') return false;
      if (a.startsWith('@')) {
        const abs = path.resolve(cwd, a.slice(1));
        if (!(await stateOf(abs))) return false;
        const meta = await responseMeta(abs);
        if (meta.hasMmd) return false;
      }
    }
    return true;
  }

  /**
   * 可变 include 目录列表的解析事实（条目里记下，命中时核对）。files：这次打开过的全部文件（绝对路径）。
   * depfile：files 来自编译器的 .d——实际参数（含 @参数文件）里有 -MMD / -MM 时 .d 不列系统头文件，系统头文件里的查找看不见，不算列全；
   * 发现阶段的 files 来自 -H（列出全部打开过的文件），不受此限。
   * 列不全（.d 不完整、名字靠宏算出）时退回整份目录列表的精确摘要。命令没有可变目录列表时是 {fixed: true}。
   */
  async function resolution(cmd, files, { depfile = false } = {}) {
    if (!cmd.includeDirs) return { fixed: true };
    const dirs = includeDirs(cmd);
    const cwd = path.resolve(cmd.cwd ?? process.cwd());
    const argv = cmd.argv;
    let hasMmd = false;
    const directArgs = [];
    const forced = [];
    for (let i = 1; i < argv.length; i++) {
      const a = argv[i];
      if (a.startsWith('@')) {
        const meta = await responseMeta(path.resolve(cwd, a.slice(1)));
        if (meta.hasMmd) hasMmd = true;
        for (let j = 0; j < meta.forced.length; j++) forced.push(meta.forced[j]);
        continue;
      }
      if (a === '-MMD' || a === '-MM') hasMmd = true;
      directArgs.push(a);
    }
    if (!(depfile && hasMmd)) {
      const directForced = forcedIncludes(directArgs);
      const names = forced.length && directForced.length ? [...forced, ...directForced] : forced.length ? forced : directForced;
      const facts = await lookups.facts({ files, dirs, names });
      if (facts) return facts;
    }
    return { exact: lookups.exact(dirs) };
  }

  /** 条目记下的解析事实对这次命令是否仍然成立（files：条目依赖在本构建里的绝对路径）。 */
  async function sameResolution(stored, cmd, files) {
    if (!stored || typeof stored !== 'object') return false;
    if (!cmd.includeDirs) return stored.fixed === true;
    const dirs = includeDirs(cmd);
    if (typeof stored.exact === 'string') return stored.exact === lookups.exact(dirs);
    if (!Array.isArray(stored.names) || typeof stored.digest !== 'string') return false;
    return stored.digest === await lookups.digest(stored.names, dirs, files);
  }

  /** 追加目录不变式（lookups.appendInvariant）：cmd 的 {includes} 之后再追加 appended 里的目录，这次编译（files：.d 列出的打开过的文件，绝对路径）的每次查找都不变 */
  const appendInvariant = (cmd, files, appended) => lookups.appendInvariant({ files, prefix: includeDirs(cmd), appended });

  /** 进行中去重的身份：同一键下可变目录列表不同的两次编译互不等待（规范化后比较；设备版与仿真版的列表相同） */
  const variant = (cmd) => (cmd.includeDirs ? JSON.stringify(includeDirs(cmd).map(normDep)) : '');

  return { key, resolution, sameResolution, appendInvariant, listsAllOpened, variant, normDep, denormDep, digest, digestResolved, stateOf, stateResolved, mutable, inBuild, since, build, sketchAbs, forms, _shared: sharedState };
}

/**
 * @param {{root: string, identity: string, buildDir: string, sketchDir?: string|null, sketchForms?: string[], immutableRoots?: string[], env?: object}} o
 *   root：缓存根（<ITERB_HOME>/cache/objects）；其余同 commandKeyer。
 */
export function createObjectCache({ root, ...scope }) {
  const { key, resolution, sameResolution, variant, normDep, denormDep, digest, digestResolved, stateOf, stateResolved, since, build, sketchAbs, forms } = commandKeyer(scope);
  const buildDir = scope.buildDir;
  const ensuredDirs = new Set();
  const ensureDir = (dir) => {
    if (ensuredDirs.has(dir)) return null;
    return fs.mkdir(dir, { recursive: true }).then(() => { ensuredDirs.add(dir); });
  };

  /* 本次构建的上下文路径（Windows 非 ASCII 构建目录时命令里还有相对 cwd 的写法；找到相对写法时 cwd 一并算嵌入） */
  const context = (cmd) => ({
    build: [build, buildDir],
    sketch: sketchAbs ? [sketchAbs, ...forms] : [],
    cwd: [path.resolve(cmd.cwd ?? process.cwd())],
  });

  const rootAbs = path.resolve(root);
  const entriesDir = (k) => path.join(rootAbs, k.slice(0, 2), k);
  /* 能入缓存的依赖：是文件，且在本实例创建前 DEP_SETTLE_MS 之前就写完（store 与 share 用同一条规则） */
  const storable = (st) => Boolean(st) && Math.max(st.mtimeMs, st.ctimeMs) < since - DEP_SETTLE_MS;

  async function matches(manifest, ctx) {
    for (const [kind, value] of Object.entries(manifest.context)) if (fold(ctx[kind]?.[0] ?? '') !== fold(value)) return null;
    const deps = manifest.deps;
    const len = deps.length;
    const abs = new Array(len);
    let waiting = null;
    for (let i = 0; i < len; i++) {
      const p = denormDep(deps[i][0]);
      if (!p) return null;
      abs[i] = p;
      const hit = digestResolved.get(p);
      if (hit !== undefined) {
        if (hit !== deps[i][1]) return null;
      } else {
        (waiting ??= []).push([i, digest(p)]);
      }
    }
    if (waiting) {
      const resolved = await Promise.all(waiting.map((w) => w[1]));
      for (let j = 0; j < waiting.length; j++) {
        if (resolved[j] !== deps[waiting[j][0]][1]) return null;
      }
    }
    return abs;
  }

  /* 条目逐个核对（依赖摘要、嵌入上下文、include 解析事实），每个成立的条目交给 take；take 返回 true 即停 */
  async function each(cmd, unit, take, precomputedKey = undefined) {
    const k = precomputedKey === undefined ? await key(cmd, unit.source) : precomputedKey;
    if (!k) return false;
    const dir = entriesDir(k);
    /* 最近使用（容量上限按它淘汰，store/gc 的 trimCaches）：读之前记下，正在读的键目录不会被淘汰；键目录不存在 = 未命中 */
    if (!(await touch(dir))) return false;
    const names = (await fs.readdir(dir).catch(() => [])).filter((n) => !n.startsWith('.')).sort();
    if (names.length === 0) return false;
    const ctx = context(cmd);
    if (names.length === 1) {
      const manifest = await fs.readFile(path.join(dir, names[0], 'manifest.json'), 'utf8').then(JSON.parse, () => null);
      if (!manifest) return false;
      const deps = await matches(manifest, ctx);
      if (!deps || !(await sameResolution(manifest.resolve, cmd, deps))) return false;
      return Boolean(await take(path.join(dir, names[0]), manifest, deps));
    }
    const manifests = await Promise.all(names.map((name) => fs.readFile(path.join(dir, name, 'manifest.json'), 'utf8').then(JSON.parse, () => null)));
    for (let i = 0; i < names.length; i++) {
      const manifest = manifests[i];
      if (!manifest) continue; // 正被淘汰的条目
      const deps = await matches(manifest, ctx);
      if (!deps || !(await sameResolution(manifest.resolve, cmd, deps))) continue;
      if (await take(path.join(dir, names[i]), manifest, deps)) return true;
    }
    return false;
  }

  const escDep = (p) => (p.includes(' ') ? p.replace(/ /g, '\\ ') : p);

  /** 命中 → 单遍读取校验目标文件后并发写入 tmp 与 .d 再 rename 至 unit.object（新文件 mtime 即现在），返回 true；未命中返回 false。 */
  async function lookup(cmd, unit, precomputedKey = undefined) {
    return each(cmd, unit, async (entry, manifest, deps) => {
      const object = unit.object;
      const bytes = await fs.readFile(path.join(entry, 'object.o')).catch(() => null);
      if (!bytes || sha256(bytes) !== manifest.object) return false;
      const tmp = `${object}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
      const dirP = ensureDir(path.dirname(object));
      if (dirP) await dirP;
      await Promise.all([
        fs.writeFile(tmp, bytes),
        fs.writeFile(object.replace(/\.o$/, '.d'), `${escDep(object)}: ${deps.map(escDep).join(' \\\n ')}\n`),
      ]);
      await renameRetry(tmp, object);
      return true;
    }, precomputedKey);
  }

  /** 只核对不复制：有成立的条目（lookup 会命中，条目里的目标文件还在）时为 true。 */
  async function has(cmd, unit) {
    return each(cmd, unit, (entry) => fs.stat(path.join(entry, 'object.o')).then(() => true, () => false));
  }

  /**
   * 编译成功后入缓存。deps：gcc .d 列出的依赖（相对 cmd.cwd）。
   * 依赖在本实例创建前 DEP_SETTLE_MS 之后被改过、或读不到 → 不入（返回 false）：编译器读到的内容无法确定。
   */
  async function store(cmd, unit, deps) {
    const keyP = key(cmd, unit.source);
    const cwd = cmd.cwd ?? process.cwd();
    const len = deps.length;
    const absDeps = new Array(len);
    let pendingStates = null;
    for (let i = 0; i < len; i++) {
      const abs = path.resolve(cwd, deps[i]);
      absDeps[i] = abs;
      const st = stateResolved.get(abs);
      if (st !== undefined) {
        if (!storable(st)) return false;
      } else {
        (pendingStates ??= []).push(stateOf(abs));
      }
    }
    const [k, states] = await Promise.all([keyP, pendingStates ? Promise.all(pendingStates) : null]);
    if (!k) return false;
    if (states) {
      for (let i = 0; i < states.length; i++) if (!storable(states[i])) return false;
    }
    const dir = entriesDir(k);
    const tmp = path.join(dir, `.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
    /* 建暂存目录就更新了键目录的修改时间（= 正在用）；与依赖哈希、读目标文件并发执行，隐藏 mkdir 延迟。
     * Node fs.mkdir(..., { recursive: true }) 返回首个新建的祖先路径：若 !== tmp 说明键目录刚刚新建，
     * 必然无旧条目，可省去 exists(target) 与事后 evict(dir) 扫描 */
    const mkdirP = fs.mkdir(tmp, { recursive: true });
    const needFacts = Boolean(cmd.includeDirs);
    const resolveDigests = async () => {
      const out = new Array(len);
      let waiting = null;
      for (let i = 0; i < len; i++) {
        const abs = absDeps[i];
        const sum = digestResolved.get(abs);
        if (sum !== undefined && (!needFacts || !sum || hasNamesMemo(sum))) {
          if (!sum) return null;
          out[i] = sum;
        } else {
          (waiting ??= []).push([i, digest(abs, needFacts)]);
        }
      }
      if (waiting) {
        const sums = await Promise.all(waiting.map((w) => w[1]));
        for (let j = 0; j < waiting.length; j++) {
          if (!sums[j]) return null;
          out[waiting[j][0]] = sums[j];
        }
      }
      return out;
    };
    let depDigests; let bytes; let firstCreated;
    try {
      [depDigests, bytes, firstCreated] = await Promise.all([
        resolveDigests(),
        fs.readFile(unit.object),
        mkdirP.catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e))),
      ]);
    } catch (e) {
      const created = await mkdirP.catch(() => null);
      await rmrf(tmp).catch(() => {});
      if (created && fold(created) !== fold(tmp)) await fs.rmdir(dir).catch(() => {});
      throw e;
    }
    const dirExisted = firstCreated === undefined || (firstCreated !== null && fold(firstCreated) === fold(tmp));
    if (!depDigests || firstCreated === null) {
      await rmrf(tmp).catch(() => {});
      if (!dirExisted) await fs.rmdir(dir).catch(() => {});
      return false;
    }
    const resolve = await resolution(cmd, absDeps, { depfile: true });
    const entries = new Array(len);
    for (let i = 0; i < len; i++) entries[i] = [normDep(absDeps[i]), depDigests[i]];
    const embeddedCtx = scanContext(bytes, context(cmd));
    const objHash = sha256(bytes);
    const depsJson = JSON.stringify(entries);
    const ctxJson = JSON.stringify(embeddedCtx);
    const resJson = JSON.stringify(resolve);
    const entryId = sha256(`[${depsJson},${ctxJson},${resJson}]`).slice(0, 32);
    const target = path.join(dir, entryId);
    if (dirExisted && await exists(target)) {
      await rmrf(tmp).catch(() => {});
      return touch(dir);
    }
    const manifestJson = `{"deps":${depsJson},"context":${ctxJson},"resolve":${resJson},"object":${JSON.stringify(objHash)}}`;
    /* 容量淘汰恰好在 mkdir 之前一刻核对过、随后把键目录改名移走时，
     * 暂存写到一半找不到目录（ENOENT）：这个条目没入缓存，只损失共用，不影响本次编译 */
    try {
      await Promise.all([
        fs.writeFile(path.join(tmp, 'object.o'), bytes),
        fs.writeFile(path.join(tmp, 'manifest.json'), manifestJson),
      ]);
      await publish(tmp, target);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      return false;
    }
    if (dirExisted) await evict(dir);
    return true;
  }

  /**
   * 取得一个单元的目标文件，同一进程里同一单元（同一缓存根与直接键）同时只编一份。
   * 命中 → 复制，返回 'restored'；有领头者 → 等它结束（本构建的 signal 取消立即 ABORTED；开始等之前 onWait(领头者的 owner)），之后重新 lookup，命中返回 'shared'；
   * 没有领头者 → 自己领头：compile() 编译并入缓存后返回 'compiled'。领头者的失败与取消只抛给它自己的构建。
   */
  async function share(cmd, unit, { compile, signal, owner, onWait }) {
    const k = await key(cmd, unit.source);
    if (!k) return compile(); // 不可缓存：lookup 必然未命中、store 不入，照旧直接编译
    /* 等过领头者之后命中的是它刚入缓存的条目：'shared'（这次构建等了并行构建的编译），与本来就在缓存里的 'restored' 分开 */
    const restore = async ({ waited = false } = {}) => ((await lookup(cmd, unit, k)) ? (waited ? 'shared' : 'restored') : null);
    /* 只有领头者的结果真能被跟随者复用时才登记、才等：
     * - 源文件本身入不了缓存（本实例创建前 DEP_SETTLE_MS 之内被写过，例如刚暂存的 sketch .ino.cpp）→ 领头者不会 store，等了也白等；
     * - 直接键不含源文件内容（ccache 直接模式里它在清单中核对）：设备版与仿真版暂存的 .ino.cpp 键相同、内容不同（#line 里是各自的绝对路径），
     *   所以登记身份 = 缓存根 + 直接键 + 源文件内容摘要，内容不同的单元互不等待。 */
    const source = path.resolve(cmd.cwd ?? process.cwd(), unit.source);
    const sum = storable(await stateOf(source)) ? await digest(source) : null;
    if (!sum) return (await restore()) ?? compile();
    return dedupe(inflight, `${root}\n${k}\n${sum}\n${variant(cmd)}`, { lookup: restore, work: compile, signal, what: `compile ${path.basename(unit.source)}`, owner, onWait });
  }

  return { key, lookup, has, store, share };
}

/* 进程内正在编译的单元（缓存根 + 直接键 → 领头者）：跨 createObjectCache 实例、跨构建共用 */
const inflight = createInflight();

/** 进程内正在进行的领头编译数（单测核对登记全部解除）。 */
export const inflightUnits = () => inflight.size;

/* 发布：rename 是原子的；目标已被别的构建先发布（同一依赖内容与上下文）→ 丢弃自己的 */
async function publish(tmp, target) {
  try { await fs.rename(tmp, target); return; } catch (e) {
    if (!['EPERM', 'EEXIST', 'ENOTEMPTY', 'EACCES', 'EBUSY'].includes(e.code)) { await rmrf(tmp); throw e; }
  }
  if (await exists(target)) { await rmrf(tmp); return; }
  try { await renameRetry(tmp, target); } catch (e) {
    await rmrf(tmp);
    if (!(await exists(target))) throw e;
  }
}

/* 同一直接键下只留最近 MAX_ENTRIES 个条目。淘汰是可选的整理：被并发读者占用删不掉的留到下次，读者对消失的条目按未命中处理 */
async function evict(dir) {
  const names = (await fs.readdir(dir).catch(() => [])).filter((n) => !n.startsWith('.'));
  if (names.length <= MAX_ENTRIES) return;
  const aged = await Promise.all(names.map(async (n) => ({ n, t: (await fs.stat(path.join(dir, n)).catch(() => null))?.mtimeMs ?? 0 })));
  aged.sort((a, b) => a.t - b.t);
  await Promise.all(aged.slice(0, aged.length - MAX_ENTRIES).map(({ n }) => rmrf(path.join(dir, n)).catch(() => {})));
}
