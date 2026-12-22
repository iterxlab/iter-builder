/**
 * [INPUT]: 依赖 ./context、./commands 的命令注册表，core/errors 的 IterError/EXIT。
 * [OUTPUT]: 对外提供 main(argv) → 退出码；context:false 命令无需读取用户配置。
 * [POS]: src 的命令行外壳；只做参数解析、信封输出、退出码与 Ctrl+C（转成 interruptible 命令的 signal），业务全部在命令模块里。
 *        --json：stdout 只有一个 {ok, data|error} 信封，进度以 NDJSON 事件写 stderr；否则人读输出走 stderr、结果摘要走 stdout。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { EXIT, IterError } from './core/errors.mjs';

const RUNTIME_INFO_USAGE = 'iterb runtime-info [--json]      package version, API contract and runtime implementation identity';
const formatRuntimeInfo = (r) => `${r.package.name}@${r.package.version}  API ${r.apiVersion}\n${r.implementation.scope} ${r.implementation.algorithm}:${r.implementation.digest}`;

const GLOBAL = new Set(['json', 'verbose', 'quiet', 'help']);

/** 极简解析：--k v / --k=v / -b v / 布尔 flag / 可重复选项；位置参数按序保留。 */
export function parseArgs(argv, spec = {}) {
  const flags = {}; const positional = [];
  const alias = spec.alias ?? {}; const bools = new Set([...GLOBAL, ...(spec.boolean ?? [])]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { positional.push(...argv.slice(i + 1)); break; }
    const m = /^--?([^=]+)(?:=(.*))?$/.exec(a);
    if (!m || a === '-') { positional.push(a); continue; }
    const key = alias[m[1]] ?? m[1];
    let value;
    if (m[2] !== undefined) value = m[2];
    else if (bools.has(key)) value = true;
    else if (i + 1 < argv.length) value = argv[++i];
    else throw new IterError('USAGE', `--${key} needs a value`, { exit: EXIT.USAGE });
    /* 可重复的选项（如 --build-property、--library）收集成数组 */
    if ((spec.repeat ?? []).includes(key)) (flags[key] ??= []).push(value); else flags[key] = value;
  }
  return { flags, positional };
}

function printResult(result, json, human) {
  if (json) process.stdout.write(`${JSON.stringify({ ok: true, data: result ?? null }, null, 2)}\n`);
  else if (human && result !== undefined) process.stdout.write(`${human(result)}\n`);
}

function printError(e, json) {
  const err = e instanceof IterError ? e : new IterError('INTERNAL', String(e?.stack ?? e));
  if (json) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: { code: err.code, message: err.message, fix: err.fix, details: err.details } }, null, 2)}\n`);
  } else {
    process.stderr.write(`error ${err.code}: ${err.message}\n`);
    const output = err.details?.stderr || err.details?.stdout;
    if (output) process.stderr.write(`${output.trim()}\n`);
    if (err.details?.logPath) process.stderr.write(`full output: ${err.details.logPath}\n`);
    if (err.fix) process.stderr.write(`fix: ${err.fix}\n`);
  }
  return err.exit ?? EXIT.ERROR;
}

export async function main(argv) {
  const [name, ...rest] = argv;
  if (!name || name === 'help' || name === '--help' || name === '-h') { process.stdout.write((await import('./commands.mjs')).usage()); return EXIT.OK; }
  if (name === '--version' || name === 'version') { process.stdout.write(`${(await import('./version.mjs')).VERSION}\n`); return EXIT.OK; }
  if (name === 'runtime-info') {
    let json = rest.includes('--json');
    try {
      const { flags } = parseArgs(rest);
      json = Boolean(flags.json);
      if (flags.help) { process.stdout.write(`${RUNTIME_INFO_USAGE}\n`); return EXIT.OK; }
      const { runtimeInfo } = await import('./runtime-info.mjs');
      printResult(await runtimeInfo(), json, formatRuntimeInfo);
      return EXIT.OK;
    } catch (e) { return printError(e, json); }
  }
  const { COMMANDS } = await import('./commands.mjs');
  const cmd = COMMANDS[name];
  let json = rest.includes('--json');
  if (!cmd) return printError(new IterError('USAGE', `unknown command "${name}"`, { exit: EXIT.USAGE, fix: 'iterb help' }), json);
  try {
    const { flags, positional } = parseArgs(rest, cmd.args);
    json = Boolean(flags.json);
    if (flags.help) { process.stdout.write(`${cmd.usage}\n`); return EXIT.OK; }
    /* --json：stdout 只有信封，进度以 NDJSON 事件走 stderr（--quiet 时连事件也不要）；context:false 或按 flags 返回 false 时免加载 context/log 模块 */
    let ctx;
    const needContext = typeof cmd.context === 'function' ? cmd.context(flags) : cmd.context !== false;
    if (needContext) {
      const [{ createContext }, logMod] = await Promise.all([
        import('./context.mjs'),
        json && !flags.quiet ? import('./core/log.mjs') : Promise.resolve(null),
      ]);
      ctx = await createContext({ quiet: Boolean(flags.quiet), verbose: flags.verbose, onEvent: logMod ? logMod.ndjson() : undefined });
    }
    /* 长时间运行的命令（sim/monitor/debug/dev）：第一次 Ctrl+C 变成 abort('interrupt') 让它体面收尾，第二次按默认行为退出 */
    const ac = cmd.interruptible ? new AbortController() : null;
    const onInt = () => ac.abort('interrupt');
    if (ac) process.once('SIGINT', onInt);
    let result;
    try { result = await cmd.run(ctx, { flags, positional, signal: ac?.signal }); } finally { if (ac) process.off('SIGINT', onInt); }
    printResult(result, json, cmd.human);
    return result?.exitCode ?? EXIT.OK;
  } catch (e) { return printError(e, json); }
}
