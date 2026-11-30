/**
 * [INPUT]: 依赖 node:fs/promises、node:path；外部命令由调用方传入的 external(argv, cwd) 判定并执行。
 * [OUTPUT]: 对外提供 windowsCommandLine(args)（与 Node/libuv 在 Windows 上拼命令行一致）、planCmd(argv, {cwd, env, external}) → 动作列表 | null、
 *           runCmd(argv, opts) → 是否已进程内完成。
 * [POS]: native 的 cmd.exe 子集：平台配方钩子（ESP32 的 `cmd /c if exist … COPY /y …`、`type nul > …`、`echo … > …`、
 *        IF EXIST … ( … ) ELSE ( … )）在进程内执行，省掉每条约 0.1–0.4 s 的 cmd.exe 启动。
 *        只认语义完全确定的形态：任何没完全理解的字符、命令、开关或文件状态都返回 null，由调用方照旧交给真 cmd。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';

/* ------------------------------------------------------------------ *
 *  命令行：Node 在 Windows 上不经 shell 启动时，由 libuv 把 argv 拼成一行（含空白的参数加引号）。
 *  cmd /c 解析的是这一行，所以这里先按同样规则拼回去再解析；带引号或以 \ 结尾需加引号的参数不处理。
 * ------------------------------------------------------------------ */
export function windowsCommandLine(args) {
  const out = [];
  for (const a of args) {
    if (a.includes('"')) return null;
    if (a !== '' && !/[ \t]/.test(a)) { out.push(a); continue; }
    if (a.endsWith('\\')) return null;
    out.push(`"${a}"`);
  }
  return out.join(' ');
}

/* ------------------------------------------------------------------ *
 *  词法：空白分隔；"…" 内原样；&&、(、)、>、>> 只认独立成词的形态。
 *  % 与 ! 会被 cmd 展开，^ | < & 是其余操作符：出现就不处理。
 * ------------------------------------------------------------------ */
function lex(line) {
  if (/[%!]/.test(line)) return null;
  const tokens = []; let i = 0;
  while (i < line.length) {
    if (line[i] === ' ') { i++; continue; }
    const start = i; let quoted = false;
    while (i < line.length && (quoted || line[i] !== ' ')) {
      if (line[i] === '"') quoted = !quoted;
      i++;
    }
    if (quoted) return null;
    const raw = line.slice(start, i);
    const bare = raw.replace(/"[^"]*"/g, '');
    if (['&&', '(', ')', '>', '>>'].includes(raw)) { tokens.push({ op: raw, start, end: i }); continue; }
    if (/[\^|<>&()\t]/.test(bare)) return null;
    tokens.push({ raw, value: raw.replace(/"/g, ''), start, end: i });
  }
  return tokens;
}

/* ------------------------------------------------------------------ *
 *  语法：line := seq；seq := cmd ('&&' cmd)*；
 *        cmd := IF [NOT] EXIST path body | '(' seq ')' | simple；
 *        body := '(' seq ')' [ELSE (block | IF…)] | 不含 && 的单条命令（cmd 里 IF 的命令延伸到行尾）。
 *  条件在规划时求值，所以条件只能出现在任何动作之前（之后的条件可能依赖前面动作的结果）。
 * ------------------------------------------------------------------ */
const DEVICES = /^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i;

class Unsupported extends Error {}
const no = () => { throw new Unsupported(); };

function parser(line, tokens, ctx) {
  let pos = 0;
  const peek = () => tokens[pos];
  const word = (t, w) => t && !t.op && t.raw.toLowerCase() === w;
  const pathOf = (t) => {
    /* 通配、设备名、结尾分隔符（cmd 当目录）、盘符相对路径（C:foo）、\\?\ 与 \\.\ 命名空间：语义与 path.resolve 不同，不处理 */
    if (!t || t.op || !t.value || /[*?]/.test(t.value) || /[\\/:]$/.test(t.value) || /^[a-z]:(?![\\/])/i.test(t.value)
      || /^[\\/]{2}[?.][\\/]/.test(t.value) || DEVICES.test(path.basename(t.value))) no();
    return path.resolve(ctx.cwd, t.value);
  };

  async function seq(inBlock) {
    await cmd(inBlock, true);
    while (peek()?.op === '&&') { pos++; await cmd(inBlock, true); }
  }

  async function cmd(inBlock, chainable) {
    const t = peek() ?? no();
    if (t.op === '(') { pos++; await seq(true); if (peek()?.op !== ')') no(); pos++; return; }
    if (word(t, 'if')) return ifCmd(inBlock);
    return simple(inBlock, chainable);
  }

  async function ifCmd(inBlock) {
    pos++;
    let negate = false;
    if (word(peek(), 'not')) { negate = true; pos++; }
    if (!word(peek(), 'exist')) no();
    pos++;
    const target = pathOf(tokens[pos++]);
    if (ctx.actions.length) no();
    const hit = ctx.dry ? false : (await fs.stat(target).then(() => true, () => false)) !== negate;
    /* 不走的分支只做语法检查：cmd 不会执行其中的命令，也不会打开其中的重定向 */
    const branch = async (taken) => {
      const saved = { actions: ctx.actions, dry: ctx.dry };
      if (!taken) Object.assign(ctx, { actions: [], dry: true });
      try { await cmd(inBlock, false); } finally { Object.assign(ctx, saved); }
    };
    const block = peek()?.op === '(';
    await branch(hit);
    if (block && word(peek(), 'else')) {
      pos++;
      if (peek()?.op !== '(' && !word(peek(), 'if')) no();
      await branch(!hit && !ctx.dry);
    }
    if (peek()?.op === '&&') no();
  }

  /* 单条命令：到 && / 块结束 / 行尾为止；重定向只认 > / >> 加目标 */
  async function simple(inBlock, chainable) {
    const words = []; const redirects = [];
    const first = pos; let end = line.length;
    while (pos < tokens.length) {
      const t = tokens[pos];
      if (t.op === '&&') { if (!chainable) no(); end = t.start; break; }
      if (t.op === ')') { if (!inBlock) no(); end = t.start; break; }
      if (t.op === '(') no();
      if (t.op === '>' || t.op === '>>') {
        const target = tokens[pos + 1];
        if (!target || target.op) no();
        redirects.push({ append: t.op === '>>', file: pathOf(target), start: t.start, end: target.end });
        pos += 2; continue;
      }
      words.push(t); pos++;
    }
    if (!words.length) no();
    if (ctx.dry) return;
    const name = words[0].raw.toLowerCase();
    if (name === 'copy') return copyCmd(words.slice(1), redirects);
    if (name === 'type') return typeCmd(words.slice(1), redirects);
    if (name === 'echo') { if (inBlock) no(); return echoCmd(tokens[first], end, redirects); } // 块内 ) 前的空白算不算文本未验证
    if (redirects.length || ['else', 'not', 'exist'].includes(name)) no();
    const job = await ctx.external(words.map((w) => w.value), ctx.cwd);
    if (!job) no();
    ctx.actions.push(job);
  }

  /* COPY [/Y] 源 目标：单个普通文件到文件路径；目标已存在而没有 /Y（会提问）、COPYCMD 改了默认值都不处理 */
  async function copyCmd(args, redirects) {
    if (redirects.length || ctx.env.COPYCMD !== undefined) no();
    let overwrite = false;
    if (args[0]?.raw.toLowerCase() === '/y') { overwrite = true; args = args.slice(1); }
    if (args.length !== 2 || args.some((a) => a.value.startsWith('/') || /[+,;=]/.test(a.value))) no();
    const [from, to] = args.map(pathOf);
    const [src, dst] = await Promise.all([from, to].map((p) => fs.stat(p).catch(() => null)));
    if (!src?.isFile() || dst?.isDirectory() || (dst && !overwrite) || path.resolve(from).toLowerCase() === path.resolve(to).toLowerCase()) no();
    ctx.actions.push(() => fs.copyFile(from, to));
  }

  /* TYPE NUL > 文件：建立或截断为空文件 */
  async function typeCmd(args, redirects) {
    if (args.length !== 1 || args[0].raw.toLowerCase() !== 'nul' || redirects.length !== 1 || redirects[0].append) no();
    const { file } = redirects[0];
    ctx.actions.push(() => fs.writeFile(file, ''));
  }

  /* ECHO 文本 > / >> 文件：文本是 echo 后一个分隔符起到命令结束的原文，去掉重定向片段（两侧空白保留），以 CRLF 结尾 */
  async function echoCmd(head, end, redirects) {
    if (redirects.length !== 1 || line[head.end] !== ' ') no();
    const { file, append, start: rs, end: re } = redirects[0];
    const text = line.slice(head.end + 1, rs) + line.slice(re, end);
    const trimmed = text.trim().toLowerCase();
    if (!trimmed || trimmed === 'on' || trimmed === 'off' || trimmed.startsWith('/') || !/^[\x20-\x7e]*$/.test(text)) no();
    const data = `${text}\r\n`;
    ctx.actions.push(() => (append ? fs.appendFile(file, data) : fs.writeFile(file, data)));
  }

  return { seq, done: () => pos === tokens.length };
}

/**
 * cmd /c 命令 → 动作列表（规划时已按真实文件状态求值条件）；没完全理解返回 null。
 * @param {string[]} argv  ['cmd', '/c', ...]
 * @param {{cwd: string, env: object, external: (argv: string[], cwd: string) => Promise<(() => Promise<void>) | null>}} opts
 */
export async function planCmd(argv, { cwd, env, external }) {
  if (!/^cmd(\.exe)?$/i.test(argv[0] ?? '') || !/^\/c$/i.test(argv[1] ?? '')) return null;
  const line = windowsCommandLine(argv.slice(2));
  if (!line || line.startsWith('"')) return null;
  const tokens = lex(line);
  if (!tokens?.length) return null;
  const ctx = { cwd, env, external: external ?? (async () => null), actions: [], dry: false };
  const p = parser(line, tokens, ctx);
  try {
    await p.seq(false);
    if (!p.done()) return null;
  } catch (e) {
    if (e instanceof Unsupported) return null;
    throw e;
  }
  return ctx.actions;
}

/**
 * 进程内执行 cmd /c；返回 false 表示没有接管（调用方照旧启动 cmd）。
 * 第一个动作就失败时也返回 false：尚无任何副作用，交给真 cmd 给出权威结果与错误信息；之后的失败直接抛出。
 */
export async function runCmd(argv, opts) {
  const actions = await planCmd(argv, opts);
  if (!actions) return false;
  for (let i = 0; i < actions.length; i++) {
    try { await actions[i](); } catch (e) { if (i === 0) return false; throw e; }
  }
  return true;
}
