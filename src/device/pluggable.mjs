/**
 * [INPUT]: 依赖 node:child_process，store/install 的 ensureTool/packageRoots，store/indexes 的 findInCatalog（Arduino 主索引没取到时补取一次）。
 * [OUTPUT]: 对外提供 builtinToolDep(ctx, name) → {packager:'builtin', name, version}（已装取最新，否则取索引最新）、
 *           ensureBuiltinTool(ctx, name) → 可执行路径、PluggableClient（send/expect/close）。
 * [POS]: device 的 Arduino pluggable 协议客户端；serial-discovery 与 serial-monitor 都是 stdin/stdout 上的 JSON 消息流，
 *        用官方 builtin 工具获得三平台一致、零原生依赖的串口能力。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fail, EXIT } from '../core/errors.mjs';
import { killTree } from '../core/proc.mjs';
import { compareVersions, findInCatalog } from '../store/indexes.mjs';
import { ensureTool, packageRoots } from '../store/install.mjs';

async function installedVersions(ctx, name) {
  const out = [];
  for (const root of packageRoots(ctx)) {
    for (const v of await fs.readdir(path.join(root, 'builtin', 'tools', name)).catch(() => [])) out.push(v);
  }
  return out.sort(compareVersions);
}

/** builtin:<name> 要用的版本：最新已装版本；没有就取索引里的最新版。 */
export async function builtinToolDep(ctx, name) {
  let version = (await installedVersions(ctx, name)).at(-1);
  if (!version) {
    version = await findInCatalog(ctx, (c) => (c.packages.get('builtin')?.tools ?? [])
      .filter((t) => t.name === name).map((t) => t.version).sort(compareVersions).at(-1) ?? null, { subject: `tool builtin:${name}` });
    if (!version) throw fail('TOOL_UNKNOWN', `builtin:${name} not found in the Arduino index`, { exit: EXIT.ENV, fix: 'iterb update' });
  }
  return { packager: 'builtin', name, version };
}

/** builtin:<name> 最新已装版本；没有就从索引装最新版。 */
export async function ensureBuiltinTool(ctx, name) {
  const tool = await ensureTool(ctx, await builtinToolDep(ctx, name));
  return path.join(tool.dir, process.platform === 'win32' ? `${name}.exe` : name);
}

/* 从字节流里逐个切出顶层 JSON 对象（字符串内的花括号不计数） */
function* jsonObjects(state, chunk) {
  for (const ch of chunk) {
    state.buf += ch;
    if (state.str) { if (state.esc) state.esc = false; else if (ch === '\\') state.esc = true; else if (ch === '"') state.str = false; continue; }
    if (ch === '"') state.str = true;
    else if (ch === '{') state.depth++;
    else if (ch === '}' && --state.depth === 0) { const s = state.buf.slice(state.buf.indexOf('{')); state.buf = ''; yield JSON.parse(s); }
  }
}

export class PluggableClient {
  constructor(exe) {
    this.proc = spawn(exe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.queue = []; this.waiters = []; this.state = { buf: '', depth: 0, str: false, esc: false };
    this.proc.stdout.setEncoding('utf8').on('data', (c) => { for (const m of jsonObjects(this.state, c)) this.push(m); });
    this.proc.on('error', (e) => this.push({ eventType: 'error', message: e.message }));
    this.proc.on('close', () => this.push({ eventType: 'closed' }));
  }
  push(m) { const w = this.waiters.shift(); if (w) w(m); else this.queue.push(m); }
  next(timeoutMs = 10_000) {
    if (this.queue.length) return Promise.resolve(this.queue.shift());
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(fail('DISCOVERY_TIMEOUT', 'pluggable tool did not answer', { exit: EXIT.ENV })), timeoutMs);
      this.waiters.push((m) => { clearTimeout(t); resolve(m); });
    });
  }
  /** 发一行命令，等待指定 eventType 的回应；message 非 OK 视为失败。 */
  async call(line, eventType, timeoutMs) {
    this.proc.stdin.write(`${line}\n`);
    for (;;) {
      const m = await this.next(timeoutMs);
      if (m.eventType === 'closed' || m.eventType === 'error') throw fail('PLUGGABLE_FAILED', `${line}: ${m.message ?? 'tool exited'}`, { exit: EXIT.ENV });
      if (m.eventType !== eventType) continue;
      if (m.error || (m.message && m.message !== 'OK' && eventType !== 'list')) throw fail('PLUGGABLE_FAILED', `${line}: ${m.message}`, { exit: EXIT.ENV });
      return m;
    }
  }
  close() { try { this.proc.stdin.write('QUIT\n'); } catch { /* 已退出 */ } setTimeout(() => killTree(this.proc), 500).unref(); }
}
