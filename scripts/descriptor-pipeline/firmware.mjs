#!/usr/bin/env node
/**
 * [INPUT]: <type,…> [--boards uno,c3] [--min-free-gb 3] [--max-other-node-mb 1024] [--wait-min 120]；ITERB_HOME。
 * [OUTPUT]: 拿到跨进程锁（一次只跑一个仿真）并等内存够了（空闲物理内存 ≥ min-free-gb，且除本进程树外没有工作集 > max-other-node-mb 的 node 进程）再逐个跑
 *           test/sim/db-*.firmware.test.mjs 里这些芯片在各板上的用例（ITERB_E2E=1、ITERB_DP_ONLY、--test-name-pattern 选板），一次只跑一个；
 *           每个（芯片 × 板）一行 JSON 结果到 stdout（pass / fail / skipped-by-memory），失败带输出尾部。
 * [POS]: scripts/descriptor-pipeline 第 3 步的执行器；结果由人写回 ledger.json 的 firmware 字段。不进 npm test。
 * [PROTOCOL]: 变更时更新此头部，然后检查 README.md
 */
import { execFile, spawn } from 'node:child_process';
import { closeSync, openSync, readdirSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; };
const types = args.filter((a, i) => !a.startsWith('--') && !args[i - 1]?.startsWith('--')).flatMap((a) => a.split(',')).filter(Boolean);
const boards = opt('boards', 'uno').split(',');
const MIN_FREE_GB = Number(opt('min-free-gb', '3'));
const MAX_OTHER_MB = Number(opt('max-other-node-mb', '1024'));
const WAIT_MIN = Number(opt('wait-min', '120'));
const LABEL = { uno: 'UNO', c3: 'ESP32-C3' };
const root = fileURLToPath(new URL('../../', import.meta.url));

/* Windows：空闲物理内存与各 node 进程工作集（其他机器上不设门槛） */
const memory = () => new Promise((resolve) => {
  if (process.platform !== 'win32') { resolve({ freeGb: Infinity, nodes: [] }); return; }
  const ps = '$o=Get-CimInstance Win32_OperatingSystem; "free " + $o.FreePhysicalMemory; Get-CimInstance Win32_Process -Filter "Name=\'node.exe\'" | % { "node " + $_.ProcessId + " " + $_.ParentProcessId + " " + $_.WorkingSetSize }';
  execFile('powershell', ['-NoProfile', '-Command', ps], { windowsHide: true, timeout: 60_000 }, (err, out) => {
    if (err) { resolve({ freeGb: null, nodes: [] }); return; }
    const lines = out.split(/\r?\n/);
    const free = Number(lines.find((l) => l.startsWith('free '))?.slice(5)) / 1024 / 1024;
    const nodes = lines.filter((l) => l.startsWith('node ')).map((l) => { const [, pid, ppid, ws] = l.split(' '); return { pid: Number(pid), ppid: Number(ppid), mb: Number(ws) / 1048576 }; });
    resolve({ freeGb: free, nodes });
  });
});

async function waitForMemory() {
  const started = Date.now();
  for (;;) {
    const { freeGb, nodes } = await memory();
    const others = nodes.filter((n) => n.pid !== process.pid && n.ppid !== process.pid && n.mb > MAX_OTHER_MB);
    if (freeGb !== null && freeGb >= MIN_FREE_GB && !others.length) return { freeGb };
    if (Date.now() - started > WAIT_MIN * 60_000) return null;
    console.error(`waiting: free ${freeGb?.toFixed(2)} GB (need ${MIN_FREE_GB}), node > ${MAX_OTHER_MB} MB: ${others.map((n) => `${n.pid}:${n.mb.toFixed(0)}MB`).join(' ') || 'none'}`);
    await new Promise((r) => setTimeout(r, 60_000));
  }
}

/* 用例所在文件：test/sim/db-*.firmware.test.mjs 里写了 skip('<type>') 的那个 */
const fileOf = (type) => readdirSync(join(root, 'test/sim')).filter((f) => /^db-.+\.firmware\.test\.mjs$/.test(f))
  .find((f) => readFileSync(join(root, 'test/sim', f), 'utf8').includes(`skip('${type}')`));

/* 跨进程互斥：同一台机器上一次只跑一个固件仿真（几个 agent 并行写描述文件时也一样）；持有者进程已退出的锁直接回收 */
const LOCK = join(tmpdir(), 'iterb-descriptor-pipeline.lock');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
async function lock() {
  for (;;) {
    try { const fd = openSync(LOCK, 'wx'); writeSync(fd, String(process.pid)); closeSync(fd); return; } catch (e) { if (e.code !== 'EEXIST') throw e; }
    let holder = NaN; try { holder = Number(readFileSync(LOCK, 'utf8')); } catch { /* 刚释放 */ }
    if (Number.isInteger(holder) && holder > 0 && !alive(holder)) { try { unlinkSync(LOCK); } catch { /* 别人先回收了 */ } continue; }
    await new Promise((r) => setTimeout(r, 5_000));
  }
}
const unlock = () => { try { if (Number(readFileSync(LOCK, 'utf8')) === process.pid) unlinkSync(LOCK); } catch { /* 已不在 */ } };
process.on('exit', unlock);

const run = (type, board, file) => new Promise((resolve) => {
  const child = spawn(process.execPath, ['--test', '--test-concurrency=1', `--test-name-pattern=^${LABEL[board]}: `, `test/sim/${file}`],
    { cwd: root, env: { ...process.env, ITERB_E2E: '1', ITERB_DP_ONLY: type }, windowsHide: true });
  let out = '';
  child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
  child.on('close', (code) => {
    const passed = Number(/ℹ pass (\d+)/.exec(out)?.[1] ?? 0); const failed = Number(/ℹ fail (\d+)/.exec(out)?.[1] ?? 0);
    resolve({ result: code === 0 && passed > 0 && !failed ? 'pass' : passed === 0 && !failed ? 'no-case' : 'fail', tail: code === 0 ? undefined : out.slice(-3000) });
  });
});

for (const type of types) {
  const file = fileOf(type);
  if (!file) { console.log(JSON.stringify({ type, result: 'no-case' })); continue; }
  for (const board of boards) {
    await lock();
    const mem = await waitForMemory();
    if (!mem) { unlock(); console.log(JSON.stringify({ type, board, result: 'skipped-by-memory' })); continue; }
    const t0 = Date.now();
    const { result, tail } = await run(type, board, file);
    unlock();
    console.log(JSON.stringify({ type, board, result, seconds: Math.round((Date.now() - t0) / 1000), freeGbAtStart: Number(mem.freeGb.toFixed(2)), ...(tail ? { tail } : {}) }));
  }
}
