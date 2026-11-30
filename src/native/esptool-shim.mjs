#!/usr/bin/env node
/**
 * [INPUT]: 依赖 ./esp-image 的 elf2image/mergeBin/CHIPS/FLASH_MODES，./esp-chips 的 FLASH_SIZES，core/fsx 的 writeFileAtomic，node:child_process 的 spawnSync。
 * [OUTPUT]: 对外提供 parseEsptool(args) → job | null、runJob(job, cwd)（Windows 上由 index.mjs 的 builtin 直接调用）；作为可执行入口：node esptool-shim.mjs <真 esptool> <esptool 参数...>。
 * [POS]: native 的 esptool 替身，由 index.mjs 的 useNativeTools 写出的 sh 包装调用；
 *        只接管 Arduino-ESP32 配方里那三种 elf2image/merge-bin 形态，其余（或任何异常）原样交给真工具，退出码透传。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeFileAtomic } from '../core/fsx.mjs';
import { FLASH_SIZES } from './esp-chips.mjs';
import { CHIPS, FLASH_MODES, elf2image, mergeBin } from './esp-image.mjs';

/* ------------------------------------------------------------------ *
 *  选项表：拼写变体 → 字段名；表外的任何 "-" 开头参数都让解析失败（返回 null）
 * ------------------------------------------------------------------ */
const FLASH_OPTS = {
  '--flash-mode': 'flashMode', '--flash_mode': 'flashMode', '-fm': 'flashMode',
  '--flash-freq': 'flashFreq', '--flash_freq': 'flashFreq', '-ff': 'flashFreq',
  '--flash-size': 'flashSize', '--flash_size': 'flashSize', '-fs': 'flashSize',
  '--output': 'output', '-o': 'output',
};
const ELF_OPTS = { ...FLASH_OPTS, '--elf-sha256-offset': 'sha256Offset', '--elf_sha256_offset': 'sha256Offset' };
const MERGE_OPTS = { ...FLASH_OPTS, '--pad-to-size': 'padToSize', '--pad_to_size': 'padToSize' };
const PAD_SIZES = { '256KB': 256 << 10, '512KB': 512 << 10, ...Object.fromEntries(Object.keys(FLASH_SIZES).map((k) => [k, parseInt(k, 10) << 20])) };

/** 整数参数：0x 十六进制或无前导零的十进制，其余写法不认。 */
function parseInt0(s) {
  return /^(0x[0-9a-f]+|0|[1-9]\d*)$/i.test(s ?? '') ? Number(s) : null;
}

/* 选项 + 位置参数；重复选项、缺值、未知选项 → null */
function scan(args, table) {
  const opts = {}; const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith('-')) { positionals.push(a); continue; }
    const key = table[a];
    if (!key || key in opts || i + 1 >= args.length) return null;
    opts[key] = args[++i];
  }
  return { opts, positionals };
}

/* ------------------------------------------------------------------ *
 *  子命令：elf2image（三项 flash 参数必须显式给出）/ merge-bin（三项必须是 keep）
 * ------------------------------------------------------------------ */
function parseElf2image(chip, rest) {
  const r = scan(rest, ELF_OPTS);
  if (!r || r.positionals.length !== 1 || !r.opts.output) return null;
  const { flashMode, flashFreq, flashSize, output } = r.opts;
  const sha256Offset = r.opts.sha256Offset === undefined ? 0 : parseInt0(r.opts.sha256Offset);
  const valid = flashMode in FLASH_MODES && flashFreq in CHIPS[chip].freq && flashSize in FLASH_SIZES && sha256Offset !== null;
  return valid ? { kind: 'elf2image', chip, input: r.positionals[0], output, flashMode, flashFreq, flashSize, sha256Offset } : null;
}

function parseMergeBin(chip, rest) {
  const r = scan(rest, MERGE_OPTS);
  if (!r || !r.opts.output || r.positionals.length < 2 || r.positionals.length % 2) return null;
  const { flashMode, flashFreq, flashSize, padToSize, output } = r.opts;
  if ([flashMode, flashFreq, flashSize].some((v) => v !== 'keep')) return null;
  if (padToSize !== undefined && !(padToSize in PAD_SIZES)) return null;
  const parts = [];
  for (let i = 0; i < r.positionals.length; i += 2) parts.push({ addr: parseInt0(r.positionals[i]), file: r.positionals[i + 1] });
  if (parts.some((p) => p.addr === null)) return null;
  return { kind: 'merge-bin', chip, output, padToSize: PAD_SIZES[padToSize] ?? 0, parts };
}

/** esptool 参数 → 进程内 job；任何没有完全理解的形态返回 null。 */
export function parseEsptool(args) {
  const [flag, chip, command, ...rest] = args;
  if ((flag !== '--chip' && flag !== '-c') || !Object.hasOwn(CHIPS, chip ?? '')) return null;
  if (command === 'elf2image') return parseElf2image(chip, rest);
  if (command === 'merge-bin') return parseMergeBin(chip, rest);
  return null;
}

/* ------------------------------------------------------------------ *
 *  执行：进程内完成；失败（含超出已验证语义）一律交还真工具，由它给出权威结果或错误
 * ------------------------------------------------------------------ */
/** 进程内执行 parseEsptool 的 job；相对路径按 cwd（配方的工作目录）解析。 */
export async function runJob(job, cwd = process.cwd()) {
  const at = (file) => path.resolve(cwd, file);
  if (job.kind === 'elf2image') {
    const image = elf2image(await fs.readFile(at(job.input)), job.chip, job);
    return writeFileAtomic(at(job.output), image);
  }
  const parts = await Promise.all(job.parts.map(async (p) => ({ addr: p.addr, data: await fs.readFile(at(p.file)) })));
  return writeFileAtomic(at(job.output), mergeBin(parts, job.padToSize));
}

async function main([real, ...args]) {
  const job = process.env.ITERB_NATIVE_ESPTOOL === '0' ? null : parseEsptool(args);
  if (job && (await runJob(job).then(() => true, () => false))) return 0;
  const r = spawnSync(real, args, { stdio: 'inherit' });
  if (r.error) { process.stderr.write(`esptool-shim: ${r.error.message}\n`); return 127; }
  return r.status ?? 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then((code) => process.exit(code));
}
