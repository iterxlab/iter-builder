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

/* ASCII 字符分类位图：避免热循环里逐字符创建子串并调用 RegExp */
const F_SPACE = 1;
const F_IDENT_START = 2;
const F_DIGIT = 4;
const F_IDENT_PART = F_IDENT_START | F_DIGIT;
const CHAR_FLAGS = new Uint8Array(128);
CHAR_FLAGS[32] = F_SPACE; // ' '
CHAR_FLAGS[9] = F_SPACE;  // '\t'
CHAR_FLAGS[12] = F_SPACE; // '\f'
CHAR_FLAGS[11] = F_SPACE; // '\v'
CHAR_FLAGS[13] = F_SPACE; // '\r'
CHAR_FLAGS[95] = F_IDENT_START; // '_'
CHAR_FLAGS[36] = F_IDENT_START; // '$'
for (let c = 65; c <= 90; c++) CHAR_FLAGS[c] = F_IDENT_START;  // A-Z
for (let c = 97; c <= 122; c++) CHAR_FLAGS[c] = F_IDENT_START; // a-z
for (let c = 48; c <= 57; c++) CHAR_FLAGS[c] = F_DIGIT;        // 0-9

const isIdentStart = (cc) => (cc < 128 ? (CHAR_FLAGS[cc] & F_IDENT_START) !== 0 : true);
const isIdentPart = (cc) => (cc < 128 ? (CHAR_FLAGS[cc] & F_IDENT_PART) !== 0 : true);

export function preprocessorSkeleton(text, { macroSafe = true } = {}) {
  const n = text.length;
  const eol = (j) => {
    const cc = text.charCodeAt(j);
    return cc === 10 || (cc === 13 && text.charCodeAt(j + 1) === 10);
  };
  /* 跳过反斜杠续行，返回下一个有效字符的位置 */
  const skip = (j) => {
    while (j < n && text.charCodeAt(j) === 92) {
      const c1 = text.charCodeAt(j + 1);
      if (c1 === 10) j += 2;
      else if (c1 === 13 && text.charCodeAt(j + 2) === 10) j += 3;
      else break;
    }
    return j;
  };
  const kept = [];
  const line = []; let directive = false; let first = true;
  const endLine = () => {
    if (directive) {
      const d = line.join('').replace(/\s+/g, ' ').trim();
      if (!LINE_MARKER.test(d)) kept.push(d);
      line.length = 0; directive = false;
    }
    first = true;
  };
  const emit = (s) => { if (directive) line.push(s); };
  /* 不在指令里时跳过字符串 / 字符字面量，直接返回结束下标（零元组/字符串分配） */
  const skipQuoted = (qCode, start) => {
    let j = start;
    if (j < n && text.charCodeAt(j) === 92) j = skip(j);
    while (j < n) {
      const cc = text.charCodeAt(j);
      if (cc === 10 || (cc === 13 && text.charCodeAt(j + 1) === 10)) break;
      if (cc === 92) {
        const k = skip(j + 1);
        if (k >= n || eol(k)) { j = k; continue; }
        j = k + 1;
        if (j < n && text.charCodeAt(j) === 92) j = skip(j);
        continue;
      }
      j++;
      if (j < n && text.charCodeAt(j) === 92) j = skip(j);
      if (cc === qCode) break;
    }
    return j;
  };
  /* 指令内的普通字符串 / 字符字面量：到未转义的同种引号为止；行尾仍未闭合（#error don't、#if 0 块里的撇号）就止于行尾 */
  const quoted = (qCode, start) => {
    let j = start;
    if (j < n && text.charCodeAt(j) === 92) j = skip(j);
    let out = String.fromCharCode(qCode);
    let segStart = j;
    while (j < n) {
      const cc = text.charCodeAt(j);
      if (cc === 10 || (cc === 13 && text.charCodeAt(j + 1) === 10)) {
        if (j > segStart) out += text.slice(segStart, j);
        break;
      }
      if (cc === 92) {
        if (j > segStart) out += text.slice(segStart, j);
        const skipped = skip(j);
        if (skipped !== j) { j = skipped; segStart = j; continue; }
        const k = skip(j + 1);
        out += '\\' + (k >= n || eol(k) ? '' : text[k]);
        j = (k >= n || eol(k)) ? k : skip(k + 1);
        segStart = j;
        continue;
      }
      j++;
      if (cc === qCode) {
        out += text.slice(segStart, j);
        if (j < n && text.charCodeAt(j) === 92) j = skip(j);
        return [out, j];
      }
    }
    return [out, j];
  };
  const isDotNumber = (pos) => {
    const n1 = text.charCodeAt(pos + 1) === 92 ? skip(pos + 1) : pos + 1;
    const c2 = text.charCodeAt(n1);
    return c2 >= 48 && c2 <= 57;
  };
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (i < n) {
    let cc = text.charCodeAt(i);
    if (cc === 92) {
      i = skip(i);
      if (i >= n) break;
      cc = text.charCodeAt(i);
    }
    if (cc === 10) { endLine(); i++; continue; }
    if (cc === 13 && text.charCodeAt(i + 1) === 10) { endLine(); i += 2; continue; }
    if (cc < 128 && (CHAR_FLAGS[cc] & F_SPACE) !== 0) {
      emit(' ');
      i++;
      while (i < n) {
        const sc = text.charCodeAt(i);
        if (sc >= 128 || (CHAR_FLAGS[sc] & F_SPACE) === 0) break;
        if (sc === 13 && text.charCodeAt(i + 1) === 10) break;
        i++;
      }
      continue;
    }
    if (cc === 47) { // '/'
      const next = text.charCodeAt(i + 1) === 92 ? skip(i + 1) : i + 1;
      const c2 = text.charCodeAt(next);
      if (c2 === 47) { // 行注释（续行可延长它）
        let j = next + 1;
        while (j < n) {
          const nl = text.indexOf('\n', j);
          if (nl < 0) { j = n; break; }
          if (nl > j && text.charCodeAt(nl - 1) === 92) { j = nl + 1; continue; }
          if (nl > j + 1 && text.charCodeAt(nl - 1) === 13 && text.charCodeAt(nl - 2) === 92) { j = nl + 1; continue; }
          j = (nl > j && text.charCodeAt(nl - 1) === 13) ? nl - 1 : nl;
          break;
        }
        emit(' '); i = j; continue;
      }
      if (c2 === 42) { // 块注释 = 一个空格
        const start = next + 1;
        let j = start;
        let closed = false;
        while (j < n) {
          const star = text.indexOf('*', j);
          if (star < 0) break;
          const k = text.charCodeAt(star + 1) === 92 ? skip(star + 1) : star + 1;
          if (text.charCodeAt(k) === 47) {
            j = k + 1;
            closed = true;
            break;
          }
          j = star + 1;
        }
        if (!closed) return null;
        emit(' ');
        if (!directive && !first) {
          const nl = text.indexOf('\n', start);
          if (nl >= 0 && nl < j) first = true; // 注释里换了行：之后的 # 也按指令看待（宁多不漏）
        }
        i = j; continue;
      }
    }
    if (isIdentStart(cc)) {
      let j = i + 1;
      let id = null;
      while (j < n) {
        const ic = text.charCodeAt(j);
        if (ic < 128 ? (CHAR_FLAGS[ic] & F_IDENT_PART) !== 0 : true) { j++; continue; }
        if (ic === 92) {
          const s = skip(j);
          if (s !== j) {
            if (id === null) id = text.slice(i, j);
            j = s;
            while (j < n) {
              const kc = text.charCodeAt(j);
              if (!isIdentPart(kc)) break;
              id += text[j];
              j = text.charCodeAt(j + 1) === 92 ? skip(j + 1) : j + 1;
            }
          }
        }
        break;
      }
      const nextCh = text.charCodeAt(j);
      const len = id === null ? j - i : id.length;
      if (nextCh === 34 && len <= 3) { // 可能是原始字符串或带前缀字符串
        const word = id ?? text.slice(i, j);
        if (RAW_PREFIX.has(word)) { // 原始字符串：内容按字面取，不拼续行
          const open = text.indexOf('(', j + 1);
          const delim = open < 0 ? '' : text.slice(j + 1, open);
          if (open < 0 || delim.length > 16 || /[\s\\()"]/.test(delim)) return null;
          const close = text.indexOf(`)${delim}"`, open + 1);
          if (close < 0) return null;
          const end = close + delim.length + 2;
          if (directive) line.push(`${word}${text.slice(j, end)}`);
          first = false; i = end; continue;
        }
        if (STR_PREFIX.has(word)) {
          if (directive) {
            const [lit, k] = quoted(34, j + 1);
            line.push(word + lit);
            i = k;
          } else {
            i = skipQuoted(34, j + 1);
          }
          first = false; continue;
        }
      } else if (nextCh === 39 && len <= 2) {
        const word = id ?? text.slice(i, j);
        if (STR_PREFIX.has(word)) {
          if (directive) {
            const [lit, k] = quoted(39, j + 1);
            line.push(word + lit);
            i = k;
          } else {
            i = skipQuoted(39, j + 1);
          }
          first = false; continue;
        }
      }
      if (macroSafe && cc === 95 && (len === 7 || len === 8 || len === 11)) {
        const word = id ?? text.slice(i, j);
        if (UNSAFE.has(word)) return null;
        if (directive) line.push(word);
      } else if (directive) {
        line.push(id ?? text.slice(i, j));
      }
      first = false; i = j; continue;
    }
    if ((cc >= 48 && cc <= 57) || (cc === 46 && isDotNumber(i))) { // pp-number：1'000、1e+5、0x1p-3
      let j = i;
      if (!directive) {
        while (j < n) {
          let d = text.charCodeAt(j);
          if (d === 92) {
            const s = skip(j);
            if (s !== j) { j = s; if (j >= n) break; d = text.charCodeAt(j); }
          }
          const k = text.charCodeAt(j + 1) === 92 ? skip(j + 1) : j + 1;
          const dk = text.charCodeAt(k);
          if ((d === 101 || d === 69 || d === 112 || d === 80) && (dk === 43 || dk === 45)) { j = k + 1; continue; }
          if (d === 39 && k < n && isIdentPart(dk)) { j = k; continue; }
          if (!(isIdentPart(d) || d === 46)) break;
          j = k;
        }
        first = false; i = j; continue;
      }
      let num = '';
      let segStart = i;
      while (j < n) {
        if (text.charCodeAt(j) === 92) {
          const s = skip(j);
          if (s !== j) {
            if (j > segStart) num += text.slice(segStart, j);
            j = s; segStart = j;
          }
        }
        if (j >= n) break;
        const d = text.charCodeAt(j);
        const k = text.charCodeAt(j + 1) === 92 ? skip(j + 1) : j + 1;
        const dk = text.charCodeAt(k);
        if ((d === 101 || d === 69 || d === 112 || d === 80) && (dk === 43 || dk === 45)) {
          if (k !== j + 1) {
            num += text.slice(segStart, j + 1) + text[k];
            segStart = k + 1;
          }
          j = k + 1; continue;
        }
        if (d === 39 && k < n && isIdentPart(dk)) {
          if (k !== j + 1) {
            num += text.slice(segStart, j + 1);
            segStart = k;
          }
          j = k; continue;
        }
        if (!(isIdentPart(d) || d === 46)) break;
        if (k !== j + 1) {
          num += text.slice(segStart, j + 1);
          segStart = k;
        }
        j = k;
      }
      if (j > segStart) num += text.slice(segStart, j);
      line.push(num);
      first = false; i = j; continue;
    }
    if (cc === 34 || cc === 39) {
      if (directive) {
        const [lit, k] = quoted(cc, i + 1);
        line.push(lit);
        i = k;
      } else {
        i = skipQuoted(cc, i + 1);
      }
      first = false; continue;
    }
    if (first) {
      if (cc === 35) { // '#'
        directive = true; first = false;
        line.push('#');
        i++; continue;
      }
      if (cc === 37) { // '%:'
        const next = text.charCodeAt(i + 1) === 92 ? skip(i + 1) : i + 1;
        if (text.charCodeAt(next) === 58) {
          directive = true; first = false;
          line.push('%:');
          i = next + 1; continue;
        }
      }
    }
    if (directive) line.push(text[i]);
    first = false; i++;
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
    if (!line) continue;
    if (line.includes('include') || line.includes('import')) {
      const inc = INCLUDE_DIRECTIVE.exec(line);
      if (inc && literal(inc[2].trim()) === null) out.computedInclude = true;
    }
    if (line.includes('dependency')) {
      const dep = PRAGMA_DEPENDENCY.exec(line);
      if (dep && literal(dep[1].trim()) === null) out.computedInclude = true;
    }
    if (line.includes('embed') && EMBED.test(line)) out.computedInclude = true;
    if (line.includes('__has_include')) {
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
  /* 先粗筛：没有 __has_include 且没有续行时不可能出现跨行拼接出的 __has_include，避免整份正则拷贝 */
  if (!text.includes('__has_include')) {
    if (!text.includes('\\\n') && !text.includes('\\\r\n')) return [];
    if (!text.replace(/\\\r?\n/g, '').includes('__has_include')) return [];
  }
  const q = scanQueries(text);
  return q && !q.computedHas ? q.has : null;
}
