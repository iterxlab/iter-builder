/**
 * [INPUT]: 依赖 ./properties 的解析器，node:fs。
 * [OUTPUT]: 对外提供 COMMON_BOARDS、expandBoard（短名 → FQBN）、parseFqbn、formatFqbn、loadPlatformFiles、listBoards、matchBoardsByUsb。
 * [POS]: arduino 的平台文件层；读 platform.txt(+local)/boards.txt(+local)，列板卡、校验菜单、按 USB VID/PID 识别板卡。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fail, EXIT } from '../core/errors.mjs';
import { boardIds, parseProperties } from './properties.mjs';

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

async function readProps(file) {
  try { return parseProperties(await fs.readFile(file, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return new Map(); throw e; }
}

/** 平台目录 → {platform, boards} 两张属性表（*.local.txt 覆盖在后；无 local 覆盖时直接复用原 Map 免复制数万条目）。 */
export async function loadPlatformFiles(dir) {
  const [p, pl, b, bl] = await Promise.all(['platform.txt', 'platform.local.txt', 'boards.txt', 'boards.local.txt']
    .map((f) => readProps(path.join(dir, f))));
  if (!b.size) throw fail('PLATFORM_BROKEN', `no boards.txt in ${dir}`, { exit: EXIT.ENV, fix: 'iterb install <platform> --force' });
  if (pl.size) for (const [k, v] of pl) p.set(k, v);
  if (bl.size) for (const [k, v] of bl) b.set(k, v);
  return { platform: p, boards: b };
}

/** 平台内全部板卡（隐藏板 hide=true 除外），附菜单；单遍扫描 boards.txt（O(N+M)，免每板重扫数万行）。 */
export function listBoards(platformId, boards) {
  const menusByBoard = new Map();
  for (const k of boards.keys()) {
    const firstDot = k.indexOf('.');
    if (firstDot <= 0) continue;
    if (!k.startsWith('.menu.', firstDot)) continue;
    const rest = k.slice(firstDot + 6);
    const secondDot = rest.indexOf('.');
    if (secondDot <= 0 || rest.indexOf('.', secondDot + 1) !== -1) continue;
    const id = k.slice(0, firstDot);
    const menu = rest.slice(0, secondDot);
    const opt = rest.slice(secondDot + 1);
    let boardMenus = menusByBoard.get(id);
    if (!boardMenus) { boardMenus = new Map(); menusByBoard.set(id, boardMenus); }
    let opts = boardMenus.get(menu);
    if (!opts) { opts = []; boardMenus.set(menu, opts); }
    opts.push(opt);
  }
  return boardIds(boards)
    .filter((id) => boards.get(`${id}.hide`) !== 'true')
    .map((id) => {
      const boardMenus = menusByBoard.get(id);
      return {
        fqbn: `${platformId}:${id}`,
        name: boards.get(`${id}.name`),
        menus: boardMenus ? Object.fromEntries(boardMenus) : {},
      };
    });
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
