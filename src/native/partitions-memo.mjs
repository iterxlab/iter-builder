/**
 * [INPUT]: 依赖 core/fsx 的 sha256/writeFileAtomic。
 * [OUTPUT]: 对外提供 partitionsMemo(argv, {cwd, dir}) → null（不适用）| {hit: true} | {hit: false, store()}。
 * [POS]: native 的 gen_esp32part 结果记忆：Windows 平台包里的 gen_esp32part.exe 是 PyInstaller 单文件程序，每次启动都要解包（约 1–3 s），
 *        而它的输出只取决于程序本身、参数与输入文件内容。三者摘要为键，命中就直接写出上次真工具产出的字节；未命中照常运行真工具再记下。
 *        输入里有 $ 或 %（gen_esp32part 会用环境变量展开）、参数超出 [-q] 输入 输出 形态时不记忆。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256, writeFileAtomic } from '../core/fsx.mjs';

const VERSION = 'gen_esp32part-memo/1';

/**
 * @param {string[]} argv  [gen_esp32part.exe, ...参数]
 * @param {{cwd: string, dir: string}} opts  dir：记忆目录
 */
export async function partitionsMemo(argv, { cwd, dir }) {
  if (!dir || !/^gen_esp32part\.exe$/i.test(path.basename(argv[0] ?? ''))) return null;
  const args = argv.slice(1);
  const flags = args.slice(0, -2); const [input, output] = args.slice(-2).map((f) => path.resolve(cwd, f ?? ''));
  if (args.length < 2 || flags.some((f) => f !== '-q' && f !== '--quiet') || args.slice(-2).some((a) => a.startsWith('-') || a === '')) return null;
  if (input.toLowerCase() === output.toLowerCase()) return null;
  const [exe, csv] = await Promise.all([fs.readFile(path.resolve(cwd, argv[0])), fs.readFile(input)].map((p) => p.catch(() => null)));
  if (!exe || !csv || csv.includes('$') || csv.includes('%')) return null;
  const file = path.join(dir, `${sha256([VERSION, sha256(exe), flags.join(' '), sha256(csv)].join('\n'))}.bin`);
  const cached = await fs.readFile(file).catch(() => null);
  if (cached) {
    await writeFileAtomic(output, cached);
    return { hit: true };
  }
  return { hit: false, store: async () => writeFileAtomic(file, await fs.readFile(output)) };
}
