/**
 * [INPUT]: 依赖 src/build/search 的 searchPlan/runSearched/parseResponseFile/responseFileText，src/build/directives 的 includeLookups。
 * [OUTPUT]: include 搜索链缩短的离线回归（假目录树，内建目录直接给）：同名头文件在两个目录、#include_next、__has_include、含 .. 的名字、
 *           预编译头、不存在的目录、可变目录都保留，只拿掉不可变且没有任何闭包名字的目录；宏算出的名字、未知搜索选项不缩短；
 *           @参数文件按原位置改写；运行期间可变输入变了 stale；runSearched 以原命令为准。ITERB_TEST_GCC 指向真 GCC 时另比对 -E -H 输出逐字节相同。
 * [POS]: test 的搜索层单测；不需要工具链（真 GCC 那条在没有时跳过）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { run } from '../src/core/proc.mjs';
import { includeLookups } from '../src/build/directives.mjs';
import { parseResponseFile, responseFileText, runSearched, searchPlan } from '../src/build/search.mjs';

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
