/**
 * [INPUT]: 依赖 store/install 的 locatePlatform/ensurePlatform/resolveTools/ensureTools/locateAnyTools，./platform、./properties 与 ./macos-python 的宿主工具定位。
 * [OUTPUT]: 对外提供 resolveBoard(ctx, fqbn, opts) → BoardContext {fqbn, props, platform, corePlatform, menus, tools}（opts.install=false 仅查本地已装平台，不触发下载）、
 *           referencedTools(board, keys)（配方键引用、尚未解析的工具，不安装）、ensureReferencedTools(ctx, board, keys)。
 * [POS]: arduino 的构建上下文装配器；平台 + 引用核心 + 板卡菜单 + 宿主覆盖 + 运行时 + 工具路径合成一张属性表。
 *        工具按需：未安装的工具先放占位标记，只安装被实际配方引用到的那几个。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import path from 'node:path';
import { fail, EXIT } from '../core/errors.mjs';
import { ensurePlatform, ensureTools, locateAnyTools, locatePlatform, resolveTools } from '../store/install.mjs';
import { prepareMacPython } from './macos-python.mjs';
import { loadPlatformFiles, parseFqbn, formatFqbn } from './platform.mjs';
import { HOST, PropertyMap, applyHost, boardProperties, menuOptions } from './properties.mjs';

const IDE_VERSION = '10607';
const MARK = (t) => `<<iterb-tool:${t.packager}/${t.name}/${t.version}>>`;
const MARK_RE = /<<iterb-tool:([^/>]+)\/([^/>]+)\/([^>]+)>>/g;

/* ------------------------------------------------------------------ *
 *  菜单：默认值 + FQBN 覆盖；未知菜单/选项给出全部合法值
 * ------------------------------------------------------------------ */
function chooseMenus(boards, board, options, fqbn) {
  const all = menuOptions(boards, board);
  for (const [k, v] of Object.entries(options)) {
    const opts = all.get(k);
    if (!opts || !opts.some((o) => o.id === v)) {
      throw fail('BOARD_OPTION_INVALID', `${fqbn}: invalid option ${k}=${v}`, {
        exit: EXIT.USAGE,
        details: { options: Object.fromEntries([...all].map(([m, o]) => [m, o.map((x) => x.id)])) },
        fix: `valid ${k}: ${(opts ?? []).map((o) => o.id).join(', ') || '(no such menu)'}`,
      });
    }
  }
  const defaults = {};
  for (const [menu, opts] of all) defaults[menu] = opts[0].id;
  return { ...defaults, ...options };
}

/** "vendor:name" 形式的引用（build.core / build.variant）解析到被引用平台。 */
async function referenced(ctx, value, arch, self, { install = true } = {}) {
  if (!value?.includes(':')) return { platform: self, name: value };
  const [vendor, name] = value.split(':');
  if (vendor === self.vendor) return { platform: self, name };
  const platform = install
    ? await ensurePlatform(ctx, { vendor, arch })
    : await locatePlatform(ctx, { vendor, arch });
  return { platform, name };
}

function timeProps(now = new Date()) {
  const utc = Math.floor(now.getTime() / 1000);
  const zone = -now.getTimezoneOffset() * 60;
  return { 'extra.time.utc': utc, 'extra.time.local': utc + zone, 'extra.time.zone': zone, 'extra.time.dst': 0 };
}

function runtimeProps(props, { platform, core, variant, fqbn, arch, board, sketch, buildPath }) {
  const set = (k, v) => props.set(k, v);
  set('runtime.platform.path', platform.dir);
  set('runtime.hardware.path', path.dirname(platform.dir));
  set('runtime.ide.version', IDE_VERSION); set('ide_version', IDE_VERSION);
  set('runtime.os', HOST);
  set('build.arch', arch.toUpperCase()); set('build.fqbn', fqbn);
  if (!props.has('build.board')) set('build.board', `${arch}_${board}`.toUpperCase());
  set('build.core.path', path.join(core.platform.dir, 'cores', core.name));
  set('build.system.path', path.join(platform.dir, 'system'));
  if (variant.name) set('build.variant.path', path.join(variant.platform.dir, 'variants', variant.name));
  if (sketch) { set('build.source.path', sketch.dir); set('sketch_path', sketch.dir); set('build.project_name', sketch.mainFile); }
  if (buildPath) set('build.path', buildPath);
  set('build.library_discovery_phase', '0');
  for (const [k, v] of Object.entries(timeProps())) set(k, v);
  const opt = props.get('compiler.optimization_flags.release');
  if (opt !== undefined) set('compiler.optimization_flags', opt);
  const warn = props.get('compiler.warning_flags.none');
  if (warn !== undefined) set('compiler.warning_flags', warn);
}

function toolProps(props, tools) {
  for (const t of tools) {
    const dir = t.dir ?? MARK(t);
    props.set(`runtime.tools.${t.name}.path`, dir);
    props.set(`runtime.tools.${t.name}-${t.version}.path`, dir);
  }
}

/**
 * @param {object} ctx  {env, cfg, log}
 * @param {string} fqbn
 * @param {{sketch?: object, buildPath?: string, version?: string, install?: boolean}} [opts]
 */
export async function resolveBoard(ctx, fqbn, opts = {}) {
  const id = parseFqbn(fqbn);
  const install = opts.install !== false;
  const platform = install
    ? await ensurePlatform(ctx, { vendor: id.vendor, arch: id.arch, version: opts.version })
    : await locatePlatform(ctx, { vendor: id.vendor, arch: id.arch, version: opts.version });
  const [files, tools] = await Promise.all([
    loadPlatformFiles(platform.dir, { boardId: id.board }),
    resolveTools(ctx, platform),
  ]);
  if (!files.boards.has(`${id.board}.name`)) {
    throw fail('BOARD_UNKNOWN', `board "${id.board}" not found in ${platform.id}@${platform.version}`, {
      exit: EXIT.USAGE, fix: `iterb boards ${id.vendor}:${id.arch}`,
    });
  }
  const menus = chooseMenus(files.boards, id.board, id.options, fqbn);
  const boardMap = boardProperties(files.boards, id.board, menus);
  const [core, variant] = await Promise.all([
    referenced(ctx, boardMap.get('build.core') ?? 'arduino', id.arch, platform, { install }),
    referenced(ctx, boardMap.get('build.variant'), id.arch, platform, { install }),
  ]);
  const [coreFiles, coreTools] = core.platform === platform
    ? [null, null]
    : await Promise.all([loadPlatformFiles(core.platform.dir), resolveTools(ctx, core.platform)]);
  const props = new PropertyMap(applyHost(new Map([...(coreFiles?.platform ?? []), ...files.platform, ...boardMap])));
  const full = formatFqbn({ ...id, options: menus });
  /* build.fqbn 用调用方给出的 FQBN（只含显式选项），与 Arduino 一致——它会经 -DARDUINO_FQBN 编进固件 */
  runtimeProps(props, { platform, core, variant, fqbn: formatFqbn(id), arch: id.arch, board: id.board, ...opts });
  if (coreTools) tools.push(...coreTools.filter((t) => !tools.some((x) => x.name === t.name)));
  toolProps(props, tools);
  return { fqbn: full, id, menus, props, platform, corePlatform: core.platform, tools, boards: files.boards };
}

/**
 * 按需安装：展开给定配方键，收集仍是占位标记的工具，只装这些，再把真实路径写回属性表。
 * @param {string[]} keys 要用到的属性键（如全部 recipe.*、tools.avrdude.*）
 */
export async function ensureReferencedTools(ctx, board, keys) {
  if (process.platform === 'darwin') await prepareMacPython(board.props, keys, ctx.signal);
  const wanted = referencedTools(board, keys);
  const entries = [...wanted.entries()];
  const installed = await ensureTools(ctx, entries.map(([, dep]) => dep));
  for (let i = 0; i < entries.length; i++) {
    const [mark, dep] = entries[i];
    const t = installed[i];
    for (const k of board.props.keys()) if (board.props.get(k) === mark) board.props.set(k, t.dir);
    const rec = board.tools.find((x) => x.name === dep.name && x.version === dep.version);
    if (rec) rec.dir = t.dir;
  }
  await fillUndeclaredTools(ctx, board, keys);
  return [...wanted.values()];
}

/** 展开给定配方键，仍是占位标记的工具（占位标记 → {packager, name, version}），不安装。 */
export function referencedTools(board, keys) {
  const wanted = new Map();
  for (const k of keys) {
    for (const m of board.props.resolve(k).matchAll(MARK_RE)) wanted.set(m[0], { packager: m[1], name: m[2], version: m[3] });
  }
  return wanted;
}

/* 平台引用了没声明为依赖的工具（如第三方 AVR 核心直接用 {runtime.tools.avr-gcc.path}）：
 * Arduino 会把所有已装工具都设成运行时属性；这里按需定位或安装同名工具 */
async function fillUndeclaredTools(ctx, board, keys) {
  const names = [...new Set(keys.flatMap((k) => [...board.props.resolve(k).matchAll(/\{runtime\.tools\.([^{}]+?)\.path\}/g)].map((m) => m[1])))];
  const found = await locateAnyTools(ctx, names, [board.platform.vendor, board.corePlatform.vendor, 'arduino']);
  for (let i = 0; i < names.length; i++) {
    const t = found[i];
    if (!t) continue;
    board.props.set(`runtime.tools.${names[i]}.path`, t.dir);
    board.tools.push({ packager: t.packager, name: names[i], version: t.version, dir: t.dir });
  }
}
