/**
 * [INPUT]: 依赖 src/context.mjs 的 createContext、src/api.mjs 的 prepare，node:zlib 现场造 tar.gz 夹具，假 fetch 提供索引与归档。
 * [OUTPUT]: prepare 的离线回归：build:true 装上编译配方引用的工具（不引用的不装）、开装前的 plan 下载清单（平台先报、工具解析后报完整清单，
 *           fileName 与 progress 的 label 一致、bytes 为索引字节数之和）、全部已装时清单为空且不再下载；不带 build 时不装编译工具；
 *           团队镜像：mirror export 导出的归档 + 索引快照 + manifest 在上游全部不可达时足以装好同一块板。
 * [POS]: test 的预装测试；宿主（桌面端）据 plan 给出“约 N MB · 37%”，据 build:true 在后台提前备好编译环境。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';
import { lib, mirror, prepare } from '../src/api.mjs';
import { createContext } from '../src/context.mjs';

function tarEntry(name, body, { type = '0', mode = 0o644 } = {}) {
  const h = Buffer.alloc(512);
  h.write(name, 0); h.write(mode.toString(8).padStart(7, '0'), 100); h.write('0000000', 108); h.write('0000000', 116);
  h.write(body.length.toString(8).padStart(11, '0'), 124); h.write('00000000000', 136);
  h.write(type, 156); h.write('ustar', 257); h.write('00', 263);
  h.fill(' ', 148, 156);
  const sum = h.reduce((a, b) => a + b, 0);
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([h, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}
const tarball = (files) => zlib.gzipSync(Buffer.concat([...files.map(([n, t]) => tarEntry(n, Buffer.from(t))), Buffer.alloc(1024)]));
const sha = (b) => createHash('sha256').update(b).digest('hex');

const INDEX_URL = 'https://fake.test/package_fake_index.json';
const BASE = 'https://fake.test/dl/';

/* 一个最小平台：编译配方引用 cc，上传配方引用 up，unused 只是依赖声明 */
function fixture() {
  const archives = new Map();
  const add = (fileName, files) => {
    const bytes = tarball(files);
    archives.set(fileName, bytes);
    return { url: BASE + fileName, archiveFileName: fileName, checksum: `SHA-256:${sha(bytes)}`, size: String(bytes.length) };
  };
  const platform = add('fake-1.0.0.tar.gz', [
    ['fake/boards.txt', 'dev.name=Dev\ndev.build.core=arduino\ndev.build.variant=std\ndev.upload.tool=up\n'],
    ['fake/platform.txt', [
      'recipe.c.o.pattern="{runtime.tools.cc.path}/bin/cc" -c "{source_file}" -o "{object_file}"',
      'recipe.c.combine.pattern="{runtime.tools.cc.path}/bin/ld" -o "{build.path}/{build.project_name}.elf"',
      'tools.up.path={runtime.tools.up.path}',
      'tools.up.upload.pattern="{path}/up" {serial.port} "{build.path}/{build.project_name}.hex"',
      '',
    ].join('\n')],
  ]);
  const tool = (packager, name, version) => ({
    name, version,
    systems: [{ host: '*', ...add(`${packager}-${name}-${version}.tar.gz`, [[`${name}/README`, `${name} ${version}\n`]]) }],
  });
  const index = {
    packages: [
      {
        name: 'fake', maintainer: 'test',
        platforms: [{
          name: 'Fake', architecture: 'fake', version: '1.0.0', ...platform,
          toolsDependencies: [
            { packager: 'fake', name: 'cc', version: '1' },
            { packager: 'fake', name: 'up', version: '2' },
            { packager: 'fake', name: 'unused', version: '3' },
          ],
        }],
        tools: [tool('fake', 'cc', '1'), tool('fake', 'up', '2'), tool('fake', 'unused', '3')],
      },
      { name: 'builtin', maintainer: 'test', tools: [tool('builtin', 'serial-discovery', '1.0.0'), tool('builtin', 'serial-monitor', '1.0.0')] },
    ],
  };
  const fetched = [];
  const fetch = async (url) => {
    if (url === INDEX_URL) return Response.json(index);
    const name = url.startsWith(BASE) ? url.slice(BASE.length) : null;
    if (name && archives.has(name)) { fetched.push(name); return new Response(archives.get(name), { status: 200 }); }
    return new Response('not here', { status: 404 });
  };
  return { archives, fetch, fetched };
}

async function context(fx) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-prepare-'));
  const events = [];
  const ctx = await createContext({
    env: { ITERB_HOME: home, ITERB_INDEXES: INDEX_URL, ITERB_MIRROR: 'off', ITERB_REUSE_ARDUINO: '0' },
    onEvent: (e) => events.push(e), fetch: fx.fetch,
  });
  return { ctx, events };
}

const sizeOf = (fx, fileName) => fx.archives.get(fileName).length;

test('prepare build:true installs the tools the build recipes reference, after a plan of what it will download', async () => {
  const fx = fixture();
  const { ctx, events } = await context(fx);
  const r = await prepare(ctx, { fqbn: 'fake:fake:dev', platformVersion: '1.0.0', build: true });
  assert.deepEqual(r.buildTools, ['fake:cc@1']);
  assert.deepEqual(r.tools, ['fake:up@2']);

  const plans = events.filter((e) => e.type === 'plan');
  assert.equal(plans.length, 2, 'platform first, then the full list once tools are resolved');
  assert.deepEqual(plans[0].items.map((i) => i.fileName), ['fake-1.0.0.tar.gz']);
  assert.deepEqual(plans.map((p) => p.complete), [false, true], 'only the list after tool resolution is complete');
  const final = plans[1].items.map((i) => i.fileName).sort();
  assert.deepEqual(final, ['builtin-serial-discovery-1.0.0.tar.gz', 'builtin-serial-monitor-1.0.0.tar.gz',
    'fake-1.0.0.tar.gz', 'fake-cc-1.tar.gz', 'fake-up-2.tar.gz']);
  assert.equal(plans[1].bytes, final.reduce((sum, f) => sum + sizeOf(fx, f), 0), 'bytes = index sizes of the listed archives');
  assert.ok(!fx.fetched.includes('fake-unused-3.tar.gz'), 'a declared but unreferenced tool is not downloaded');
  assert.deepEqual([...fx.fetched].sort(), final, 'exactly the planned archives were downloaded');
  const labels = new Set(events.filter((e) => e.type === 'progress').map((e) => e.label));
  for (const label of labels) assert.ok(final.includes(label), `progress label ${label} is in the plan`);
  assert.ok(events.findIndex((e) => e.type === 'plan') < events.findIndex((e) => e.type === 'progress'), 'the plan comes before the bytes');

  /* 第二次：全部已装，清单为空，不再下载 */
  fx.fetched.length = 0; events.length = 0;
  await prepare(ctx, { fqbn: 'fake:fake:dev', platformVersion: '1.0.0', build: true });
  assert.deepEqual(events.filter((e) => e.type === 'plan').map((e) => [e.items.length, e.bytes, e.complete]), [[0, 0, true]]);
  assert.deepEqual(fx.fetched, []);
});

test('prepare without build leaves the compiler alone', async () => {
  const fx = fixture();
  const { ctx, events } = await context(fx);
  const r = await prepare(ctx, { fqbn: 'fake:fake:dev', platformVersion: '1.0.0' });
  assert.equal(r.buildTools, undefined);
  const final = events.filter((e) => e.type === 'plan').at(-1).items.map((i) => i.fileName);
  assert.ok(!final.includes('fake-cc-1.tar.gz') && !fx.fetched.includes('fake-cc-1.tar.gz'));
  assert.ok(fx.fetched.includes('fake-up-2.tar.gz'));
});

/* ---- 团队镜像：mirror export 导出的树（归档 + 索引快照）足以在上游全部不可达时装好同一块板 ---- */
test('a team mirror exported by `mirror export` serves archives and index snapshots when upstream is unreachable', async () => {
  const fx = fixture();
  const homeA = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-mirror-a-'));
  const ctxA = await createContext({
    env: { ITERB_HOME: homeA, ITERB_INDEXES: INDEX_URL, ITERB_MIRROR: 'off', ITERB_REUSE_ARDUINO: '0', ITERB_KEEP_DOWNLOADS: '1' },
    onEvent: () => {}, fetch: fx.fetch,
  });
  await prepare(ctxA, { fqbn: 'fake:fake:dev', platformVersion: '1.0.0', build: true });
  /* 库索引缓存（精简形）也随快照导出 */
  await fs.writeFile(path.join(homeA, 'indexes', 'libraries.json'), JSON.stringify({ fetchedAt: 'x', byName: { Demo: [{ version: '1.0.0', url: 'https://x/d.zip', fileName: 'd.zip', checksum: 'SHA-256:00', size: 1, sentence: 'demo lib', architectures: ['*'], dependencies: [] }] } }));
  const out = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-mirror-out-'));
  const exported = await mirror(ctxA, ['export', out]);
  const manifest = JSON.parse(await fs.readFile(path.join(out, 'manifest.json'), 'utf8'));
  assert.equal(manifest.files.length, exported.files.length);
  for (const f of manifest.files) {
    const bytes = await fs.readFile(path.join(out, f.path));
    assert.equal(sha(bytes), f.sha256, `${f.path} sha256 in the manifest`);
    assert.equal(bytes.length, f.size);
  }
  assert.ok(manifest.files.some((f) => f.path.startsWith('indexes/')), 'index snapshots are exported');

  /* 上游全部 503，只有镜像可达 */
  const MIRROR = 'https://mirror.test/iterb';
  const served = [];
  const fetch = async (url) => {
    if (!url.startsWith(`${MIRROR}/`)) return new Response('down', { status: 503 });
    const rel = decodeURIComponent(url.slice(MIRROR.length + 1));
    try { const body = await fs.readFile(path.join(out, rel)); served.push(rel); return new Response(body, { status: 200 }); }
    catch { return new Response('missing', { status: 404 }); }
  };
  const homeB = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-mirror-b-'));
  const ctxB = await createContext({
    env: { ITERB_HOME: homeB, ITERB_INDEXES: INDEX_URL, ITERB_MIRROR: 'off', ITERB_REUSE_ARDUINO: '0', ITERB_MIRRORS: `${MIRROR}/` },
    onEvent: () => {}, fetch,
  });
  const r = await prepare(ctxB, { fqbn: 'fake:fake:dev', platformVersion: '1.0.0', build: true });
  assert.deepEqual(r.buildTools, ['fake:cc@1']);
  assert.ok(served.some((p) => p.startsWith('indexes/')) && served.some((p) => p.startsWith('sha256/')));
  const found = await lib(ctxB, ['search', 'Demo']);
  assert.ok(JSON.stringify(found).includes('Demo'), 'the library index comes from the snapshot');
});
