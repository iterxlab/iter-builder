/**
 * [INPUT]: 依赖 core/jobs 的 COMPILER_PEAK_BYTES/defaultJobs/buildJobs，core/config 的 loadConfig。
 * [OUTPUT]: 缺省构建并发数的回归：空闲内存少时按 ⌊空闲 / 编译器峰值⌋ 降下来、不超过核数、至少 1；显式 ITERB_JOBS / config.json 的 jobs 优先；没给时配置是 null。
 * [POS]: 离线单元测试（npm test）；以前缺省是逻辑核数，冷构建时 12 路编译器约 7 GB，8–16 GB 的机器内存不足。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { loadConfig } from '../src/core/config.mjs';
import { buildJobs, COMPILER_PEAK_BYTES, defaultJobs } from '../src/core/jobs.mjs';

const GB = 1024 ** 3;

test('default jobs drop with free memory: floor(free / compiler peak), never above the CPU count', () => {
  assert.equal(COMPILER_PEAK_BYTES, 800 * 1024 ** 2);
  assert.equal(defaultJobs({ cpus: 12, freeBytes: 64 * GB }), 12, 'plenty of memory: one per CPU');
  assert.equal(defaultJobs({ cpus: 12, freeBytes: 6 * GB }), 7, '6 GiB free / 800 MiB');
  assert.equal(defaultJobs({ cpus: 12, freeBytes: 3 * GB }), 3);
  assert.equal(defaultJobs({ cpus: 2, freeBytes: 6 * GB }), 2, 'the CPU count still caps it');
});

test('default jobs are at least 1, even with almost no free memory', () => {
  assert.equal(defaultJobs({ cpus: 12, freeBytes: 100 * 1024 ** 2 }), 1);
  assert.equal(defaultJobs({ cpus: 12, freeBytes: 0 }), 1);
  assert.equal(buildJobs(null, { cpus: 8, freeBytes: 0 }), 1);
});

test('an explicit job count wins over the memory-based default', () => {
  assert.equal(buildJobs(12, { cpus: 12, freeBytes: 0 }), 12);
  assert.equal(buildJobs(3, { cpus: 12, freeBytes: 64 * GB }), 3);
  assert.equal(buildJobs(null, { cpus: 12, freeBytes: 2 * GB }), 2);
  // Without a probe the default reads this machine once: a valid count, within the CPU count.
  const live = buildJobs(null);
  assert.ok(Number.isInteger(live) && live >= 1 && live <= os.availableParallelism(), String(live));
});

test('loadConfig: ITERB_JOBS and config.json jobs are explicit, otherwise jobs is null (decided at build start)', async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'iterb-jobs-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  assert.equal((await loadConfig({ ITERB_HOME: home })).jobs, null);
  assert.equal((await loadConfig({ ITERB_HOME: home, ITERB_JOBS: '5' })).jobs, 5);
  await writeFile(path.join(home, 'config.json'), JSON.stringify({ jobs: 3 }));
  assert.equal((await loadConfig({ ITERB_HOME: home })).jobs, 3);
  assert.equal((await loadConfig({ ITERB_HOME: home, ITERB_JOBS: '9' })).jobs, 9, 'the environment wins over config.json');
});
