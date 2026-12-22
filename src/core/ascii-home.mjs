/**
 * [INPUT]: 依赖 node:child_process（Windows PowerShell 5.1 的 GetShortPathNameW 与 .NET ACL）、node:fs（目录 junction、原子改名）、
 *          ./config 的 homeDir、./fsx 的 withLock 与 sha256、./errors。
 * [OUTPUT]: 对外提供 resolveHome(env) → {logical, exec, via}、hostPathMap(home) → {toHost, toExec, hostError} | null、hostLogger(log, paths)、
 *           acquireSharedAlias（按身份摘要固定、原子发布、跨进程复用、调用后不删除的全 ASCII junction）、sameJunctionTarget、isAscii。
 * [POS]: core 的 Windows 原生工具路径边界。ESP32 等 GNU 工具链（ld.exe 走 ANSI 代码页）打不开含非 ASCII 的绝对路径，
 *        所以 ITERB_HOME（宿主给的逻辑路径）含非 ASCII 时，iterb 自己把它换成执行用的全 ASCII 目录：
 *        真实路径已是 ASCII 就用真实路径；否则在 <当前用户 TEMP（长路径或 8.3 短路径）| PUBLIC>\ix-fw-<摘要>\runtime 取得共享 junction。
 *        摘要只由真实 ITERB_HOME 决定，工具链路径因此跨调用、跨进程恒定（它进入 core/目标文件缓存键）；与宿主旧的共享 alias 同名同址，
 *        已有的 alias 与缓存原样复用。宿主给的路径本身是 ASCII（含旧宿主自带的 alias）时不做任何事。非 Windows 不变。
 *        alias 根目录 ACL 只给当前用户、SYSTEM、Administrators；ACL 不属于当前用户的根不复用也不删除，换下一个候选根；
 *        自己的根里出现别的东西（junction 指向别处、多余条目）拒绝使用并报 HOME_ALIAS_CONFLICT，不删除。
 *        结果、错误与日志里的执行路径由 api 门面经 hostPathMap 还原成宿主给的逻辑路径，请求里的逻辑路径换成执行路径。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { Buffer } from 'node:buffer';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { homeDir } from './config.mjs';
import { EXIT, IterError, fail } from './errors.mjs';
import { sha256, withLock } from './fsx.mjs';

const win32 = path.win32;
const execFileAsync = promisify(execFile);
/* 与宿主既有共享 alias 同名同址：同一 ITERB_HOME 得到同一路径，既有缓存继续命中 */
export const ALIAS_PREFIX = 'ix-fw-';
export const ALIAS_NAME = 'runtime';
const ACL_PATH_ENV = 'ITERX_WINDOWS_FIRMWARE_WORKSPACE_BASE64';
const SHORT_PATH_ENV = 'ITERX_WINDOWS_FIRMWARE_TEMP_BASE64';
const ACL_TIMEOUT_MS = 60_000;
const SHORT_PATH_TIMEOUT_MS = 15_000;

export const isAscii = (value) => typeof value === 'string' && !/[^\x00-\x7f]/.test(value);
const isAsciiAbsolute = (p) => isAscii(p) && win32.isAbsolute(p) && !/[\r\n\0]/.test(p);

/* ------------------------------------------------------------------ *
 *  PowerShell 脚本：路径经 UTF-16 Base64 环境变量传入，不进命令行（命令行走代码页）
 * ------------------------------------------------------------------ */
const SHORT_PATH_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
$source = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;

public static class IterxWindowsShortPath
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, ExactSpelling = true)]
    private static extern uint GetShortPathNameW(string longPath, StringBuilder shortPath, uint bufferLength);

    public static string Resolve(string path)
    {
        var required = GetShortPathNameW(path, null, 0);
        if (required == 0) { throw new Win32Exception(Marshal.GetLastWin32Error()); }
        var buffer = new StringBuilder(checked((int)required));
        var written = GetShortPathNameW(path, buffer, (uint)buffer.Capacity);
        if (written == 0) { throw new Win32Exception(Marshal.GetLastWin32Error()); }
        if (written >= buffer.Capacity) { throw new InvalidOperationException("Windows short path exceeded the native buffer."); }
        return buffer.ToString();
    }
}
'@
Add-Type -TypeDefinition $source -Language CSharp
$encoded = [Environment]::GetEnvironmentVariable('${SHORT_PATH_ENV}', 'Process')
if ([String]::IsNullOrWhiteSpace($encoded)) { throw 'Firmware temp path payload is missing.' }
$path = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($encoded))
$resolved = [IterxWindowsShortPath]::Resolve($path)
$output = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($resolved))
[Console]::Out.Write($output)`;

/* 新建的空目录：所有者收敛到当前用户（只接受当前用户或本机 Administrators 原有所有者），关继承，只授当前用户/SYSTEM/Administrators 完全控制。
 * 所有者已是当前用户时不重写所有者：改所有者要 WRITE_OWNER，而所有者天然只有 WRITE_DAC；TEMP 只授 Modify 的机器（继承来的 ACE 没有 WRITE_OWNER）
 * 照旧能在 TEMP 下隔离，不必退到 PUBLIC。结果与桌面端原脚本相同（所有者都是当前用户）。 */
const ACL_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
$encoded = [Environment]::GetEnvironmentVariable('${ACL_PATH_ENV}', 'Process')
if ([String]::IsNullOrWhiteSpace($encoded)) { throw 'Firmware workspace path payload is missing.' }
$path = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($encoded))
if (-not [IO.Path]::IsPathRooted($path) -or -not [IO.Directory]::Exists($path)) {
  throw 'Firmware workspace is not an existing absolute directory.'
}
$current = [Security.Principal.WindowsIdentity]::GetCurrent().User
$system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$administrators = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
$existing = [IO.Directory]::GetAccessControl($path)
$owner = $existing.GetOwner([Security.Principal.SecurityIdentifier]).Value
if ($owner -ne $current.Value -and $owner -ne $administrators.Value) {
  throw ('Firmware workspace owner is neither the current user nor local Administrators: ' + $owner)
}
$acl = [Security.AccessControl.DirectorySecurity]::new()
if ($owner -ne $current.Value) { $acl.SetOwner($current) }
$acl.SetAccessRuleProtection($true, $false)
$inheritance = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
$propagation = [Security.AccessControl.PropagationFlags]::None
$allow = [Security.AccessControl.AccessControlType]::Allow
foreach ($sid in @($current, $system, $administrators)) {
  $rule = [Security.AccessControl.FileSystemAccessRule]::new(
    $sid,
    [Security.AccessControl.FileSystemRights]::FullControl,
    $inheritance,
    $propagation,
    $allow
  )
  [void]$acl.AddAccessRule($rule)
}
[IO.Directory]::SetAccessControl($path, $acl)
$actual = [IO.Directory]::GetAccessControl($path)
if (-not $actual.AreAccessRulesProtected) { throw 'Firmware workspace ACL still inherits.' }
$allowed = @{}
foreach ($sid in @($current, $system, $administrators)) { $allowed[$sid.Value] = $false }
$rules = $actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
foreach ($rule in $rules) {
  $sid = $rule.IdentityReference.Value
  if (-not $allowed.ContainsKey($sid)) { throw ('Unexpected firmware workspace trustee: ' + $sid) }
  if ($rule.IsInherited -or $rule.AccessControlType -ne $allow) {
    throw ('Invalid firmware workspace ACL rule: ' + $sid)
  }
  if (($rule.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -ne [Security.AccessControl.FileSystemRights]::FullControl) {
    throw ('Firmware workspace trustee lacks FullControl: ' + $sid)
  }
  $allowed[$sid] = $true
}
foreach ($entry in $allowed.GetEnumerator()) {
  if (-not $entry.Value) { throw ('Firmware workspace trustee is missing: ' + $entry.Key) }
}
$enumerator = [IO.Directory]::EnumerateFileSystemEntries($path).GetEnumerator()
try {
  if ($enumerator.MoveNext()) { throw 'Firmware workspace was populated before ACL isolation.' }
} finally {
  if ($enumerator -is [IDisposable]) { $enumerator.Dispose() }
}
[Console]::Out.Write('OK')`;

/* 已存在的根：所有者必须是当前用户、不继承、只有那三个受托人各自完全控制 */
const ACL_VERIFY_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
$encoded = [Environment]::GetEnvironmentVariable('${ACL_PATH_ENV}', 'Process')
if ([String]::IsNullOrWhiteSpace($encoded)) { throw 'Firmware workspace path payload is missing.' }
$path = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String($encoded))
if (-not [IO.Path]::IsPathRooted($path) -or -not [IO.Directory]::Exists($path)) {
  throw 'Firmware workspace is not an existing absolute directory.'
}
$current = [Security.Principal.WindowsIdentity]::GetCurrent().User
$system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$administrators = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
$allow = [Security.AccessControl.AccessControlType]::Allow
$actual = [IO.Directory]::GetAccessControl($path)
if (-not $actual.AreAccessRulesProtected) { throw 'Firmware workspace ACL inheritance was re-enabled.' }
$owner = $actual.GetOwner([Security.Principal.SecurityIdentifier]).Value
if ($owner -ne $current.Value) { throw ('Firmware workspace owner drifted: ' + $owner) }
$allowed = @{}
foreach ($sid in @($current, $system, $administrators)) { $allowed[$sid.Value] = $false }
$rules = $actual.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
foreach ($rule in $rules) {
  $sid = $rule.IdentityReference.Value
  if (-not $allowed.ContainsKey($sid)) { throw ('Unexpected firmware workspace trustee: ' + $sid) }
  if ($rule.IsInherited -or $rule.AccessControlType -ne $allow) {
    throw ('Invalid firmware workspace ACL rule: ' + $sid)
  }
  if (($rule.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -ne [Security.AccessControl.FileSystemRights]::FullControl) {
    throw ('Firmware workspace trustee lacks FullControl: ' + $sid)
  }
  $allowed[$sid] = $true
}
foreach ($entry in $allowed.GetEnumerator()) {
  if (-not $entry.Value) { throw ('Firmware workspace trustee is missing: ' + $entry.Key) }
}
[Console]::Out.Write('ACL_OK')`;

/* ------------------------------------------------------------------ *
 *  ITERB_HOME → 执行用目录
 * ------------------------------------------------------------------ */

/**
 * logical：宿主给的 ITERB_HOME（缺省 ~/.iterb，已 resolve）；exec：原生工具、配方与缓存键实际使用的目录；
 * via：'direct'（逻辑路径本身可用，含非 Windows）、'realpath'（逻辑路径含非 ASCII、真实路径是 ASCII）、'alias'（共享 ASCII junction）。
 * deps 只供测试注入（platform 与 acquireSharedAlias 的各项依赖）。
 */
export async function resolveHome(env = process.env, deps = {}) {
  const logical = homeDir(env);
  if ((deps.platform ?? process.platform) !== 'win32' || isAscii(logical)) return { logical, exec: logical, via: 'direct' };
  await fs.mkdir(logical, { recursive: true });
  const real = await (deps.realpath ?? fs.realpath)(logical);
  if (isAsciiAbsolute(real)) return { logical, exec: real, via: 'realpath' };
  const exec = await acquireSharedAlias({
    env, target: real, identity: `iterb-home:${win32.resolve(real)}`,
    lockPath: path.join(real, '.ascii-alias.lock'), ...deps,
  });
  return { logical, exec, via: 'alias' };
}

/**
 * 同一身份的 alias 在所有调用、所有进程里是同一个路径：<候选根>\ix-fw-<身份摘要前 16 位>\runtime。
 * 先按候选根顺序找已发布且有效的 alias（ACL 每个进程每个根复验一次，junction 每次核对）直接复用，所以某个根后来变得可用或不可用都不会换掉已在用的 alias；
 * 都没有时在 lockPath 的跨进程锁里按顺序发布：候选根下建私有随机目录，ACL 隔离、建 junction、复验后整目录原子改名；空根（junction 被临时文件清理删掉）在锁里重建。
 * 调用结束不删除（别的进程可能正在用）。
 * @returns {Promise<string>} junction 路径（全 ASCII）
 */
export async function acquireSharedAlias({ env = process.env, target, identity, lockPath, ...deps }) {
  if (typeof identity !== 'string' || !identity) throw new TypeError('acquireSharedAlias: identity is required');
  const canonical = await (deps.realpath ?? fs.realpath)(target);
  const digest = sha256(identity.toLocaleLowerCase('en-US')).slice(0, 16);
  const { candidates, failures } = await rootCandidates(env, deps);
  const slots = candidates.map((candidate) => {
    const root = win32.join(candidate.path, `${ALIAS_PREFIX}${digest}`);
    return { candidate, shared: { tempRoot: candidate.path, root, link: win32.join(root, ALIAS_NAME), target: canonical } };
  });
  /* 冲突（自己的根里有别的东西）直接报错；其余失败（ACL 不属于当前用户、不可写）记下，换下一个根 */
  const attempt = async (slot, action, stage) => {
    try {
      assertDirectChild(slot.candidate.path, slot.shared.root);
      return await action(slot);
    } catch (error) {
      if (error instanceof IterError && error.code === 'HOME_ALIAS_CONFLICT') throw error;
      failures.push(`${slot.candidate.source} (${slot.candidate.path}) ${stage}: ${error?.message ?? error}`);
      return null;
    }
  };
  const findPublished = async (stage) => {
    for (const slot of slots) {
      if ((await attempt(slot, ({ shared }) => inspectShared(shared, env, deps), stage)) === 'valid') return slot.shared.link;
    }
    return null;
  };
  const found = await findPublished('inspect');
  if (found) return found;
  const publishAll = async () => {
    failures.length = 0;
    const raced = await findPublished('inspect');
    if (raced) return raced;
    for (const slot of slots) {
      const link = await attempt(slot, ({ shared, candidate }) => publishShared(shared, candidate, env, deps), 'publish');
      if (link) return link;
    }
    return null;
  };
  const link = slots.length ? await (lockPath ? withLock(lockPath, publishAll, { waitMs: 10 * 60_000 }) : publishAll()) : null;
  if (link) return link;
  throw fail('HOME_ALIAS_UNAVAILABLE', `cannot give ITERB_HOME ${target} an ASCII path for the native toolchain on Windows: ${failures.join('; ') || 'no candidate root (TEMP/TMP and PUBLIC are unset)'}`, {
    exit: EXIT.ENV, details: { home: target, failures: [...failures] },
    fix: 'set TEMP to a writable ASCII directory, or enable 8.3 short names on that volume, or set ITERB_HOME to an ASCII path',
  });
}

/* 在锁内调用：已有效就用；空根删掉重建；发布失败时若别的宿主（如自带 alias 的旧桌面端，不认这把锁）先发布了同一身份，复验后共用它 */
async function publishShared(shared, candidate, env, deps) {
  const state = await inspectShared(shared, env, deps);
  if (state === 'valid') return shared.link;
  if (state === 'empty') await (deps.rmdir ?? fs.rmdir)(shared.root);
  const staged = await createExclusive(candidate, env, deps);
  const link = win32.join(staged, ALIAS_NAME);
  try {
    await (deps.symlink ?? fs.symlink)(shared.target, link, 'junction');
    await assertJunction(link, shared.target, deps);
    await verifyAcl(staged, env, deps);
    await (deps.rename ?? fs.rename)(staged, shared.root);
  } catch (error) {
    await disposeStaged(staged, link, error, deps);
    if ((await inspectShared(shared, env, deps)) === 'valid') return shared.link;
    throw error;
  }
  if ((await inspectShared(shared, env, deps)) !== 'valid') throw new Error(`published alias ${shared.root} did not verify`);
  return shared.link;
}

/* ACL 已在本进程复验过的根：键为根路径，值为目录身份（被删除重建就换身份，重新复验） */
const verifiedRoots = new Map();
const identityOf = (st) => `${st.ino}:${st.birthtimeMs}`;

/** missing：未发布；empty：当前用户的空根（junction 被删了），可重建；valid：当前用户独占且只含指向目标的 junction。其余情形抛错。 */
async function inspectShared(shared, env, deps) {
  let st;
  try { st = await (deps.lstat ?? fs.lstat)(shared.root); } catch (e) { if (e?.code === 'ENOENT') return 'missing'; throw e; }
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`${shared.root} is not a plain directory`);
  const key = shared.root.toLowerCase();
  if (verifiedRoots.get(key) !== identityOf(st)) {
    /* ACL 不属于当前用户时抛出：不复用、也不删除别人的目录（换下一个候选根） */
    await verifyAcl(shared.root, env, deps);
    verifiedRoots.set(key, identityOf(st));
  }
  const entries = await (deps.readdir ?? fs.readdir)(shared.root);
  if (entries.length === 0) return 'empty';
  if (entries.length !== 1 || entries[0].toLowerCase() !== ALIAS_NAME) {
    throw conflict(shared, `it holds ${entries.map((e) => JSON.stringify(e)).join(', ')} instead of only the "${ALIAS_NAME}" junction`);
  }
  const linkStat = await (deps.lstat ?? fs.lstat)(shared.link);
  if (!linkStat.isSymbolicLink()) throw conflict(shared, `${shared.link} is not a directory junction`);
  const raw = await (deps.readlink ?? fs.readlink)(shared.link);
  if (!sameJunctionTarget(raw, shared.target)) throw conflict(shared, `${shared.link} points to ${raw}, not to ITERB_HOME ${shared.target}`);
  return 'valid';
}

function conflict(shared, why) {
  return fail('HOME_ALIAS_CONFLICT', `refusing the ASCII alias of ITERB_HOME: ${why}`, {
    exit: EXIT.ENV, details: { alias: shared.link, root: shared.root, target: shared.target },
    fix: `iterb did not create this content and does not delete it; inspect ${shared.root}, remove it (rmdir "${shared.link}" removes only the junction, not its target) and retry`,
  });
}

/** 在候选根下原子创建当前用户独占、隔离后仍为空的随机名目录；失败时删掉这个空目录。 */
async function createExclusive(candidate, env, deps) {
  const dir = await (deps.mkdtemp ?? fs.mkdtemp)(win32.join(candidate.path, ALIAS_PREFIX));
  try {
    assertDirectChild(candidate.path, dir);
    await protectAcl(dir, env, deps);
    if ((await (deps.readdir ?? fs.readdir)(dir)).length !== 0) throw new Error(`${dir} was populated before ACL isolation`);
    return dir;
  } catch (error) {
    await disposeStaged(dir, null, error, deps);
    throw error;
  }
}

/* 只删自己刚建的东西：先删 junction 本身（不跟随），再删空目录；不递归删除 */
async function disposeStaged(dir, link, primary, deps) {
  try {
    if (link) await (deps.unlink ?? fs.unlink)(link).catch((e) => { if (e?.code !== 'ENOENT') throw e; });
    await (deps.rmdir ?? fs.rmdir)(dir).catch((e) => { if (e?.code !== 'ENOENT') throw e; });
  } catch (cleanup) {
    throw new AggregateError([primary, cleanup], `could not publish the ASCII alias and could not remove the staging directory ${dir}`);
  }
}

async function assertJunction(link, target, deps) {
  const raw = await (deps.readlink ?? fs.readlink)(link);
  if (!sameJunctionTarget(raw, target)) throw new Error(`junction ${link} points to ${raw}, expected ${target}`);
}

/** junction 原始目标（可带 \\?\ / \??\ 前缀）与期望目标是否同一路径（大小写、尾分隔符不敏感）。 */
export function sameJunctionTarget(raw, expected) {
  return comparable(raw) === comparable(expected);
}

function comparable(p) {
  let n = win32.normalize(String(p));
  if (/^\\\\\?\\UNC\\/i.test(n)) n = `\\\\${n.slice(8)}`;
  else if (/^\\\\\?\\/.test(n) || /^\\\?\?\\/.test(n)) n = n.slice(4);
  return n.replace(/[\\/]+$/, '').toLocaleLowerCase('en-US');
}

function assertDirectChild(tempRoot, dir) {
  if (!isAsciiAbsolute(tempRoot) || !isAsciiAbsolute(dir)) throw new Error(`${dir} is not an ASCII absolute Windows path`);
  const child = win32.relative(win32.resolve(tempRoot), win32.resolve(dir));
  if (!child || /[\\/]/.test(child) || !child.startsWith(ALIAS_PREFIX)) throw new Error(`${dir} is not a direct ${ALIAS_PREFIX}* child of ${tempRoot}`);
}

/* ------------------------------------------------------------------ *
 *  候选根：当前用户 TEMP（ASCII 长路径，否则 8.3 短路径）→ PUBLIC（同上）；不用普通用户不可遍历的 SystemRoot\Temp
 * ------------------------------------------------------------------ */
function envValue(env, name) {
  const key = Object.keys(env ?? {}).find((k) => k.toLowerCase() === name.toLowerCase());
  const value = key ? env[key] : process.env[name];
  return typeof value === 'string' && value.trim() ? value : undefined;
}
const systemRootOf = (env) => envValue(env, 'SystemRoot') ?? envValue(env, 'WINDIR');

async function rootCandidates(env, deps) {
  const candidates = []; const failures = [];
  const add = async (source, p) => {
    if (!p) return;
    let real;
    try { real = await (deps.realpath ?? fs.realpath)(p); } catch (e) { failures.push(`${source} (${p}): ${e?.code ?? e?.message ?? e}`); return; }
    let chosen = real; let label = source;
    if (!isAsciiAbsolute(real)) {
      try { chosen = await shortPath(real, env, deps); label = `${source}-short`; } catch (e) { failures.push(`${source} (${real}): short path: ${e?.message ?? e}`); return; }
      if (!isAsciiAbsolute(chosen)) { failures.push(`${source} (${real}) has no ASCII 8.3 short path`); return; }
    }
    const key = win32.normalize(chosen).toLowerCase();
    if (!candidates.some((c) => c.key === key)) candidates.push({ source: label, path: chosen, key });
  };
  await add('temp', envValue(env, 'TEMP') ?? envValue(env, 'TMP'));
  await add('public', envValue(env, 'PUBLIC'));
  return { candidates, failures };
}

/* 短路径由文件系统决定，进程内不变：每个长路径只问一次 PowerShell */
const shortPaths = new Map();
function shortPath(p, env, deps) {
  if (deps.shortPath) return deps.shortPath(p);
  const key = p.toLowerCase();
  if (!shortPaths.has(key)) {
    const pending = runPowerShell(SHORT_PATH_SCRIPT, SHORT_PATH_ENV, p, env, deps, SHORT_PATH_TIMEOUT_MS).then((out) => {
      if (!out || out.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(out)) throw new Error('GetShortPathNameW returned an invalid envelope');
      const resolved = Buffer.from(out, 'base64').toString('utf16le');
      if (!win32.isAbsolute(resolved) || resolved.includes('\0')) throw new Error('GetShortPathNameW did not return an absolute path');
      return resolved;
    });
    pending.catch(() => shortPaths.delete(key));
    shortPaths.set(key, pending);
  }
  return shortPaths.get(key);
}

async function protectAcl(dir, env, deps) {
  if ((await runPowerShell(ACL_SCRIPT, ACL_PATH_ENV, dir, env, deps, ACL_TIMEOUT_MS)) !== 'OK') throw new Error(`ACL isolation of ${dir} was not confirmed`);
}

async function verifyAcl(dir, env, deps) {
  if ((await runPowerShell(ACL_VERIFY_SCRIPT, ACL_PATH_ENV, dir, env, deps, ACL_TIMEOUT_MS)) !== 'ACL_OK') throw new Error(`ACL of ${dir} was not confirmed`);
}

async function runPowerShell(script, payloadEnv, payload, env, deps, timeout) {
  const systemRoot = systemRootOf(env);
  if (!systemRoot) throw new Error('SystemRoot/WINDIR is not set');
  const powershell = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  let result;
  try {
    result = await (deps.execute ?? execFileAsync)(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 1 << 20,
      env: {
        SystemRoot: systemRoot, WINDIR: systemRoot, COMSPEC: win32.join(systemRoot, 'System32', 'cmd.exe'), PATHEXT: '.COM;.EXE;.BAT;.CMD',
        [payloadEnv]: Buffer.from(payload, 'utf16le').toString('base64'),
      },
    });
  } catch (error) {
    const detail = error?.killed ? `${timeout} ms timeout` : [error?.code != null ? `exit ${error.code}` : '', String(error?.stderr ?? '').trim().slice(0, 2048)].filter(Boolean).join(': ');
    throw new Error(`PowerShell failed${detail ? `: ${detail}` : ''}`, { cause: error });
  }
  return String(result.stdout).trim();
}

/* ------------------------------------------------------------------ *
 *  宿主路径 ⇄ 执行路径
 * ------------------------------------------------------------------ */
/* 路径后面只能是分隔符、结尾或明显不属于文件名的字符，不把 D:\a 换进 D:\ab */
const BOUNDARY = '(?=$|[\\\\/"\'`\\s:;,)\\]}>|*?<])';
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function replacer(from, to) {
  const forms = [[from, to]];
  if (from.includes('\\')) forms.push([from.replaceAll('\\', '/'), to.replaceAll('\\', '/')]);
  const rules = forms.map(([f, t]) => ({ f, t, re: new RegExp(escapeRe(f) + BOUNDARY, 'g') }));
  return (s) => {
    let out = s;
    for (const { f, t, re } of rules) if (out.includes(f)) out = out.replace(re, () => t);
    return out;
  };
}

const isPlain = (v) => v !== null && typeof v === 'object' && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);

/* 只进纯对象与数组，写时复制：没有被换的子树保持原对象（宿主的 control、AbortSignal、Buffer、回调都原样传下去） */
function mapDeep(value, str, path = new Set()) {
  if (typeof value === 'string') return str(value);
  const array = Array.isArray(value);
  if ((!array && !isPlain(value)) || path.has(value)) return value;
  path.add(value);
  let out = null;
  for (const key of array ? value.keys() : Object.keys(value)) {
    const v = value[key]; const m = mapDeep(v, str, path);
    if (m !== v) (out ??= array ? value.slice() : { ...value })[key] = m;
  }
  path.delete(value);
  return out ?? value;
}

/**
 * 执行目录与宿主给的目录不同时返回映射：toHost（结果、日志）、toExec（请求）、hostError（就地改写错误的 message/fix/details 并返回它）。
 * 相同时返回 null（非 Windows、ASCII ITERB_HOME：什么都不换）。
 */
export function hostPathMap(home) {
  if (!home || home.exec === home.logical) return null;
  const host = replacer(home.exec, home.logical);
  const exec = replacer(home.logical, home.exec);
  const toHost = (v) => mapDeep(v, host);
  return {
    logical: home.logical, exec: home.exec, via: home.via,
    toHost, toExec: (v) => mapDeep(v, exec),
    hostError(e) {
      if (e instanceof Error) {
        e.message = host(e.message);
        if (e instanceof IterError) { e.fix = toHost(e.fix); e.details = toHost(e.details); }
      }
      return e;
    },
  };
}

/** 日志对象的每个方法收到的参数先还原成宿主路径（verbose 的命令行、step 的说明）。 */
export function hostLogger(log, paths) {
  return Object.fromEntries(Object.entries(log).map(([k, fn]) => [k, typeof fn === 'function' ? (...args) => fn(...args.map(paths.toHost)) : fn]));
}
