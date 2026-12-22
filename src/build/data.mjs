/**
 * [INPUT]: 依赖 arduino/context 的 ensureReferencedTools，core/{errors,fsx,proc}。
 * [OUTPUT]: 对外提供 dataSpec(data, sketchDir)、prepareData(ctx, board, spec)、makeDataImage(ctx, board, prepared, {buildDir, project, signal})、
 *           dataWriteArgv(argv, offset, image)；纯函数 parsePartitionTable、selectPartition、parseFlashSize、readDefine、snapshotDataDir 供离线回归。
 * [POS]: build 的文件系统镜像层：sketch 的 data/ 目录 → LittleFS / SPIFFS 镜像 → 随固件烧到数据分区。
 *        分区与几何全部来自平台数据，不猜：分区表平台（ESP32 族）读本次编译的 <project>.partitions.bin，
 *        线性 FS 区平台（ESP8266）读 boards.txt 的 build.spiffs_start/end/blocksize/pagesize；
 *        页大小、名长上限读平台自带的 sdkconfig / 库头文件；镜像工具是平台 toolsDependencies 里声明的 mklittlefs / mkspiffs，
 *        与其他工具一样按需安装、校验。镜像由工具本身生成（与 Arduino IDE 的 LittleFS/SPIFFS 上传插件同参数），iterb 不改写产物。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { ensureReferencedTools } from '../arduino/context.mjs';
import { fail, EXIT } from '../core/errors.mjs';
import { exists, renameRetry, rmrf, sha256File } from '../core/fsx.mjs';
import { run } from '../core/proc.mjs';
import { toolDetails, toolReason, withFirstError } from '../core/tool-output.mjs';

/* ------------------------------------------------------------------ *
 *  文件系统 → 镜像工具 + 平台里能找到其参数的位置（按序取第一个存在的）。
 *  name.scope：'segment' 每一级名字（LittleFS）/ 'path' 带前导 / 的整条路径（SPIFFS 是扁平名字空间）；
 *  平台给出的是含结尾 NUL 的缓冲长度，可用字节 = 值 - 1。
 *  subtypes：ESP-IDF 分区表 data 分区子类型（0x82 spiffs、0x83 littlefs），LittleFS 也用 spiffs 子类型的分区（Arduino 默认表）。
 * ------------------------------------------------------------------ */
const SDKCONFIG = '{compiler.sdk.path}/sdkconfig';
const FILESYSTEMS = {
  littlefs: {
    tool: 'mklittlefs', subtypes: [0x83, 0x82],
    page: [[SDKCONFIG, 'CONFIG_LITTLEFS_PAGE_SIZE']],
    name: { scope: 'segment', from: [[SDKCONFIG, 'CONFIG_LITTLEFS_OBJ_NAME_LEN'], ['{runtime.platform.path}/libraries/LittleFS/src/LittleFS.h', 'LFS_NAME_MAX']] },
  },
  spiffs: {
    tool: 'mkspiffs', subtypes: [0x82],
    page: [[SDKCONFIG, 'CONFIG_SPIFFS_PAGE_SIZE']],
    name: { scope: 'path', from: [[SDKCONFIG, 'CONFIG_SPIFFS_OBJ_NAME_LEN'], ['{build.core.path}/spiffs/spiffs_config.h', 'SPIFFS_OBJ_NAME_LEN']] },
  },
};
/* 分区表平台的块大小 = flash 擦除扇区，取自平台 SDK 头文件 */
const SECTOR = [['{compiler.sdk.path}/include/spi_flash/include/spi_flash_mmap.h', 'SPI_FLASH_SEC_SIZE']];
const MAX_PATH_BYTES = 255;           // 镜像内路径（含前导 /）的统一上限
const IGNORED = { file: new Set(['.DS_Store']), dir: new Set(['.git']) };  // 与 mklittlefs 默认忽略项一致
export const DATA_FILESYSTEMS = Object.freeze([...Object.keys(FILESYSTEMS)]);

const usage = (code, message, extra = {}) => fail(code, message, { exit: EXIT.USAGE, ...extra });

/** 请求里的 data（true 或 {dir?, filesystem?, partition?}）→ 规范化描述；没有 data 时为 null。true 取 <sketch>/data、LittleFS。 */
export function dataSpec(data, sketchDir) {
  if (!data) return null;
  const o = data === true ? {} : data;
  if (typeof o !== 'object') throw usage('USAGE', `data must be true or {dir, filesystem}, got ${JSON.stringify(data)}`);
  const filesystem = o.filesystem ?? 'littlefs';
  if (filesystem === 'fat') {
    throw fail('DATA_STORAGE_UNSUPPORTED', 'FAT data images are not supported: no platform index ships a FAT image tool, and ESP32 FFat also needs a wear-levelling layer', {
      exit: EXIT.ENV, details: { filesystem, supported: DATA_FILESYSTEMS }, fix: 'use --filesystem littlefs (or spiffs)',
    });
  }
  if (!FILESYSTEMS[filesystem]) throw usage('USAGE', `unknown filesystem "${filesystem}"`, { fix: `--filesystem ${DATA_FILESYSTEMS.join(' | ')}` });
  const dir = o.dir ?? (sketchDir ? path.join(sketchDir, 'data') : null);
  if (!dir) throw usage('USAGE', 'data needs a directory', { fix: 'pass data: {dir} (CLI: --data <dir>)' });
  return { dir: path.resolve(dir), filesystem, partition: o.partition ?? null };
}

/* ------------------------------------------------------------------ *
 *  平台数据读取：模板 → 路径（模板引用的工具按需安装）；文件里的 NAME=值 / #define NAME 值
 * ------------------------------------------------------------------ */
async function materialize(ctx, board, template) {
  const key = 'iterb.data.probe';
  board.props.set(key, template);
  await ensureReferencedTools(ctx, board, [key]);
  const value = board.props.resolve(key);
  return /[{}]|<<iterb-tool:/.test(value) ? null : value;
}

/** 头文件 `#define NAME 32` / `#define NAME (32)` 或 sdkconfig `NAME=32`；没有则 null。 */
export function readDefine(text, name) {
  const m = new RegExp(`^\\s*(?:#define\\s+${name}\\s+\\(?\\s*|${name}=)(0x[0-9a-f]+|\\d+)\\b`, 'im').exec(text);
  return m ? Number(m[1]) : null;
}

async function platformNumber(ctx, board, sources) {
  for (const [template, name] of sources) {
    const file = await materialize(ctx, board, template);
    const text = file ? await fs.readFile(file, 'utf8').catch(() => null) : null;
    const value = text === null ? null : readDefine(text, name);
    if (value) return { value, from: `${path.basename(file)}:${name}` };
  }
  return null;
}

const unknown = (what, filesystem, sources) => fail('DATA_STORAGE_UNSUPPORTED', `this platform does not declare the ${filesystem} ${what}`, {
  exit: EXIT.ENV, details: { filesystem, looked: sources.map(([f, n]) => `${f} ${n}`) }, fix: 'this board has no data filesystem support that iterb can read from its platform',
});

/* ------------------------------------------------------------------ *
 *  源目录快照：普通文件与目录；链接/联接、特殊文件、越出目录、控制字符、超长路径与超长名字一律拒绝
 * ------------------------------------------------------------------ */
const inside = (root, p) => { const r = path.relative(root, p); return r === '' || (!r.startsWith('..') && !path.isAbsolute(r)); };
const invalid = (reason, rel, message) => usage('DATA_SOURCE_INVALID', message, { details: { reason, path: rel }, fix: 'data/ may only hold regular files and directories inside it' });

function checkPath(rel, name, limits) {
  if (/[\x00-\x1f\x7f\\]/.test(name)) throw invalid('name-characters', rel, `data/${rel}: control characters and backslashes are not allowed in names`);
  const full = Buffer.byteLength(`/${rel}`);
  const tooLong = (bytes, limit, what) => usage('DATA_PATH_TOO_LONG', `data/${rel}: ${what} is ${bytes} bytes, ${limits.filesystem ?? 'the image'} allows ${limit}`, {
    details: { path: rel, bytes, limit, scope: what, filesystem: limits.filesystem }, fix: 'shorten the file or directory name',
  });
  if (full > MAX_PATH_BYTES) throw tooLong(full, MAX_PATH_BYTES, 'path');
  if (!limits.nameMax) return;
  if (limits.scope === 'path' && full > limits.nameMax) throw tooLong(full, limits.nameMax, 'path');
  if (limits.scope === 'segment' && Buffer.byteLength(name) > limits.nameMax) throw tooLong(Buffer.byteLength(name), limits.nameMax, 'name');
}

/**
 * @param {string} dir
 * @param {{filesystem?: string, scope?: 'segment'|'path', nameMax?: number}} limits
 * @returns {Promise<{root, files: {rel, abs, size, mtime, atime}[], dirs: {rel, abs, mtime, atime}[], bytes}>}
 */
export async function snapshotDataDir(dir, limits = {}) {
  const root = path.resolve(dir);
  const st = await fs.lstat(root).catch(() => null);
  if (st?.isSymbolicLink()) throw invalid('link', '.', `${root} is a link; pass the real directory`);
  if (!st?.isDirectory()) throw usage('DATA_DIR_MISSING', `data directory ${root} does not exist`, { details: { dir: root }, fix: 'create the directory or pass --data <dir>' });
  const real = await fs.realpath(root);
  const files = []; const dirs = [];
  async function visit(abs, rel) {
    const names = (await fs.readdir(abs)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const stats = await Promise.all(names.map((name) => fs.lstat(path.join(abs, name))));
    const entries = await Promise.all(names.map(async (name, i) => {
      const childAbs = path.join(abs, name); const childRel = rel ? `${rel}/${name}` : name;
      const s = stats[i];
      if (s.isSymbolicLink()) throw invalid('link', childRel, `data/${childRel} is a symbolic link or junction`);
      if (s.isDirectory()) {
        if (IGNORED.dir.has(name)) return null;
        checkPath(childRel, name, limits);
        const sub = await visit(childAbs, childRel);
        return { dir: { rel: childRel, abs: childAbs, mtime: s.mtime, atime: s.atime }, sub };
      }
      if (s.isFile()) {
        if (IGNORED.file.has(name)) return null;
        checkPath(childRel, name, limits);
        if (!inside(real, await fs.realpath(childAbs))) throw invalid('outside', childRel, `data/${childRel} resolves outside ${root}`);
        return { file: { rel: childRel, abs: childAbs, size: s.size, mtime: s.mtime, atime: s.atime } };
      }
      throw invalid('special-file', childRel, `data/${childRel} is not a regular file`);
    }));
    const localFiles = []; const localDirs = [];
    for (const e of entries) {
      if (!e) continue;
      if (e.dir) { localDirs.push(e.dir, ...e.sub.dirs); localFiles.push(...e.sub.files); }
      else if (e.file) localFiles.push(e.file);
    }
    return { files: localFiles, dirs: localDirs };
  }
  const res = await visit(root, '');
  files.push(...res.files);
  dirs.push(...res.dirs);
  return { root, files, dirs, bytes: files.reduce((n, f) => n + f.size, 0) };
}

/* ------------------------------------------------------------------ *
 *  ESP-IDF 二进制分区表：32 字节一条（0xAA50 魔数、type、subtype、offset、size、16 字节标签、flags），
 *  0xEBEB 是 MD5 记录，0xFFFF 是擦除后的表尾
 * ------------------------------------------------------------------ */
const partitionError = (message, details) => fail('DATA_PARTITION_INVALID', message, { exit: EXIT.ENV, details });

export function parsePartitionTable(buf) {
  const entries = [];
  for (let o = 0; o + 32 <= buf.length; o += 32) {
    const magic = buf.readUInt16LE(o);
    if (magic === 0xebeb || magic === 0xffff) break;
    if (magic !== 0x50aa) throw partitionError(`partition table record ${o / 32} has magic 0x${magic.toString(16)}`, { record: o / 32 });
    const label = buf.subarray(o + 12, o + 28);
    entries.push({ type: buf[o + 2], subtype: buf[o + 3], offset: buf.readUInt32LE(o + 4), size: buf.readUInt32LE(o + 8), label: label.toString('utf8', 0, label.indexOf(0) < 0 ? 16 : label.indexOf(0)) });
  }
  if (!entries.length) throw partitionError('partition table is empty');
  return entries;
}

/** data 分区里与文件系统相容的那一个；给了标签就按标签找，多于一个且没给标签时要求指明。 */
export function selectPartition(entries, filesystem, label = null) {
  const subtypes = FILESYSTEMS[filesystem].subtypes;
  const candidates = entries.filter((e) => e.type === 0x01 && subtypes.includes(e.subtype));
  const listed = entries.map((e) => ({ label: e.label, type: e.type, subtype: e.subtype, offset: e.offset, size: e.size }));
  const picked = label ? candidates.filter((e) => e.label === label) : candidates;
  if (picked.length === 1) return picked[0];
  if (!picked.length) {
    throw fail('DATA_PARTITION_MISSING', label ? `no ${filesystem}-compatible data partition labelled "${label}"` : `the partition table has no data partition for ${filesystem}`, {
      exit: EXIT.USAGE, details: { filesystem, partitions: listed },
      fix: 'pick a partition scheme with a SPIFFS/LittleFS partition (e.g. -b esp32:esp32:esp32:PartitionScheme=default) or add one to partitions.csv',
    });
  }
  throw fail('DATA_PARTITION_AMBIGUOUS', `several data partitions fit ${filesystem}: ${picked.map((e) => e.label).join(', ')}`, {
    exit: EXIT.USAGE, details: { filesystem, partitions: listed }, fix: 'name one with data.partition (CLI: --data-partition <label>)',
  });
}

/** "4MB" / "4M" / "512KB" → 字节；不认识 → null。 */
export function parseFlashSize(s) {
  const m = /^(\d+)\s*([KM])B?$/i.exec(String(s ?? '').trim());
  return m ? Number(m[1]) * (m[2].toUpperCase() === 'K' ? 1024 : 1024 * 1024) : null;
}

function checkGeometry(layout, flashSize) {
  const { offset, size, page, block } = layout;
  const ok = [offset, size, page, block].every((n) => Number.isSafeInteger(n) && n >= 0) && size > 0 && page > 0 && block > 0
    && block % page === 0 && offset % block === 0 && size % block === 0 && (!flashSize || offset + size <= flashSize);
  if (!ok) throw partitionError(`filesystem region 0x${offset.toString(16)}+0x${size.toString(16)} does not fit page ${page} / block ${block}${flashSize ? ` / flash ${flashSize}` : ''}`, { ...layout, flashSize });
}

/* ------------------------------------------------------------------ *
 *  布局：boards.txt 声明线性 FS 区（build.spiffs_start…）的平台按它；否则读本次编译产出的分区表
 * ------------------------------------------------------------------ */
async function resolveLayout(ctx, board, prepared, buildDir, project) {
  const { props } = board; const { spec, def } = prepared;
  const flashSize = parseFlashSize(props.resolve('build.flash_size'));
  if (props.has('build.spiffs_start')) {
    const num = (k) => (props.resolve(k).trim() === '' ? null : Number(props.resolve(k)));
    const [start, end, block, page] = ['build.spiffs_start', 'build.spiffs_end', 'build.spiffs_blocksize', 'build.spiffs_pagesize'].map(num);
    if (start === null || end === null) {
      throw fail('DATA_PARTITION_MISSING', `${board.fqbn} has no filesystem area in the selected flash layout`, {
        exit: EXIT.USAGE, details: { filesystem: spec.filesystem }, fix: 'choose a flash size option with an FS area (e.g. :eesz=4M2M)',
      });
    }
    const layout = { offset: start, size: end - start, page, block, label: null, source: 'boards.txt' };
    checkGeometry(layout, flashSize);
    return layout;
  }
  const table = path.join(buildDir, `${project}.partitions.bin`);
  if (!(await exists(table))) {
    throw fail('DATA_STORAGE_UNSUPPORTED', `${board.fqbn} declares no filesystem layout (no partition table, no build.spiffs_* range)`, {
      exit: EXIT.ENV, details: { filesystem: spec.filesystem }, fix: 'data images are supported on platforms that describe their flash filesystem area (ESP32 family, ESP8266)',
    });
  }
  const part = selectPartition(parsePartitionTable(await fs.readFile(table)), spec.filesystem, spec.partition);
  const page = await platformNumber(ctx, board, def.page);
  const block = await platformNumber(ctx, board, SECTOR);
  if (!page) throw unknown('page size', spec.filesystem, def.page);
  if (!block) throw unknown('flash sector size', spec.filesystem, SECTOR);
  const layout = { offset: part.offset, size: part.size, page: page.value, block: block.value, label: part.label, source: 'partition-table' };
  checkGeometry(layout, flashSize);
  return layout;
}

/**
 * 构建前的准备：镜像工具（平台 toolsDependencies 声明，按需安装）、名长上限、源目录快照校验。
 * 尽早失败：编译之前就能发现不支持的板卡、缺目录、坏文件名。
 */
export async function prepareData(ctx, board, spec) {
  const def = FILESYSTEMS[spec.filesystem];
  const dep = board.tools.find((t) => t.name === def.tool);
  if (!dep) {
    throw fail('DATA_STORAGE_UNSUPPORTED', `${board.platform.id}@${board.platform.version} does not ship ${def.tool}, so it has no ${spec.filesystem} support`, {
      exit: EXIT.ENV, details: { filesystem: spec.filesystem, tools: board.tools.filter((t) => /^mk/.test(t.name)).map((t) => t.name) },
      fix: 'data images are supported on platforms that ship mklittlefs / mkspiffs (ESP32 family, ESP8266)',
    });
  }
  const dir = await materialize(ctx, board, `{runtime.tools.${def.tool}-${dep.version}.path}`);
  const exe = path.join(dir ?? '', process.platform === 'win32' ? `${def.tool}.exe` : def.tool);
  if (!dir || !(await exists(exe))) throw fail('DATA_TOOL_BROKEN', `${def.tool} is installed but ${exe} is missing`, { exit: EXIT.ENV, fix: `remove ${dir} and retry` });
  const name = await platformNumber(ctx, board, def.name.from);
  if (!name) throw unknown('file name length', spec.filesystem, def.name.from);
  const limits = { filesystem: spec.filesystem, scope: def.name.scope, nameMax: name.value - 1 };
  await snapshotDataDir(spec.dir, limits);
  return { spec, def, exe, limits, tool: `${dep.packager}:${dep.name}@${dep.version}` };
}

/* 暂存副本：镜像只来自校验过的快照（工具看不到链接，也不会在中途读到别的东西）；保留 mtime，与直接对源目录运行工具同结果 */
async function stage(snap, dir) {
  await rmrf(dir);
  await fs.mkdir(dir, { recursive: true });
  await Promise.all(snap.dirs.map((d) => fs.mkdir(path.join(dir, d.rel), { recursive: true })));
  await Promise.all(snap.files.map(async (f) => {
    const to = path.join(dir, f.rel);
    await fs.copyFile(f.abs, to);
    await fs.utimes(to, f.atime, f.mtime);
  }));
  for (const d of [...snap.dirs].reverse()) await fs.utimes(path.join(dir, d.rel), d.atime, d.mtime);
}

const FULL = /file system is full|no more free space|error\(-28\)|-10001/i;

/**
 * 生成镜像：<buildDir>/data/data.<fs>.bin（不在构建目录顶层，不影响链接戳）。
 * @returns {Promise<{filesystem, dir, image, partition: {offset, size, label, source}, geometry: {page, block}, files, bytes, imageSha256, tool}>}
 */
export async function makeDataImage(ctx, board, prepared, { buildDir, project, signal }) {
  const { spec, exe, limits } = prepared;
  const [layout, snap] = await Promise.all([
    resolveLayout(ctx, board, prepared, buildDir, project),
    snapshotDataDir(spec.dir, limits),
  ]);
  if (snap.bytes > layout.size) {
    throw fail('DATA_IMAGE_TOO_LARGE', `data/ holds ${snap.bytes} bytes but the ${spec.filesystem} partition has ${layout.size}`, {
      details: { bytes: snap.bytes, partitionSize: layout.size, filesystem: spec.filesystem }, fix: 'remove files from data/ or choose a partition scheme with a larger filesystem',
    });
  }
  const out = path.join(buildDir, 'data');
  const staged = path.join(out, 'stage');
  const image = path.join(out, `data.${spec.filesystem}.bin`);
  const tmp = `${image}.tmp`;
  await stage(snap, staged);
  await rmrf(tmp);
  const args = ['-c', staged, '-p', String(layout.page), '-b', String(layout.block), '-s', String(layout.size), tmp];
  ctx.log.step(`${spec.filesystem} image: ${snap.files.length} file(s), ${snap.bytes} bytes → 0x${layout.offset.toString(16)} (${layout.size} bytes)`);
  ctx.log.verbose(`${exe} ${args.join(' ')}`);
  try {
    const r = await run(exe, args, { cwd: out, signal });
    if (r.code !== 0) {
      const text = `${r.stdout}\n${r.stderr}`;
      if (FULL.test(text)) {
        throw fail('DATA_IMAGE_TOO_LARGE', `data/ (${snap.bytes} bytes of files) does not fit the ${layout.size}-byte ${spec.filesystem} partition once filesystem overhead is counted`, {
          details: { bytes: snap.bytes, partitionSize: layout.size, filesystem: spec.filesystem, stdout: r.stdout, stderr: r.stderr },
          fix: 'remove files from data/ or choose a partition scheme with a larger filesystem',
        });
      }
      const details = toolDetails([exe, ...args].join(' '), r);
      throw fail('DATA_IMAGE_FAILED', withFirstError(`${path.basename(exe)} failed (${signal?.aborted ? 'aborted' : toolReason(r, exe)})`, details), { details });
    }
    const size = (await fs.stat(tmp)).size;
    if (size !== layout.size) throw fail('DATA_IMAGE_FAILED', `${path.basename(exe)} wrote ${size} bytes, expected the partition size ${layout.size}`, { details: { size, partitionSize: layout.size } });
    await renameRetry(tmp, image);
  } finally {
    await rmrf(tmp);
    await rmrf(staged);
  }
  return {
    filesystem: spec.filesystem, dir: snap.root, image,
    partition: { offset: layout.offset, size: layout.size, label: layout.label, source: layout.source },
    geometry: { page: layout.page, block: layout.block },
    files: snap.files.length, bytes: snap.bytes, imageSha256: await sha256File(image), tool: prepared.tool,
  };
}

/* ------------------------------------------------------------------ *
 *  烧录：平台上传配方（esptool 的 write_flash / write-flash）里的 “地址 文件” 对整体换成 数据分区偏移 + 镜像；
 *  其余参数（端口、波特率、复位方式、flash 参数）原样保留。没有 write 命令的配方返回 null。
 * ------------------------------------------------------------------ */
const ADDRESS = /^(0x[0-9a-f]+|\d+)$/i;

export function dataWriteArgv(argv, offset, image) {
  const at = argv.findIndex((a) => a === 'write_flash' || a === 'write-flash');
  if (at < 0) return null;
  const out = argv.slice(0, at + 1); const rest = argv.slice(at + 1);
  let pairs = 0;
  for (let i = 0; i < rest.length; i++) {
    if (ADDRESS.test(rest[i]) && i + 1 < rest.length) { i++; pairs++; continue; }
    out.push(rest[i]);
  }
  return pairs ? [...out, `0x${offset.toString(16)}`, image] : null;
}
