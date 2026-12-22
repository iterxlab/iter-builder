/**
 * [INPUT]: 依赖 core/errors、core/tool-output 与 runtime-info；store/*、arduino/*、build/*、device/*、sim/* 与 doctor 全部按首次调用懒加载（异步操作用动态 import()，同步只读接口用 createRequire(import.meta.url) 保持同步签名）。
 * [OUTPUT]: 对外提供 update、search、install、list、remove、boards、commonBoards、build（接受短名或 FQBN）、upload、dev（保存即编译/烧录/仿真的循环）、prepare（预装烧录与串口工具，离线可烧）、debug（真板调试：OpenOCD + gdb，--info 同 arduino-cli debug -I）、ports、monitor、prepareSimulation（构建一次得到仿真产物；可采用构建身份相同的设备构建）、simulationBuildPlan（仿真构建是否就是设备构建，不构建）、simulate（可带 artifact 只运行）、simDevices、simDescriptors（内置描述文件的副本）、simDriverBypasses（链接审计里绕开替身的驱动表，含能归到的 Arduino 库名）、simCapabilities（按 FQBN 查仿真能力，不编译不运行）、lib、doctor、gc、newSketch、mirror。
 * [POS]: src 的能力门面；CLI 与 Node API（index.mjs）共用；runtimeInfo() 和 simPinObservations() 无参数，其余操作按需接收 ctx，返回纯数据；不碰宿主进程（Ctrl+C、stdin/stdout 归调用方）。
 *        所有接收 ctx 的操作都经 hosted()：ctx 带 hostPaths（Windows 非 ASCII ITERB_HOME 换成了 ASCII 执行目录，见 context）时，
 *        请求里的宿主路径换成执行路径，结果与错误里的执行路径还原成宿主路径；宿主只见自己给的 ITERB_HOME。
 *        外部工具的失败也在 hosted() 落盘一次：完整输出写进 <ITERB_HOME>/logs，路径在 details.logPath（core/tool-output）。
 *        非仿真路径绝不提前解析 ~295ms 的 sim/devices 模块树。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { createRequire } from 'node:module';
import { EXIT, IterError } from './core/errors.mjs';
import { saveToolOutput } from './core/tool-output.mjs';
export { runtimeInfo } from './runtime-info.mjs';

const req = createRequire(import.meta.url);
const lazy = (specifier) => {
  let promise;
  return () => (promise ??= import(specifier));
};

const loadPlatform = lazy('./arduino/platform.mjs');
const loadCmake = lazy('./build/cmake/index.mjs');
const loadBuild = lazy('./build/index.mjs');
const loadDiscovery = lazy('./device/discovery.mjs');
const loadMonitor = lazy('./device/monitor.mjs');
const loadUpload = lazy('./device/upload.mjs');
const loadDev = lazy('./device/dev.mjs');
const loadDebug = lazy('./device/debug.mjs');
const loadLibraries = lazy('./store/libraries.mjs');
const loadGc = lazy('./store/gc.mjs');
const loadDownload = lazy('./store/download.mjs');
const loadSketch = lazy('./arduino/sketch.mjs');
const loadInstall = lazy('./store/install.mjs');
const loadIndexes = lazy('./store/indexes.mjs');
const loadDoctor = lazy('./doctor.mjs');
const loadSim = lazy('./sim/index.mjs');

/* 宿主边界的路径映射。op 在同一拍同步调用（simulate 的 control.send 要在调用当拍可用），没有映射时原样调用 */
const hosted = (op) => async (ctx, ...args) => {
  const paths = ctx?.hostPaths;
  try {
    return paths ? paths.toHost(await op(ctx, ...args.map(paths.toExec))) : await op(ctx, ...args);
  } catch (e) {
    throw await saveToolOutput(paths ? { ITERB_HOME: paths.logical } : ctx?.env, paths ? paths.hostError(e) : e);
  }
};

/** "vendor:arch[@version]" 或完整 FQBN → {vendor, arch, version}。 */
function platformRef(ref) {
  const [id, version] = String(ref).split('@');
  const [vendor, arch] = id.split(':');
  if (!vendor || !arch) throw new IterError('USAGE', `expected vendor:arch[@version], got "${ref}"`, { exit: EXIT.USAGE });
  return { vendor, arch, version };
}

export const update = hosted(async (ctx) => (await loadIndexes()).updateIndexes(ctx));
export const search = hosted(async (ctx, q) => {
  const { loadCatalog, searchBoards } = await loadIndexes();
  return searchBoards(await loadCatalog(ctx), q);
});
export const install = hosted(async (ctx, ref) => {
  const { ensurePlatform } = await loadInstall();
  const p = await ensurePlatform(ctx, platformRef(ref));
  return { id: p.id, version: p.version, dir: p.dir };
});
export const list = hosted(async (ctx) => (await loadInstall()).listInstalledPlatforms(ctx));
export const remove = hosted(async (ctx, ref) => {
  const r = platformRef(ref);
  const { removePlatform } = await loadInstall();
  return { removed: (await removePlatform(ctx, r)).map((v) => `${r.vendor}:${r.arch}@${v}`) };
});

/** 常用板卡清单（短名、FQBN、平台约定）。 */
export function commonBoards(q = '') {
  const { COMMON_BOARDS } = req('./arduino/platform.mjs');
  const needle = q.toLowerCase();
  return Object.entries(COMMON_BOARDS).filter(([k, v]) => !k.startsWith('_') && `${k} ${v.name} ${v.fqbn}`.toLowerCase().includes(needle))
    .map(([alias, v]) => ({ alias, fqbn: v.fqbn, name: v.name, note: v.note }));
}

/** 已安装平台（每个只取最高版本）的全部板卡，按文本过滤。 */
export const boards = hosted(async (ctx, q = '') => {
  const [{ listInstalledPlatforms }, { listPlatformBoards }] = await Promise.all([loadInstall(), loadPlatform()]);
  const seen = new Set();
  const unique = [];
  for (const p of await listInstalledPlatforms(ctx)) {
    if (seen.has(p.id)) continue;
    seen.add(p.id);
    unique.push(p);
  }
  const loaded = await Promise.all(unique.map(async (p) => ({ p, list: await listPlatformBoards(p.id, p.dir).catch(() => null) })));
  const out = []; const needle = q.toLowerCase();
  for (const { p, list } of loaded) {
    if (!list) continue;
    for (const b of list) {
      if (!needle || `${b.fqbn} ${b.name}`.toLowerCase().includes(needle)) out.push({ ...b, platformVersion: p.version });
    }
  }
  return out;
});

/* 短名在门面层统一展开：下游只见 FQBN */
async function withFqbn(reqObj) {
  if (!reqObj.fqbn) throw new IterError('USAGE', 'missing --board <name|fqbn>', { exit: EXIT.USAGE, fix: 'iterb boards --common  (e.g. -b uno, -b esp32-s3, -b pico)' });
  const { expandBoard } = await loadPlatform();
  return { ...reqObj, fqbn: expandBoard(reqObj.fqbn) };
}
/* CMake 工程（CubeMX 等）的芯片和配方都由工程自己决定：不要板卡，给了就明说，不静默忽略 */
async function isCmake(reqObj) {
  const { isCmakeProject } = await loadCmake();
  if (!(await isCmakeProject(reqObj.sketch ?? '.'))) return false;
  if (reqObj.fqbn) throw new IterError('USAGE', `${reqObj.sketch ?? '.'} is a CMake project: its CMakeLists.txt decides the target, so -b does not apply`, { exit: EXIT.USAGE, fix: 'drop -b; iterb sim reads the chip from the .ioc file, or use --chip' });
  return true;
}
export const build = hosted(async (ctx, reqObj) => {
  if (await isCmake(reqObj)) return (await loadCmake()).buildCmake(ctx, { ...reqObj, sketch: reqObj.sketch ?? '.' });
  const [{ build: runBuild }, expanded] = await Promise.all([loadBuild(), withFqbn(reqObj)]);
  return runBuild(ctx, expanded);
});
export const upload = hosted(async (ctx, reqObj) => {
  const [{ uploadSketch }, expanded] = await Promise.all([loadUpload(), withFqbn(reqObj)]);
  return uploadSketch(ctx, expanded);
});
export const prepare = hosted(async (ctx, reqObj) => {
  const [{ prepareUpload }, expanded] = await Promise.all([loadUpload(), withFqbn(reqObj)]);
  return prepareUpload(ctx, expanded);
});
export const dev = hosted(async (ctx, reqObj) => {
  const [{ devLoop }, expanded] = await Promise.all([loadDev(), withFqbn(reqObj)]);
  return devLoop(ctx, expanded);
});
export const debug = hosted(async (ctx, reqObj) => {
  const [{ debugInfo, debugSession }, expanded] = await Promise.all([loadDebug(), withFqbn(reqObj)]);
  return reqObj.info ? debugInfo(ctx, expanded) : debugSession(ctx, expanded);
});
export const ports = hosted(async (ctx) => (await loadDiscovery()).listPorts(ctx));
export const monitor = hosted(async (ctx, reqObj) => (await loadMonitor()).openMonitor(ctx, reqObj));

/** 同 sim/index.mjs acceptEarlyStimuli：必须在 simulate 调用当拍同步挂好 control.send，早到的实时刺激不丢。 */
function acceptEarlyStimuliSync(control) {
  if (control && !control.send) control.send = (raw) => { (control.early ??= []).push(raw); };
}

/* control.send 在调用的同一拍就可用（判断工程类型之前），早到的实时刺激不会丢 */
export const simulate = hosted(async (ctx, reqObj) => {
  acceptEarlyStimuliSync(reqObj.control);
  const sim = await loadSim();
  /* 带仿真产物的运行：板卡与 sketch 都来自产物，不必再给 -b */
  if (reqObj.artifact) return sim.simulate(ctx, await withFqbn({ ...reqObj, fqbn: reqObj.fqbn ?? reqObj.artifact.requestedFqbn }));
  return (await isCmake(reqObj)) ? sim.simulateCmake(ctx, { ...reqObj, sketch: reqObj.sketch ?? '.' }) : sim.simulate(ctx, await withFqbn(reqObj));
});
/* 构建与运行分开：构建一次得到仿真产物，之后 simulate({artifact, circuit, duration, ...}) 只运行（见 sim/index.mjs prepareSimulation） */
export const prepareSimulation = hosted(async (ctx, reqObj) => {
  const [{ prepareSimulation: prepareSim }, expanded] = await Promise.all([loadSim(), withFqbn(reqObj)]);
  return prepareSim(ctx, expanded);
});
/* 不构建：仿真构建是否就是设备构建（是则宿主可把设备构建结果交给 prepareSimulation({deviceBuild}) 采用） */
export const simulationBuildPlan = hosted(async (ctx, reqObj) => {
  const [{ simulationBuildPlan: planSimBuild }, expanded] = await Promise.all([loadSim(), withFqbn(reqObj)]);
  return planSimBuild(ctx, expanded);
});

export const simDevices = (options) => req('./sim/devices/index.mjs').describeDevices(options);
export const simPinObservations = () => structuredClone(req('./sim/world/pins.mjs').PIN_OBSERVATIONS);
/* 内置描述文件（type → 纯数据副本）：宿主可以照着写自己的描述文件，改过后以 i2c-sensor 内联进电路 */
export const simDescriptors = () => structuredClone(req('./sim/devices/described/index.mjs').DESCRIPTORS);
/** ESP32 族链接审计里绕开替身的驱动（纯数据，§19.1）；不需要板卡、不读 ELF */
export const simDriverBypasses = () => req('./sim/esp/link-audit.mjs').driverBypasses();
export const simCapabilities = hosted(async (ctx, reqObj) => {
  const [{ simCapabilities: simCaps }, expanded] = await Promise.all([loadSim(), withFqbn(reqObj)]);
  return simCaps(ctx, expanded);
});

export const lib = hosted(async (ctx, args, opts) => (await loadLibraries()).libraryCommand(ctx, args, opts));
export const doctor = hosted(async (ctx) => (await loadDoctor()).runDoctor(ctx));
export const gc = hosted(async (ctx, opts) => (await loadGc()).collectGarbage(ctx, opts));
export const newSketch = hosted(async (ctx, dir) => (await loadSketch()).createSketch(dir));
export const mirror = hosted(async (ctx, [action, dir]) => {
  if (action !== 'export' || !dir) throw new IterError('USAGE', 'usage: iterb mirror export <dir>', { exit: EXIT.USAGE });
  return (await loadDownload()).exportMirror(ctx.env, dir);
});
