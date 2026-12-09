/**
 * [INPUT]: 依赖 ./compile 的 unitCommand/cmdUpToDate/unitUpToDate/parseDepfile/CPP_SOURCE，./recipe 的 runCommand/pool/responseFileDigests/COMMAND_TIMEOUT_MS，./search 的 runSearched，core/proc 的 run，
 *          arduino/properties 的 recipeKeys，arduino/libraries 的 libraryIncludeCandidates，core/abort 的 anySignal；
 *          keyer 为 ./objcache 的 commandKeyer（appendInvariant），objectCache() 为新建的全局目标文件缓存。
 * [OUTPUT]: 对外提供 createEarlySketch({props, units, libs, keyer, objectCache, opts, onFailure, owner}) → {start({includes, previous}), cancel(), settled(), failure, adopt(u, cmd), isUpToDate(u, fingerprint)}；
 *           createEarlyLibraries({props, keyer, objectCache, objectOf, log, enabled}) → {unit(lib, source), run(unit, includes, pre, {signal, limit, previous}), adopt(u, cmd)}；
 *           samePreprocessing(compileCmd, preprocCmd, source)、earlyBlocked(props)（两者共用的“提前编译不成立”条件，供单测）。
 * [POS]: build 的提前编译：编译单元的 include 集一定下就编译，不等整个发现结束；阶段里经 compileUnits 的 adopt 采纳。结果与串行流水线相同：
 *        - 串行时单元用最终 include 集 F 编译；提前编译用的是当时的集合 P，F 只在 P 末尾追加（之后导入的库目录）。
 *          追加目录不变式（lookups.appendInvariant）成立 = 用 F 编译时每次查找的结果都与用 P 时相同，编译器读到同样的输入、给出同样的目标文件与诊断；
 *        - 采纳的证明（adoptable，sketch 与库相同）：P 是 F 的前缀；除 {includes} 外命令逐字相同（按当前属性用 P 重新渲染等于当时的命令）、@参数文件内容相同；
 *          依赖都不比目标文件新；对实际追加的目录 F \ P 不变式成立 → 当作 F 的编译结果（结局 compiled，按 F 入缓存、写命令指纹），否则照常编译；
 *        - 编译前删掉旧命令指纹：P 编出的目标文件不能被旧指纹当成 F 的最新产物。成功的目标文件按 P 入全局缓存（键与串行相同：{includes} 不进键，条目记 P 下的解析事实）。
 *        sketch（createEarlySketch）：discover 的 onSketch（sketch 源文件结论全部定下）时用当时的集合编译 sketch，与剩余的库源文件发现并行；
 *        - 失败：.d 在（编译完整结束，GCC 非致命错误照样写 .d），且对全部可能被追加的目录（尚未导入的候选库的目录超集）不变式成立 → 串行时必然同样失败：
 *          立即以这次编译的错误失败（onFailure 停掉在途的发现，进程树经 signal 结束）；否则无法证明，这次失败不报，留给串行的 sketch 阶段用 F 重编；
 *        - 不提前编译：平台有 sketch.prebuild 钩子；单元按上次发现的最终集合已是最新（无改动重编，没有新错误可报）；全局缓存里已有成立的条目（串行阶段会直接复制）。
 *        - 并行构建：提前编译与 sketch 阶段同样经 objcache.share 登记（owner = 构建的 variant）：同一进程里另一个构建正在编同一单元（同一缓存根、直接键、源文件内容、include 目录列表）
 *          时等它入缓存后复制它按同一条命令 P 编出的条目（与在这里编译相同），sketch 阶段照样经采纳证明接过来，结局报 shared；源文件内容不同（各自暂存的 .ino.cpp，
 *          #line 里是各自 sketch 的绝对路径）或源文件还在入缓存的落定窗口内（DEP_SETTLE_MS）时不登记、各自编译。以前提前编译只查缓存不登记，两个构建同时各编一份。
 *        库（createEarlyLibraries，“两遍合一遍”）：库源文件的发现预处理本身就改成一次真编译（discover 的 compileConclusion）——
 *        发现阶段为求 include 结论要对每个库源文件做一遍完整的头文件查找（ESP32 每个文件几十秒），之后库阶段编译同一文件又做一遍；
 *        现在那一遍就是编译：编译命令与预处理命令除输出形式外逐项相同（samePreprocessing）、且 .d 列全打开过的文件（-MD，@参数文件里也没有 -MMD）时，
 *        原样运行库阶段会用的编译命令（不加任何选项：-g 时 GCC 把选项记进 DW_AT_producer，多一个 -H 目标文件就不同）；编译成功就是“不缺头文件”的结论，
 *        .d 列出的打开过的文件进发现缓存，目标文件留给库阶段采纳，库阶段对这些文件不再编译。编译失败（缺失头文件、语法错误…）时这一步照常预处理
 *        （discover 的 compileConclusion），库阶段照常编译：
 *        - 不提前编译：平台在发现与库阶段之间有钩子（sketch.prebuild / sketch.postbuild / libraries.prebuild，串行顺序里它们在库编译之前运行）；
 *          库是完全预编译的（precompiled=full，不编译源文件）；单元按上次发现的最终集合已是最新；全局缓存里已有成立的条目；
 *        - 同一文件的多次编译（不同 include 快照的推测）按目标文件路径串行，记录只认最后一次成功；PCH 被用到（.d 里有 .gch）时不记录、发现照常预处理。
 *        提前编译不发 units 事件；在 sketch / 库阶段被采纳的单元按 compiled 计入 units（发现期间编好的库源文件另计入 discovery 事件的 compiled）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { anySignal } from '../core/abort.mjs';
import { run } from '../core/proc.mjs';
import { recipeKeys } from '../arduino/properties.mjs';
import { libraryIncludeCandidates } from '../arduino/libraries.mjs';
import { cmdUpToDate, CPP_SOURCE, parseDepfile, unitCommand, unitUpToDate } from './compile.mjs';
import { COMMAND_TIMEOUT_MS, pool, responseFileDigests, runCommand } from './recipe.mjs';
import { runSearched } from './search.mjs';

const samePrefix = (prefix, list) => prefix.length <= list.length && prefix.every((d, i) => d === list[i]);

/* .d 依赖（相对 cwd 的写法原样，与 compileUnits 交给缓存的一致）；没有 .d（致命错误、非 GCC 系配方）为 null */
const depsOf = async (object) => {
  const text = await fs.readFile(object.replace(/\.o$/, '.d'), 'utf8').catch(() => null);
  return text === null ? null : parseDepfile(text);
};

/* 依赖都不比目标文件新（与增量判定同一条规则）：提前编译之后被改过的依赖，串行编译会读到新内容 */
async function depsNotNewer(object, deps, cwd) {
  const st = await fs.stat(object).catch(() => null);
  if (!st) return false;
  const base = cwd ?? process.cwd();
  const stats = await Promise.all(deps.map((d) => fs.stat(path.resolve(base, d)).catch(() => null)));
  return stats.every((ds) => ds && ds.mtimeMs <= st.mtimeMs);
}

/* 编译前：旧命令指纹与旧 .d 删掉（P 编出的目标不能被旧指纹当成 F 的最新产物；之后读到的 .d 必然出自这次编译） */
async function clearUnit(object) {
  await Promise.all([
    fs.rm(`${object}.cmd`, { force: true }),
    fs.rm(object.replace(/\.o$/, '.d'), { force: true }),
    fs.mkdir(path.dirname(object), { recursive: true }),
  ]);
}

/** 平台在给定阶段之间有钩子：串行顺序里它们在提前编译的单元正式编译之前运行，可能改变输入，提前编译不成立。 */
export const earlyBlocked = (props, stages) => stages.some((stage) => recipeKeys(props, `recipe.hooks.${stage}.`).length > 0);

/**
 * 采纳的证明：rec（提前编译的记录 {cmd: P 下的命令, deps, digests}）就是 u 用最终命令 cmd 编译的结果时返回 .d 依赖，否则 null。见头部。
 */
async function adoptable(props, keyer, rec, u, cmd) {
  if (!rec || !samePrefix(rec.cmd.includeDirs, cmd.includeDirs)) return null;
  const again = unitCommand(props, { ...u, includes: rec.cmd.includeDirs });
  if (again.line !== rec.cmd.line || (again.cwd ?? null) !== (rec.cmd.cwd ?? null)) return null;
  const [digests, fresh] = await Promise.all([
    responseFileDigests([cmd.line], cmd.cwd),
    depsNotNewer(u.object, rec.deps, rec.cmd.cwd),
  ]);
  if (!fresh || JSON.stringify(digests) !== JSON.stringify(rec.digests)) return null;
  const files = rec.deps.map((d) => path.resolve(rec.cmd.cwd ?? process.cwd(), d));
  return (await keyer.appendInvariant(rec.cmd, files, cmd.includeDirs.slice(rec.cmd.includeDirs.length))) ? rec.deps : null;
}

/**
 * @param {{props: object, units: {source: string, object: string}[], libs: object[], keyer: object, objectCache: () => object,
 *          opts: {jobs: number, slots?: object, log: object, signal?: AbortSignal}, onFailure: (e: Error) => void}} o
 *   units：sketch 源文件的编译单元（不含 extraSources / onDemandSources：它们不经发现，照旧在 sketch 阶段编译）；libs：本次可见的全部库候选。
 */
export function createEarlySketch({ props, units, libs, keyer, objectCache, opts, onFailure, owner }) {
  const enabled = units.length > 0 && !earlyBlocked(props, ['sketch.prebuild']);
  const ctl = new AbortController();
  const signal = anySignal([opts.signal, ctl.signal]);
  const compiled = new Map(); // 目标文件 → {cmd（P 下的命令）, deps, digests}
  const verifiedUpToDate = new Map(); // 目标文件 → 命令指纹（本次发现已验证最新，sketch 阶段同指纹免复读 .cmd/.d）
  let work = Promise.resolve();
  let failure = null;
  const { log } = opts;

  async function one(u, includes, previous, cache, appendable) {
    if (signal.aborted) return;
    const name = path.basename(u.source);
    if (previous) {
      const prevCmd = unitCommand(props, { ...u, includes: previous });
      const prevFp = await cmdUpToDate(u.object, prevCmd);
      if (prevFp) {
        verifiedUpToDate.set(u.object, prevFp);
        log.verbose(`early sketch: ${name} up to date, left to the sketch step`);
        return;
      }
    }
    const unit = { ...u, includes };
    const cmd = unitCommand(props, unit);
    if (await cache.has(cmd, unit)) { log.verbose(`early sketch: ${name} cached, left to the sketch step`); return; }
    await clearUnit(u.object);
    const digests = await responseFileDigests([cmd.line], cmd.cwd);
    let ran = null; let deps = null;
    const compile = async () => {
      ran = await runCommand(cmd, { ...opts, signal, label: `compile ${name}` }).then(() => null, (e) => e);
      deps = await depsOf(u.object);
      if (!ran && deps !== null) await cache.store(cmd, unit, deps); // 入缓存后才返回：等它的并行构建随后 lookup 就能查到
      return 'compiled';
    };
    /* 与 sketch 阶段同一个进程内登记（objcache.share：缓存根 + 直接键 + 源文件内容摘要 + include 目录列表）：
     * 并行的构建（设备版与仿真版共用一个暂存 sketch 时）同一单元只编一次，跟随者等领头者入缓存后复制它按同一条命令 P 编出的条目；
     * 内容不同（各自暂存的 .ino.cpp，#line 里是各自的绝对路径）的单元登记身份不同，互不等待 */
    let outcome;
    try {
      outcome = await cache.share(cmd, unit, { compile, signal, owner });
    } catch (e) {
      if (signal.aborted) return; // 等领头者时被取消：不是这个单元的结论
      throw e;
    }
    if (outcome !== 'compiled') {
      /* restored / shared：构建目录里就是命令 P 的目标文件（条目逐项核对过，与在这里编译相同），.d 由 lookup 写出；采纳的证明照旧 */
      deps = await depsOf(u.object);
      if (deps !== null) compiled.set(u.object, { cmd, deps, digests, outcome });
      return;
    }
    if (!ran) {
      if (deps === null) return; // 不产 .d 的配方：无从核对，sketch 阶段照常编译
      compiled.set(u.object, { cmd, deps, digests });
      return;
    }
    if (signal.aborted) return; // 被取消（发现失败、宿主取消、另一个单元已报错）：不是这个单元的结论
    /* 失败只在串行时必然同样失败才报（见头部）；无法证明时这次失败不作数，sketch 阶段用最终 include 集重编、按它的结果报告 */
    const proven = deps !== null && await keyer.appendInvariant(cmd, deps.map((d) => path.resolve(cmd.cwd ?? process.cwd(), d)), appendable);
    if (!proven) { log.verbose(`early sketch: ${name} failed with the sketch's include set, but later libraries could change it; left to the sketch step`); return; }
    if (failure) return;
    failure = ran;
    ctl.abort(ran);
    onFailure(ran);
  }

  return {
    /** discover 的 onSketch：includes = sketch 链定下时的 include 集（最终集合只在其末尾追加），previous = 上次发现的最终集合 */
    start({ includes, previous }) {
      if (!enabled || signal.aborted) return;
      const cache = objectCache();
      /* 之后可能被追加的目录：全部库候选的 include 目录超集（已在 includes 里的，GCC 只认第一次出现，不算追加） */
      const appendable = libs.flatMap(libraryIncludeCandidates);
      work = pool(units.map((u) => () => one(u, includes, previous, cache, appendable)), opts.jobs);
    },
    /** 发现失败或被取消：停掉提前编译 */
    cancel() { ctl.abort(opts.signal?.reason); },
    /** 提前编译全部结束（含被取消的子进程退出）；它自身的意外错误（写不了构建目录等）照常抛出 */
    settled() { return work; },
    get failure() { return failure; },
    /** compileUnits 的 adopt：sketch 阶段用最终 include 集的命令 cmd 编译 u 之前，提前编译的目标文件能否就当作它的结果；
     *  目标文件是等并行构建编完后复制来的（share 的 shared / restored）时带上这个结局，进度照实报告 */
    adopt: async (u, cmd) => {
      const rec = compiled.get(u.object);
      const deps = await adoptable(props, keyer, rec, u, cmd);
      return deps && rec.outcome ? { deps, outcome: rec.outcome } : deps;
    },
    /** 发现期间已验证按同命令指纹（含响应文件摘要与 cwd）最新且无 sketch.prebuild 钩子时，免 sketch 阶段重复读 .cmd/.d */
    isUpToDate: (u, fingerprint) => verifiedUpToDate.get(u.object) === fingerprint,
  };
}

/* ------------------------------------------------------------------ *
 *  编译命令能否代替发现预处理命令回答“缺哪个头文件”：两条 argv 去掉只决定输出形式的部分后逐项相同、cwd 相同、
 *  预处理命令是 GCC 式 -E（发现阶段对它加 -H 读打开过的文件；编译这边改读 .d），且源文件按扩展名本来就是 C++（发现预处理一律 -x c++，.c 文件按 C 编译时宏不同）。
 *  去掉的部分：编译侧 -c、-MD/-MMD、-o <目标>、-fdebug-prefix-map=…（只改调试信息）；预处理侧 -c、-E、-P、-CC/-C、-o <空设备>、紧跟 C++ 源文件的 -x c++；
 *  两侧的 -w（只抑制警告：编译成功 ⇒ 预处理没有错误、不缺头文件，-w 不改变这一点；编译失败时不用它的结论，见 discover 的 compileConclusion）。
 *  其余任何差别（build.library_discovery_phase 改了渲染、平台自定义的预处理配方、@参数文件不同…）都不算相同，照常预处理。
 * ------------------------------------------------------------------ */
const OUTPUT_ONLY = { compile: new Set(['-c', '-w', '-MD', '-MMD']), preproc: new Set(['-c', '-w', '-E', '-P', '-CC', '-C']) };

export function samePreprocessing(compile, pre, source) {
  if ((compile.cwd ?? null) !== (pre.cwd ?? null) || !pre.argv.includes('-E')) return false;
  const cpp = CPP_SOURCE.test(source);
  const strip = (argv, side) => {
    const out = [];
    for (let i = 0; i < argv.length; i++) {
      const a = argv[i];
      if (i > 0 && a === '-o') { i++; continue; }
      if (i > 0 && OUTPUT_ONLY[side].has(a)) continue;
      if (side === 'compile' && a.startsWith('-fdebug-prefix-map=')) continue;
      if (side === 'preproc' && cpp && a === '-x' && argv[i + 1] === 'c++') { i++; continue; }
      out.push(a);
    }
    return out;
  };
  const a = strip(compile.argv, 'compile');
  const b = strip(pre.argv, 'preproc');
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

/* .d 列出全部打开过的文件：命令（含 @参数文件里的选项）用 -MD、没有 -MMD / -MM（它们不列系统头文件，发现缓存的 include 解析事实要看见全部查找） */
async function listsAllOpened(cmd) {
  if (!cmd.argv.includes('-MD')) return false;
  const cwd = cmd.cwd ?? process.cwd();
  const texts = await Promise.all(cmd.argv.filter((a) => a.startsWith('@')).map((a) => fs.readFile(path.resolve(cwd, a.slice(1)), 'utf8').catch(() => null)));
  if (texts.includes(null)) return false;
  return ![...cmd.argv, ...texts.flatMap((t) => t.split(/\s+/))].some((a) => a === '-MMD' || a === '-MM');
}

/* 同一目标文件上的编译串行：不同 include 快照的推测不会同时写一个 .o */
function serializer() {
  const tails = new Map();
  return (key, fn) => {
    const run = (tails.get(key) ?? Promise.resolve()).then(fn);
    const tail = run.then(() => {}, () => {}); // 只用来排队：失败照样交给 run 的等待者
    tails.set(key, tail);
    tail.then(() => { if (tails.get(key) === tail) tails.delete(key); });
    return run;
  };
}

/**
 * @param {{props: object, keyer: object, objectCache: () => object, objectOf: (lib: object, source: string) => string, log: object, enabled?: boolean}} o
 *   objectOf：库源文件在构建目录里的目标文件（与库阶段相同的布局）；enabled：false 时 unit 一律 null（发现照常预处理）。
 */
export function createEarlyLibraries({ props, keyer, objectCache, objectOf, log, enabled = true }) {
  const on = enabled && !earlyBlocked(props, ['sketch.prebuild', 'sketch.postbuild', 'libraries.prebuild']);
  const compiled = new Map(); // 目标文件 → {cmd（P 下的命令）, deps, digests}
  const serial = serializer();
  let cache = null;

  return {
    /** discover 导入库时：这个库源文件的编译单元；不提前编译的为 null */
    unit(lib, source) {
      if (!on || lib.precompiled === 'full') return null;
      return { source, object: objectOf(lib, source), name: lib.name };
    },
    /**
     * discover 的一步预处理改由编译回答：pre = 这一步的发现预处理命令。命令不等价、单元已是最新或缓存里已有时返回 null（照常预处理）；
     * 否则返回编译器的运行结果 {code, stderr, signal, timedOut, spawnError, pch, opened, line}（opened = 成功时 .d 列出的打开过的文件，绝对路径；没有 .d 为 null），
     * 等槽时被取消为 {error}。
     */
    async run(unit, includes, pre, { signal, limit, previous }) {
      const u = { ...unit, includes };
      const cmd = unitCommand(props, u);
      const allOpened = keyer.listsAllOpened ? await keyer.listsAllOpened(cmd) : await listsAllOpened(cmd);
      if (!samePreprocessing(cmd, pre, unit.source) || !allOpened) return null;
      if (previous && await unitUpToDate(props, { ...u, includes: previous })) return null;
      cache ??= objectCache();
      if (await cache.has(cmd, u)) return null;
      return serial(u.object, async () => {
        compiled.delete(u.object);
        await clearUnit(u.object);
        const digests = await responseFileDigests([cmd.line], cmd.cwd);
        let release = null;
        try {
          release = limit ? await limit.acquire(signal, 'library discovery') : null;
        } catch (error) {
          return { error }; // 等槽时被取消（ABORTED）
        }
        let r;
        try {
          log.verbose(cmd.line);
          /* 原样运行最终会用的编译命令，不加任何选项：GCC 的 -grecord-gcc-switches（-g 时缺省开启）把选项写进 DW_AT_producer，
           * 多一个 -H 目标文件就不同。打开过的文件取自 -MD 的 .d（列出全部打开过的文件，含系统头文件） */
          /* 与库阶段的 runCommand 同一条执行路径：cmd.search 在时按缩短的 include 搜索链执行（./search，.d 与目标文件逐字节相同） */
          r = await runSearched(cmd, (argv) => run(argv[0], argv.slice(1), { cwd: cmd.cwd, timeoutMs: COMMAND_TIMEOUT_MS, signal }), { signal });
        } finally {
          release?.();
        }
        const deps = r.code === 0 ? await depsOf(u.object) : null;
        /* 用到了预编译头（.d 里有 .gch）：PCH 里的头文件不在 .d 里，打开过的文件列不全 */
        const pch = Boolean(deps?.some((d) => /\.gch$/i.test(d)));
        if (deps !== null && !pch) {
          await cache.store(cmd, u, deps);
          compiled.set(u.object, { cmd, deps, digests });
        }
        const cwd = cmd.cwd ?? process.cwd();
        return { ...r, pch, opened: deps && deps.map((d) => path.resolve(cwd, d)), line: cmd.line };
      });
    },
    /** compileUnits 的 adopt（库阶段）：发现期间编好的目标文件能否当作最终命令 cmd 的编译结果 */
    adopt: (u, cmd) => adoptable(props, keyer, compiled.get(u.object), u, cmd),
  };
}
