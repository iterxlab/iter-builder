/**
 * [INPUT]: 依赖 core/errors、device/monitor 的 parseDuration，../devices/index 的 DEVICE_TYPES，./checks 的 OPERATOR_NAMES/WINDOW_MODES，./media 的 mediaRootsOf/mediaFile，node:fs。
 * [OUTPUT]: 对外提供 loadCircuit(fileOrObject, {mediaRoots?}) → {devices, stimuli, expect, probes, observe, stopOnFailure, media}、normalizeStimulus(raw, devices, media?)；
 *           动作刺激带 files（设备定义 files 声明的文件参数，按 media 根目录解析后读出的字节，没给根目录即失败）。
 *           expect 与 probes 的目标是设备（device）、MCU 引脚（pin）或屏上文字（text：'*' 或设备 id），时机规范化为三种形态：kind 'end'（结束时）、'at'（us）、'window'（fromUs/toUs/everyUs，断言另有 mode）；
 *           observe 是要发 pin 事件的引脚列表或 'all'。
 * [POS]: sim/world 的电路数据合同；只校验并规范化数据，非法电路（含逐参数规格、设备定义的 checkParams 跨参数约束、非法时间窗组合、没有算子的断言、带算子的探针、device、pin、text 不是恰好给一个、动作参数不合设备的 validate 校验）在固件启动前就失败，后续层不再做防御判断。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import { fail, EXIT } from '../../core/errors.mjs';
import { parseDuration } from '../../device/monitor.mjs';
import { DEVICE_TYPES, deviceSetParams } from '../devices/index.mjs';
import { JSON_TYPE, SET_ENVELOPE } from '../devices/define.mjs';
import { OPERATOR_NAMES, WINDOW_MODES, changesIssue, runsIssue } from './checks.mjs';
import { mediaFile, mediaRootsOf } from './media.mjs';

const invalid = (message, fix) => fail('SIM_CIRCUIT_INVALID', message, { exit: EXIT.USAGE, fix });

function normalizeParam(id, key, spec, raw) {
  if (raw === undefined) {
    if (spec.required) throw invalid(`device "${id}": parameter "${key}" is required`);
    return spec.default;
  }
  const value = spec.parse ? spec.parse(raw) : raw;
  if (spec.check && !spec.check(value)) throw invalid(`device "${id}": parameter "${key}" = ${JSON.stringify(raw)} is invalid (${spec.hint})`);
  return value;
}

const DEF_META = new WeakMap();
function defMeta(def) {
  let m = DEF_META.get(def);
  if (m) return m;
  const paramEntries = Object.entries(def.params ?? {});
  const knownFields = new Set(['id', 'type', 'pins', 'power', 'gatedBy']);
  for (let i = 0; i < paramEntries.length; i++) knownFields.add(paramEntries[i][0]);
  const allowedPins = new Set(def.pins);
  if (def.optionalPins) for (let i = 0; i < def.optionalPins.length; i++) allowedPins.add(def.optionalPins[i]);
  const hasRangeBy = paramEntries.some(([, spec]) => Boolean(spec.rangeBy));
  m = { paramEntries, knownFields, allowedPins, hasRangeBy };
  DEF_META.set(def, m);
  return m;
}

function normalizePins(id, def, allowedPins, raw = {}) {
  const req = def.pins;
  for (let i = 0; i < req.length; i++) if (raw[req[i]] === undefined) throw invalid(`device "${id}" (${def.type}): pin "${req[i]}" is not wired`);
  for (const key in raw) if (Object.hasOwn(raw, key) && !allowedPins.has(key)) throw invalid(`device "${id}" (${def.type}): unknown pin "${key}"`, `pins: ${[...allowedPins].join(', ')}`);
  return raw;
}

function normalizeDevice(raw, seen) {
  const def = DEVICE_TYPES.get(raw?.type);
  if (!def) throw invalid(`unknown device type ${JSON.stringify(raw?.type)}`, 'iterb sim-devices lists every type');
  const id = String(raw.id ?? '');
  if (!id || seen.has(id)) throw invalid(`device id ${JSON.stringify(raw.id)} is missing or duplicated`);
  seen.add(id);
  const { paramEntries, knownFields, allowedPins, hasRangeBy } = defMeta(def);
  const params = {};
  for (let i = 0; i < paramEntries.length; i++) {
    const [key, spec] = paramEntries[i];
    params[key] = normalizeParam(id, key, spec, raw[key]);
  }
  const gatedBy = raw.gatedBy;
  if (gatedBy !== undefined && (!Array.isArray(gatedBy) || !gatedBy.length || gatedBy.some((gate) => typeof gate !== 'string' || !gate) || new Set(gatedBy).size !== gatedBy.length))
    throw invalid(`device "${id}": gatedBy must be a nonempty list of distinct bus-gate ids`);
  if (gatedBy && (def.type === 'i2c-monitor' || !def.needs.some((cap) => cap === 'i2c' || cap === 'spi')))
    throw invalid(`device "${id}": gatedBy requires an I2C or SPI device endpoint`);
  for (const key in raw) if (Object.hasOwn(raw, key) && !knownFields.has(key)) throw invalid(`device "${id}" (${def.type}): unknown field "${key}"`);
  if (hasRangeBy) {
    for (let i = 0; i < paramEntries.length; i++) {
      const [key, spec] = paramEntries[i];
      const range = rangeFor(spec, params);
      /* null = 按型号取值（orModel），由设备自己给出量程内的值 */
      if (range && params[key] !== null && outside(params[key], range)) throw invalid(`device "${id}": parameter "${key}" = ${JSON.stringify(params[key])} is outside ${range.min}..${range.max} for the configured device`);
    }
  }
  const conflict = def.checkParams?.(params);
  if (conflict) throw invalid(`device "${id}" (${def.type}): ${conflict}`);
  return { id, type: def.type, def, params, pins: normalizePins(id, def, allowedPins, raw.pins), external: raw.power === 'external', ...(gatedBy ? { gatedBy } : {}) };
}

/* 时间：数字按毫秒，字符串按 parseDuration（"1.5s"、"200ms"）；负数、NaN 与其他类型不是时间 */
function atUs(value, what) {
  if (typeof value === 'string') return parseDuration(value, 0) * 1000;
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value * 1000;
  throw invalid(`${what} = ${JSON.stringify(value)} is not a time`, 'milliseconds as a number >= 0, or a duration string such as "1.5s" or "200ms"');
}

const HEX_LITERAL = /^(?:0x)?[0-9a-f]+$/i;
const rangeFor = (spec, params) => spec.rangeBy?.values[params[spec.rangeBy.param]];
const outside = (value, range) => value < range.min || value > range.max;

function normalizeSet(raw, device, reject) {
  const specs = deviceSetParams(device.def, device.params);
  const args = { ...raw };
  for (const key of Object.keys(raw)) {
    if (!SET_ENVELOPE.has(key) && !Object.hasOwn(specs, key)) throw reject(`unknown set parameter "${key}"`);
  }
  for (const [name, spec] of Object.entries(specs)) {
    let value = raw[name];
    if (value === undefined) {
      if (spec.required) throw reject(`"${name}" is required`);
      continue;
    }
    const needs = spec.requires?.filter((key) => raw[key] === undefined);
    if (needs?.length) throw reject(`"${name}" requires ${needs.join(', ')} in the same set action`);
    if (spec.nullable && value === null) continue;
    if (spec.encoding === 'hex' && typeof value === 'string') {
      if (!HEX_LITERAL.test(value.trim())) throw reject(`"${name}" must be a hexadecimal integer literal`);
      value = args[name] = Number.parseInt(value.trim(), 16);
    }
    if (typeof value !== JSON_TYPE[spec.type]) throw reject(`"${name}" must be ${spec.type}`);
    if (!spec.check(value)) {
      throw reject(spec.type === 'number' && outside(value, spec)
        ? `${name} = ${JSON.stringify(value)} is outside ${spec.min}..${spec.max}${spec.unit ? ` ${spec.unit}` : ''}`
        : `${name} = ${JSON.stringify(value)} is invalid (${spec.hint})`);
    }
    const range = rangeFor(spec, device.params);
    if (range && outside(value, range)) throw reject(`"${name}" is outside ${range.min}..${range.max} for the configured device`);
    const max = spec.maxFrom ? device.params[spec.maxFrom.param] + spec.maxFrom.offset
      : spec.maxBy ? spec.maxBy.values[device.params[spec.maxBy.param]] : undefined;
    if (max !== undefined && value > max) throw reject(`"${name}" is greater than ${max} for the configured device`);
  }
  return args;
}

/* 刺激三种形态：电源、控制台、设备动作；统一成 {us, op, ...}，世界层按 op 查表 */
export function normalizeStimulus(raw, devices, media = null, byId = null) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid('a stimulus must be an object');
  let kind = null; let count = 0;
  if (raw.console !== undefined) { kind = 'console'; count++; }
  if (raw.power !== undefined) { kind = 'power'; count++; }
  if (raw.action !== undefined) { kind = 'action'; count++; }
  if (count !== 1) throw invalid('a stimulus must specify exactly one of console, power or action');
  const us = raw.at === undefined ? 0 : atUs(raw.at, 'stimulus "at"');
  if (kind !== 'action') {
    if (kind === 'console') {
      for (const key in raw) if (Object.hasOwn(raw, key) && key !== 'at' && key !== 'console') throw invalid(`unknown "${key}" in a console stimulus`);
      return { us, op: 'console', data: String(raw.console) };
    }
    for (const key in raw) if (Object.hasOwn(raw, key) && key !== 'at' && key !== 'device' && key !== 'power') throw invalid(`unknown "${key}" in a power stimulus`);
    if (raw.device === undefined) return { us, op: 'power', on: Boolean(raw.power) };
  }
  const device = byId ? byId.get(raw.device) : devices.find((d) => d.id === raw.device);
  if (!device) throw invalid(`stimulus refers to unknown device ${JSON.stringify(raw.device)}`);
  if (kind === 'power') return { us, op: 'device-power', device: device.id, on: Boolean(raw.power) };
  if (!device.def.actions?.includes(raw.action)) throw invalid(`device "${device.id}" (${device.type}) has no action ${JSON.stringify(raw.action)}`, `actions: ${(device.def.actions ?? []).join(', ') || 'none'}`);
  /* 每个 set 以外的动作都声明参数校验（返回问题描述或 null，可参考该设备已规范化的参数与接线，如 i2c-sensor 的描述文件、编码器的 sw 脚）：坏参数在调度前失败，不在仿真途中抛错 */
  const reject = (problem) => invalid(`device "${device.id}" (${device.type}) action "${raw.action}": ${problem}`);
  const args = raw.action === 'set' ? normalizeSet(raw, device, reject) : raw;
  const problem = device.def.validate?.[raw.action]?.(args, device.params, device.pins);
  if (problem) throw reject(problem);
  /* 引用宿主文件的参数（设备定义 files: {动作: [参数名]}）只能读 media 根目录之内的文件：调度前解析真实路径并读出，动作只拿到字节 */
  const files = {};
  const fileKeys = device.def.files?.[raw.action];
  if (fileKeys) {
    for (let i = 0; i < fileKeys.length; i++) {
      const key = fileKeys[i];
      if (args[key] === undefined) continue;
      const found = mediaFile(args[key], media);
      if (found.problem) throw reject(`"${key}" ${found.problem}`);
      files[key] = found.bytes;
    }
  }
  return { us, op: 'action', device: device.id, action: raw.action, args, files };
}

const DEFAULT_EVERY_US = 1000;

/* 时间窗：from/to 缺一不可，不能与 at 同时出现，from <= to，采样间隔为正；断言另需 mode，探针没有 mode（它只记值不判定） */
function normalizeWindow(raw, where, needsMode) {
  if (raw.at !== undefined) throw invalid(`${where}: "at" cannot be combined with a time window`, `use "at" for one instant, or "from" + "to"${needsMode ? ' + "mode"' : ''} for a window`);
  for (const key of needsMode ? ['from', 'to', 'mode'] : ['from', 'to']) {
    if (raw[key] === undefined) throw invalid(`${where}: a time window needs "${key}"`, needsMode ? `"from", "to" and "mode" (${WINDOW_MODES.join(' | ')})` : '"from" and "to" (and optionally "every")');
  }
  if (!needsMode && raw.mode !== undefined) throw invalid(`${where}: a probe has no "mode"; it records values, it does not judge them`, 'use an expect entry to judge');
  if (needsMode && !WINDOW_MODES.includes(raw.mode)) throw invalid(`${where}: mode ${JSON.stringify(raw.mode)} is not one of ${WINDOW_MODES.join(', ')}`);
  const fromUs = atUs(raw.from, `${where} "from"`); const toUs = atUs(raw.to, `${where} "to"`);
  const everyUs = raw.every === undefined ? DEFAULT_EVERY_US : atUs(raw.every, `${where} "every"`);
  if (fromUs > toUs) throw invalid(`${where}: "from" (${raw.from}) is after "to" (${raw.to})`);
  if (everyUs <= 0) throw invalid(`${where}: "every" must be longer than zero`);
  return { ...raw, kind: 'window', fromUs, toUs, everyUs };
}

/* 观测目标：电路里的设备（device）、MCU 引脚（pin，名字到引擎建好端口时才解析，未知引脚在固件上电前失败），
   或屏上文字（text：'*' = MCU 上全部文字，设备 id = 归属到这块屏的文字）；返回人读的位置描述 */
function targetOf(raw, byId, what) {
  let count = 0;
  if (raw.device !== undefined) count++;
  if (raw.pin !== undefined) count++;
  if (raw.text !== undefined) count++;
  if (count !== 1) throw invalid(`${what} needs exactly one of "device", "pin" or "text"`, 'e.g. {"device": "led", "path": "on"}, {"pin": "D13", "path": "level"} or {"text": "oled", "path": "text"}');
  if (raw.text !== undefined) {
    if (raw.text !== '*' && !byId.has(raw.text)) throw invalid(`${what}: text ${JSON.stringify(raw.text)} is neither "*" nor a device of this circuit`, '"*" for all text the MCU drew, or the id of a display device');
    return `${what} on text of ${raw.text === '*' ? 'the MCU' : `"${raw.text}"`}`;
  }
  if (raw.pin !== undefined) {
    if (typeof raw.pin !== 'string' && typeof raw.pin !== 'number') throw invalid(`${what}: pin ${JSON.stringify(raw.pin)} is not a pin name`);
    return `${what} on pin ${raw.pin}`;
  }
  if (!byId.has(raw.device)) throw invalid(`${what} refers to unknown device ${JSON.stringify(raw.device)}`);
  return `${what} on "${raw.device}"`;
}

const timed = (raw, where, needsMode) => {
  if (raw.from !== undefined || raw.to !== undefined || raw.mode !== undefined || raw.every !== undefined) return normalizeWindow(raw, where, needsMode);
  return raw.at === undefined ? { ...raw, kind: 'end' } : { ...raw, kind: 'at', us: atUs(raw.at, `${where} "at"`) };
};

function normalizeExpect(raw, byId) {
  const target = targetOf(raw, byId, 'expect');
  if (typeof raw.path !== 'string') throw invalid(`${target} needs a state path`);
  const where = `${target} ${raw.path}`;
  if (raw.stopOnFailure !== undefined && typeof raw.stopOnFailure !== 'boolean') throw invalid(`${where}: stopOnFailure must be boolean`);
  let hasOp = false; let hasNonChangesOp = false;
  for (let i = 0; i < OPERATOR_NAMES.length; i++) {
    const name = OPERATOR_NAMES[i];
    if (raw[name] !== undefined) {
      hasOp = true;
      if (name !== 'changes') hasNonChangesOp = true;
    }
  }
  if (!hasOp) throw invalid(`${where} has no operator, so it could never pass`, `add one of ${OPERATOR_NAMES.join(', ')}; to only record values use "probes"`);
  /* changes 只判一个窗里的变化表：必须配 mode 'changes'，且不与点值算子混用；mode 'changes' 也只认 changes */
  if ((raw.changes !== undefined) !== (raw.mode === 'changes')) {
    throw invalid(`${where}: "changes" and mode "changes" go together`, 'a window {"from", "to", "mode": "changes", "changes": {...}} records when the value changes and judges the intervals');
  }
  if (raw.changes !== undefined && hasNonChangesOp) {
    const others = OPERATOR_NAMES.filter((name) => name !== 'changes' && raw[name] !== undefined);
    throw invalid(`${where}: "changes" cannot be combined with ${others.join(', ')}`, 'write a separate expect entry for a value check');
  }
  const problem = (raw.runs !== undefined && runsIssue(raw.runs)) || (raw.changes !== undefined && changesIssue(raw.changes));
  if (problem) throw invalid(`${where}: ${problem}`);
  return timed(raw, where, true);
}

/* 探针：只读不判，三种时机同断言（结束时、at、from/to/every） */
function normalizeProbe(raw, byId) {
  const target = targetOf(raw, byId, 'probe');
  if (typeof raw.path !== 'string') throw invalid(`${target} needs a state path`);
  const where = `${target} ${raw.path}`;
  for (let i = 0; i < OPERATOR_NAMES.length; i++) {
    if (raw[OPERATOR_NAMES[i]] !== undefined) {
      const judged = OPERATOR_NAMES.filter((name) => raw[name] !== undefined);
      throw invalid(`${where}: a probe does not take operators (${judged.join(', ')})`, 'move it to "expect" to judge the value');
    }
  }
  return timed(raw, where, false);
}

/* observe：运行中按引脚发 kind 'pin' 事件的 MCU 引脚；'all' = 运行中电平变化过的每一只脚；省略 = 不发 */
function normalizeObserve(raw) {
  if (raw === undefined) return [];
  if (raw === 'all') return 'all';
  if (Array.isArray(raw) && raw.every((p) => typeof p === 'string' || typeof p === 'number')) return raw.map(String);
  throw invalid(`observe = ${JSON.stringify(raw)} is not a pin list`, 'a list of MCU pin names such as ["D13", "D9"], or "all"');
}

export async function loadCircuit(source, { mediaRoots } = {}) {
  const media = mediaRootsOf(mediaRoots);
  const raw = typeof source === 'string' ? await readCircuitFile(source) : source;
  if (!raw || typeof raw !== 'object') throw invalid('a circuit must be a JSON object');
  if (raw.stopOnFailure !== undefined && typeof raw.stopOnFailure !== 'boolean') throw invalid('stopOnFailure must be boolean');
  const seen = new Set();
  const rawDevices = raw.devices ?? [];
  const devices = new Array(rawDevices.length);
  const byId = new Map();
  let gates = null;
  for (let i = 0; i < rawDevices.length; i++) {
    const d = normalizeDevice(rawDevices[i], seen);
    devices[i] = d;
    byId.set(d.id, d);
    if (d.type === 'bus-gate') (gates ??= new Set()).add(d.id);
  }
  for (let i = 0; i < devices.length; i++) {
    const device = devices[i];
    const unknown = device.gatedBy?.find((id) => !gates?.has(id));
    if (unknown) throw invalid(`device "${device.id}": gatedBy refers to unknown bus-gate "${unknown}"`);
  }
  const rawStimuli = raw.stimuli ?? [];
  const stimuli = new Array(rawStimuli.length);
  for (let i = 0; i < rawStimuli.length; i++) stimuli[i] = normalizeStimulus(rawStimuli[i], devices, media, byId);
  stimuli.sort((a, b) => a.us - b.us);
  const rawExpect = raw.expect ?? [];
  const expect = new Array(rawExpect.length);
  for (let i = 0; i < rawExpect.length; i++) expect[i] = normalizeExpect(rawExpect[i], byId);
  const rawProbes = raw.probes ?? [];
  const probes = new Array(rawProbes.length);
  for (let i = 0; i < rawProbes.length; i++) probes[i] = normalizeProbe(rawProbes[i], byId);
  return {
    devices,
    stimuli,
    expect,
    probes,
    observe: normalizeObserve(raw.observe),
    stopOnFailure: raw.stopOnFailure === true,
    media,
  };
}

async function readCircuitFile(file) {
  const text = await fs.readFile(file, 'utf8').catch((e) => { throw invalid(`cannot read circuit file ${file}: ${e.code ?? e.message}`); });
  try { return JSON.parse(text); } catch (e) { throw invalid(`circuit file ${file} is not valid JSON: ${e.message}`); }
}
