/**
 * [INPUT]: 依赖 arduino/libraries 的 resolver/librarySources，./recipe 的 recipeCommand/quoteList/buildRecipeContext（Windows Unicode 项目路径），core/proc、core/fsx，core/jobs 的 createInflight/dedupe，./directives 的 preprocessorSkeleton（再导出），./progress 的 NO_DISCOVERY，./objcache 的 commandKeyer（键与 include 解析事实），./search 的 searchScope/runSearched（GCC 预处理按缩短的 include 搜索链执行，-H 与结论不变）。
 * [OUTPUT]: 对外提供 discoverLibraries({props, sources, baseIncludes, resolver, buildDir, log, keyer, cacheRoot, jobs, slots, signal, onSketch, compiler?, progress?}) → {libraries, includes}，
 *           compiler：build/early 的 createEarlyLibraries（库源文件的一步预处理由真编译回答，见 compileConclusion）；progress：build/progress 的 discovery()（逐文件进度，缺省不报告），
 *           onSketch({includes, previous})：sketch 源文件的结论全部定下时调用一次（includes = 当时的 include 集，最终集合只在它末尾追加；previous = 这个构建目录上次发现的最终集合或 null），供 build/early 提前编译 sketch；inflightProbes()（进程内进行中的领头预处理数，供单测），
 *           preprocCommand(props, file, includes) → {key, line, argv}（发现阶段预处理命令，供单测），preprocessorSkeleton(text) → 缓存键用的预处理骨架（null = 退回全文），
 *           resolutionSkeleton(skeleton) → 去掉末尾 #define/#undef 的骨架前缀，createPredictor({resolver, sourcesOf, skip}) → predictChain(file, includes, imported) → 静态推测的缺失链 [{lib, header}]（只用于提前起跑，不决定结果）。
 * [POS]: build 的依赖发现层；与 Arduino 相同的“编译器驱动”算法——用 recipe.preproc.macros（缺省时由 recipe.cpp.o.pattern 派生）预处理，
 *        按缺失头文件导入库并重试，宏条件分支天然正确。结果与逐文件串行算法逐项相同，快在三处：
 *        推测并行（文件按入队时的 include 快照、同一文件按推测的缺失链各用确切 include 集提前预处理，关键路径优先占槽，目录增长后过期的推测立即重排；
 *        静态扫描的链有两步以上时，带上全部候选库目录让编译器 -E -H 走一遍，按它真实打开头文件的顺序给出缺失链——死分支里的 #include 不再让推测走错）；
 *        缓存键只含能改变头文件解析的部分（预处理骨架：词法扫描出的指令行，字符串、原始字符串、注释里的 # 不算；末尾的 #define/#undef 不算——预处理器读到它们时已不再有 #include / 条件指令；文件自包含时退回整份骨架）；
 *        每个确定结论都入缓存（推测的也算），源文件摘要按 stat 记忆：无改动重编零子进程、只 stat 不读源文件。
 *        GCC -E 探测省去注释与输出行标记，保留完整宏展开；实际 argv 纳入共享缓存身份。
 *        缓存只记确定结论（成功 / 编译器报出的缺失头文件）：没跑完的预处理（超时、起不来、被杀、取消）让构建以真实原因失败，绝不记成“不缺头文件”；
 *        全局 discover-v6 缓存以规范化命令（不含本次 include 集）、库版本路径、可变依赖摘要和 include 解析事实（lookups）核对，跨项目（导入的库不同也算）及设备/仿真构建共享；发布结束后才返回。
 *        同一进程里并行的发现同时缺同一结论（全局缓存根 + 键相同）时只有一个预处理，其余等它发布后重查（条目照样核对，查不到就自己跑）；
 *        预处理器子进程另受 slots（进程唯一的 processJobLimit，与编译共用）限流，本次发现的 jobs 槽管优先级。
 *        预处理超时与编译同为 COMMAND_TIMEOUT_MS，可被宿主 signal 取消。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { abortError, anySignal } from '../core/abort.mjs';
import { createInflight, dedupe } from '../core/jobs.mjs';
import { fail } from '../core/errors.mjs';
import { exists, readJson, sha256, touch, writeFileAtomic } from '../core/fsx.mjs';
import { run } from '../core/proc.mjs';
import { librarySources } from '../arduino/libraries.mjs';
import { buildRecipeContext, COMMAND_TIMEOUT_MS, commandError, quoteList, recipeCommand } from './recipe.mjs';
import { commandKeyer } from './objcache.mjs';
import { runSearched, searchScope } from './search.mjs';
import { preprocessorSkeleton } from './directives.mjs';
import { NO_DISCOVERY } from './progress.mjs';

export { preprocessorSkeleton };

const MISSING = [/fatal error: ([^:\n]+?): No such file or directory/, /fatal error: '([^']+)' file not found/];

function missingHeader(stderr) {
  for (const re of MISSING) { const m = re.exec(stderr); if (m) return m[1].trim(); }
  return null;
}

/* ------------------------------------------------------------------ *
 *  发现阶段的预处理命令：依据公开的 Arduino Platform Specification
 *  （“Recipe to run the preprocessor”与 build.library_discovery_phase）。净室实现，见 docs/CLEANROOM.md。
 *  - 平台未给 recipe.preproc.macros 时由 recipe.cpp.o.pattern 派生：首个 {compiler.cpp.flags} 后补
 *    {preproc.macros.flags}，首个 {object_file} 换成 {preprocessed_file_path}（输出到空设备）
 *  - argv 去掉 -MMD；GCC -E 省去 -CC/-C 注释与输出行标记（-P），保留普通代码宏展开，避免改变 __COUNTER__ 条件。
 *    自定义编译器/传统预处理配方保持原样；line 保留原文供日志与报错，缓存身份含实际 argv。
 *  - 一次发现只准备一次属性表（每个文件只展开命令本身，不再整表复制两遍）
 * ------------------------------------------------------------------ */
const PREPROC_FLAGS = '-w -x c++ -E -CC';

const GCC_PREPROC_RE = /(?:^|-)(?:g\+\+|gcc)(?:-\d+(?:\.\d+)*)?(?:\.exe)?$/i;

function preprocessorOf(props, file, relative) {
  const local = props.clone();
  local.set('build.library_discovery_phase', '1');
  if (!local.has('preproc.macros.flags')) local.set('preproc.macros.flags', PREPROC_FLAGS);
  const cpp = local.get('recipe.cpp.o.pattern');
  if (!local.get('recipe.preproc.macros') && cpp) {
    local.set('recipe.preproc.macros', cpp
      .replace('{compiler.cpp.flags}', () => '{compiler.cpp.flags} {preproc.macros.flags}')
      .replace('{object_file}', () => '{preprocessed_file_path}'));
  }
  let scopeBase = null;
  const incMemo = new Map();
  const quoteInc = (includes) => {
    if (includes.length === 0) return '';
    let q = incMemo.get(includes);
    if (q === undefined) {
      q = quoteList(relative ? includes.map(file) : includes, '-I');
      incMemo.set(includes, q);
    }
    return q;
  };
  return (src, includes, withSearch = true) => {
    const srcFile = file(src);
    const cmd = recipeCommand(local, 'recipe.preproc.macros', {
      source_file: srcFile, preprocessed_file_path: os.devNull, includes: quoteInc(includes),
    });
    let argv = cmd.argv.includes('-MMD') ? cmd.argv.filter((a) => a !== '-MMD') : cmd.argv;
    // Only GCC recipes: custom compilers/wrappers retain their original flags.
    const gcc = GCC_PREPROC_RE.test(path.basename(argv[0]));
    if (gcc && argv.includes('-E') && !argv.includes('-traditional-cpp')) {
      argv = [...argv.filter((a) => a !== '-CC' && a !== '-C'), '-P'];
    }
    if (!withSearch || !gcc) return { ...cmd, argv };
    scopeBase ??= searchScope(local, '');
    return { ...cmd, argv, search: { ...scopeBase, source: srcFile } };
  };
}

/* Windows 非 ASCII 构建目录：实际运行的命令是相对构建目录（cwd）的写法；缓存键另取同一命令的绝对路径写法（keyCmd）——
 * 相对写法是“绝对写法 + cwd = 构建目录”的确定函数，按绝对写法键控，同一输入在任何构建目录、任何项目路径下键都相同 */
function createPreprocessor(props) {
  const context = buildRecipeContext(props);
  const run = preprocessorOf(context.props, context.file, context.relative);
  const canonical = context.relative ? preprocessorOf(props, (v) => v, false) : null;
  /* 固定工作目录（recipe 的 RECIPE_CWD）：预处理与编译单元同一个 cwd（提前编译的 samePreprocessing 要求 cwd 相同） */
  const at = context.opts.cwd ? { cwd: context.opts.cwd } : {};
  /* keyCmd 另带 includeDirs（本次的 include 集，随项目导入的库而变）与 shared（{includes} 为空的同一命令）：
   * 键不含这份列表，它对结论的影响由条目里的 include 解析事实核对（与目标文件缓存同一套，objcache 的 resolution） */
  const sharedMemo = new Map();
  const keyed = (cmd, render, file, includes) => {
    if (includes.length === 0) return { ...cmd, includeDirs: includes, shared: { line: cmd.line, argv: cmd.argv } };
    let shared = sharedMemo.get(file);
    if (!shared) {
      const { line, argv } = render(file, [], false);
      shared = { line, argv };
      sharedMemo.set(file, shared);
    }
    return { ...cmd, includeDirs: includes, shared };
  };
  return (file, includes) => {
    if (canonical) {
      return { ...run(file, includes), cwd: context.opts.cwd, keyCmd: keyed(canonical(file, includes), canonical, file, includes) };
    }
    const base = { ...run(file, includes), ...at };
    return { ...base, keyCmd: keyed(base, run, file, includes) };
  };
}

export function preprocCommand(props, file, includes) {
  return createPreprocessor(props)(file, includes);
}

/* ------------------------------------------------------------------ *
 *  一次预处理的结论只有两种是确定的、可以进缓存：成功（不缺头文件）与编译器报出的缺失头文件。
 *  - 没跑完（超时、起不来、被信号/取消杀掉、异常终止码）：什么都没证明。当成“不缺头文件”会让本次和之后
 *    命中缓存的每次构建都少导入库（症状：Wire.h 找不到，改普通代码也不失效），所以构建以真实原因失败，结果不入缓存；
 *  - 编译器正常报错但不是缺头文件（#error、内存不足、文件被占用…）：交给正式编译报告，本次照常继续，
 *    但不入缓存（其中可能有环境性的偶发错误，不能当作结论复用）。
 *  GCC 式预处理（命令含 -E）追加 -H：stderr 列出打开过的每个头文件，用来判断源文件有没有被再次包含（见 resolutionSkeleton）。
 * ------------------------------------------------------------------ */
const unfinished = (r) => Boolean(r.timedOut || r.spawnError || r.signal) || r.code < 0 || r.code > 255;

/* 单遍解析 GCC -H 输出：同时得出“源文件是否被再次包含”与打开过的头文件绝对路径列表；没有 -H 时 reentrant: true, opened: null */
function parseHTrace(stderr, cwd, file, traced) {
  if (!traced) return { reentrant: true, opened: null };
  const base = path.basename(file).toLowerCase();
  const baseCwd = cwd ?? process.cwd();
  const seen = new Set();
  const rawSeen = new Set();
  let reentrant = false;
  let pos = 0;
  const len = stderr.length;
  while (pos < len) {
    let nl = stderr.indexOf('\n', pos);
    if (nl < 0) nl = len;
    let end = nl > pos && stderr.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    let i = pos;
    if (i < end && stderr.charCodeAt(i) === 46) { /* '.' */
      while (i < end && stderr.charCodeAt(i) === 46) i++;
      if (i < end && stderr.charCodeAt(i) === 32) { /* ' ' */
        const raw = stderr.slice(i + 1, end).trim();
        if (!rawSeen.has(raw)) {
          rawSeen.add(raw);
          if (!reentrant) {
            const slash = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\'));
            const name = slash >= 0 ? raw.slice(slash + 1) : raw;
            if (name.toLowerCase() === base) reentrant = true;
          }
          seen.add(path.resolve(baseCwd, raw));
        }
      }
    }
    pos = nl + 1;
  }
  return { reentrant, opened: [...seen] };
}

/* limit：进程唯一的子进程并发上限（与编译、链接共用），只在预处理器运行期间占槽 */
async function preprocMissing(cmd, file, signal, limit) {
  if (signal?.aborted) return { header: null, conclusive: false, error: abortError(signal, 'library discovery') }; // 排队期间被撤销的推测不再起进程
  const traced = cmd.argv.includes('-E');
  let release = null;
  try {
    release = limit ? await limit.acquire(signal, 'library discovery') : null;
  } catch (e) {
    return { header: null, conclusive: false, error: e }; // 等槽时被取消（ABORTED）
  }
  let r;
  try {
    r = await runSearched(cmd, (argv) => run(argv[0], [...argv.slice(1), ...(traced ? ['-H'] : [])], { cwd: cmd.cwd, timeoutMs: COMMAND_TIMEOUT_MS, signal }), { signal });
  } finally {
    release?.();
  }
  if (r.code === 0) return { header: null, conclusive: true, ...parseHTrace(r.stderr, cmd.cwd, file, traced) };
  const header = missingHeader(r.stderr);
  if (header) return { header, conclusive: true, ...parseHTrace(r.stderr, cmd.cwd, file, traced), stderr: r.stderr, line: cmd.line };
  if (signal?.aborted) return { header: null, conclusive: false, error: abortError(signal, 'library discovery') };
  if (unfinished(r)) return { header: null, conclusive: false, error: commandError(cmd, r, `discover ${path.basename(file)}`) };
  return { header: null, conclusive: false, stderr: r.stderr, line: cmd.line };
}

/* ------------------------------------------------------------------ *
 *  两遍合一遍：库源文件的这一步预处理改由一次真编译（build/early 的 createEarlyLibraries.run）回答——原样运行库阶段会用的编译命令，不加任何选项
 *  （-g 时 GCC 把选项记进 DW_AT_producer，加 -H 目标文件就不同）。run 只在编译命令与发现预处理命令除“输出形式”外逐项相同时才编
 *  （early 的 samePreprocessing：同一编译器、同样的宏与选项、同一 include 集、同一 cwd、源文件按扩展名本来就是 C++），并且 .d 列全打开过的文件（-MD），
 *  两者经过同一遍预处理：
 *  - 编译成功 → 预处理不缺头文件、也没有预处理错误（-w 只少报警告）：结论“不缺头文件”；打开过的文件取 .d（与 -E -H 列出的相同，另含源文件本身），
 *    .d 看不出源文件有没有被再次包含，按“被再次包含”记（条目要求整份骨架相同才命中，只是少共用）；
 *  - 其余一切（缺失头文件：致命错误不写 .d，拿不到打开过的文件、结论无法入缓存；语法错误、-Wfatal-errors 提前停下、超时、起不来；
 *    .d 里有预编译头 .gch）：编译代表不了这一步，返回 null，照常跑预处理器——结论与只跑预处理时相同，缺失头文件的结论照样带 -H 入缓存。
 *  被撤销或取消：与预处理被取消同样处理（不是结论）。
 * ------------------------------------------------------------------ */
function compileConclusion(r, signal) {
  if (!r) return null;
  if (r.error) return { header: null, conclusive: false, error: r.error }; // 等槽时被取消
  if (r.code === 0 && r.opened && !r.pch) return { header: null, conclusive: true, reentrant: true, opened: r.opened, compiled: true };
  if (signal?.aborted) return { header: null, conclusive: false, error: abortError(signal, 'library discovery') };
  return null;
}

/* ------------------------------------------------------------------ *
 *  解析骨架：骨架去掉末尾那段只有 #define / #undef（和不以 # 开头的非指令行）的部分。
 *  预处理器按顺序处理：最后一条其他指令（#include、#if/#endif、#error、#pragma…）之后，源文件里再没有能包含头文件、
 *  能改变条件分支或报致命错误的东西，那段宏定义只影响之后的代码文本，不影响缺哪个头文件。
 *  唯一例外是源文件被自己（经某个头文件）再次包含：那时末尾的宏会在外层后续指令之前生效。
 *  所以这个前缀只在预处理确认源文件没被再次包含（-H）时用作键；否则条目另记整份骨架，必须逐项相同才命中。
 *  典型收益：sketch 的 #define 常量都写在 #include 之后，改它们不再重新解析依赖。
 * ------------------------------------------------------------------ */
const DIRECTIVE = /^(#|%:)/;
const DEFINE = /^(#|%:)\s*(define|undef)\b/;

export function resolutionSkeleton(skeleton) {
  let end = skeleton.length;
  while (end > 0) {
    const nl = skeleton.lastIndexOf('\n', end - 1);
    const line = skeleton.slice(nl + 1, end);
    if (DIRECTIVE.test(line) && !DEFINE.test(line)) return skeleton.slice(0, end);
    end = nl;
  }
  return '';
}

/* 键的版本：v2 起缓存只记确定结论；v3 起键是解析骨架、条目可带整份骨架摘要；
 * v4 起键是命令直接键（与目标文件缓存同一规范化）+ 解析骨架，条目带可变依赖摘要，存在全局缓存（旧条目不再信任）；
 * v5 起骨架由词法扫描得出（字符串、原始字符串、注释里的 # 不进骨架，指令跨块注释延续），同一源文件的骨架与 v4 不同；
 * v6 起键不含本次的 include 集（随项目导入的库而变），条目带 include 解析事实（resolve），本地一级缓存每个键可有多个条目 */
const CACHE_VERSION = 'discover-v6';

/* ------------------------------------------------------------------ *
 *  源文件摘要按 stat 记忆（大小 + 修改时间 + 变更时间都没变才复用，跨构建存在缓存文件里），无改动重编只 stat 不读文件
 *  （U8g2 的字体源文件有几 MB）。读取前后 stat 不一致、或时间戳落在本次发现开始前 SETTLE_MS 之内（同一时钟粒度内可能再被改）
 *  的摘要只用于本次，不记忆。
 * ------------------------------------------------------------------ */
export const SETTLE_MS = 1000;
const stampOf = (st) => (st ? `${st.size}:${st.mtimeMs}:${st.ctimeMs}` : null);

async function sourceDigests(file, known, since) {
  const before = await fs.stat(file).catch(() => null);
  const stamp = stampOf(before);
  if (stamp && known?.stamp === stamp) return known;
  const data = await fs.readFile(file).catch(() => Buffer.alloc(0));
  const after = await fs.stat(file).catch(() => null);
  const skeleton = preprocessorSkeleton(data.toString('utf8'));
  const full = skeleton === null ? `full:${sha256(data)}` : `skeleton:${sha256(skeleton)}`;
  const head = skeleton === null ? full : `skeleton:${sha256(resolutionSkeleton(skeleton))}`;
  const settled = stamp && stampOf(after) === stamp && Math.max(before.mtimeMs, before.ctimeMs) < since - SETTLE_MS;
  return { head, full, ...(settled ? { stamp } : {}) };
}

/* ------------------------------------------------------------------ *
 *  全局发现缓存（<ITERB_HOME>/cache/discovery，内容寻址，跨构建目录、跨项目、设备版与仿真版共用）。
 *  一次预处理的结论只取决于：源文件的解析骨架、预处理命令（宏与选项、include 目录顺序——库目录是版本化存储里的确切版本目录）、
 *  @参数文件内容、编译器与平台/工具身份、可变目录里有哪些文件（新增同名文件会遮蔽或补上头文件）、以及读到的可变头文件内容。
 *  - 键 = 键版本 + commandKeyer 的直接键（构建目录、sketch 目录换占位符；非 ASCII 构建目录取绝对写法）+ 解析骨架摘要；
 *  - 条目 = 结论（缺的头文件或 null）+ 可变依赖清单：-H 列出的、不在平台/工具/库存储版本目录里的头文件（规范化路径 + 内容摘要）；
 *    不可变目录里的头文件由路径里的版本身份担保，不逐个记；
 *  - include 集（Arduino 的 {includes}：已导入库的目录，随项目而变）不进键：条目另记 include 解析事实（resolve，见 lookups）——
 *    -H 列出的全部打开过的文件与源文件里字面写出的每个查找名，按搜索顺序在哪些目录里有；名字靠宏算出时退回整份 include 集精确匹配。
 *    别的项目多导入了不相干的库，事实不变、直接命中；多出的目录里有同名头文件（遮蔽、或让缺失的头文件变得存在），事实不同、照常预处理；
 *  - 命中 = 键相同、条目带整份骨架时整份骨架也相同、清单里每个依赖当前内容摘要相同、include 解析事实相同。同一键下可有多个条目
 *    （不同依赖内容、不同 include 集下的不同结论），条目只增不改，原子写入，同名条目已存在就不再写；每个键只留最近 MAX_ENTRIES 个。
 *  依赖在本次发现开始前 SETTLE_MS 之后被改过（构建目录外，即可能被别人同时改写）、或读不到 → 不知道预处理器读到的是哪一版，不入缓存；
 *  构建目录里的依赖（暂存的 sketch、prebuild 生成物）是本次构建在发现之前写完的，不受此限。没有 -H（不知道读了什么）的结论不入缓存。
 *  构建目录里的 includes.cache.json 是本地一级缓存（同样的键与条目，同样核对依赖），无改动重编不读全局目录。
 * ------------------------------------------------------------------ */
/* 同一键下的条目：一个源文件在不同 include 集下的结论（sketch 的缺失链每一步都是一条）都在这里 */
const MAX_ENTRIES = 64;

function createResultCache({ root, keyer }) {
  const dirOf = (k) => path.join(root, k.slice(0, 2), k);
  /* cmd：本次的键命令（带 includeDirs）；file：源文件。解析事实用到的打开过的文件 = 源文件 + 可变依赖（不可变目录里的包含者所在目录不会变） */
  const valid = async (entry, src, cmd, file) => {
    if (!entry || !(entry.header === null || typeof entry.header === 'string') || !Array.isArray(entry.deps)
      || (entry.full && entry.full !== src.full)) return false;
    const deps = entry.deps;
    const len = deps.length;
    const absList = new Array(len);
    const { digestResolved } = keyer;
    let waiting = null;
    for (let i = 0; i < len; i++) {
      const d = deps[i];
      if (!Array.isArray(d) || d.length !== 2 || typeof d[0] !== 'string' || typeof d[1] !== 'string') return false;
      const p = keyer.denormDep(d[0]);
      if (!p) return false;
      absList[i] = p;
      const hit = digestResolved?.get(p);
      if (hit !== undefined) {
        if (hit !== d[1]) return false;
      } else {
        (waiting ??= []).push([i, keyer.digest(p)]);
      }
    }
    if (waiting) {
      const digests = await Promise.all(waiting.map((w) => w[1]));
      for (let j = 0; j < waiting.length; j++) if (digests[j] !== deps[waiting[j][0]][1]) return false;
    }
    return keyer.sameResolution(entry.resolve, cmd, [file, ...absList]);
  };
  return {
    /* 有全局缓存根时结论可在构建之间共用：进行中去重按 缓存根 + 键 登记 */
    scope: root,
    async find(key, src, local, cmd, file) {
      if (Array.isArray(local) && local.length) {
        /* 多步缺失链（同键多条目）按 includeDirs 长度优先试探最可能命中的条目，未中再扫其余条目，语义完全等价 */
        const incLen = cmd.includeDirs?.length ?? 0;
        let tried = -1;
        if (local.length > 1) {
          for (let i = 0; i < local.length; i++) {
            const e = local[i];
            if (e && e._n === incLen) {
              tried = i;
              if (await valid(e, src, cmd, file)) return e;
              break;
            }
          }
        }
        for (let i = 0; i < local.length; i++) {
          if (i === tried) continue;
          if (await valid(local[i], src, cmd, file)) return local[i];
        }
      }
      if (!root) return null;
      const dir = dirOf(key);
      /* 最近使用（容量上限按它淘汰，store/gc 的 trimCaches）：读之前记下；键目录不存在 = 未命中 */
      if (!(await touch(dir))) return null;
      const names = (await fs.readdir(dir).catch(() => [])).filter((n) => n.endsWith('.json')).sort();
      if (!names.length) return null;
      /* 分批并发读候选 JSON（每批 8 个），按排序顺序校验，命中即停免读满 64 份 */
      const BATCH = 8;
      for (let off = 0; off < names.length; off += BATCH) {
        const end = Math.min(off + BATCH, names.length);
        const entries = end - off === 1
          ? [await readJson(path.join(dir, names[off]), null).catch(() => null)]
          : await Promise.all(names.slice(off, end).map((name) => readJson(path.join(dir, name), null).catch(() => null)));
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          if (await valid(entry, src, cmd, file)) return entry;
        }
      }
      return null;
    },
    /* 确定结论 → 条目；依赖不满足入缓存条件时为 null */
    async entryOf(r, src, cmd, file) {
      if (!r.opened) return null;
      const mutableOpened = r.opened.filter(keyer.mutable).sort();
      const [depChecks, resolve] = await Promise.all([
        Promise.all(mutableOpened.map(async (abs) => {
          const st = await fs.stat(abs).catch(() => null);
          if (!st?.isFile()) return null;
          if (!keyer.inBuild(abs) && Math.max(st.mtimeMs, st.ctimeMs) >= keyer.since - SETTLE_MS) return null;
          const d = await keyer.digest(abs);
          return d ? [keyer.normDep(abs), d] : null;
        })),
        /* -H 列出了全部打开过的文件（含系统头文件）：查找名列得全 */
        keyer.resolution(cmd, [file, ...r.opened]),
      ]);
      if (depChecks.some((x) => !x)) return null;
      return { header: r.header ?? null, ...(r.reentrant ? { full: src.full } : {}), deps: depChecks, resolve };
    },
    async publish(key, entry) {
      if (!root) return;
      const dir = dirOf(key);
      const file = path.join(dir, `${sha256(JSON.stringify(entry)).slice(0, 32)}.json`);
      if (await exists(file)) return;
      await writeFileAtomic(file, JSON.stringify(entry));
      const names = (await fs.readdir(dir).catch(() => [])).filter((n) => n.endsWith('.json'));
      if (names.length <= MAX_ENTRIES) return;
      const aged = await Promise.all(names.map(async (n) => ({ n, t: (await fs.stat(path.join(dir, n)).catch(() => null))?.mtimeMs ?? 0 })));
      aged.sort((a, b) => a.t - b.t);
      await Promise.all(aged.slice(0, aged.length - MAX_ENTRIES).map(({ n }) => fs.rm(path.join(dir, n), { force: true }).catch(() => {})));
    },
  };
}

/* ------------------------------------------------------------------ *
 *  静态推测缺失链：按 #include 出现顺序深度优先走源文件与能在 include 目录里找到的头文件（忽略条件分支），
 *  找不到、但某个尚未导入的库提供的头文件，就是预计下一个缺失的头文件。结果只用来提前起跑预处理：
 *  每一步都用串行算法届时会用的确切 include 集真跑一遍，推测错了只是白跑，结论仍来自编译器。
 *  skip：编译器已经越过的头文件（条件分支没选中、在平台目录里找到），不再推测成缺失——同一处推测错误只付一次代价。
 * ------------------------------------------------------------------ */
const INCLUDE = /^[ \t]*(?:#|%:)[ \t]*include(?:_next)?[ \t]*([<"])([^>"\r\n]+)[>"]/gm;

export function createPredictor({ resolver, sourcesOf, skip = new Set() }) {
  const memo = new Map();
  const once = (k, fn) => { if (!memo.has(k)) memo.set(k, fn()); return memo.get(k); };
  const isFile = (p) => once(`f:${p}`, () => fs.stat(p).then((s) => s.isFile(), () => false));
  const parse = (f) => once(`p:${f}`, () => fs.readFile(f, 'utf8').then((t) => [...t.matchAll(INCLUDE)].map((m) => ({ quote: m[1], name: m[2].trim() })), () => []));
  return async function predictChain(file, includes, imported) {
    const dirs = [...includes]; const chain = []; const seen = new Set([path.resolve(file)]);
    const locate = async (name, from, quote) => {
      const local = quote === '"' ? [path.dirname(from)] : [];
      for (const d of [...local, ...dirs]) { const p = path.resolve(d, name); if (await isFile(p)) return p; }
      return null;
    };
    const visit = async (f) => {
      for (const { quote, name } of await parse(f)) {
        let found = await locate(name, f, quote);
        if (!found) {
          if (skip.has(name)) continue;
          const lib = resolver.resolve(name);
          if (!lib || imported(lib) || chain.some((c) => c.lib === lib)) continue;
          chain.push({ lib, header: name });
          dirs.push(...(await sourcesOf(lib)).includes);
          found = await locate(name, f, quote);
          if (!found) continue;
        }
        if (seen.has(found)) continue;
        seen.add(found);
        await visit(found);
      }
    };
    await visit(path.resolve(file));
    return chain;
  };
}

/* ------------------------------------------------------------------ *
 *  并行预处理槽：关键路径（主循环正在等的文件、它的推测链）优先，后台推测其次（O(1) 队头索引）。
 * ------------------------------------------------------------------ */
function createSlots(jobs) {
  let active = 0;
  let urgent = []; let urgentHead = 0;
  let background = []; let bgHead = 0;
  return {
    acquire(first) {
      if (active < jobs) { active++; return Promise.resolve(); }
      return new Promise((r) => (first ? urgent : background).push(r));
    },
    release() {
      let next = null;
      if (urgentHead < urgent.length) {
        next = urgent[urgentHead++];
        if (urgentHead === urgent.length) { urgent.length = 0; urgentHead = 0; }
        else if (urgentHead >= 64) { urgent = urgent.slice(urgentHead); urgentHead = 0; }
      } else if (bgHead < background.length) {
        next = background[bgHead++];
        if (bgHead === background.length) { background.length = 0; bgHead = 0; }
        else if (bgHead >= 64) { background = background.slice(bgHead); bgHead = 0; }
      }
      if (next) next(); else active--;
    },
  };
}

/* ------------------------------------------------------------------ *
 *  推测并行：每次预处理都记下它用的 include 快照。主循环处理文件时的 include 集 = 当时已导入库的目录，只会在末尾追加。
 *  - 快照与当前 include 集完全相同：结论就是串行算法在这一步会得到的结论；
 *  - 快照是当前集合的前缀（之后新增的目录优先级最低）：成功、或报告的缺失头文件在新目录里仍找不到时结论不变；否则按当前集合重算。
 *  因此结果与纯串行逐项相同。目录增长后，已知过期的推测立即按新快照重排，主循环不必轮到它时再串行等一次。
 * ------------------------------------------------------------------ */
async function stillMissing(header, includes) {
  if (!includes.length) return true;
  const hits = await Promise.all(includes.map((d) => fs.access(path.join(d, header)).then(() => true, () => false)));
  return !hits.some(Boolean);
}

const samePrefix = (snap, includes) => snap.length <= includes.length && snap.every((d, i) => d === includes[i]);
const holds = async (r, includes) => r.conclusive && (!r.header || (await stillMissing(r.header, includes)));

/* 进程内正在预处理的结论（全局缓存根 + 键 → 领头者），跨构建共用：同一进程里并行的设备版与仿真版发现同一文件时只跑一次 */
const inflight = createInflight();

/* 进程内正在跑的排序用预处理（全局缓存根 + 键 + include 集 → 结果，含 -H 的打开顺序）：并行的构建共用 */
const traces = new Map();

/** 进程内正在进行的领头预处理数（单测核对登记全部解除）。 */
export const inflightProbes = () => inflight.size;

function createProbe({ props, cache, memo, record, results, keyer, jobs, limit, signal, compiler, unitOf, previous, onCompiled }) {
  const since = Date.now();
  const command = createPreprocessor(props);
  const slots = createSlots(jobs);
  const digests = new Map();
  const cmds = new Map();
  const keys = new Map();
  const foundHits = new Map();
  const runs = new Map(); // file → [{includes, result: Promise}]，按发起顺序
  const all = [];
  const publications = [];
  /* 键（带 includeDirs 时直接键不依赖 includes，按 file 记忆只算一次）与缓存条目：本地一级缓存 → 全局缓存，条目的依赖都要核对 */
  const lookup = async (file, includes) => {
    if (!digests.has(file)) digests.set(file, sourceDigests(file, memo.known[file], since).then((d) => { if (d.stamp) memo.next[file] = d; return d; }));
    const src = await digests.get(file);
    const id = `${file}\n${includes.join('\n')}`;
    let cmd = cmds.get(id);
    if (!cmd) { cmd = command(file, includes); cmds.set(id, cmd); }
    const keyId = cmd.keyCmd.includeDirs ? file : id;
    if (!keys.has(keyId)) keys.set(keyId, keyer.key(cmd.keyCmd, file).then((base) => base && sha256(`${CACHE_VERSION}\n${base}\n${src.head}`)));
    const key = await keys.get(keyId); // null：include 搜索里有无法核对的可变目录，不缓存
    let hit = null;
    if (key) {
      hit = foundHits.get(id) ?? await results.find(key, src, cache[key], cmd.keyCmd, file);
      if (hit) foundHits.set(id, hit);
    }
    return { src, cmd, key, hit };
  };
  /* 一次预处理（键与源文件摘要取自 lookup 的结果）；结论发布进全局缓存后才返回：等它的其他构建随后 lookup 就能查到。
   * 库源文件（unitOf 给出编译单元）先试真编译（compileConclusion），编译代表不了预处理时照常预处理；trace（排序用）只预处理 */
  const preprocess = async (file, includes, { src, cmd, key }, first, stop, { compile = true } = {}) => {
    await slots.acquire(first);
    let r;
    try {
      const unit = compile && compiler ? unitOf(file) : null;
      r = unit ? compileConclusion(await compiler.run(unit, includes, cmd, { signal: stop, limit, previous }), stop) : null;
      if (r?.compiled) onCompiled(file);
      r ??= await preprocMissing(cmd, file, stop, limit);
    } finally { slots.release(); }
    const entry = r.conclusive && key ? await results.entryOf(r, src, cmd.keyCmd, file) : null;
    if (entry) {
      record(key, entry, includes.length);
      const published = results.publish(key, entry).catch(() => {}); // 全局缓存写不进只损失共用，不影响本次结论
      publications.push(published);
      await published;
    }
    return { key, includes, ...r, origin: 'run' };
  };
  /* origin：结论从哪来——'cache'（发现缓存里本来就有）| 'shared'（等并行构建的同一预处理发布后查到）| 'run'（本构建自己跑的） */
  const hitOf = (looked, includes, origin = 'cache') => {
    if (!looked.hit) return null;
    record(looked.key, looked.hit, includes.length);
    return { key: looked.key, includes, header: looked.hit.header, conclusive: true, origin };
  };
  /* 冷缓存时同一进程里并行的发现（设备版与仿真版）会同时缺同一结论：按 全局缓存根 + 键 只让一个构建预处理，
   * 其余等它发布后重新 lookup（条目照样逐项核对），仍未命中（它失败、被撤销或结论对本构建不成立）就重新认领、自己跑 */
  const probe = async (file, includes, first, stop) => {
    const looked = await lookup(file, includes);
    if (looked.hit) return hitOf(looked, includes);
    const { key } = looked;
    /* 并行的构建正为同一 include 集跑排序用的那次预处理（trace）：等它，结论相同 */
    const shared = key && results.scope ? traces.get(`${results.scope}\n${key}\n${keyer.variant(looked.cmd.keyCmd)}`) : null;
    /* 它被它自己的构建撤销或取消（error）时不算数，照常自己跑 */
    const borrowed = shared ? await shared.catch(() => null) : null;
    if (borrowed && !borrowed.error) return { ...borrowed, origin: 'shared' };
    /* 不可缓存或没有全局缓存：别的构建查不到这次的结论，不登记 */
    if (!key || !results.scope) return hitOf(looked, includes) ?? preprocess(file, includes, looked, first, stop);
    let pending = looked; let last = looked;
    /* 第一次用上面已查的结果，之后每次重查；dedupe 在 work 之前总会再查一次，work 用的就是这次的结果 */
    const again = async ({ waited = false } = {}) => { last = pending ?? await lookup(file, includes); pending = null; return hitOf(last, includes, waited ? 'shared' : 'cache'); };
    const work = () => preprocess(file, includes, last, first, stop);
    try {
      return await dedupe(inflight, `${results.scope}\n${key}\n${keyer.variant(looked.cmd.keyCmd)}`, { lookup: again, work, signal: stop, what: 'library discovery' });
    } catch (e) {
      if (!stop?.aborted) throw e;
      return { key, includes, header: null, conclusive: false, error: e }; // 等别的构建的同一预处理时被取消或撤销：与预处理被取消同样处理
    }
  };
  /* 每次预处理一个撤销开关（与整次发现的取消合并）：推测链被证伪的步、已走完文件的剩余推测立即停掉，把槽让给有用的预处理 */
  const launch = (file, includes, first, after) => {
    const ctl = new AbortController();
    const stop = anySignal([signal, ctl.signal]);
    const result = after ? after.then(async (r) => ((await holds(r, includes)) ? r : probe(file, includes, first, stop))) : probe(file, includes, first, stop);
    result.catch(() => {}); // 没人等的推测失败不算未处理；主循环用到它时照常抛出
    all.push(result);
    if (!runs.has(file)) runs.set(file, []);
    runs.get(file).push({ includes, result, ctl });
    return result;
  };
  const latest = (file) => runs.get(file)?.at(-1);
  return {
    cached: async (file, includes) => (await lookup(file, includes)).hit,
    speculate(files, includes, first = false) {
      for (const f of files) if (!runs.has(f)) launch(f, [...includes], first);
    },
    /* 目录增长：还没被主循环用掉的推测，结论在新快照下不再成立的，按新快照重跑 */
    respeculate(files, includes) {
      const snap = [...includes];
      for (const f of files) {
        const prev = latest(f);
        if (!prev || prev.includes.length === snap.length) continue;
        launch(f, snap, false, prev.result);
      }
    },
    /* 同一文件的缺失链：每一步都用串行算法届时的确切 include 集提前起跑 */
    chain(file, steps) {
      for (const includes of steps) {
        if (!(runs.get(file) ?? []).some((x) => x.includes.length === includes.length && samePrefix(x.includes, includes))) launch(file, includes, true);
      }
    },
    async resolve(file, includes) {
      const tried = runs.get(file) ?? [];
      const exact = tried.find((x) => x.includes.length === includes.length && samePrefix(x.includes, includes));
      if (exact) return exact.result;
      /* 最长的前缀快照（推测链里比当前更长的那些步不是前缀，不算） */
      const spec = tried.filter((x) => samePrefix(x.includes, includes)).reduce((best, x) => (!best || x.includes.length >= best.includes.length ? x : best), null);
      if (spec) {
        const r = await spec.result;
        if (await holds(r, includes)) return r;
      }
      return launch(file, [...includes], true);
    },
    /* 撤销本文件不再可能用上的预处理：include 集与当前集合互不为前缀（推测链走错的分支），或文件已经处理完（done） */
    prune(file, includes, done) {
      for (const x of runs.get(file) ?? []) {
        if (done || !(samePrefix(x.includes, includes) || samePrefix(includes, x.includes))) x.ctl.abort('superseded speculation');
      }
    },
    /* 推测用的一次预处理（关键路径优先占槽），返回 -H 列出的打开顺序与报出的缺失头文件；配方不是 GCC 式 -E（没有 -H）、结论已在缓存里、
     * 被撤销或报了别的错时为 null。这次预处理本身也是一个确切 include 集上的真实结论：照常入缓存，登记为本文件这个 include 集的一次运行——
     * 静态链推对了时它就是链的最后一步，resolve 直接用它；同一进程里并行的构建（设备版与仿真版）同时要它时只跑一次（traces） */
    async trace(file, includes) {
      const looked = await lookup(file, includes);
      if (!looked.cmd.argv.includes('-E') || looked.hit) return null; // 没有 -H，或结论已在缓存里（缓存不记打开顺序）
      const tried = (runs.get(file) ?? []).find((x) => x.includes.length === includes.length && samePrefix(x.includes, includes));
      let result = tried?.result;
      if (!result) {
        const id = looked.key && results.scope ? `${results.scope}\n${looked.key}\n${keyer.variant(looked.cmd.keyCmd)}` : null;
        const ctl = new AbortController();
        const borrowed = id ? traces.get(id) : null; // 并行构建正在跑的同一次：结论算 shared
        result = borrowed ? borrowed.then((r) => ({ ...r, origin: 'shared' })) : preprocess(file, includes, looked, true, anySignal([signal, ctl.signal]), { compile: false });
        if (id && !traces.has(id)) { traces.set(id, result); result.then(() => traces.delete(id), () => traces.delete(id)); }
        result.catch(() => {});
        all.push(result);
        if (!runs.has(file)) runs.set(file, []);
        runs.get(file).push({ includes: [...includes], result, ctl });
      }
      const r = await result.catch(() => null);
      return r?.conclusive && r.opened ? r : null;
    },
    async settle() { await Promise.allSettled(all); await Promise.allSettled(publications); },
  };
}

const foldPath = (x) => (process.platform === 'win32' ? x.toLowerCase() : x);
function dirPrefix(d) {
  const abs = foldPath(path.resolve(d));
  return abs.endsWith(path.sep) ? abs : abs + path.sep;
}

/**
 * @returns {Promise<{libraries: object[], includes: string[]}>} 导入顺序即链接顺序
 */
export async function discoverLibraries({ props, sources, baseIncludes, resolver, buildDir, log, jobs = 4, slots = null, signal,
  keyer = commandKeyer({ identity: '', buildDir }), cacheRoot = null, onSketch = null, compiler = null, progress = NO_DISCOVERY }) {
  const cacheFile = path.join(buildDir, 'includes.cache.json');
  const rawSaved = await fs.readFile(cacheFile, 'utf8').catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
  const saved = rawSaved !== null ? JSON.parse(rawSaved) : {};
  const cache = saved.version === CACHE_VERSION ? saved.keys ?? {} : {};
  const memo = { known: saved.version === CACHE_VERSION ? saved.sources ?? {} : {}, next: {} };
  const next = {};
  const libraries = []; const includes = [...baseIncludes];
  const queue = [...sources];
  /* 本次发现自己的取消：结束时还在跑的推测（推测错的链、没用上的重排）一并停掉，不拖进编译阶段 */
  const spec = new AbortController();
  const stop = () => spec.abort(signal?.reason);
  if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
  const results = createResultCache({ root: cacheRoot, keyer });
  const previous = Array.isArray(saved.includes) && saved.version === CACHE_VERSION ? saved.includes : null;
  /* 库源文件 → 编译单元（compiler.unit；sketch 源文件不在其中，由 build/early 的 sketch 提前编译负责）；发现期间真编译好的文件只计一次 */
  const units = new Map();
  const built = new Set();
  const onCompiled = (file) => { if (!built.has(file)) { built.add(file); progress.compiled(); } };
  const recorded = new Map();
  const record = (k, v, incLen = undefined) => {
    const stored = incLen !== undefined && v._n !== incLen ? { ...v, _n: incLen } : v;
    const s = JSON.stringify(stored);
    let set = recorded.get(k);
    if (!set) { set = new Set(); recorded.set(k, set); }
    if (set.has(s)) return;
    set.add(s);
    (next[k] ??= []).push(stored);
  };
  const probe = createProbe({ props, cache, memo, record, results, keyer, jobs, limit: slots, signal: spec.signal,
    compiler, unitOf: (file) => units.get(file) ?? null, previous, onCompiled });
  const known = new Map();
  const sourcesOf = (lib) => {
    if (!known.has(lib)) known.set(lib, librarySources(lib));
    return known.get(lib);
  };
  const importedSet = new Set();
  const imported = (lib) => importedSet.has(lib);
  const skip = new Set();
  const predictChain = createPredictor({ resolver, sourcesOf, skip });
  /* 缺失链的提前起跑：先沿缓存走（缓存答得上的步不起进程），从第一个缓存未命中的步起按静态推测把后续各步一起起跑；整链已全命中缓存时后续重试跳过重复漫步 */
  const fullyCached = new Set();
  const lookahead = async (file) => {
    if (fullyCached.has(file)) return [];
    let cur = [...includes]; const extra = [];
    for (let hit = await probe.cached(file, cur); hit; hit = await probe.cached(file, cur)) {
      const lib = hit.header && resolver.resolve(hit.header);
      if (!lib || imported(lib) || extra.includes(lib)) {
        if (!hit.header) fullyCached.add(file);
        return [];
      }
      extra.push(lib);
      cur = [...cur, ...(await sourcesOf(lib)).includes];
    }
    const taken = (lib) => imported(lib) || extra.includes(lib);
    const chain = await predictChain(file, cur, taken);
    const steps = await stepsFor(file, cur, chain, taken);
    probe.chain(file, extra.length ? steps : steps.slice(1));
    return extra.length ? [] : chain; // 推测从当前这一步开始时才能拿来与真实结论对照
  };
  /* ------------------------------------------------------------------ *
   *  推测链的各步 include 集。静态扫描不认条件分支：死分支里的 #include（WiFiManager 的 ESPmDNS.h、WebServer 的 SHA2Builder.h）
   *  会被当成下一个缺失的头文件，之后每一步的 include 集都错，主循环每遇到一处就要多等一整次预处理（ESP32 一次 3–6 s，并发时十几秒）。
   *  静态链有两步以上时先问编译器：带上静态链全部库的目录跑一次 -E -H（probe.trace），按它真实打开头文件的顺序重排出缺失链——
   *  在已导入集合之外、落在某个候选库目录里的头文件，按出现先后就是串行算法会依次缺的那些（死分支里的不会被打开）；
   *  这次预处理报了缺失头文件（静态扫描没看出来的库，如宏算出的 #include）就把那个库加上再问一次。
   *  它只决定提前起跑哪些预处理，每一步的结论仍来自那一步确切 include 集的真实预处理（resolve），推错了只是白跑，结果与串行算法逐项相同。
   *  同一文件后续的重试沿用这条推出的链（当前 include 集就是其中一步时），不再重问。
   * ------------------------------------------------------------------ */
  const derived = new Map(); // file → [{includes, rest}]：推出的链上每一步的 include 集与之后剩下的库
  const stepsFor = async (file, cur, chain, taken) => {
    const known = derived.get(file)?.find((s) => s.includes.length === cur.length && samePrefix(s.includes, cur));
    let use = known ? known.rest : chain;
    if (!known && chain.length >= 2) {
      const real = await traceChain(file, cur, chain.map((c) => c.lib), taken);
      if (real) {
        use = real;
        const realSrcs = await Promise.all(real.map(({ lib }) => sourcesOf(lib)));
        const at = [{ includes: cur, rest: real }];
        for (let k = 0; k < real.length; k++) at.push({ includes: [...at.at(-1).includes, ...realSrcs[k].includes], rest: real.slice(k + 1) });
        derived.set(file, at);
      }
    }
    const useSrcs = await Promise.all(use.map(({ lib }) => sourcesOf(lib)));
    const steps = [cur]; // 当前这一步（cur 就是 includes 时）由 resolve 用推测或现跑解决，不重复起跑
    for (let k = 0; k < use.length; k++) steps.push([...steps.at(-1), ...useSrcs[k].includes]);
    return steps;
  };
  /* 编译器给出的缺失链；拿不到 -H（自定义配方）或预处理报了别的错时为 null，照旧用静态链 */
  const traceChain = async (file, cur, candidates, taken) => {
    let libs = candidates;
    for (const tried = new Set(libs); ;) {
      const owners = []; const dirs = [...cur];
      const libSrcs = await Promise.all(libs.map((lib) => sourcesOf(lib)));
      for (let i = 0; i < libs.length; i++) for (const d of libSrcs[i].includes) { dirs.push(d); owners.push([d, libs[i], dirPrefix(d)]); }
      const r = await probe.trace(file, dirs);
      if (!r) return null;
      const out = [];
      const add = (lib, header) => { if (lib && !taken(lib) && !out.some((c) => c.lib === lib)) out.push({ lib, header }); };
      for (const p of r.opened) {
        const fp = foldPath(path.resolve(p));
        let owner = null;
        for (let i = 0; i < owners.length; i++) {
          if (fp.startsWith(owners[i][2])) { owner = owners[i]; break; }
        }
        if (!owner) continue; // 在已导入的目录里（或平台目录）：串行算法这里不缺
        const header = path.relative(owner[0], p).split(path.sep).join('/');
        const named = resolver.resolve(header);
        add(named && !taken(named) ? named : owner[1], header);
      }
      if (!r.header) return out;
      const lib = resolver.resolve(r.header);
      if (!lib || taken(lib) || tried.has(lib)) return out; // 串行算法在这里停（没有库提供它），或推不下去
      tried.add(lib);
      libs = [...out.map((c) => c.lib), lib];
    }
  };
  /* 编译器的真实结论与推测链对照：真实缺失头文件之前推测的那些，编译器都已越过（成功则全部越过），记入 skip */
  const learn = (chain, header) => {
    const at = header ? chain.findIndex((c) => c.header === header) : chain.length;
    for (const c of chain.slice(0, Math.max(at, 0))) skip.add(c.header);
  };
  try {
    progress.queued(queue.length);
    probe.speculate(queue, includes, true);
    for (let i = 0; i < queue.length; i++) {
      const file = queue[i];
      const added = [];
      /* 进度：这个文件的结论从哪来——每一步都来自发现缓存才算 cache，有一步本构建自己跑了算 run，否则（等了并行构建）shared */
      const origins = new Set();
      progress.begin(path.basename(file));
      /* 推测链只给 sketch 源文件一开始就起跑（它们的链长、在关键路径上）；库源文件真缺了头文件才推测，免得每个文件都静态扫一遍 */
      for (let retry = i < sources.length; ; retry = true) {
        const predicted = retry ? await lookahead(file) : [];
        const res = await probe.resolve(file, includes);
        if (res.error) throw res.error;
        origins.add(res.origin);
        learn(predicted, res.header);
        if (!res.conclusive) log.verbose(`discovery: ${path.basename(file)} preprocessing failed without a missing header; left to the compile step, not cached`);
        if (!res.header) break;
        const lib = resolver.resolve(res.header);
        if (!lib || imported(lib)) {
          if (res.stderr) log.verbose(`discovery: ${path.basename(file)} needs ${res.header} (no library provides it)`);
          break;
        }
        log.verbose(`discovery: ${res.header} → ${lib.name} (${lib.location})`);
        const { sources: libSrc, includes: libInc } = await sourcesOf(lib);
        libraries.push({ ...lib, ref: lib, sources: libSrc, includeDirs: libInc });
        importedSet.add(lib);
        includes.push(...libInc);
        if (compiler) for (const f of libSrc) units.set(f, compiler.unit(lib, f));
        queue.push(...libSrc);
        progress.queued(libSrc.length);
        added.push(...libSrc);
        probe.prune(file, includes, false);
      }
      probe.prune(file, includes, true);
      progress.end(path.basename(file), origins.has('run') ? 'run' : origins.has('shared') ? 'shared' : 'cache');
      /* sketch 源文件（队列最前面的那些）都走完了：sketch 自己的 include 链已由真实预处理定下，之后只会在末尾追加库源文件引出的库目录 */
      if (i === sources.length - 1) onSketch?.({ includes: [...includes], previous });
      /* 新库的源文件在当前文件的缺失链走完后才推测：快照已含这条链导入的全部目录，少跑过期的推测 */
      if (added.length) {
        probe.respeculate(queue.slice(i + 1, queue.length - added.length), includes);
        probe.speculate(added, includes);
      }
    }
  } finally {
    stop();
    await probe.settle();
    signal?.removeEventListener('abort', stop);
  }
  const sortedObject = (obj) => {
    const out = {};
    const ks = Object.keys(obj).sort();
    for (let i = 0; i < ks.length; i++) out[ks[i]] = obj[ks[i]];
    return out;
  };
  const cacheText = JSON.stringify({ version: CACHE_VERSION, keys: sortedObject(next), sources: sortedObject(memo.next), includes });
  if (cacheText !== rawSaved) {
    await writeFileAtomic(cacheFile, cacheText).catch((e) => { throw fail('BUILD_DIR_UNWRITABLE', String(e.message)); });
  }
  return { libraries, includes };
}
