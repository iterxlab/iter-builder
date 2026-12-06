/**
 * [INPUT]: 依赖 ./pluggable 的 ensureBuiltinTool/PluggableClient，store/install 的已装平台，arduino/platform 的 USB 匹配。
 * [OUTPUT]: 对外提供 listPorts(ctx) → [{address, label, protocol, vid, pid, serialNumber, boards[]}]、waitForNewPort(ctx, before, original, timeoutMs?, opts?) → 复位后应烧录的端口。
 * [POS]: device 的端口发现层；serial-discovery 列串口，再用已装平台 boards.txt 的 VID/PID 识别板卡。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { loadPlatformFiles, matchBoardsByUsb } from '../arduino/platform.mjs';
import { listInstalledPlatforms } from '../store/install.mjs';
import { ensureBuiltinTool, PluggableClient } from './pluggable.mjs';

/* START_SYNC：工具为每个现存端口推 add 事件（枚举是异步的，START 后立刻 LIST 会是空表）；
 * 事件流静默 400 ms 即视为快照完整，最长等 3 s */
async function rawPorts(ctx) {
  const client = new PluggableClient(await ensureBuiltinTool(ctx, 'serial-discovery'));
  const ports = new Map();
  try {
    await client.call('HELLO 1 "iterb"', 'hello');
    await client.call('START_SYNC', 'start_sync');
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      const m = await client.next(400).catch(() => null);
      if (!m) break;
      if (m.eventType === 'add' && m.port) ports.set(m.port.address, m.port);
      if (m.eventType === 'remove' && m.port) ports.delete(m.port.address);
    }
    return [...ports.values()];
  } finally { client.close(); }
}

async function usbIndex(ctx) {
  const seen = new Set(); const unique = [];
  for (const p of await listInstalledPlatforms(ctx)) {
    if (seen.has(p.id)) continue;
    seen.add(p.id);
    unique.push(p);
  }
  const loaded = await Promise.all(unique.map(async (p) => {
    const files = await loadPlatformFiles(p.dir).catch(() => null);
    return files ? { id: p.id, boards: files.boards } : null;
  }));
  return loaded.filter(Boolean);
}

export async function listPorts(ctx) {
  const [ports, platforms] = await Promise.all([rawPorts(ctx), usbIndex(ctx)]);
  return ports.map((p) => {
    const { vid, pid, serialNumber } = p.properties ?? {};
    const boards = vid && pid ? platforms.flatMap((pl) => matchBoardsByUsb(pl.id, pl.boards, vid, pid)) : [];
    return { address: p.address, label: p.label, protocol: p.protocol, vid, pid, serialNumber, boards };
  });
}

/* 1200 bps 复位后等烧录口（upload.wait_for_upload_port）：依据公开的 Arduino Platform Specification
 * 与 Pluggable Discovery 规范的行为描述；净室实现，见 docs/CLEANROOM.md。
 * 先等 0.5 s 让设备脱离总线；出现复位前没有的地址立即返回；满 3 s 后原端口回归也算；超时返回原端口。
 * 枚举错误原样抛出。opts 仅供测试注入：list(ctx)→地址数组、sleep(ms)、now()。 */
export async function waitForNewPort(ctx, before, original, timeoutMs = 10000, opts = {}) {
  const {
    list = async (c) => (await rawPorts(c)).map((p) => p.address),
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    now = Date.now,
  } = opts;
  const start = now(); const deadline = start + timeoutMs;
  const old = new Set(before);
  await sleep(timeoutMs > 0 ? Math.min(500, timeoutMs) : 500);
  while (now() < deadline) {
    const ports = await list(ctx);
    const fresh = ports.find((a) => !old.has(a));
    if (fresh) return fresh;
    if (now() - start >= 3000 && ports.includes(original)) return original;
    const left = deadline - now();
    if (left > 0) await sleep(Math.min(250, left));
  }
  return original;
}
