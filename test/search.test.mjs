/**
 * [INPUT]: 依赖 src/build/search 的 searchPlan/runSearched/parseResponseFile/responseFileText，src/build/directives 的 includeLookups，node:child_process。
 * [OUTPUT]: include 搜索链缩短的离线回归（假目录树，内建目录直接给）：同名头文件在两个目录、#include_next、__has_include、含 .. 的名字、
 *           预编译头、不存在的目录、可变目录都保留，只拿掉不可变且没有任何闭包名字的目录；宏算出的名字、未知搜索选项不缩短；
 *           @参数文件按原位置改写；运行期间可变输入变了 stale；runSearched 以原命令为准；
 *           跨进程持久化 search-index（builtin/fixedListings/fixedNames）命中验证、严禁持久化可变路径断言、损坏 JSON/版本不匹配/stat 变化/只读目录安全回退。
 *           ITERB_TEST_GCC 指向真 GCC 时另比对 -E -H 输出逐字节相同。
 * [POS]: test 的搜索层单测；不需要工具链（真 GCC 那条在没有时跳过）。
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
import { run } from '../src/core/proc.mjs';
import { includeLookups } from '../src/build/directives.mjs';
import { parseResponseFile, responseFileText, runSearched, searchPlan } from '../src/build/search.mjs';

const execFileAsync = promisify(execFile);
const SEARCH_MODULE_URL = pathToFileURL(path.resolve('src/build/search.mjs')).href;

async function tree(root, files) {
  for (const [rel, body] of Object.entries(files)) {
    const p = path.join(root, rel);
    await fs.mkdir(path.dirname(p), { recursive: true });
    await fs.writeFile(p, body);
  }
}

/* 固定布局：sdk/ 是不可变根（平台），proj/ 是可变的；cc 只是占位的编译器路径（内建目录由测试直接给） */
async function fixture(files) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-search-'));
  await tree(root, files);
  const sdk = path.join(root, 'sdk');
  const cmd = (args, { source = path.join(root, 'proj', 'main.cpp'), cwd = root } = {}) => ({
    argv: [path.join(sdk, 'bin', 'cc'), ...args, '-c', source, '-o', path.join(root, 'out.o')],
    cwd, search: { source, roots: [sdk], scratch: path.join(root, 'build', 'search') },
  });
  return { root, sdk, cmd, dir: (rel) => path.join(root, rel) };
}

const dirsIn = (argv) => argv.filter((a) => a.startsWith('-I')).map((a) => path.basename(a.slice(2)));

test('response files: libiberty quoting round-trips; version-dependent forms are refused', () => {
  assert.deepEqual(parseResponseFile(' -Ia "-Ib c" \'-Id e\' -DX=\\"1\\" \n-I\\ f '), ['-Ia', '-Ib c', '-Id e', '-DX="1"', '-I f']);
  assert.equal(parseResponseFile('"-Ia\\b"'), null); // 引号里的反斜杠：各版本不同
  assert.equal(parseResponseFile('-Ia\\\n-Ib'), null); // 反斜杠换行
  assert.equal(parseResponseFile('"-Ia'), null); // 未闭合
  const args = ['-iwithprefixbefore', 'a b/c', "q'x", 'w"z', 'back\\slash', ''];
  assert.deepEqual(parseResponseFile(responseFileText(args)), args);
  assert.equal(responseFileText(['a\nb']), null);
});

test('directive scan: #pragma GCC dependency is a lookup, #embed / __has_embed and __has_include__ are recognised', () => {
  assert.deepEqual(includeLookups('#pragma GCC dependency "dep.h"\n#include <a.h>\n').sort(), ['a.h', 'dep.h']);
  assert.equal(includeLookups('#embed "blob.bin"\n'), null);
  assert.equal(includeLookups('#if __has_embed("x")\n#endif\n'), null);
  assert.deepEqual(includeLookups('#if __has_include__(<old.h>)\n#endif\n'), ['old.h']);
  assert.equal(includeLookups('#if __has_include__(NAME)\n#endif\n'), null);
});

test('drops only immutable dirs that hold none of the closure names; same-name headers and #include_next keep every holder', async () => {
  const f = await fixture({
    'proj/main.cpp': '#include <same.h>\n#include "next.h"\n#if __has_include(<maybe.h>)\n#endif\n#include <../peer.h>\n',
    'sdk/a/same.h': '#pragma once\n',
    'sdk/b/same.h': '#error shadowed\n', // 同名、排在后面：名字在闭包里，目录保留（顺序不变，首个命中不变）
    'sdk/c/next.h': '#include_next <next.h>\n',
    'sdk/d/next.h': '#include "deep.h"\n', // include_next 的目标：它的查找名也在闭包里
    'sdk/e/deep.h': '\n',
    'sdk/f/maybe.h': '\n', // 只被 __has_include 问到
    'sdk/g/unrelated.h': '\n',
    'sdk/h/sub/unrelated2.h': '\n',
    'sdk/up/inner/keep.txt': '', // 链上目录：<../peer.h> 拼出 sdk/up/inner/../peer.h，保留
    'sdk/up/peer.h': '\n',
    'sdk/pch/pre.h.gch': 'x', // 预编译头：GCC 会按查找名另找 .gch，保留
    'sdk/bin/cc': '',
    'sdk/sys/std.h': '\n',
  });
  const dirs = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'pch', 'missing', 'up/inner'].map((d) => `-I${f.dir(`sdk/${d}`)}`);
  const cmd = f.cmd([...dirs, `-I${f.dir('proj/inc')}`]);
  await fs.mkdir(f.dir('proj/inc'), { recursive: true }); // 可变、空：不动
  const plan = await searchPlan(cmd, { builtin: [f.dir('sdk/sys')] });
  assert.equal(plan.dropped, 2);
  assert.deepEqual(dirsIn(plan.argv), ['a', 'b', 'c', 'd', 'e', 'f', 'pch', 'missing', 'inner', 'inc']);
  assert.deepEqual(plan.argv.filter((a) => !a.startsWith('-I')), cmd.argv.filter((a) => !a.startsWith('-I')));
  assert.equal(await plan.stale(), false);
});

test('names that cannot be listed (computed #include, unknown search options) leave the command unchanged', async () => {
  const f = await fixture({ 'proj/main.cpp': '#define H <a.h>\n#include H\n', 'sdk/a/a.h': '\n', 'sdk/g/g.h': '\n', 'sdk/bin/cc': '' });
  const computed = f.cmd([`-I${f.dir('sdk/a')}`, `-I${f.dir('sdk/g')}`]);
  assert.equal((await searchPlan(computed, { builtin: [] })).argv, computed.argv);
  await fs.writeFile(f.dir('proj/main.cpp'), '#include <a.h>\n');
  for (const extra of [['-I-'], ['-iframework', f.dir('sdk')], ['-Wp,-Ix'], ['-remap'], [f.dir('other.c')]]) {
    const cmd = f.cmd([`-I${f.dir('sdk/a')}`, `-I${f.dir('sdk/g')}`, ...extra]);
    assert.equal((await searchPlan(cmd, { builtin: [] })).argv, cmd.argv, extra.join(' '));
  }
  assert.equal((await searchPlan(f.cmd([`-I${f.dir('sdk/a')}`, `-I${f.dir('sdk/g')}`]), { builtin: [] })).dropped, 1);
  await fs.writeFile(f.dir('proj/main.cpp'), '#include "x/../a.h"\n'); // .. 夹在中间：POSIX 上取决于 x 是不是链接，不去猜
  const middle = f.cmd([`-I${f.dir('sdk/a')}`, `-I${f.dir('sdk/g')}`]);
  assert.equal((await searchPlan(middle, { builtin: [] })).argv, middle.argv);
});

test('response file with -iprefix / -iwithprefixbefore is rewritten in place; untouched response files keep their reference', async () => {
  const f = await fixture({
    'proj/main.cpp': '#include <a.h>\n#include <lib.h>\n',
    'sdk/include/a/a.h': '\n', 'sdk/include/g/g.h': '\n', 'sdk/include/h/h.h': '\n', 'sdk/bin/cc': '',
    'sdk/flags/includes': '-iwithprefixbefore a -iwithprefixbefore g\n-iwithprefixbefore h\n',
    'sdk/flags/defines': '-DX=\\"1\\"\n',
    'sdk/lib/lib.h': '\n',
  });
  const cmd = f.cmd([`@${f.dir('sdk/flags/defines')}`, '-iprefix', `${f.dir('sdk/include')}/`, `@${f.dir('sdk/flags/includes')}`, `-I${f.dir('sdk/lib')}`]);
  const plan = await searchPlan(cmd, { builtin: [] });
  assert.equal(plan.dropped, 2);
  assert.equal(plan.argv[1], cmd.argv[1]); // defines 没有被拿掉的参数：原引用
  const rsp = plan.argv.find((a) => a.startsWith('@') && a !== cmd.argv[1]);
  const copy = path.resolve(f.root, rsp.slice(1)); // cmd 有 cwd 时相对 cwd 写
  assert.ok(copy.startsWith(f.dir('build/search')));
  assert.deepEqual(parseResponseFile(await fs.readFile(copy, 'latin1')), ['-iwithprefixbefore', 'a']);
  assert.deepEqual(plan.argv.slice(2, 4), cmd.argv.slice(2, 4)); // -iprefix 原位
  assert.equal(plan.argv.indexOf(rsp), cmd.argv.indexOf(`@${f.dir('sdk/flags/includes')}`));
});

test('quote includes look in the includer directory first; -include is searched from cwd', async () => {
  const f = await fixture({
    'proj/main.cpp': '#include <top.h>\n',
    'sdk/a/top.h': '#include "sibling.h"\n', // 在 sdk/a 里找到 sibling.h，它再要 far.h
    'sdk/a/sibling.h': '#include <far.h>\n',
    'sdk/z/far.h': '\n',
    'sdk/g/g.h': '\n',
    'proj/forced.h': '#include <forced_dep.h>\n',
    'sdk/fd/forced_dep.h': '\n',
    'sdk/bin/cc': '',
  });
  const cmd = f.cmd(['-include', 'proj/forced.h', ...['a', 'z', 'g', 'fd'].map((d) => `-I${f.dir(`sdk/${d}`)}`)]);
  const plan = await searchPlan(cmd, { builtin: [] });
  assert.deepEqual(dirsIn(plan.argv), ['a', 'z', 'fd']);
});

test('mutable inputs changed during the run make the plan stale; runSearched then answers with the original command', async () => {
  const f = await fixture({ 'proj/main.cpp': '#include "local.h"\n', 'proj/local.h': '\n', 'sdk/g/g.h': '\n', 'sdk/a/a.h': '\n', 'sdk/bin/cc': '' });
  const cmd = f.cmd([`-I${f.dir('proj')}`, `-I${f.dir('sdk/a')}`, `-I${f.dir('sdk/g')}`]);
  const plan = await searchPlan(cmd, { builtin: [] });
  assert.equal(plan.dropped, 2);
  await fs.writeFile(f.dir('proj/unrelated.o'), 'x'); // 编译产物之类与闭包名字无关的文件不算
  assert.equal(await plan.stale(), false);
  await fs.writeFile(f.dir('proj/local.h'), '#include <g.h>\n'); // 可变头文件新写了一个查找名
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(await plan.stale(), true);

  const again = await searchPlan(cmd, { builtin: [] }); // 现在 g.h 在闭包里：sdk/g 保留
  assert.deepEqual(dirsIn(again.argv), ['proj', 'g']);
  await fs.writeFile(f.dir('proj/a.h'), '\n'); // 可变目录里新出现闭包名字以外的文件不算
  assert.equal(await again.stale(), false);
  await fs.writeFile(f.dir('proj/g.h'), '\n'); // 出现闭包名字（会遮蔽 sdk/g 的 g.h）才算
  assert.equal(await again.stale(), true);
  await fs.rm(f.dir('proj/g.h'));

  /* runSearched：缩短的执行之后发现 stale，再以原命令执行、返回它的结果 */
  const calls = [];
  const stale = f.cmd([`-I${f.dir('proj')}`, `-I${f.dir('sdk/a')}`, `-I${f.dir('sdk/g')}`]);
  await fs.writeFile(f.dir('proj/local.h'), '\n');
  const result = await runSearched(stale, async (argv) => {
    calls.push(argv);
    if (calls.length === 1) await fs.writeFile(f.dir('proj/local.h'), '#include <a.h>\n');
    return { code: 0, n: calls.length };
  }, { builtin: [] });
  assert.equal(calls.length, 2);
  assert.notDeepEqual(calls[0], stale.argv);
  assert.deepEqual(calls[1], stale.argv);
  assert.equal(result.n, 2);
});

test('a real GCC preprocesses the shortened command byte-identically (-E -H), including #include_next and same-name headers', { skip: !process.env.ITERB_TEST_GCC }, async () => {
  const gcc = process.env.ITERB_TEST_GCC;
  const f = await fixture({
    'proj/main.cpp': '#include <same.h>\n#include <next.h>\n#if __has_include(<maybe.h>)\nint maybe = 1;\n#endif\n#include <stdint.h>\nint v = WHICH + NEXT;\n',
    'sdk/a/same.h': '#define WHICH 1\n',
    'sdk/b/same.h': '#define WHICH 2\n',
    'sdk/c/next.h': '#include_next <next.h>\n#define NEXT_FIRST 1\n',
    'sdk/d/next.h': '#define NEXT 3\n',
    'sdk/f/maybe.h': '\n',
    ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`sdk/pad${i}/pad${i}.h`, '\n'])),
  });
  const dirs = ['a', 'b', 'c', 'd', 'f', ...Array.from({ length: 40 }, (_, i) => `pad${i}`)].map((d) => `-I${f.dir(`sdk/${d}`)}`);
  const source = f.dir('proj/main.cpp');
  const cmd = { argv: [gcc, ...dirs, '-E', source, '-o', f.dir('out.i')], cwd: f.root, search: { source, roots: [f.dir('sdk'), path.dirname(path.dirname(gcc))], scratch: f.dir('build/search') } };
  const plan = await searchPlan(cmd);
  assert.equal(plan.dropped, 40);
  const pre = async (argv, out) => {
    const r = await run(argv[0], [...argv.slice(1, -1), out, '-H'], { cwd: f.root });
    assert.equal(r.code, 0, r.stderr);
    return { trace: r.stderr, text: await fs.readFile(out) };
  };
  const a = await pre(cmd.argv, f.dir('full.i'));
  const b = await pre(plan.argv, f.dir('short.i'));
  assert.equal(b.trace, a.trace);
  assert.ok(a.text.equals(b.text));
  assert.match(a.trace, /sdk[\\/]d[\\/]next\.h/);
});

/* 在子进程里运行 searchPlan；传入模拟 -E -v 的 execBuiltin（不依赖宿主是否安装真 GCC），并可选 spy fs 读盘次数 */
async function runPlanChild(cmd, cacheDir, { sysDir, counterFile, spy = false } = {}) {
  const script = `
    import fs from 'node:fs/promises';
    import fsSync from 'node:fs';
    import path from 'node:path';
    import { searchPlan } from ${JSON.stringify(SEARCH_MODULE_URL)};
    const readFiles = [];
    const readDirs = [];
    if (${JSON.stringify(spy)}) {
      const origReadFile = fs.readFile;
      const origReaddir = fs.readdir;
      fs.readFile = function(p, ...rest) {
        if (typeof p === 'string') readFiles.push(path.resolve(p));
        return origReadFile.call(this, p, ...rest);
      };
      fs.readdir = function(p, ...rest) {
        if (typeof p === 'string') readDirs.push(path.resolve(p));
        return origReaddir.call(this, p, ...rest);
      };
    }
    const counter = ${JSON.stringify(counterFile)};
    const sysDir = ${JSON.stringify(sysDir)};
    const execBuiltin = async (_exe, args) => {
      const n = fsSync.existsSync(counter) ? Number(fsSync.readFileSync(counter, 'utf8')) : 0;
      fsSync.writeFileSync(counter, String(n + 1));
      const i = args.indexOf('-idirafter');
      const root = i >= 0 ? args[i + 1] : null;
      const lines = ['#include "..." search starts here:', '#include <...> search starts here:', ' ' + sysDir];
      if (root) lines.push(' ' + root);
      lines.push('End of search list.');
      return { code: 0, stdout: Buffer.alloc(0), stderr: Buffer.from(lines.join('\\n') + '\\n', 'latin1') };
    };
    const plan = await searchPlan(${JSON.stringify(cmd)}, { cacheDir: ${JSON.stringify(cacheDir)}, execBuiltin });
    process.stdout.write(JSON.stringify({ argv: plan.argv, chain: plan.chain, dropped: plan.dropped, readFiles, readDirs }));
  `;
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script]);
  return JSON.parse(stdout);
}

test('persistent search-index caches immutable builtin/listings/names across processes and never persists mutable paths', async (t) => {
  const f = await fixture({
    'proj/main.cpp': '#include "local.h"\n#include <a.h>\n',
    'proj/local.h': '#include <b.h>\n',
    'sdk/a/a.h': '#include <deep.h>\n',
    'sdk/b/b.h': '\n',
    'sdk/deep/deep.h': '\n',
    'sdk/unused/unused.h': '\n',
    'sdk/sys/std.h': '\n',
    'sdk/bin/cc': 'fake-compiler-v1\n',
    'sdk/iterb.json': '{"kind":"platform","version":"1.0.0"}\n',
  });
  t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const counter = f.dir('cc.count');
  const cc = f.dir('sdk/bin/cc');
  const sysDir = f.dir('sdk/sys');
  const cacheDir = f.dir('iterb-home/cache/search-index');
  const source = f.dir('proj/main.cpp');
  const cmd = {
    argv: [cc, `-I${f.dir('proj')}`, `-I${f.dir('sdk/a')}`, `-I${f.dir('sdk/b')}`, `-I${f.dir('sdk/deep')}`, `-I${f.dir('sdk/unused')}`, '-c', source, '-o', f.dir('out.o')],
    cwd: f.root,
    search: { source, roots: [f.sdk], scratch: f.dir('build/search') },
  };

  /* 进程 1：冷启动写盘 */
  const r1 = await runPlanChild(cmd, cacheDir, { sysDir, counterFile: counter });
  assert.equal(r1.dropped, 1);
  assert.deepEqual(dirsIn(r1.argv), ['proj', 'a', 'b', 'deep']);
  assert.equal(Number(await fs.readFile(counter, 'utf8')), 1, 'cold process invokes compiler -E -v once');

  const builtinFiles = await fs.readdir(path.join(cacheDir, 'builtin'));
  const rootFiles = await fs.readdir(path.join(cacheDir, 'roots'));
  assert.equal(builtinFiles.length, 1, 'builtin cache persisted');
  assert.equal(rootFiles.length, 1, 'immutable root index persisted');

  /* 铁门禁：磁盘索引严禁包含任何可变目录/文件（按路径段边界匹配，避免父路径如 JrencProject 误杀） */
  const rootText = await fs.readFile(path.join(cacheDir, 'roots', rootFiles[0]), 'utf8');
  const projDir = f.dir('proj');
  assert.ok(
    !rootText.includes('local.h') &&
    !rootText.includes('main.cpp') &&
    !rootText.includes(projDir) &&
    !rootText.includes(JSON.stringify(projDir).slice(1, -1)) &&
    !(/[\\/"']proj[\\/"']/i.test(rootText)),
    'mutable paths are never persisted',
  );

  /* 进程 2：跨进程命中 builtin / fixedListings / fixedNames */
  const r2 = await runPlanChild(cmd, cacheDir, { sysDir, counterFile: counter, spy: true });
  assert.equal(r2.dropped, 1);
  assert.deepEqual(r2.argv, r1.argv);
  assert.equal(Number(await fs.readFile(counter, 'utf8')), 1, 'warm process skips compiler -E -v via persistent builtin cache');
  const sdkPrefix = (await fs.realpath(f.sdk)).toLowerCase() + path.sep;
  const sdkReads = r2.readFiles.filter((p) => p.toLowerCase().startsWith(sdkPrefix));
  const sdkDirScans = r2.readDirs.filter((p) => p.toLowerCase().startsWith(sdkPrefix));
  assert.deepEqual(sdkReads, [], 'warm process skips fs.readFile on immutable SDK headers');
  assert.deepEqual(sdkDirScans, [], 'warm process skips fs.readdir on immutable SDK directories');
  assert.ok(r2.readFiles.some((p) => p.endsWith('local.h')), 'mutable headers are still freshly read');

  /* 修改可变头文件新增引用 sdk/unused/unused.h：新进程立即感知，不脏读 */
  await fs.writeFile(f.dir('proj/local.h'), '#include <b.h>\n#include <unused.h>\n');
  const r3 = await runPlanChild(cmd, cacheDir, { sysDir, counterFile: counter });
  assert.equal(r3.dropped, 0);
  assert.deepEqual(dirsIn(r3.argv), ['proj', 'a', 'b', 'deep', 'unused']);
});

test('persistent search-index safely falls back on corrupt JSON, version mismatch, stat changes, and unwritable cacheDir', async (t) => {
  const f = await fixture({
    'proj/main.cpp': '#include <a.h>\n',
    'sdk/a/a.h': '\n',
    'sdk/g/g.h': '\n',
    'sdk/sys/std.h': '\n',
    'sdk/bin/cc': 'fake-compiler-v1\n',
  });
  t.after(() => fs.rm(f.root, { recursive: true, force: true }));
  const counter = f.dir('cc.count');
  const cc = f.dir('sdk/bin/cc');
  const sysDir = f.dir('sdk/sys');
  const cacheDir = f.dir('cache/search-index');
  const source = f.dir('proj/main.cpp');
  const cmd = {
    argv: [cc, `-I${f.dir('sdk/a')}`, `-I${f.dir('sdk/g')}`, '-c', source, '-o', f.dir('out.o')],
    cwd: f.root,
    search: { source, roots: [f.sdk], scratch: f.dir('build/search') },
  };

  /* 首次写盘 */
  const r1 = await runPlanChild(cmd, cacheDir, { sysDir, counterFile: counter });
  assert.equal(r1.dropped, 1);
  assert.equal(Number(await fs.readFile(counter, 'utf8')), 1);

  /* 1) 破坏磁盘 JSON：自动无感回退并重写 */
  const bFile = path.join(cacheDir, 'builtin', (await fs.readdir(path.join(cacheDir, 'builtin')))[0]);
  const rFile = path.join(cacheDir, 'roots', (await fs.readdir(path.join(cacheDir, 'roots')))[0]);
  await fs.writeFile(bFile, '{corrupt json', 'utf8');
  await fs.writeFile(rFile, JSON.stringify({ v: 999, platform: process.platform, root: f.sdk, fp: 'bad' }), 'utf8');
  const r2 = await runPlanChild(cmd, cacheDir, { sysDir, counterFile: counter });
  assert.equal(r2.dropped, 1);
  assert.equal(Number(await fs.readFile(counter, 'utf8')), 2, 'corrupt builtin cache falls back to running compiler');

  /* 2) 编译器可执行文件 (size, mtimeMs) 变化：builtin 缓存自动失效重跑 */
  await new Promise((r) => setTimeout(r, 25));
  await fs.writeFile(cc, 'fake-compiler-v2-longer\n');
  const r2b = await runPlanChild(cmd, cacheDir, { sysDir, counterFile: counter });
  assert.equal(r2b.dropped, 1);
  assert.equal(Number(await fs.readFile(counter, 'utf8')), 3, 'compiler stat change invalidates builtin cache');

  /* 3) 头文件 (size, mtimeMs) 变化：自动失效重扫，拿到新 include 闭包 */
  await new Promise((r) => setTimeout(r, 25));
  await fs.writeFile(f.dir('sdk/a/a.h'), '#include <g.h>\n');
  const r3 = await runPlanChild(cmd, cacheDir, { sysDir, counterFile: counter });
  assert.equal(r3.dropped, 0, 'stat change invalidates cached header lookups');
  assert.deepEqual(dirsIn(r3.argv), ['a', 'g']);

  /* 4) 缓存目录不可写（指向普通文件）：安全回退不抛错 */
  const blockedCache = f.dir('not-a-dir');
  await fs.writeFile(blockedCache, 'readonly-blocker');
  await fs.writeFile(f.dir('sdk/a/a.h'), '\n');
  const r4 = await runPlanChild(cmd, blockedCache, { sysDir, counterFile: counter });
  assert.equal(r4.dropped, 1, 'unwritable cacheDir never blocks searchPlan');
  assert.deepEqual(dirsIn(r4.argv), ['a']);
});
