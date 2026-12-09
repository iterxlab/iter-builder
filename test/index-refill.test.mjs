/**
 * [INPUT]: 依赖 src/store/indexes.mjs 的 loadCatalog、src/store/install.mjs 的 pendingPlatformArchive / ensureTool、
 *          src/device/pluggable.mjs 的 builtinToolDep；假 fetch 提供两份索引，不联网。
 * [OUTPUT]: 索引缺失补取与瞬时重试的离线回归：首次拉取部分失败后，查不到的平台 / builtin 工具会补取缺的索引（已缓存的不重取）再查；
 *           补取仍失败报 INDEX_UNAVAILABLE 并列出失败源与原因（同一上下文只补取一次）；索引齐全时查不到照旧 PLATFORM_UNKNOWN / TOOL_UNKNOWN 且不联网；
 *           查得到时不联网；补取中取消抛 ABORTED；单源瞬时 503 / 内部超时重试成功，全部超时报 timed out（不透传 The operation was aborted）。
 * [POS]: test 的索引层测试；对应 2026-11 观察到的“首次只取到 2/16 份索引后永远 PLATFORM_UNKNOWN”。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { builtinToolDep } from '../src/device/pluggable.mjs';
import { loadCatalog } from '../src/store/indexes.mjs';
import { ensureTool, pendingPlatformArchive } from '../src/store/install.mjs';

const A = 'https://a.test/package_a_index.json';
const B = 'https://b.test/package_b_index.json';
const platform = (architecture, version) => ({
  name: architecture, architecture, version, url: `https://dl.test/${architecture}-${version}.tar.gz`,
  archiveFileName: `${architecture}-${version}.tar.gz`, checksum: 'SHA-256:00', size: '1234', toolsDependencies: [],
});
const INDEXES = {
  [A]: { packages: [{ name: 'avendor', platforms: [platform('aarch', '1.0.0')], tools: [] }] },
  [B]: {
    packages: [
      { name: 'esp32', platforms: [platform('esp32', '3.3.11')], tools: [{ name: 'xtensa-gcc', version: '1', systems: [] }] },
      { name: 'builtin', tools: [{ name: 'serial-discovery', version: '1.4.1', systems: [] }] },
    ],
  },
};

const quietLog = { step() {}, info() {}, warn() {}, verbose() {}, progress() {} };

/* 假网络：down 里的 URL 返回 503，其余返回对应索引；calls 记下每次请求的 URL */
function network({ down = [] } = {}) {
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    if (down.includes(url) || !INDEXES[url]) return new Response('unavailable', { status: 503 });
    return Response.json(INDEXES[url]);
  };
  return { calls, fetch };
}

const ctxOf = (home, fetch, extra = {}) => ({
  env: { ITERB_HOME: home, ITERB_RETRY_BASE_MS: '0' }, cfg: { indexes: [A, B], reuseArduino: false }, log: quietLog, fetch, ...extra,
});

/* 首次使用时 B 没取到：缓存里只有 A（复现“只取到部分索引”的现场） */
async function partialHome() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-refill-'));
  const net = network({ down: [B] });
  const catalog = await loadCatalog(ctxOf(home, net.fetch));
  assert.deepEqual(catalog.missing, [B]);
  assert.deepEqual(catalog.failed.map((f) => f.url), [B]);
  return home;
}

test('partial cache: a platform from a never-fetched index is refetched and resolved, cached indexes are not refetched', async () => {
  const home = await partialHome();
  const net = network();
  const ctx = ctxOf(home, net.fetch);
  const plan = await pendingPlatformArchive(ctx, { vendor: 'esp32', arch: 'esp32', version: '3.3.11' });
  assert.deepEqual(plan, [{ name: 'esp32:esp32@3.3.11', fileName: 'esp32-3.3.11.tar.gz', size: 1234 }]);
  assert.deepEqual(net.calls, [B], 'only the missing index is fetched');
  /* 之后的上下文：全部已缓存，查得到 / 查不到都不联网 */
  const later = network();
  const ctx2 = ctxOf(home, later.fetch);
  assert.equal((await pendingPlatformArchive(ctx2, { vendor: 'esp32', arch: 'esp32', version: '3.3.11' })).length, 1);
  await assert.rejects(pendingPlatformArchive(ctx2, { vendor: 'nope', arch: 'nope' }), (e) => e.code === 'PLATFORM_UNKNOWN');
  assert.deepEqual(later.calls, []);
});

test('partial cache: a platform found in a cached index does not touch the network', async () => {
  const home = await partialHome();
  const net = network();
  const plan = await pendingPlatformArchive(ctxOf(home, net.fetch), { vendor: 'avendor', arch: 'aarch' });
  assert.equal(plan[0].name, 'avendor:aarch@1.0.0');
  assert.deepEqual(net.calls, []);
});

test('partial cache: when the refetch fails again the error is INDEX_UNAVAILABLE naming the failed source, fetched once per context', async () => {
  const home = await partialHome();
  const net = network({ down: [B] });
  const ctx = ctxOf(home, net.fetch);
  const unavailable = (e) => {
    assert.equal(e.code, 'INDEX_UNAVAILABLE');
    assert.match(e.message, /platform esp32:esp32@3\.3\.11/);
    assert.ok(e.message.includes(B) && e.message.includes('HTTP 503'), e.message);
    assert.deepEqual(e.details.failed.map((f) => f.url), [B]);
    assert.match(e.details.failed[0].error, /HTTP 503/);
    assert.match(e.fix, /iterb update/);
    return true;
  };
  await assert.rejects(pendingPlatformArchive(ctx, { vendor: 'esp32', arch: 'esp32', version: '3.3.11' }), unavailable);
  const afterFirst = net.calls.length;
  assert.deepEqual(net.calls, [B, B, B], 'single refill retries 503 up to 3 times on the missing index');
  await assert.rejects(pendingPlatformArchive(ctx, { vendor: 'esp32', arch: 'esp32', version: '3.3.11' }), unavailable);
  await assert.rejects(ensureTool(ctx, { packager: 'esp32', name: 'xtensa-gcc', version: '1' }), (e) => e.code === 'INDEX_UNAVAILABLE');
  assert.equal(net.calls.length, afterFirst, 'the missing index is refetched once per context, not on every lookup');
  /* 新的上下文（宿主的下一次调用）会再补取一次：网络恢复后自愈 */
  const back = network();
  assert.equal((await pendingPlatformArchive(ctxOf(home, back.fetch), { vendor: 'esp32', arch: 'esp32', version: '3.3.11' })).length, 1);
  assert.deepEqual(back.calls, [B]);
});

test('full cache: an unknown platform is PLATFORM_UNKNOWN and an unknown tool TOOL_UNKNOWN, without network', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-refill-'));
  await loadCatalog(ctxOf(home, network().fetch));
  const net = network();
  const ctx = ctxOf(home, net.fetch);
  await assert.rejects(pendingPlatformArchive(ctx, { vendor: 'esp32', arch: 'esp32', version: '9.9.9' }), (e) => e.code === 'PLATFORM_UNKNOWN');
  await assert.rejects(ensureTool(ctx, { packager: 'esp32', name: 'nope', version: '1' }), (e) => e.code === 'TOOL_UNKNOWN');
  assert.deepEqual(net.calls, []);
});

test('partial cache: builtin pluggable tools from the never-fetched Arduino index are refetched too', async () => {
  const home = await partialHome();
  const net = network();
  assert.deepEqual(await builtinToolDep(ctxOf(home, net.fetch), 'serial-discovery'), { packager: 'builtin', name: 'serial-discovery', version: '1.4.1' });
  assert.deepEqual(net.calls, [B]);
});

test('cancelling while the missing index is being refetched rejects with ABORTED', async () => {
  const home = await partialHome();
  const ac = new AbortController();
  let started;
  const begun = new Promise((r) => { started = r; });
  const fetch = (url, { signal }) => new Promise((_, reject) => {
    started();
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const pending = pendingPlatformArchive(ctxOf(home, fetch, { signal: ac.signal }), { vendor: 'esp32', arch: 'esp32', version: '3.3.11' });
  await begun;
  ac.abort('user-stop');
  await assert.rejects(pending, (e) => e.code === 'ABORTED');
});

test('fetchIndex retries transient 503/timeout and formats internal ABORT_ERR as timed out', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-refill-retry-'));
  let bCalls = 0;
  const fetch = async (url) => {
    if (url === A) return Response.json(INDEXES[A]);
    bCalls++;
    if (bCalls === 1) return new Response('unavailable', { status: 503 });
    if (bCalls === 2) {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      err.code = 'ABORT_ERR';
      throw err;
    }
    return Response.json(INDEXES[B]);
  };
  const ctx = {
    env: { ITERB_HOME: home, ITERB_RETRY_BASE_MS: '0' },
    cfg: { indexes: [A, B], reuseArduino: false },
    log: quietLog,
    fetch,
  };
  const catalog = await loadCatalog(ctx);
  assert.deepEqual(catalog.missing, []);
  assert.equal(bCalls, 3, 'transient 503 and timeout are retried until success');

  /* 全部超时：错误信息为 timed out，不透传 The operation was aborted */
  const home2 = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-refill-timeout-'));
  let failCalls = 0;
  const ctx2 = {
    env: { ITERB_HOME: home2, ITERB_RETRY_BASE_MS: '0' },
    cfg: { indexes: [B], reuseArduino: false },
    log: quietLog,
    fetch: async () => {
      failCalls++;
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      err.code = 'ABORT_ERR';
      throw err;
    },
  };
  await assert.rejects(loadCatalog(ctx2), (e) => {
    assert.equal(e.code, 'INDEX_UNAVAILABLE');
    assert.match(e.details.failed[0].error, /timed out/i);
    assert.doesNotMatch(e.details.failed[0].error, /The operation was aborted/);
    return true;
  });
  assert.equal(failCalls, 3);
});
