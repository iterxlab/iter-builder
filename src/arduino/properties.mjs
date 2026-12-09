/**
 * [INPUT]: 依赖 core/errors 的 fail/EXIT（引号不配对时抛 RECIPE_QUOTING）。
 * [OUTPUT]: 对外提供 parseProperties、boardIds、boardProperties、defaultMenus、menuOptions、applyHost、
 *           PropertyMap（get/set/expand/keys/subtree）、splitQuoted、recipeKeys。
 * [POS]: arduino 的属性语义层；platform.txt / boards.txt 的解析、菜单与宿主覆盖、占位符展开、
 *        命令行切分与配方枚举——行为对齐 Arduino Platform Specification，是整个通用引擎的地基。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

import { EXIT, fail } from '../core/errors.mjs';

const HOST = { darwin: 'macosx', win32: 'windows' }[process.platform] ?? 'linux';
const HOSTS = new Set(['linux', 'macosx', 'windows', 'freebsd']);

/** key=value 行解析；# 注释与空行忽略，值两端空白去掉。保持文件出现顺序。单遍扫描免正则 split 与临时行数组分配；可选 prefix 仅收指定前缀键。 */
export function parseProperties(text, prefix = '') {
  const map = new Map();
  const len = text.length;
  const plen = prefix.length;
  let pos = len > 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (pos < len) {
    let nl = text.indexOf('\n', pos);
    if (nl === -1) nl = len;
    let end = nl > pos && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    let ls = pos;
    while (ls < end && text.charCodeAt(ls) <= 32) ls++;
    pos = nl + 1;
    if (ls >= end) continue;
    const first = text.charCodeAt(ls);
    if (first === 35) continue; /* '#' */
    if (first >= 0x80) {
      const t = text.slice(ls, end).trim();
      if (!t || t.startsWith('#')) continue;
      if (plen && !t.startsWith(prefix)) continue;
      const eq = t.indexOf('=');
      if (eq > 0) map.set(t.slice(0, eq).trim(), t.slice(eq + 1).trim());
      continue;
    }
    if (plen && !text.startsWith(prefix, ls)) continue;
    const eq = text.indexOf('=', ls);
    if (eq <= ls || eq >= end) continue;
    let ke = eq;
    while (ke > ls && text.charCodeAt(ke - 1) <= 32) ke--;
    const key = ke > ls && text.charCodeAt(ke - 1) >= 0x80 ? text.slice(ls, ke).trim() : text.slice(ls, ke);
    if (!key) continue;
    let vs = eq + 1;
    while (vs < end && text.charCodeAt(vs) <= 32) vs++;
    let ve = end;
    while (ve > vs && text.charCodeAt(ve - 1) <= 32) ve--;
    const val = vs < ve && (text.charCodeAt(vs) >= 0x80 || text.charCodeAt(ve - 1) >= 0x80)
      ? text.slice(vs, ve).trim()
      : text.slice(vs, ve);
    map.set(key, val);
  }
  return map;
}

/** 宿主覆盖：key.macosx 覆盖 key（当前宿主），其他宿主的变体原样保留不参与。 */
export function applyHost(map, host = HOST) {
  const out = new Map(map);
  const suffix = `.${host}`;
  const slen = suffix.length;
  for (const [k, v] of map) {
    if (k.length > slen && k.endsWith(suffix)) out.set(k.slice(0, -slen), v);
  }
  return out;
}

/* ------------------------------------------------------------------ *
 *  boards.txt：板卡 id、菜单默认值（每个菜单第一个选项）、菜单选中后的属性
 * ------------------------------------------------------------------ */
export function boardIds(boards) {
  const ids = [];
  for (const k of boards.keys()) {
    if (!k.endsWith('.name')) continue;
    const dot = k.length - 5;
    if (dot <= 0 || k.indexOf('.') !== dot) continue;
    const id = k.slice(0, dot);
    if (id !== 'menu') ids.push(id);
  }
  return ids;
}

/** 某板卡全部菜单 → 选项列表（有序，含显示名）。 */
export function menuOptions(boards, id) {
  const menus = new Map();
  const prefix = `${id}.menu.`;
  const plen = prefix.length;
  for (const [k, v] of boards) {
    if (!k.startsWith(prefix)) continue;
    const dot = k.indexOf('.', plen);
    if (dot < 0 || k.indexOf('.', dot + 1) !== -1) continue;
    const menu = k.slice(plen, dot);
    const opt = k.slice(dot + 1);
    let list = menus.get(menu);
    if (!list) { list = []; menus.set(menu, list); }
    list.push({ id: opt, label: v });
  }
  return menus;
}

export function defaultMenus(boards, id) {
  const out = {};
  for (const [menu, opts] of menuOptions(boards, id)) out[menu] = opts[0].id;
  return out;
}

export function boardProperties(boards, id, menus) {
  const base = new Map(); const chosen = new Map();
  const prefix = `${id}.`;
  const plen = prefix.length;
  const menuStart = plen + 5;
  for (const [k, v] of boards) {
    if (!k.startsWith(prefix)) continue;
    if (!k.startsWith('menu.', plen)) { base.set(k.slice(plen), v); continue; }
    const d1 = k.indexOf('.', menuStart);
    if (d1 < 0) continue;
    const d2 = k.indexOf('.', d1 + 1);
    if (d2 < 0) continue;
    if (menus[k.slice(menuStart, d1)] === k.slice(d1 + 1, d2)) chosen.set(k.slice(d2 + 1), v);
  }
  for (const [k, v] of chosen) base.set(k, v);
  return base;
}

/* ------------------------------------------------------------------ *
 *  PropertyMap：占位符 {key} 由内向外反复展开；未知键原样保留（与 arduino-cli 相同）
 * ------------------------------------------------------------------ */
const PLACEHOLDER = /\{([^{}]+)\}/g;
const hasOwn = Object.prototype.hasOwnProperty;

export class PropertyMap {
  constructor(entries) { this.map = new Map(entries); }
  get(k) { return this.map.get(k); }
  has(k) { return this.map.has(k); }
  set(k, v) { this.map.set(k, String(v)); return this; }
  merge(other) { for (const [k, v] of other instanceof PropertyMap ? other.map : other) this.map.set(k, v); return this; }
  keys() { return [...this.map.keys()]; }
  clone() { return new PropertyMap(this.map); }
  expand(value, overrides = null) {
    let cur = String(value ?? '');
    if (!cur.includes('{')) return cur;
    const map = this.map;
    for (let i = 0; i < 100; i++) {
      let changed = false;
      const next = cur.replace(PLACEHOLDER, (m, k) => {
        if (overrides && hasOwn.call(overrides, k)) { changed = true; return String(overrides[k]); }
        const v = map.get(k);
        if (v !== undefined) { changed = true; return v; }
        return m;
      });
      if (!changed) return cur;
      cur = next;
      if (!cur.includes('{')) return cur;
    }
    return cur;
  }
  resolve(k) { return this.expand(this.map.get(k) ?? ''); }
  /** tools.avrdude.* → {cmd, path, upload.pattern …} 的子树视图。 */
  subtree(prefix) {
    const out = new Map(); const p = `${prefix}.`;
    for (const [k, v] of this.map) if (k.startsWith(p)) out.set(k.slice(p.length), v);
    return out;
  }
}

/* ------------------------------------------------------------------ *
 *  命令行切分：配方一行 → argv
 *  - 以单个空格切词；连续空格产生的空词丢弃
 *  - 以 " 或 ' 开头的词开启引号参数，跨词续接（以单空格重连），
 *    直到某词以同一引号结尾；只去掉首尾这两个引号，内部引号原样保留
 *  - 首尾同引号的词（如 "abc"）自成一个参数；空引号参数（""）丢弃
 *  - 行尾仍未闭合 → RECIPE_QUOTING（环境错误，配方引号不配对）
 * ------------------------------------------------------------------ */
export function splitQuoted(src) {
  const argv = [];
  const len = src.length;
  let quoteCode = 0;
  let quoteStart = 0;
  let pos = 0;
  while (pos <= len) {
    let sp = src.indexOf(' ', pos);
    if (sp === -1) sp = len;
    if (quoteCode === 0) {
      if (sp > pos) {
        const c0 = src.charCodeAt(pos);
        if (c0 === 34 || c0 === 39) {
          quoteCode = c0;
          quoteStart = pos;
        } else {
          argv.push(src.slice(pos, sp));
        }
      }
    }
    if (quoteCode !== 0 && sp - quoteStart >= 2 && src.charCodeAt(sp - 1) === quoteCode) {
      if (sp - 1 > quoteStart + 1) argv.push(src.slice(quoteStart + 1, sp - 1));
      quoteCode = 0;
    }
    pos = sp + 1;
  }
  if (quoteCode !== 0) {
    throw fail('RECIPE_QUOTING', `missing closing ${String.fromCharCode(quoteCode)} in recipe command: ${src}`, {
      exit: EXIT.ENV, fix: 'check the platform recipe for an unbalanced quote',
    });
  }
  return argv;
}

/** 配方枚举：prefix…suffix 且值非空，按字典序（Arduino 规范明确如此）。 */
export function recipeKeys(props, prefix, suffix = '.pattern') {
  return props.keys().filter((k) => k.startsWith(prefix) && k.endsWith(suffix) && props.get(k) !== '').sort();
}

export { HOST, HOSTS };
