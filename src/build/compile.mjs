/**
 * [INPUT]: 依赖 ./recipe 的 recipeCommand/runCommand/pool/quoteList/responseFileDigests/buildRecipeContext，./search 的 searchScope，core/fsx 的 sha256/writeFileAtomic，./progress 的 NO_UNITS；
 *          opts.cache 为 ./objcache 的全局目标文件缓存，opts.units 为 ./progress 的单元进度。
 * [OUTPUT]: 对外提供 objectPath、unitCommand、unitCommands(units, props)、unitUpToDate(props, unit)、cmdUpToDate(object, cmd)、compileUnits(units, props, opts) → {objects, commands, compiled, restored, shared}、parseDepfile、CPP_SOURCE。
 * [POS]: build 的编译单元层；按语言选配方，增量判定 = 命令指纹（含 @file 内容）+ gcc .d 依赖时间戳，并行执行；构建目录内不是最新的单元先查全局目标文件缓存（restored），
 *        未命中才编译（compiled）并入缓存；同一进程里并行的构建同时缺同一单元时只有一个编译，其余等它入缓存后复制（objcache 的 share，结局 shared，等待期间报 units.wait）；
 *        编译器子进程经 opts.slots（build 传进程唯一的 processJobLimit）限流，等领头者、查缓存、复制时不占槽；Windows 非 ASCII 项目输入输出相对 cwd，响应文件与依赖同基准解析，
 *        GCC 系编译器加 -fdebug-prefix-map=<cwd>=.（cwd 不进调试信息，目标文件与构建目录无关）。
 *        命令带 includeDirs 与 shared（{includes} 为空的渲染）：全局缓存的键不含随项目而变的库目录列表；GCC 系的 -MMD 换成 -MD，.d 列出系统头文件（解析事实要看见全部查找）；GCC 系命令另带 search（./search：执行时拿掉闭包用不到的不可变 include 目录，命令、键与指纹不变；提前编译与库阶段同一条执行路径）。
 *        每个单元的结局（compiled / restored / shared / upToDate）与开始编译的时刻报给 opts.units；单元的短名是 u.name（库阶段给库名），缺省为源文件名。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256, writeFileAtomic } from '../core/fsx.mjs';
import { NO_UNITS } from './progress.mjs';
import { buildRecipeContext, pool, quoteList, recipeCommand, responseFileDigests, runCommand } from './recipe.mjs';
import { searchScope } from './search.mjs';

const RECIPE = { c: 'recipe.c.o.pattern', cpp: 'recipe.cpp.o.pattern', S: 'recipe.S.o.pattern' };

/** GCC 按扩展名当作 C++ 的源文件（-x 之外决定语言的唯一依据，区分大小写） */
export const CPP_SOURCE = /\.(cc|cp|cxx|cpp|CPP|c\+\+|C)$/;

function language(file) {
  const ext = path.extname(file).slice(1);
  if (ext === 'c') return 'c';
  if (ext === 'S' || ext === 's') return 'S';
  return 'cpp';
}

/* GCC 系编译器驱动（avr-gcc、riscv32-esp-elf-g++、clang…）；SDCC 之类不认 GCC 选项 */
const GCC_FAMILY = /(^|[-_/\\])(gcc|g\+\+|c\+\+|cc|clang|clang\+\+)(-\d[\d.]*)?(\.exe)?$/i;

function buildUnitCommand(props, u, ctx) {
  const context = ctx ? ctx.context : buildRecipeContext(props);
  const langKey = RECIPE[language(u.source)];
  const srcFile = context.file(u.source);
  const objFile = context.file(u.object);
  const quotedInc = u.includes.length === 0
    ? ''
    : ctx
      ? ctx.quoteIncludes(u.includes)
      : quoteList(context.relative ? u.includes.map(context.file) : u.includes, '-I');
  const render = (includesStr) => recipeCommand(context.props, langKey, {
    source_file: srcFile, object_file: objFile, includes: includesStr,
  });
  /* {includes} 是本项目导入的全部库目录（Arduino 语义），随项目而变：shared 是同一配方 {includes} 为空的渲染，
   * 全局目标文件缓存以它为键，includeDirs 对结果的影响由条目里的 include 解析事实核对（objcache 的 resolution） */
  const rawRendered = render(quotedInc);
  const isGcc = GCC_FAMILY.test(rawRendered.argv[0]);
  const rendered = isGcc ? fullDepfile(rawRendered) : rawRendered;
  const sharedRaw = quotedInc === '' ? rendered : (isGcc ? fullDepfile(render('')) : render(''));
  /* search：GCC 系编译器执行时按静态闭包缩短 include 搜索链（./search；命令、键与指纹仍是这条命令） */
  const search = isGcc
    ? { search: ctx ? ctx.scopeFor(srcFile) : searchScope(context.props, srcFile) }
    : {};
  const cmd = { ...rendered, ...search, includeDirs: u.includes, shared: pick(sharedRaw) };
  const { cwd } = context.opts;
  if (!cwd) return cmd;
  /* 固定工作目录（recipe 的 RECIPE_CWD）：命令里全是绝对路径，cwd 只进 DW_AT_comp_dir，且与调用方无关，不必映射 */
  if (!context.relative) return { ...cmd, cwd };
  /* Windows 中文构建目录：以构建目录为 cwd 只是绕开工具编码问题的手段，GCC 却会把 cwd 写进 DW_AT_comp_dir，
   * 同一个库在每个构建目录里的目标文件都不同（设备版与仿真版、不同项目无法共用全局目标文件缓存）。
   * 把它映射成 .：只改调试信息里的 cwd（源与输出路径本就相对 cwd），__FILE__ 与烧录镜像不变。
   * 这是 argv 里唯一的非 ASCII 参数：它不是 GCC 要打开的文件，只与 GCC 自己的 getcwd 比较前缀，两者经同一次 ANSI 代码页转换
   * （代码页外的字符两边都是 ?，实测 riscv32-esp-elf-gcc 14.2）；万一对不上只是不映射，目标文件缓存会查出嵌入的 cwd、不共用 */
  if (!isGcc) return { ...cmd, cwd };
  const map = `-fdebug-prefix-map=${cwd}=.`;
  const mapped = (c) => ({ line: `${c.line} "${map}"`, argv: [...c.argv, map] });
  return { ...cmd, ...mapped(cmd), shared: mapped(cmd.shared), cwd };
}

/** 单个编译单元的配方命令（按语言选 c/cpp/S 配方）。 */
export function unitCommand(props, u) {
  return buildUnitCommand(props, u, null);
}

function createUnitCommandBatch(props) {
  const context = buildRecipeContext(props);
  let scopeBase = null;
  const incMemo = new Map();
  return {
    context,
    quoteIncludes(includes) {
      let q = incMemo.get(includes);
      if (q === undefined) {
        q = quoteList(context.relative ? includes.map(context.file) : includes, '-I');
        incMemo.set(includes, q);
      }
      return q;
    },
    scopeFor(srcFile) {
      scopeBase ??= searchScope(context.props, '');
      return { ...scopeBase, source: srcFile };
    },
  };
}

const pick = ({ line, argv }) => ({ line, argv });

/* GCC 的 -MMD 依赖文件不列系统头文件（工具链的 newlib / libstdc++）：系统头文件里的 #include <x> 同样先找 -I 目录，
 * 某个库里同名的 x 会遮蔽它，看不见这些查找就无法判断别的项目的库目录列表会不会改变结果。-MD 列出全部打开过的文件，
 * 目标文件不变（只多写依赖），增量判定也因此覆盖系统头文件 */
function fullDepfile(cmd) {
  if (!cmd.argv.includes('-MMD')) return cmd;
  return { ...cmd, line: cmd.line.replace(/(^|\s)-MMD(?=\s|$)/g, '$1-MD'), argv: cmd.argv.map((a) => (a === '-MMD' ? '-MD' : a)) };
}

/** build/<group>/<相对路径>.o —— 与 Arduino 构建目录布局一致。 */
export function objectPath(buildDir, group, root, source) {
  return path.join(buildDir, group, `${path.relative(root, source)}.o`);
}

const isDepSpace = (c) => (c <= 32 ? (c === 32 || (c >= 9 && c <= 13)) : (c >= 160 && /\s/.test(String.fromCharCode(c))));

/** gcc -MMD 输出（Makefile 语法）→ 依赖文件列表；兼容 `\ ` 转义与 Windows 盘符（无转义空格时走 indexOf 快路径，否则单遍字符扫描）。 */
export function parseDepfile(text) {
  const len = text.length;
  /* 找首个 `:\s`（含 `:\\\r?\n` 续行），跳过 Windows 盘符 `C:\` */
  let sep = -1;
  let i = 0;
  while (i < len) {
    const colon = text.indexOf(':', i);
    if (colon < 0 || colon + 1 >= len) return [];
    const next = text.charCodeAt(colon + 1);
    if (isDepSpace(next)) { sep = colon; break; }
    if (next === 92 && colon + 2 < len) {
      const c2 = text.charCodeAt(colon + 2);
      if (c2 === 10 || (c2 === 13 && colon + 3 < len && text.charCodeAt(colon + 3) === 10)) { sep = colon; break; }
    }
    i = colon + 1;
  }
  if (sep < 0) return [];
  const out = [];
  /* 快路径：绝大多数 GCC .d 不含转义空格 `\ ` 与制表符，按行 + indexOf(' ') 切分（全走 V8 原生 SIMD 扫描） */
  if (text.indexOf('\\ ', sep + 1) < 0 && text.indexOf('\t', sep + 1) < 0
    && text.indexOf('\r', sep + 1) < 0 && text.indexOf('\f', sep + 1) < 0
    && text.indexOf('\v', sep + 1) < 0 && text.indexOf('\u00a0', sep + 1) < 0) {
    let pos = sep + 1;
    while (pos < len) {
      let nl = text.indexOf('\n', pos);
      const hasNl = nl >= 0;
      if (!hasNl) nl = len;
      let end = nl;
      if (hasNl && end > pos && text.charCodeAt(end - 1) === 92) end--;
      let p = pos;
      while (p < end) {
        while (p < end && text.charCodeAt(p) === 32) p++;
        if (p >= end) break;
        const sp = text.indexOf(' ', p);
        const tokEnd = sp >= 0 && sp < end ? sp : end;
        out.push(text.slice(p, tokEnd));
        p = tokEnd + 1;
      }
      pos = nl + 1;
    }
    return out;
  }
  i = sep + 1;
  while (i < len) {
    /* 跳过空白与 `\\\r?\n` 续行 */
    while (i < len) {
      const c = text.charCodeAt(i);
      if (isDepSpace(c)) { i++; continue; }
      if (c === 92 && i + 1 < len) {
        const n = text.charCodeAt(i + 1);
        if (n === 10) { i += 2; continue; }
        if (n === 13 && i + 2 < len && text.charCodeAt(i + 2) === 10) { i += 3; continue; }
      }
      break;
    }
    if (i >= len) break;
    const start = i;
    let hasEscapedSpace = false;
    while (i < len) {
      const c = text.charCodeAt(i);
      if (c > 32) {
        if (c === 92) {
          if (i + 1 < len) {
            const n = text.charCodeAt(i + 1);
            if (n === 10 || (n === 13 && i + 2 < len && text.charCodeAt(i + 2) === 10)) break;
            if (n === 32) { hasEscapedSpace = true; i += 2; continue; }
            if (isDepSpace(n)) { i += 2; continue; }
          }
          i++;
          continue;
        }
        if (c < 160 || !isDepSpace(c)) { i++; continue; }
        break;
      }
      if (c === 32 || (c >= 9 && c <= 13)) break;
      i++;
    }
    const token = text.slice(start, i);
    out.push(hasEscapedSpace ? token.replace(/\\ /g, ' ') : token);
  }
  return out;
}

/* 同一次 compileUnits 共用的依赖 mtime 缓存：已落定的条目直接同步读数值（免 7 万次 path.resolve 与 Promise.all） */
function createStatCache(defaultCwd) {
  const resolved = new Map();
  const pending = new Map();
  return {
    defaultCwd,
    resolved,
    get(d, cwd) {
      const key = cwd === defaultCwd ? d : path.resolve(cwd, d);
      if (resolved.has(key)) return resolved.get(key);
      let p = pending.get(key);
      if (!p) {
        const abs = cwd === defaultCwd ? path.resolve(defaultCwd, d) : key;
        p = fs.stat(abs).then((st) => st.mtimeMs, () => null).then((mtime) => {
          resolved.set(key, mtime);
          pending.delete(key);
          return mtime;
        });
        pending.set(key, p);
      }
      return p;
    },
  };
}

/* statCache：同一次 compileUnits 里各单元共用的依赖时间戳记忆（-MD 的 .d 含数百个共同的 SDK / 工具链头文件，每个只 stat 一次） */
async function upToDate(object, fingerprint, cwd = process.cwd(), statCache = null) {
  const [st, fp, dep] = await Promise.all([
    fs.stat(object).catch(() => null),
    fs.readFile(`${object}.cmd`, 'utf8').catch(() => ''),
    fs.readFile(object.replace(/\.o$/, '.d'), 'utf8').catch(() => null),
  ]);
  if (!st || fp !== fingerprint || dep === null) return false;
  const deps = parseDepfile(dep);
  const objMtime = st.mtimeMs;
  if (!statCache) {
    const depStats = await Promise.all(deps.map((d) => fs.stat(path.resolve(cwd, d)).catch(() => null)));
    for (let i = 0; i < depStats.length; i++) {
      const ds = depStats[i];
      if (!ds || ds.mtimeMs > objMtime) return false;
    }
    return true;
  }
  const sameCwd = cwd === statCache.defaultCwd;
  const { resolved } = statCache;
  let waiting = null;
  for (let i = 0; i < deps.length; i++) {
    const d = deps[i];
    const mtime = sameCwd ? resolved.get(d) : resolved.get(path.resolve(cwd, d));
    if (mtime !== undefined) {
      if (mtime === null || mtime > objMtime) return false;
    } else {
      const p = statCache.get(d, cwd);
      if (typeof p === 'number' || p === null) {
        if (p === null || p > objMtime) return false;
      } else {
        (waiting ??= []).push(p);
      }
    }
  }
  if (!waiting) return true;
  const mtimes = await Promise.all(waiting);
  for (let i = 0; i < mtimes.length; i++) {
    const m = mtimes[i];
    if (m === null || m > objMtime) return false;
  }
  return true;
}

/* 命令指纹：命令文本 + @参数文件内容 + 工作目录（GCC -g 把 cwd 写进目标文件：同一命令换了 cwd，旧目标文件不是这次的产物） */
const fingerprintTail = (digests, cwd) => [...digests.map((d) => d.join('=')), `cwd=${path.resolve(cwd ?? process.cwd())}`].join('\n');
const fingerprintOf = (cmd, digests) => sha256(`${cmd.line}\n${fingerprintTail(digests, cmd.cwd)}`);

/** 单元在构建目录里是否已是给定渲染命令 cmd 的最新产物（命令指纹 + .d 依赖时间戳）；命中时返回命令指纹，否则 null。 */
export async function cmdUpToDate(object, cmd) {
  const fp = fingerprintOf(cmd, await responseFileDigests([cmd.line], cmd.cwd));
  return (await upToDate(object, fp, cmd.cwd)) ? fp : null;
}

/** 单元在构建目录里是否已是这条命令（u.includes 渲染）的最新产物：与 compileUnits 的增量判定相同（命令指纹 + .d 依赖时间戳）。 */
export async function unitUpToDate(props, u) {
  return Boolean(await cmdUpToDate(u.object, unitCommand(props, u)));
}

/**
 * @param {{source: string, object: string, includes: string[], name?: string}[]} units
 *   name：进度事件里的短名（current），缺省为源文件名。
 * @param {import('../arduino/properties.mjs').PropertyMap} props
 * @param {{jobs: number, log: object, signal?: AbortSignal, slots?: ReturnType<typeof import('../core/jobs.mjs').jobLimit>, cache?: ReturnType<typeof import('./objcache.mjs').createObjectCache>, units?: typeof NO_UNITS}} opts
 *   jobs：本次调用同时处理的单元数（顺序与首错即停由 pool 管）；slots：子进程并发上限（跨构建共用），只在编译器运行期间占用。
 *   cache：全局目标文件缓存；构建目录内不是最新的单元先查缓存（命中即复制，不编译），编译后入缓存；同一进程里别的构建正在编同一单元时等它。
 *   units：单元进度（build/progress 的 tracker），每个单元结束时报结局，编译器起跑前报 begin；结束统计（finish）归调用方。
 *   adopt(u, cmd)：构建目录里不是最新的单元先问它（build/early 的提前编译）：返回 .d 依赖清单 = 构建目录里的目标文件就是这条命令本次的编译结果
 *   （同一构建里已用等价命令编过），照编译成功处理（入缓存、写命令指纹、结局 compiled）；也可返回 {deps, outcome}：目标文件是提前编译时等并行构建编完后复制来的，
 *   结局照实报 outcome（shared / restored）；null = 照常查缓存、编译。
 * @returns {{objects: string[], commands: object[], compiled: number, restored: number, shared: number}}
 *   restored：从全局缓存复制、缓存里本来就有的；shared：等同一进程里并行构建编完同一单元后复制的（不计入 restored）。
 */
/** 批量生成多个编译单元的配方命令（共享 recipeContext、searchScope 与 includes 引用缓存）。 */
export function unitCommands(units, props) {
  const batch = createUnitCommandBatch(props);
  return units.map((u) => buildUnitCommand(props, u, batch));
}

export async function compileUnits(units, props, opts) {
  let compiled = 0; let restored = 0; let shared = 0;
  const { cache, units: progress = NO_UNITS } = opts;
  const commands = opts.commands ?? unitCommands(units, props);
  const defaultCwd = commands[0]?.cwd ?? process.cwd();
  const digests = await responseFileDigests(commands.map((c) => c.line), commands[0]?.cwd);
  const fpTail = fingerprintTail(digests, defaultCwd);
  const statCache = createStatCache(defaultCwd);
  const fingerprints = new Array(units.length);
  for (let i = 0; i < units.length; i++) {
    const cmd = commands[i];
    const cmdCwd = cmd.cwd ?? process.cwd();
    fingerprints[i] = cmdCwd === defaultCwd ? sha256(`${cmd.line}\n${fpTail}`) : fingerprintOf(cmd, digests);
  }
  /* 纯磁盘增量判定（stat + 小文件 .cmd/.d）不受编译器子进程数 opts.jobs 串行瓶颈限制，按高 I/O 并发预检后仅将待编译/待恢复单元送入 pool */
  const upToDateFlags = new Array(units.length);
  const checkConcurrency = Math.max(opts.jobs, 32);
  await pool(units.map((u, i) => async () => {
    const cmdCwd = commands[i].cwd ?? process.cwd();
    const ok = opts.isUpToDate?.(u, fingerprints[i]) || await upToDate(u.object, fingerprints[i], cmdCwd, statCache);
    upToDateFlags[i] = ok;
    if (ok) progress.end(u.name ?? path.basename(u.source), 'upToDate');
  }), checkConcurrency);
  const dirty = [];
  for (let i = 0; i < units.length; i++) if (!upToDateFlags[i]) dirty.push(i);
  if (dirty.length) {
    await pool(dirty.map((i) => async () => {
      const u = units[i];
      const fingerprint = fingerprints[i];
      const name = u.name ?? path.basename(u.source);
      await fs.mkdir(path.dirname(u.object), { recursive: true });
      const compile = async () => {
        /* 旧 .d 先删：之后读到的 .d 必然出自这次编译（不产 .d 的配方不入缓存，也不会被旧 .d 判成最新） */
        const depfile = u.object.replace(/\.o$/, '.d');
        await fs.rm(depfile, { force: true });
        progress.begin(name);
        await runCommand(commands[i], { ...opts, label: `compile ${path.basename(u.source)}` });
        const dep = cache ? await fs.readFile(depfile, 'utf8').catch(() => null) : null;
        if (dep !== null) await cache.store(commands[i], u, parseDepfile(dep));
        return 'compiled';
      };
      const taken = opts.adopt ? await opts.adopt(u, commands[i]) : null;
      const adopted = Array.isArray(taken) ? taken : taken?.deps ?? null;
      if (adopted && cache) await cache.store(commands[i], u, adopted);
      /* 有缓存：命中复制（restored）；同一进程里别的构建正在编同一单元时等它入缓存再复制（shared，等待期间报 wait）；否则自己编 */
      const outcome = adopted ? (taken.outcome ?? 'compiled') : cache
        ? await cache.share(commands[i], u, { compile, signal: opts.signal, owner: progress.owner, onWait: (leader) => progress.wait(name, leader) })
        : await compile();
      if (outcome === 'restored') restored++; else if (outcome === 'shared') shared++; else compiled++;
      await writeFileAtomic(`${u.object}.cmd`, fingerprint);
      progress.end(name, outcome);
    }), opts.jobs);
  }
  return { objects: units.map((u) => u.object), commands: commands.map((c, i) => ({ ...c, file: units[i].source })), compiled, restored, shared };
}
