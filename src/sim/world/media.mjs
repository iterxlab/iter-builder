/**
 * [INPUT]: 依赖 core/errors 的 fail/EXIT，node:fs、node:path。
 * [OUTPUT]: 对外提供 mediaRootsOf(value)（宿主给的 mediaRoots → 真实路径列表，不给为 null）、mediaFile(file, roots) → {path, bytes} | {problem}。
 * [POS]: sim/world 的场景文件边界：设备动作里引用宿主文件的参数（vc0706 frame 的 file）只能读宿主明确授权的目录。
 *        刺激来自电路数据或运行中注入（可能由 AI 生成），所以默认拒绝：没给 mediaRoots 时任何文件参数都失败，内联数据不受影响。
 *        判定按真实路径：根目录与文件都经 realpath（解开 ..、符号链接与 Windows junction），文件的真实路径必须落在某个根之内；
 *        UNC / 设备路径（\\server\share、\\?\、//host）在碰文件系统之前就拒绝，不发起网络访问。通过后立即读出内容，动作只拿到字节，不在调度时再按路径读一次。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs';
import path from 'node:path';
import { fail, EXIT } from '../../core/errors.mjs';

const UNC = /^[\\/]{2}/;
const usage = (message) => fail('USAGE', message, { exit: EXIT.USAGE, fix: 'mediaRoots: ["<absolute path of an existing directory>"]  (iterb sim --media-root <dir>)' });

/* 宿主授权的目录：绝对路径、存在、是目录；记它的真实路径（之后的包含判定都按真实路径） */
export function mediaRootsOf(value) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || !value.length) throw usage(`mediaRoots must be a non-empty array of directory paths, got ${JSON.stringify(value)}`);
  return value.map((root) => {
    if (typeof root !== 'string' || !root || root.includes('\0')) throw usage(`mediaRoots entry ${JSON.stringify(root)} is not a path`);
    if (UNC.test(root)) throw usage(`mediaRoots entry ${JSON.stringify(root)} is a UNC or device path; give a local directory`);
    if (!path.isAbsolute(root)) throw usage(`mediaRoots entry ${JSON.stringify(root)} is not an absolute path`);
    let real;
    try { real = fs.realpathSync.native(root); } catch (e) { throw usage(`mediaRoots entry ${JSON.stringify(root)} cannot be resolved (${e.code ?? e.message})`); }
    if (!fs.statSync(real).isDirectory()) throw usage(`mediaRoots entry ${JSON.stringify(root)} is not a directory`);
    return real;
  });
}

const inside = (root, real) => {
  const rel = path.relative(root, real);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
};

/* 相对路径相对第一个根；绝对路径必须在某个根之内。返回读出的内容，或一句写给场景作者的问题描述 */
export function mediaFile(file, roots) {
  if (!roots) return { problem: 'reading host files is not allowed: no media root is configured (simulate mediaRoots, iterb sim --media-root); pass the content inline instead' };
  if (typeof file !== 'string' || !file || file.includes('\0')) return { problem: `${JSON.stringify(file)} is not a path` };
  if (UNC.test(file)) return { problem: `${JSON.stringify(file)} is a UNC or device path; only files inside the media roots can be read` };
  const candidate = path.isAbsolute(file) ? file : path.resolve(roots[0], file);
  let real;
  try { real = fs.realpathSync.native(candidate); } catch (e) {
    return { problem: e.code === 'ENOENT' ? `${JSON.stringify(file)} does not exist` : `${JSON.stringify(file)} cannot be resolved (${e.code ?? e.message})` };
  }
  if (!roots.some((root) => inside(root, real))) return { problem: `${JSON.stringify(file)} resolves to ${JSON.stringify(real)}, outside the media roots (${roots.join(', ')})` };
  if (!fs.statSync(real).isFile()) return { problem: `${JSON.stringify(file)} is not a regular file` };
  return { path: real, bytes: fs.readFileSync(real) };
}
