/**
 * [INPUT]: 依赖 store/*、arduino/*、build/*、device/*、sim/* 与 runtime-info。
 * [OUTPUT]: 对外提供 update、search、install、list、remove、boards、commonBoards、build（接受短名或 FQBN）、upload、dev（保存即编译/烧录/仿真的循环）、prepare（预装烧录与串口工具，离线可烧）、debug（真板调试：OpenOCD + gdb，--info 同 arduino-cli debug -I）、ports、monitor、prepareSimulation（构建一次得到仿真产物；可采用构建身份相同的设备构建）、simulationBuildPlan（仿真构建是否就是设备构建，不构建）、simulate（可带 artifact 只运行）、simDevices、simDescriptors（内置描述文件的副本）、simDriverBypasses（链接审计里绕开替身的驱动表，含能归到的 Arduino 库名）、simCapabilities（按 FQBN 查仿真能力，不编译不运行）、lib、doctor、gc、newSketch、mirror。
 * [POS]: src 的能力门面；CLI 与 Node API（index.mjs）共用；runtimeInfo() 和 simPinObservations() 无参数，其余操作按需接收 ctx，返回纯数据；不碰宿主进程（Ctrl+C、stdin/stdout 归调用方）。
 *        所有接收 ctx 的操作都经 hosted()：ctx 带 hostPaths（Windows 非 ASCII ITERB_HOME 换成了 ASCII 执行目录，见 context）时，
 *        请求里的宿主路径换成执行路径，结果与错误里的执行路径还原成宿主路径；宿主只见自己给的 ITERB_HOME。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { buildCmake, isCmakeProject } from './build/cmake/index.mjs';
import { build as runBuild } from './build/index.mjs';
import { EXIT, IterError } from './core/errors.mjs';
import { COMMON_BOARDS, expandBoard, listBoards, loadPlatformFiles } from './arduino/platform.mjs';
import { listPorts } from './device/discovery.mjs';
import { openMonitor } from './device/monitor.mjs';
import { prepareUpload, uploadSketch } from './device/upload.mjs';
import { devLoop } from './device/dev.mjs';
import { debugInfo, debugSession } from './device/debug.mjs';
import { libraryCommand } from './store/libraries.mjs';
import { collectGarbage } from './store/gc.mjs';
import { exportMirror } from './store/download.mjs';
import { createSketch } from './arduino/sketch.mjs';
import { ensurePlatform, listInstalledPlatforms, removePlatform } from './store/install.mjs';
import { loadCatalog, searchBoards, updateIndexes } from './store/indexes.mjs';
import { runDoctor } from './doctor.mjs';
import { acceptEarlyStimuli, prepareSimulation as prepareSim, simCapabilities as simCaps, simulate as runSim, simulateCmake, simulationBuildPlan as planSimBuild } from './sim/index.mjs';
import { DESCRIPTORS } from './sim/devices/described/index.mjs';
import { describeDevices } from './sim/devices/index.mjs';
import { driverBypasses } from './sim/esp/link-audit.mjs';
import { PIN_OBSERVATIONS } from './sim/world/pins.mjs';
export { runtimeInfo } from './runtime-info.mjs';

/* 宿主边界的路径映射。op 在同一拍同步调用（simulate 的 control.send 要在调用当拍可用），没有映射时原样调用 */
const hosted = (op) => async (ctx, ...args) => {
  const paths = ctx?.hostPaths;
  if (!paths) return op(ctx, ...args);
  try { return paths.toHost(await op(ctx, ...args.map(paths.toExec))); } catch (e) { throw paths.hostError(e); }
};

/** "vendor:arch[@version]" 或完整 FQBN → {vendor, arch, version}。 */
function platformRef(ref) {
  const [id, version] = String(ref).split('@');
  const [vendor, arch] = id.split(':');
  if (!vendor || !arch) throw new IterError('USAGE', `expected vendor:arch[@version], got "${ref}"`, { exit: EXIT.USAGE });
  return { vendor, arch, version };
}

export const update = hosted((ctx) => updateIndexes(ctx));
export const search = hosted(async (ctx, q) => searchBoards(await loadCatalog(ctx), q));
export const install = hosted(async (ctx, ref) => {
  const p = await ensurePlatform(ctx, platformRef(ref));
  return { id: p.id, version: p.version, dir: p.dir };
});
export const list = hosted((ctx) => listInstalledPlatforms(ctx));
export const remove = hosted(async (ctx, ref) => {
  const r = platformRef(ref);
  return { removed: (await removePlatform(ctx, r)).map((v) => `${r.vendor}:${r.arch}@${v}`) };
});

/** 常用板卡清单（短名、FQBN、平台约定）。 */
export function commonBoards(q = '') {
  const needle = q.toLowerCase();
  return Object.entries(COMMON_BOARDS).filter(([k, v]) => !k.startsWith('_') && `${k} ${v.name} ${v.fqbn}`.toLowerCase().includes(needle))
    .map(([alias, v]) => ({ alias, fqbn: v.fqbn, name: v.name, note: v.note }));
}

/** 已安装平台（每个只取最高版本）的全部板卡，按文本过滤。 */
export const boards = hosted(async (ctx, q = '') => {
  const seen = new Set(); const out = []; const needle = q.toLowerCase();
  for (const p of await listInstalledPlatforms(ctx)) {
    if (seen.has(p.id)) continue;
    seen.add(p.id);
    const files = await loadPlatformFiles(p.dir).catch(() => null);
    if (!files) continue;
    for (const b of listBoards(p.id, files.boards)) {
      if (!needle || `${b.fqbn} ${b.name}`.toLowerCase().includes(needle)) out.push({ ...b, platformVersion: p.version });
    }
  }
  return out;
});

/* 短名在门面层统一展开：下游只见 FQBN */
const withFqbn = (req) => {
  if (!req.fqbn) throw new IterError('USAGE', 'missing --board <name|fqbn>', { exit: EXIT.USAGE, fix: 'iterb boards --common  (e.g. -b uno, -b esp32-s3, -b pico)' });
  return { ...req, fqbn: expandBoard(req.fqbn) };
};
/* CMake 工程（CubeMX 等）的芯片和配方都由工程自己决定：不要板卡，给了就明说，不静默忽略 */
async function isCmake(req) {
  if (!(await isCmakeProject(req.sketch ?? '.'))) return false;
  if (req.fqbn) throw new IterError('USAGE', `${req.sketch ?? '.'} is a CMake project: its CMakeLists.txt decides the target, so -b does not apply`, { exit: EXIT.USAGE, fix: 'drop -b; iterb sim reads the chip from the .ioc file, or use --chip' });
  return true;
}
export const build = hosted(async (ctx, req) => ((await isCmake(req)) ? buildCmake(ctx, { ...req, sketch: req.sketch ?? '.' }) : runBuild(ctx, withFqbn(req))));
export const upload = hosted((ctx, req) => uploadSketch(ctx, withFqbn(req)));
export const prepare = hosted((ctx, req) => prepareUpload(ctx, withFqbn(req)));
export const dev = hosted((ctx, req) => devLoop(ctx, withFqbn(req)));
export const debug = hosted((ctx, req) => (req.info ? debugInfo(ctx, withFqbn(req)) : debugSession(ctx, withFqbn(req))));
export const ports = hosted((ctx) => listPorts(ctx));
export const monitor = hosted((ctx, req) => openMonitor(ctx, req));
/* control.send 在调用的同一拍就可用（判断工程类型之前），早到的实时刺激不会丢 */
export const simulate = hosted(async (ctx, req) => {
  acceptEarlyStimuli(req.control);
  /* 带仿真产物的运行：板卡与 sketch 都来自产物，不必再给 -b */
  if (req.artifact) return runSim(ctx, withFqbn({ ...req, fqbn: req.fqbn ?? req.artifact.requestedFqbn }));
  return (await isCmake(req)) ? simulateCmake(ctx, { ...req, sketch: req.sketch ?? '.' }) : runSim(ctx, withFqbn(req));
});
/* 构建与运行分开：构建一次得到仿真产物，之后 simulate({artifact, circuit, duration, ...}) 只运行（见 sim/index.mjs prepareSimulation） */
export const prepareSimulation = hosted((ctx, req) => prepareSim(ctx, withFqbn(req)));
/* 不构建：仿真构建是否就是设备构建（是则宿主可把设备构建结果交给 prepareSimulation({deviceBuild}) 采用） */
export const simulationBuildPlan = hosted((ctx, req) => planSimBuild(ctx, withFqbn(req)));

export const simDevices = (options) => describeDevices(options);
export const simPinObservations = () => structuredClone(PIN_OBSERVATIONS);
/* 内置描述文件（type → 纯数据副本）：宿主可以照着写自己的描述文件，改过后以 i2c-sensor 内联进电路 */
export const simDescriptors = () => structuredClone(DESCRIPTORS);
/** ESP32 族链接审计里绕开替身的驱动（纯数据，§19.1）；不需要板卡、不读 ELF */
export const simDriverBypasses = () => driverBypasses();
export const simCapabilities = hosted((ctx, req) => simCaps(ctx, withFqbn(req)));

export const lib = hosted((ctx, args) => libraryCommand(ctx, args));
export const doctor = hosted((ctx) => runDoctor(ctx));
export const gc = hosted((ctx, opts) => collectGarbage(ctx, opts));
export const newSketch = hosted((ctx, dir) => createSketch(dir));
export const mirror = hosted((ctx, [action, dir]) => {
  if (action !== 'export' || !dir) throw new IterError('USAGE', 'usage: iterb mirror export <dir>', { exit: EXIT.USAGE });
  return exportMirror(ctx.env, dir);
});
