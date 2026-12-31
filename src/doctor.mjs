/**
 * [INPUT]: 依赖 core/config、core/mirror、core/proc、store/hosts、store/install、store/indexes，复用 arduino 平台配方与 macOS Python 探针。
 * [OUTPUT]: 对外提供 runDoctor(ctx) → {ok, host, home, checks[]}。
 * [POS]: src 的环境体检；Node 版本、宿主、可写目录、系统 tar（bz2/xz）、索引缓存、已装平台、Apple 芯片上的 Rosetta、下载镜像——逐项给出可执行的修复建议。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { findPython, imagePythonTools } from './arduino/macos-python.mjs';
import { loadPlatformProperties } from './arduino/platform.mjs';
import { applyHost, PropertyMap } from './arduino/properties.mjs';
import { arduinoDataRoots, dirs } from './core/config.mjs';
import { mirrorMode } from './core/mirror.mjs';
import { run } from './core/proc.mjs';
import { hostId } from './store/hosts.mjs';
import { loadCatalog } from './store/indexes.mjs';
import { listInstalledPlatforms } from './store/install.mjs';
import { VERSION } from './version.mjs';

async function check(name, fn) {
  try { const detail = await fn(); return { name, ok: true, detail }; }
  catch (e) { return { name, ok: false, detail: e.message, fix: e.fix }; }
}

function need(cond, msg, fix) { if (!cond) throw Object.assign(new Error(msg), { fix }); }

export async function runDoctor(ctx) {
  const d = dirs(ctx.env);
  const installed = listInstalledPlatforms(ctx);
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  const checks = await Promise.all([
    check('node', async () => { const [m] = process.versions.node.split('.').map(Number); need(m >= 20, `Node ${process.versions.node} < 20`, 'install Node.js 22 LTS'); return `${process.versions.node} (${hostId()})`; }),
    check('home', async () => { await fs.mkdir(d.home, { recursive: true }); await fs.access(d.home, fs.constants.W_OK); return d.home; }),
    check('tar', async () => { const r = await run(tar, ['--version'], { timeoutMs: 5000 }); need(r.code === 0, 'system tar not found', 'install tar (needed for .tar.bz2/.tar.xz packages)'); return r.stdout.split('\n')[0]; }),
    check('indexes', async () => { const c = await loadCatalog(ctx); return `${c.packages.size} packagers from ${ctx.cfg.indexes.length - c.missing.length}/${ctx.cfg.indexes.length} indexes`; }),
    check('platforms', async () => { const l = await installed; return l.length ? l.map((p) => `${p.id}@${p.version}`).join(', ') : 'none installed yet (iterb install <vendor:arch>)'; }),
    check('rosetta', async () => {
      if (!(process.platform === 'darwin' && process.arch === 'arm64')) return 'not needed on this host';
      const r = await run('arch', ['-x86_64', '/usr/bin/true'], { timeoutMs: 10_000 });
      need(r.code === 0, 'Rosetta 2 is not installed (Arduino AVR/SAMD toolchains are x86_64)', 'softwareupdate --install-rosetta --agree-to-license');
      return 'installed (x86_64 toolchains such as avr-gcc run under Rosetta, exactly like the Arduino IDE)';
    }),
    check('mirror', async () => `${mirrorMode(ctx.env)}${ctx.env.ITERB_MIRRORS ? ` + ${ctx.env.ITERB_MIRRORS}` : ''} (ITERB_MIRROR=auto|cn|off)`),
    check('reuse', async () => (ctx.cfg.reuseArduino ? `read-only reuse of ${arduinoDataRoots(ctx.env).join(', ')}` : 'disabled')),
  ]);
  if (process.platform === 'darwin') {
    for (const { dir } of await installed.catch(() => [])) {
      const platform = await loadPlatformProperties(dir).catch(() => null);
      if (!platform) {
        checks.push({ name: 'platform recipes', ok: false, detail: 'Cannot read the installed platform recipes' });
        break;
      }
      const props = new PropertyMap(applyHost(platform));
      if (!imagePythonTools(props, props.keys()).size) continue;
      checks.push(await check('python3', async () => {
        await findPython(ctx.signal);
        return 'Python 3 available for image generation';
      }));
      break;
    }
  }
  return { ok: checks.every((c) => c.ok), version: VERSION, host: hostId(), home: d.home, checks };
}
