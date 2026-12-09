/**
 * [INPUT]: 依赖 arduino/{context,sketch,libraries,properties}，./{recipe,compile,objcache,discover,early,core,outputs,data,progress}，store/libraries 的版本化库存储，core/{config,fsx,jobs}，native 的 useNativeTools。
 * [OUTPUT]: 对外提供 defaultBuildDir、build(ctx, {sketch, fqbn, buildDir?, outputDir?, clean?, lock?, libraries?, lockedLibraries?, lockedLibraryArchives?, properties?, extraSources?, onDemandSources?, data?, variant?}) → BuildResult（含 tools 闭包；给了 data 时含 data 段与镜像 artifact）。
 *          onDemandSources：按需链接的额外编译单元，归档进 <buildDir>/extras/on-demand.a 放在链接目标的最后，像静态库成员一样只在被（强）引用时链进固件。
 *          variant：'device'（缺省）| 'sim'，只作进度事件的标签（prepareSimulation / simulate 的内部构建传 'sim'），并行的设备版与仿真版据此区分。
 *          properties：与 arduino-cli --build-property 同语义的 key=value 覆盖。
 *          存在 iterb.lock.json 时按锁定版本构建并核对，--lock 重写锁。
 *          构建目录跨进程互斥：从作废 / 建目录到产物列出与导出都持有 <buildDir>.lock（core/fsx 的 withLock），同一 cache/builds/<键> 上并行的另一个构建等这次整次结束。
 *          lockedLibraries（"Name@version"）或同平台 iterb.lock.json 的 libraries：库存储与 sketchbook 里只有锁定的确切版本可见，缺的确切版本按需装进存储；给了 lockedLibraryArchives（spec → {url, checksum, size?, fileName?}）时跳过 5 MB 库索引直接校验下载。
 * [POS]: build 的编排入口；与 Arduino 构建流水线同序：prebuild → sketch → libraries → core → link → objcopy →
 *        bootloader 合并 → size（严格串行，与 Arduino 同语义），所有芯片差异都来自平台配方数据，这里没有任何芯片分支。
 *        sketch 提前编译（./early）：发现里 sketch 链一定下就并行编译 sketch，能证明串行时必然同样失败的编译错误立即报出并停掉发现（根因优先于随之而来的 ABORTED），
 *        成功的目标文件经 compileUnits 的 adopt 由 sketch 阶段采纳；产物、缓存键与诊断与串行流水线相同。
 *        链接戳（link.stamp.json）：命令、目标文件、顶层文件都与上次结束时一致 → 跳过链接之后的整段。
 *        库提前编译（./early 的 createEarlyLibraries，“两遍合一遍”）：库源文件的发现预处理由一次真编译回答（命令等价时），目标文件经 compileUnits 的 adopt 由库阶段采纳，
 *        库源文件只做一遍头文件查找，编译与发现重叠；证明不成立的单元照常在库阶段编译。
 *        sketch / 库 / core 各编译阶段共用全局目标文件缓存（<cache>/objects，按平台/工具身份隔离），结果 compiled.restored 记各阶段从缓存复制（本来就在缓存里）的单元数，
 *        compiled.shared 记等同一进程里并行构建编完同一单元后复制的单元数（含提前编译时等来的 sketch 单元）。
 *        构建期间持有 <buildDir>.lock（store/gc 的 buildDirLock）：同时也是容量淘汰与 gc 的互斥，缺省位置 cache/builds/<键> 在构建期间不被移走。
 *        编译了单元时按容量上限淘汰全局缓存（store/gc 的 trimCaches：目标文件、发现缓存与缺省位置的构建目录），带上本构建缓存写入结束的时刻：并行构建正在做、且在那之后才开始扫描的淘汰直接共用。
 *        全部配方子进程（编译、发现阶段预处理、归档、链接、产物转换、钩子）共用进程唯一的并发上限 processJobLimit(jobs)：同一进程里并行的构建合计不超过 jobs；
 *        jobs 是 ITERB_JOBS / config.json 的 jobs，没给时在构建开始按 min(逻辑核数, 空闲内存 / 编译器峰值) 定（core/jobs 的 buildJobs）。
 *        Windows 编译/链接/产物转换/钩子共用 buildRecipeContext，避免工具误解码非 ASCII 构建目录；原始属性仍供产物收集与缓存身份使用。
 *        构建身份包含已解析的工具目录，工具路径变化后不采用旧设备构建（路径可能进入 SDK 的 __FILE__ / 调试信息）。
 *        进度（./progress）：进入 discover → sketch → libraries → core → link → image → done 各阶段时发 phase 事件（链接戳命中时没有 link / image），
 *        发现一结束就进入 sketch（还没编完的提前编译算 sketch 阶段的时间，不记在 discover 里；分段计时 timings 同此），
 *        sketch / libraries / core（缓存未命中时）三个编译阶段发节流的 units 事件并以最终计数收尾；发现阶段发逐文件的 discovery 事件（发现成功时以最终计数收尾）；
 *        事件只带 variant、sketch 名与 fqbn，不带路径。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { dirs, sketchbookLibraryRoots } from '../core/config.mjs';
import { installLibrary, libraryIndexVersion, parseLibraryPins, sameLibraryName, storeLibraries, storeView } from '../store/libraries.mjs';
import { anySignal, withSignal } from '../core/abort.mjs';
import { buildJobs, processJobLimit } from '../core/jobs.mjs';
import { fail, EXIT } from '../core/errors.mjs';
import { exists, readJson, rmrf, sha256, sha256File, touch, withLock, writeFileAtomic, writeJsonCompactAtomic } from '../core/fsx.mjs';
import { ensureReferencedTools, resolveBoard } from '../arduino/context.mjs';
import { createResolver, libraryRoots, scanLibraries } from '../arduino/libraries.mjs';
import { parseFqbn } from '../arduino/platform.mjs';
import { recipeKeys } from '../arduino/properties.mjs';
import { loadSketch, pruneSketchDir, sketchSourcesDigest, stageSketch } from '../arduino/sketch.mjs';
import { compileUnits, objectPath } from './compile.mjs';
import { archive, buildCore } from './core.mjs';
import { commandKeyer, createObjectCache } from './objcache.mjs';
import { checkLock, lockedVersion, readLock, writeLock } from './lock.mjs';
import { dataSpec, makeDataImage, prepareData } from './data.mjs';
import { discoverLibraries } from './discover.mjs';
import { createEarlyLibraries, createEarlySketch } from './early.mjs';
import { listArtifacts, measureSize, mergeBootloader, writeCompileCommands } from './outputs.mjs';
import { buildProgress } from './progress.mjs';
import { buildRecipeContext, quoteList, RECIPE_CWD, recipeCommand, recipeCwd, runCommand, runHooks } from './recipe.mjs';
import { useNativeTools } from '../native/index.mjs';
import { buildDirLock, shouldTrimAfterBuild, trimCaches } from '../store/gc.mjs';

const BUILD_VARIANTS = new Set(['device', 'sim']);

/* ------------------------------------------------------------------ *
 *  构建身份（iterb-build-identity/1）：决定固件字节的全部输入，不含构建目录与 sketch 所在位置。
 *   sketch：主文件名 + sketch 源文件内容摘要（sketchSourcesDigest，含 sketch 里的 libraries/ 与 src/；构建目录在 sketch 内时不计）；
 *   recipe：板卡完整 FQBN、平台 id@version 与目录（含核心平台）、工具闭包及实际目录、属性覆盖、额外源文件与按需链接的额外源文件（路径 + 内容）；
 *   libraries：可见库候选按序（平台与库存储的版本目录发布后不可变，记 名称@版本 + 目录；sketch 内的记相对路径，内容已在 sketch 摘要里；
 *              其余可变目录——--library 根、sketchbook——另记库目录下每个文件的 相对路径:大小:修改时间）与库锁；
 *   data：数据分区规格（目录在 sketch 内记相对路径）+ 数据目录内容摘要；不进 firmware 摘要：镜像在固件之后单独生成，不影响固件。
 *  firmware 摘要相同的两次构建，固件只可能在调试信息与 __FILE__ 里的 sketch / 构建目录路径上不同（loadSketch 的说明）。
 *  build() 在构建开始时（暂存 sketch 之前）记下身份；buildIdentity() 不构建、不写构建目录，算出同一请求此刻的身份。
 * ------------------------------------------------------------------ */
export const BUILD_IDENTITY_SCHEMA = 'iterb-build-identity/1';

const within = (root, p) => {
  const rel = path.relative(root, p);
  return !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : null;
};

async function treeEntries(dir, line) {
  const walk = async (d) => {
    const entries = (await fs.readdir(d, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const parts = await Promise.all(entries.map((e) => {
      const p = path.join(d, e.name);
      if (e.isDirectory()) return walk(p);
      if (e.isFile()) return line(p, path.relative(dir, p).split(path.sep).join('/')).then((v) => [v]);
      return [];
    }));
    return parts.flat();
  };
  return walk(dir);
}

const statLine = async (p, rel) => { const st = await fs.stat(p); return `${rel}:${st.size}:${st.mtimeMs}`; };
const contentLine = async (p, rel) => `${rel}:${await sha256File(p)}`;

const sourceLines = (files) => Promise.all((files ?? []).map(async (p) => `${path.resolve(p)}:${await sha256File(p)}`));

async function identityOf({ sketch, sources, board, properties, extraSources, onDemandSources, libs, pins, spec }) {
  const immutable = [board.platform.dir, board.corePlatform.dir];
  const libraryLine = async (lib) => {
    const id = `${lib.name}@${lib.version}`;
    const local = within(sketch.dir, lib.dir);
    if (local !== null) return `${id} sketch:${local}`;
    if (lib.root.store || immutable.some((d) => within(d, lib.dir) !== null)) return `${id} ${lib.dir}`;
    return `${id} ${lib.dir} ${sha256((await treeEntries(lib.dir, statLine)).join('\n'))}`;
  };
  const [extraLines, onDemandLines, candidates, dataContent] = await Promise.all([
    sourceLines(extraSources),
    onDemandSources?.length ? sourceLines(onDemandSources) : null,
    Promise.all(libs.map(libraryLine)),
    spec ? treeEntries(spec.dir, contentLine) : null,
  ]);
  const parts = {
    sketch: sha256(JSON.stringify({ name: sketch.name, mainFile: sketch.mainFile, sources })),
    recipe: sha256(JSON.stringify({
      fqbn: board.fqbn, platform: `${board.platform.id}@${board.platform.version}`, dirs: immutable,
      tools: board.tools.map((t) => [`${t.packager}:${t.name}@${t.version}`, t.dir]), properties,
      extraSources: extraLines,
      /* 只在有时才进身份：没有按需单元的构建（设备构建、其余仿真变体）身份与以前相同 */
      ...(onDemandLines ? { onDemandSources: onDemandLines } : {}),
    })),
    libraries: sha256(JSON.stringify({ candidates, pins: pins?.map((p) => `${p.name}@${p.version}`) ?? null })),
  };
  const data = spec ? sha256(JSON.stringify({
    filesystem: spec.filesystem, partition: spec.partition, dir: within(sketch.dir, spec.dir) ?? spec.dir,
    content: dataContent,
  })) : null;
  return { schema: BUILD_IDENTITY_SCHEMA, firmware: sha256([parts.sketch, parts.recipe, parts.libraries].join('\n')), parts, data };
}

/* build() 与 buildIdentity() 共用的输入解析：sketch（真实路径）与源文件摘要、锁、构建目录、板卡（属性覆盖已应用、配方引用的工具已就位）、数据规格、库锁 */
async function resolveInputs(ctx, req) {
  const sketch = await loadSketch(req.sketch);
  const lock = req.lock ? null : await readLock(sketch.dir);
  const properties = req.properties ?? [];
  const buildDir = path.resolve(req.buildDir ?? defaultBuildDir(ctx.env, sketch.dir, req.fqbn, properties));
  const [sources, board] = await Promise.all([
    sketchSourcesDigest(sketch.dir, [buildDir]),
    resolveBoard(ctx, req.fqbn, { sketch, buildPath: buildDir, version: req.platformVersion ?? lockedVersion(lock, req.fqbn) }),
  ]);
  applyProperties(board.props, properties);
  board.overrides = properties;
  const recipes = board.props.keys().filter((k) => k.startsWith('recipe.'));
  const installed = await ensureReferencedTools(ctx, board, recipes);
  const spec = dataSpec(req.data, sketch.dir);
  // 本地旧式库可无 library.properties/version：仍按原有结果核对，不把空版本当成可安装的全局 pin。
  const lockPins = lockedVersion(lock, req.fqbn) !== undefined ? lock.libraries?.filter((l) => l.version) ?? null : null;
  const pins = parseLibraryPins(req.lockedLibraries ?? lockPins);
  return { sketch, sources, lock, properties, buildDir, board, recipes, installed, spec, pins };
}

/**
 * 不构建：同一请求（与 build 同形，variant 无关）此刻的构建身份。会按需安装配方引用的工具与锁定的库（与 build 相同），不写构建目录。
 * @returns {Promise<{schema: string, firmware: string, parts: {sketch: string, recipe: string, libraries: string}, data: string|null}>}
 */
export async function buildIdentity(ctx, req) {
  ctx = withSignal(ctx, req.signal);
  parseFqbn(req.fqbn);
  const inputs = await resolveInputs(ctx, req);
  const libs = await libraryCandidates(ctx, inputs.board, inputs.sketch, req, inputs.pins);
  return identityOf({ ...inputs, extraSources: req.extraSources, onDemandSources: req.onDemandSources, libs });
}

/** 等同一构建目录上另一个构建的上限：远长于一次冷构建（ESP32 冷构建几分钟）；持有者进程消失时锁立即回收，不必等到这里 */
const BUILD_LOCK_WAIT_MS = 60 * 60_000;

export function defaultBuildDir(env, sketchDir, fqbn, properties = []) {
  return path.join(dirs(env).cache, 'builds', sha256(`${sketchDir}\n${fqbn}\n${properties.join('\n')}`).slice(0, 16));
}

/* 与 arduino-cli --build-property 同语义：key=value 覆盖板卡/平台属性（如仿真变体的 build.boot=dio） */
function applyProperties(props, list) {
  for (const kv of list) {
    const eq = kv.indexOf('=');
    if (eq <= 0) throw fail('USAGE', `invalid build property "${kv}" (expected key=value)`, { exit: EXIT.USAGE });
    props.set(kv.slice(0, eq).trim(), kv.slice(eq + 1));
  }
}

/* 构建选项变了（板卡/平台/工具）→ 整个构建目录作废，避免新旧目标混链；无变化时跳过重复原子写盘 */
async function prepareBuildDir(buildDir, board, clean) {
  const options = { fqbn: board.fqbn, platform: `${board.platform.id}@${board.platform.version}`, dir: board.platform.dir,
    tools: board.tools.map((t) => `${t.packager}:${t.name}@${t.version}`), properties: board.overrides ?? [] };
  const file = path.join(buildDir, 'build.options.json');
  const nextText = `${JSON.stringify(options, null, 2)}\n`;
  if (!clean) {
    const oldText = await fs.readFile(file, 'utf8').catch(() => null);
    if (oldText === nextText) return;
    const old = oldText !== null ? (() => { try { return JSON.parse(oldText); } catch { return null; } })() : null;
    if (JSON.stringify(old) !== JSON.stringify(options)) await rmrf(buildDir);
  } else {
    await rmrf(buildDir);
  }
  await fs.mkdir(buildDir, { recursive: true });
  await writeFileAtomic(file, nextText);
}

function findLockedArchive(archives, pin) {
  if (!archives || typeof archives !== 'object') return undefined;
  const norm = libraryIndexVersion(pin.version);
  const direct = archives instanceof Map
    ? (archives.get(`${pin.name}@${pin.version}`) ?? archives.get(`${pin.name}@${norm}`))
    : (archives[`${pin.name}@${pin.version}`] ?? archives[`${pin.name}@${norm}`]);
  if (direct) return direct;
  const entries = archives instanceof Map ? archives.entries() : Object.entries(archives);
  for (const [k, v] of entries) {
    const at = String(k).lastIndexOf('@');
    if (at <= 0) continue;
    if (sameLibraryName(k.slice(0, at), pin.name) && libraryIndexVersion(k.slice(at + 1)) === norm) return v;
  }
  return undefined;
}

/* ------------------------------------------------------------------ *
 *  库候选。项目自己的库根（--library 目录、<sketch>/libraries）与平台库照常扫描；全局视图 = 版本化库存储 + Arduino sketchbook：
 *  - 没有锁：存储里每个库名的最高版本 + sketchbook 全部（与以前“装了什么用什么”一致，只是同名多版本时取最高）；
 *  - 有锁：全局视图里只留锁定的 名称+版本（存储按版本目录、sketchbook 按 library.properties 版本，都按索引规范形比较），
 *    任何根里与锁同名、版本不同的库都不可见（一次构建里同一个库只有一个版本），没锁的全局库不可见；
 *    锁里有、哪里都找不到的确切版本按需装进存储（不带依赖：锁本身就是闭包；有 lockedLibraryArchives 则直连校验归档跳过库索引），装完重新解析。
 * ------------------------------------------------------------------ */
async function libraryCandidates(ctx, board, sketch, req, pins, installed = false) {
  /* --library 目录按调用方的 cwd 解析成绝对路径：配方在固定工作目录里执行（recipe 的 RECIPE_CWD），相对写法不能留到命令里 */
  const local = [...(req.libraries ?? []).map((d) => path.resolve(d)), path.join(sketch.dir, 'libraries')];
  const book = ctx.cfg.reuseArduino ? sketchbookLibraryRoots(ctx.env).map((dir) => ({ dir, global: true })) : [];
  const view = storeView(await storeLibraries(ctx), pins);
  const store = { entries: view.libraries.map((e) => ({ dir: e.dir, folder: e.folder })), global: true, store: true };
  const libs = await scanLibraries(libraryRoots(board, [...local, store, ...book]));
  if (!pins) return libs;
  const named = (lib) => pins.filter((p) => sameLibraryName(lib.name, p.name) || sameLibraryName(lib.dirName, p.name));
  const exact = (lib, p) => libraryIndexVersion(lib.version) === libraryIndexVersion(p.version);
  const fromStore = new Set(pins.filter((p) => !view.missing.includes(p)));
  const taken = new Set();
  const visible = libs.filter((lib) => {
    if (lib.root.store) return true;
    const ps = named(lib);
    if (!ps.length) return !lib.root.global;
    const p = ps.find((x) => exact(lib, x));
    if (!p || fromStore.has(p) || (lib.root.global && taken.has(p))) return false;
    if (lib.root.global) taken.add(p);
    return true;
  });
  const unmet = view.missing.filter((p) => !visible.some((lib) => named(lib).includes(p) && exact(lib, p)));
  if (!unmet.length) return visible;
  if (installed) {
    throw fail('LIBRARY_LOCK_UNRESOLVED', `locked libraries not resolvable after install: ${unmet.map((p) => `${p.name}@${p.version}`).join(', ')}`, {
      exit: EXIT.ENV, details: { unmet }, fix: 'check the locked names and versions against: iterb lib list',
    });
  }
  for (const p of unmet) {
    await installLibrary(ctx, `${p.name}@${p.version}`, new Set(), {
      dependencies: false,
      archive: findLockedArchive(req.lockedLibraryArchives, p),
    });
  }
  return libraryCandidates(ctx, board, sketch, req, pins, true);
}

function precompiledFlags(props, lib) {
  if (!['true', 'full'].includes(lib.precompiled)) return '';
  const dir = path.join(lib.srcDir, props.resolve('build.mcu'));
  return `"-L${dir}" ${lib.ldflags}`;
}

/* 库源文件的目标文件：<buildDir>/libraries/<库目录名>/<相对库根的路径>.o（库阶段与发现期间的提前编译共用） */
const libraryObject = (buildDir, lib, source) => objectPath(buildDir, path.join('libraries', lib.dirName), lib.recursive ? lib.srcDir : lib.dir, source);

/* 全部库的编译单元进同一个并行池（库与库之间没有顺序依赖），对象顺序保持“导入顺序 + 库内路径序”；进度里的短名是库名。
 * adopt：发现期间已用当时的 include 集编好的单元（./early 的 createEarlyLibraries）经证明后直接采纳 */
async function compileLibraries(board, libraries, includes, buildDir, opts, progress) {
  const ldflags = libraries.map((lib) => precompiledFlags(board.props, lib)).filter(Boolean);
  const units = libraries.filter((lib) => lib.precompiled !== 'full').flatMap((lib) =>
    lib.sources.map((source) => ({ source, includes, name: lib.name, object: libraryObject(buildDir, lib, source) })));
  const tracker = progress.units('libraries', units.length);
  const r = await compileUnits(units, board.props, { ...opts, units: tracker });
  tracker.finish();
  return { objects: r.objects, commands: r.commands, compiled: r.compiled, restored: r.restored, shared: r.shared, ldflags: ldflags.join(' ') };
}

/* archives：按需链接单元的归档，排在全部目标文件（含 variant 目标）之后：不在 --start-group 里的配方也能让前面的引用取到成员 */
async function link(board, objects, core, ldflags, opts, archives = []) {
  const { props } = board;
  if (ldflags) props.set('compiler.libraries.ldflags', `${props.get('compiler.libraries.ldflags') ?? ''} ${ldflags}`.trim());
  else if (!props.has('compiler.libraries.ldflags')) props.set('compiler.libraries.ldflags', '');
  await runHooks(props, 'linking.prelink', opts);
  const context = buildRecipeContext(props, opts);
  await runCommand(recipeCommand(context.props, 'recipe.c.combine.pattern', {
    object_files: quoteList([...objects, ...core.variantObjects, ...archives].map(context.file)),
    archive_file: path.relative(props.get('build.path'), core.archive), archive_file_path: context.file(core.archive),
  }), { ...context.opts, label: 'link' });
  await runHooks(props, 'linking.postlink', opts);
}

/* ------------------------------------------------------------------ *
 *  按需链接的额外编译单元（onDemandSources）：用平台的 recipe.ar.pattern 归档进 <buildDir>/extras/on-demand.a。
 *  归档成员只在有未定义的（强）引用时才被链接器取出，弱引用不取——与设备构建里平台预编译库的成员同一条规则。
 *  仿真替身接管某个驱动时，把接管入口放在这里，“这个驱动在不在固件里”就与设备构建一致（esp/firmware 的 esp32_shim_i2s.cpp）。
 *  成员目标文件（路径、大小、修改时间）没变就不重新归档：归档的修改时间进链接戳，每次重归档会让无改动的重编也重新链接。
 * ------------------------------------------------------------------ */
async function onDemandArchive(props, buildDir, objects, opts) {
  if (!objects.length) return null;
  const file = path.join(buildDir, 'extras', 'on-demand.a');
  const stamp = `${file}.json`;
  const [members, fileExists, oldStamp] = await Promise.all([
    Promise.all(objects.map(async (o) => { const st = await fs.stat(o); return `${o}:${st.size}:${st.mtimeMs}`; })),
    exists(file),
    readJson(stamp, null),
  ]);
  if (fileExists && JSON.stringify(oldStamp) === JSON.stringify(members)) return file;
  await archive(props, file, objects, opts, 'archive on-demand units');
  await writeJsonCompactAtomic(stamp, members);
  return file;
}

/* objcopy 配方按字典序串行：后一个可能消费前一个的输出（如 Zephyr 的 .elf-zsk.bin）；size 也可能读它，故在其后 */
async function objcopy(props, opts) {
  await runHooks(props, 'objcopy.preobjcopy', opts);
  const context = buildRecipeContext(props, opts);
  for (const key of recipeKeys(props, 'recipe.objcopy.')) await runCommand(recipeCommand(context.props, key), { ...context.opts, label: key });
  await runHooks(props, 'objcopy.postobjcopy', opts);
  return mergeBootloader(props);
}

/* ------------------------------------------------------------------ *
 *  链接戳：链接之后的一切（link → objcopy → size → postbuild）只取决于全部配方命令、目标文件与
 *  构建目录顶层文件（prebuild 生成的 partitions.csv/bootloader 与上次产物）。三者与上次构建结束时一致
 *  → 产物必然不变，整段跳过；任何一个变了（含删掉产物）就照常执行。
 *  预检时先核对 objectsKey（配方 + 目标文件 stat）与顶层文件名清单，不匹配则直接短路跳过旧产物哈希；
 *  对 stat 未变且已落定（>1s）的顶层文件复用上次 stamp 中的 sha256，并将本次产物摘要直传 listArtifacts 免二次哈希。
 * ------------------------------------------------------------------ */
const STAMP = 'link.stamp.json';
const OWN = new Set([STAMP, 'build.options.json', 'includes.cache.json', 'compile_commands.json']);
const FILE_SETTLE_MS = 1000;

async function snapshotTopFiles(buildDir, top, prevFiles, now) {
  const stats = await Promise.all(top.map((n) => fs.stat(path.join(buildDir, n))));
  const files = Object.create(null);
  for (let i = 0; i < top.length; i++) files[top[i]] = null;
  const hashes = await Promise.all(top.map(async (n, i) => {
    const st = stats[i];
    const fstamp = `${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
    const prev = prevFiles?.[n];
    const settled = Math.max(st.mtimeMs, st.ctimeMs) < now - FILE_SETTLE_MS;
    const digest = prev && settled && prev.stamp === fstamp ? prev.sha256 : await sha256File(path.join(buildDir, n), st);
    files[n] = { stamp: fstamp, sha256: digest, size: st.size };
    return `${n}:${digest}`;
  }));
  return { files, hashes };
}

async function computeLinkState(buildDir, recipeText, objects, prevStamp = null, { checkOnly = false } = {}) {
  let linkedBytes = 0;
  const [stats, top] = await Promise.all([
    Promise.all(objects.map(async (f) => {
      const st = await fs.stat(f).catch(() => null);
      if (st) linkedBytes += st.size;
      return `${f}:${st?.mtimeMs}:${st?.size}`;
    })),
    fs.readdir(buildDir, { withFileTypes: true }).then((entries) => entries.filter((d) => d.isFile() && !OWN.has(d.name)).map((d) => d.name).sort()),
  ]);
  const objectsKey = sha256([recipeText, ...stats].join('\n'));
  if (checkOnly) {
    if (!prevStamp) return { upToDate: false, key: null, objectsKey, files: null, linkedBytes };
    if (prevStamp.objectsKey !== undefined) {
      if (prevStamp.objectsKey !== objectsKey) return { upToDate: false, key: null, objectsKey, files: null, linkedBytes };
      const prevFiles = prevStamp.files;
      if (prevFiles) {
        const prevNames = Object.keys(prevFiles);
        if (prevNames.length !== top.length) return { upToDate: false, key: null, objectsKey, files: null, linkedBytes };
        for (let i = 0; i < top.length; i++) if (!Object.hasOwn(prevFiles, top[i])) return { upToDate: false, key: null, objectsKey, files: null, linkedBytes };
      }
    }
  }
  const { files, hashes } = await snapshotTopFiles(buildDir, top, prevStamp?.files ?? null, Date.now());
  const key = sha256([recipeText, ...stats, ...hashes].join('\n'));
  return { upToDate: Boolean(prevStamp) && prevStamp.key === key, key, objectsKey, files, linkedBytes };
}

/**
 * @param {{env, cfg, log}} ctx
 * @param {{sketch: string, fqbn: string, platformVersion?: string, buildDir?: string, outputDir?: string, clean?: boolean, lock?: boolean, libraries?: string[], lockedLibraries?: Array<string|{name: string, version: string}>, lockedLibraryArchives?: Record<string, {url: string, checksum: string, size?: number|string, fileName?: string}>, properties?: string[], extraSources?: string[], onDemandSources?: string[], data?: true|{dir?: string, filesystem?: string, partition?: string}, signal?: AbortSignal}} req
 *   platformVersion：显式钉平台版本（缺则按需安装该版本），优先于 iterb.lock；不给则锁文件 → 已装最高 → 索引最新。
 *   lockedLibraries：库的确切版本集（["Name@version"]，与 iterb lib install 同写法；也接受 {name, version}），优先于 iterb.lock 的 libraries；见 libraryCandidates。
 *   lockedLibraryArchives：可选的已校验归档映射（"Name@version" → {url, checksum, size?, fileName?}），按需安装缺失锁库时直接走校验下载、跳过 5 MB 库索引。
 *   extraSources：额外的独立编译单元（绝对路径），与 sketch 同一组 include 编译并一起链接（仿真变体的固件替身）；链接时排在 sketch 的目标文件之前，sketch 与库的数据保持设备构建里的相邻关系。
 *   onDemandSources：按需链接的额外编译单元（绝对路径），同样编译，但归档进 <buildDir>/extras/on-demand.a、排在全部目标文件之后链接，只在被（强）引用时链进固件（onDemandArchive）。
 *   data：true（<sketch>/data，LittleFS）或 {dir, filesystem: 'littlefs'|'spiffs', partition?}：额外产出文件系统镜像 artifact 与结果的 data 段（build/data.mjs）。
 *   variant：'device'（缺省）| 'sim'：进度事件（phase / units）的标签，不影响构建本身。
 */
export async function build(ctx, req) {
  ctx = withSignal(ctx, req.signal); // 取消贯穿到按需安装的下载、解包与等锁
  const t0 = performance.now();
  const variant = req.variant ?? 'device';
  if (!BUILD_VARIANTS.has(variant)) throw fail('USAGE', `invalid build variant "${variant}" (expected device or sim)`, { exit: EXIT.USAGE });
  parseFqbn(req.fqbn);
  const inputs = await resolveInputs(ctx, req);
  return buildResolved(ctx, req, inputs, variant, t0);
}

async function buildResolved(ctx, req, inputs, variant, t0) {
  const timings = {};
  const lap = (name, since) => { timings[name] = Math.round(performance.now() - since); return performance.now(); };
  const { log } = ctx;
  const { sketch, lock, buildDir, board, recipes, installed, spec, pins } = inputs;
  /* data/ → 文件系统镜像：编译前就校验板卡支持、工具与源目录，镜像在分区表产出之后生成 */
  const data = spec ? await prepareData(ctx, board, spec) : null;
  const recipeText = recipes.map((k) => board.props.resolve(k)).join('\n');
  const usedTools = board.tools.filter((x) => x.dir && recipeText.includes(x.dir)).map((x) => `${x.packager}:${x.name}@${x.version}`);
  /* 同一构建目录（同一 cache/builds/<键>：同一 sketch 目录、FQBN 与构建属性）同一时刻只给一个构建用，跨进程：从作废 / 建目录到产物列出与导出整段在锁里。
   * 没有锁时并行的两个进程（两个 test:sim、两个 agent）会互相清空目录、同时写同一批 .o / ELF / HEX：ENOENT、截断的 ELF、link / objcopy / size 失败、core.a EBUSY。
   * 后来的等前一个整次结束，再按 build.options.json 与链接戳照常判断（多半直接复用） */
  /* 这把锁也是容量淘汰与 gc 的互斥（store/gc 的 buildDirLock）：持有期间目录不会被移走；开始与结束各 touch 一次，修改时间 = 最近使用 */
  return withLock(buildDirLock(buildDir), async () => {
    await prepareBuildDir(buildDir, board, req.clean);
    /* 全部配方在固定工作目录里执行：调用方的 cwd 不进目标文件与 ELF（GCC -g 的 DW_AT_comp_dir），全局缓存跨工作树、跨宿主进程命中 */
    const [, cwd] = await Promise.all([touch(buildDir), recipeCwd(dirs(ctx.env).cache)]);
    board.props.set(RECIPE_CWD, cwd);
    await useNativeTools(ctx, board.props); // 配方里的 esptool 换成进程内实现的替身（recipeText/工具闭包已按真工具记录）
    let t = lap('resolve', t0);
    /* jobs：显式的 ITERB_JOBS / config.json 优先，否则这时读一次空闲内存（core/jobs 的 buildJobs：min(核数, 空闲内存 / 编译器峰值)，至少 1）；
     * slots：进程唯一的子进程并发上限，同一进程里并行的构建（设备版与仿真版）共用，子进程总数不超过 jobs（尺寸取第一个构建的 jobs） */
    const jobs = buildJobs(ctx.cfg.jobs);
    const opts = { jobs, slots: processJobLimit(jobs), log, signal: req.signal };
    log.step(`build ${sketch.name} for ${board.fqbn} (${board.platform.id}@${board.platform.version})`);
    const progress = buildProgress(log, { variant, sketch: sketch.name, fqbn: board.fqbn });
    progress.phase('discover', 'prebuild hooks and library discovery');
    await pruneSketchDir(sketch, path.join(buildDir, 'sketch'));
    await runHooks(board.props, 'prebuild', opts);
    t = lap('prebuild', t);
    const [staged, libs] = await Promise.all([
      stageSketch(sketch, path.join(buildDir, 'sketch')),
      libraryCandidates(ctx, board, sketch, req, pins),
    ]);
    const identity = await identityOf({ ...inputs, extraSources: req.extraSources, onDemandSources: req.onDemandSources, libs });
    /* 全局缓存（目标文件、依赖发现）的作用域：键里的构建目录、sketch 目录换占位符；平台、工具与库存储的版本目录发布后不可变（路径即身份） */
    const cacheScope = {
      buildDir, sketchDir: sketch.dir,
      sketchForms: [sketch.dir, buildRecipeContext(board.props).file(sketch.dir)],
      /* 平台与工具版本；工具路径不入身份（没被配方引用的工具可能尚未定位），用到的工具路径本就在命令里 */
      identity: [`${board.platform.id}@${board.platform.version}`, board.platform.dir, ...board.tools.map((x) => `${x.packager}:${x.name}@${x.version}`)].join('\n'),
      immutableRoots: [board.platform.dir, ...board.tools.map((x) => x.dir), ...libs.filter((l) => l.root.store).map((l) => l.dir)],
    };
    /* 全局目标文件缓存：跨阶段共享不可变路径与响应文件记忆，每阶段保持独立 since 基准 */
    const keyer = commandKeyer(cacheScope);
    const objectCache = () => createObjectCache({ root: path.join(dirs(ctx.env).cache, 'objects'), ...cacheScope, shared: keyer._shared });
    const base = [board.props.get('build.core.path'), board.props.get('build.variant.path')].filter(Boolean);
    const sketchObject = (source) => objectPath(buildDir, 'sketch', path.join(buildDir, 'sketch'), source);
    /* sketch 提前编译（./early）：sketch 链一定下就与剩余的库源文件发现并行编译 sketch；它证明了串行时必然同样失败的错误立即停掉发现、以它失败 */
    const discovery = new AbortController();
    const early = createEarlySketch({ props: board.props, units: staged.sources.map((source) => ({ source, object: sketchObject(source) })), libs, keyer, objectCache,
      opts, onFailure: (e) => discovery.abort(e), owner: variant });
    /* 两遍合一遍（./early 的 createEarlyLibraries）：库源文件的发现预处理就是它的真编译，库阶段采纳目标文件；全部在发现之内结束（discover 返回前全部了结） */
    const earlyLibraries = createEarlyLibraries({ props: board.props, keyer, objectCache, objectOf: (lib, source) => libraryObject(buildDir, lib, source), log });
    const discoveryProgress = progress.discovery();
    const discovered = await discoverLibraries({ props: board.props, sources: staged.sources, baseIncludes: base,
      resolver: createResolver(libs, board.id.arch), buildDir, log, jobs: opts.jobs, slots: opts.slots, signal: anySignal([req.signal, discovery.signal]),
      keyer, cacheRoot: path.join(dirs(ctx.env).cache, 'discovery'), onSketch: early.start, compiler: earlyLibraries, progress: discoveryProgress })
      .then((r) => ({ r }), (error) => ({ error }));
    if (discovered.error) early.cancel(); // 发现失败或被取消：提前编译一并停下
    else {
      discoveryProgress.finish();
      /* 发现到此结束；还没编完的提前编译就是 sketch 阶段的编译，从这里起算 sketch（不把它记在 discover 里） */
      t = lap('discover', t);
      progress.phase('sketch');
    }
    await early.settled();
    /* 根因优先：发现是因 sketch 的编译错误被停下的，报那个错误 */
    if (early.failure) throw early.failure;
    if (discovered.error) throw discovered.error;
    const found = discovered.r;
    await runHooks(board.props, 'sketch.prebuild', opts);
    const extras = (req.extraSources ?? []).map((source) => ({ source, includes: found.includes, object: objectPath(buildDir, 'extras', path.dirname(source), source) }));
    /* 额外编译单元排在 sketch 之前（链接顺序即此顺序）：数据段按链接顺序排布，夹在 sketch 与库之间的话，sketch / 库里越界一格的读写碰到的是额外单元的变量，
     * 而设备构建里那是 sketch 或库自己的变量（ESP32Servo 3.2.1 的 timerCount[-1] 曾读到固件替身的互斥量指针，attach 空转约 10 亿次，设备构建没有这个现象）。
     * 排在最前，sketch → 库 → core 之间的先后与相邻关系和设备构建相同 */
    const onDemand = (req.onDemandSources ?? []).map((source) => ({ source, includes: found.includes, object: objectPath(buildDir, 'extras', path.dirname(source), source) }));
    const sketchUnits = [...extras, ...staged.sources.map((source) => ({ source, includes: found.includes, object: sketchObject(source) })), ...onDemand];
    const sketchTracker = progress.units('sketch', sketchUnits.length);
    const sk = await compileUnits(sketchUnits, board.props, { ...opts, cache: objectCache(), units: sketchTracker, adopt: early.adopt, isUpToDate: early.isUpToDate });
    sketchTracker.finish();
    const direct = sk.objects.slice(0, sk.objects.length - onDemand.length);
    const onDemandFile = await onDemandArchive(board.props, buildDir, sk.objects.slice(direct.length), opts);
    const archives = onDemandFile ? [onDemandFile] : [];
    await runHooks(board.props, 'sketch.postbuild', opts);
    t = lap('sketch', t);
    progress.phase('libraries', `${found.libraries.length} ${found.libraries.length === 1 ? 'library' : 'libraries'}`);
    await runHooks(board.props, 'libraries.prebuild', opts);
    const lb = await compileLibraries(board, found.libraries, found.includes, buildDir, { ...opts, cache: objectCache(), adopt: earlyLibraries.adopt }, progress);
    await runHooks(board.props, 'libraries.postbuild', opts);
    t = lap('libraries', t);
    progress.phase('core');
    const core = await buildCore({ board, buildDir, env: ctx.env, log, jobs: opts.jobs, slots: opts.slots, signal: req.signal, objectCache, progress });
    t = lap('core', t);
    const cacheWritten = Date.now(); // 本构建往全局目标文件 / 发现缓存的写入到此全部结束（之后的淘汰扫描看得见它们）
    const linked = [...direct, ...lb.objects, ...core.variantObjects, ...archives, core.archive];
    const stampFile = path.join(buildDir, STAMP);
    const stamp = await readJson(stampFile, null);
    const preLink = await computeLinkState(buildDir, recipeText, linked, stamp, { checkOnly: true });
    const upToDate = preLink.upToDate;
    let { bootloader, size } = upToDate ? stamp : {};
    let artifactFiles = upToDate ? preLink.files : null;
    let buildBytes = preLink.linkedBytes;
    if (!upToDate) {
      progress.phase('link');
      await link(board, [...direct, ...lb.objects], core, lb.ldflags, opts, archives);
      t = lap('link', t);
      progress.phase('image', 'objcopy, size and post-build hooks');
      bootloader = await objcopy(board.props, opts);
      size = await measureSize(board.props, opts);
      await runHooks(board.props, 'postbuild', opts);
      t = lap('objcopy', t);
      const postLink = await computeLinkState(buildDir, recipeText, linked, stamp);
      artifactFiles = postLink.files;
      buildBytes = postLink.linkedBytes;
      await writeJsonCompactAtomic(stampFile, { key: postLink.key, objectsKey: postLink.objectsKey, files: postLink.files, bootloader, size });
    }
    await writeCompileCommands(buildDir, [...sk.commands, ...lb.commands, ...core.commands]);
    /* 这次编译了单元（新条目入了全局缓存；新的构建目录必然如此：暂存的 sketch 带着它的 #line 路径，sketch 单元总要编译）：
     * 目标文件 + 发现缓存 + 缺省位置的构建目录按最近最少使用淘汰到容量上限（cfg.cacheLimit），本次用过的在宽限期内不动；本构建持有自己目录的锁，淘汰不会动它 */
    const compiledTotal = sk.compiled + lb.compiled + core.compiled;
    if (artifactFiles) {
      for (const name of Object.keys(artifactFiles)) buildBytes += artifactFiles[name]?.size || 0;
    }
    if (shouldTrimAfterBuild(ctx, compiledTotal, buildBytes)) await trimCaches(ctx, { writtenBy: cacheWritten });
    const artifacts = await listArtifacts(buildDir, sketch.mainFile, artifactFiles);
    const td = performance.now();
    if (data) progress.phase('image', 'filesystem image');
    const image = data ? await makeDataImage(ctx, board, data, { buildDir, project: sketch.mainFile, signal: req.signal }) : null;
    if (image) {
      artifacts.push({ name: path.basename(image.image), path: image.image, size: image.partition.size, sha256: image.imageSha256 });
      lap('data', td);
    }
    if (req.outputDir) await exportArtifacts(artifacts, path.resolve(req.outputDir));
    timings.total = Math.round(performance.now() - t0);
    const result = {
      sketch: sketch.dir, fqbn: board.fqbn, platform: { id: board.platform.id, version: board.platform.version, dir: board.platform.dir },
      buildDir, artifacts, size, bootloader, identity,
      libraries: found.libraries.map((l) => ({ name: l.name, version: l.version, dir: l.dir, location: l.location })),
      compiled: { sketch: sk.compiled, libraries: lb.compiled, core: core.compiled, coreCacheHit: core.cacheHit, linkSkipped: upToDate,
        restored: { sketch: sk.restored, libraries: lb.restored, core: core.restored }, shared: { sketch: sk.shared, libraries: lb.shared, core: core.shared } },
      tools: usedTools, installedTools: installed.map((x) => `${x.packager}:${x.name}@${x.version}`), timings,
      ...(image ? { data: image } : {}),
    };
    checkLock(lock, result, { libraries: req.lockedLibraries == null });
    if (req.lock) result.lockFile = await writeLock(sketch.dir, result);
    await touch(buildDir);
    progress.phase('done');
    return result;
  }, { signal: req.signal, waitMs: BUILD_LOCK_WAIT_MS, fix: `another iterb is building the same sketch for the same board into ${buildDir}; wait for it, or stop it and retry` });
}

async function exportArtifacts(artifacts, outDir) {
  await fs.mkdir(outDir, { recursive: true });
  await Promise.all(artifacts.map((a) => fs.copyFile(a.path, path.join(outDir, a.name))));
}
