/**
 * [INPUT]: 依赖 node:zlib / node:crypto（现场造 tar.gz 与校验和），src/context.mjs 的 createContext，src/arduino/context.mjs 的 resolveBoard/ensureReferencedTools。
 * [OUTPUT]: 对外提供离线假平台：INDEX_URL、FQBN（fake:fake:dev）、fixture()（假 fetch：索引 + 平台/工具归档，编译、归档、链接、objcopy 全是同一个 node 假工具；源文件里的 ITERB_SLOW_PREPROCESS / ITERB_HANG_COMPILE 标记让预处理/编译等 ITERB_FAKE_GATE 放行，ITERB_BROKEN 让编译失败并照样写 .d，事件与 pid 记进 ITERB_FAKE_LOG；ITERB_FAKE_COMPDIR 让编译像 GCC -g 一样把 cwd 写进目标文件；ITERB_FAKE_ASCII_ONLY 让命令行含非 ASCII 时像 Windows GNU ld 一样失败），
 *           fakeContext(root, onEvent, {verbose?}) → 预装好假平台与工具的独立 ITERB_HOME 上下文（verbose 时事件里带每条配方命令）。
 * [POS]: test 的共享夹具（不是测试文件）；progress.test.mjs、sim-adopt.test.mjs 与 early-sketch.test.mjs 共用，不联网、不需要真工具链。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { createHash } from 'node:crypto';
import path from 'node:path';
import zlib from 'node:zlib';
import { ensureReferencedTools, resolveBoard } from '../src/arduino/context.mjs';
import { createContext } from '../src/context.mjs';

/* ---------------- 假平台：一个 node 脚本扮演预处理器、编译器、ar、链接器与 objcopy ---------------- */
function tarEntry(name, body) {
  const h = Buffer.alloc(512);
  h.write(name, 0); h.write('0000644', 100); h.write('0000000', 108); h.write('0000000', 116);
  h.write(body.length.toString(8).padStart(11, '0'), 124); h.write('00000000000', 136);
  h.write('0', 156); h.write('ustar', 257); h.write('00', 263);
  h.fill(' ', 148, 156);
  const sum = h.reduce((a, b) => a + b, 0);
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  return Buffer.concat([h, body, Buffer.alloc((512 - (body.length % 512)) % 512)]);
}
const tarball = (files) => zlib.gzipSync(Buffer.concat([...files.map(([n, t]) => tarEntry(n, Buffer.from(t))), Buffer.alloc(1024)]));
const sha = (b) => createHash('sha256').update(b).digest('hex');

/* -E 与 -c 走同一遍“预处理”（与 GCC 相同）：按 #include 在源目录与 -I 目录里找头文件（只看源文件本身），找不到就像 GCC 一样报缺失（致命，不写 .d），
 * -H 时像 GCC 一样在 stderr 列出打开的头文件（". 路径"）；-c：目标 = 源内容，-MD / -MMD 时写 .d（源文件 + 找到的头文件）；其余模式产出占位文件。
 * 编译在事件日志里记作 "compile <名字>"，随后一行 "includes <名字> <-I 目录数>"（发现期间的提前编译用当时较短的 include 集） */
const FAKE_TOOL = `
const fs = require('node:fs'); const path = require('node:path');
/* ITERB_FAKE_ASCII_ONLY：像 Windows 上走 ANSI 代码页的 GNU ld 一样，命令行（含工具自身路径）有非 ASCII 就找不到文件（ascii-home.test） */
if (process.env.ITERB_FAKE_ASCII_ONLY && process.argv.slice(1).some((a) => /[^\\x00-\\x7f]/.test(a))) {
  process.stderr.write('ld.exe: cannot find -lspi_flash: No such file or directory\\n'); process.exit(1);
}
const [mode, ...rest] = process.argv.slice(2);
const at = rest.indexOf('-o'); const out = at >= 0 ? rest[at + 1] : null;
const incs = rest.filter((a) => a.startsWith('-I')).map((a) => a.slice(2));
const files = rest.filter((a, i) => !a.startsWith('-') && rest[i - 1] !== '-o');
/* 时序标记（early-sketch.test）：ITERB_FAKE_LOG 记事件（带 pid），ITERB_FAKE_GATE 是放行文件；标记 ITERB_SLOW_PREPROCESS / ITERB_HANG_COMPILE 的源文件
 * 等放行文件出现（至多约 5 s，之后照常继续：没人放行的旧流水线也会结束），ITERB_BROKEN 的源文件编译失败（像 GCC 的非致命错误：照样写 .d） */
const note = (s) => { if (process.env.ITERB_FAKE_LOG) fs.appendFileSync(process.env.ITERB_FAKE_LOG, s + ' ' + process.pid + '\\n'); };
const hold = () => { const g = process.env.ITERB_FAKE_GATE; for (let i = 0; i < 100 && !(g && fs.existsSync(g)); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); };
const preprocess = (src, text) => {
  if (text.includes('ITERB_SLOW_PREPROCESS')) { note('slow-start'); hold(); note('slow-end'); }
  const found = [];
  for (const m of text.matchAll(/#include\\s*[<"]([^>"]+)[>"]/g)) {
    const dir = [path.dirname(src), ...incs].find((d) => fs.existsSync(path.join(d, m[1])));
    if (dir === undefined) {
      process.stderr.write(src + ':1:10: fatal error: ' + m[1] + ': No such file or directory\\n'); process.exit(1);
    }
    found.push(path.join(dir, m[1]));
    if (rest.includes('-H')) process.stderr.write('. ' + path.join(dir, m[1]) + '\\n');
  }
  return found;
};
if (mode === '-E') {
  const src = files[0];
  preprocess(src, fs.readFileSync(src, 'utf8'));
} else if (mode === '-c') {
  const src = files[0];
  const text = fs.readFileSync(src, 'utf8');
  const esc = (p) => p.replace(/ /g, '\\\\ ');
  if (text.includes('ITERB_HANG_COMPILE')) { note('compile-start'); hold(); }
  const headers = preprocess(src, text);
  const depfile = () => { if (rest.includes('-MD') || rest.includes('-MMD')) fs.writeFileSync(out.replace(/\\.o$/, '.d'), esc(out) + ': ' + [src, ...headers].map(esc).join(' ') + '\\n'); };
  /* ITERB_NOISY_ERROR：首条报错之后跟几百行连带错误（像少一个头文件的真实工程） */
  if (text.includes('ITERB_NOISY_ERROR')) {
    process.stderr.write("blink.ino:3:8: error: 'Sensor' does not name a type\\n" + "blink.ino:9:1: error: 'sensor' was not declared in this scope\\n".repeat(400)); process.exit(1);
  }
  if (text.includes('ITERB_BROKEN')) {
    note('compile-fail');
    depfile();
    process.stderr.write(src + ":3:8: error: 'class Sensor' has no member named 'setMode'\\n"); process.exit(1);
  }
  note('compile ' + path.basename(src)); note('includes ' + path.basename(src) + ' ' + incs.length);
  /* ITERB_FAKE_COMPDIR：像 GCC -g 一样把编译时的 cwd 写进目标文件（DW_AT_comp_dir；recipe-cwd.test） */
  fs.writeFileSync(out, 'OBJ\\n' + (process.env.ITERB_FAKE_COMPDIR ? 'COMPDIR ' + process.cwd() + '\\n' : '') + text);
  depfile();
} else if (mode === 'ar') {
  fs.appendFileSync(rest[0], fs.readFileSync(rest[1]));
} else if (mode === 'link') {
  fs.writeFileSync(out, 'ELF');
} else if (mode === 'objcopy') {
  fs.copyFileSync(rest[0], rest[1]);
}
`;

export const INDEX_URL = 'https://fake.test/package_progress_index.json';
const BASE = 'https://fake.test/dl/';
export const FQBN = 'fake:fake:dev';

export function fixture() {
  const node = `"${process.execPath.replace(/\\/g, '/')}"`;
  const tool = `${node} "{runtime.tools.cc.path}/cc.cjs"`;
  const archives = new Map();
  const add = (fileName, files) => {
    const bytes = tarball(files);
    archives.set(fileName, bytes);
    return { url: BASE + fileName, archiveFileName: fileName, checksum: `SHA-256:${sha(bytes)}`, size: String(bytes.length) };
  };
  const platform = add('fake-1.0.0.tar.gz', [
    ['fake/boards.txt', 'dev.name=Dev\ndev.build.core=arduino\ndev.build.variant=std\n'],
    ['fake/platform.txt', [
      `recipe.preproc.macros=${tool} -E {includes} "{source_file}" -o "{preprocessed_file_path}"`,
      `recipe.c.o.pattern=${tool} -c -MD {includes} "{source_file}" -o "{object_file}"`,
      `recipe.cpp.o.pattern=${tool} -c -MD {includes} "{source_file}" -o "{object_file}"`,
      `recipe.ar.pattern=${tool} ar "{archive_file_path}" "{object_file}"`,
      `recipe.c.combine.pattern=${tool} link -o "{build.path}/{build.project_name}.elf" {object_files} "{archive_file_path}"`,
      `recipe.objcopy.hex.pattern=${tool} objcopy "{build.path}/{build.project_name}.elf" "{build.path}/{build.project_name}.hex"`,
      '',
    ].join('\n')],
    ['fake/cores/arduino/Arduino.h', '#pragma once\n'],
    ['fake/cores/arduino/main.cpp', '#include "Arduino.h"\nint main() { return 0; }\n'],
    ['fake/cores/arduino/wiring.c', 'int wiring;\n'],
    ['fake/variants/std/pins_arduino.h', '#pragma once\n'],
  ]);
  const cc = add('fake-cc-1.tar.gz', [['cc/cc.cjs', FAKE_TOOL]]);
  const index = {
    packages: [{
      name: 'fake', maintainer: 'test',
      platforms: [{ name: 'Fake', architecture: 'fake', version: '1.0.0', ...platform, toolsDependencies: [{ packager: 'fake', name: 'cc', version: '1' }] }],
      tools: [{ name: 'cc', version: '1', systems: [{ host: '*', ...cc }] }],
    }],
  };
  return async (url) => {
    if (url === INDEX_URL) return Response.json(index);
    const name = url.startsWith(BASE) ? url.slice(BASE.length) : null;
    return name && archives.has(name) ? new Response(archives.get(name), { status: 200 }) : new Response('not here', { status: 404 });
  };
}


/** 独立 ITERB_HOME 的上下文，假平台 1.0.0 与它引用的工具先装好 */
export async function fakeContext(root, onEvent = () => {}, { verbose = false } = {}) {
  const ctx = await createContext({
    env: { ITERB_HOME: path.join(root, 'home'), ITERB_INDEXES: INDEX_URL, ITERB_MIRROR: 'off', ITERB_REUSE_ARDUINO: '0', ITERB_JOBS: '4' },
    onEvent, fetch: fixture(), verbose,
  });
  const board = await resolveBoard(ctx, FQBN, { version: '1.0.0' });
  await ensureReferencedTools(ctx, board, board.props.keys().filter((k) => k.startsWith('recipe.')));
  return ctx;
}
