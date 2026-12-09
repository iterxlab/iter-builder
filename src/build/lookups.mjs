/**
 * [INPUT]: 依赖 ./directives 的 includeLookups，core/fsx 的 sha256。
 * [OUTPUT]: 对外提供 createLookups({mutable, normDir, digest, digestResolved?, sharedVerdicts?, listDirFn?}) → {facts({files, dirs, names}), digest(names, dirs, files), exact(dirs), appendInvariant({files, prefix, appended})}，以及 forcedIncludes(argv)、hasNamesMemo(sum)、primeNamesMemo(sum, bytes)。
 *          appendInvariant：完整结束的一次编译在 include 集末尾再追加目录时每次查找结果是否都不变（sketch 提前编译的依据，见 build/early）。
 * [POS]: build 的 include 解析事实：一个编译单元 / 一次发现预处理的结果对“可变 include 目录列表”（Arduino 的 {includes}：本项目发现的全部库目录）
 *        的依赖只经由头文件查找。查找名 = 打开过的每个文件里字面写出的 #include / #include_next / #import / __has_include 操作数（死分支里的也算）
 *        加上命令行的 -include / -imacros；事实 = 按搜索顺序，每个目录里有哪些查找名（另加可变的包含者所在目录——引号形式先找那里——与绝对路径名是否存在）。
 *        两次编译的固定命令、打开过的文件内容都相同，且这份事实相同，每一次查找（首个命中、#include_next 往后找、__has_include 的真假）
 *        都得到同一个文件或同样的“不存在”，结果就相同；与项目里还导入了哪些不相干的库无关。
 *        名字要靠宏展开才能确定（#include CONFIG_H）时列不全：返回 null，调用方退回按整份目录列表精确匹配（exact）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256 } from '../core/fsx.mjs';
import { hasIncludeQueries, includeLookups } from './directives.mjs';

const isWin = process.platform === 'win32';
const fold = (p) => (isWin ? p.toLowerCase() : p);

/* 内容摘要 → 查找名：进程级记忆（含进行中去重，避免多单元并发 store 时对同一批 SDK 头文件重复 readFile + sha256 + 扫描）。
 * 摘要由调用方给（目标文件 / 发现缓存核对依赖时本就算过），同一内容只扫一遍；
 * 记忆前核对读到的字节就是这个摘要（读的瞬间文件被改了就不记、返回 null，调用方退回精确匹配） */
const namesMemo = new Map();
const namesPending = new Map();

/** 检查内容摘要是否已缓存查找名（供 objcache 单遍读盘预热使用）。 */
export const hasNamesMemo = (sum) => namesMemo.has(sum);

/** 由调用方已读取且算出摘要的字节直接写入查找名记忆（避免 store 阶段二次 readFile + sha256）。 */
export function primeNamesMemo(sum, bytes) {
  if (!namesMemo.has(sum)) namesMemo.set(sum, includeLookups(bytes.toString('utf8')));
}

async function scanned(file, digest, memo, pending, scan) {
  const sum = await digest(file);
  if (!sum) return null;
  if (memo.has(sum)) return memo.get(sum);
  let p = pending.get(sum);
  if (!p) {
    p = fs.readFile(file).catch(() => null).then((bytes) => {
      if (!bytes || sha256(bytes) !== sum) return null;
      const result = scan(bytes.toString('utf8'));
      memo.set(sum, result);
      return result;
    }).finally(() => { pending.delete(sum); });
    pending.set(sum, p);
  }
  return p;
}

const namesOf = (file, digest) => scanned(file, digest, namesMemo, namesPending, includeLookups);

/* 文件 → __has_include 查找：进程级记忆（含进行中去重），按 stat（大小 + 修改时间 + 变更时间）核对，只读一遍文件（不另算内容摘要：一次构建的 .d 有数百个 SDK 头文件）；
 * 读的前后 stat 不一致（正被改写）或读不到时为 null，调用方按无法证明处理 */
const hasMemo = new Map();
const hasPending = new Map();
const stampOf = (st) => (st?.isFile() ? `${st.size}:${st.mtimeMs}:${st.ctimeMs}` : null);
async function hasIncludesOf(file) {
  const before = stampOf(await fs.stat(file).catch(() => null));
  if (!before) return null;
  const known = hasMemo.get(file);
  if (known?.stamp === before) return known.queries;
  const key = `${file}\0${before}`;
  let p = hasPending.get(key);
  if (!p) {
    p = fs.readFile(file).catch(() => null).then(async (bytes) => {
      if (!bytes || stampOf(await fs.stat(file).catch(() => null)) !== before) return null;
      const queries = hasIncludeQueries(bytes.toString('utf8'));
      hasMemo.set(file, { stamp: before, queries });
      return queries;
    }).finally(() => { hasPending.delete(key); });
    hasPending.set(key, p);
  }
  return p;
}

/* 目录下全部文件的相对路径（/ 分隔，Windows 折叠大小写；含点文件，跟随目录链接）：编译器按 目录/名字 打开，名字可以带子目录 */
async function listDir(root) {
  const out = new Set();
  const visit = async (dir, rel) => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
    await Promise.all(entries.map(async (e) => {
      const full = path.join(dir, e.name); const name = rel ? `${rel}/${e.name}` : e.name;
      const st = e.isSymbolicLink() ? await fs.stat(full).catch(() => null) : e;
      if (st?.isDirectory()) await visit(full, name);
      else if (st?.isFile()) out.add(fold(name));
    }));
  };
  await visit(root, '');
  return out;
}

/* 不可变目录（平台、工具、库存储的版本目录）的清单进程级记忆（附已落定同步快路径） */
const fixedListings = new Map();
const fixedListingsResolved = new Map();
const fixedStats = new Map();
const fixedStatsResolved = new Map();
const preparedMemo = new Map();

function prepareOne(name) {
  let hit = preparedMemo.get(name);
  if (!hit) {
    const rel = path.posix.normalize(name.includes('\\') ? name.replace(/\\/g, '/') : name);
    const key = rel === '..' || rel.startsWith('../') ? null : fold(rel.startsWith('./') ? rel.slice(2) : rel);
    hit = { name, key };
    preparedMemo.set(name, hit);
  }
  return hit;
}

const isFile = (p) => fs.stat(p).then((s) => s.isFile(), () => false);
const absoluteName = (n) => path.isAbsolute(n) || /^[a-zA-Z]:/.test(n);

/** 命令行强制包含的文件（-include / -imacros）：相对名字也按 include 链查找 */
export function forcedIncludes(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.length < 8 || a.charCodeAt(0) !== 45 || a.charCodeAt(1) !== 105) continue;
    if (a === '-include' || a === '-imacros') {
      if (argv[i + 1] !== undefined) out.push(argv[i + 1]);
    } else if (a.startsWith('-include') || a.startsWith('-imacros')) {
      out.push(a.slice(8));
    }
  }
  return out;
}

/**
 * @param {{mutable: (abs: string) => boolean, normDir: (abs: string) => string, digest: (abs: string) => Promise<string|null>}} o
 *   mutable：不在平台/工具/库存储版本目录里的路径（内容可能变）；normDir：目录的规范化写法（构建目录、sketch 目录换占位符），进事实；
 *   digest：文件内容摘要（sha256 hex，读不到为 null），查找名按它记忆。
 */
export function createLookups({ mutable: isMutable, normDir, digest: contentDigest, digestResolved = null, sharedVerdicts = null, listDirFn = null }) {
  const walkDir = listDirFn ?? listDir;
  /* 可变与否按路径记忆（判断要和每个不可变根做路径比较；核对条目时对数百个包含者所在目录反复问） */
  const verdicts = sharedVerdicts ?? new Map();
  const mutable = (p) => {
    let hit = verdicts.get(p);
    if (hit === undefined) { hit = isMutable(p); verdicts.set(p, hit); }
    return hit;
  };
  const local = new Map();
  const localResolved = new Map();
  /* 先查两份记忆，第一次见到才判断可变与否；落定后同步写入 resolved Map 免后续 Promise 分配 */
  const listingResolved = (dir) => fixedListingsResolved.get(dir) ?? localResolved.get(dir);
  const listing = (dir) => {
    const fast = fixedListingsResolved.get(dir) ?? localResolved.get(dir);
    if (fast !== undefined) return fast;
    if (fixedListings.has(dir)) return fixedListings.get(dir);
    if (local.has(dir)) return local.get(dir);
    const isMut = mutable(path.resolve(dir));
    const target = isMut ? local : fixedListings;
    const resolvedTarget = isMut ? localResolved : fixedListingsResolved;
    const p = walkDir(dir).then((set) => { resolvedTarget.set(dir, set); return set; });
    target.set(dir, p);
    return p;
  };
  /* 含 .. 的名字照编译器的拼法 目录/名字 直接 stat；结果按路径记忆（目标在不可变目录里的进程级，可变的每实例一份）：
   * SDK 头文件里这类名字不少，每个条目核对时对每个目录都要问一遍 */
  const localStats = new Map();
  const localStatsResolved = new Map();
  const exists = (p) => {
    const fast = fixedStatsResolved.get(p) ?? localStatsResolved.get(p);
    if (fast !== undefined) return fast;
    if (fixedStats.has(p)) return fixedStats.get(p);
    if (localStats.has(p)) return localStats.get(p);
    const isMut = mutable(path.resolve(p));
    const target = isMut ? localStats : fixedStats;
    const resolvedTarget = isMut ? localStatsResolved : fixedStatsResolved;
    const pr = isFile(p).then((ok) => { resolvedTarget.set(p, ok); return ok; });
    target.set(p, pr);
    return pr;
  };
  const scanFiles = (files, names) => {
    if (!files.size) return [];
    const out = [];
    for (let i = 0; i < names.length; i++) {
      const entry = names[i];
      if (files.has(entry.key)) out.push(entry.name);
    }
    return out;
  };
  /* 名字在 dir 里有没有文件：不含 .. 且清单已落定时同步扫描（零 Promise 分配），含 .. 的仅对含 .. 项并行 stat（保序） */
  const present = async (dir, names, hasDotted) => {
    const files = await listing(dir);
    if (!hasDotted) return scanFiles(files, names);
    const dottedPromises = [];
    for (let i = 0; i < names.length; i++) {
      if (names[i].key === null) dottedPromises.push(exists(`${dir}/${names[i].name}`));
    }
    const dottedHits = await Promise.all(dottedPromises);
    const out = [];
    let d = 0;
    for (let i = 0; i < names.length; i++) {
      const entry = names[i];
      if (entry.key === null) {
        if (dottedHits[d++]) out.push(entry.name);
      } else if (files.has(entry.key)) {
        out.push(entry.name);
      }
    }
    return out;
  };

  const dirsCache = new Map();
  const resolveDirs = (dirs) => {
    const key = dirs.length <= 1 ? (dirs[0] ?? '') : dirs.join('\0');
    let hit = dirsCache.get(key);
    if (hit) return hit;
    const uniqueDirs = [];
    const normDirs = [];
    const seen = new Set();
    for (let i = 0; i < dirs.length; i++) {
      const d = path.resolve(dirs[i]);
      const fd = fold(d);
      if (seen.has(fd)) continue;
      seen.add(fd);
      uniqueDirs.push(d);
      normDirs.push(normDir(d));
    }
    hit = { uniqueDirs, normDirs };
    if (dirsCache.size >= 256) dirsCache.clear();
    dirsCache.set(key, hit);
    return hit;
  };
  const namesPrepCache = new WeakMap();
  const prepareNames = (names) => {
    let hit = namesPrepCache.get(names);
    if (hit) return hit;
    const relative = [];
    const absNames = [];
    let hasDotted = false;
    for (let i = 0; i < names.length; i++) {
      const n = names[i];
      if (absoluteName(n)) { absNames.push(n); continue; }
      const entry = prepareOne(n);
      if (entry.key === null) hasDotted = true;
      relative.push(entry);
    }
    hit = { relative, absNames, hasDotted };
    namesPrepCache.set(names, hit);
    return hit;
  };

  /** 事实摘要：dirs 按搜索顺序（重复的只算第一次，同 GCC），files 是打开过的文件（其中可变目录里的包含者所在目录另算）。 */
  async function digest(names, dirs, files) {
    const { relative, absNames, hasDotted } = prepareNames(names);
    const { uniqueDirs, normDirs } = resolveDirs(dirs);
    const includerSeen = new Set();
    const includers = [];
    for (let i = 0; i < files.length; i++) {
      const d = path.dirname(path.resolve(files[i]));
      if (includerSeen.has(d)) continue;
      includerSeen.add(d);
      if (mutable(d)) includers.push([normDir(d), d]);
    }
    if (includers.length > 1) includers.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    /* 快路径：不含 .. 与绝对路径名，且所有目录清单均已在内存落定时全同步计算（免 Promise.all 分配） */
    if (!hasDotted && !absNames.length) {
      let allReady = true;
      for (let i = 0; i < uniqueDirs.length; i++) {
        if (listingResolved(uniqueDirs[i]) === undefined) { allReady = false; break; }
      }
      if (allReady) {
        for (let i = 0; i < includers.length; i++) {
          if (listingResolved(includers[i][1]) === undefined) { allReady = false; break; }
        }
      }
      if (allReady) {
        const parts = [];
        for (let i = 0; i < uniqueDirs.length; i++) {
          const hits = scanFiles(listingResolved(uniqueDirs[i]), relative);
          if (hits.length) parts.push(['dir', normDirs[i], hits]);
        }
        for (let i = 0; i < includers.length; i++) {
          const hits = scanFiles(listingResolved(includers[i][1]), relative);
          if (hits.length) parts.push(['includer', includers[i][0], hits]);
        }
        return sha256(JSON.stringify(parts));
      }
    }
    const [dirHits, includerHits, absHits] = await Promise.all([
      Promise.all(uniqueDirs.map((d) => present(d, relative, hasDotted))),
      includers.length ? Promise.all(includers.map(([, d]) => present(d, relative, hasDotted))) : [],
      absNames.length ? Promise.all(absNames.map((n) => isFile(n))) : [],
    ]);
    const parts = [];
    for (let i = 0; i < uniqueDirs.length; i++) if (dirHits[i].length) parts.push(['dir', normDirs[i], dirHits[i]]);
    for (let i = 0; i < includers.length; i++) if (includerHits[i].length) parts.push(['includer', includers[i][0], includerHits[i]]);
    for (let i = 0; i < absNames.length; i++) parts.push(['absolute', absNames[i], absHits[i]]);
    return sha256(JSON.stringify(parts));
  }

  /** 打开过的文件 + 强制包含 → {names, digest}；有名字列不全的文件（宏算出的名字、读不到）时为 null。 */
  async function facts({ files, dirs, names: forced = [] }) {
    const all = new Set(forced);
    let waiting = null;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const sum = digestResolved?.get(f);
      if (sum !== undefined) {
        if (!sum) return null;
        if (namesMemo.has(sum)) {
          const names = namesMemo.get(sum);
          if (names === null) return null;
          for (let j = 0; j < names.length; j++) all.add(names[j]);
          continue;
        }
      }
      (waiting ??= []).push(namesOf(path.resolve(f), contentDigest));
    }
    if (waiting) {
      const lists = await Promise.all(waiting);
      for (let i = 0; i < lists.length; i++) {
        const names = lists[i];
        if (names === null) return null;
        for (let j = 0; j < names.length; j++) all.add(names[j]);
      }
    }
    const names = [...all].sort();
    return { names, digest: await digest(names, dirs, files) };
  }

  /** 退路：整份目录列表（规范化、去重后）的摘要，只与完全相同的列表匹配。 */
  const exact = (dirs) => {
    const seen = new Set();
    const list = dirs.map((x) => path.resolve(x)).filter((d) => !seen.has(fold(d)) && seen.add(fold(d))).map(normDir);
    return sha256(JSON.stringify(list));
  };

  /**
   * 追加目录不变式：一次完整结束的编译（files = 它的 .d 列出的全部打开过的文件，GCC -MD 含系统头文件）用 include 集 prefix 时，
   * 在 prefix 之后再追加 appended 里任意一部分目录（任意顺序），每一次查找的结果都不变——编译结果（含诊断）相同。
   * 依据 GCC 的搜索规则：追加的 -I 目录排在 prefix 之后、命令里其余 -I 与系统目录之前。按处理顺序归纳，第一个结果不同的查找只能是：
   *  - 真执行了的 #include / #include_next / #import / -include（打开了文件 f，f 在 files 里）：追加目录里有同名文件、且排在 f 所在目录之前才会遮蔽它，
   *    查找名必然是 f 路径的某个后缀 → 要求 f 路径的每个后缀在 appended 的每个目录里都不存在；
   *    （没执行的——死分支里的——不查找；执行了却没找到是致命错误，编译不会完整结束、没有 .d）；
   *  - __has_include(N)：结果只是真假，prefix 里某个目录已有 N 时两边都为真；否则追加目录里有 N 就可能由假变真 → 要求 N 不在 appended 里或已在 prefix 里；
   *    __has_include_next 起点不定，只要求 N 不在 appended 里；操作数靠宏算出（列不全）、文件读不到 → 不成立。
   * 与 prefix 重复的目录 GCC 只认第一次出现，不算追加。返回 true = 成立；false = 无法证明（调用方按串行顺序处理）。
   */
  async function appendInvariant({ files, prefix, appended }) {
    const before = prefix.map((x) => path.resolve(x));
    const known = new Set(before.map(fold));
    const extra = [];
    for (const d of appended.map((x) => path.resolve(x))) if (!known.has(fold(d))) { known.add(fold(d)); extra.push(d); }
    if (!extra.length) return true;
    const lists = await Promise.all(extra.map((d) => listing(d)));
    const listLen = lists.length;
    const inAny = (sets, key) => {
      for (let i = 0; i < sets.length; i++) if (sets[i].has(key)) return true;
      return false;
    };
    for (let fi = 0; fi < files.length; fi++) {
      const resolved = fold(path.resolve(files[fi]));
      const norm = isWin ? resolved.replace(/\\/g, '/') : resolved;
      let end = norm.length;
      while (end > 0 && norm.charCodeAt(end - 1) === 47) end--;
      let minStart = 0;
      while (minStart < end && norm.charCodeAt(minStart) === 47) minStart++;
      let pos = end;
      while (pos > minStart) {
        const sep = norm.lastIndexOf('/', pos - 1);
        const start = sep < minStart ? minStart : sep + 1;
        if (start < end) {
          const suffix = norm.slice(start, end);
          for (let s = 0; s < listLen; s++) if (lists[s].has(suffix)) return false;
        }
        pos = sep;
      }
    }
    let prefixLists = null;
    const all = await Promise.all(files.map((f) => hasIncludesOf(path.resolve(f))));
    for (const queries of all) {
      if (queries === null) return false;
      for (const { name, next } of queries) {
        if (absoluteName(name)) continue;
        const { key } = prepareOne(name);
        const hit = key === null ? (await Promise.all(extra.map((d) => exists(`${d}/${name}`)))).some(Boolean) : inAny(lists, key);
        if (!hit) continue;
        if (next) return false;
        prefixLists ??= await Promise.all(before.map((d) => listing(d)));
        const ahead = key === null ? (await Promise.all(before.map((d) => exists(`${d}/${name}`)))).some(Boolean) : inAny(prefixLists, key);
        if (!ahead) return false;
      }
    }
    return true;
  }

  return { facts, digest, exact, appendInvariant };
}
