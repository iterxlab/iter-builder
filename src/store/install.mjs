/**
 * [INPUT]: 依赖 ./indexes 的 catalog 查询（findInCatalog：查不到且有索引从未取到时补取一次，仍缺报 INDEX_UNAVAILABLE）、./hosts 的 pickSystem、./download、./extract，core/config 的目录与复用根。
 * [OUTPUT]: 对外提供 packageRoots、locatePlatform（仅查本地已安装平台，不联网不下载）、ensurePlatform、resolveTools、ensureTool、ensureTools（无依赖多工具受控并发安装）、locateAnyTool、locateAnyTools、TOOL_CONCURRENCY、listInstalledPlatforms、dependedTools、removePlatform，
 *           pendingPlatformArchive / pendingToolArchives（还没装、将要下载的归档：文件名与索引里的字节数，供下载清单）。
 * [POS]: store 的安装编排层；按“平台 + toolsDependencies”闭包按需安装到 ITERB_HOME/packages（等锁、下载、解包都接 ctx.signal），
 *        已存在于 ITERB_HOME 或已有 Arduino15 的同版本直接复用，离线时只靠本地元数据也能解析闭包。
 *        Windows 已安装目录在真实路径全 ASCII 时返回真实路径，避免联接访问开销；写入位置与 Unicode 别名保留。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { arduinoDataRoots, dirs } from '../core/config.mjs';
import { fail, EXIT } from '../core/errors.mjs';
import { exists, readJson, rmrf, withLock, writeJsonAtomic } from '../core/fsx.mjs';
import { download } from './download.mjs';
import { extractArchive } from './extract.mjs';
import { pickSystem, hostId } from './hosts.mjs';
import { compareVersions, findInCatalog, findPlatform, findTool } from './indexes.mjs';

const META = 'iterb.json';

/** 无依赖多工具安装时的默认受控并发度（保留各自文件锁与按 fileName 隔离的进度输出）。 */
export const TOOL_CONCURRENCY = 4;

async function mapConcurrent(items, concurrency, fn) {
  const out = new Array(items.length);
  let next = 0;
  let failed = null;
  const worker = async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try { out[i] = await fn(items[i], i); } catch (e) { failed ??= e; }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, items.length)) }, worker));
  if (failed) throw failed;
  return out;
}

/** 所有 packages 根：第一个可写（ITERB_HOME），其余只读复用。 */
export function packageRoots(ctx) {
  const own = dirs(ctx.env).packages;
  const reuse = ctx.cfg.reuseArduino ? arduinoDataRoots(ctx.env).map((r) => path.join(r, 'packages')) : [];
  return [own, ...reuse.filter((r) => r !== own)];
}

const platformDir = (root, v, a, ver) => path.join(root, v, 'hardware', a, ver);
const toolDir = (root, p, n, ver) => path.join(root, p, 'tools', n, ver);

/* Only installed package paths cross this boundary, never installation destinations or cache roots.
 * Native Windows tools can misread Unicode argv, so keep the host's logical alias when realpath is unsafe.
 * Use the selected path in both recipes and cache identities: __FILE__ and debug paths can embed it,
 * so old alias-based objects must not be reused as if they were compiled through the real path. */
async function installedPath(dir) {
  if (process.platform !== 'win32') return dir;
  const real = await fs.realpath(dir).catch(() => null);
  return real && !/[^\x00-\x7f]/.test(real) ? real : dir;
}

/* ------------------------------------------------------------------ *
 *  元数据：自家 iterb.json 或 Arduino 的 installed.json，都能还原索引条目
 * ------------------------------------------------------------------ */
async function readMeta(dir) {
  const own = await readJson(path.join(dir, META), null);
  if (own) return own;
  const ard = await readJson(path.join(dir, 'installed.json'), null);
  const pkg = ard?.packages?.[0];
  return pkg ? { entry: pkg.platforms?.[0] ?? pkg.tools?.[0], tools: pkg.tools ?? [], source: 'arduino' } : null;
}

async function versionsIn(parent) {
  const names = await fs.readdir(parent).catch(() => []);
  return names.filter((n) => !n.startsWith('.') && !n.includes('.extract-')).sort(compareVersions).reverse();
}

/* 指定版本：按根的顺序找第一个；未指定：跨所有根取最高版本（同版本时自家根优先） */
async function locate(ctx, rel, version) {
  let best = null;
  for (const root of packageRoots(ctx)) {
    const parent = path.join(root, ...rel);
    const list = version ? [version] : await versionsIn(parent);
    for (const v of list) {
      if (!(await exists(path.join(parent, v)))) continue;
      if (version) return { dir: path.join(parent, v), version: v, root };
      if (!best || compareVersions(v, best.version) > 0) best = { dir: path.join(parent, v), version: v, root };
      break;
    }
  }
  return best;
}

/* 安装 = 锁内下载 + 解包 + 登记；ctx.signal（调用方的取消）贯穿等锁、下载与解包 */
async function installArchive(ctx, item, dest, meta) {
  return withLock(`${dest}.lock`, async () => {
    if (await exists(path.join(dest, META))) return;
    const archive = await download(item, ctx);
    ctx.log.step(`install ${path.relative(dirs(ctx.env).packages, dest)}`);
    await extractArchive(archive, dest, { signal: ctx.signal });
    await writeJsonAtomic(path.join(dest, META), meta);
    /* 省空间：展开且登记后归档就没用了（校验和已记入 iterb.json）；需要离线重装可设 ITERB_KEEP_DOWNLOADS=1 */
    if (ctx.env.ITERB_KEEP_DOWNLOADS !== '1') await rmrf(path.dirname(archive));
  }, { signal: ctx.signal, log: ctx.log });
}

/** 安装（或复用）一个工具；返回 {name, version, packager, dir}。 */
export async function ensureTool(ctx, { packager, name, version }) {
  const found = await locate(ctx, [packager, 'tools', name], version);
  if (found) return { packager, name, version, dir: await installedPath(found.dir), reused: found.root !== packageRoots(ctx)[0] };
  const tool = await findInCatalog(ctx, (c) => findTool(c, packager, name, version), { subject: `tool ${packager}:${name}@${version}` });
  if (!tool) throw fail('TOOL_UNKNOWN', `tool ${packager}:${name}@${version} not in any index`, { exit: EXIT.ENV, fix: 'iterb update' });
  const sys = pickSystem(tool.systems ?? []);
  if (!sys) {
    throw fail('HOST_UNSUPPORTED', `${packager}:${name}@${version} has no build for ${hostId()}`, {
      exit: EXIT.ENV, details: { available: (tool.systems ?? []).map((s) => s.host) },
      fix: 'the platform pins a toolchain without a build for this OS/CPU (e.g. 32-bit-only macOS); try a newer platform version or another host',
    });
  }
  const dest = toolDir(packageRoots(ctx)[0], packager, name, version);
  await installArchive(ctx, { url: sys.url, checksum: sys.checksum, size: sys.size, fileName: sys.archiveFileName }, dest,
    { kind: 'tool', packager, name, version, host: sys.host, checksum: sys.checksum, url: sys.url });
  return { packager, name, version, dir: await installedPath(dest), reused: false };
}

/** 受控并发安装多个无依赖工具；同批内相同 packager:name@version 自动去重，返回顺序与 deps 一致。 */
export async function ensureTools(ctx, deps, { concurrency = TOOL_CONCURRENCY } = {}) {
  if (!deps.length) return [];
  const seen = new Map();
  const unique = [];
  const order = deps.map((dep) => {
    const key = `${dep.packager}:${dep.name}@${dep.version}`;
    if (!seen.has(key)) { seen.set(key, unique.length); unique.push(dep); }
    return seen.get(key);
  });
  const resolved = await mapConcurrent(unique, concurrency, (dep) => ensureTool(ctx, dep));
  return order.map((i) => resolved[i]);
}

async function resolveEntry(ctx, vendor, arch, version) {
  const found = await locate(ctx, [vendor, 'hardware', arch], version);
  const meta = found && await readMeta(found.dir);
  if (found && meta?.entry) return { found, entry: meta.entry };
  const subject = `platform ${vendor}:${arch}${version ? `@${version}` : ''}`;
  const entry = await findInCatalog(ctx, (c) => findPlatform(c, vendor, arch, version ?? found?.version), { subject });
  if (!entry) {
    throw fail('PLATFORM_UNKNOWN', `${subject} not found in any index`, {
      exit: EXIT.USAGE, fix: 'iterb search <board name>  (or add its index: ITERB_INDEXES=<url>)',
    });
  }
  return { found, entry };
}

/**
 * 仅定位本地已安装平台（ITERB_HOME 及配置允许复用的 Arduino15 根）；绝不查远端索引或下载归档。
 * 平台未安装时直接抛出 PLATFORM_NOT_INSTALLED（EXIT.ENV）。
 * @returns {Promise<{id, vendor, arch, version, dir, entry}>}
 */
export async function locatePlatform(ctx, { vendor, arch, version }) {
  const found = await locate(ctx, [vendor, 'hardware', arch], version);
  if (!found) {
    const subject = `platform ${vendor}:${arch}${version ? `@${version}` : ''}`;
    throw fail('PLATFORM_NOT_INSTALLED', `${subject} is not installed`, {
      exit: EXIT.ENV,
      details: { vendor, arch, ...(version ? { version } : {}) },
      fix: `iterb install ${vendor}:${arch}${version ? `@${version}` : ''}`,
    });
  }
  const meta = await readMeta(found.dir);
  const entry = meta?.entry ?? { version: found.version, toolsDependencies: [] };
  return {
    id: `${vendor}:${arch}`,
    vendor,
    arch,
    version: entry.version ?? found.version,
    dir: await installedPath(found.dir),
    entry,
  };
}

/**
 * 平台本体（不含工具）：工具按需由 resolveTools/ensureTool 补齐，只装当前板卡真正引用到的那几个。
 * @returns {Promise<{id, vendor, arch, version, dir, entry}>}
 */
export async function ensurePlatform(ctx, { vendor, arch, version }) {
  const { found, entry } = await resolveEntry(ctx, vendor, arch, version);
  let dir = found?.dir;
  if (!dir) {
    dir = platformDir(packageRoots(ctx)[0], vendor, arch, entry.version);
    await installArchive(ctx, { url: entry.url, checksum: entry.checksum, size: entry.size, fileName: entry.archiveFileName }, dir,
      { kind: 'platform', entry: { ...entry, indexUrl: undefined } });
  }
  return { id: `${vendor}:${arch}`, vendor, arch, version: entry.version, dir: await installedPath(dir), entry };
}

/* ------------------------------------------------------------------ *
 *  下载清单：还没装、将要下载的归档。fileName 与 download 的 progress label 相同，
 *  size 取自索引（宿主据此给出“约 N MB”与整体进度）；索引里查不到的不列，真正安装时照常报错
 * ------------------------------------------------------------------ */
export async function pendingPlatformArchive(ctx, { vendor, arch, version }) {
  const { found, entry } = await resolveEntry(ctx, vendor, arch, version);
  if (found) return [];
  return [{ name: `${vendor}:${arch}@${entry.version}`, fileName: entry.archiveFileName, size: Number(entry.size) || 0 }];
}

export async function pendingToolArchives(ctx, deps) {
  const results = await Promise.all(deps.map(async (dep) => {
    if (await locate(ctx, [dep.packager, 'tools', dep.name], dep.version)) return null;
    const tool = await findInCatalog(ctx, (c) => findTool(c, dep.packager, dep.name, dep.version), { optional: true });
    const sys = tool && pickSystem(tool.systems ?? []);
    return sys ? { name: `${dep.packager}:${dep.name}@${dep.version}`, fileName: sys.archiveFileName, size: Number(sys.size) || 0 } : null;
  }));
  return results.filter(Boolean);
}

/** 平台声明的全部工具依赖及其本地位置（未安装 dir 为 null）。 */
export async function resolveTools(ctx, platform) {
  return Promise.all((platform.entry.toolsDependencies ?? []).map(async (dep) => {
    const found = await locate(ctx, [dep.packager, 'tools', dep.name], dep.version);
    return { ...dep, dir: found ? await installedPath(found.dir) : null };
  }));
}

/* ------------------------------------------------------------------ *
 *  按名字找工具（平台引用了未声明为依赖的工具时）：先找已装的任意 packager，
 *  再从索引按需安装；优先同厂商 → arduino → 其他，版本取最高
 * ------------------------------------------------------------------ */
function preferred(cands, prefer) {
  const rank = (c) => { const i = prefer.indexOf(c.packager); return i < 0 ? prefer.length : i; };
  return [...cands].sort((a, b) => rank(a) - rank(b) || compareVersions(b.version, a.version))[0];
}

export async function locateAnyTool(ctx, name, prefer = []) {
  const perRoot = await Promise.all(packageRoots(ctx).map(async (root) => {
    const packagers = await fs.readdir(root).catch(() => []);
    const perPackager = await Promise.all(packagers.map(async (packager) => {
      const versions = await versionsIn(path.join(root, packager, 'tools', name));
      return versions.map((version) => ({ packager, name, version, dir: path.join(root, packager, 'tools', name, version) }));
    }));
    return perPackager.flat();
  }));
  const installed = perRoot.flat();
  if (installed.length) {
    const tool = preferred(installed, prefer);
    return { ...tool, dir: await installedPath(tool.dir) };
  }
  /* 没有同名工具是合法答案（占位可能不被用到），所以 optional：索引缺失时补取一次，仍没有就返回 null */
  const cands = await findInCatalog(ctx, (catalog) => {
    const out = [];
    for (const pkg of catalog.packages.values()) {
      for (const t of pkg.tools) if (t.name === name && pickSystem(t.systems ?? [])) out.push({ packager: pkg.name, name, version: t.version });
    }
    return out.length ? out : null;
  }, { optional: true });
  return cands ? ensureTool(ctx, preferred(cands, prefer)) : null;
}

/** 受控并发按名定位或安装多个未声明为依赖的工具；返回顺序与 names 一致。 */
export async function locateAnyTools(ctx, names, prefer = [], { concurrency = TOOL_CONCURRENCY } = {}) {
  if (!names.length) return [];
  return mapConcurrent(names, concurrency, (name) => locateAnyTool(ctx, name, prefer));
}

export async function listInstalledPlatforms(ctx) {
  const roots = packageRoots(ctx);
  const perRoot = await Promise.all(roots.map(async (root, rootIdx) => {
    const vendors = await fs.readdir(root).catch(() => []);
    const perVendor = await Promise.all(vendors.map(async (vendor) => {
      const archs = await fs.readdir(path.join(root, vendor, 'hardware')).catch(() => []);
      const perArch = await Promise.all(archs.map(async (arch) => {
        const versions = await versionsIn(path.join(root, vendor, 'hardware', arch));
        return versions.map((version) => ({ id: `${vendor}:${arch}`, version, dir: platformDir(root, vendor, arch, version), reused: rootIdx !== 0 }));
      }));
      return perArch.flat();
    }));
    return perVendor.flat();
  }));
  return perRoot.flat();
}

/** 已装平台（全部根）声明的工具依赖：packager:name → 被依赖的版本集合。 */
export async function dependedTools(ctx) {
  const platforms = await listInstalledPlatforms(ctx);
  const metas = await Promise.all(platforms.map((p) => readMeta(p.dir)));
  const deps = new Map();
  for (const meta of metas) {
    for (const d of meta?.entry?.toolsDependencies ?? []) {
      const k = `${d.packager}:${d.name}`;
      if (!deps.has(k)) deps.set(k, new Set());
      deps.get(k).add(d.version);
    }
  }
  return deps;
}

export async function removePlatform(ctx, { vendor, arch, version }) {
  const own = packageRoots(ctx)[0];
  const list = version ? [version] : await versionsIn(path.join(own, vendor, 'hardware', arch));
  await Promise.all(list.map((v) => rmrf(platformDir(own, vendor, arch, v))));
  return list;
}
