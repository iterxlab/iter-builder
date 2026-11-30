/**
 * [INPUT]: 无依赖（纯函数）。
 * [OUTPUT]: 对外提供 preprocessorSkeleton(text, {macroSafe}) → 预处理指令骨架（null = 无法安全判断），includeLookups(text) → 文件里字面写出的头文件查找名（含 #pragma GCC dependency；null = 有计算出的名字或 #embed / __has_embed），
 *           hasIncludeQueries(text) → 字面写出的 __has_include / __has_include_next 查找 [{name, next}]（null = 有计算出的操作数）。
 * [POS]: build 的 C/C++ 指令词法层；依赖发现的缓存键（discover）与 include 解析事实（lookups）共用同一个扫描器。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* ------------------------------------------------------------------ *
 *  发现结果只取决于预处理指令（#include / #if / #define …）与 include 目录：普通代码行改了，缺哪个头文件不会变。
 *  缓存键因此取“预处理骨架”而不是全文——改函数体不再触发整份 -E 预处理。骨架由一个小的 C/C++ 词法扫描得出（翻译阶段 1–3 的子集）：
 *  - 反斜杠续行先拼接（原始字符串里不拼接，与标准一致）；注释换成一个空格，指令跨多行块注释时照样延续到注释之后；
 *  - 认得字符串、字符字面量（含 u8/u/U/L 前缀）、原始字符串 R"d(...)d"（含 u8R/uR/UR/LR）与 pp-number（含 C++14 数字分隔符 1'000）：
 *    其中的 #、/*、// 不是指令也不是注释（内嵌网页里 CSS 的 #id、颜色值不再进骨架）；
 *  - 只有逻辑行第一个记号是 # 或 %: 的才是指令，进骨架（#if/#ifdef/#elif/__has_include 等原样保留），空白归一成一个空格；
 *    剔除 #line 与 GCC 行号标记（sketch 暂存时插入，随行数变化，不影响头文件解析）；
 *  - 无法安全判断时整份退回全文键（返回 null）：__LINE__ / __COUNTER__ 作为真记号出现（代码或指令里；注释、字符串里的不算），
 *    _Pragma 作为真记号出现（运算符形式的 #pragma，可改宏定义），原始字符串或块注释没有结束。
 *  含换行的块注释之后同一行的 #、指令里没闭合的引号（#error don't）都按保守方向处理：宁多不漏。
 * ------------------------------------------------------------------ */
const LINE_MARKER = /^(#|%:)\s*(line\b|\d)/;
const UNSAFE = new Set(['__LINE__', '__COUNTER__', '_Pragma']);
const RAW_PREFIX = new Set(['R', 'u8R', 'uR', 'UR', 'LR']);
const STR_PREFIX = new Set(['u8', 'u', 'U', 'L']);
const IDENT_START = /[A-Za-z_$\u0080-\uffff]/;
const IDENT_PART = /[A-Za-z0-9_$\u0080-\uffff]/;
const SPACE = /[ \t\f\v\r]/;

export function preprocessorSkeleton(text, { macroSafe = true } = {}) {
  const n = text.length;
  const eol = (j) => text[j] === '\n' || (text[j] === '\r' && text[j + 1] === '\n');
  /* 跳过反斜杠续行，返回下一个有效字符的位置 */
  const skip = (j) => {
    while (text[j] === '\\' && (text[j + 1] === '\n' || (text[j + 1] === '\r' && text[j + 2] === '\n'))) j += text[j + 1] === '\n' ? 2 : 3;
    return j;
  };
  const kept = [];
  let line = []; let directive = false; let first = true;
  const endLine = () => {
    if (directive) {
      const d = line.join('').replace(/\s+/g, ' ').trim();
      if (!LINE_MARKER.test(d)) kept.push(d);
    }
    line = []; directive = false; first = true;
  };
  const emit = (s) => { if (directive) line.push(s); };
  /* 普通字符串 / 字符字面量：到未转义的同种引号为止；行尾仍未闭合（#error don't、#if 0 块里的撇号）就止于行尾 */
  /* 不在指令里时内容不进骨架，只找结尾（SDK 头文件里的大量字符串逐字拼接是扫描的主要开销） */
  const quoted = (q, start) => {
    let j = skip(start); let out = q;
    while (j < n && !eol(j)) {
      const c = text[j];
      if (c === '\\') {
        const k = skip(j + 1);
        if (directive) out += c + (eol(k) ? '' : text[k] ?? '');
        j = eol(k) ? k : skip(k + 1);
        continue;
      }
      if (directive) out += c;
      j = skip(j + 1);
      if (c === q) break;
    }
    return [out, j];
  };
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < n) {
    i = skip(i);
    if (i >= n) break;
    const c = text[i];
    if (eol(i)) { endLine(); i += c === '\r' ? 2 : 1; continue; }
    if (SPACE.test(c)) { emit(' '); i++; continue; }
    const next = skip(i + 1);
    const c2 = text[next];
    if (c === '/' && c2 === '/') { // 行注释（续行可延长它）
      let j = next + 1;
      for (j = skip(j); j < n && !eol(j); j = skip(j + 1));
      emit(' '); i = j; continue;
    }
    if (c === '/' && c2 === '*') { // 块注释 = 一个空格
      let j = skip(next + 1); let newline = false; let closed = false;
      while (j < n) {
        if (text[j] === '\n') newline = true;
        const k = skip(j + 1);
        if (text[j] === '*' && text[k] === '/') { j = k + 1; closed = true; break; }
        j = k;
      }
      if (!closed) return null;
      emit(' ');
      if (newline && !directive) first = true; // 注释里换了行：之后的 # 也按指令看待（宁多不漏）
      i = j; continue;
    }
    if (IDENT_START.test(c)) {
      let j = i; let id = '';
      for (j = skip(j); j < n && IDENT_PART.test(text[j]); j = skip(j + 1)) id += text[j];
      if (RAW_PREFIX.has(id) && text[j] === '"') { // 原始字符串：内容按字面取，不拼续行
        const open = text.indexOf('(', j + 1);
        const delim = open < 0 ? '' : text.slice(j + 1, open);
        if (open < 0 || delim.length > 16 || /[\s\\()"]/.test(delim)) return null;
        const close = text.indexOf(`)${delim}"`, open + 1);
        if (close < 0) return null;
        const end = close + delim.length + 2;
        emit(`${id}${text.slice(j, end)}`); first = false; i = end; continue;
      }
      if (STR_PREFIX.has(id) && (text[j] === '"' || text[j] === "'")) {
        const [lit, k] = quoted(text[j], j + 1);
        emit(id + lit); first = false; i = k; continue;
      }
      if (macroSafe && UNSAFE.has(id)) return null;
      emit(id); first = false; i = j; continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(c2 ?? ''))) { // pp-number：1'000、1e+5、0x1p-3
      let j = i; let num = '';
      while (j < n) {
        j = skip(j);
        const d = text[j];
        const k = skip(j + 1);
        if (/[eEpP]/.test(d ?? '') && /[+-]/.test(text[k] ?? '')) { num += d + text[k]; j = k + 1; continue; }
        if (d === "'" && IDENT_PART.test(text[k] ?? '')) { num += d; j = k; continue; }
        if (!(IDENT_PART.test(d ?? '') || d === '.')) break;
        num += d; j = k;
      }
      emit(num); first = false; i = j; continue;
    }
    if (c === '"' || c === "'") {
      const [lit, k] = quoted(c, i + 1);
      emit(lit); first = false; i = k; continue;
    }
    if (first && (c === '#' || (c === '%' && c2 === ':'))) { // 逻辑行的第一个记号：指令
      directive = true; first = false;
      line.push(c === '#' ? '#' : '%:');
      i = c === '#' ? i + 1 : next + 1; continue;
    }
    emit(c); first = false; i++;
  }
  endLine();
  return kept.join('\n');
}


/* ------------------------------------------------------------------ *
 *  一个文件里所有字面写出的头文件查找：#include / #include_next / #import / #pragma GCC dependency 的操作数，以及指令行里 __has_include / __has_include_next（含旧 GCC 的 __has_include__）的操作数
 *  （含 #define 体里的，宏展开后可能在 #if 里求值）。只看词法、不看条件分支：死分支里的也算，宁多不漏。
 *  有任何一处名字要靠宏展开才能确定（#include CONFIG_H、__has_include(NAME)）就无法列全，返回 null。
 *  词法与 preprocessorSkeleton 相同（注释、字符串、续行都按 C/C++ 规则处理），只是 __LINE__ / _Pragma 之类与查找无关的记号不算无法判断。
 * ------------------------------------------------------------------ */
const INCLUDE_DIRECTIVE = /^(?:#|%:) ?(include|include_next|import)\b ?(.*)$/;
/* __has_include__ 是 GCC 9 及更早版本内建宏展开成的写法，头文件里也可能直接写 */
const HAS_INCLUDE = /__has_include(?:_next)?(?:__)?\b/g;
/* #pragma GCC dependency "file" 也按 include 链查找；#embed / __has_embed（C23）另有一套搜索目录，列不全 */
const PRAGMA_DEPENDENCY = /^(?:#|%:) ?pragma ?GCC ?dependency\b ?(.*)$/;
const EMBED = /^(?:#|%:) ?embed\b|__has_embed\b/;
const LITERAL = /^(<[^>]*>|"[^"]*")/;
const DEFINE_HEAD = /^(?:#|%:) ?define ?[A-Za-z_$][\w$]*(?:\([^)]*\))?/;

/* 一个文件里的全部字面查找：names（全部查找名）、has（__has_include / __has_include_next 的操作数，next 标明后者）、
 * 有没有要靠宏展开才能确定的 #include 操作数（computedInclude）与 __has_include 操作数（computedHas）；骨架无法判断时为 null */
function scanQueries(text) {
  const skeleton = preprocessorSkeleton(text, { macroSafe: false });
  if (skeleton === null) return null;
  const out = { names: new Set(), has: [], computedInclude: false, computedHas: false };
  const literal = (operand) => {
    const m = LITERAL.exec(operand);
    if (!m) return null;
    out.names.add(m[1].slice(1, -1));
    return m[1].slice(1, -1);
  };
  for (const line of skeleton.split('\n')) {
    const inc = INCLUDE_DIRECTIVE.exec(line);
    if (inc && literal(inc[2].trim()) === null) out.computedInclude = true;
    const dep = PRAGMA_DEPENDENCY.exec(line);
    if (dep && literal(dep[1].trim()) === null) out.computedInclude = true;
    if (EMBED.test(line)) out.computedInclude = true;
    /* #define 的宏名与形参表不是查找（newlib 的 sys/cdefs.h 在编译器没有内建时写 #define __has_include(x) 0）；宏体里的才是 */
    const body = line.replace(DEFINE_HEAD, '');
    for (const m of body.matchAll(HAS_INCLUDE)) {
      const after = body.slice(m.index + m[0].length).trimStart();
      if (!after.startsWith('(')) continue; // defined(__has_include)、#ifdef __has_include：只是问这个特性在不在，不是查找
      const name = literal(after.slice(1).trimStart());
      if (name === null) out.computedHas = true;
      else out.has.push({ name, next: m[0].includes('_next') });
    }
  }
  return out;
}

export function includeLookups(text) {
  const q = scanQueries(text);
  return q && !q.computedInclude && !q.computedHas ? [...q.names] : null;
}

/* ------------------------------------------------------------------ *
 *  一个文件里字面写出的 __has_include / __has_include_next 查找（[{name, next}]，死分支里的也算）。
 *  #include 的操作数靠宏算出不影响它（真执行了的 #include 打开了文件，出现在依赖清单里）；__has_include 的操作数靠宏算出时无法列全，返回 null。
 * ------------------------------------------------------------------ */
export function hasIncludeQueries(text) {
  /* 先粗筛：续行拼接后整份文本里都没有 __has_include 的文件不可能有这种查找（SDK 头文件绝大多数如此），不必做整份词法扫描 */
  if (!text.replace(/\\\r?\n/g, '').includes('__has_include')) return [];
  const q = scanQueries(text);
  return q && !q.computedHas ? q.has : null;
}
