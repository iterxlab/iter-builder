/**
 * [INPUT]: 自身 package.json、bin/src 普通文件与 Node 文件/摘要原语。
 * [OUTPUT]: runtimeInfo() → Promise<{schema, apiVersion, package, implementation, features}>。
 * [POS]: 无上下文、无安装/构建/联网的实现身份；按 package-runtime/v1 原始字节计算，不缓存可变源码。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXIT, IterError } from './core/errors.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const FEATURES = ['build.lockedLibraries', 'home.windowsAscii', 'simulation.artifact', 'simulation.bus-gates', 'simulation.capabilities.v1', 'simulation.deepSleep', 'simulation.device-description.v1', 'simulation.lightSleep', 'simulation.restarts', 'simulation.seed', 'signal.abort'];

const EXCLUDED = new Set(['node_modules', '.git', 'AGENTS.md', 'CLAUDE.md']);

function unsupportedEntry(relative) {
  return new IterError('RUNTIME_IDENTITY_UNSUPPORTED', `runtime identity requires regular files and directories: ${relative}`, {
    exit: EXIT.ENV, details: { path: relative }, fix: 'use a package runtime without symbolic links or special files inside bin/src or at package.json',
  });
}

async function walkRuntimeDir(relative, absDir, files) {
  const entries = await fs.readdir(absDir, { withFileTypes: true });
  let subdirs = null;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (EXCLUDED.has(e.name)) continue;
    const childRel = `${relative}/${e.name}`;
    if (e.isSymbolicLink()) throw unsupportedEntry(childRel);
    if (e.isFile()) { files.push(childRel); continue; }
    if (e.isDirectory()) {
      (subdirs ??= []).push(walkRuntimeDir(childRel, path.join(absDir, e.name), files));
      continue;
    }
    throw unsupportedEntry(childRel);
  }
  if (subdirs) await Promise.all(subdirs);
}

/** 不跟随运行树内的链接：省略它会让可执行内容从身份里消失，因此明确拒绝。 */
async function runtimeFiles(relative, files) {
  const entry = path.join(ROOT, relative);
  const stat = await fs.lstat(entry);
  if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw unsupportedEntry(relative);
  if (stat.isFile()) { files.push(relative); return; }
  await walkRuntimeDir(relative, entry, files);
}

/** 包版本是发布标识；apiVersion 是兼容合同；digest 标识本次实际运行树。 */
export async function runtimeInfo() {
  try {
    const files = [];
    await Promise.all(['package.json', 'bin', 'src'].map((relative) => runtimeFiles(relative, files)));
    const sorted = files.sort();
    const buffers = await Promise.all(sorted.map((relative) => fs.readFile(path.join(ROOT, relative))));
    const hash = createHash('sha256');
    let metadata;
    for (let i = 0; i < sorted.length; i++) {
      const relative = sorted[i];
      const bytes = buffers[i];
      hash.update(relative).update('\0').update(bytes).update('\0');
      if (relative === 'package.json') metadata = JSON.parse(bytes.toString('utf8'));
    }
    if (metadata?.name !== '@iterx/builder' || typeof metadata.version !== 'string' || !metadata.version) {
      throw new Error('package.json must identify @iterx/builder with a nonempty version');
    }
    return {
      schema: 'iterb.runtime/1', apiVersion: 1,
      package: { name: metadata.name, version: metadata.version },
      implementation: { algorithm: 'sha256', scope: 'package-runtime/v1', digest: hash.digest('hex') },
      features: [...FEATURES],
    };
  } catch (cause) {
    if (cause instanceof IterError) throw cause;
    throw new IterError('RUNTIME_IDENTITY_READ_FAILED', `cannot read runtime identity: ${cause.message}`, { exit: EXIT.ENV, cause });
  }
}
