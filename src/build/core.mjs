/**
 * [INPUT]: 依赖 ./compile 的 compileUnits/objectPath/unitCommands，./recipe 的 runHooks/runCommand/recipeCommand/buildRecipeContext（Windows Unicode 归档路径），core/fsx，core/config 的 dirs。
 * [OUTPUT]: 对外提供 buildCore({board, buildDir, env, log, jobs, slots?, signal, objectCache?, progress}) → {archive, variantObjects, cacheHit, compiled, restored, shared, commands, key}、archive(props, archivePath, objects, opts, label?)（按 recipe.ar.pattern 重建归档）。
 *           progress：./progress 的 buildProgress；core 要编译（缓存未命中）时报 'core' 阶段的单元进度，命中时不报。
 * [POS]: build 的 core 层；core 源码编译 + 归档成 core.a，variant 目标单独链接（Arduino 语义）。
 *        全局 core 缓存以“规范化后的全部 core 编译命令（构建目录、sketch 目录按完整路径记号换成占位符，不误换以它为前缀的别的路径）+ @参数文件内容 + sketch 头文件内容”为键，跨项目、跨构建目录深度复用：新项目冷编译只编 sketch。
 *        条目发布后不再替换（暂存名带随机后缀），并行构建不会删掉对方正在复制的条目；core 缓存未命中时各单元仍经全局目标文件缓存。
 *        另导出 cacheKey 供单测、archive 供 build 归档按需链接的额外编译单元。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { dirs } from '../core/config.mjs';
import { fail, EXIT } from '../core/errors.mjs';
import { exists, renameRetry, rmrf, sha256, sha256FileCached, walkFiles } from '../core/fsx.mjs';
import { compileUnits, objectPath, unitCommands } from './compile.mjs';
import { buildRecipeContext, recipeCommand, responseFileDigests, runCommand, runHooks } from './recipe.mjs';

const SRC = /\.(c|cpp|cc|cxx|S)$/;
const AR_BATCH = 40;

async function coreUnits(props, buildDir) {
  const corePath = props.get('build.core.path');
  const variantPath = props.get('build.variant.path');
  const includes = [corePath, ...(variantPath ? [variantPath] : [])];
  const unit = (root) => (source) => ({ source, object: objectPath(buildDir, 'core', root, source), includes });
  const [coreFiles, variantFiles] = await Promise.all([
    walkFiles(corePath),
    variantPath ? walkFiles(variantPath) : [],
  ]);
  const core = coreFiles.filter((f) => SRC.test(f)).map(unit(corePath));
  const variant = variantPath ? variantFiles.filter((f) => SRC.test(f)).map(unit(variantPath)) : [];
  return { core, variant };
}

/* ------------------------------------------------------------------ *
 *  缓存键：命令里的 build 路径替换成占位符；@file 参数的内容一并入键
 * ------------------------------------------------------------------ */
/* ------------------------------------------------------------------ *
 *  sketch 目录经 -I{build.source.path} 进入 core 命令（英文路径是绝对路径，Windows 非 ASCII 构建目录是相对构建目录的路径）。
 *  core 的编译产物只经“被包含的头文件内容”依赖 sketch 目录，与目录在哪无关（实测 ESP32-S3 两个不同 sketch 目录的 57 个 core 目标文件，
 *  除嵌入编译时刻的 2 个外逐字节相同），所以键里把这个路径换成占位符、再并入该目录全部头文件的内容摘要：
 *  换项目、换目录深度都命中同一 core；sketch 里的头文件真变了照样失效。
 * ------------------------------------------------------------------ */
const SKETCH_HEADER = /\.(h|hh|hpp|hxx|inc)$/;

async function sketchHeaderDigest(dir) {
  if (!dir) return 'none';
  const headers = (await walkFiles(dir).catch(() => [])).filter((f) => SKETCH_HEADER.test(f)).sort();
  const parts = await Promise.all(headers.map(async (f) => `${path.relative(dir, f)}:${await sha256FileCached(f)}`));
  return sha256(parts.join('\n'));
}

/* 构建目录换占位符：只换完整的目录记号（后面紧跟路径分隔符、引号、空白、`=`、`,`、`;` 或行尾）。
 * 构建目录可以恰好是别的路径的前缀（构建目录 /b 与 TMPDIR /var/tmp/x/builder-tmp 下的 sketch 路径），
 * 不带边界的 split 会把 /builder-tmp 也换成 <BUILD>uilder-tmp，同一 core 在不同构建目录下得到不同的键 */
const DIR_END = new Set([47, 92, 34, 39, 61, 44, 59]); // / \ " ' = , ;
function replaceDir(line, dir, token) {
  if (!dir) return line;
  const dlen = dir.length;
  let pos = line.indexOf(dir);
  if (pos < 0) return line;
  let out = '';
  let last = 0;
  while (pos >= 0) {
    const after = pos + dlen;
    const c = line.charCodeAt(after);
    if (after >= line.length || c <= 32 || DIR_END.has(c)) {
      out += line.slice(last, pos) + token;
      last = after;
      pos = line.indexOf(dir, after);
    } else {
      pos = line.indexOf(dir, pos + 1);
    }
  }
  return out + line.slice(last);
}

/* 只替换完整的路径记号（后面紧跟引号、空白或行尾），不误伤以它为前缀的其他路径（indexOf 单遍扫描免 split/regex） */
function replacePath(line, target, token) {
  if (!target) return line;
  const tlen = target.length;
  let pos = line.indexOf(target);
  if (pos < 0) return line;
  let out = '';
  let last = 0;
  while (pos >= 0) {
    const after = pos + tlen;
    const endBoundary = after >= line.length
      || line.charCodeAt(after) === 34
      || line.charCodeAt(after) <= 32
      || (line.charCodeAt(after) >= 160 && /\s/.test(line[after]));
    if (endBoundary) {
      out += line.slice(last, pos) + token;
      last = after;
      pos = line.indexOf(target, after);
    } else {
      pos = line.indexOf(target, pos + 1);
    }
  }
  return out + line.slice(last);
}

export async function cacheKey(commands, buildDir, { sketchForms = [], sketchDir = null } = {}) {
  const lines = commands.map((c) => c.line);
  const forms = [...new Set(sketchForms.filter((f) => f && f !== '.'))].sort((a, b) => b.length - a.length);
  const normalize = (l) => {
    let s = replaceDir(l, buildDir, '<BUILD>');
    for (let i = 0; i < forms.length; i++) s = replacePath(s, forms[i], '<SKETCH>');
    return s;
  };
  const norm = lines.map(normalize);
  const [rspDigests, sketchDigest] = await Promise.all([
    responseFileDigests(lines, commands[0]?.cwd),
    sketchHeaderDigest(sketchDir),
  ]);
  const contents = rspDigests.map(([file, digest]) => `${replaceDir(file, buildDir, '<BUILD>')}=${digest}`);
  /* v3：编译的工作目录入键——GCC -g 把它写进每个目标文件的 DW_AT_comp_dir（构建目录作 cwd 时换占位符，与命令同样处理） */
  const at = path.resolve(commands[0]?.cwd ?? process.cwd());
  const cwd = at === path.resolve(buildDir) ? '<BUILD>' : at;
  return sha256(['iterb-core-v3', ...norm, ...contents.sort(), `cwd=${cwd}`, `sketch-headers=${sketchDigest}`].join('\n'));
}

/* 只有直接调用 GNU/LLVM 风格 ar 时才能一次塞多个目标文件；包装脚本（如 CH55x 的 sdar.sh）只认单个 */
function batchableAr(props) {
  if (!/"\{object_file\}"/.test(props.get('recipe.ar.pattern') ?? '')) return false;
  const exe = recipeCommand(props, 'recipe.ar.pattern', { archive_file: 'x', archive_file_path: 'x', object_file: 'x' }).argv[0];
  return /(^|[-_/\\])(gcc-|llvm-)?ar(\.exe)?$/i.test(exe);
}

/** recipe.ar.pattern：标准 ar 时按批合并调用（结果与逐个调用等价），否则逐个调用。build 的按需链接单元（onDemandSources）也用它归档。 */
export async function archive(props, archivePath, objects, opts, label = 'archive core') {
  await rmrf(archivePath);
  const sorted = [...objects].sort();
  const batchable = batchableAr(props);
  const size = batchable ? AR_BATCH : 1;
  const context = buildRecipeContext(props, opts);
  for (let i = 0; i < sorted.length; i += size) {
    const files = sorted.slice(i, i + size).map(context.file).join('" "');
    /* 与 Arduino 相同：归档时 build.path 指向 core 目录，老平台的 "{build.path}/{archive_file}" 才落对位置 */
    await runCommand(recipeCommand(context.props, 'recipe.ar.pattern', {
      'build.path': context.file(path.dirname(archivePath)), archive_file: path.basename(archivePath), archive_file_path: context.file(archivePath), object_file: files,
    }), { ...context.opts, label });
  }
}

async function restore(entry, archivePath, variantObjects) {
  if (!(await exists(path.join(entry, 'core.a')))) return false;
  const dirsToCreate = new Set([path.dirname(archivePath)]);
  for (let i = 0; i < variantObjects.length; i++) dirsToCreate.add(path.dirname(variantObjects[i]));
  await Promise.all([...dirsToCreate].map((d) => fs.mkdir(d, { recursive: true })));
  await Promise.all([
    fs.copyFile(path.join(entry, 'core.a'), archivePath),
    ...variantObjects.map((obj, i) => fs.copyFile(path.join(entry, `variant-${i}.o`), obj)),
  ]);
  return true;
}

/* 发布后的条目不再改动：并发构建（同一进程里的设备版与仿真版、或另一个进程）可能正在从它复制。
 * 暂存目录名带随机后缀——同一进程的两个构建 pid 相同，只用 pid 会互相删改对方的暂存。
 * 已有完整条目（有 core.a）→ 丢弃自己的；只有残缺条目才替换。 */
async function store(entry, archivePath, variantObjects) {
  if (!(await exists(archivePath))) throw fail('CORE_ARCHIVE_MISSING', `recipe.ar.pattern did not produce ${archivePath}`, { exit: EXIT.ENV });
  if (await exists(path.join(entry, 'core.a'))) return;
  const tmp = `${entry}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  await fs.mkdir(tmp, { recursive: true });
  await Promise.all([
    fs.copyFile(archivePath, path.join(tmp, 'core.a')),
    ...variantObjects.map((obj, i) => fs.copyFile(obj, path.join(tmp, `variant-${i}.o`))),
  ]);
  if (await exists(path.join(entry, 'core.a'))) { await rmrf(tmp); return; }
  await rmrf(entry);
  try { await renameRetry(tmp, entry); } catch (e) {
    await rmrf(tmp);
    if (!(await exists(path.join(entry, 'core.a')))) throw e;
  }
}

export async function buildCore({ board, buildDir, env, log, jobs, slots, signal, objectCache, progress }) {
  const { props } = board;
  const opts = { log, signal, slots };
  await runHooks(props, 'core.prebuild', opts);
  const { core, variant } = await coreUnits(props, buildDir);
  const archivePath = path.join(buildDir, 'core', 'core.a');
  const units = [...core, ...variant];
  const rawCommands = unitCommands(units, props);
  const commands = rawCommands.map((c, i) => ({ ...c, file: units[i].source }));
  const sketchDir = props.has('build.source.path') ? props.resolve('build.source.path') : null;
  const sketchForms = sketchDir ? [sketchDir, buildRecipeContext(props).file(sketchDir)] : [];
  const key = await cacheKey(commands, buildDir, { sketchForms, sketchDir });
  const entry = path.join(dirs(env).cache, 'core', key);
  const variantObjects = variant.map((u) => u.object);
  let cacheHit = false; let localHit = false; let compiled = 0; let restored = 0; let shared = 0;
  const [hasArchive, savedKey] = await Promise.all([
    exists(archivePath),
    fs.readFile(`${archivePath}.key`, 'utf8').catch(() => ''),
  ]);
  if (hasArchive && savedKey === key) { cacheHit = true; localHit = true; }
  else if (await restore(entry, archivePath, variantObjects)) cacheHit = true;
  if (!cacheHit) {
    const tracker = progress.units('core', units.length);
    ({ compiled, restored, shared } = await compileUnits(units, props, { jobs, slots, log, signal, cache: objectCache?.(), units: tracker, commands: rawCommands }));
    tracker.finish();
    await archive(props, archivePath, core.map((u) => u.object), opts);
    await store(entry, archivePath, variantObjects);
  }
  if (!localHit) await fs.writeFile(`${archivePath}.key`, key);
  await runHooks(props, 'core.postbuild', opts);
  return { archive: archivePath, variantObjects, cacheHit, compiled, restored, shared, commands, key };
}
