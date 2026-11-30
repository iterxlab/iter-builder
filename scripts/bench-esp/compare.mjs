/**
 * [INPUT]: node scripts/bench-esp/compare.mjs --base <ref|path> --new <ref|path> [--fixtures c3/idle,…] [--rounds 3] [--virtual-ms 5000] [--profile snake,…]
 *          [--allow serial,events,checks,shift] [--max-shift-us N] [--work dir] [--out file.json] [--home ITERB_HOME] [--repo git 仓库] [--lock dir] [--min-free-gb 3] [--platform 3.3.11] [--keep]
 *          ref 是这个仓库里的任意 git 提交写法（在 --work 下建临时 detached 工作树，结束删掉）；path 是已有的 iter-builder 树（含 src/index.mjs，原样使用、从不删除）。
 * [OUTPUT]: stdout 一张 markdown 表（样本、两边墙钟中位数、加速比、串口是否相同、事件是否相同 / 最大时间偏移、断言、越过主机截止次数），之后是失败原因、只报告的差异与剖析摘要；
 *           同样内容写到 --out 旁的 .md，--out（缺省 <work>/compare-<时间>.json）写全部数据（各轮原始记录、两边第 1 轮的完整结果）。
 *           退出码：0 正确性全部相同（或被 --allow 放行）；1 有未放行的正确性差异；2 用法错误；3 对照没能完成（锁、内存、构建、子进程失败）。
 * [POS]: scripts/bench-esp 的入口：把“两棵 iterb 树的 ESP 仿真速度对照”固定成一次调用。
 *        隔离：每棵树一份独立的 ITERB_HOME 缓存（cache/ 分开，packages / libraries / indexes / downloads 以 junction 共用 --home 的安装），两边的 ITERB_HOME 是同一路径（轮到谁就把谁的 cache 改名进去），
 *        sketch 目录两边共用——这样固件里只因树而异的只有树自己的源码路径；ref 工作树建在 trees/a、trees/b，路径等长。
 *        串行：整个构建 + 计时 + 剖析段持有 --lock（缺省 <tmpdir>/bench.lock，与其他重型 ESP 测试共用）：mkdir 拿锁、已存在就按 LOCK_POLL_MS 轮询等、
 *        拿到后写 owner.txt、finally 里删掉；拿到锁时空闲物理内存低于 --min-free-gb 就拒绝开跑。
 *        每棵树先构建一次全部样本，之后每轮每个样本两边相邻各跑一次（奇数轮 base 先、偶数轮 new 先），每次是一个新进程（side.mjs）。
 *        清理：先把 junction 逐个拆掉（只删链接本身，不进目标），再删运行目录；ref 工作树用 git worktree remove。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { parseArgs, promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';
import {
  ALLOWABLE, DEFAULT_FIXTURES, DEFAULT_MIN_FREE_GB, DEFAULT_PLATFORM, DEFAULT_ROUNDS, DEFAULT_VIRTUAL_MS, LOCK_POLL_MS,
  compareFixture, parseFixtures, renderMarkdown, resolveProfiles,
} from './lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const run = promisify(execFile);
const EXIT_OK = 0; const EXIT_DIFF = 1; const EXIT_USAGE = 2; const EXIT_INCOMPLETE = 3;
const GB = 1024 ** 3;
/* 共用 --home 安装的子目录（只读或带安装锁的共享存储）；cache/ 每棵树一份 */
const SHARED_HOME_DIRS = ['packages', 'libraries', 'indexes', 'downloads'];
const SIDES = ['base', 'new'];
/* ref 工作树的目录名：两边等长，固件里内嵌的树路径长度相同 */
const TREE_DIR = { base: 'a', new: 'b' };

class UsageError extends Error {}
const log = (msg) => process.stderr.write(`${msg}\n`);

function options() {
  let parsed;
  try {
    parsed = parseArgs({
      options: {
        base: { type: 'string' }, new: { type: 'string' }, fixtures: { type: 'string' }, rounds: { type: 'string' },
        'virtual-ms': { type: 'string' }, profile: { type: 'string' }, allow: { type: 'string' }, 'max-shift-us': { type: 'string' },
        work: { type: 'string' }, out: { type: 'string' }, home: { type: 'string' }, repo: { type: 'string' }, lock: { type: 'string' },
        'min-free-gb': { type: 'string' }, platform: { type: 'string' }, keep: { type: 'boolean', default: false }, help: { type: 'boolean', default: false },
      },
      strict: true,
    }).values;
  } catch (e) { throw new UsageError(e.message); }
  if (parsed.help) return { help: true };
  if (!parsed.base || !parsed.new) throw new UsageError('both --base and --new are required');
  const int = (name, def, min) => {
    const v = parsed[name] === undefined ? def : Number(parsed[name]);
    if (!Number.isInteger(v) || v < min) throw new UsageError(`--${name} must be an integer >= ${min}`);
    return v;
  };
  const allow = (parsed.allow ?? '').split(',').filter(Boolean);
  for (const a of allow) if (!ALLOWABLE.includes(a)) throw new UsageError(`--allow ${a}: known differences are ${ALLOWABLE.join(', ')}`);
  const minFreeGb = parsed['min-free-gb'] === undefined ? DEFAULT_MIN_FREE_GB : Number(parsed['min-free-gb']);
  if (!(minFreeGb >= 0)) throw new UsageError('--min-free-gb must be a number >= 0');
  const work = path.resolve(parsed.work ?? path.join(os.tmpdir(), 'iterb-bench-esp'));
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return {
    base: parsed.base, new: parsed.new,
    fixtures: (parsed.fixtures ?? DEFAULT_FIXTURES.join(',')).split(',').filter(Boolean),
    profile: (parsed.profile ?? '').split(',').filter(Boolean),
    rounds: int('rounds', DEFAULT_ROUNDS, 1), virtualMs: int('virtual-ms', DEFAULT_VIRTUAL_MS, 1),
    allow, maxShiftUs: parsed['max-shift-us'] === undefined ? Infinity : int('max-shift-us', 0, 0),
    work, stamp, runDir: path.join(work, `run-${stamp}`),
    out: path.resolve(parsed.out ?? path.join(work, `compare-${stamp}.json`)),
    home: parsed.home && path.resolve(parsed.home), repo: parsed.repo && path.resolve(parsed.repo),
    lock: path.resolve(parsed.lock ?? path.join(os.tmpdir(), 'bench.lock')),
    minFreeGb, platform: parsed.platform ?? DEFAULT_PLATFORM, keep: parsed.keep,
  };
}

const exists = (p) => fs.stat(p).then(() => true, (e) => { if (e.code === 'ENOENT') return false; throw e; });
const git = async (cwd, ...args) => (await run('git', ['-C', cwd, ...args], { maxBuffer: 16 * 1024 * 1024 })).stdout.trim();

/* --base / --new：已有的 iter-builder 树原样用；否则当作 repo 里的提交，建 detached 工作树 */
async function resolveTree(spec, side, repo, runDir) {
  const dir = path.resolve(spec);
  if (await exists(path.join(dir, 'src', 'index.mjs'))) {
    const isGit = await exists(path.join(dir, '.git'));
    const sha = isGit ? await git(dir, 'rev-parse', '--short', 'HEAD') : null;
    const dirty = isGit ? (await git(dir, 'status', '--porcelain', '--untracked-files=no')).length > 0 : null;
    return { kind: 'path', spec, dir, sha, label: `${dir}${sha ? ` @ ${sha}${dirty ? '+dirty' : ''}` : ''}`, owned: false };
  }
  let sha;
  try { sha = await git(repo, 'rev-parse', '--verify', '--short', `${spec}^{commit}`); } catch (e) {
    throw new UsageError(`--${side} ${spec}: neither an iter-builder tree (no src/index.mjs) nor a commit in ${repo} (${e.stderr?.trim() || e.message})`);
  }
  return { kind: 'ref', spec, dir: path.join(runDir, 'trees', TREE_DIR[side]), sha, label: spec === sha ? sha : `${spec} (${sha})`, owned: true };
}

async function addWorktree(repo, tree) {
  await git(repo, 'worktree', 'add', '--detach', tree.dir, tree.sha);
  tree.added = true;
}

/* 运行用的 ITERB_HOME：home/ 下共享目录是指向 --home 的 junction，cache 每边一份放在 caches/<side>，轮到哪边就改名成 home/cache */
function createHomes(runDir, sourceHome) {
  const home = path.join(runDir, 'home'); const caches = path.join(runDir, 'caches');
  const links = [];
  let active = null;
  return {
    home, links,
    async setup() {
      await fs.mkdir(home, { recursive: true });
      for (const d of SHARED_HOME_DIRS) {
        const target = path.join(sourceHome, d);
        if (!(await exists(target))) continue;
        const link = path.join(home, d);
        await fs.symlink(target, link, 'junction');
        links.push(link);
      }
      const config = path.join(sourceHome, 'config.json');
      if (await exists(config)) await fs.copyFile(config, path.join(home, 'config.json'));
      for (const side of SIDES) await fs.mkdir(path.join(caches, side), { recursive: true });
    },
    async activate(side) {
      if (active === side) return;
      await this.deactivate();
      await fs.rename(path.join(caches, side), path.join(home, 'cache'));
      active = side;
    },
    async deactivate() {
      if (!active) return;
      await fs.rename(path.join(home, 'cache'), path.join(caches, active));
      active = null;
    },
    /* 只删链接本身：lstat 确认是链接再 unlink，删完确认链接已不在、目标还在 */
    async unlink() {
      for (const link of links.splice(0)) {
        const st = await fs.lstat(link);
        if (!st.isSymbolicLink()) throw new Error(`${link} is no longer a junction; refusing to delete it`);
        const target = await fs.readlink(link);
        await fs.unlink(link);
        if (await exists(link)) throw new Error(`junction ${link} still exists after unlink`);
        if (!(await exists(target))) throw new Error(`junction target ${target} is missing after removing ${link}`);
      }
    },
  };
}

/* 跨进程锁：mkdir 原子创建；已存在就等（持锁者可能是 shell 脚本，不写 pid，所以不判活、不回收，owner.txt 说明是谁） */
async function acquireLock(lock, owner, signal) {
  let lastOwner = null;
  for (;;) {
    try {
      await fs.mkdir(lock);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const who = await fs.readFile(path.join(lock, 'owner.txt'), 'utf8').then((t) => t.trim(), (err) => {
        if (err.code === 'ENOENT') return '(owner.txt not written yet)';
        throw err;
      });
      if (who !== lastOwner) { log(`waiting for ${lock} (held by: ${who}); checking every ${LOCK_POLL_MS / 1000} s`); lastOwner = who; }
      await delay(LOCK_POLL_MS, undefined, { signal });
      continue;
    }
    /* 锁目录已是我们的：owner.txt 写不进去就把锁还回去再报错 */
    try { await fs.writeFile(path.join(lock, 'owner.txt'), `${owner}\n`); } catch (e) { await fs.rm(lock, { recursive: true }); throw e; }
    return;
  }
}

/* 一次 side.mjs 子进程；退出码非 0 = 本工具或树的缺陷，整个对照中止 */
function side(args, env, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(HERE, 'side.mjs'), ...args], { env, stdio: ['ignore', 'inherit', 'inherit'], signal });
    child.on('error', reject);
    child.on('exit', (code, sig) => (code === 0 ? resolve() : reject(new Error(`side.mjs ${args.join(' ')} exited with ${code ?? sig}`))));
  });
}

async function main() {
  const opt = options();
  if (opt.help) { process.stdout.write(await fs.readFile(path.join(HERE, 'README.md'), 'utf8')); return EXIT_OK; }
  const { FIXTURES } = await import(pathToFileURL(path.join(HERE, '..', 'bench-e7', 'fixtures.mjs')).href);
  const { homeDir } = await import(pathToFileURL(path.join(HERE, '..', '..', 'src', 'core', 'config.mjs')).href);
  let fixtures; let profiles;
  try {
    fixtures = parseFixtures(opt.fixtures, Object.keys(FIXTURES));
    profiles = resolveProfiles(opt.profile, fixtures);
  } catch (e) { throw new UsageError(e.message); }
  const sourceHome = opt.home ?? homeDir(process.env);
  const repo = opt.repo ?? await git(HERE, 'rev-parse', '--show-toplevel');

  const abort = new AbortController();
  const onSignal = (sig) => abort.abort(new Error(`interrupted by ${sig}`));
  process.once('SIGINT', onSignal); process.once('SIGTERM', onSignal);

  await fs.mkdir(opt.runDir, { recursive: true });
  const trees = {};
  const homes = createHomes(opt.runDir, sourceHome);
  const records = [];
  const firstRound = { base: {}, new: {} };
  const profileResults = [];
  let freeGbAtStart = null;
  const body = async () => {
    for (const s of SIDES) trees[s] = await resolveTree(opt[s], s, repo, opt.runDir);
    for (const s of SIDES) if (trees[s].owned) await addWorktree(repo, trees[s]);
    await homes.setup();
    /* sketch 两边共用一份 */
    const sketches = path.join(opt.runDir, 'sketches');
    for (const f of fixtures) {
      const project = FIXTURES[f.name].fixture ?? f.name;
      const dir = path.join(sketches, f.chip, project, 'main');
      await fs.mkdir(dir, { recursive: true });
      await fs.copyFile(path.join(HERE, '..', 'bench-e7', 'fixtures', project, 'main.ino'), path.join(dir, 'main.ino'));
    }
    const results = path.join(opt.runDir, 'results');
    await fs.mkdir(results, { recursive: true });
    const env = { ...process.env, ITERB_HOME: homes.home };
    const common = (s) => ['--impl', trees[s].dir, '--sketches', sketches, '--builds', path.join(opt.runDir, 'builds', s), '--virtual-ms', String(opt.virtualMs), '--platform', opt.platform];
    const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8'));

    await acquireLock(opt.lock, `iterb bench-esp compare (pid ${process.pid}): base ${trees.base.label} vs new ${trees.new.label}, ${fixtures.length} fixtures x ${opt.rounds} rounds, started ${new Date().toString()}`, abort.signal);
    try {
      freeGbAtStart = os.freemem() / GB;
      if (freeGbAtStart < opt.minFreeGb) throw new Error(`only ${freeGbAtStart.toFixed(2)} GB of physical memory free, below --min-free-gb ${opt.minFreeGb}; refusing to start`);
      log(`lock taken; ${freeGbAtStart.toFixed(2)} GB free`);
      for (const s of SIDES) {
        await homes.activate(s);
        const out = path.join(results, `build-${s}.json`);
        log(`building ${fixtures.length} fixtures in ${s} (${trees[s].label}) ...`);
        await side(['--mode', 'build', '--fixture', fixtures.map((f) => f.id).join(','), '--out', out, ...common(s)], env, abort.signal);
        for (const b of (await readJson(out)).built) log(`  ${s} ${b.fixture}: ${(b.ms / 1000).toFixed(1)} s`);
      }
      for (let round = 1; round <= opt.rounds; round++) {
        const order = round % 2 ? SIDES : [...SIDES].reverse();
        for (const f of fixtures) {
          for (const s of order) {
            await homes.activate(s);
            const out = path.join(results, `run-${s}-${f.chip}-${f.name}-r${round}.json`);
            await side(['--mode', 'run', '--fixture', f.id, '--out', out, ...(round === 1 ? ['--full'] : []), ...common(s)], env, abort.signal);
            const { full, ...rec } = await readJson(out);
            records.push({ side: s, round, ...rec });
            if (round === 1) firstRound[s][f.id] = full ?? null;
            log(`round ${round}/${opt.rounds} ${s} ${f.id}: ${rec.error ? `ERROR ${rec.error.code}: ${rec.error.message}` : `${(rec.wallMs / 1000).toFixed(2)} s wall, ${rec.eventCount} events`}`);
          }
        }
      }
      for (const f of profiles) {
        const entry = { fixture: f.id };
        for (const s of SIDES) {
          await homes.activate(s);
          const out = path.join(results, `profile-${s}-${f.chip}-${f.name}.json`);
          await side(['--mode', 'profile', '--fixture', f.id, '--out', out, ...common(s)], env, abort.signal);
          entry[s] = await readJson(out);
          if (entry[s].error) throw new Error(`profile ${s} ${f.id} failed: ${entry[s].error.code}: ${entry[s].error.message}`);
        }
        profileResults.push(entry);
      }
    } finally {
      try { await homes.deactivate(); } finally {
        await fs.rm(opt.lock, { recursive: true });
        log('lock released');
      }
    }

    const rows = fixtures.map((f) => {
      const of = (s) => ({ runs: records.filter((r) => r.side === s && r.fixture === f.id), full: firstRound[s][f.id] });
      return compareFixture(f.id, of('base'), of('new'), { allow: opt.allow, maxShiftUs: opt.maxShiftUs });
    });
    const meta = {
      base: { label: trees.base.label, spec: trees.base.spec, sha: trees.base.sha }, new: { label: trees.new.label, spec: trees.new.spec, sha: trees.new.sha },
      rounds: opt.rounds, virtualMs: opt.virtualMs, platform: opt.platform, fixtures: fixtures.map((f) => f.id), allow: opt.allow,
      maxShiftUs: Number.isFinite(opt.maxShiftUs) ? opt.maxShiftUs : null, freeGbAtStart: Number(freeGbAtStart.toFixed(2)), host: { cpus: os.cpus()[0]?.model, node: process.version },
    };
    const md = renderMarkdown({ rows, meta, profiles: profileResults });
    await fs.mkdir(path.dirname(opt.out), { recursive: true });
    await fs.writeFile(opt.out, JSON.stringify({ meta, rows, profiles: profileResults, runs: records, firstRound }, null, 1));
    await fs.writeFile(opt.out.replace(/\.json$/i, '') + '.md', md);
    process.stdout.write(md);
    log(`written ${opt.out}`);
    return rows.some((r) => r.failures.length) ? EXIT_DIFF : EXIT_OK;
  };

  let primary = null; let code = EXIT_INCOMPLETE;
  try { code = await body(); } catch (e) { primary = e; }
  /* 清理每一步都做、各自的错误都留下；工作树或 junction 没拆干净就不删运行目录 */
  const cleanupErrors = [];
  const step = async (fn) => { try { await fn(); return true; } catch (e) { cleanupErrors.push(e); return false; } };
  await step(() => homes.deactivate());
  let clean = true;
  for (const s of SIDES) if (trees[s]?.added) clean = (await step(() => git(repo, 'worktree', 'remove', '--force', trees[s].dir))) && clean;
  clean = (await step(() => homes.unlink())) && clean;
  if (!opt.keep && clean) await step(() => fs.rm(opt.runDir, { recursive: true }));
  else log(`kept ${opt.runDir}${clean ? ' (junctions removed)' : ' because cleanup failed; remove junctions under home/ before deleting it'}`);
  if (primary && cleanupErrors.length) throw new AggregateError([primary, ...cleanupErrors], `${primary.message} (and ${cleanupErrors.length} cleanup step(s) failed)`);
  if (primary) throw primary;
  if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'comparison finished but cleanup failed');
  return code;
}

main().then((code) => { process.exitCode = code; }, (e) => {
  if (e instanceof AggregateError) for (const inner of e.errors) log(inner?.stack ?? String(inner));
  if (e instanceof UsageError) { log(`usage: ${e.message}\nsee scripts/bench-esp/README.md`); process.exitCode = EXIT_USAGE; return; }
  log(e?.stack ?? String(e));
  process.exitCode = EXIT_INCOMPLETE;
});
