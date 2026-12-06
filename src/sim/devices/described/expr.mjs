/**
 * [INPUT]: 无依赖。
 * [OUTPUT]: 对外提供 OPS（算子表）、isRef(text)、refsOf(expr) → 引用名列表、literal(value) → 数值或原值、evaluate(expr, resolve) → 值。
 * [POS]: sim/devices/described 的表达式层；描述文件里一切“算出来的值”（物理量编码、测量时间、状态投影、条件）都写成这里的纯数据表达式：
 *        数字 / 布尔 / null / "0x.." 是字面量；{lit: 值} 是任意字面量（字符串标签）；其余字符串是引用（如 "q.temperature"、"r.status"、"cmd"、"arg"），由调用方的 resolve 解析；
 *        数组 [起点, [算子, 参数…], …] 是从左到右的流水线，参数本身也是表达式。求值顺序与写法逐项对应，浮点结果因此可复现（换算公式的运算顺序就是数据手册的顺序）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const HEX = /^0x[0-9a-f]+$/i;
/* 引用：命名空间.名字[.名字]，或几个不带命名空间的上下文名 */
const REF = /^(?:(?:q|p|r|l|c|w|f|run|reset|gate|pin)\.[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)?|cmd|arg|v|now|last)$/;

export const isRef = (text) => typeof text === 'string' && REF.test(text);

/** 字面量：数字原样，"0x.." 按十六进制；其余原样返回（由调用方判断是否合法）。 */
export const literal = (value) => (typeof value === 'string' && HEX.test(value) ? parseInt(value, 16) : value);

/* 算子：acc 是流水线当前值，args 是已求值的参数。位运算按 JavaScript 的 32 位整数语义 */
export const OPS = {
  add: (a, b) => a + b,
  sub: (a, b) => a - b,
  mul: (a, b) => a * b,
  div: (a, b) => a / b,
  min: (a, b) => Math.min(a, b),
  max: (a, b) => Math.max(a, b),
  /* 先下限后上限，与 Math.min(hi, Math.max(lo, a)) 同值 */
  clamp: (a, lo, hi) => Math.min(hi, Math.max(lo, a)),
  round: (a) => Math.round(a),
  floor: (a) => Math.floor(a),
  ceil: (a) => Math.ceil(a),
  trunc: (a) => Math.trunc(a),
  abs: (a) => Math.abs(a),
  /* 数据手册公式里的幂、开方、对数（反解二次补偿、气压-海拔公式、自动量程指数）；Math 的 IEEE 双精度结果，跨平台一致 */
  sqrt: (a) => Math.sqrt(a),
  pow: (a, b) => a ** b,
  log2: (a) => Math.log2(a),
  ln: (a) => Math.log(a),
  exp: (a) => Math.exp(a),
  and: (a, b) => a & b,
  or: (a, b) => a | b,
  xor: (a, b) => a ^ b,
  andNot: (a, b) => a & ~b,
  shl: (a, b) => a << b,
  shr: (a, b) => a >>> b,
  /* 补码：n 位无符号数按有符号解释 */
  signed: (a, bits) => (a & (1 << (bits - 1)) ? a - 2 ** bits : a),
  /* 有符号数编码成 n 位补码 */
  twos: (a, bits) => (a < 0 ? a + 2 ** bits : a),
  bool: (a) => Boolean(a),
  not: (a) => !a,
  eq: (a, b) => a === b,
  ne: (a, b) => a !== b,
  lt: (a, b) => a < b,
  le: (a, b) => a <= b,
  gt: (a, b) => a > b,
  ge: (a, b) => a >= b,
  if: (a, yes, no) => (a ? yes : no),
  /* 查表：当前值是下标，表是字面量数组 {lit: [...]} */
  table: (a, list) => list[a],
  /* 当前值为 null 时取参数（标签“不在运行”时给默认值） */
  else: (a, b) => (a ?? b),
};

const isLit = (expr) => expr !== null && typeof expr === 'object' && !Array.isArray(expr) && 'lit' in expr;

/** 表达式里出现的全部引用名（编译期检查用）。 */
export function refsOf(expr, out = []) {
  if (isRef(expr)) out.push(expr);
  else if (Array.isArray(expr)) {
    refsOf(expr[0], out);
    for (const step of expr.slice(1)) if (Array.isArray(step)) for (const arg of step.slice(1)) refsOf(arg, out);
  }
  return out;
}

/** 表达式形状问题（未知算子、不是表达式的值）；没有问题返回 []。 */
export function shapeProblems(expr, where) {
  if (expr === null || typeof expr === 'number' || typeof expr === 'boolean' || isLit(expr)) return [];
  if (typeof expr === 'string') return HEX.test(expr) || isRef(expr) ? [] : [`${where}: "${expr}" is neither a 0x.. number nor a reference (q./p./r./l./c./w./f./run./reset./gate./pin. names, cmd, arg, v, now, last)`];
  if (!Array.isArray(expr) || !expr.length) return [`${where}: ${JSON.stringify(expr)} is not an expression`];
  const problems = shapeProblems(expr[0], where);
  for (const step of expr.slice(1)) {
    if (!Array.isArray(step) || !OPS[step[0]]) { problems.push(`${where}: ${JSON.stringify(step)} is not a [operator, ...arguments] step (operators: ${Object.keys(OPS).join(', ')})`); continue; }
    if (step.length - 1 !== OPS[step[0]].length - 1) problems.push(`${where}: operator "${step[0]}" takes ${OPS[step[0]].length - 1} argument(s)`);
    for (const arg of step.slice(1)) problems.push(...shapeProblems(arg, where));
  }
  return problems;
}

const COMPILED = new WeakMap();

function isConstNode(node) {
  if (node === null || typeof node === 'number' || typeof node === 'boolean') return true;
  if (typeof node === 'string') return node.length > 2 && node.charCodeAt(0) === 48 && (node.charCodeAt(1) === 120 || node.charCodeAt(1) === 88) && HEX.test(node);
  return isLit(node);
}

function constValue(node) {
  if (typeof node === 'string') return parseInt(node, 16);
  return isLit(node) ? node.lit : node;
}

function compileNode(node) {
  if (isConstNode(node)) { const v = constValue(node); return () => v; }
  if (typeof node === 'string') return (resolve) => resolve(node);
  return compileArray(node);
}

function compileArray(expr) {
  let fn = COMPILED.get(expr);
  if (fn) return fn;
  let accFn = compileNode(expr[0]);
  for (let i = 1; i < expr.length; i++) {
    const step = expr[i];
    const opName = step[0];
    const prev = accFn;
    if (opName === 'if' && step.length === 3) {
      const yesConst = isConstNode(step[1]);
      const noConst = isConstNode(step[2]);
      const yesVal = yesConst ? constValue(step[1]) : compileNode(step[1]);
      const noVal = noConst ? constValue(step[2]) : compileNode(step[2]);
      accFn = (resolve) => (prev(resolve) ? (yesConst ? yesVal : yesVal(resolve)) : (noConst ? noVal : noVal(resolve)));
      continue;
    }
    const op = OPS[opName];
    const n = step.length;
    if (n === 1) {
      accFn = (resolve) => op(prev(resolve));
    } else if (n === 2) {
      if (isConstNode(step[1])) {
        const c1 = constValue(step[1]);
        accFn = (resolve) => op(prev(resolve), c1);
      } else {
        const a1 = compileNode(step[1]);
        accFn = (resolve) => op(prev(resolve), a1(resolve));
      }
    } else if (n === 3) {
      const c1Flag = isConstNode(step[1]);
      const c2Flag = isConstNode(step[2]);
      if (c1Flag && c2Flag) {
        const c1 = constValue(step[1]); const c2 = constValue(step[2]);
        accFn = (resolve) => op(prev(resolve), c1, c2);
      } else {
        const a1 = compileNode(step[1]); const a2 = compileNode(step[2]);
        accFn = (resolve) => op(prev(resolve), a1(resolve), a2(resolve));
      }
    } else {
      const argFns = step.slice(1).map(compileNode);
      accFn = (resolve) => op(prev(resolve), ...argFns.map((f) => f(resolve)));
    }
  }
  COMPILED.set(expr, accFn);
  return accFn;
}

/** 求值：resolve(name) 给出引用的值。 */
export function evaluate(expr, resolve) {
  if (expr === null || typeof expr === 'number' || typeof expr === 'boolean') return expr;
  if (typeof expr === 'string') {
    if (expr.length > 2 && expr.charCodeAt(0) === 48 && (expr.charCodeAt(1) === 120 || expr.charCodeAt(1) === 88) && HEX.test(expr)) {
      return parseInt(expr, 16);
    }
    return resolve(expr);
  }
  if (!Array.isArray(expr)) return 'lit' in expr ? expr.lit : expr;
  return compileArray(expr)(resolve);
}
