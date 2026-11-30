/**
 * [INPUT]: 依赖 src/native/{esp-image,esptool-shim,index,partitions-memo}.mjs。
 * [OUTPUT]: esptool 替身的参数判定、merge-bin 填充语义、elf2image 与真 esptool 5.3.1 输出逐字节一致（黄金 sha256）、
 *           builtin 按标记识别真 esptool（Windows 接入面）、gen_esp32part 记忆的键与不记忆的情形的回归。
 * [POS]: test 的 native 测试；合成 ELF 只是输入数据，黄金值是把同一合成 ELF 交给真 esptool 二进制（黑盒）得到的输出哈希。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { elf2image, mergeBin } from '../src/native/esp-image.mjs';
import { parseEsptool } from '../src/native/esptool-shim.mjs';
import { builtin } from '../src/native/index.mjs';
import { partitionsMemo } from '../src/native/partitions-memo.mjs';

/** 确定性合成 ELF32：sections = [[name, addr, bytes]]，其后附 .shstrtab。 */
function synthElf(entry, sections) {
  const names = ['', ...sections.map((s) => s[0]), '.shstrtab'];
  const strtab = Buffer.from(`${names.join('\0')}\0`);
  const nameOff = names.map((_, i) => names.slice(0, i).reduce((n, s) => n + s.length + 1, 0));
  const datas = sections.map((s) => s[2]);
  let off = 52; const offs = datas.map((d) => { const o = off; off += d.length; return o; });
  const strOff = off; off += strtab.length; off += (4 - (off % 4)) % 4;
  const shoff = off; const shnum = sections.length + 2;
  const h = Buffer.alloc(52);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 1, 1]).copy(h);
  h.writeUInt16LE(2, 16); h.writeUInt16LE(94, 18); h.writeUInt32LE(1, 20); h.writeUInt32LE(entry, 24);
  h.writeUInt32LE(shoff, 32); h.writeUInt16LE(52, 40); h.writeUInt16LE(40, 46); h.writeUInt16LE(shnum, 48); h.writeUInt16LE(shnum - 1, 50);
  const sh = Buffer.alloc(40 * shnum);
  sections.forEach((s, i) => { const o = 40 * (i + 1); sh.writeUInt32LE(nameOff[i + 1], o); sh.writeUInt32LE(1, o + 4); sh.writeUInt32LE(s[1], o + 12); sh.writeUInt32LE(offs[i], o + 16); sh.writeUInt32LE(datas[i].length, o + 20); sh.writeUInt32LE(4, o + 32); });
  const so = 40 * (shnum - 1); sh.writeUInt32LE(nameOff[shnum - 1], so); sh.writeUInt32LE(3, so + 4); sh.writeUInt32LE(strOff, so + 16); sh.writeUInt32LE(strtab.length, so + 20);
  return Buffer.concat([h, ...datas, strtab, Buffer.alloc(shoff - strOff - strtab.length), sh]);
}

const fill = (n, seed) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 31 + seed) & 0xff));
function appdesc() { const d = Buffer.alloc(256); d.writeUInt32LE(0xabcd5432, 0); d.write('iterb', 48); return d; }

const FIXTURES = {
  esp32: () => synthElf(0x40080400, [
    ['.flash.appdesc', 0x3f400020, appdesc()], ['.flash.rodata', 0x3f400120, fill(5000, 1)],
    ['.iram0.vectors', 0x40080000, fill(1024, 2)], ['.iram0.text', 0x40080400, fill(30001, 3)],
    ['.dram0.data', 0x3ffb0000, fill(4096, 4)], ['.flash.text', 0x400d0020, fill(70000, 5)],
  ]),
  esp32c6: () => synthElf(0x40800000, [
    ['.flash.text', 0x42000020, fill(40000, 6)], ['.iram0.text', 0x40800000, fill(9000, 7)],
    ['.flash.appdesc', 0x42800020, appdesc()], ['.flash.rodata', 0x42800120, fill(3001, 8)],
    ['.dram0.data', 0x40810000, fill(2048, 9)],
  ]),
};
const GOLDEN = { esp32: 'bd0e79f9f4432ac1ecc0c268bfdb1feadcae548c9235e3c1daf001b449982bff', esp32c6: 'fe3ec5665ab5c1d3276338883a142075e444b49762d8c4f5230e10d257fada31' };
const sha = (b) => createHash('sha256').update(b).digest('hex');

for (const chip of Object.keys(FIXTURES)) {
  test(`elf2image ${chip}: byte-identical to esptool 5.3.1`, () => {
    const img = elf2image(FIXTURES[chip](), chip, { flashMode: 'dio', flashFreq: '80m', flashSize: '4MB', sha256Offset: 0 });
    assert.equal(sha(img), GOLDEN[chip]);
  });
}

test('esptool shim: only the arguments it fully understands run natively', () => {
  const elf = parseEsptool(['--chip', 'esp32', 'elf2image', '--flash-mode', 'dio', '--flash-freq', '80m', '--flash-size', '4MB', '--elf-sha256-offset', '0xb0', '-o', 'a.bin', 'a.elf']);
  assert.deepEqual(elf, { kind: 'elf2image', input: 'a.elf', output: 'a.bin', flashMode: 'dio', flashFreq: '80m', flashSize: '4MB', sha256Offset: 0xb0, chip: 'esp32' });
  assert.equal(parseEsptool(['--chip', 'esp32', 'elf2image', '--flash_mode', 'dio', '--flash_freq', '80m', '--flash_size', '4MB', '-o', 'a.bin', 'a.elf']).flashMode, 'dio');
  const merge = parseEsptool(['--chip', 'esp32s3', 'merge-bin', '-o', 'm.bin', '--pad-to-size', '4MB', '--flash-mode', 'keep', '--flash-freq', 'keep', '--flash-size', 'keep', '0x0', 'b.bin', '0x8000', 'p.bin']);
  assert.deepEqual(merge.parts, [{ addr: 0, file: 'b.bin' }, { addr: 0x8000, file: 'p.bin' }]);
  assert.equal(merge.padToSize, 4 << 20);
  for (const bad of [
    ['--chip', 'esp32', 'elf2image', '--secure-pad', '--flash-mode', 'dio', '--flash-freq', '80m', '--flash-size', '4MB', '-o', 'a', 'b'],
    ['--chip', 'esp32', 'elf2image', '--flash-mode', 'dio', '--flash-size', '4MB', '-o', 'a', 'b'],
    ['--chip', 'esp8266', 'elf2image', '--flash-mode', 'dio', '--flash-freq', '80m', '--flash-size', '4MB', '-o', 'a', 'b'],
    ['--chip', 'esp32', 'merge-bin', '-o', 'm', '--flash-mode', 'dio', '--flash-freq', 'keep', '--flash-size', 'keep', '0x1000', 'b'],
    ['--chip', 'esp32', 'write-flash', '0x0', 'a.bin'],
  ]) assert.equal(parseEsptool(bad), null, bad.join(' '));
});

test('merge-bin: sorted by address, gaps and tail filled with 0xFF', () => {
  const out = mergeBin([{ addr: 4, data: Buffer.from([2, 2]) }, { addr: 0, data: Buffer.from([1]) }], 8);
  assert.deepEqual([...out], [1, 0xff, 0xff, 0xff, 2, 2, 0xff, 0xff]);
});

/* Windows 构建：配方直接调用的真 esptool 由 builtin 按 argv[0] 识别（不改工具路径）；cmd /c 钩子里的同一 esptool 也走进程内 */
test('builtin: the marked esptool runs in-process, anything else is left to the real tool', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'native-esptool-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'a.elf'), FIXTURES.esp32());
  const real = path.join(dir, 'tools', 'esptool.exe');
  const args = ['--chip', 'esp32', 'elf2image', '--flash-mode', 'dio', '--flash-freq', '80m', '--flash-size', '4MB', '-o', 'a.bin', 'a.elf'];
  assert.equal(await builtin({ argv: [real, ...args] }, { cwd: dir }), false, 'not marked: real tool');
  assert.equal(await builtin({ argv: [path.join(dir, 'other', 'esptool.exe'), ...args], native: { esptool: real } }, { cwd: dir }), false, 'another esptool');
  assert.equal(await builtin({ argv: [real, '--chip', 'esp32', 'write-flash', '0x0', 'a.bin'], native: { esptool: real } }, { cwd: dir }), false, 'unknown arguments');
  assert.equal(await builtin({ argv: [real.toUpperCase(), ...args], native: { esptool: real } }, { cwd: dir }), true);
  assert.equal(sha(await fs.readFile(path.join(dir, 'a.bin'))), GOLDEN.esp32);
  assert.equal(await builtin({ argv: [real, ...args.slice(0, -1), 'missing.elf'], native: { esptool: real } }, { cwd: dir }), false, 'in-process failure falls back to the real tool');
});

test('gen_esp32part memo: keyed on program, flags and input bytes; env-expanded input is never memoised', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'native-memo-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const exe = path.join(dir, 'gen_esp32part.exe'); const memo = path.join(dir, 'memo');
  await fs.writeFile(exe, 'v1');
  await fs.writeFile(path.join(dir, 'p.csv'), 'nvs, data, nvs, 0x9000, 0x5000,\n');
  const argv = [exe, '-q', 'p.csv', 'out/p.bin'];
  const miss = await partitionsMemo(argv, { cwd: dir, dir: memo });
  assert.equal(miss.hit, false);
  await fs.mkdir(path.join(dir, 'out')); await fs.writeFile(path.join(dir, 'out/p.bin'), 'TABLE'); // 真工具的产物
  await miss.store();
  await fs.rm(path.join(dir, 'out/p.bin'));
  assert.deepEqual(await partitionsMemo(argv, { cwd: dir, dir: memo }), { hit: true });
  assert.equal(await fs.readFile(path.join(dir, 'out/p.bin'), 'utf8'), 'TABLE');
  assert.equal((await partitionsMemo([exe, 'p.csv', 'out/p.bin'], { cwd: dir, dir: memo })).hit, false, 'flags are part of the key');
  await fs.writeFile(exe, 'v2');
  assert.equal((await partitionsMemo(argv, { cwd: dir, dir: memo })).hit, false, 'another program build');
  await fs.writeFile(exe, 'v1');
  await fs.appendFile(path.join(dir, 'p.csv'), 'app, app, factory, 0x10000, 1M,\n');
  assert.equal((await partitionsMemo(argv, { cwd: dir, dir: memo })).hit, false, 'another table');
  await fs.writeFile(path.join(dir, 'p.csv'), 'nvs, data, nvs, $OFFSET, 0x5000,\n');
  assert.equal(await partitionsMemo(argv, { cwd: dir, dir: memo }), null, '$VAR is expanded from the environment');
  await fs.writeFile(path.join(dir, 'p.csv'), 'nvs, data, nvs, %OFFSET%, 0x5000,\n');
  assert.equal(await partitionsMemo(argv, { cwd: dir, dir: memo }), null, '%VAR% on Windows');
  assert.equal(await partitionsMemo([exe, '--offset', '0x9000', 'p.csv', 'out/p.bin'], { cwd: dir, dir: memo }), null, 'unknown flags');
  assert.equal(await partitionsMemo([path.join(dir, 'gen_esp32part.py'), 'p.csv', 'out/p.bin'], { cwd: dir, dir: memo }), null, 'only the Windows executable');
});
