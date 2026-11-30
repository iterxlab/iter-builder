#!/usr/bin/env node
/**
 * [INPUT]: 命令行参数原样交给 node --test（测试文件与 --test-concurrency 等选项）。
 * [OUTPUT]: 在 ITERB_E2E=1 下跑 node --test，退出码与它相同（被信号结束时为 1）；没设 ITERB_CACHE_LIMIT 时给子进程 E2E_CACHE_LIMIT（见下）。
 * [POS]: scripts 的端到端测试入口；package.json 的 test:e2e、test:e2e:data、test:sim 经它启动。
 *        以前脚本写成 POSIX 的 `ITERB_E2E=1 node --test …`，Windows 上 npm 用 cmd.exe 执行脚本，cmd 不认行首的环境变量赋值（“'ITERB_E2E' 不是内部或外部命令”），
 *        npm run test:sim 在 Windows 上直接失败；环境变量改由这里经 spawn 的 env 设置，不依赖 shell，也不引入 cross-env。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
/* 端到端测试的缓存容量：iterb 缺省 2 GiB（src/core/config.mjs 的 DEFAULT_CACHE_LIMIT，够一个项目日常用），而 test:sim 一遍要的构建目录 + 目标文件约 5.7 GB
 * （2026-11-29 在 379 项的 test:sim 上不设上限冷跑一遍实测：用到的构建目录 4.9 GB / 322 个，目标文件 0.8 GB，发现缓存 8 MB）。上限比这小时最近最少使用淘汰在一遍之内
 * 就把先编的固件与库目标文件挤掉，后面的用例、下一遍全量都从头编（C6 的 FastLED 用例缓存在时 0.9 s，被挤掉后 76 s）。
 * 构建身份含替身源文件的绝对路径（src/build/index.mjs 的 identityOf），主检出与一个工作树各存一套，所以给两套的量。显式设了 ITERB_CACHE_LIMIT 时照它 */
const E2E_CACHE_LIMIT = '12G';
const env = { ...process.env, ITERB_E2E: '1', ITERB_CACHE_LIMIT: process.env.ITERB_CACHE_LIMIT ?? E2E_CACHE_LIMIT };
const r = spawnSync(process.execPath, ['--test', ...process.argv.slice(2)], { cwd: ROOT, stdio: 'inherit', env });
if (r.error) throw r.error;
process.exit(r.status ?? 1);
