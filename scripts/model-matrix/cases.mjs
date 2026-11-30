/**
 * [INPUT]: cases/*.mjs（每个文件 export default 一个用例或用例数组）。
 * [OUTPUT]: loadCases() → 按 id 排序的用例表；caseLibs(c, board) 给该板的完整库闭包；boardSkip(c, board) 给该板不适用的原因（null = 要跑）。
 * [POS]: scripts/model-matrix 的用例装载器；用例的形状见 README 段落（本文件下方注释）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 scripts/AGENTS.md
 *
 * 用例形状：
 * {
 *   id, model,                       // 用例 id（缺省 = model）、设备类型（simDevices 的 type）
 *   skip?: '原因',                    // 整个模型不进矩阵（纯协议 / 虚拟设备 / 没有合适的 Arduino 库）
 *   library: {name, version, why},   // 选库依据（写进报告）
 *   libs: ['Name@ver', ...],         // 完整 lockedLibraries 闭包（含依赖）；libsByBoard: {uno|c3|s3: [...]} 覆盖
 *   boards?: {uno|c3|s3: {skip: '原因'}},   // 某块板跑不了的库，如实标注，不运行
 *   sketch,                          // sketches/<sketch>/<sketch>.ino（缺省 = id）
 *   device(pins, board) → {type, pins, ...初始物理量}   // id 固定为 'part'
 *   extra?(pins, board) → [其它设备]  // 如 i2c 总线上额外的设备
 *   monitor?: 'i2c'                  // 自动挂 i2c-monitor（id 'bus'）记录库实际读写的寄存器 / 命令
 *   change?: {...}                   // 串口 "MM first ..." 整行（含换行）到达后 control.send({device:'part', action:'set', ...change})
 *   steps?: [{on: '正则', send: 刺激}]   // 依序：串口命中正则后发一次（刺激缺省 device 为 'part'）
 *   stimuli?(pins, board) → [...]     // 定时刺激
 *   expect?: {<tag>: [期望值...]}, tol?: {<tag>: [容差...]} | [容差...]   // 串口 "MM <tag> v1 v2..." 逐项比对
 *   serial?: ['正则', ...]            // 串口必须命中
 *   checks?(pins, board) → [circuit.expect 条目]   // 设备状态断言（写配置后状态变了）
 *   duration?: '6s'
 *   verify?(result, pins, board, tags) → [{what, ok, detail}]   // 拿完整 simulate 结果做的核对（显存像素、引脚等）
 * }
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export async function loadCases() {
  const dir = path.join(HERE, 'cases');
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.mjs')).sort();
  const all = [];
  for (const f of files) {
    const mod = await import(pathToFileURL(path.join(dir, f)).href);
    for (const c of [mod.default].flat()) all.push({ ...c, id: c.id ?? c.model, file: f });
  }
  const ids = new Set();
  for (const c of all) {
    if (ids.has(c.id)) throw new Error(`duplicate case id ${c.id} (${c.file})`);
    ids.add(c.id);
  }
  return all.sort((a, b) => a.id.localeCompare(b.id));
}

export const caseLibs = (c, board) => c.libsByBoard?.[board] ?? c.libs ?? [];
export const boardSkip = (c, board) => c.boards?.[board]?.skip ?? null;
