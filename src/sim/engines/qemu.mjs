/**
 * [INPUT]: 依赖 ./qemu-assets.json（Espressif 官方 QEMU Release 的固定版本与 sha256），store/download、store/extract，core/proc，../simtime 的 NO_SIMTIME。
 * [OUTPUT]: 对外提供 QEMU_CHIPS、ensureQemu(ctx, arch) → 可执行路径、runQemu（无头）、runQemuPort / runClassicQemuPort（接电路：McuPort + 固件替身）→ {serial, ...}。
 * [POS]: sim 的 ESP32 引擎；按宿主下载官方 qemu-system-xtensa/riscv32（按需、校验、复用），合并 Flash 镜像启动，
 *        串口经 stdio 收集；经典 ESP32 写入官方 ECO3 eFuse 镜像，与真实 v3 硅片一致；Windows 镜像暂存后以相对 cwd 路径交给 QEMU，避免中文路径误解码。
 *        无头运行里 QEMU 自己退出：非零或被外部信号杀都是 SIM_FAILED（带已收到的串口与完整 stderr），零退出（-no-reboot 下固件重启）是 stoppedBy 'engine-exit'，simulatedMs 总是实际跑到的时长。
 *        仿真时间就是墙钟：simtime 报进程启动以来的墙钟（无头）或端口时间线（接电路），clock 'wall'。
 *        接电路的整机电源循环共用本次运行的私有可写 Flash，QMP 先暂停固件再退出并等待块设备写入结束；无头和 eFuse 仍用快照。
 *        接电路时运行种子（seed）交给端口的 port.random：替身让固件的硬件随机数序列由它决定（esp/random）；时序仍随墙钟，不可复现。
 *        接电路时主机写给固件的字节（回复与控制台）按固件 UART 接收 FIFO 分段（esp/hostlink 的 hostInput，window = UART_RX_FIFO_BYTES）：QEMU 的 Windows 标准输入在 FIFO 满时直接丢字节，
 *        固件读得快慢又随宿主调度，长回复（BLE 的 HCI 事件、I2S 读）缺字节后协议栈停住。运行结束前等每个启动过的 QEMU 进程真正退出，调用方才删工作目录（否则 EBUSY）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { dirs } from '../../core/config.mjs';
import { fail, EXIT } from '../../core/errors.mjs';
import { exists, withLock, writeJsonAtomic } from '../../core/fsx.mjs';
import { toolDetails, toolReason, withFirstError } from '../../core/tool-output.mjs';
import { killTree, longTimeout } from '../../core/proc.mjs';
import { download } from '../../store/download.mjs';
import { extractArchive } from '../../store/extract.mjs';
import { hostId } from '../../store/hosts.mjs';
import { UART_RX_FIFO_BYTES } from '../esp/hostlink.mjs';
import { createEspPort } from '../esp/port.mjs';
import { NO_SIMTIME } from '../simtime.mjs';
import { listenQmp } from './qemu-qmp.mjs';

const ASSETS = JSON.parse(readFileSync(new URL('./qemu-assets.json', import.meta.url), 'utf8'));
export const QEMU_CHIPS = ASSETS.chips;

/* ESP32 ECO3（v3.0 硅片）eFuse 块：124 字节，仅 BLK0 的芯片版本位非零 */
const ECO3_EFUSE = Buffer.from(`${'00000000000000000000000000800000000000000000100000000000000000000000000000000000'}${'0'.repeat(168)}`, 'hex');
const ECO3_SHA256 = '96405fb1e2f3ffa576ca85e08cf03a4be82153ac407ceb7eb9971d091b254fda';

export async function ensureQemu(ctx, arch) {
  const host = ASSETS.hostAliases[hostId()] ?? hostId();
  const asset = ASSETS.hosts[host]?.[arch];
  if (!asset) throw fail('HOST_UNSUPPORTED', `Espressif QEMU (${arch}) has no build for ${hostId()}`, { exit: EXIT.ENV, details: { hosts: Object.keys(ASSETS.hosts) } });
  const dir = path.join(dirs(ctx.env).packages, 'espressif', 'tools', `qemu-${arch}`, ASSETS.version);
  const exe = path.join(dir, 'bin', `qemu-system-${arch}${process.platform === 'win32' ? '.exe' : ''}`);
  if (await exists(exe)) return exe;
  await withLock(`${dir}.lock`, async () => {
    if (await exists(exe)) return;
    const archive = await download({ url: `${ASSETS.baseUrl}/${asset.fileName}`, checksum: `SHA-256:${asset.sha256}`, size: asset.size, fileName: asset.fileName }, ctx);
    ctx.log.step(`install QEMU ${arch} ${ASSETS.version}`);
    await extractArchive(archive, dir, { signal: ctx.signal });
    await writeJsonAtomic(path.join(dir, 'iterb.json'), { kind: 'tool', name: `qemu-${arch}`, version: ASSETS.version, sha256: asset.sha256 });
  }, { signal: ctx.signal, log: ctx.log });
  if (!(await exists(exe))) throw fail('SIM_ENGINE_BROKEN', `QEMU installed but ${exe} is missing`, { exit: EXIT.ENV });
  return exe;
}

async function qemuArgs(chip, flashImage, work, { writableFlash = false } = {}) {
  // A writable drive belongs to this run, never the reusable artifact.
  // A relative name also avoids QEMU's Windows Unicode argv limitation.
  if (writableFlash || process.platform === 'win32') {
    const staged = path.join(work, 'flash.bin');
    await fs.copyFile(flashImage, staged);
    if (writableFlash) await fs.chmod(staged, 0o600);
    flashImage = 'flash.bin';
  }
  const base = ['-nographic', '-machine', chip, ...(writableFlash ? [] : ['-snapshot']), '-drive', `file=${flashImage},if=mtd,format=raw`, '-no-reboot'];
  if (chip !== 'esp32') return base;
  if (createHash('sha256').update(ECO3_EFUSE).digest('hex') !== ECO3_SHA256) throw new Error('eFuse image identity mismatch');
  const efuse = path.join(work, 'efuse.bin');
  await fs.writeFile(efuse, ECO3_EFUSE);
  return [...base, '-m', '4M', '-drive', `file=${process.platform === 'win32' ? 'efuse.bin' : efuse},if=none,format=raw,id=efuse${writableFlash ? ',snapshot=on' : ''}`,
    '-global', 'driver=nvram.esp32.efuse,property=drive,value=efuse', '-global', 'driver=timer.esp32.timg,property=wdt_disable,value=true'];
}

/** 启动一个 QEMU 进程跑 durationMs（墙钟），收集 stdout 串口；只用 Espressif 官方 QEMU。仿真时间就是进程启动以来的墙钟（simtime 的 clock 'wall'）。 */
function spawnQemu({ ctx, exe, args, cwd, durationMs, onSerial, signal, gdb, simtime = NO_SIMTIME }) {
  if (gdb) args = [...args, '-gdb', `tcp::${gdb}`, '-S']; // 启动即暂停，等 gdb 连上再 continue
  ctx.log.verbose(`${exe} ${args.join(' ')}`);
  let serial = ''; let stopped = false;
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
    const started = performance.now();
    const stopClock = simtime(() => performance.now() - started);
    const stop = () => { stopped = true; killTree(child); };
    const stopTimer = Number.isFinite(durationMs) ? longTimeout(stop, durationMs) : null;
    if (signal?.aborted) stop(); else signal?.addEventListener('abort', stop, { once: true });
    child.stdout.setEncoding('utf8').on('data', (s) => { serial += s; onSerial?.(s); });
    let err = ''; child.stderr.on('data', (c) => { err += c; });
    child.on('error', (e) => { stopClock(); reject(e); });
    child.on('close', (code, killedBy) => {
      const simulatedMs = Math.round(performance.now() - started);
      stopTimer?.();
      signal?.removeEventListener('abort', stop);
      stopClock();
      if (stopped) { resolve({ serial, simulatedMs: Number.isFinite(durationMs) ? Math.min(simulatedMs, durationMs) : simulatedMs }); return; }
      if (code === 0) { resolve({ serial, simulatedMs, stoppedBy: 'engine-exit' }); return; }
      const r = { code, signal: killedBy, stdout: '', stderr: err };
      const details = { ...toolDetails(`${exe} ${args.join(' ')}`, r), serial, simulatedMs };
      reject(fail('SIM_FAILED', withFirstError(`QEMU stopped after ${simulatedMs} ms (${toolReason(r, exe)})`, details), { exit: EXIT.ENV, details }));
    });
  });
}

/* A QMP exchange that cannot complete is an engine failure, not retained Flash. */
const QMP_TIMEOUT_MS = 10_000;
async function qmpDeadline(action, exchange) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('QMP ' + action + ' timed out')), QMP_TIMEOUT_MS);
  });
  try { return await Promise.race([exchange, timeout]); }
  finally { clearTimeout(timer); }
}

function startWiredChild({ exe, args, cwd, monitor, onSerial }) {
  const child = spawn(exe, [...args, ...(monitor?.args ?? [])], { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
  child.stdout.setEncoding('latin1').on('data', onSerial);
  let stderr = ''; let spawnError; let status; let continued = false;
  child.stderr.setEncoding('utf8').on('data', (s) => { stderr += s; });
  child.on('error', (e) => { spawnError = e; });
  const closed = new Promise((resolve) => {
    child.once('close', (code, signal) => { status = { code, signal, spawnError }; resolve(status); });
  });
  const exitError = ({ code, signal, spawnError }) => spawnError ??
    (code === 0 ? null : new Error('QEMU exited ' + (signal ?? code) + (stderr.trim() ? ': ' + stderr.trim() : '')));
  let peer; let qmp; let pausing; let stopping;
  function ready() {
    peer ??= qmpDeadline('handshake', Promise.race([
      monitor.peer.then(async (channel) => { await channel.greeting; await channel.command('qmp_capabilities'); return channel; }),
      closed.then((result) => { throw exitError(result) ?? new Error('QEMU closed before the QMP handshake'); }),
    ])).then((connected) => (qmp = connected));
    return peer;
  }
  async function pauseGuest() {
    if (status) {
      const failure = exitError(status);
      if (failure) throw failure;
    } else if (monitor) {
      const channel = qmp ?? await ready();
      if (continued) await qmpDeadline('stop', channel.command('stop'));
    }
  }
  const pause = () => (pausing ??= pauseGuest());
  async function stopGuest() {
    try {
      await pause();
      if (!monitor && !status) killTree(child);
      if (monitor && !status) {
        // The CPU is already stopped; only host block I/O can run here.
        await qmpDeadline('quit', Promise.all([qmp.command('quit', true), closed]));
      }
      const failure = exitError(await closed);
      if (monitor && failure) throw failure;
    } catch (e) {
      if (!status) { killTree(child); await closed; }
      throw e;
    } finally { monitor?.close(); }
  }
  return {
    child, closed, exitError, pause,
    prepare() { return monitor ? ready() : undefined; },
    stop: () => (stopping ??= stopGuest()),
    async run() {
      if (!monitor) return;
      const channel = await ready();
      // A cut or abort during the handshake leaves the CPU stopped at -S.
      if (!pausing) {
        continued = true;
        await qmpDeadline('cont', channel.command('cont'));
      }
    },
  };
}

/* Only QEMU defers the public power transition until its host process catches up.
 * The world can still pump timers and report wall time while the old drive drains. */
export async function runQemuPort({ exe, chip, aliases, seed, makeArgs, cwd, durationMs, onSerial, signal, attach, simtime = NO_SIMTIME, qmp = false }) {
  let serial = ''; let active = null; let frozenUs = null; let failure;
  let lifecycle = Promise.resolve(); let closing = false; let requestedOn = false; let bootInput = null;
  const failRun = (cause) => { failure ??= fail('SIM_FAILED', 'QEMU: ' + cause.message, { exit: EXIT.ENV, cause }); };
  const check = () => { if (failure) throw failure; };
  const closed = () => closing || signal?.aborted || Boolean(failure);
  const started = performance.now();

  function feed(s) {
    try { hostlink.feed(s); } catch (e) { failRun(e); }
  }

  async function powerOn(apply, input) {
    if (active) {
      apply();
    } else {
      const monitor = qmp ? await listenQmp() : null;
      if (closed()) { monitor?.close(); return; }
      let session; let early = [];
      try {
        session = startWiredChild({ exe, args: makeArgs(), cwd, monitor,
          onSerial(s) {
            if (active !== session || closed()) return;
            if (early) early.push(s); else feed(s);
          },
        });
      } catch (e) { monitor?.close(); throw e; }
      active = session;
      session.child.stdin.on('error', (e) => { if (active === session) failRun(e); });
      session.closed.then((status) => {
        if (active === session) {
          const e = session.exitError(status);
          if (e) failRun(e);
        }
      });
      await session.prepare();
      if (closed()) return;
      // Open the supply and publish the power-on before the paused CPU can run.
      // Boot/setup facts remain separate and may arrive later on the UART.
      apply();
      const initialSerial = early; early = null;
      for (const s of initialSerial) if (!closed()) feed(s);
      if (!closed()) await session.run();
    }
    if (bootInput === input) bootInput = null;
    if (!closed()) for (const bytes of input) hostlink.console(bytes);
  }

  async function powerOff(apply) {
    const old = active;
    if (old) await old.pause();
    if (active === old) active = null;
    try {
      // Gates, GPIO release and the public event all use the time when pause
      // was confirmed. A following power-on remains queued until quit closes.
      if (!closed()) apply();
    } finally { await old?.stop(); }
  }

  function transitionPower(on, apply) {
    requestedOn = on;
    const input = on ? [] : null;
    bootInput = input;
    lifecycle = lifecycle.then(() => {
      if (closed()) return;
      return on ? powerOn(apply, input) : powerOff(apply);
    }).catch(failRun);
  }

  const hw = {
    nowUs: () => frozenUs ?? (performance.now() - started) * 1000,
    input: () => {},
    analog: () => {},
    boot: () => {},
    /* 关电：RTC 域一起掉电，gpio_hold_en 的保持随之解除（与 esp-emu 同一规则，HOST_CONTRACT §18.2）；GPIO 由端口统一释放 */
    halt: () => { hostlink.reset({ releaseRmtPins: false }); hostlink.releaseHolds(); },
    transitionPower,
    idleTo: () => {},
    console(bytes) {
      if (bootInput) bootInput.push(bytes);
      else if (requestedOn) hostlink.console(bytes);
    },
    retarget: () => {},
    step: () => {},
  };
  const { port, hostlink } = createEspPort({
    engine: 'qemu', chip, aliases, seed, hw, write: (b) => active?.child.stdin.write(b),
    onConsole: (s) => { serial += s; onSerial?.(s); }, window: UART_RX_FIFO_BYTES,
  });
  const world = attach(port);
  let stopClock;
  try {
    transitionPower(true, () => {});
    port.powerOn();
    stopClock = simtime(() => port.nowUs() / 1000);
    await runWallClock({ port, durationUs: durationMs * 1000, signal, before: () => { check(); world.pump(); } });
    port.fireDue();
    frozenUs = hw.nowUs();
  } finally {
    closing = true;
    const last = active; active = null;
    const draining = last?.stop().catch(failRun);
    try { stopClock?.(); } finally { await Promise.all([lifecycle, draining]); }
  }
  check();
  return { serial, pins: port.timeline, simulatedMs: Math.round(frozenUs / 1000) };
}

/* 墙钟循环：进程自己在跑，这里只负责按时触发定时器 */
async function runWallClock({ port, durationUs, signal, before }) {
  while (port.nowUs() < durationUs && !signal?.aborted) {
    before();
    port.fireDue();
    const waitUs = Math.min(port.nextDueUs(), durationUs) - port.nowUs();
    await new Promise((resolve) => setTimeout(resolve, Math.max(1, Math.min(5, waitUs / 1000))));
  }
}

export async function runClassicQemuPort({ ctx, chip, aliases, seed, flashImage, durationMs, onSerial, signal, attach, simtime }) {
  const exe = await ensureQemu(ctx, QEMU_CHIPS[chip]);
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-qemu-'));
  try {
    const args = await qemuArgs(chip, flashImage, work, { writableFlash: true });
    return await runQemuPort({ exe, chip, aliases, seed, makeArgs: () => args, cwd: work, durationMs, onSerial, signal, attach, simtime, qmp: true });
  } finally { await fs.rm(work, { recursive: true, force: true }); }
}

export async function runQemu({ ctx, chip, flashImage, durationMs, onSerial, signal, gdb, simtime }) {
  const exe = await ensureQemu(ctx, QEMU_CHIPS[chip]);
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-qemu-'));
  try {
    return await spawnQemu({ ctx, exe, args: await qemuArgs(chip, flashImage, work), cwd: work, durationMs, onSerial, signal, gdb, simtime });
  } finally { await fs.rm(work, { recursive: true, force: true }); }
}
