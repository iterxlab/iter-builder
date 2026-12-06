/**
 * [INPUT]: 依赖 ./assets.json（CMake、Ninja 官方发布的固定版本与 sha256），store 的下载解包与工具定位，core/proc 的 run，store/gc 的 buildDirLock（构建目录唯一的锁，也是容量淘汰的互斥）。
 * [OUTPUT]: 对外提供 isCmakeProject(dir)、readProjectChip(dir)、buildCmake(ctx, {sketch, buildDir?, buildType?, defines?, outputDir?, clean?, signal?}) → BuildResult；--clean、configure、build、取产物与导出持有 <buildDir>.lock（跨进程互斥，同 Arduino 构建）。
 * [POS]: build 的 CMake 入口；CubeMX 等工程不走 Arduino 配方，工程自己的 CMakeLists 和工具链文件说了算，iterb 只负责受管的 GCC、CMake、Ninja 与产物清单。构建目录在工程之外，不弄脏源码树。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { chmod, copyFile, mkdir, open, readdir, readFile, rm, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { dirs } from '../../core/config.mjs';
import { withSignal } from '../../core/abort.mjs';
import { fail, EXIT } from '../../core/errors.mjs';
import { exists, sha256, sha256File, touch, withLock, writeJsonAtomic } from '../../core/fsx.mjs';
import { buildDirLock } from '../../store/gc.mjs';
import { run } from '../../core/proc.mjs';
import { download } from '../../store/download.mjs';
import { extractArchive } from '../../store/extract.mjs';
import { hostId } from '../../store/hosts.mjs';
import { locateAnyTool } from '../../store/install.mjs';

const ASSETS = JSON.parse(readFileSync(new URL('./assets.json', import.meta.url), 'utf8'));
const ARM_TOOLCHAIN = 'xpack-arm-none-eabi-gcc';
const ARM_PREFIX = 'arm-none-eabi-';
const TOOLCHAIN_CANDIDATES = ['cmake/gcc-arm-none-eabi.cmake', 'gcc-arm-none-eabi.cmake', 'cmake/arm-none-eabi.cmake', 'arm-none-eabi.cmake', 'cmake/toolchain.cmake', 'toolchain.cmake'];
const BUILD_TIMEOUT_MS = 20 * 60_000;
const WIN = process.platform === 'win32';

/** 有 CMakeLists.txt 而根目录没有 .ino 才算 CMake 工程：Arduino sketch 永远走 Arduino 配方。 */
export async function isCmakeProject(dir) {
  const root = path.resolve(dir);
  if (!(await exists(path.join(root, 'CMakeLists.txt')))) return false;
  return !(await readdir(root)).some((name) => name.endsWith('.ino'));
}

/** CubeMX 工程的芯片写在 .ioc 里；没有就返回 null，由调用方要求 -b 指定。 */
export async function readProjectChip(dir) {
  const root = path.resolve(dir);
  const ioc = (await readdir(root)).find((name) => name.endsWith('.ioc'));
  if (!ioc) return null;
  const m = /^Mcu\.(?:UserName|Name)=(\S+)/m.exec(await readFile(path.join(root, ioc), 'utf8'));
  return m ? m[1] : null;
}

async function ensureAsset(ctx, name) {
  const spec = ASSETS[name]; const host = spec.hosts[hostId()];
  if (!host) throw fail('HOST_UNSUPPORTED', `${name} ${spec.version} has no build for ${hostId()}`, { exit: EXIT.ENV, details: { hosts: Object.keys(spec.hosts) } });
  const dir = path.join(dirs(ctx.env).packages, 'iterb', 'tools', name, spec.version);
  const exe = path.join(dir, host.exe);
  if (await exists(exe)) return exe;
  await withLock(`${dir}.lock`, async () => {
    if (await exists(exe)) return;
    const archive = await download({ url: `${spec.baseUrl}/${host.fileName}`, checksum: `SHA-256:${host.sha256}`, size: host.size, fileName: host.fileName }, ctx);
    ctx.log.step(`install ${name} ${spec.version}`);
    await extractArchive(archive, dir, { signal: ctx.signal });
    await writeJsonAtomic(path.join(dir, 'iterb.json'), { kind: 'tool', name, version: spec.version, sha256: host.sha256 });
  }, { signal: ctx.signal });
  if (!(await exists(exe))) throw fail('TOOL_BROKEN', `${name} installed but ${exe} is missing`, { exit: EXIT.ENV });
  if (!WIN) await chmod(exe, 0o755);
  return exe;
}

async function ensureArmToolchain(ctx) {
  const tool = await locateAnyTool(ctx, ARM_TOOLCHAIN, ['STMicroelectronics']);
  if (!tool) throw fail('TOOL_UNKNOWN', `${ARM_TOOLCHAIN} is not available`, { exit: EXIT.ENV, fix: 'iterb install STMicroelectronics:stm32' });
  return { bin: path.join(tool.dir, 'bin'), version: tool.version };
}

async function findToolchainFile(root, requested) {
  if (requested) return path.resolve(root, requested);
  const paths = TOOLCHAIN_CANDIDATES.map((c) => path.join(root, c));
  const found = await Promise.all(paths.map((p) => exists(p)));
  const hit = found.indexOf(true);
  if (hit >= 0) return paths[hit];
  throw fail('CMAKE_TOOLCHAIN_MISSING', 'no arm-none-eabi toolchain file found in this CMake project', {
    exit: EXIT.USAGE, details: { looked: TOOLCHAIN_CANDIDATES }, fix: 'pass --toolchain-file <path>',
  });
}

/* 配置和构建都可能失败：把工具原话交给调用方，不解释 */
async function step(label, exe, args, opts) {
  opts.log.verbose(`${exe} ${args.join(' ')}`);
  const r = await run(exe, args, { env: opts.env, signal: opts.signal, timeoutMs: BUILD_TIMEOUT_MS });
  if (r.code !== 0) throw fail('COMMAND_FAILED', `${label} failed (exit ${r.code})`, { details: { command: `${exe} ${args.join(' ')}`, stdout: r.stdout.slice(-8000), stderr: r.stderr.slice(-8000) } });
  return r;
}

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

async function isElf(file) {
  const handle = await open(file, 'r');
  try {
    const { buffer } = await handle.read(Buffer.alloc(ELF_MAGIC.length), 0, ELF_MAGIC.length, 0);
    return buffer.equals(ELF_MAGIC);
  } finally { await handle.close(); }
}

/* add_executable 默认没有后缀，不是每个工程都像 CubeMX 那样设 .elf：先认文件头并复制成 .elf（旧副本一并覆盖），没有才找现成的 .elf */
async function findElf(buildDir) {
  const files = (await readdir(buildDir, { withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => entry.name);
  for (const name of files.filter((file) => !file.endsWith('.elf'))) {
    const file = path.join(buildDir, name);
    if (await isElf(file)) { await copyFile(file, `${file}.elf`); return `${file}.elf`; }
  }
  const named = files.find((name) => name.endsWith('.elf'));
  if (named) return path.join(buildDir, named);
  throw fail('CMAKE_NO_ELF', `the build finished but produced no ELF in ${buildDir}`, { exit: EXIT.ERROR });
}

/* 产物：工程产出的 ELF 为准，.bin/.hex 由同一工具链转出，放在 ELF 旁边 */
async function collectArtifacts(buildDir, bin, opts) {
  const elf = await findElf(buildDir); const stem = elf.slice(0, -4);
  const [, , size] = await Promise.all([
    step('objcopy', path.join(bin, `${ARM_PREFIX}objcopy`), ['-O', 'binary', elf, `${stem}.bin`], opts),
    step('objcopy', path.join(bin, `${ARM_PREFIX}objcopy`), ['-O', 'ihex', elf, `${stem}.hex`], opts),
    step('size', path.join(bin, `${ARM_PREFIX}size`), [elf], opts),
  ]);
  const [text, data, bss] = size.stdout.trim().split('\n').at(-1).trim().split(/\s+/).map(Number);
  const names = [`${path.basename(stem)}.elf`, `${path.basename(stem)}.bin`, `${path.basename(stem)}.hex`];
  const artifacts = await Promise.all(names.map(async (name) => {
    const p = path.join(buildDir, name);
    const [st, digest] = await Promise.all([stat(p), sha256File(p)]);
    return { name, path: p, size: st.size, sha256: digest };
  }));
  return { artifacts, size: { program: text + data, data: data + bss } };
}

export async function buildCmake(ctx, req) {
  ctx = withSignal(ctx, req.signal); // 取消贯穿到 CMake / Ninja / 工具链的下载与解包
  const t0 = performance.now();
  const root = path.resolve(req.sketch); const buildType = req.buildType ?? 'Debug'; const defines = req.defines ?? [];
  const [cmake, ninja, gcc] = await Promise.all([ensureAsset(ctx, 'cmake'), ensureAsset(ctx, 'ninja'), ensureArmToolchain(ctx)]);
  const toolchainFile = await findToolchainFile(root, req.toolchainFile);
  const buildDir = path.resolve(req.buildDir ?? path.join(dirs(ctx.env).cache, 'builds', sha256(`cmake\n${root}\n${buildType}\n${defines.join('\n')}`).slice(0, 16)));
  const env = { ...ctx.env, PATH: [gcc.bin, path.dirname(ninja), ctx.env.PATH].join(path.delimiter) };
  const opts = { env, signal: req.signal, log: ctx.log };
  /* 同一构建目录同一时刻只给一个构建用（跨进程，与 Arduino 构建的 <buildDir>.lock 同一做法）：--clean、configure、build、取产物与导出整段在锁里，
   * 并行的两个进程不会一个在清空 / 重新 configure、另一个正在 ninja 或读 ELF */
  const { artifacts, size } = await withLock(buildDirLock(buildDir), async () => {
    if (req.clean) await rm(buildDir, { recursive: true, force: true });
    await mkdir(buildDir, { recursive: true });
    await touch(buildDir); // 最近使用（缺省位置的构建目录按它做容量淘汰）
    ctx.log.step(`cmake configure ${path.basename(root)} (${buildType})`);
    await step('cmake configure', cmake, ['-S', root, '-B', buildDir, '-G', 'Ninja', `-DCMAKE_MAKE_PROGRAM=${ninja}`, `-DCMAKE_BUILD_TYPE=${buildType}`, `-DCMAKE_TOOLCHAIN_FILE=${toolchainFile}`, ...defines.map((d) => `-D${d}`)], opts);
    ctx.log.step(`cmake build ${path.basename(root)}`);
    await step('cmake build', cmake, ['--build', buildDir], opts);
    const collected = await collectArtifacts(buildDir, gcc.bin, opts);
    if (req.outputDir) {
      await mkdir(path.resolve(req.outputDir), { recursive: true });
      await Promise.all(collected.artifacts.map((a) => copyFile(a.path, path.join(path.resolve(req.outputDir), a.name))));
    }
    await touch(buildDir);
    return collected;
  }, { signal: req.signal, waitMs: 60 * 60_000, fix: `another iterb is building the same CMake project into ${buildDir}; wait for it, or stop it and retry` });
  return {
    kind: 'cmake', sketch: root, buildType, chip: await readProjectChip(root), buildDir, artifacts, size,
    tools: [`${ARM_TOOLCHAIN}@${gcc.version}`, `cmake@${ASSETS.cmake.version}`, `ninja@${ASSETS.ninja.version}`],
    timings: { total: Math.round(performance.now() - t0) },
  };
}
