/**
 * [INPUT]: 依赖 node:fs、core/fsx 的 walkFiles、./properties 的 parseProperties。
 * [OUTPUT]: 对外提供 scanLibraries(roots)、createResolver(libs, arch)、librarySources(lib)、libraryIncludeCandidates(lib)（导入时可能加进 include 集的目录超集）、libraryRoots(board, extra)。
 *           库根可以是要扫描的目录（每个子目录一个库），也可以是给定的库目录清单 {entries: [{dir, folder}]}（版本化库存储解析出的确切版本目录）。
 * [POS]: arduino 的库模型层；1.5（src/ 递归）与旧式 1.0（根目录 + utility/ 单层非递归，遵守 Arduino 库规范不进入 utility/<backend>/ 非 Arduino 子目录）两种布局、架构兼容、
 *        头文件 → 库的优先级裁决（名称吻合 > 架构专属 > 位置优先级），被 build/discover 消费。
 *        库的 dirName 是它的库目录名（平铺布局 = 所在目录名；版本化存储 = 名称目录名，不是版本号），用于名称吻合与构建目录里的 libraries/<dirName>。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { walkFiles } from '../core/fsx.mjs';
import { parseProperties } from './properties.mjs';

const SRC = /\.(c|cpp|cc|cxx|S|s)$/;
const HDR = /\.(h|hpp|hh|hxx)$/;

/** 库位置优先级：用户库 > 板卡平台 > 被引用核心平台。userRoots 每项是目录（扫描其子目录）或 {entries: [{dir, folder}]}（给定的库目录）。 */
export function libraryRoots(board, userRoots = []) {
  const roots = userRoots.map((r) => (typeof r === 'string' ? { dir: r } : r)).map((r) => ({ ...r, priority: 300, location: 'user' }));
  roots.push({ dir: path.join(board.platform.dir, 'libraries'), priority: 200, location: 'platform' });
  if (board.corePlatform !== board.platform) roots.push({ dir: path.join(board.corePlatform.dir, 'libraries'), priority: 100, location: 'core-platform' });
  return roots;
}

const flatSourcesMap = new WeakMap();

async function parseLibrary(dir, root, folder = path.basename(dir)) {
  const propsFile = path.join(dir, 'library.properties');
  const propsText = await fs.readFile(propsFile, 'utf8').catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e)));
  const hasPropsFile = propsText !== null;
  const props = hasPropsFile ? parseProperties(propsText) : new Map();
  let recursive = false;
  let srcDir = dir;
  let srcEntries = null;
  let flatSources = null;
  if (props.size > 0) {
    const candidate = path.join(dir, 'src');
    const entries = await fs.readdir(candidate, { withFileTypes: true }).catch(() => null);
    if (entries !== null) {
      recursive = true;
      srcDir = candidate;
      srcEntries = [];
      let flat = true;
      const srcs = [];
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        const name = e.name;
        srcEntries.push(name);
        if (name.charCodeAt(0) === 46) continue;
        if (e.isDirectory() || e.isSymbolicLink()) flat = false;
        else if (SRC.test(name)) srcs.push(name);
      }
      if (flat) {
        srcs.sort();
        flatSources = srcs.map((name) => path.join(candidate, name));
      }
    }
  }
  const rawEntries = srcEntries ?? (await fs.readdir(srcDir).catch(() => []));
  const headers = rawEntries.filter((f) => HDR.test(f));
  if (!headers.length && !hasPropsFile) return null;
  const archs = (props.get('architectures') ?? '*').split(',').map((s) => s.trim()).filter(Boolean);
  const lib = {
    name: props.get('name') ?? folder, version: props.get('version') ?? '', dir, dirName: folder, srcDir, recursive,
    headers, archs, priority: root.priority, location: root.location,
    precompiled: props.get('precompiled') ?? '', ldflags: props.get('ldflags') ?? '',
    dotALinkage: props.get('dot_a_linkage') === 'true',
  };
  if (flatSources !== null) flatSourcesMap.set(lib, flatSources);
  return lib;
}

async function rootEntries(root) {
  if (root.entries) return root.entries;
  const raw = await fs.readdir(root.dir, { withFileTypes: true }).catch(() => []);
  raw.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const out = [];
  let symlinks = null;
  for (let i = 0; i < raw.length; i++) {
    const e = raw[i];
    if (e.name.charCodeAt(0) === 46 /* '.' */) continue;
    if (e.isDirectory()) {
      out.push({ dir: path.join(root.dir, e.name), folder: e.name });
    } else if (e.isSymbolicLink()) {
      const idx = out.length;
      const dir = path.join(root.dir, e.name);
      const folder = e.name;
      out.push(null);
      (symlinks ??= []).push(fs.stat(dir).then((s) => { if (s.isDirectory()) out[idx] = { dir, folder }; }, () => {}));
    }
  }
  if (!symlinks) return out;
  await Promise.all(symlinks);
  return out.filter(Boolean);
}

/** 扫描全部库根（按根的顺序、根内按目录名）；同一头文件的多个候选由 createResolver 裁决。库对象带 root（来自哪个根）。 */
export async function scanLibraries(roots) {
  const perRoot = await Promise.all(roots.map(async (root) => {
    const entries = await rootEntries(root);
    const parsed = await Promise.all(entries.map(({ dir, folder }) => parseLibrary(dir, root, folder)));
    return parsed.filter(Boolean).map((lib) => Object.assign(lib, { root }));
  }));
  return perRoot.flat();
}

/* ------------------------------------------------------------------ *
 *  头文件裁决：同一 <X.h> 可能由多个库提供——给每个候选打分取最高
 * ------------------------------------------------------------------ */
function score(lib, header, arch) {
  const base = header.replace(HDR, '').toLowerCase();
  const nameHit = lib.name.toLowerCase() === base || lib.dirName.toLowerCase() === base;
  const archHit = lib.archs.includes(arch);
  const archOk = archHit || lib.archs.includes('*');
  return (archOk ? 10_000 : 0) + (nameHit ? 1_000 : 0) + (archHit ? 500 : 0) + lib.priority;
}

export function createResolver(libs, arch) {
  const byHeader = new Map();
  for (const lib of libs) for (const h of lib.headers) {
    if (!byHeader.has(h)) byHeader.set(h, []);
    byHeader.get(h).push(lib);
  }
  const cache = new Map();
  return {
    resolve(header) {
      if (cache.has(header)) return cache.get(header);
      const cands = byHeader.get(header) ?? byHeader.get(path.basename(header));
      let best = null;
      if (cands?.length === 1) {
        best = cands[0];
      } else if (cands?.length > 1) {
        best = cands[0];
        let bestScore = score(best, header, arch);
        for (let i = 1; i < cands.length; i++) {
          const s = score(cands[i], header, arch);
          if (s > bestScore) { bestScore = s; best = cands[i]; }
        }
      }
      cache.set(header, best);
      return best;
    },
  };
}

/** 库的编译单元与 include 目录。旧式 1.0 布局（无 src/）按 Arduino 库规范仅扫描根目录与 utility/ 直接子文件，不递归 utility/* 子目录。 */
export async function librarySources(lib) {
  if (lib.recursive) {
    const cached = flatSourcesMap.get(lib);
    return { sources: cached ? cached.slice() : (await walkFiles(lib.srcDir)).filter((f) => SRC.test(f)), includes: [lib.srcDir] };
  }
  const [rootFiles, utilFiles] = await Promise.all([
    walkFiles(lib.dir, { recursive: false }),
    walkFiles(path.join(lib.dir, 'utility'), { recursive: false }),
  ]);
  const root = rootFiles.filter((f) => SRC.test(f));
  const util = utilFiles.filter((f) => SRC.test(f));
  const includes = [lib.dir];
  if (utilFiles.some((f) => SRC.test(f) || HDR.test(f))) includes.push(path.join(lib.dir, 'utility'));
  return { sources: [...root, ...util], includes };
}

/** 库被导入时可能加进 include 集的全部目录（librarySources(lib).includes 的超集，不遍历源文件：旧式布局的 utility/ 总算上）。 */
export function libraryIncludeCandidates(lib) {
  return lib.recursive ? [lib.srcDir] : [lib.dir, path.join(lib.dir, 'utility')];
}
