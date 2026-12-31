/**
 * [INPUT]: 依赖 ./properties 的解析器，node:fs。
 * [OUTPUT]: 对外提供 COMMON_BOARDS、expandBoard（短名 → FQBN）、parseFqbn、formatFqbn、loadPlatformProperties（体检和构建共用平台覆盖）、loadPlatformFiles、loadPlatformUsbProps、listBoards、listPlatformBoards、matchBoardsByUsb。
 * [POS]: arduino 的平台文件层；读 platform.txt(+local)/boards.txt(+local)，列板卡、校验菜单、按 USB VID/PID 识别板卡。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fail, EXIT } from '../core/errors.mjs';
import { parseProperties } from './properties.mjs';

/* ------------------------------------------------------------------ *
 *  常用板卡短名（uno、esp32-s3、pico…）：数据在 boards.json，引擎只做查表
 * ------------------------------------------------------------------ */
export const COMMON_BOARDS = JSON.parse(readFileSync(new URL('./boards.json', import.meta.url), 'utf8')).boards;

/** 短名 → FQBN；已是 FQBN 原样返回；"短名:k=v" 追加选项。未知短名给出最接近的候选。 */
export function expandBoard(name) {
  const s = String(name ?? '');
  if (s.split(':').length >= 3) return s;
  const [alias, opts] = s.split(/:(.*)/s);
  const hit = COMMON_BOARDS[alias.toLowerCase()];
  if (!hit) {
    const near = Object.keys(COMMON_BOARDS).filter((k) => k.includes(alias.toLowerCase()) || alias.toLowerCase().includes(k)).slice(0, 6);
    throw fail('BOARD_ALIAS_UNKNOWN', `unknown board "${s}"`, {
      exit: EXIT.USAGE, fix: near.length ? `did you mean: ${near.join(', ')}?  (iterb boards --common)` : 'iterb boards --common  (or pass a full FQBN vendor:arch:board)',
    });
  }
  if (!opts) return hit.fqbn;
  return hit.fqbn.split(':').length === 4 ? `${hit.fqbn},${opts}` : `${hit.fqbn}:${opts}`;
}

/** "vendor:arch:board[:k=v,k=v]" → {vendor, arch, board, options}；格式不对是用法错误。 */
export function parseFqbn(fqbn) {
  const parts = String(fqbn ?? '').split(':');
  if (parts.length < 3 || parts.length > 4 || parts.slice(0, 3).some((p) => !/^[A-Za-z0-9_.-]+$/.test(p))) {
    throw fail('FQBN_INVALID', `invalid FQBN "${fqbn}" (expected vendor:arch:board[:option=value,...])`, {
      exit: EXIT.USAGE, fix: 'iterb boards <name>  to find the exact FQBN',
    });
  }
  const options = {};
  for (const kv of (parts[3] ?? '').split(',').filter(Boolean)) {
    const [k, v] = kv.split('=');
    if (!k || !v) throw fail('FQBN_INVALID', `invalid board option "${kv}" in ${fqbn}`, { exit: EXIT.USAGE });
    options[k] = v;
  }
  return { vendor: parts[0], arch: parts[1], board: parts[2], options };
}

export function formatFqbn({ vendor, arch, board, options = {} }) {
  const opts = Object.entries(options).map(([k, v]) => `${k}=${v}`).join(',');
  return `${vendor}:${arch}:${board}${opts ? `:${opts}` : ''}`;
}

async function readTextOptional(file) {
  try { return await fs.readFile(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
}

async function readProps(file, prefix = '') {
  const txt = await readTextOptional(file);
  return txt === null ? new Map() : parseProperties(txt, prefix);
}

/** 只读平台配方。体检无需解析每块板的菜单。 */
export async function loadPlatformProperties(dir) {
  const [p, pl] = await Promise.all([
    readProps(path.join(dir, 'platform.txt')),
    readProps(path.join(dir, 'platform.local.txt')),
  ]);
  for (const [k, v] of pl) p.set(k, v);
  return p;
}

/** 平台目录 → {platform, boards} 两张属性表（*.local.txt 覆盖在后；给 boardId 时仅解析该板前缀键，免建十万级 boards Map）。 */
export async function loadPlatformFiles(dir, { boardId } = {}) {
  const prefix = boardId ? `${boardId}.` : '';
  const [p, bTxt, blTxt] = await Promise.all([
    loadPlatformProperties(dir),
    readTextOptional(path.join(dir, 'boards.txt')),
    readTextOptional(path.join(dir, 'boards.local.txt')),
  ]);
  const b = bTxt === null ? new Map() : parseProperties(bTxt, prefix);
  const bl = blTxt === null ? new Map() : parseProperties(blTxt, prefix);
  if (!b.size && (!boardId || bTxt === null || !parseProperties(bTxt).size)) {
    throw fail('PLATFORM_BROKEN', `no boards.txt in ${dir}`, { exit: EXIT.ENV, fix: 'iterb install <platform> --force' });
  }
  if (bl.size) for (const [k, v] of bl) b.set(k, v);
  return { platform: p, boards: b };
}

function scanBoardSummary(text, names, hidden, menusByBoard) {
  const len = text.length;
  let pos = len > 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (pos < len) {
    let nl = text.indexOf('\n', pos);
    if (nl === -1) nl = len;
    const end = nl > pos && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    let ls = pos;
    while (ls < end && text.charCodeAt(ls) <= 32) ls++;
    pos = nl + 1;
    if (ls >= end || text.charCodeAt(ls) === 35) continue;
    const eq = text.indexOf('=', ls);
    if (eq <= ls || eq >= end) continue;
    let ke = eq;
    while (ke > ls && text.charCodeAt(ke - 1) <= 32) ke--;
    const firstDot = text.indexOf('.', ls);
    if (firstDot <= ls || firstDot >= ke) continue;
    if (ke - firstDot === 5) {
      const isName = text.startsWith('.name', firstDot);
      const isHide = !isName && text.startsWith('.hide', firstDot);
      if (!isName && !isHide) continue;
      const id = text.charCodeAt(ls) >= 0x80 ? text.slice(ls, firstDot).trim() : text.slice(ls, firstDot);
      if (!id || (isName && id === 'menu')) continue;
      let vs = eq + 1;
      while (vs < end && text.charCodeAt(vs) <= 32) vs++;
      let ve = end;
      while (ve > vs && text.charCodeAt(ve - 1) <= 32) ve--;
      const val = vs < ve && (text.charCodeAt(vs) >= 0x80 || text.charCodeAt(ve - 1) >= 0x80)
        ? text.slice(vs, ve).trim()
        : text.slice(vs, ve);
      if (isName) names.set(id, val);
      else if (val === 'true') hidden.add(id);
      else hidden.delete(id);
      continue;
    }
    if (!text.startsWith('.menu.', firstDot)) continue;
    const menuStart = firstDot + 6;
    const secondDot = text.indexOf('.', menuStart);
    if (secondDot <= menuStart || secondDot >= ke) continue;
    const thirdDot = text.indexOf('.', secondDot + 1);
    if (thirdDot !== -1 && thirdDot < ke) continue;
    const id = text.charCodeAt(ls) >= 0x80 ? text.slice(ls, firstDot).trim() : text.slice(ls, firstDot);
    const menu = text.slice(menuStart, secondDot);
    const opt = text.charCodeAt(ke - 1) >= 0x80 ? text.slice(secondDot + 1, ke).trim() : text.slice(secondDot + 1, ke);
    let boardMenus = menusByBoard.get(id);
    if (!boardMenus) { boardMenus = new Map(); menusByBoard.set(id, boardMenus); }
    let opts = boardMenus.get(menu);
    if (!opts) { opts = new Set(); boardMenus.set(menu, opts); }
    opts.add(opt);
  }
}

/** 仅扫描 boards.txt + boards.local.txt 的 .name/.hide/.menu.<m>.<o> 行列出板卡（免建十万级属性 Map，免读 platform.txt）。 */
export async function listPlatformBoards(platformId, dir) {
  const readText = (f) => fs.readFile(path.join(dir, f), 'utf8').catch((e) => { if (e.code === 'ENOENT') return null; throw e; });
  const [mainTxt, localTxt] = await Promise.all([readText('boards.txt'), readText('boards.local.txt')]);
  if (!mainTxt) return null;
  const names = new Map();
  const hidden = new Set();
  const menusByBoard = new Map();
  scanBoardSummary(mainTxt, names, hidden, menusByBoard);
  if (localTxt) scanBoardSummary(localTxt, names, hidden, menusByBoard);
  const out = [];
  for (const [id, name] of names) {
    if (hidden.has(id)) continue;
    const boardMenus = menusByBoard.get(id);
    const menus = {};
    if (boardMenus) for (const [m, opts] of boardMenus) menus[m] = [...opts];
    out.push({ fqbn: `${platformId}:${id}`, name, menus });
  }
  return out;
}

/** 平台内全部板卡（隐藏板 hide=true 除外），附菜单；单遍同时收板卡 id 与菜单（O(N+M)，免二次全表扫描与多余切片）。 */
export function listBoards(platformId, boards) {
  const ids = [];
  const menusByBoard = new Map();
  for (const k of boards.keys()) {
    const firstDot = k.indexOf('.');
    if (firstDot <= 0) continue;
    if (k.length === firstDot + 5 && k.endsWith('.name')) {
      const id = k.slice(0, firstDot);
      if (id !== 'menu') ids.push(id);
      continue;
    }
    if (!k.startsWith('.menu.', firstDot)) continue;
    const menuStart = firstDot + 6;
    const secondDot = k.indexOf('.', menuStart);
    if (secondDot <= menuStart || k.indexOf('.', secondDot + 1) !== -1) continue;
    const id = k.slice(0, firstDot);
    const menu = k.slice(menuStart, secondDot);
    const opt = k.slice(secondDot + 1);
    let boardMenus = menusByBoard.get(id);
    if (!boardMenus) { boardMenus = new Map(); menusByBoard.set(id, boardMenus); }
    let opts = boardMenus.get(menu);
    if (!opts) { opts = []; boardMenus.set(menu, opts); }
    opts.push(opt);
  }
  const out = [];
  for (const id of ids) {
    if (boards.get(`${id}.hide`) === 'true') continue;
    const boardMenus = menusByBoard.get(id);
    out.push({
      fqbn: `${platformId}:${id}`,
      name: boards.get(`${id}.name`),
      menus: boardMenus ? Object.fromEntries(boardMenus) : {},
    });
  }
  return out;
}

/** 仅扫描 boards.txt + boards.local.txt 中与 USB VID/PID 相关的行（免读 platform.txt 与 99%+ 无关属性，供端口发现使用）。 */
function scanUsbProps(text, map) {
  const len = text.length;
  let pos = len > 0 && text.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (pos < len) {
    let nl = text.indexOf('\n', pos);
    if (nl === -1) nl = len;
    const end = nl > pos && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
    let ls = pos;
    while (ls < end && text.charCodeAt(ls) <= 32) ls++;
    pos = nl + 1;
    if (ls >= end || text.charCodeAt(ls) === 35) continue;
    const eq = text.indexOf('=', ls);
    if (eq <= ls || eq >= end) continue;
    const dot = text.indexOf('.', ls);
    if (dot <= ls || dot >= eq) continue;
    if (!text.startsWith('.vid.', dot) && !text.startsWith('.pid.', dot) && !text.startsWith('.upload_port.', dot)) continue;
    let ke = eq;
    while (ke > ls && text.charCodeAt(ke - 1) <= 32) ke--;
    let vs = eq + 1;
    while (vs < end && text.charCodeAt(vs) <= 32) vs++;
    let ve = end;
    while (ve > vs && text.charCodeAt(ve - 1) <= 32) ve--;
    map.set(text.slice(ls, ke), text.slice(vs, ve));
  }
}

export async function loadPlatformUsbProps(dir) {
  const [bTxt, blTxt] = await Promise.all([
    readTextOptional(path.join(dir, 'boards.txt')),
    readTextOptional(path.join(dir, 'boards.local.txt')),
  ]);
  if (bTxt === null) return null;
  const map = new Map();
  scanUsbProps(bTxt, map);
  if (blTxt !== null) scanUsbProps(blTxt, map);
  return map;
}

/** USB 身份 → 候选板卡：同时识别 vid.N/pid.N 与 upload_port.N.vid/pid 两种写法。 */
export function matchBoardsByUsb(platformId, boards, vid, pid) {
  const norm = (x) => String(x ?? '').toLowerCase().replace(/^0x/, '');
  const want = `${norm(vid)}:${norm(pid)}`;
  const hits = new Set();
  for (const [k, v] of boards) {
    const m = /^([^.]+)\.(?:upload_port\.(\d+)\.vid|vid\.(\d+))$/.exec(k);
    if (!m) continue;
    const [, id, a, b] = m; const n = a ?? b;
    const p = boards.get(a !== undefined ? `${id}.upload_port.${n}.pid` : `${id}.pid.${n}`);
    if (`${norm(v)}:${norm(p)}` === want) hits.add(`${platformId}:${id}`);
  }
  return [...hits];
}
