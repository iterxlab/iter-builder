/**
 * [INPUT]: 依赖 core/fsx 的 readJson/writeJsonAtomic，core/errors。
 * [OUTPUT]: 对外提供 LOCK_FILE、readLock(sketchDir)、lockedVersion(lock, fqbn)、checkLock(lock, result)、writeLock(sketchDir, result)。
 * [POS]: build 的可复现锚点；iterb.lock.json 固定平台版本、工具闭包与库版本，构建前取版本、构建后核对，漂移即诚实失败；显式 lockedLibraries 覆盖旧库锁时仅核对平台/工具。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import path from 'node:path';
import { fail, EXIT } from '../core/errors.mjs';
import { readJson, writeJsonAtomic } from '../core/fsx.mjs';

export const LOCK_FILE = 'iterb.lock.json';
const base = (fqbn) => fqbn.split(':').slice(0, 2).join(':');

export function readLock(sketchDir) {
  return readJson(path.join(sketchDir, LOCK_FILE), null);
}

/** 锁里记录的平台版本（仅当锁与本次 FQBN 属于同一平台时生效）。 */
export function lockedVersion(lock, fqbn) {
  return lock && base(lock.fqbn) === base(fqbn) ? lock.platform.version : undefined;
}

function snapshot(result) {
  return {
    schema: 1, fqbn: result.fqbn,
    platform: { id: result.platform.id, version: result.platform.version },
    tools: [...result.tools].sort(),
    libraries: result.libraries.map((l) => ({ name: l.name, version: l.version })).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

/** 构建结果与锁比对：平台、工具、库任一漂移都报 LOCK_MISMATCH。 */
export function checkLock(lock, result, { libraries = true } = {}) {
  if (!lock || base(lock.fqbn) !== base(result.fqbn)) return;
  const now = snapshot(result);
  const diff = ['platform', 'tools', ...(libraries ? ['libraries'] : [])].filter((k) => JSON.stringify(lock[k]) !== JSON.stringify(now[k]));
  if (diff.length) {
    throw fail('LOCK_MISMATCH', `build differs from ${LOCK_FILE} in: ${diff.join(', ')}`, {
      exit: EXIT.VERIFY, details: { locked: lock, actual: now }, fix: `install the locked versions, or accept the change with: iterb build --lock`,
    });
  }
}

export async function writeLock(sketchDir, result) {
  const file = path.join(sketchDir, LOCK_FILE);
  await writeJsonAtomic(file, snapshot(result));
  return file;
}
