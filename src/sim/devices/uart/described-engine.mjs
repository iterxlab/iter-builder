/**
 * [INPUT]: 依赖 core/errors 的 fail/EXIT，../define 的 any、chipsByParam、flag、input、int、num、oneOf、observe、orModel、publisher、publishes、SET_ENVELOPE，../reply 的 replyPort，./modbus 的 crc16Modbus。
 * [OUTPUT]: 对外提供 FIELD_TYPES、CHECKSUM_KINDS、computeChecksum(kind, bytes)、encodeField(value, spec)、decodeField(bytes, offset, spec)、compileUartDescriptor(raw)、describedUartDevice(descriptor) 与内联通用设备 uartSensor（type: 'uart-sensor'）。
 * [POS]: sim/devices/uart 的纯数据驱动声明式 UART 协议引擎（仿照 devices/described/engine.mjs 理念）：
 *        - 帧解析：支持魔数帧头对齐、定长帧、长度字节变长帧（u8/u16le/u16be）、帧尾核对、Modbus RTU t3.5 帧界；
 *        - 校验和：sum8、negSum8（补码和）、invSum8（反码累加，可选 seed / seedRxByte / seedRxBytes）、xor8、modbusCrc16（低字节在前）；校验错误可配置计 badFrames 或同时计 unmodeled；
 *        - 指令表与 Modbus 寄存器表：按前缀/命令码/匹配字节分发请求帧、解码参数、执行纯数据状态更新与范围检查、按 replyPort 安静规则回复响应帧；
 *          Modbus 模式支持 0x03 读保持寄存器 / 0x04 读输入寄存器 / 0x06 写单寄存器、异常码 01/02/03 与自定义功能码；
 *        - 周期上报：按上电绝对网格定时发出编码帧，可受状态条件门控（active / qa 模式切换）；
 *        - 多物理量编解码：u8 / u16be / u16le / i16be / i16le / u24le / i24le / u32be / i32be / u32le / u32cdab / f32be / f32le，支持 scale / offset / clamp；
 *        - 芯片/型号差异全部在描述数据里（models + chipsBy），引擎本身无任何芯片分支。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { EXIT, fail } from '../../../core/errors.mjs';
import { any, chipsByParam, flag, input, int, num, oneOf, observe, orModel, publisher, publishes, SET_ENVELOPE } from '../define.mjs';
import { replyPort } from '../reply.mjs';
import { crc16Modbus } from './modbus.mjs';

const NAME = /^[A-Za-z_]\w*$/;
const TYPE_NAME = /^[a-z0-9][a-z0-9-]*$/;
const RESERVED_PARAMS = new Set(['baud', 'model', 'address', 'intervalMs', 'mode', 'descriptor', 'values']);
const I2C_PROTOCOLS = new Set(['command', 'register', 'stream']);

export const CHECKSUM_KINDS = Object.freeze(['sum8', 'negSum8', 'invSum8', 'xor8', 'modbusCrc16']);
export const FIELD_TYPES = Object.freeze({
  u8: { bytes: 1, min: 0, max: 0xff, float: false },
  u16be: { bytes: 2, min: 0, max: 0xffff, float: false },
  u16le: { bytes: 2, min: 0, max: 0xffff, float: false },
  i16be: { bytes: 2, min: -0x8000, max: 0x7fff, float: false },
  i16le: { bytes: 2, min: -0x8000, max: 0x7fff, float: false },
  u24le: { bytes: 3, min: 0, max: 0xffffff, float: false },
  i24le: { bytes: 3, min: -0x800000, max: 0x7fffff, float: false },
  u32be: { bytes: 4, min: 0, max: 0xffffffff, float: false },
  i32be: { bytes: 4, min: -0x80000000, max: 0x7fffffff, float: false },
  u32le: { bytes: 4, min: 0, max: 0xffffffff, float: false },
  u32cdab: { bytes: 4, min: 0, max: 0xffffffff, float: false },
  f32be: { bytes: 4, min: -Infinity, max: Infinity, float: true },
  f32le: { bytes: 4, min: -Infinity, max: Infinity, float: true },
});
const LENGTH_TYPES = new Set(['u8', 'u16be', 'u16le']);

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isIntRange = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const isByteArray = (v) => Array.isArray(v) && v.every((b) => isIntRange(b, 0, 255));
const clampNum = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/* ------------------------------------------------------------------ *
 *  校验和与多物理量编解码
 * ------------------------------------------------------------------ */

function computeChecksumRange(kind, bytes, start, end, seed = 0) {
  switch (kind) {
    case 'sum8': {
      let s = seed & 0xff;
      for (let i = start; i < end; i++) s = (s + bytes[i]) & 0xff;
      return s;
    }
    case 'negSum8': {
      let s = seed & 0xff;
      for (let i = start; i < end; i++) s = (s + bytes[i]) & 0xff;
      return (-s) & 0xff;
    }
    case 'invSum8': {
      let s = seed & 0xff;
      for (let i = start; i < end; i++) s = (s + bytes[i]) & 0xff;
      return (~s) & 0xff;
    }
    case 'xor8': {
      let x = seed & 0xff;
      for (let i = start; i < end; i++) x = (x ^ bytes[i]) & 0xff;
      return x;
    }
    case 'modbusCrc16':
      return crc16Modbus(bytes, start, end);
    default:
      throw new Error(`unknown UART checksum kind: ${kind}`);
  }
}

/** 计算校验和字节数组：sum8 / negSum8 / invSum8 / xor8 为 1 字节，modbusCrc16 为 2 字节（低字节在前）。 */
export function computeChecksum(kind, bytes, seed = 0) {
  const v = computeChecksumRange(kind, bytes, 0, bytes.length, seed);
  return kind === 'modbusCrc16' ? [v & 0xff, (v >> 8) & 0xff] : [v];
}

const checksumSize = (kind) => (kind === 'modbusCrc16' ? 2 : 1);

const F32_BUF = new ArrayBuffer(4);
const F32_VIEW = new DataView(F32_BUF);
const F32_U8 = new Uint8Array(F32_BUF);

function encodeFieldInto(out, value, spec) {
  const type = spec.type ?? 'u8';
  const info = FIELD_TYPES[type];
  if (!info) throw new Error(`unknown UART field type: ${type}`);
  let v = (typeof value === 'boolean' ? (value ? 1 : 0) : Number(value)) * (spec.scale ?? 1) + (spec.offset ?? 0);
  if (!Number.isFinite(v)) v = 0;
  if (spec.clamp) v = clampNum(v, spec.clamp[0], spec.clamp[1]);
  if (!info.float) v = clampNum(Math.round(v), info.min, info.max);
  switch (type) {
    case 'u8': out.push(v & 0xff); return;
    case 'u16be':
    case 'i16be': {
      const u = v & 0xffff;
      out.push((u >> 8) & 0xff, u & 0xff);
      return;
    }
    case 'u16le':
    case 'i16le': {
      const u = v & 0xffff;
      out.push(u & 0xff, (u >> 8) & 0xff);
      return;
    }
    case 'u24le': {
      const u = v >>> 0;
      out.push(u & 0xff, (u >> 8) & 0xff, (u >> 16) & 0xff);
      return;
    }
    case 'i24le': {
      const u = (v < 0 ? v + 0x1000000 : v) & 0xffffff;
      out.push(u & 0xff, (u >> 8) & 0xff, (u >> 16) & 0xff);
      return;
    }
    case 'i32be':
    case 'u32be': {
      const u = v >>> 0;
      out.push((u >>> 24) & 0xff, (u >>> 16) & 0xff, (u >>> 8) & 0xff, u & 0xff);
      return;
    }
    case 'u32le': {
      const u = v >>> 0;
      out.push(u & 0xff, (u >>> 8) & 0xff, (u >>> 16) & 0xff, (u >>> 24) & 0xff);
      return;
    }
    case 'u32cdab': {
      const u = v >>> 0;
      out.push((u >>> 8) & 0xff, u & 0xff, (u >>> 24) & 0xff, (u >>> 16) & 0xff);
      return;
    }
    case 'f32be':
      F32_VIEW.setFloat32(0, v, false);
      out.push(F32_U8[0], F32_U8[1], F32_U8[2], F32_U8[3]);
      return;
    case 'f32le':
      F32_VIEW.setFloat32(0, v, true);
      out.push(F32_U8[0], F32_U8[1], F32_U8[2], F32_U8[3]);
      return;
  }
}

/** 按类型与线性缩放（raw = value * scale + offset，再 clamp）把物理量编码成线上字节。 */
export function encodeField(value, spec) {
  const out = [];
  encodeFieldInto(out, value, spec);
  return out;
}

/** 从帧字节数组解码一个物理量或命令参数（反解 offset / scale）。 */
export function decodeField(bytes, offset, spec) {
  const type = spec.type ?? 'u8';
  const info = FIELD_TYPES[type];
  if (!info) throw new Error(`unknown UART field type: ${type}`);
  const b0 = (bytes[offset] ?? 0) & 0xff;
  let raw;
  switch (type) {
    case 'u8': raw = b0; break;
    case 'u16be': raw = (b0 << 8) | ((bytes[offset + 1] ?? 0) & 0xff); break;
    case 'u16le': raw = b0 | (((bytes[offset + 1] ?? 0) & 0xff) << 8); break;
    case 'i16be': {
      const u = (b0 << 8) | ((bytes[offset + 1] ?? 0) & 0xff);
      raw = u & 0x8000 ? u - 0x10000 : u;
      break;
    }
    case 'i16le': {
      const u = b0 | (((bytes[offset + 1] ?? 0) & 0xff) << 8);
      raw = u & 0x8000 ? u - 0x10000 : u;
      break;
    }
    case 'u24le':
      raw = b0 | (((bytes[offset + 1] ?? 0) & 0xff) << 8) | (((bytes[offset + 2] ?? 0) & 0xff) << 16);
      break;
    case 'i24le': {
      const u = b0 | (((bytes[offset + 1] ?? 0) & 0xff) << 8) | (((bytes[offset + 2] ?? 0) & 0xff) << 16);
      raw = u & 0x800000 ? u - 0x1000000 : u;
      break;
    }
    case 'i32be':
    case 'u32be':
      raw = (b0 << 24) | (((bytes[offset + 1] ?? 0) & 0xff) << 16) | (((bytes[offset + 2] ?? 0) & 0xff) << 8) | ((bytes[offset + 3] ?? 0) & 0xff);
      if (type === 'u32be') raw >>>= 0;
      break;
    case 'u32le':
      raw = (b0 | (((bytes[offset + 1] ?? 0) & 0xff) << 8) | (((bytes[offset + 2] ?? 0) & 0xff) << 16) | (((bytes[offset + 3] ?? 0) & 0xff) << 24)) >>> 0;
      break;
    case 'u32cdab': {
      const lo = (b0 << 8) | ((bytes[offset + 1] ?? 0) & 0xff);
      const hi = (((bytes[offset + 2] ?? 0) & 0xff) << 8) | ((bytes[offset + 3] ?? 0) & 0xff);
      raw = ((hi << 16) | lo) >>> 0;
      break;
    }
    case 'f32be':
      F32_U8[0] = b0;
      F32_U8[1] = (bytes[offset + 1] ?? 0) & 0xff;
      F32_U8[2] = (bytes[offset + 2] ?? 0) & 0xff;
      F32_U8[3] = (bytes[offset + 3] ?? 0) & 0xff;
      raw = F32_VIEW.getFloat32(0, false);
      break;
    case 'f32le':
      F32_U8[0] = b0;
      F32_U8[1] = (bytes[offset + 1] ?? 0) & 0xff;
      F32_U8[2] = (bytes[offset + 2] ?? 0) & 0xff;
      F32_U8[3] = (bytes[offset + 3] ?? 0) & 0xff;
      raw = F32_VIEW.getFloat32(0, true);
      break;
  }
  let v = (raw - (spec.offset ?? 0)) / (spec.scale ?? 1);
  if (spec.clamp) v = clampNum(v, spec.clamp[0], spec.clamp[1]);
  return v;
}

/* ------------------------------------------------------------------ *
 *  编译与静态校验
 * ------------------------------------------------------------------ */

function validateChecksum(cs, where, problems) {
  if (cs === undefined || cs === null) return null;
  if (!isObject(cs) || !CHECKSUM_KINDS.includes(cs.kind)) {
    problems.push(`${where}.checksum must be {kind: ${CHECKSUM_KINDS.join(' | ')}, from?, position?, seed?, seedRxByte?, seedRxBytes?}`);
    return null;
  }
  const from = cs.from ?? 0;
  if (!isIntRange(from, 0, 255)) problems.push(`${where}.checksum.from must be an integer 0..255`);
  const position = cs.position ?? 'beforeTail';
  if (!['beforeTail', 'end'].includes(position)) problems.push(`${where}.checksum.position must be "beforeTail" or "end"`);
  const seed = cs.seed ?? 0;
  if (!isIntRange(seed, 0, 255)) problems.push(`${where}.checksum.seed must be an integer 0..255`);
  const seedRxByte = cs.seedRxByte ?? null;
  if (seedRxByte !== null && !isIntRange(seedRxByte, 0, 255)) problems.push(`${where}.checksum.seedRxByte must be an integer 0..255`);
  const seedRxBytes = cs.seedRxBytes ?? null;
  if (seedRxBytes !== null && (!Array.isArray(seedRxBytes) || !seedRxBytes.every((idx) => isIntRange(idx, 0, 255)))) {
    problems.push(`${where}.checksum.seedRxBytes must be an array of integers 0..255`);
  }
  return { kind: cs.kind, from, position, seed, seedRxByte, seedRxBytes: seedRxBytes ? [...seedRxBytes] : null };
}

function validateQuantities(raw, problems) {
  if (raw === undefined) return {};
  if (!isObject(raw)) { problems.push('quantities must be an object'); return {}; }
  const out = {};
  for (const [name, s] of Object.entries(raw)) {
    if (!NAME.test(name)) problems.push(`quantities."${name}" is not a valid identifier`);
    if (SET_ENVELOPE.has(name)) problems.push(`quantities."${name}" is reserved by the set action envelope`);
    if (RESERVED_PARAMS.has(name)) problems.push(`quantities."${name}" collides with a reserved UART parameter name`);
    if (!isObject(s)) { problems.push(`quantities.${name} must be an object`); continue; }
    if (s.type === 'boolean') {
      if (typeof s.default !== 'boolean') problems.push(`quantities.${name}: boolean quantity needs default true | false`);
      out[name] = { type: 'boolean', default: Boolean(s.default), unit: s.unit ?? null, description: s.description ?? `Boolean input "${name}".` };
      continue;
    }
    const ok = Number.isFinite(s.min) && Number.isFinite(s.max) && s.min <= s.max && Number.isFinite(s.default) && s.default >= s.min && s.default <= s.max;
    if (!ok) { problems.push(`quantities.${name} needs numeric min <= default <= max`); continue; }
    out[name] = {
      type: 'number', integer: Boolean(s.integer), min: s.min, max: s.max, default: s.default,
      unit: s.unit ?? null, description: s.description ?? `Numeric input "${name}".`,
    };
  }
  return out;
}

function validateStates(raw, quantities, problems) {
  if (raw === undefined) return {};
  if (!isObject(raw)) { problems.push('states must be an object'); return {}; }
  const out = {};
  for (const [name, s] of Object.entries(raw)) {
    if (!NAME.test(name)) problems.push(`states."${name}" is not a valid identifier`);
    if (name in quantities) problems.push(`states."${name}" duplicates a quantity name`);
    if (!isObject(s) || !('default' in s)) { problems.push(`states.${name} needs a default value`); continue; }
    const type = s.type ?? (Array.isArray(s.default) ? 'array' : typeof s.default);
    if (!['number', 'boolean', 'string', 'array', 'object', 'mixed'].includes(type)) problems.push(`states.${name}.type is invalid`);
    out[name] = { type, default: s.default, unit: s.unit ?? null, hidden: Boolean(s.hidden) };
  }
  return out;
}

function validateDerived(raw, quantities, states, problems) {
  if (raw === undefined) return {};
  if (!isObject(raw)) { problems.push('derived must be an object'); return {}; }
  const out = {};
  for (const [name, d] of Object.entries(raw)) {
    if (!NAME.test(name)) problems.push(`derived."${name}" is not a valid identifier`);
    if (name in quantities || name in states) problems.push(`derived."${name}" collides with an existing state/quantity`);
    if (!isObject(d) || !Array.isArray(d.rules) || !('default' in d)) { problems.push(`derived.${name} needs {type?, rules: [...], default}`); continue; }
    const type = d.type ?? typeof d.default;
    out[name] = { type, unit: d.unit ?? null, hidden: Boolean(d.hidden), rules: d.rules, default: d.default };
  }
  return out;
}

function validateFieldSpec(f, where, problems) {
  if (!isObject(f)) { problems.push(`${where} must be a field object`); return null; }
  if (f.bytes !== undefined) {
    if (!isByteArray(f.bytes)) problems.push(`${where}.bytes must be an array of bytes 0..255`);
    return { bytes: [...f.bytes] };
  }
  const type = f.type ?? 'u8';
  if (!(type in FIELD_TYPES)) problems.push(`${where}.type "${type}" is not one of ${Object.keys(FIELD_TYPES).join(', ')}`);
  if (f.lengthOf !== undefined) {
    if (!LENGTH_TYPES.has(type)) problems.push(`${where}.lengthOf requires type u8 | u16be | u16le`);
    return { lengthOf: f.lengthOf, type, add: f.add ?? 0 };
  }
  if (f.clamp !== undefined && (!Array.isArray(f.clamp) || f.clamp.length !== 2 || !Number.isFinite(f.clamp[0]) || !Number.isFinite(f.clamp[1]) || f.clamp[0] > f.clamp[1])) {
    problems.push(`${where}.clamp must be [min, max]`);
  }
  if (f.scale !== undefined && !Number.isFinite(f.scale)) problems.push(`${where}.scale must be a finite number`);
  if (f.offset !== undefined && !Number.isFinite(f.offset)) problems.push(`${where}.offset must be a finite number`);
  const hasSource = 'const' in f || 'quantity' in f || 'state' in f || 'param' in f || 'arg' in f || 'rxByte' in f || 'when' in f;
  if (!hasSource) problems.push(`${where} needs one of const, bytes, quantity, state, param, arg, rxByte, when or lengthOf`);
  return { ...f, type };
}

function validateFrame(name, raw, where, problems) {
  if (!isObject(raw)) { problems.push(`${where} must be a frame object`); return null; }
  const head = raw.head ?? [];
  const tail = raw.tail ?? [];
  if (!isByteArray(head)) problems.push(`${where}.head must be an array of bytes 0..255`);
  if (!isByteArray(tail)) problems.push(`${where}.tail must be an array of bytes 0..255`);
  const fields = Array.isArray(raw.fields) ? raw.fields.map((f, i) => validateFieldSpec(f, `${where}.fields[${i}]`, problems)).filter(Boolean) : [];
  const checksum = validateChecksum(raw.checksum, where, problems);
  return { name, head: [...head], fields, tail: [...tail], checksum };
}

function validateRx(raw, where, problems) {
  if (raw === undefined || raw === null) return null;
  if (!isObject(raw)) { problems.push(`${where} must be an object`); return null; }
  const header = raw.header ?? [];
  const tail = raw.tail ?? [];
  if (!isByteArray(header)) problems.push(`${where}.header must be an array of bytes 0..255`);
  if (!isByteArray(tail)) problems.push(`${where}.tail must be an array of bytes 0..255`);
  const fixed = raw.length;
  const lb = raw.lengthByte;
  if ((fixed === undefined) === (lb === undefined)) problems.push(`${where} needs either fixed "length" or variable "lengthByte"`);
  if (fixed !== undefined && !isIntRange(fixed, 1, 512)) problems.push(`${where}.length must be an integer 1..512`);
  let lengthByte = null;
  if (lb !== undefined) {
    const type = lb.type ?? 'u8';
    if (!isObject(lb) || !isIntRange(lb.offset, 0, 64) || !isIntRange(lb.add, 1, 64) || !LENGTH_TYPES.has(type)) {
      problems.push(`${where}.lengthByte needs {offset: 0..64, add: 1..64, type?: u8|u16be|u16le, min?, max?}`);
    } else {
      lengthByte = { offset: lb.offset, add: lb.add, type, min: lb.min ?? 0, max: lb.max ?? 255 };
    }
  }
  const checksum = validateChecksum(raw.checksum, where, problems);
  const checksumError = raw.checksumError ?? 'drop';
  if (!['drop', 'unmodeled'].includes(checksumError)) problems.push(`${where}.checksumError must be "drop" or "unmodeled"`);
  return {
    header: [...header], tail: [...tail], length: fixed ?? null, lengthByte, checksum, checksumError,
    cmdOffset: raw.cmdOffset ?? 1, payloadOffset: raw.payloadOffset ?? (header.length + 1),
  };
}

function validateModbusRegisters(list, where, problems) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) { problems.push(`${where} must be a list of register specs`); return []; }
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    const w = `${where}[${i}]`;
    if (!isObject(r) || !isIntRange(r.addr, 0, 0xffff)) { problems.push(`${w}.addr must be 0..65535`); continue; }
    const type = r.type ?? 'u16be';
    if (!(type in FIELD_TYPES) || ![2, 4].includes(FIELD_TYPES[type].bytes)) {
      problems.push(`${w}.type "${type}" must be a 16-bit or 32-bit type (u16be, u16le, i16be, i16le, u32be, i32be, u32le, u32cdab, f32be, f32le)`);
      continue;
    }
    const field = validateFieldSpec({ ...r, type }, w, problems);
    if (field) out.push({ ...field, addr: r.addr, words: FIELD_TYPES[type].bytes / 2, writable: Boolean(r.writable) });
  }
  return out;
}

function indexModbusWords(entries) {
  const byWord = new Map();
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    for (let w = 0; w < entry.words; w++) {
      byWord.set(entry.addr + w, { entry, wordIdx: w });
    }
  }
  return byWord;
}

function indexWritableHolding(entries) {
  const map = new Map();
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.writable && e.words === 1 && !map.has(e.addr)) map.set(e.addr, e);
  }
  return map;
}

function validateModbus(raw, where, problems) {
  if (raw === undefined || raw === null) return null;
  if (!isObject(raw)) { problems.push(`${where} must be an object`); return null; }
  const address = isObject(raw.address)
    ? { default: raw.address.default ?? 1, min: raw.address.min ?? 1, max: raw.address.max ?? 247 }
    : { default: raw.address ?? 1, min: 1, max: 247 };
  if (!isIntRange(address.default, address.min, address.max) || address.min < 1 || address.max > 247) {
    problems.push(`${where}.address must have 1 <= min <= default <= max <= 247`);
  }
  const acceptAny = raw.acceptAny ?? [];
  if (!isByteArray(acceptAny)) problems.push(`${where}.acceptAny must be an array of bytes 0..255`);
  const functions = raw.functions ?? [0x03, 0x04];
  if (!Array.isArray(functions) || !functions.every((f) => isIntRange(f, 1, 127))) problems.push(`${where}.functions must be an array of Modbus function codes`);
  const checksumError = raw.checksumError ?? 'drop';
  if (!['drop', 'unmodeled'].includes(checksumError)) problems.push(`${where}.checksumError must be "drop" or "unmodeled"`);
  const holding = validateModbusRegisters(raw.holding, `${where}.holding`, problems);
  const input = validateModbusRegisters(raw.input, `${where}.input`, problems);
  return {
    address, acceptAny: [...acceptAny], acceptBroadcast: Boolean(raw.acceptBroadcast), functions: [...functions],
    checksumError,
    holding,
    input,
    holdingByWord: indexModbusWords(holding),
    inputByWord: indexModbusWords(input),
    writableHolding: indexWritableHolding(holding),
  };
}

function validateCommands(list, frames, where, problems) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) { problems.push(`${where} must be an array`); return []; }
  return list.map((c, i) => {
    const w = `${where}[${i}]`;
    if (!isObject(c)) { problems.push(`${w} must be an object`); return null; }
    if (c.prefix !== undefined && (!Array.isArray(c.prefix) || !c.prefix.every((b) => b === null || b === '*' || b === 'address' || isIntRange(b, 0, 255)))) {
      problems.push(`${w}.prefix must be bytes, null, "*" or "address"`);
    }
    if (c.code !== undefined && !isIntRange(c.code, 0, 255)) problems.push(`${w}.code must be 0..255`);
    if (c.prefix === undefined && c.code === undefined && !Array.isArray(c.match)) problems.push(`${w} needs prefix, code or match`);
    if (c.reply !== undefined && !(c.reply in frames)) problems.push(`${w}.reply references unknown frame "${c.reply}"`);
    const args = {};
    if (c.args !== undefined) {
      if (!isObject(c.args)) problems.push(`${w}.args must be an object`);
      else {
        for (const [k, a] of Object.entries(c.args)) {
          if (!isObject(a) || !isIntRange(a.offset, 0, 512) || !((a.type ?? 'u8') in FIELD_TYPES)) {
            problems.push(`${w}.args.${k} needs {offset, type}`);
          } else args[k] = { ...a, type: a.type ?? 'u8' };
        }
      }
    }
    const effects = Array.isArray(c.effects) ? c.effects : [];
    for (const [ei, e] of effects.entries()) {
      if (!isObject(e)) { problems.push(`${w}.effects[${ei}] must be an object`); continue; }
      if (e.reply !== undefined && !(e.reply in frames)) problems.push(`${w}.effects[${ei}].reply references unknown frame "${e.reply}"`);
    }
    return { ...c, args, argList: Object.entries(args), effects };
  }).filter(Boolean);
}

function validatePeriodic(raw, frames, where, problems) {
  if (raw === undefined || raw === null) return null;
  if (!isObject(raw)) { problems.push(`${where} must be an object`); return null; }
  if (!(raw.frame in frames)) problems.push(`${where}.frame references unknown frame "${raw.frame}"`);
  const intervalMs = raw.intervalMs ?? 1000;
  if (!(Number.isFinite(intervalMs) && intervalMs > 0)) problems.push(`${where}.intervalMs must be > 0`);
  const firstDelayMs = raw.firstDelayMs ?? intervalMs;
  if (!(Number.isFinite(firstDelayMs) && firstDelayMs >= 0)) problems.push(`${where}.firstDelayMs must be >= 0`);
  return { frame: raw.frame, intervalMs, firstDelayMs, when: raw.when ?? null, configurable: Boolean(raw.configurable) };
}

function compileProfile(base, override, where, problems) {
  const merged = { ...base, ...override };
  const baud = merged.baud ?? 9600;
  if (!isIntRange(baud, 300, 2_000_000)) problems.push(`${where}.baud must be integer 300..2000000`);
  const rawFrames = { ...(base.frames ?? {}), ...(override.frames ?? {}) };
  const frames = {};
  for (const [name, f] of Object.entries(rawFrames)) {
    const compiled = validateFrame(name, f, `${where}.frames.${name}`, problems);
    if (compiled) frames[name] = compiled;
  }
  const rx = validateRx(override.rx !== undefined ? override.rx : base.rx, `${where}.rx`, problems);
  const modbus = validateModbus(override.modbus !== undefined ? override.modbus : base.modbus, `${where}.modbus`, problems);
  const commands = validateCommands(override.commands !== undefined ? override.commands : base.commands, frames, `${where}.commands`, problems);
  const periodic = validatePeriodic(override.periodic !== undefined ? override.periodic : base.periodic, frames, `${where}.periodic`, problems);
  const stateDefaults = { ...(base.stateDefaults ?? {}), ...(override.stateDefaults ?? {}) };
  return { baud, frames, rx, modbus, commands, periodic, stateDefaults };
}

/** 编译并校验纯数据 UART 描述符；problems 为空才能使用。 */
export function compileUartDescriptor(raw) {
  const problems = [];
  if (!isObject(raw)) return { spec: null, problems: ['UART descriptor must be an object'] };
  if (typeof raw.type !== 'string' || !TYPE_NAME.test(raw.type)) problems.push('type must be a lower-case identifier such as "modbus-meter"');
  const quantities = validateQuantities(raw.quantities, problems);
  const states = validateStates(raw.states, quantities, problems);
  const derived = validateDerived(raw.derived, quantities, states, problems);

  let models = null;
  let defaultModel = null;
  let chips = raw.chips ?? [];
  let chipsBy = null;
  const profiles = {};

  if (raw.models !== undefined) {
    if (!isObject(raw.models) || !Object.keys(raw.models).length) {
      problems.push('models must be a non-empty object mapping model key to {chips, ...}');
    } else {
      models = {};
      for (const [key, entry] of Object.entries(raw.models)) {
        if (!isObject(entry) || !Array.isArray(entry.chips) || !entry.chips.length) {
          problems.push(`models.${key} must declare a non-empty chips list`);
          continue;
        }
        models[key] = { chips: [...entry.chips] };
        profiles[key] = compileProfile(raw, entry, `models.${key}`, problems);
      }
      defaultModel = raw.defaultModel ?? Object.keys(models)[0];
      if (!(defaultModel in models)) problems.push(`defaultModel "${defaultModel}" is not in models`);
      const by = chipsByParam('model', models);
      chips = by.chips;
      chipsBy = by.chipsBy;
    }
  } else {
    if (!Array.isArray(chips) || !chips.every((c) => typeof c === 'string' && c.trim() === c && c.length > 0)) {
      problems.push('chips must be a list of non-empty chip strings');
    }
    profiles.default = compileProfile(raw, {}, 'descriptor', problems);
  }

  const allProfiles = Object.values(profiles);
  const distinctBauds = new Set(allProfiles.map((p) => p.baud));
  const defaultBaud = models ? profiles[defaultModel]?.baud ?? 9600 : profiles.default?.baud ?? 9600;
  const hasAddress = Boolean(raw.addressParam) || allProfiles.some((p) => p.modbus !== null);
  const defaultAddress = raw.addressParam?.default ?? allProfiles.find((p) => p.modbus)?.modbus.address.default ?? 1;
  const hasIntervalParam = Boolean(raw.intervalParam) || allProfiles.some((p) => p.periodic?.configurable);
  const defaultIntervalMs = raw.intervalParam?.default ?? allProfiles.find((p) => p.periodic)?.periodic.intervalMs ?? 100;
  const modeParam = raw.modeParam ?? null;
  if (modeParam !== null && (!isObject(modeParam) || !Array.isArray(modeParam.values) || !modeParam.values.length)) {
    problems.push('modeParam must be {values: [...], default}');
  }

  const stateKeyOrder = [
    'baud',
    ...(models ? ['model'] : []),
    ...(hasAddress ? ['address'] : []),
    ...(hasIntervalParam ? ['intervalMs'] : []),
    ...Object.keys(quantities),
    ...Object.entries(states).filter(([, s]) => !s.hidden).map(([k]) => k),
    ...Object.entries(derived).filter(([, d]) => !d.hidden).map(([k]) => k),
    'frames', 'reads', 'commands', 'badFrames', 'unmodeled',
  ];
  const stateKeyRank = new Map(stateKeyOrder.map((k, i) => [k, i]));
  const stateKeys = new Set(stateKeyOrder);

  let published = [];
  if (raw.published !== undefined) {
    const pub = raw.published;
    if (!isObject(pub) || typeof pub.kind !== 'string' || !isObject(pub.fields)) {
      problems.push('published needs {kind, fields: {statePath: [type, description, unit?]}}');
    } else {
      for (const [path, field] of Object.entries(pub.fields)) {
        if (!stateKeys.has(path) || !Array.isArray(field) || !['number', 'boolean', 'string', 'mixed'].includes(field[0]) || typeof field[1] !== 'string') {
          problems.push(`published.fields.${path} must reference a state key with [type, description, unit?]`);
        }
      }
      if (!problems.length) {
        const orderedFields = Object.fromEntries(
          Object.entries(pub.fields).sort(([a], [b]) => (stateKeyRank.get(a) ?? 999) - (stateKeyRank.get(b) ?? 999)),
        );
        published = publishes(pub.kind, orderedFields);
      }
    }
  }

  const spec = {
    type: raw.type,
    chips,
    chipsBy,
    models,
    defaultModel,
    profiles,
    baudByModel: Boolean(models && distinctBauds.size > 1),
    defaultBaud,
    hasAddress,
    defaultAddress,
    hasIntervalParam,
    defaultIntervalMs,
    modeParam,
    quantities,
    states,
    derived,
    published,
  };
  return { spec: problems.length ? null : spec, problems };
}

/* ------------------------------------------------------------------ *
 *  运行时执行引擎
 * ------------------------------------------------------------------ */

function findHeaderStart(rx, start, header) {
  const hLen = header.length;
  if (!hLen) return start;
  const rxLen = rx.length;
  const h0 = header[0];
  for (let i = start; i < rxLen; i++) {
    if (rx[i] !== h0) continue;
    let ok = true;
    for (let j = 1; j < hLen && i + j < rxLen; j++) {
      if (rx[i + j] !== header[j]) { ok = false; break; }
    }
    if (ok) return i;
  }
  return -1;
}

const bytesEqual = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

function checkCondition(cond, ctx) {
  if (!cond) return true;
  if (Array.isArray(cond)) return cond.every((c) => checkCondition(c, ctx));
  let actual;
  if ('quantity' in cond) actual = ctx.q[cond.quantity];
  else if ('state' in cond) actual = ctx.readState(cond.state);
  else if ('param' in cond) actual = ctx.p[cond.param];
  else if ('arg' in cond) actual = ctx.args[cond.arg];
  if ('equals' in cond) return actual === cond.equals;
  if ('notEquals' in cond) return actual !== cond.notEquals;
  if ('in' in cond) return cond.in.includes(actual);
  if ('gte' in cond) return actual >= cond.gte;
  if ('lte' in cond) return actual <= cond.lte;
  if ('gt' in cond) return actual > cond.gt;
  if ('lt' in cond) return actual < cond.lt;
  return Boolean(actual);
}

function resolveValue(field, ctx) {
  if ('when' in field) return resolveValue(checkCondition(field.when, ctx) ? field.then : field.else, ctx);
  if ('const' in field) return field.const;
  if ('quantity' in field) return ctx.q[field.quantity];
  if ('state' in field) return ctx.readState(field.state);
  if ('param' in field) return ctx.p[field.param];
  if ('arg' in field) return ctx.args[field.arg];
  if ('rxByte' in field) return ctx.rxFrame?.[field.rxByte] ?? 0;
  return 0;
}

function resolveChecksumSeed(cs, ctx) {
  if (cs.seedRxBytes?.length && ctx?.rxFrame) {
    let s = cs.seed ?? 0;
    for (const idx of cs.seedRxBytes) s = (s + (ctx.rxFrame[idx] ?? 0)) & 0xff;
    return s;
  }
  if (cs.seedRxByte !== null && cs.seedRxByte !== undefined && ctx?.rxFrame) {
    return ctx.rxFrame[cs.seedRxByte] ?? cs.seed ?? 0;
  }
  return cs.seed ?? 0;
}

function buildFrameBytes(frameDef, ctx) {
  const out = [];
  const head = frameDef.head;
  for (let i = 0; i < head.length; i++) out.push(head[i]);
  let lengthOffset = -1;
  let lengthByteCount = 0;
  let lengthSpec = null;
  const fields = frameDef.fields;
  for (let i = 0; i < fields.length; i++) {
    const field = fields[i];
    if (field.bytes !== undefined) {
      const fb = field.bytes;
      for (let j = 0; j < fb.length; j++) out.push(fb[j]);
      continue;
    }
    if (field.lengthOf !== undefined) {
      lengthOffset = out.length;
      lengthByteCount = FIELD_TYPES[field.type].bytes;
      lengthSpec = field;
      for (let j = 0; j < lengthByteCount; j++) out.push(0);
      continue;
    }
    encodeFieldInto(out, resolveValue(field, ctx), field);
  }
  if (lengthOffset >= 0) {
    const lenVal = Math.round(out.length - (lengthOffset + lengthByteCount) + (lengthSpec.add ?? 0));
    if (lengthSpec.type === 'u8') {
      out[lengthOffset] = lenVal & 0xff;
    } else if (lengthSpec.type === 'u16be') {
      out[lengthOffset] = (lenVal >> 8) & 0xff;
      out[lengthOffset + 1] = lenVal & 0xff;
    } else if (lengthSpec.type === 'u16le') {
      out[lengthOffset] = lenVal & 0xff;
      out[lengthOffset + 1] = (lenVal >> 8) & 0xff;
    } else {
      const enc = encodeField(lenVal, { type: lengthSpec.type });
      for (let j = 0; j < enc.length; j++) out[lengthOffset + j] = enc[j];
    }
  }
  const tail = frameDef.tail;
  const cs = frameDef.checksum;
  if (!cs) {
    for (let i = 0; i < tail.length; i++) out.push(tail[i]);
    return out;
  }
  const seed = resolveChecksumSeed(cs, ctx);
  if (cs.position === 'end') {
    for (let i = 0; i < tail.length; i++) out.push(tail[i]);
    const v = computeChecksumRange(cs.kind, out, cs.from, out.length, seed);
    if (cs.kind === 'modbusCrc16') out.push(v & 0xff, (v >> 8) & 0xff);
    else out.push(v);
    return out;
  }
  const v = computeChecksumRange(cs.kind, out, cs.from, out.length, seed);
  if (cs.kind === 'modbusCrc16') out.push(v & 0xff, (v >> 8) & 0xff);
  else out.push(v);
  for (let i = 0; i < tail.length; i++) out.push(tail[i]);
  return out;
}

function verifyFrameIntegrity(frame, rxSpec) {
  const tail = rxSpec.tail;
  const tailLen = tail.length;
  const frameLen = frame.length;
  if (tailLen) {
    const base = frameLen - tailLen;
    for (let i = 0; i < tailLen; i++) if (frame[base + i] !== tail[i]) return false;
  }
  const cs = rxSpec.checksum;
  if (!cs) return true;
  const csLen = checksumSize(cs.kind);
  const endOfData = cs.position === 'beforeTail' ? frameLen - tailLen - csLen : frameLen - csLen;
  if (endOfData < cs.from) return false;
  const v = computeChecksumRange(cs.kind, frame, cs.from, endOfData, cs.seed ?? 0);
  if (cs.kind === 'modbusCrc16') return (v & 0xff) === frame[endOfData] && ((v >> 8) & 0xff) === frame[endOfData + 1];
  return v === frame[endOfData];
}

function createUartDescribed(spec, io, { model, baud, address, intervalMs, modeOverride, initialQuantities }) {
  const profile = spec.models ? spec.profiles[model] : spec.profiles.default;
  const activeBaud = baud ?? profile.baud;
  const q = { ...initialQuantities };
  const p = { baud: activeBaud, ...(spec.models ? { model } : {}), ...(spec.hasAddress ? { address } : {}), ...(spec.hasIntervalParam ? { intervalMs } : {}) };
  let s = {};
  let frames = 0; let reads = 0; let commands = 0; let badFrames = 0; let unmodeled = 0;
  let rxBuf = []; let rxHead = 0; let modbusBuf = []; let modbusTimer = null; let modbusDue = 0; let modbusArmedDue = 0; let periodicTimer = null;
  let t0 = 0; let tickIndex = 0;

  const timers = new Set();
  const later = (us, fn) => {
    const cancel = () => { stop(); timers.delete(cancel); };
    const stop = io.after(Math.max(0, us), () => { timers.delete(cancel); fn(); });
    timers.add(cancel);
    return cancel;
  };
  const cancelAll = () => {
    for (const cancel of [...timers]) cancel();
    wire.cancel();
    modbusTimer = null;
    modbusDue = 0;
    modbusArmedDue = 0;
    periodicTimer = null;
  };

  const derivedReadState = (k) => (k in s ? s[k] : evaluateDerived(k));
  const derivedCtx = { q, p, args: {}, readState: derivedReadState };
  const evaluateDerived = (name) => {
    const def = spec.derived[name];
    const rules = def.rules;
    for (let i = 0; i < rules.length; i++) {
      if (checkCondition(rules[i].when, derivedCtx)) return rules[i].value;
    }
    return def.default;
  };
  const readState = (name) => (name in s ? s[name] : name in spec.derived ? evaluateDerived(name) : undefined);
  const sharedCtx = { q, p, args: {}, rxFrame: null, readState };
  const modbusTmp = [];
  const stateEntries = Object.entries(spec.states);
  const profileStateDefaultEntries = Object.entries(profile.stateDefaults);

  const cloneVal = (v) => (typeof v === 'object' && v !== null ? structuredClone(v) : v);
  const resetVolatile = () => {
    s = {};
    for (let i = 0; i < stateEntries.length; i++) s[stateEntries[i][0]] = cloneVal(stateEntries[i][1].default);
    for (let i = 0; i < profileStateDefaultEntries.length; i++) s[profileStateDefaultEntries[i][0]] = cloneVal(profileStateDefaultEntries[i][1]);
    if (modeOverride && modeOverride !== 'auto' && 'mode' in s) s.mode = modeOverride;
  };

  const markUnmodeled = (reason, extra = {}) => {
    unmodeled++;
    io.emit('unmodeled', { reason, ...extra });
    io.mark();
  };

  const wire = replyPort(io, activeBaud, (byte) => onByte(byte), later);
  const t35Us = () => (activeBaud > 19200 ? 1750 : 3.5 * wire.charUs());

  /* ---------------- 命令匹配与效果执行 ---------------- */
  const matchExpectedByte = (expected, actual) => {
    if (expected === null || expected === '*') return true;
    if (expected === 'address') return actual === address;
    if (Array.isArray(expected)) return expected.some((v) => matchExpectedByte(v, actual));
    return actual === expected;
  };

  const matchCommand = (cmd, frame, rxSpec) => {
    if (cmd.prefix) {
      if (frame.length < cmd.prefix.length) return false;
      for (let i = 0; i < cmd.prefix.length; i++) {
        if (!matchExpectedByte(cmd.prefix[i], frame[i])) return false;
      }
    }
    if (cmd.code !== undefined) {
      const at = cmd.cmdOffset ?? rxSpec?.cmdOffset ?? 1;
      if (frame[at] !== cmd.code) return false;
    }
    if (cmd.match) {
      for (const m of cmd.match) {
        if (!matchExpectedByte(m.value, frame[m.offset])) return false;
      }
    }
    if (cmd.payloadLength !== undefined && rxSpec?.lengthByte) {
      const lenVal = decodeField(frame, rxSpec.lengthByte.offset, { type: rxSpec.lengthByte.type });
      if (lenVal !== cmd.payloadLength) return false;
    }
    return true;
  };

  const resolveLimit = (eff, key) => {
    if (eff[`${key}Quantity`] !== undefined) return q[eff[`${key}Quantity`]];
    if (eff[`${key}State`] !== undefined) return readState(eff[`${key}State`]);
    return eff[key];
  };
  const sendFrame = (frameName, ctx, immediateReply) => {
    const bytes = buildFrameBytes(profile.frames[frameName], ctx);
    if (immediateReply) wire(bytes);
    else wire.whenQuiet(() => wire(bytes));
  };

  const executeCommand = (cmd, frame, rxSpec, immediateReply = false) => {
    const argList = cmd.argList;
    const args = {};
    if (argList && argList.length) {
      const payloadOffset = rxSpec?.payloadOffset ?? 0;
      for (let i = 0; i < argList.length; i++) {
        const name = argList[i][0];
        const a = argList[i][1];
        const at = a.fromPayload ? payloadOffset + a.offset : a.offset;
        args[name] = decodeField(frame, at, { type: a.type, scale: a.scale, offset: a.valueOffset, clamp: a.clamp });
      }
    }
    const ctx = { q, p, args, rxFrame: frame, readState };
    const effects = cmd.effects;
    for (let i = 0; i < effects.length; i++) {
      const eff = effects[i];
      if (eff.check) {
        const val = 'arg' in eff.check ? args[eff.check.arg] : 'state' in eff.check ? readState(eff.check.state) : q[eff.check.quantity];
        const lo = resolveLimit(eff.check, 'min');
        const hi = resolveLimit(eff.check, 'max');
        const ok = (lo === undefined || val >= lo) && (hi === undefined || val <= hi);
        if (!ok) {
          if ((eff.onFail ?? 'unmodeled') === 'unmodeled') markUnmodeled(eff.reason ?? 'command argument out of range', { command: frame[rxSpec?.cmdOffset ?? 1], args });
          return;
        }
        continue;
      }
      if (eff.unmodeled) { markUnmodeled(eff.unmodeled, { bytes: frame }); return; }
      if ('set' in eff) {
        let next = 'fromArg' in eff ? args[eff.fromArg] : 'fromQuantity' in eff ? q[eff.fromQuantity] : eff.value;
        const lo = resolveLimit(eff, 'min');
        const hi = resolveLimit(eff, 'max');
        if (lo !== undefined && next < lo) next = lo;
        if (hi !== undefined && next > hi) next = hi;
        if (eff.target === 'quantity') q[eff.set] = next;
        else s[eff.set] = next;
        continue;
      }
      if ('step' in eff) {
        const cur = Number(s[eff.step] ?? 0);
        const lo = resolveLimit(eff, 'min') ?? -Infinity;
        const hi = resolveLimit(eff, 'max') ?? Infinity;
        let next = cur + eff.delta;
        if (eff.wrap) {
          if (next > hi) next = lo;
          else if (next < lo) next = hi;
        } else {
          next = clampNum(next, lo, hi);
        }
        s[eff.step] = next;
        continue;
      }
      if (eff.countRead) { reads++; continue; }
      if (eff.reply) { sendFrame(eff.reply, ctx, immediateReply); continue; }
    }
    if (cmd.reply) {
      reads++;
      sendFrame(cmd.reply, ctx, immediateReply);
    }
    io.mark();
  };

  /* ---------------- 帧解析（魔数头 + 定长 / 长度字节变长） ---------------- */
  const handleFramed = (frame) => {
    const rxSpec = profile.rx;
    commands++;
    let matched = null;
    const cmds = profile.commands;
    for (let i = 0; i < cmds.length; i++) {
      if (matchCommand(cmds[i], frame, rxSpec)) { matched = cmds[i]; break; }
    }
    io.emit('command', { bytes: frame, handled: Boolean(matched) });
    if (!matched) {
      markUnmodeled('command not in the UART descriptor command table', { command: frame[rxSpec.cmdOffset], bytes: frame });
      return;
    }
    executeCommand(matched, frame, rxSpec, false);
  };

  const feedFramed = (byte) => {
    const rxSpec = profile.rx;
    rxBuf.push(byte);
    for (;;) {
      const at = findHeaderStart(rxBuf, rxHead, rxSpec.header);
      if (at < 0) { rxBuf.length = 0; rxHead = 0; return; }
      rxHead = at;
      const avail = rxBuf.length - rxHead;
      if (avail < rxSpec.header.length) break;
      let total = rxSpec.length;
      if (rxSpec.lengthByte) {
        const lb = rxSpec.lengthByte;
        const need = lb.offset + FIELD_TYPES[lb.type].bytes;
        if (avail < need) break;
        const lenVal = decodeField(rxBuf, rxHead + lb.offset, { type: lb.type });
        if (lenVal < lb.min || lenVal > lb.max) {
          badFrames++;
          io.emit('bad-frame', { bytes: rxBuf.slice(rxHead, rxHead + need), reason: 'length out of range' });
          if (rxSpec.checksumError === 'unmodeled') markUnmodeled('invalid frame length byte', { length: lenVal });
          rxHead++;
          continue;
        }
        total = lenVal + lb.add;
      }
      if (avail < total) break;
      const candidate = rxBuf.slice(rxHead, rxHead + total);
      if (!verifyFrameIntegrity(candidate, rxSpec)) {
        badFrames++;
        io.emit('bad-frame', { bytes: candidate, reason: 'checksum or trailer mismatch' });
        if (rxSpec.checksumError === 'unmodeled') markUnmodeled('UART frame checksum mismatch', { bytes: candidate });
        rxHead++;
        continue;
      }
      rxHead += total;
      if (rxHead === rxBuf.length) { rxBuf.length = 0; rxHead = 0; }
      handleFramed(candidate);
    }
    if (rxHead > 64) { rxBuf = rxBuf.slice(rxHead); rxHead = 0; }
  };

  /* ---------------- Modbus RTU 寄存器映射与应答 ---------------- */
  const modbusReply = (addr, pdu) => {
    const out = new Array(pdu.length + 3);
    out[0] = addr;
    for (let i = 0; i < pdu.length; i++) out[i + 1] = pdu[i];
    const crc = crc16Modbus(out, 0, pdu.length + 1);
    out[pdu.length + 1] = crc & 0xff;
    out[pdu.length + 2] = (crc >> 8) & 0xff;
    wire(out);
  };

  const handleModbus = (frame) => {
    const mb = profile.modbus;
    if (frame.length < 4) {
      badFrames++;
      io.emit('bad-frame', { bytes: frame, reason: 'short Modbus RTU frame' });
      if (mb.checksumError === 'unmodeled') markUnmodeled('short Modbus RTU frame', { bytes: frame });
      return;
    }
    const crc = crc16Modbus(frame, 0, frame.length - 2);
    if ((crc & 0xff) !== frame[frame.length - 2] || ((crc >> 8) & 0xff) !== frame[frame.length - 1]) {
      badFrames++;
      io.emit('bad-frame', { bytes: frame, reason: 'Modbus CRC-16 mismatch' });
      if (mb.checksumError === 'unmodeled') markUnmodeled('Modbus CRC-16 mismatch', { bytes: frame });
      return;
    }
    const addr = frame[0];
    const fn = frame[1];
    const isBroadcast = addr === 0 && mb.acceptBroadcast;
    const addressed = addr === address || mb.acceptAny.includes(addr) || isBroadcast;
    if (!addressed) return;
    commands++;
    io.emit('modbus', { address: addr, function: fn });

    if ((fn === 0x03 || fn === 0x04) && mb.functions.includes(fn)) {
      if (isBroadcast) return;
      if (frame.length !== 8) { modbusReply(addr, [fn | 0x80, 0x03]); return; }
      const start = (frame[2] << 8) | frame[3];
      const quantity = (frame[4] << 8) | frame[5];
      if (quantity < 1 || quantity > 125) { modbusReply(addr, [fn | 0x80, 0x03]); return; }
      const byWord = fn === 0x03 ? mb.holdingByWord : mb.inputByWord;
      const byteCount = quantity * 2;
      const out = new Array(byteCount + 5);
      out[0] = addr;
      out[1] = fn;
      out[2] = byteCount;
      let lastEntry = null;
      for (let i = 0; i < quantity; i++) {
        const hit = byWord.get(start + i);
        if (!hit) { modbusReply(addr, [fn | 0x80, 0x02]); return; }
        const entry = hit.entry;
        if (entry !== lastEntry) {
          modbusTmp.length = 0;
          encodeFieldInto(modbusTmp, resolveValue(entry, sharedCtx), entry);
          lastEntry = entry;
        }
        const byteOff = hit.wordIdx * 2;
        out[3 + i * 2] = modbusTmp[byteOff];
        out[4 + i * 2] = modbusTmp[byteOff + 1];
      }
      const replyCrc = crc16Modbus(out, 0, byteCount + 3);
      out[byteCount + 3] = replyCrc & 0xff;
      out[byteCount + 4] = (replyCrc >> 8) & 0xff;
      reads++;
      wire(out);
      io.mark();
      return;
    }

    if (fn === 0x06 && mb.functions.includes(0x06)) {
      if (frame.length !== 8) { if (!isBroadcast) modbusReply(addr, [fn | 0x80, 0x03]); return; }
      const regAddr = (frame[2] << 8) | frame[3];
      const entry = mb.writableHolding.get(regAddr);
      if (!entry) { if (!isBroadcast) modbusReply(addr, [fn | 0x80, 0x02]); return; }
      const decoded = decodeField(frame, 4, entry);
      if ('state' in entry) s[entry.state] = decoded;
      else if ('quantity' in entry) q[entry.quantity] = decoded;
      if (!isBroadcast) modbusReply(addr, frame.slice(1, 6));
      io.mark();
      return;
    }

    const mbRx = { cmdOffset: 1, payloadOffset: 2 };
    let custom = null;
    const cmds = profile.commands;
    for (let i = 0; i < cmds.length; i++) {
      if (matchCommand(cmds[i], frame, mbRx)) { custom = cmds[i]; break; }
    }
    if (custom) {
      executeCommand(custom, frame, mbRx, true);
      return;
    }

    if (!isBroadcast) modbusReply(addr, [fn | 0x80, 0x01]);
    markUnmodeled('Modbus function code not supported by descriptor', { function: fn, bytes: frame });
  };

  const armModbusTimer = (due) => {
    modbusDue = due;
    if (modbusTimer && due >= modbusArmedDue) return;
    modbusTimer?.();
    modbusArmedDue = due;
    modbusTimer = later(due - io.nowUs(), () => {
      modbusTimer = null;
      if (modbusDue > due) { armModbusTimer(modbusDue); return; }
      const frame = modbusBuf;
      modbusBuf = [];
      handleModbus(frame);
    });
  };

  const feedModbus = (byte) => {
    modbusBuf.push(byte);
    armModbusTimer(io.nowUs() + t35Us());
  };

  const onByte = (byte) => {
    if (profile.modbus) feedModbus(byte);
    else if (profile.rx) feedFramed(byte);
    else markUnmodeled('device has no incoming UART command protocol', { byte });
  };

  /* ---------------- 周期主动上报 ---------------- */
  const sendPeriodic = () => {
    const per = profile.periodic;
    if (!per) return;
    if (checkCondition(per.when, sharedCtx)) {
      const bytes = buildFrameBytes(profile.frames[per.frame], sharedCtx);
      frames++;
      wire(bytes);
      io.mark();
    }
  };

  const schedulePeriodic = () => {
    const per = profile.periodic;
    if (!per) return;
    const stepUs = (spec.hasIntervalParam ? intervalMs : per.intervalMs) * 1000;
    const firstUs = (spec.hasIntervalParam ? intervalMs : per.firstDelayMs) * 1000;
    const due = t0 + firstUs + tickIndex * stepUs;
    periodicTimer = later(due - io.nowUs(), () => {
      periodicTimer = null;
      sendPeriodic();
      tickIndex++;
      schedulePeriodic();
    });
  };

  const boot = () => {
    resetVolatile();
    rxBuf = [];
    rxHead = 0;
    modbusBuf = [];
    t0 = io.nowUs();
    tickIndex = 0;
    schedulePeriodic();
  };
  boot();

  const validateSetValue = (key, rawVal) => {
    const def = spec.quantities[key];
    if (def.type === 'boolean') {
      if (typeof rawVal !== 'boolean') throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (${spec.type}): set ${key} = ${JSON.stringify(rawVal)} must be boolean`, { exit: EXIT.USAGE });
      return rawVal;
    }
    if (typeof rawVal !== 'number' || !Number.isFinite(rawVal) || (def.integer && !Number.isInteger(rawVal)) || rawVal < def.min || rawVal > def.max) {
      throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (${spec.type}): set ${key} = ${JSON.stringify(rawVal)} is outside ${def.min}..${def.max}`, { exit: EXIT.USAGE });
    }
    return rawVal;
  };

  const quantityKeys = Object.keys(spec.quantities);
  const visibleStateKeys = Object.entries(spec.states).filter(([, def]) => !def.hidden).map(([k]) => k);
  const visibleDerivedKeys = Object.entries(spec.derived).filter(([, def]) => !def.hidden).map(([k]) => k);
  const state = () => {
    const out = { baud: activeBaud };
    if (spec.models) out.model = model;
    if (spec.hasAddress) out.address = address;
    if (spec.hasIntervalParam) out.intervalMs = intervalMs;
    for (let i = 0; i < quantityKeys.length; i++) { const k = quantityKeys[i]; out[k] = q[k]; }
    for (let i = 0; i < visibleStateKeys.length; i++) { const k = visibleStateKeys[i]; out[k] = s[k]; }
    for (let i = 0; i < visibleDerivedKeys.length; i++) { const k = visibleDerivedKeys[i]; out[k] = evaluateDerived(k); }
    out.frames = frames;
    out.reads = reads;
    out.commands = commands;
    out.badFrames = badFrames;
    out.unmodeled = unmodeled;
    return out;
  };
  let pubState = state;
  if (spec.published.length) {
    const visStates = new Set(visibleStateKeys);
    const visDerived = new Set(visibleDerivedKeys);
    const qSet = new Set(quantityKeys);
    const pubGetters = spec.published.map(({ path: k }) => {
      if (k === 'baud') return [k, () => activeBaud];
      if (k === 'model' && spec.models) return [k, () => model];
      if (k === 'address' && spec.hasAddress) return [k, () => address];
      if (k === 'intervalMs' && spec.hasIntervalParam) return [k, () => intervalMs];
      if (k === 'frames') return [k, () => frames];
      if (k === 'reads') return [k, () => reads];
      if (k === 'commands') return [k, () => commands];
      if (k === 'badFrames') return [k, () => badFrames];
      if (k === 'unmodeled') return [k, () => unmodeled];
      if (visDerived.has(k)) return [k, () => evaluateDerived(k)];
      if (visStates.has(k)) return [k, () => s[k]];
      if (qSet.has(k)) return [k, () => q[k]];
      return [k, () => undefined];
    });
    pubState = () => {
      const out = {};
      for (let i = 0; i < pubGetters.length; i++) {
        const g = pubGetters[i];
        out[g[0]] = g[1]();
      }
      return out;
    };
  }

  return {
    state,
    ...(spec.published.length ? { publish: publisher(spec.published, pubState) } : {}),
    power(on) {
      cancelAll();
      rxBuf = [];
      modbusBuf = [];
      if (on) boot();
      io.mark();
    },
    actions: {
      set(args) {
        let changed = false;
        for (let i = 0; i < quantityKeys.length; i++) {
          const k = quantityKeys[i];
          if (args[k] !== undefined) {
            q[k] = validateSetValue(k, args[k]);
            changed = true;
          }
        }
        if (changed) io.mark();
      },
    },
  };
}

/* ------------------------------------------------------------------ *
 *  设备定义工厂：内置设备 & 内联通用设备 uart-sensor
 * ------------------------------------------------------------------ */

const quantityParamSpec = (q) => (q.type === 'boolean' ? flag(q.default) : q.integer ? int(q.min, q.max, q.default) : num(q.min, q.max, q.default));

const quantityInputs = (spec) => Object.fromEntries(
  Object.entries(spec.quantities).map(([name, q]) => [name, input(quantityParamSpec(q), q.unit ?? null, q.description)]),
);

function uartObservations(spec) {
  const pubMap = new Map(spec.published.map((o) => [o.path, o]));
  const entry = (path, type, unit = null) => pubMap.get(path) ?? { path, type, unit };
  const list = [
    entry('baud', 'number', 'baud'),
    ...(spec.models ? [entry('model', 'string')] : []),
    ...(spec.hasAddress ? [entry('address', 'number')] : []),
    ...(spec.hasIntervalParam ? [entry('intervalMs', 'number', 'ms')] : []),
    ...Object.entries(spec.quantities).map(([k, q]) => entry(k, q.type, q.unit ?? null)),
    ...Object.entries(spec.states).filter(([, s]) => !s.hidden).map(([k, s]) => entry(k, s.type, s.unit ?? null)),
    ...Object.entries(spec.derived).filter(([, d]) => !d.hidden).map(([k, d]) => entry(k, d.type, d.unit ?? null)),
    ...observe({ number: 'frames reads commands badFrames unmodeled' }).map((o) => pubMap.get(o.path) ?? o),
  ];
  return [...new Map(list.map((o) => [o.path, o])).values()];
}

/** 纯数据 UART 描述符 → 具名内置设备定义。 */
export function describedUartDevice(descriptor) {
  const { spec, problems } = compileUartDescriptor(descriptor);
  if (problems.length) throw new Error(`UART descriptor ${descriptor?.type}: ${problems.join('; ')}`);
  const params = {
    ...(spec.models ? { model: oneOf(Object.keys(spec.models), spec.defaultModel) } : {}),
    baud: spec.baudByModel
      ? orModel(int(300, 2_000_000, spec.defaultBaud), 'serial baud rate; default follows the selected model')
      : int(300, 2_000_000, spec.defaultBaud),
    ...(spec.hasAddress ? { address: int(1, 247, spec.defaultAddress) } : {}),
    ...(spec.hasIntervalParam ? { intervalMs: int(10, 60_000, spec.defaultIntervalMs) } : {}),
    ...(spec.modeParam ? { mode: oneOf(spec.modeParam.values, spec.modeParam.default) } : {}),
    ...Object.fromEntries(Object.entries(spec.quantities).map(([k, q]) => [k, quantityParamSpec(q)])),
  };
  return {
    type: spec.type,
    chips: spec.chips,
    ...(spec.chipsBy ? { chipsBy: spec.chipsBy } : {}),
    needs: ['uart'],
    pins: ['tx', 'rx'],
    actions: Object.keys(spec.quantities).length ? ['set'] : [],
    params,
    setParams: quantityInputs(spec),
    observations: uartObservations(spec),
    create(io) {
      const initialQuantities = Object.fromEntries(Object.keys(spec.quantities).map((k) => [k, io.params[k]]));
      return createUartDescribed(spec, io, {
        model: io.params.model ?? null,
        baud: io.params.baud,
        address: io.params.address ?? spec.defaultAddress,
        intervalMs: io.params.intervalMs ?? spec.defaultIntervalMs,
        modeOverride: io.params.mode ?? null,
        initialQuantities,
      });
    },
  };
}

/* 电路内联描述符缓存与校验 */
const compiledCache = new WeakMap();
function compileInline(descriptor) {
  if (!isObject(descriptor)) return { spec: null, problems: ['descriptor must be an object'] };
  if (!compiledCache.has(descriptor)) compiledCache.set(descriptor, compileUartDescriptor(descriptor));
  return compiledCache.get(descriptor);
}

/* 区分 I2C/SPI 描述符（simDevices({descriptor: bh1750}) 时不误报 UART 错误） */
const isForeignDescriptor = (d) => isObject(d) && I2C_PROTOCOLS.has(d.protocol);

function inlineSpec(options) {
  const raw = options?.uartDescriptor ?? options?.descriptor;
  if (raw === undefined || (options?.uartDescriptor === undefined && isForeignDescriptor(raw))) return null;
  const { spec, problems } = compileInline(raw);
  if (problems.length) throw fail('SIM_CIRCUIT_INVALID', `descriptor: ${problems.join('; ')}`, { exit: EXIT.USAGE });
  return spec;
}

function inlineValueProblems(spec, values) {
  if (!isObject(values)) return 'values must be an object of initial quantity values';
  for (const [k, raw] of Object.entries(values)) {
    const q = spec.quantities[k];
    if (!q) return `values.${k} is not a quantity of ${spec.type} (${Object.keys(spec.quantities).join(', ') || 'none'})`;
    if (q.type === 'boolean') {
      if (typeof raw !== 'boolean') return `values.${k} = ${JSON.stringify(raw)} is not true | false`;
      continue;
    }
    const v = Number(raw);
    if (!Number.isFinite(v) || (q.integer && !Number.isInteger(v)) || v < q.min || v > q.max) {
      return `values.${k} = ${JSON.stringify(raw)} is outside ${q.min}..${q.max}`;
    }
  }
  return null;
}

export const uartSensor = {
  type: 'uart-sensor',
  needs: ['uart'],
  pins: ['tx', 'rx'],
  actions: ['set'],
  setParamsFrom: 'descriptor',
  setParams(options) { const spec = inlineSpec(options); return spec ? quantityInputs(spec) : {}; },
  observations(options) { const spec = inlineSpec(options); return spec ? uartObservations(spec) : []; },
  params: {
    descriptor: { ...any(), hint: 'UART descriptor object: type, baud, quantities, rx / modbus, frames, commands, periodic …' },
    baud: { default: null, required: false, parse: (v) => (v === null ? null : Number(v)), check: (v) => v === null || isIntRange(v, 300, 2_000_000), hint: 'serial baud rate; default: descriptor.baud (or 9600)' },
    address: { default: null, required: false, parse: (v) => (v === null ? null : Number(v)), check: (v) => v === null || isIntRange(v, 1, 247), hint: 'Modbus slave address 1..247; default: descriptor modbus.address' },
    values: { ...any({}), hint: 'initial quantity values by name, e.g. {"temperature": 25}' },
  },
  checkParams(params) {
    const { spec, problems } = compileInline(params.descriptor);
    if (problems.length) return `descriptor: ${problems.join('; ')}`;
    return inlineValueProblems(spec, params.values);
  },
  create(io) {
    const { spec } = compileInline(io.params.descriptor);
    const values = io.params.values ?? {};
    const initialQuantities = Object.fromEntries(
      Object.entries(spec.quantities).map(([k, q]) => [k, k in values ? (q.type === 'boolean' ? Boolean(values[k]) : Number(values[k])) : q.default]),
    );
    return createUartDescribed(spec, io, {
      model: spec.defaultModel,
      baud: io.params.baud,
      address: io.params.address ?? spec.defaultAddress,
      intervalMs: spec.defaultIntervalMs,
      modeOverride: null,
      initialQuantities,
    });
  },
};
