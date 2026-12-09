/**
 * [INPUT]: 依赖 src/sim/engines/espemu 的 espEmuModule/runEspEmu、src/context 的 createContext、core/fsx 的 sha256 与 node:child_process。
 * [OUTPUT]: esp-emu 包装模块加载的离线回归：首次在工具目录生成内容寻址 esp_emu.iterb-wrapped.<sha256前12位>.mjs 并经 file:// 导入，
 *           后续冷进程直接复用不重写；内容被改写时原子修复重写；CONSOLE_BINDING / __iterbSetLog 正常拦截日志且不进 stdout；
 *           并发调用只初始化一次且返回同一模块实例；工具目录不可写时无感回退 data: URL；
 *           WasmEmulator.prototype 上带默认参数或 (...args) 包装的方法完整保留全部实参（不按 fn.length 截断）。
 * [POS]: test 的仿真引擎加载单测；离线假模块，不需要下载真实 WASM。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createContext } from '../src/context.mjs';
import { sha256 } from '../src/core/fsx.mjs';
import { espEmuModule, runEspEmu } from '../src/sim/engines/espemu.mjs';

const execFileAsync = promisify(execFile);
const ESPEMU_MODULE_URL = pathToFileURL(path.resolve('src/sim/engines/espemu.mjs')).href;
const CONTEXT_MODULE_URL = pathToFileURL(path.resolve('src/context.mjs')).href;

const CONSOLE_BINDING = [
  'let __iterbLog = null; export const __iterbSetLog = (f) => { __iterbLog = f; };',
  'const console = { log: (v) => __iterbLog?.("log", v), info: (v) => __iterbLog?.("log", v), warn: (v) => __iterbLog?.("warn", v), error: (v) => __iterbLog?.("error", v) };',
  '',
].join('\n');

const FAKE_JS = `
export let initCalls = 0;
export let lastWasmLen = 0;
export function emitAll() {
  console.log('hello-log');
  console.warn('hello-warn');
  console.error('hello-err');
}
export class WasmEmulator {
  constructor(chip) { this.chip = chip; }
}
export default async function init({ module_or_path }) {
  initCalls++;
  await new Promise((r) => setTimeout(r, 40));
  lastWasmLen = module_or_path.length;
}
`;

async function makeFakeHome(t, jsText = FAKE_JS) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-espemu-load-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const pkgDir = path.join(home, 'packages', 'espressif', 'tools', 'esp-emu-wasm', '1.3.0', 'www', 'pkg');
  await fs.mkdir(pkgDir, { recursive: true });
  await fs.writeFile(path.join(pkgDir, 'esp_emu.js'), jsText, 'utf8');
  await fs.writeFile(path.join(pkgDir, 'esp_emu_bg.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
  const hash = sha256(CONSOLE_BINDING + jsText).slice(0, 12);
  const wrapped = path.join(pkgDir, `esp_emu.iterb-wrapped.${hash}.mjs`);
  const ctx = await createContext({ env: { ITERB_HOME: home, ITERB_REUSE_ARDUINO: '0' }, quiet: true, fetch() { throw new Error('offline'); } });
  return { home, pkgDir, wrapped, hash, ctx };
}

test('espemu writes content-addressed wrapped .mjs once, reuses it across processes, and repairs mismatched content', async (t) => {
  const { home, pkgDir, wrapped, ctx } = await makeFakeHome(t);
  const mod = await espEmuModule(ctx);
  assert.equal(mod.initCalls, 1);
  assert.equal(mod.lastWasmLen, 8);
  const st1 = await fs.stat(wrapped);
  assert.equal(await fs.readFile(wrapped, 'utf8'), CONSOLE_BINDING + FAKE_JS);

  /* 验证 CONSOLE_BINDING 与 __iterbSetLog 正常拦截日志 */
  const seen = [];
  mod.__iterbSetLog((level, value) => seen.push([level, value]));
  mod.emitAll();
  assert.deepEqual(seen, [['log', 'hello-log'], ['warn', 'hello-warn'], ['error', 'hello-err']]);

  /* 冷子进程再次加载：内容一致时不重写包装文件 */
  const fixedTime = new Date(Date.now() - 60_000);
  await fs.utimes(wrapped, fixedTime, fixedTime);
  const beforeMtime = (await fs.stat(wrapped)).mtimeMs;
  const probeScript = `
    import { createContext } from ${JSON.stringify(CONTEXT_MODULE_URL)};
    import { espEmuModule } from ${JSON.stringify(ESPEMU_MODULE_URL)};
    const ctx = await createContext({ env: { ITERB_HOME: ${JSON.stringify(home)}, ITERB_REUSE_ARDUINO: '0' }, quiet: true });
    const mod = await espEmuModule(ctx);
    const logs = [];
    mod.__iterbSetLog((l, v) => logs.push([l, v]));
    mod.emitAll();
    process.stdout.write(JSON.stringify({ initCalls: mod.initCalls, lastWasmLen: mod.lastWasmLen, logs }));
  `;
  const run1 = await execFileAsync(process.execPath, ['--input-type=module', '-e', probeScript]);
  const res1 = JSON.parse(run1.stdout);
  assert.equal(res1.initCalls, 1);
  assert.equal(res1.lastWasmLen, 8);
  assert.deepEqual(res1.logs, [['log', 'hello-log'], ['warn', 'hello-warn'], ['error', 'hello-err']]);
  assert.equal((await fs.stat(wrapped)).mtimeMs, beforeMtime, 'matching wrapped module is reused without rewriting');
  assert.ok(st1.size > 0);
  const wrappedFiles = (await fs.readdir(pkgDir)).filter((n) => n.startsWith('esp_emu.iterb-wrapped.'));
  assert.deepEqual(wrappedFiles, [path.basename(wrapped)]);

  /* 包装文件内容不匹配时：冷子进程原子修复覆写 */
  await fs.writeFile(wrapped, '// corrupted content\n', 'utf8');
  const run2 = await execFileAsync(process.execPath, ['--input-type=module', '-e', probeScript]);
  assert.equal(JSON.parse(run2.stdout).initCalls, 1);
  assert.equal(await fs.readFile(wrapped, 'utf8'), CONSOLE_BINDING + FAKE_JS);
});

test('espemu concurrent espEmuModule calls share a single module initialization', async (t) => {
  const { ctx } = await makeFakeHome(t);
  const [a, b, c] = await Promise.all([espEmuModule(ctx), espEmuModule(ctx), espEmuModule(ctx)]);
  assert.equal(a, b);
  assert.equal(b, c);
  assert.equal(a.initCalls, 1);
});

test('espemu falls back to data: URL import when the wrapped path cannot be written', async (t) => {
  const { wrapped, ctx } = await makeFakeHome(t);
  /* 用同名目录占住包装文件路径：在 Windows 与 Linux（含 root）下都会使读写该文件失败，稳定触发 data: URL 回退 */
  await fs.mkdir(wrapped, { recursive: true });
  const mod = await espEmuModule(ctx);
  assert.equal(mod.initCalls, 1);
  assert.equal(mod.lastWasmLen, 8);
  const seen = [];
  mod.__iterbSetLog((level, value) => seen.push([level, value]));
  mod.emitAll();
  assert.deepEqual(seen, [['log', 'hello-log'], ['warn', 'hello-warn'], ['error', 'hello-err']]);
  assert.ok((await fs.stat(wrapped)).isDirectory(), 'blocking directory was left untouched');
});

test('espemu wrapper forwards all arguments for default-parameter and rest-(...args) prototype methods', async (t) => {
  const PROBE_JS = `
export const recorded = { bootArgs: null, fwArgs: null, multiArgs: [] };
export class WasmEmulator {
  constructor(chip) { this.chip = chip; this._cycles = 0; }
  has_default_rom() { return true; }
  load_default_rom() {}
  set_boot_from_rom(v = false) { recorded.bootArgs = [v]; }
  load_firmware(...args) { recorded.fwArgs = args.map((x) => x.length); }
  cycles() { return this._cycles; }
  cycles_per_us() { return 16; }
  faulted() { return false; }
  needs_restart() { return false; }
  gpio_state() { return [0, 0]; }
  probe(a = 0) { recorded.multiArgs.push(Array.from(arguments)); return a; }
  run_until(n) {
    this._cycles += n;
    this.probe();
    this.probe(1);
    this.probe(1, 2);
    this.probe(1, 2, 3);
    this.probe(1, 2, 3, 4);
    return 'ok\\n';
  }
  free() {}
}
export default async function init() {}
`;
  const { home, ctx } = await makeFakeHome(t, PROBE_JS);
  const mod = await espEmuModule(ctx);
  /* 模拟剖析脚本按 espemu.mjs 契约用 (...args)（fn.length === 0）包裹原型方法 */
  const origRunUntil = mod.WasmEmulator.prototype.run_until;
  const wrappedCalls = [];
  mod.WasmEmulator.prototype.run_until = function (...args) {
    wrappedCalls.push(args);
    return origRunUntil.apply(this, args);
  };
  const flash = path.join(home, 'firmware.bin');
  await fs.writeFile(flash, Buffer.alloc(16, 0xaa));
  const res = await runEspEmu({ ctx, chip: 'esp32c3', flashImage: flash, durationMs: 1 });
  assert.equal(res.simulatedMs, 1);
  assert.equal(res.serial, 'ok\n');
  assert.deepEqual(mod.recorded.bootArgs, [true], 'default-param method receives explicit argument');
  assert.deepEqual(mod.recorded.fwArgs, [16], 'rest-param method receives full argument');
  assert.deepEqual(wrappedCalls, [[16_000]], 'prototype (...args) wrapper receives asked cycles');
  assert.deepEqual(mod.recorded.multiArgs, [[], [1], [1, 2], [1, 2, 3], [1, 2, 3, 4]], 'all 0..4+ arities forwarded intact');
});
