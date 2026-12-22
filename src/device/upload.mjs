/**
 * [INPUT]: 依赖 build/index 的 build/defaultBuildDir，./upload-verdict 的 withRealExit/statedFailure，core/tool-output 的 toolDetails/withFirstError，arduino/context 的 resolveBoard/ensureReferencedTools，
 *          arduino/platform 的 loadPlatformFiles，build/recipe 的 recipeCommand，./discovery 的端口能力，core/proc。
 * [OUTPUT]: 对外提供 uploadSketch(ctx, {sketch, fqbn, platformVersion?, port?, buildDir?, inputDir?, verify?, virtual?, lockedLibraries?, lockedLibraryArchives?, data?, dataOnly?, signal?}) → {port, tool, command, stdout, stderr, droppedBytes?, data?, virtual?}（stdout / stderr 是烧录工具的完整输出，成功也带；data 另有自己那一次的）、
 *           data：true 或 {dir, filesystem, partition?}，固件之后用同一条上传配方把文件系统镜像写到数据分区偏移；dataOnly 只写镜像。
 *           prepareUpload(ctx, {fqbn, platformVersion, build?}) 预装上传与串口工具（build:true 连同编译配方引用的工具，之后离线可编译；开装前经 log.plan 报下载清单）、touch1200。
 *          --virtual：同一条配方命令烧进本机虚拟芯片（device/virtual），逐字节比对 + avr8js 运行读回的 Flash。
 * [POS]: device 的烧录层；先保证产物新鲜（必要时构建），再按平台 tools.<tool>.* 配方组装上传命令，
 *        1200bps 复位与等待新端口按 upload.use_1200bps_touch / upload.wait_for_upload_port 执行——零芯片专用代码。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { withSignal } from '../core/abort.mjs';
import { fail, EXIT } from '../core/errors.mjs';
import { run } from '../core/proc.mjs';
import { toolDetails, withFirstError } from '../core/tool-output.mjs';
import { ensureReferencedTools, referencedTools, resolveBoard } from '../arduino/context.mjs';
import { loadPlatformFiles, parseFqbn } from '../arduino/platform.mjs';
import { applyHost } from '../arduino/properties.mjs';
import { loadSketch } from '../arduino/sketch.mjs';
import { build, defaultBuildDir } from '../build/index.mjs';
import { dataSpec, dataWriteArgv, makeDataImage, prepareData } from '../build/data.mjs';
import { recipeCommand, runCommand } from '../build/recipe.mjs';
import { ensurePlatform, pendingPlatformArchive, pendingToolArchives } from '../store/install.mjs';
import { listPorts, waitForNewPort } from './discovery.mjs';
import { builtinToolDep, ensureBuiltinTool } from './pluggable.mjs';
import { statedFailure, withRealExit } from './upload-verdict.mjs';
import { compareFlash, startVirtualAvr, VIRTUAL_PROTOCOLS } from './virtual.mjs';
import { runAvr } from '../sim/engines/avr.mjs';

/* 烧录工具会卡在没有回应的板子上，只有它需要时限；编译没有（build/recipe） */
const UPLOAD_TIMEOUT_MS = 15 * 60_000;

/** 以 1200 波特率打开再关闭串口：Arduino 约定的“进入 bootloader”信号。 */
export async function touch1200(port) {
  if (process.platform === 'win32') {
    const ps = `$p=New-Object System.IO.Ports.SerialPort '${port}',1200; $p.DtrEnable=$true; $p.Open(); Start-Sleep -Milliseconds 100; $p.Close()`;
    await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeoutMs: 10_000 });
  } else {
    await run('stty', [process.platform === 'darwin' ? '-f' : '-F', port, '1200'], { timeoutMs: 5_000 });
    const fh = await fs.open(port, fs.constants.O_RDWR | fs.constants.O_NONBLOCK).catch(() => null);
    await fh?.close();
  }
  await new Promise((r) => setTimeout(r, 300));
}

async function pickPort(ctx, fqbn, port) {
  if (port) return port;
  const base = fqbn.split(':').slice(0, 3).join(':');
  const ports = await listPorts(ctx);
  const hits = ports.filter((p) => p.boards.includes(base));
  if (hits.length === 1) return hits[0].address;
  throw fail('PORT_REQUIRED', hits.length ? `several ports match ${base}` : `no connected board identifies as ${base}`, {
    exit: EXIT.USAGE, fix: 'pass --port <address>  (see: iterb ports)', details: { ports },
  });
}

/* 上传工具：upload.tool.serial / upload.tool.default / upload.tool；"vendor:tool" 引用别家平台的工具定义 */
async function toolProps(ctx, board) {
  const p = board.props;
  const name = p.get('upload.tool.serial') || p.get('upload.tool.default') || p.get('upload.tool');
  if (!name) throw fail('UPLOAD_UNSUPPORTED', `${board.fqbn} defines no upload tool`, { exit: EXIT.ENV });
  if (!name.includes(':')) return { name, subtree: p.subtree(`tools.${name}`) };
  const [vendor, tool] = name.split(':');
  const ref = await ensurePlatform(ctx, { vendor, arch: board.id.arch });
  const files = await loadPlatformFiles(ref.dir);
  const sub = new Map();
  for (const [k, v] of applyHost(files.platform)) if (k.startsWith(`tools.${tool}.`)) sub.set(k.slice(`tools.${tool}.`.length), v);
  return { name: tool, subtree: sub };
}

function uploadProps(board, tool, { port, inputDir, project, verbose, verify }) {
  const p = board.props.clone().merge(tool.subtree);
  const param = (k) => p.get(`upload.params.${k}`) ?? '';
  p.set('serial.port', port).set('serial.port.file', path.basename(port))
    .set('upload.port.address', port).set('upload.port.protocol', 'serial')
    .set('build.path', inputDir).set('build.project_name', project)
    .set('upload.verbose', verbose ? param('verbose') : param('quiet'))
    .set('upload.verify', verify ? param('verify') : param('noverify'));  /* 与 Arduino 相同：默认不校验，--verify 才校验 */
  return p;
}

async function artifactsReady(ctx, req) {
  if (req.inputDir) return { dir: path.resolve(req.inputDir), sketch: req.sketch ? await loadSketch(req.sketch) : null };
  const r = await build(ctx, { sketch: req.sketch, fqbn: req.fqbn, buildDir: req.buildDir, platformVersion: req.platformVersion, lockedLibraries: req.lockedLibraries, lockedLibraryArchives: req.lockedLibraryArchives, data: req.data, signal: req.signal });
  return { dir: r.buildDir, sketch: await loadSketch(req.sketch), data: r.data };
}

/* 预编译产物（inputDir）+ data：镜像按 inputDir 里的分区表与板卡数据现做，写进 inputDir/data/ */
async function dataImageFor(ctx, req, board, dir, sketch, project) {
  if (!req.inputDir) return null;
  const spec = dataSpec(req.data, sketch?.dir);
  return makeDataImage(ctx, board, await prepareData(ctx, board, spec), { buildDir: dir, project, signal: req.signal });
}

/* --virtual：真实上传配方 + 真实 avrdude，端口换成本机虚拟芯片；烧完逐字节比对并可在 avr8js 上运行读回的 Flash */
async function virtualTarget(board) {
  const protocol = board.props.resolve('upload.protocol'); const mcu = board.props.resolve('build.mcu');
  const target = await startVirtualAvr({ protocol, mcu });
  if (!target) {
    throw fail('VIRTUAL_UNSUPPORTED', `no virtual target for ${mcu} over "${protocol}"`, {
      exit: EXIT.ENV, details: { protocols: [...VIRTUAL_PROTOCOLS] }, fix: 'virtual upload covers AVR boards using the Arduino STK500v1/v2 bootloaders (Uno, Nano, Mega…)',
    });
  }
  return { ...target, protocol, mcu };
}

async function verifyVirtual(ctx, target, board, dir, project) {
  const hex = path.join(dir, `${project}.hex`);
  const cmp = compareFlash(target.flash, await fs.readFile(hex, 'utf8'));
  const fCpu = parseInt(board.props.resolve('build.f_cpu'), 10) || 16_000_000;
  const tmp = path.join(dir, `${project}.readback.hex`);
  await fs.writeFile(tmp, toHex(target.flash));
  const sim = await runAvr({ hexFile: tmp, mcu: target.mcu, fCpu, durationMs: 300 }).catch((e) => ({ error: e.message }));
  return { ...cmp, writes: target.stats.pages, bytesWritten: target.stats.bytes, readbackRun: sim.error ? { error: sim.error } : { serial: sim.serial, pinChanges: sim.pins.length } };
}

const HEX_HI = new Uint8Array(256);
const HEX_LO = new Uint8Array(256);
const HEX_DIGITS = '0123456789ABCDEF';
for (let i = 0; i < 256; i++) {
  HEX_HI[i] = HEX_DIGITS.charCodeAt(i >> 4);
  HEX_LO[i] = HEX_DIGITS.charCodeAt(i & 0x0f);
}

function toHex(flash) {
  let end = flash.length;
  while (end > 0 && flash[end - 1] === 0xff) end--;
  const dataLines = Math.ceil(end / 16);
  const extLines = end > 0 ? Math.ceil(end / 0x10000) : 0;
  /* 每条扩展线性地址行 16 字节（:02000004XXXXCC\n），每条数据行 12 + len*2 字节，EOF 行 12 字节 */
  const buf = Buffer.allocUnsafe(extLines * 16 + dataLines * 12 + end * 2 + 12);
  let p = 0;
  const putByte = (b) => { buf[p++] = HEX_HI[b]; buf[p++] = HEX_LO[b]; };
  for (let a = 0; a < end; a += 16) {
    if ((a & 0xffff) === 0) {
      const u = a >>> 16;
      const uHi = (u >> 8) & 0xff;
      const uLo = u & 0xff;
      const csum = (0x100 - ((6 + uHi + uLo) & 0xff)) & 0xff;
      buf[p++] = 58; // ':'
      putByte(2); putByte(0); putByte(0); putByte(4); putByte(uHi); putByte(uLo); putByte(csum);
      buf[p++] = 10; // '\n'
    }
    const len = Math.min(16, end - a);
    const aHi = (a >> 8) & 0xff;
    const aLo = a & 0xff;
    let sum = len + aHi + aLo;
    buf[p++] = 58; // ':'
    putByte(len); putByte(aHi); putByte(aLo); putByte(0);
    for (let i = 0; i < len; i++) {
      const b = flash[a + i];
      sum += b;
      putByte(b);
    }
    putByte((0x100 - (sum & 0xff)) & 0xff);
    buf[p++] = 10; // '\n'
  }
  buf.write(':00000001FF\n', p, 'ascii');
  p += 12;
  return buf.toString('ascii', 0, p);
}

const SERIAL_TOOLS = ['serial-discovery', 'serial-monitor'];
const toolId = (t) => `${t.packager}:${t.name}@${t.version}`;

/**
 * 烧录就绪：解析板卡（可钉平台版本），按需安装上传配方引用的工具与 serial-discovery / serial-monitor，
 * 之后离线也能烧录、列端口、看串口。不需要端口与产物。
 * build:true 时再装编译配方（recipe.*，与 build 用的同一组键）引用的工具：不编译，之后离线也能编译。
 * 下载清单（log.plan）：平台未装时先报平台归档（complete:false）；平台就位、工具解析完再报完整清单（complete:true，含刚下好的平台归档）。
 */
export async function prepareUpload(ctx, { fqbn, platformVersion, build = false, signal }) {
  ctx = withSignal(ctx, signal); // 取消贯穿到平台与工具的下载、解包与等锁
  const { vendor, arch } = parseFqbn(fqbn);
  const platformItems = await pendingPlatformArchive(ctx, { vendor, arch, version: platformVersion });
  if (platformItems.length) reportPlan(ctx, platformItems, false);
  const board = await resolveBoard(ctx, fqbn, { buildPath: os.tmpdir(), version: platformVersion });
  const tool = await toolProps(ctx, board);
  const props = uploadProps(board, tool, { port: 'PORT', inputDir: os.tmpdir(), project: 'sketch.ino' });
  const uploadBoard = { ...board, props, tools: [...board.tools] };
  const recipes = build ? board.props.keys().filter((k) => k.startsWith('recipe.')) : [];
  const deps = new Map();
  for (const dep of [
    ...referencedTools(board, recipes).values(),
    ...referencedTools(uploadBoard, ['upload.pattern']).values(),
    ...(await Promise.all(SERIAL_TOOLS.map((name) => builtinToolDep(ctx, name)))),
  ]) deps.set(toolId(dep), dep);
  reportPlan(ctx, [...platformItems, ...(await pendingToolArchives(ctx, [...deps.values()]))], true);
  const [buildTools, tools] = await Promise.all([
    build ? ensureReferencedTools(ctx, board, recipes) : Promise.resolve([]),
    ensureReferencedTools(ctx, uploadBoard, ['upload.pattern']),
    ...SERIAL_TOOLS.map((name) => ensureBuiltinTool(ctx, name)),
  ]);
  return {
    fqbn: board.fqbn, platform: `${board.platform.id}@${board.platform.version}`, uploader: tool.name, tools: tools.map(toolId),
    ...(build ? { buildTools: buildTools.map(toolId) } : {}),
  };
}

/* 调用方自带的 log 可能没有 plan（createContext 接受外部 log）；清单只是提示，缺了不影响安装 */
function reportPlan(ctx, items, complete) {
  ctx.log.plan?.({ items, bytes: items.reduce((sum, item) => sum + item.size, 0), complete });
}

export async function uploadSketch(ctx, req) {
  ctx = withSignal(ctx, req.signal); // 取消贯穿到烧录工具的按需安装
  parseFqbn(req.fqbn);
  if (req.dataOnly && !req.data) throw fail('USAGE', 'dataOnly needs data', { exit: EXIT.USAGE, fix: 'pass data: true or {dir, filesystem} (CLI: --data <dir> --data-only)' });
  if (req.virtual && req.data) throw fail('VIRTUAL_UNSUPPORTED', 'virtual upload has no flash filesystem to write data into', { exit: EXIT.USAGE, fix: 'drop --virtual, or simulate with --data' });
  const ready = await artifactsReady(ctx, req);
  const { dir, sketch } = ready;
  const project = sketch?.mainFile ?? (await fs.readdir(dir)).find((f) => /\.ino\.(hex|bin|elf)$/.test(f))?.replace(/\.(hex|bin|elf)$/, '');
  const board = await resolveBoard(ctx, req.fqbn, { sketch, buildPath: dir ?? defaultBuildDir(ctx.env, sketch.dir, req.fqbn), version: req.platformVersion });
  const data = ready.data ?? (req.data ? await dataImageFor(ctx, req, board, dir, sketch, project) : null);
  const target = req.virtual ? await virtualTarget(board) : null;
  try { return await flashTo(ctx, req, board, dir, project, target, data); } finally { await target?.close(); }
}

/* 数据镜像的烧录命令：同一条平台上传配方（端口、波特率、复位、flash 参数都来自它），擦除选项置空，
 * write 命令里的 “地址 文件” 对换成 数据分区偏移 + 镜像 */
function dataCommand(props, data) {
  const base = recipeCommand(props.clone().set('upload.erase_cmd', ''), 'upload.pattern');
  const argv = dataWriteArgv(base.argv, data.partition.offset, data.image);
  if (!argv) {
    throw fail('DATA_UPLOAD_UNSUPPORTED', 'the upload recipe has no esptool write_flash step to carry the data image', {
      exit: EXIT.ENV, details: { command: base.line }, fix: 'data images are flashed with the ESP32 / ESP8266 serial upload recipe',
    });
  }
  return { key: 'upload.pattern', argv, line: argv.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ') };
}

function uploadError(req, tool, port, details, { exit, fix } = {}) {
  const aborted = req.signal?.aborted;
  return fail(aborted ? 'UPLOAD_ABORTED' : 'UPLOAD_FAILED', aborted ? `${tool.name} could not flash ${port} (aborted)` : withFirstError(`${tool.name} could not flash ${port}`, details), {
    exit, details: { ...details, port, tool: tool.name },
    fix: fix ?? 'check the port and board type, close other serial monitors, press reset (ESP: hold BOOT) and retry',
  });
}

/* 返回工具的完整输出：成功的那次也可能写着“芯片认不出、没有核对”，由调用方决定怎么说 */
async function runUpload(ctx, req, cmd, tool, port, what) {
  ctx.log.step(`upload ${what} → ${port} (${tool.name})`);
  let r;
  try { r = await runCommand(withRealExit(cmd), { log: ctx.log, label: `upload (${tool.name})`, stream: !ctx.quiet, signal: req.signal, timeoutMs: UPLOAD_TIMEOUT_MS }); }
  catch (e) { throw uploadError(req, tool, port, e.details, e); }
  const stated = statedFailure(tool.name, r);
  if (stated) throw uploadError(req, tool, port, { ...toolDetails(cmd.line, r), firstError: stated });
  return { stdout: r.stdout, stderr: r.stderr, ...(r.droppedBytes ? { droppedBytes: r.droppedBytes } : {}) };
}

async function flashTo(ctx, req, board, dir, project, target, data) {
  let port = target ? target.port : await pickPort(ctx, req.fqbn, req.port);
  const tool = await toolProps(ctx, board);
  if (!target && board.props.get('upload.use_1200bps_touch') === 'true') {
    const before = (await listPorts(ctx).catch(() => [])).map((p) => p.address);
    ctx.log.step(`reset ${port} (1200 bps touch)`);
    await touch1200(port);
    if (board.props.get('upload.wait_for_upload_port') === 'true') port = await waitForNewPort(ctx, before, port);
  }
  const props = uploadProps(board, tool, { port, inputDir: dir, project, verbose: ctx.verbose, verify: req.verify });
  await ensureReferencedTools(ctx, { ...board, props }, ['upload.pattern']);
  const cmd = recipeCommand(props, 'upload.pattern');
  const dcmd = data ? dataCommand(props, data) : null;
  /* 先固件后数据：固件配方可能带“整片擦除”，数据写入不擦除、只覆盖分区 */
  const firmwareOut = req.dataOnly ? null : await runUpload(ctx, req, cmd, tool, port, project);
  const imageOut = dcmd && await runUpload(ctx, req, dcmd, tool, port, `${data.filesystem} image (${data.files} file(s))`);
  const done = { port, tool: tool.name, command: req.dataOnly ? dcmd.line : cmd.line, ...(firmwareOut ?? imageOut), ...(data ? { data: { ...data, command: dcmd.line, ...imageOut } } : {}) };
  if (!target) return done;
  return { ...done, virtual: { protocol: target.protocol, mcu: target.mcu, ...(await verifyVirtual(ctx, target, board, dir, project)) } };
}
