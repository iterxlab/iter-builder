/**
 * [INPUT]: 依赖 node:fs、node:path，core/errors 的 fail/EXIT。
 * [OUTPUT]: 对外提供 resolveInside(root, from, target) → 真实路径 | null（离开 root）、assertLinksInside(root, dir?)（目录下每个符号链接都落在 root 内，否则抛 ARCHIVE_UNSAFE）、unsafeLink(path)。
 * [POS]: store 解包层的真实路径检查；extract 落地每个链接前、复制前与提升到安装目录前都经这里。
 *        只按文字拼路径会漏掉“链接经过链接”：d/up → .. 之后，d/up/x 的 .. 已经不是 d。这里按 POSIX.1-2017 §4.13 Pathname Resolution 逐级走磁盘上真实的链接，
 *        途中任何一步离开 root 就算离开，不管最后有没有绕回来。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { EXIT, fail } from '../core/errors.mjs';

const WIN = process.platform === 'win32';
const SEPARATOR = WIN ? /[\\/]+/ : /\/+/;
const absolute = (p) => path.isAbsolute(p) || (WIN && /^[A-Za-z]:/.test(p));
/* 一次解析最多跟随的链接数，与 Linux 相同（path_resolution(7)）；超过视为循环 */
const MAX_LINKS = 40;
/* 不是链接或还不存在：Windows 对普通文件的 readlink 报 UNKNOWN */
const NOT_A_LINK = new Set(['EINVAL', 'ENOENT', 'ENOTDIR', 'UNKNOWN']);

const inside = (root, p) => p === root || p.startsWith(root + path.sep);

async function linkTarget(p) {
  try { return await fs.readlink(p); } catch (e) {
    if (NOT_A_LINK.has(e.code)) return null;
    throw e;
  }
}

/** 从 from 出发解析 target；root 与 from 必须已是真实路径。还不存在的部分按原名接上。 */
export async function resolveInside(root, from, target, budget = { links: MAX_LINKS }) {
  if (absolute(target)) return null;
  let at = from;
  for (const part of target.split(SEPARATOR)) {
    if (!part || part === '.') continue;
    const next = path.join(at, part);
    const link = part === '..' ? null : await linkTarget(next);
    if (link !== null && budget.links-- === 0) return null;
    at = link === null ? next : await resolveInside(root, at, link, budget);
    if (at === null || !inside(root, at)) return null;
  }
  return at;
}

export const unsafeLink = (p) => fail('ARCHIVE_UNSAFE', `link escapes target: ${p}`, { exit: EXIT.VERIFY });

export async function assertLinksInside(root, dir = root) {
  const pending = [dir];
  while (pending.length) {
    const at = pending.pop();
    for (const e of await fs.readdir(at, { withFileTypes: true })) {
      if (e.isDirectory()) pending.push(path.join(at, e.name));
      else if (e.isSymbolicLink() && await resolveInside(root, at, e.name) === null) throw unsafeLink(path.join(at, e.name));
    }
  }
}
