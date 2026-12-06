#!/usr/bin/env node
/**
 * [INPUT]: 依赖 ../src/cli.mjs 的 main。
 * [OUTPUT]: `iterb` 可执行入口。
 * [POS]: bin 的唯一入口；检查 Node 版本，配置了 HTTP(S)_PROXY 时以 NODE_USE_ENV_PROXY=1 重启自身，让内置 fetch 走代理（信号转发给子进程）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { spawn } from 'node:child_process';
import os from 'node:os';
import process from 'node:process';

const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 20 || (major === 20 && minor < 19)) {
  process.stderr.write(`error ENV_NODE_TOO_OLD: iterb needs Node.js >= 20.19.0 (found ${process.versions.node})\nfix: install Node.js 22 LTS from https://nodejs.org\n`);
  process.exit(3);
}

/* 本地/信息类命令不联网，跳过代理重执行免双进程开销 */
const NO_NETWORK_CMDS = new Set(['--version', 'version', '--help', '-h', 'help', 'list', 'boards', 'ports', 'new', 'gc']);
const firstArg = process.argv[2];
const skipProxyReexec = !firstArg || NO_NETWORK_CMDS.has(firstArg) || process.argv.includes('--help') || process.argv.includes('-h');

/* 内置 fetch 只在 Node 22.21+/24+ 且 NODE_USE_ENV_PROXY=1 时读取代理环境变量 */
const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
const proxyCapable = major >= 24 || (major === 22 && minor >= 21);
if (!skipProxyReexec && proxy && proxyCapable && process.env.NODE_USE_ENV_PROXY === undefined && process.env.ITERB_NO_PROXY_REEXEC !== '1') {
  /* 信号转发给子进程、自己不因信号退出：按 PID 发来的 SIGINT/SIGTERM（IDE、agent）也能让子进程体面收尾，不留孤儿 */
  const child = spawn(process.execPath, ['--disable-warning=UNDICI-EHPA', ...process.argv.slice(1)], {
    stdio: 'inherit', env: { ...process.env, NODE_USE_ENV_PROXY: '1' },
  });
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => child.kill(sig));
  child.on('exit', (code, sig) => process.exit(code ?? (sig ? 128 + (os.constants.signals[sig] ?? 1) : 1)));
} else {
  const { main } = await import('../src/cli.mjs');
  process.exitCode = await main(process.argv.slice(2));
}

