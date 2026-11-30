/**
 * [INPUT]: 依赖 ../package.json。
 * [OUTPUT]: 对外提供 VERSION。
 * [POS]: src 的版本常量；唯一来源是 package.json，避免两处版本号漂移。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { readFileSync } from 'node:fs';

export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
