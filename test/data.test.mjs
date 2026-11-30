/**
 * [INPUT]: 依赖 src/build/data 的纯函数与快照/布局入口，src/sim/index 的 overlayFlash，arduino/properties 的 PropertyMap。
 * [OUTPUT]: data/ → 文件系统镜像的离线回归：请求规范化、ESP-IDF 分区表解析与选择、flash 大小、平台头文件取值、源目录快照校验
 *           （链接/联接、忽略项、名长与路径上限）、ESP8266 boards.txt 布局与容量门禁、上传配方的地址/文件替换、仿真 Flash 叠加。
 * [POS]: test 的数据镜像单元；不需要工具链与网络（真实 mklittlefs 与仿真读回见 test/e2e/data.test.mjs）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PropertyMap } from '../src/arduino/properties.mjs';
import { dataSpec, dataWriteArgv, makeDataImage, parseFlashSize, parsePartitionTable, prepareData, readDefine, selectPartition, snapshotDataDir } from '../src/build/data.mjs';
import { overlayFlash } from '../src/sim/index.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'iterb-data-'));
const quiet = { log: { step() {}, info() {}, verbose() {} } };
const code = (c) => (e) => { assert.equal(e.code, c, `${e.code}: ${e.message}`); return true; };

/* Arduino-ESP32 default.csv 的二进制形状：nvs / otadata / app0 / app1 / spiffs / coredump + MD5 记录 + 0xFF 表尾 */
function table(rows) {
  const recs = rows.map(([label, type, subtype, offset, size]) => {
    const b = Buffer.alloc(32);
    b.writeUInt16LE(0x50aa, 0); b[2] = type; b[3] = subtype; b.writeUInt32LE(offset, 4); b.writeUInt32LE(size, 8); b.write(label, 12, 'utf8');
    return b;
  });
  const md5 = Buffer.alloc(32, 0xff); md5.writeUInt16LE(0xebeb, 0);
  return Buffer.concat([...recs, md5, Buffer.alloc(64, 0xff)]);
}
const DEFAULT = [['nvs', 1, 2, 0x9000, 0x5000], ['otadata', 1, 0, 0xe000, 0x2000], ['app0', 0, 0x10, 0x10000, 0x140000], ['app1', 0, 0x11, 0x150000, 0x140000], ['spiffs', 1, 0x82, 0x290000, 0x160000], ['coredump', 1, 3, 0x3f0000, 0x10000]];

test('dataSpec: true means <sketch>/data as LittleFS; FAT and unknown filesystems are refused up front', () => {
  assert.deepEqual(dataSpec(true, '/s'), { dir: path.resolve('/s/data'), filesystem: 'littlefs', partition: null });
  assert.equal(dataSpec({ dir: 'x', filesystem: 'spiffs', partition: 'fs' }, null).partition, 'fs');
  assert.equal(dataSpec(undefined, '/s'), null);
  assert.throws(() => dataSpec({ filesystem: 'fat' }, '/s'), code('DATA_STORAGE_UNSUPPORTED'));
  assert.throws(() => dataSpec({ filesystem: 'ext4' }, '/s'), code('USAGE'));
  assert.throws(() => dataSpec(true, null), code('USAGE'));
});

test('partition table: records until the MD5 record, labels, bad magic and empty tables rejected', () => {
  const entries = parsePartitionTable(table(DEFAULT));
  assert.equal(entries.length, 6);
  assert.deepEqual(entries[4], { type: 1, subtype: 0x82, offset: 0x290000, size: 0x160000, label: 'spiffs' });
  const bad = table(DEFAULT); bad[32] = 0x12;
  assert.throws(() => parsePartitionTable(bad), code('DATA_PARTITION_INVALID'));
  assert.throws(() => parsePartitionTable(Buffer.alloc(64, 0xff)), code('DATA_PARTITION_INVALID'));
});

test('partition choice: LittleFS uses spiffs- or littlefs-subtype partitions, SPIFFS only spiffs; several need a label', () => {
  const one = parsePartitionTable(table(DEFAULT));
  assert.equal(selectPartition(one, 'littlefs').offset, 0x290000);
  assert.equal(selectPartition(one, 'spiffs').label, 'spiffs');
  const lfs = parsePartitionTable(table([...DEFAULT.slice(0, 4), ['littlefs', 1, 0x83, 0x290000, 0x160000]]));
  assert.equal(selectPartition(lfs, 'littlefs').label, 'littlefs');
  assert.throws(() => selectPartition(lfs, 'spiffs'), code('DATA_PARTITION_MISSING'));
  const two = parsePartitionTable(table([...DEFAULT.slice(0, 4), ['spiffs', 1, 0x82, 0x290000, 0x80000], ['www', 1, 0x83, 0x310000, 0xe0000]]));
  assert.throws(() => selectPartition(two, 'littlefs'), code('DATA_PARTITION_AMBIGUOUS'));
  assert.equal(selectPartition(two, 'littlefs', 'www').offset, 0x310000);
  assert.throws(() => selectPartition(two, 'littlefs', 'nope'), code('DATA_PARTITION_MISSING'));
  const none = parsePartitionTable(table(DEFAULT.slice(0, 4)));
  assert.throws(() => selectPartition(none, 'littlefs'), (e) => e.code === 'DATA_PARTITION_MISSING' && e.details.partitions.length === 4);
});

test('flash sizes and platform constants are read, not assumed', () => {
  assert.equal(parseFlashSize('4MB'), 4 << 20);
  assert.equal(parseFlashSize('4M'), 4 << 20);
  assert.equal(parseFlashSize('512KB'), 512 << 10);
  assert.equal(parseFlashSize('detect'), null);
  assert.equal(readDefine('CONFIG_LITTLEFS_PAGE_SIZE=256\nCONFIG_LITTLEFS_OBJ_NAME_LEN=64\n', 'CONFIG_LITTLEFS_OBJ_NAME_LEN'), 64);
  assert.equal(readDefine('#ifndef SPIFFS_OBJ_NAME_LEN\n#define SPIFFS_OBJ_NAME_LEN             (32)\n#endif', 'SPIFFS_OBJ_NAME_LEN'), 32);
  assert.equal(readDefine('#define SPI_FLASH_SEC_SIZE  4096    /**< sector */', 'SPI_FLASH_SEC_SIZE'), 4096);
  assert.equal(readDefine('#define LFS_NAME_MAX 0x20', 'LFS_NAME_MAX'), 32);
  assert.equal(readDefine('# CONFIG_LITTLEFS_PAGE_SIZE is not set', 'CONFIG_LITTLEFS_PAGE_SIZE'), null);
});

test('snapshot: sorted regular files, .DS_Store and .git skipped as mklittlefs does, bytes counted', async () => {
  const d = tmp();
  fs.mkdirSync(path.join(d, 'sub/deep'), { recursive: true });
  fs.mkdirSync(path.join(d, '.git'));
  fs.writeFileSync(path.join(d, 'b.txt'), 'bb');
  fs.writeFileSync(path.join(d, 'a.txt'), 'a');
  fs.writeFileSync(path.join(d, '.DS_Store'), 'x');
  fs.writeFileSync(path.join(d, '.git', 'HEAD'), 'x');
  fs.writeFileSync(path.join(d, 'sub/deep/c.bin'), Buffer.alloc(10));
  const s = await snapshotDataDir(d, { filesystem: 'littlefs', scope: 'segment', nameMax: 31 });
  assert.deepEqual(s.files.map((f) => f.rel), ['a.txt', 'b.txt', 'sub/deep/c.bin']);
  assert.deepEqual(s.dirs.map((x) => x.rel), ['sub', 'sub/deep']);
  assert.equal(s.bytes, 13);
});

test('snapshot: missing directory, plain file, links and junctions are rejected', async (t) => {
  const d = tmp();
  await assert.rejects(snapshotDataDir(path.join(d, 'none')), code('DATA_DIR_MISSING'));
  fs.writeFileSync(path.join(d, 'file'), 'x');
  await assert.rejects(snapshotDataDir(path.join(d, 'file')), code('DATA_DIR_MISSING'));
  const outside = tmp(); fs.writeFileSync(path.join(outside, 'secret'), 's');
  const src = path.join(d, 'data'); fs.mkdirSync(src);
  /* 目录链接：Windows 用联接（不需要管理员权限），其余系统用符号链接 */
  fs.symlinkSync(outside, path.join(src, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(snapshotDataDir(src), (e) => e.code === 'DATA_SOURCE_INVALID' && e.details.reason === 'link' && e.details.path === 'escape');
  fs.rmSync(path.join(src, 'escape'));
  fs.symlinkSync(src, path.join(d, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(snapshotDataDir(path.join(d, 'alias')), (e) => e.code === 'DATA_SOURCE_INVALID' && e.details.reason === 'link');
  try { fs.symlinkSync(path.join(outside, 'secret'), path.join(src, 'f')); } catch { t.diagnostic('file symlinks need privileges here; covered by the junction case'); return; }
  await assert.rejects(snapshotDataDir(src), (e) => e.code === 'DATA_SOURCE_INVALID' && e.details.path === 'f');
});

test('snapshot: names over the filesystem limit and over-long paths fail with byte counts', async () => {
  const d = tmp();
  fs.mkdirSync(path.join(d, 'n'.repeat(32)));
  fs.writeFileSync(path.join(d, 'n'.repeat(32), 'x'), '1');
  /* LittleFS（ESP8266 LittleFS.h 的 LFS_NAME_MAX 32 → 每级 ≤ 31 字节） */
  await assert.rejects(snapshotDataDir(d, { filesystem: 'littlefs', scope: 'segment', nameMax: 31 }),
    (e) => e.code === 'DATA_PATH_TOO_LONG' && e.details.bytes === 32 && e.details.limit === 31 && e.details.scope === 'name');
  assert.equal((await snapshotDataDir(d, { filesystem: 'littlefs', scope: 'segment', nameMax: 63 })).files.length, 1);
  /* SPIFFS：整条路径（含前导 /）≤ 31 字节；多字节字符按 UTF-8 计 */
  await assert.rejects(snapshotDataDir(d, { filesystem: 'spiffs', scope: 'path', nameMax: 31 }), (e) => e.code === 'DATA_PATH_TOO_LONG' && e.details.scope === 'path');
  const u = tmp(); fs.writeFileSync(path.join(u, '数据'.repeat(5)), '1');  // 30 字节 + '/' = 31
  assert.equal((await snapshotDataDir(u, { filesystem: 'spiffs', scope: 'path', nameMax: 31 })).files.length, 1);
  fs.writeFileSync(path.join(u, `${'数据'.repeat(5)}x`), '1');
  await assert.rejects(snapshotDataDir(u, { filesystem: 'spiffs', scope: 'path', nameMax: 31 }), (e) => e.details.bytes === 32);
  /* 统一路径上限 255 字节 */
  const deep = tmp(); let p = deep;
  for (let i = 0; i < 7; i++) { p = path.join(p, 'd'.repeat(40)); fs.mkdirSync(p); }
  fs.writeFileSync(path.join(p, 'f'), '1');
  await assert.rejects(snapshotDataDir(deep, { filesystem: 'littlefs', scope: 'segment', nameMax: 63 }), (e) => e.code === 'DATA_PATH_TOO_LONG' && e.details.limit === 255);
});

/* ESP8266 形状的板卡数据：boards.txt 的 build.spiffs_* 菜单值 */
function esp8266Board(over = {}) {
  const props = new PropertyMap(Object.entries({
    'build.flash_size': '4M', 'build.spiffs_start': '0x200000', 'build.spiffs_end': '0x3FA000', 'build.spiffs_blocksize': '8192', 'build.spiffs_pagesize': '256', ...over,
  }));
  return { fqbn: 'esp8266:esp8266:nodemcuv2', props, tools: [], platform: { id: 'esp8266:esp8266', version: '3.1.2' } };
}
const prepared = (dir, fsName = 'littlefs') => ({ spec: { dir, filesystem: fsName, partition: null }, def: {}, exe: path.join(dir, 'no-such-tool'), limits: {}, tool: 'x' });

test('ESP8266 layout comes from boards.txt: no FS area, misalignment and oversize data fail before the tool runs', async () => {
  const d = tmp(); const b = tmp();
  await assert.rejects(makeDataImage(quiet, esp8266Board({ 'build.spiffs_start': '', 'build.spiffs_end': '' }), prepared(d), { buildDir: b, project: 'x.ino' }),
    (e) => e.code === 'DATA_PARTITION_MISSING' && /eesz/.test(e.fix));
  await assert.rejects(makeDataImage(quiet, esp8266Board({ 'build.spiffs_end': '0x201000' }), prepared(d), { buildDir: b, project: 'x.ino' }), code('DATA_PARTITION_INVALID'));
  await assert.rejects(makeDataImage(quiet, esp8266Board({ 'build.spiffs_start': '0x3F0000', 'build.spiffs_end': '0x410000' }), prepared(d), { buildDir: b, project: 'x.ino' }), code('DATA_PARTITION_INVALID'));
  fs.writeFileSync(path.join(d, 'big.bin'), Buffer.alloc(9000));
  await assert.rejects(makeDataImage(quiet, esp8266Board({ 'build.spiffs_end': '0x202000' }), prepared(d), { buildDir: b, project: 'x.ino' }),
    (e) => e.code === 'DATA_IMAGE_TOO_LARGE' && e.details.bytes === 9000 && e.details.partitionSize === 8192);
});

test('boards without a partition table or FS range, or without mklittlefs, report DATA_STORAGE_UNSUPPORTED', async () => {
  const d = tmp();
  const avr = { fqbn: 'arduino:avr:uno', props: new PropertyMap([]), tools: [{ packager: 'arduino', name: 'avrdude', version: '6.3' }], platform: { id: 'arduino:avr', version: '1.8.8' } };
  await assert.rejects(makeDataImage(quiet, avr, prepared(d), { buildDir: tmp(), project: 'x.ino' }), code('DATA_STORAGE_UNSUPPORTED'));
  await assert.rejects(prepareData(quiet, avr, dataSpec({ dir: d }, null)), (e) => e.code === 'DATA_STORAGE_UNSUPPORTED' && /mklittlefs/.test(e.message));
});

test('upload argv: write_flash address/file pairs become the data partition offset and image, options stay', () => {
  const esp32 = ['flasher.exe', '--esptool', 'esptool.exe', '--build-dir', 'B', '--chip', 'esp32c3', '--port', 'COM5', '--baud', '921600', '--before', 'default-reset', '--after', 'hard-reset',
    'write-flash', '-z', '--flash-mode', 'keep', '--flash-freq', 'keep', '--flash-size', 'keep', '0x0', 'B/x.bootloader.bin', '0x8000', 'B/x.partitions.bin', '0xe000', 'boot_app0.bin', '0x10000', 'B/x.bin'];
  assert.deepEqual(dataWriteArgv(esp32, 0x290000, 'B/data/data.littlefs.bin'), [...esp32.slice(0, 23), '0x290000', 'B/data/data.littlefs.bin']);
  const esp8266 = ['python3', '-I', 'upload.py', '--chip', 'esp8266', '--port', 'COM7', '--baud', '115200', 'default_reset', 'write_flash', '0x0', 'B/x.bin'];
  assert.deepEqual(dataWriteArgv(esp8266, 0x200000, 'img'), [...esp8266.slice(0, 11), '0x200000', 'img']);
  assert.equal(dataWriteArgv(['avrdude', '-U', 'flash:w:x.hex:i'], 0, 'img'), null);
  assert.equal(dataWriteArgv(['esptool', 'write-flash', '-z'], 0, 'img'), null);
});

test('simulated flash: the image lands at its offset, the rest of merged.bin is kept, short images are padded with 0xFF', () => {
  const merged = Buffer.alloc(16, 0xaa);
  const out = overlayFlash(merged, Buffer.from([1, 2, 3, 4]), 8);
  assert.deepEqual([...out], [...Array(8).fill(0xaa), 1, 2, 3, 4, ...Array(4).fill(0xaa)]);
  assert.deepEqual([...overlayFlash(Buffer.alloc(4, 0), Buffer.from([9]), 6)], [0, 0, 0, 0, 0xff, 0xff, 9]);
});
