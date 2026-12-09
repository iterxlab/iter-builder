/**
 * [INPUT]: 依赖 ../define 的 address、num、any，./expr 的 evaluate、literal、refsOf、shapeProblems。
 * [OUTPUT]: 对外提供 compileDescriptor(descriptor) → {chip, problems}、addressKey(地址) → chipsBy 的地址键（'0x44'）、describedDevice(descriptor) → I2C 设备定义（内置描述文件用；带 chips 与按地址分的 chipsBy）、
 *           describedSpiDevice(descriptor) → 四线 SPI 设备定义（声明了 spi 的内置描述文件：同时有 I2C 的 type 加 -spi，没有 address 的只走 SPI、用 type 本身）、
 *           i2cSensor（type 'i2c-sensor'：电路里内联描述文件的通用 I2C 设备）、spiSensor（type 'spi-sensor'：电路里内联描述文件的通用四线 SPI 设备）。
 * [POS]: sim/devices/described 的引擎；“简单 I2C 传感器”只写一份描述文件（纯数据）就能仿真：物理量是参数与 set 动作，按描述文件的流水线编码成原始值，
 *        协议是两种形态之一——命令/应答（写命令字 [+ 参数字节] → 测量计时 → 读一帧，帧内字段可带 CRC）
 *        或寄存器指针（写指针后顺序读写，身份/只读/可写位/多字节大小端，按字节或按寄存器递增；写指针、读寄存器都可触发效果）；
 *        寄存器指针型可另走四线 SPI：头字节支持 1 或 2 字节（spi.addrBytes，大端/小端 spi.addrOrder），读写位、突发位、地址位由描述文件按位声明，数据字节与 I2C 共用同一套寄存器逻辑；
 *        SPI 可声明手册允许的几个模式（同一 CPHA 或同一采样沿，如模式 0 与 3）、首字节同步回传状态（spi.statusByte）与头字节期间的 MISO（headerMiso）、按寄存器定长切帧（framed、header.valid 与 resetBytes）与片选释放时的效果（onRelease），位翻转 SPI 下按模式的时钟相位逐位移出读数据（next 预看）。
 *        支持 SMBus PEC CRC-8（i2c.pec: true，poly = 0x07 覆盖地址头与收发字节）、变长读帧（readLenFrom：从首字节头、寄存器或表达式确定本次读取字节数）与引脚门控应答（gatePin: {pin, activeLevel}，门控未生效时 NACK / 忽略事务）。
 *        物理量可以是开关量（type 'boolean'，如故障注入），set 改物理量后执行 onSet 效果（随时检测的条件）。
 *        pins 声明数字/PWM/模拟输出，pin.* 读取网络；stream 逐字节端口协议、STOP 效果与 published 状态输出同样来自数据，无 quantities 的芯片不公开 set。
 *        引擎只认数据：寄存器（整数）、标签（字面量）、测量（时长、采样方式、捕获量、字段）、运行器（单次 / 连续 / 周期，可时钟延展）、帧、槽（answer 是读头看到的应答）、
 *        效果（改寄存器、启停测量、装帧、忙、复位、拒绝、条件）、状态投影；芯片差异全部在描述文件里，这里没有任何芯片分支。
 *        未上电、reset 脚有效、描述文件的 nack 条件为真时地址头 NACK；忙期间（上电、复位、命令规定的恢复时间）命令照常应答但丢弃，手册只给上限的忙（busy bound 'max'）之内来的命令照常执行并计 unmodeled {reason, command, atUs, maxUs}；读头在没有应答可读时按描述文件 NACK 或给空闲帧；
 *        命令表里没有的命令码（没声明 command.unknown 时）、寄存器表里没有的地址计 unmodeled 并发事件（HOST_CONTRACT §9.1；手册定义了表外读出值的芯片声明 pointer.unmappedRead: 'fill'，读不计），状态投影总带 unmodeled；
 *        超量程由编码流水线的钳位表达（数据手册的饱和值），set 的取值超出参数规格按用法错误失败。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { address as addressSpec, any, flag, input, num, observe, publisher, publishes, SET_ENVELOPE } from '../define.mjs';
import { evaluate, isRef, literal, refsOf, shapeProblems } from './expr.mjs';
import { descriptorPins } from './pins.mjs';

const NAME = /^[A-Za-z_]\w*$/;
const COUNTERS = ['measurements', 'reads', 'ignored', 'writes', 'unmodeled'];
const REPEATS = ['once', 'continuous', 'periodic'];
const SAMPLES = ['end', 'mean'];
const PROTOCOLS = ['command', 'register', 'stream'];

/* ------------------------------------------------------------------ *
 *  编译：把描述文件规范化（十六进制字符串 → 数字），并在固件启动前查出全部形状与引用问题
 * ------------------------------------------------------------------ */
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const int = (v) => literal(v);
const isInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

function compileCrc(raw, where, problems) {
  if (raw === undefined) return null;
  const crc = { width: 8, poly: int(raw.poly), init: int(raw.init ?? 0), xorOut: int(raw.xorOut ?? 0) };
  if (raw.width !== undefined && raw.width !== 8) problems.push(`${where}.crc: only CRC-8 is supported`);
  for (const key of ['poly', 'init', 'xorOut']) if (!isInt(crc[key], 0, 255)) problems.push(`${where}.crc.${key} must be a byte`);
  return crc;
}

function compileEffects(list, where, chip, problems) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) { problems.push(`${where} must be a list of effects`); return []; }
  return list.map((e, i) => compileEffect(e, `${where}[${i}]`, chip, problems));
}

/* 效果：恰好一个主键决定种类 */
const EFFECT_KINDS = ['reg', 'label', 'start', 'program', 'stop', 'slot', 'busy', 'reset', 'refuse', 'if', 'unmodeled'];

function compileEffect(e, where, chip, problems) {
  if (!isObject(e)) { problems.push(`${where} is not an effect object`); return { kind: 'none' }; }
  const kinds = EFFECT_KINDS.filter((k) => k in e);
  if (kinds.length !== 1) { problems.push(`${where} needs exactly one of ${EFFECT_KINDS.join(', ')}`); return { kind: 'none' }; }
  const kind = kinds[0];
  const expr = (value, w) => { chip.exprs.push([value, w]); return value; };
  switch (kind) {
    case 'reg':
      if (!(e.reg in chip.registers)) problems.push(`${where}: unknown register "${e.reg}"`);
      if (!('set' in e)) problems.push(`${where}: a register effect needs "set"`);
      return { kind, reg: e.reg, set: expr(e.set, `${where}.set`) };
    case 'label':
      if (!isObject(e.label)) problems.push(`${where}.label must be an object of literal values`);
      for (const k of Object.keys(e.label ?? {})) if (!(k in chip.labels)) problems.push(`${where}: unknown label "${k}"`);
      return { kind, label: e.label ?? {} };
    case 'start': {
      if (!NAME.test(String(e.start))) problems.push(`${where}: runner name ${JSON.stringify(e.start)} is not a name`);
      chip.runners.add(e.start);
      if (!(e.measure in chip.measurements)) problems.push(`${where}: unknown measurement "${e.measure}"`);
      if (!REPEATS.includes(e.repeat)) problems.push(`${where}: repeat must be one of ${REPEATS.join(', ')}`);
      if (e.repeat === 'periodic' && !(Number.isFinite(e.periodUs) && e.periodUs > 0)) problems.push(`${where}: a periodic runner needs periodUs > 0`);
      if (e.labels !== undefined && !isObject(e.labels)) problems.push(`${where}.labels must be an object of literal values`);
      for (const k of Object.keys(e.labels ?? {})) chip.runnerLabels.add(`${e.start}.${k}`);
      return {
        kind, runner: e.start, measure: e.measure, repeat: e.repeat, periodUs: e.periodUs, stretch: Boolean(e.stretch), labels: e.labels ?? {},
        onStart: compileEffects(e.onStart, `${where}.onStart`, chip, problems),
        done: compileEffects(e.done, `${where}.done`, chip, problems),
        then: compileEffects(e.then, `${where}.then`, chip, problems),
      };
    }
    /* 具名测量程序（programs）：程序之间可以互相启动（转换 → 等待 → 转换），用名字引用才写得出这种循环 */
    case 'program': chip.programRefs.push([e.program, where]); return { kind, program: e.program };
    case 'stop': chip.stops.push([e.stop, where]); return { kind, runner: e.stop };
    case 'slot': {
      const forms = ['frame', 'clear', 'from'].filter((k) => k in e);
      if (!NAME.test(String(e.slot)) || forms.length !== 1) problems.push(`${where}: a slot effect is {slot, frame} | {slot, clear: true} | {slot, from: <slot>}`);
      if ('frame' in e) chip.frameRefs.push([e.frame, where]);
      return { kind, slot: e.slot, frame: e.frame, clear: Boolean(e.clear), from: e.from };
    }
    case 'busy':
      if (!(Number.isFinite(e.busy) && e.busy >= 0)) problems.push(`${where}: busy must be microseconds >= 0`);
      if (e.bound !== undefined && e.bound !== 'max') problems.push(`${where}: busy bound is 'max' (the datasheet gives only an upper bound) or absent`);
      return { kind, us: e.busy, max: e.bound === 'max' };
    case 'reset': return { kind };
    case 'refuse': return { kind };
    case 'unmodeled':
      if (typeof e.unmodeled !== 'string' || !e.unmodeled) problems.push(`${where}.unmodeled needs a reason`);
      return { kind, reason: e.unmodeled };
    case 'if':
      return { kind, cond: expr(e.if, `${where}.if`), then: compileEffects(e.then, `${where}.then`, chip, problems), else: compileEffects(e.else, `${where}.else`, chip, problems) };
    default: return { kind: 'none' };
  }
}

function compileSpecs(raw, where, problems) {
  if (raw === undefined) return {};
  if (!isObject(raw)) { problems.push(`${where} must be an object`); return {}; }
  const out = {};
  for (const [name, s] of Object.entries(raw)) {
    if (!NAME.test(name)) problems.push(`${where}: "${name}" is not a name`);
    /* 开关量（故障注入这类“有 / 没有”的物理事实）：{type: 'boolean', default} */
    if (isObject(s) && s.type === 'boolean') {
      if (typeof s.default !== 'boolean') problems.push(`${where}.${name}: a boolean quantity needs default true | false`);
      if (s.description !== undefined && typeof s.description !== 'string') problems.push(`${where}.${name}.description must be a string`);
      out[name] = { type: 'boolean', default: s.default, unit: s.unit, description: s.description };
      continue;
    }
    const ok = isObject(s) && Number.isFinite(s.min) && Number.isFinite(s.max) && s.min <= s.max && Number.isFinite(s.default) && s.default >= s.min && s.default <= s.max;
    if (!ok) { problems.push(`${where}.${name} needs numeric min <= default <= max`); continue; }
    if (s.unit !== undefined && typeof s.unit !== 'string') problems.push(`${where}.${name}.unit must be a string`);
    if (s.description !== undefined && typeof s.description !== 'string') problems.push(`${where}.${name}.description must be a string`);
    out[name] = { min: s.min, max: s.max, default: s.default, unit: s.unit, description: s.description };
  }
  return out;
}

function compileReadLenFrom(raw, where, chip, problems) {
  if (raw === undefined) return null;
  if (raw === 'header') return { kind: 'header', mask: 0xff, shift: 0, offset: 0 };
  if (raw === null || typeof raw === 'boolean') {
    problems.push(`${where} must be "header", {header: true, mask?, shift?, offset?}, {register, mask?, shift?, offset?}, or a non-negative length expression`);
    return null;
  }
  if (isObject(raw) && !('lit' in raw)) {
    const keys = Object.keys(raw);
    const hasHeader = 'header' in raw;
    const hasReg = 'register' in raw;
    if (hasHeader === hasReg) {
      problems.push(`${where} object must specify exactly one of header: true or register`);
      return null;
    }
    if (hasHeader) {
      if (keys.some((k) => !['header', 'mask', 'shift', 'offset'].includes(k)) || raw.header !== true) {
        problems.push(`${where} header form must be {header: true, mask?, shift?, offset?}`);
        return null;
      }
      const mask = int(raw.mask ?? 0xff);
      const shift = raw.shift ?? 0;
      const offset = raw.offset ?? 0;
      if (!isInt(mask, 1, 255)) problems.push(`${where}.mask must be 1..255`);
      if (!isInt(shift, 0, 7)) problems.push(`${where}.shift must be 0..7`);
      if (!Number.isInteger(offset) || offset < 0) problems.push(`${where}.offset must be an integer >= 0`);
      return { kind: 'header', mask, shift, offset };
    }
    if (keys.some((k) => !['register', 'mask', 'shift', 'offset'].includes(k)) || typeof raw.register !== 'string' || !(raw.register in chip.registers)) {
      problems.push(`${where}: unknown or invalid register ${JSON.stringify(raw.register)}`);
      return null;
    }
    const mask = raw.mask === undefined ? null : int(raw.mask);
    const shift = raw.shift ?? 0;
    const offset = raw.offset ?? 0;
    if (mask !== null && (!Number.isInteger(mask) || mask < 1)) problems.push(`${where}.mask must be a positive integer`);
    if (!isInt(shift, 0, 31)) problems.push(`${where}.shift must be 0..31`);
    if (!Number.isInteger(offset) || offset < 0) problems.push(`${where}.offset must be an integer >= 0`);
    return { kind: 'register', register: raw.register, mask, shift, offset };
  }
  if (typeof raw === 'number' && (!Number.isInteger(raw) || raw < 0)) {
    problems.push(`${where} numeric literal must be an integer >= 0`);
    return null;
  }
  chip.exprs.push([raw, where]);
  return { kind: 'expr', expr: raw };
}

function compileFrame(name, raw, chip, problems) {
  const where = `frames.${name}`;
  if (!isObject(raw) || !Array.isArray(raw.fields) || !raw.fields.length) { problems.push(`${where} needs a non-empty fields list`); return null; }
  const fields = raw.fields.map((f, i) => {
    const w = `${where}.fields[${i}]`;
    if (!isObject(f) || !('value' in f)) { problems.push(`${w} needs a value`); return null; }
    if (!isInt(f.bytes ?? 1, 1, 4)) problems.push(`${w}.bytes must be 1..4`);
    if (f.order !== undefined && !['be', 'le'].includes(f.order)) problems.push(`${w}.order must be "be" or "le"`);
    if (f.name !== undefined && !NAME.test(f.name)) problems.push(`${w}.name is not a name`);
    if (f.name !== undefined) chip.fieldNames.add(f.name);
    chip.exprs.push([f.value, `${w}.value`]);
    return { name: f.name, value: f.value, bytes: f.bytes ?? 1, order: f.order ?? 'be' };
  });
  let event = null;
  if (raw.event !== undefined) {
    const e = raw.event;
    if (!isObject(e) || typeof e.kind !== 'string' || !['begin', 'complete'].includes(e.at) || !isObject(e.data ?? {})) problems.push(`${where}.event needs {kind, at: "begin" | "complete", data?}`);
    else {
      for (const [k, v] of Object.entries(e.data ?? {})) chip.exprs.push([v, `${where}.event.data.${k}`]);
      event = { kind: e.kind, at: e.at, data: e.data ?? {} };
    }
  }
  return { name, fields: fields.filter(Boolean), crc: compileCrc(raw.crc, where, problems), event, readLenFrom: compileReadLenFrom(raw.readLenFrom, `${where}.readLenFrom`, chip, problems) };
}

function compileMeasurement(name, raw, chip, problems) {
  const where = `measurements.${name}`;
  if (!isObject(raw) || !isObject(raw.fields)) { problems.push(`${where} needs timeUs and fields`); return null; }
  if (!SAMPLES.includes(raw.sample ?? 'end')) problems.push(`${where}.sample must be "end" or "mean"`);
  chip.exprs.push([raw.timeUs, `${where}.timeUs`]);
  for (const [k, v] of Object.entries(raw.capture ?? {})) { chip.captures.add(k); chip.exprs.push([v, `${where}.capture.${k}`]); }
  for (const [k, v] of Object.entries(raw.fields)) { chip.fieldNames.add(k); chip.exprs.push([v, `${where}.fields.${k}`]); }
  return { name, timeUs: raw.timeUs, sample: raw.sample ?? 'end', capture: raw.capture ?? {}, fields: raw.fields };
}

function compileCommands(raw, chip, problems) {
  const command = raw.command ?? {};
  if (!isInt(command.bytes, 1, 2)) problems.push('command.bytes must be 1 or 2');
  const list = Array.isArray(raw.commands) ? raw.commands : (problems.push('commands must be a list'), []);
  return {
    bytes: command.bytes,
    repeat: command.repeat === true,
    prelude: compileEffects(command.prelude, 'command.prelude', chip, problems),
    unknown: compileEffects(command.unknown, 'command.unknown', chip, problems),
    idle: raw.read?.idle ?? null,
    list: list.map((c, i) => {
      const where = `commands[${i}]`;
      const code = c.code === undefined ? undefined : int(c.code);
      const mask = c.mask === undefined ? undefined : int(c.mask);
      const match = c.match === undefined ? undefined : int(c.match);
      if ((code === undefined) === (mask === undefined)) problems.push(`${where} needs either code or mask + match`);
      if (mask !== undefined && match === undefined) problems.push(`${where} needs match with mask`);
      if (!isInt(c.args ?? 0, 0, 6)) problems.push(`${where}.args must be 0..6 data bytes after the command code`);
      return { code, mask, match, args: c.args ?? 0, do: compileEffects(c.do, `${where}.do`, chip, problems) };
    }),
  };
}

function compileRegisterMap(raw, chip, problems) {
  const pointer = raw.pointer ?? {};
  if (!isInt(pointer.bytes, 1, 2)) problems.push('pointer.bytes must be 1 or 2');
  const map = new Map();
  for (const [i, m] of (Array.isArray(raw.map) ? raw.map : (problems.push('map must be a list'), [])).entries()) {
    const where = `map[${i}]`;
    const at = int(m.at);
    if (!isInt(at, 0, 0xffff) || map.has(at)) { problems.push(`${where}.at must be a unique address`); continue; }
    if (!(m.register in chip.registers)) problems.push(`${where}: unknown register "${m.register}"`);
    if (!['r', 'rw', 'w'].includes(m.access ?? 'rw')) problems.push(`${where}.access must be r, rw or w`);
    if (!isInt(m.bytes ?? 1, 1, 4)) problems.push(`${where}.bytes must be 1..4`);
    if (!['word', 'byte'].includes(m.commit ?? 'word')) problems.push(`${where}.commit must be "word" (whole register at its last byte) or "byte" (each byte as it arrives)`);
    if (m.read !== undefined) chip.exprs.push([m.read, `${where}.read`]);
    if (m.writeWhen !== undefined) chip.exprs.push([m.writeWhen, `${where}.writeWhen`]);
    if (m.next !== undefined) chip.exprs.push([m.next, `${where}.next`]);
    const bytes = m.bytes ?? 1;
    map.set(at, {
      at, register: m.register, bytes, order: m.order ?? 'be', access: m.access ?? 'rw', read: m.read, commit: m.commit ?? 'word',
      writable: m.writable === undefined ? 2 ** (8 * bytes) - 1 : int(m.writable),
      writeWhen: m.writeWhen ?? true,
      /* 自增时这个寄存器之后的地址（手册的自增表不是简单加一时，如 MMA8451 的 06h → 00h、F_READ 跳过低字节）；不写按 pointer.increment */
      next: m.next,
      readLenFrom: compileReadLenFrom(m.readLenFrom, `${where}.readLenFrom`, chip, problems),
      onWrite: compileEffects(m.onWrite, `${where}.onWrite`, chip, problems),
      onRead: compileEffects(m.onRead, `${where}.onRead`, chip, problems),
      onPointer: compileEffects(m.onPointer, `${where}.onPointer`, chip, problems),
    });
  }
  if (!['next', 'register', 'none'].includes(pointer.increment ?? 'next')) problems.push('pointer.increment must be "next", "register" or "none"');
  const incrementWhen = pointer.incrementWhen ?? true;
  chip.exprs.push([incrementWhen, 'pointer.incrementWhen']);
  const wrap = int(pointer.wrap ?? 2 ** (8 * pointer.bytes));
  if (!isInt(wrap, 1, 2 ** (8 * pointer.bytes))) problems.push('pointer.wrap must fit the pointer address range');
  /* 表外地址的读：手册明写了读出什么（如 MAX31865“无效地址读 FFh”）时声明 unmappedRead: 'fill'，读出 fill、照常计 reads；
   * 没声明就是手册没说，计 unmodeled（HOST_CONTRACT §9.1）。表外地址的写不受它影响 */
  if (![undefined, 'fill'].includes(pointer.unmappedRead)) problems.push('pointer.unmappedRead must be "fill" (the datasheet defines reads outside the map) or absent');
  return { pointerBytes: pointer.bytes, increment: pointer.increment ?? 'next', incrementWhen, wrap, map, unmappedRead: pointer.unmappedRead ?? null };
}

function compilePins(raw, chip, problems) {
  if (raw === undefined) return {};
  if (!isObject(raw)) { problems.push('pins must be an object of named pin declarations'); return {}; }
  const result = {};
  for (const [key, d] of Object.entries(raw)) {
    const where = `pins.${key}`;
    if (!NAME.test(key) || ['sda', 'scl', 'mosi', 'miso', 'sck', 'cs', chip.resetPin?.pin, chip.gatePin?.pin].includes(key)) problems.push(`${where}: invalid or reserved pin name`);
    if (!isObject(d) || !['digital', 'pwm', 'analog'].includes(d.kind)) { problems.push(`${where}.kind must be digital, pwm or analog`); continue; }
    const fields = d.kind === 'digital' ? { drive: d.drive ?? null, pull: d.pull ?? null }
      : d.kind === 'analog' ? { volts: d.volts }
        : { periodUs: d.periodUs, on: d.on, off: d.off, originUs: d.originUs ?? 0, run: d.run ?? true, idle: d.idle ?? 0, high: d.high ?? 1, low: d.low ?? 0 };
    for (const [k, e] of Object.entries(fields)) chip.exprs.push([e, `${where}.${k}`]);
    result[key] = { kind: d.kind, ...fields, onChange: compileEffects(d.onChange, `${where}.onChange`, chip, problems) };
  }
  return result;
}

/* SPI 帧约定：片选有效期间前 1 或 2 字节（addrBytes）是头字（大端或小端 addrOrder），读写位、突发位、有效位与地址位的位置都由描述文件按位声明（mask + match、mask + shift），引擎不认任何芯片 */
const SPI_SHAPE = 'spi must be {mode: 0..3 | [modes], addrBytes?: 1 | 2, addrOrder?: "be" | "le", header: {order?: "be" | "le", read: {mask, match}, burst: {mask, match} | "always" | "none", address: {mask, shift?}, valid?: {mask, match}}, miso?: expression, headerMiso?: expression, statusByte?: expression, framed?: boolean, resetBytes?: {byte, count}, onRelease?: [effects]}';
function compileSpi(raw, chip, problems) {
  if (raw === undefined) return null;
  if (!isObject(raw) || !isObject(raw.header)) { problems.push(SPI_SHAPE); return null; }
  /* 手册允许的 SPI 模式：一个或两个极性不同的模式（同 CPHA 如 [1, 3]，或同采样沿如 [0, 3]/[1, 2]，位翻转按片选时 SCK 的电平定 CPOL 与对应 CPHA） */
  const modes = Array.isArray(raw.mode) ? raw.mode : [raw.mode];
  if (!modes.length || !modes.every((m) => isInt(m, 0, 3)) || new Set(modes).size !== modes.length) problems.push('spi.mode must be the datasheet SPI mode 0..3 (CPOL × 2 + CPHA), or a list of them');
  else if (new Set(modes.map((m) => m >> 1)).size !== modes.length) problems.push('spi.mode: the listed modes must have distinct clock polarities (CPOL)');
  const addrBytes = raw.addrBytes ?? 1;
  if (addrBytes !== 1 && addrBytes !== 2) problems.push('spi.addrBytes must be 1 or 2');
  if (raw.addrOrder !== undefined && !['be', 'le'].includes(raw.addrOrder)) problems.push('spi.addrOrder must be "be" or "le"');
  if (raw.header.order !== undefined && !['be', 'le'].includes(raw.header.order)) problems.push('spi.header.order must be "be" or "le"');
  if (raw.addrOrder !== undefined && raw.header.order !== undefined && raw.addrOrder !== raw.header.order) problems.push('spi.addrOrder and spi.header.order conflict');
  const addrOrder = raw.addrOrder ?? raw.header.order ?? 'be';
  const maxMask = addrBytes === 2 ? 0xffff : 0xff;
  const maxShift = addrBytes === 2 ? 15 : 7;
  const field = (f, where) => {
    const out = { mask: int(f?.mask), match: int(f?.match) };
    if (!isObject(f) || !isInt(out.mask, 1, maxMask) || !isInt(out.match, 0, maxMask) || (out.match & ~out.mask)) problems.push(`${where} must be {mask, match}: header-byte bits, match inside mask`);
    return out;
  };
  const h = raw.header;
  const read = field(h.read, 'spi.header.read');
  const burst = h.burst === 'always' || h.burst === 'none' ? h.burst : field(h.burst, 'spi.header.burst');
  const valid = h.valid === undefined ? null : field(h.valid, 'spi.header.valid');
  const address = { mask: int(h.address?.mask), shift: h.address?.shift ?? 0 };
  if (!isObject(h.address) || !isInt(address.mask, 1, maxMask) || !isInt(address.shift, 0, maxShift)) problems.push('spi.header.address must be {mask, shift?}: register address = (header & mask) >> shift');
  /* 读写位、突发位、有效位、地址位各占自己的位，重叠时同一个位有两种含义 */
  const masks = [read.mask, address.mask, ...(typeof burst === 'string' ? [] : [burst.mask]), ...(valid ? [valid.mask] : [])];
  if (masks.some((a, i) => masks.some((b, j) => i < j && (a & b)))) problems.push('spi.header: the read, burst and address bits overlap');
  const miso = raw.miso ?? null;
  if (miso !== null) chip.exprs.push([miso, 'spi.miso']);
  const headerMiso = raw.headerMiso ?? null;
  if (headerMiso !== null) chip.exprs.push([headerMiso, 'spi.headerMiso']);
  let statusByte = null;
  if (raw.statusByte !== undefined) {
    if (raw.statusByte === null) problems.push('spi.statusByte must be an expression evaluating to a byte');
    else { statusByte = raw.statusByte; chip.exprs.push([statusByte, 'spi.statusByte']); }
  }
  const framed = Boolean(raw.framed);
  if (framed && burst !== 'none') problems.push('spi.framed requires spi.header.burst: "none"');
  let resetBytes = null;
  if (raw.resetBytes !== undefined) {
    const rb = raw.resetBytes;
    const byte = int(rb?.byte); const count = int(rb?.count);
    if (!isObject(rb) || !isInt(byte, 0, 255) || !isInt(count, 1, 16)) problems.push('spi.resetBytes must be {byte: 0..255, count: 1..16}');
    else resetBytes = { byte, count };
  }
  /* 只描述了 I2C 含义的部分在 SPI 上没有定义：寄存器指针型以外的协议、一字节 SPI 头配两字节指针、地址头 NACK、写指针触发的效果 */
  if (chip.protocol !== 'register') problems.push('spi describes register-protocol chips only');
  if (chip.registerMap && addrBytes === 1 && chip.registerMap.pointerBytes !== 1) problems.push('spi: the header carries a one-byte register address; pointer.bytes must be 1');
  if (chip.nack.read !== null || chip.nack.write !== null) problems.push('spi: nack is an I2C address-header condition with no SPI meaning');
  if ([...(chip.registerMap?.map.values() ?? [])].some((m) => m.onPointer.length)) problems.push('spi: onPointer is an I2C pointer-write effect with no SPI meaning');
  if (chip.resetPin && ['mosi', 'miso', 'sck', 'cs'].includes(chip.resetPin.pin)) problems.push('resetPin cannot be an SPI pin');
  if (chip.gatePin && ['mosi', 'miso', 'sck', 'cs'].includes(chip.gatePin.pin)) problems.push('gatePin cannot be an SPI pin');
  const onRelease = compileEffects(raw.onRelease, 'spi.onRelease', chip, problems);
  /* 位翻转时的时钟相位：单模式固定；两模式时 CPOL 自动检测，同 CPHA 固定，同采样沿则 CPHA 跟随 CPOL（[0,3]）或反相（[1,2]） */
  const sameCpha = new Set(modes.map((m) => m & 1)).size === 1;
  const cpha = sameCpha ? (modes[0] & 1) : ((modes[0] >> 1) === (modes[0] & 1) ? 'cpol' : 'inv-cpol');
  const clock = { cpha, cpol: modes.length > 1 ? 'auto' : modes[0] >> 1 };
  return { modes, addrBytes, addrOrder, read, burst, valid, address, miso, headerMiso, statusByte, framed, resetBytes, onRelease, clock };
}

/* 引用检查：名字必须在描述文件里声明过；w./f. 只在测量或帧里有意义，名字查全体捕获量与字段 */
function refProblem(ref, chip) {
  if (['cmd', 'arg', 'v', 'now', 'last'].includes(ref)) return null;
  const [ns, a, b] = ref.split('.');
  const known = {
    q: () => a in chip.quantities, p: () => a in chip.params, r: () => a in chip.registers, l: () => a in chip.labels,
    c: () => COUNTERS.includes(a), w: () => chip.captures.has(a), f: () => chip.fieldNames.has(a),
    run: () => chip.runners.has(a) && (b === undefined || chip.runnerLabels.has(`${a}.${b}`)), reset: () => a === 'held' && chip.resetPin !== null,
    gate: () => a === 'active' && chip.gatePin !== null,
    pin: () => a in chip.pins,
  };
  return known[ns]() ? null : `unknown reference "${ref}"`;
}

/* I2C 地址的 chipsBy 键：两位十六进制、小写（'0x44'），与 address.allowed 一一对应 */
export const addressKey = (a) => `0x${a.toString(16).padStart(2, '0')}`;

/* chipsBy：订货型号决定 I2C 地址的芯片（SHT4x 的 -A/-B/-C、MCP4725 的 A0..A3），只能按 address 分：每个允许地址一个键，列出在这个地址上供货的型号；
 * 只写基本型号（不带订货后缀）的列在它能用的每个地址下。chips 必须正好是各键型号按出现顺序的并集。宿主按型号选设备的同时选定地址子集（HOST_CONTRACT §19） */
function chipsByAddress(chip, problems) {
  const by = chip.chipsBy;
  if (by === null) return;
  if (!isObject(by) || by.param !== 'address' || !isObject(by.values) || !chip.address) {
    problems.push('chipsBy must be {param: "address", values: {"0x44": [chips], ...}} on an I2C descriptor (the part number fixes the address)');
    return;
  }
  const keys = chip.address.allowed.map(addressKey);
  if (JSON.stringify(Object.keys(by.values).sort()) !== JSON.stringify([...keys].sort())) problems.push(`chipsBy.values needs exactly one key per allowed address: ${keys.join(', ')}`);
  if (!Object.values(by.values).every((list) => Array.isArray(list) && list.length && list.every((c) => chip.chips.includes(c)))) problems.push('chipsBy.values lists, for every address, chips that are in chips');
  if (JSON.stringify([...new Set(Object.values(by.values).flat())]) !== JSON.stringify(chip.chips)) problems.push('chips must be the union of chipsBy.values in order');
}

/** 编译描述文件：problems 为空才能用。 */
export function compileDescriptor(raw) {
  const problems = [];
  if (!isObject(raw)) return { chip: null, problems: ['a descriptor must be an object'] };
  const chip = {
    type: raw.type, title: raw.title, datasheet: raw.datasheet, chips: raw.chips ?? [], chipsBy: raw.chipsBy ?? null,
    quantities: compileSpecs(raw.quantities, 'quantities', problems),
    params: compileSpecs(raw.params, 'params', problems),
    registers: {}, labels: { ...(raw.labels ?? {}) }, measurements: {}, frames: {},
    exprs: [], runners: new Set(), runnerLabels: new Set(), stops: [], frameRefs: [], programRefs: [], captures: new Set(), fieldNames: new Set(), programs: {},
    resetPin: null, gatePin: null, i2c: { pec: false }, readLenFrom: null, powerUpUs: raw.powerUpUs ?? 0, fill: int(raw.fill ?? 0xff), protocol: raw.protocol, state: raw.state ?? null,
  };
  if (typeof raw.type !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(raw.type)) problems.push('type must be a lower-case name such as "sht3x"');
  const sheets = Array.isArray(raw.datasheet) ? raw.datasheet : [];
  if (!sheets.length || !sheets.every((d) => isObject(d) && typeof d.name === 'string' && typeof d.version === 'string' && Array.isArray(d.sections) && d.sections.length)) {
    problems.push('datasheet must list the public datasheet(s) the model follows: [{name, version, sections: [...]}]');
  }
  /* chips：逐条对照过这份数据手册、由本描述文件覆盖的芯片型号，进设备目录的 chips（HOST_CONTRACT §19，宿主按型号映射设备类型）；不写就是没有声明 */
  if (!Array.isArray(chip.chips) || !chip.chips.every((c) => typeof c === 'string' && c.trim() === c && c.length > 0) || new Set(chip.chips).size !== chip.chips.length) {
    problems.push('chips must be a list of distinct chip part numbers covered by the datasheet (e.g. ["MCP9808"])');
  }
  /* 没有 address 的描述文件只走 SPI（芯片没有 I2C 接口），必须声明 spi */
  if (raw.address === undefined && raw.spi !== undefined) chip.address = null;
  else {
    const addr = raw.address ?? {};
    chip.address = { default: int(addr.default), allowed: (addr.allowed ?? [addr.default]).map(int), hint: addr.hint };
    if (!chip.address.allowed.every((a) => isInt(a, 0x03, 0x77)) || !chip.address.allowed.includes(chip.address.default)) problems.push('address needs a 7-bit default that is among address.allowed (or no address and an spi section for an SPI-only chip)');
  }
  chipsByAddress(chip, problems);
  for (const name of Object.keys(chip.quantities)) {
    if (name in chip.params || name === 'address') problems.push(`"${name}" is declared twice`);
    if (SET_ENVELOPE.has(name)) problems.push(`quantities."${name}" is reserved by the set action envelope`);
  }
  for (const [name, r] of Object.entries(raw.registers ?? {})) {
    if (!NAME.test(name) || !isObject(r) || !Number.isFinite(int(r.reset ?? 0))) problems.push(`registers.${name} needs a numeric reset value`);
    chip.registers[name] = { reset: int(r?.reset ?? 0) };
  }
  for (const name of Object.keys(chip.labels)) if (!NAME.test(name)) problems.push(`labels: "${name}" is not a name`);
  if (!(Number.isFinite(chip.powerUpUs) && chip.powerUpUs >= 0)) problems.push('powerUpUs must be microseconds >= 0');
  if (!isInt(chip.fill, 0, 255)) problems.push('fill must be a byte');
  if (raw.resetPin !== undefined) {
    const p = raw.resetPin;
    chip.resetPin = { pin: p.pin, active: p.active ?? 0, pull: p.pull ?? null, minActiveUs: p.minActiveUs ?? 0, recoverUs: p.recoverUs ?? 0 };
    if (!NAME.test(String(p.pin)) || ['sda', 'scl'].includes(p.pin) || ![0, 1].includes(chip.resetPin.active)) problems.push('resetPin needs {pin, active: 0 | 1, pull?, minActiveUs?, recoverUs?}');
  }
  if (raw.gatePin !== undefined) {
    const g = raw.gatePin;
    const keysOk = isObject(g) && Object.keys(g).every((k) => ['pin', 'activeLevel', 'pull'].includes(k));
    const pullOk = g?.pull === undefined || g.pull === null || g.pull === 0 || g.pull === 1;
    if (!keysOk || !NAME.test(String(g.pin)) || ['sda', 'scl'].includes(g.pin) || ![0, 1].includes(g.activeLevel) || !pullOk) {
      problems.push('gatePin needs {pin, activeLevel: 0 | 1, pull?: 0 | 1 | null}');
    } else {
      if (chip.resetPin && chip.resetPin.pin === g.pin) problems.push('gatePin.pin cannot match resetPin.pin');
      chip.gatePin = { pin: g.pin, activeLevel: g.activeLevel, pull: g.pull ?? null };
    }
  }
  if (raw.i2c !== undefined) {
    if (!isObject(raw.i2c) || Object.keys(raw.i2c).some((k) => k !== 'pec')) problems.push('i2c must be {pec?: boolean}');
    else if (raw.i2c.pec !== undefined && typeof raw.i2c.pec !== 'boolean') problems.push('i2c.pec must be a boolean');
    else {
      chip.i2c = { pec: raw.i2c.pec === true };
      if (chip.i2c.pec && chip.address === null) problems.push('i2c.pec requires an I2C descriptor (address)');
    }
  }
  for (const [name, m] of Object.entries(raw.measurements ?? {})) chip.measurements[name] = compileMeasurement(name, m, chip, problems);
  for (const [name, f] of Object.entries(raw.frames ?? {})) chip.frames[name] = compileFrame(name, f, chip, problems);
  for (const [name, prog] of Object.entries(raw.programs ?? {})) {
    if (!isObject(prog) || !('start' in prog)) { problems.push(`programs.${name} must be a start effect`); continue; }
    chip.programs[name] = compileEffect(prog, `programs.${name}`, chip, problems);
  }
  chip.powerUp = compileEffects(raw.powerUp, 'powerUp', chip, problems);
  chip.pins = compilePins(raw.pins, chip, problems);
  chip.readLenFrom = compileReadLenFrom(raw.readLenFrom, 'readLenFrom', chip, problems);
  chip.onStop = compileEffects(raw.onStop, 'onStop', chip, problems);
  /* set 改了物理量之后立即执行（随时检测的条件，如过压故障位） */
  chip.onSet = compileEffects(raw.onSet, 'onSet', chip, problems);
  if (!PROTOCOLS.includes(raw.protocol)) problems.push(`protocol must be one of ${PROTOCOLS.join(', ')}`);
  if (raw.protocol === 'command') {
    chip.command = compileCommands(raw, chip, problems);
    if (chip.command.idle !== null) chip.frameRefs.push([chip.command.idle, 'read.idle']);
  }
  if (raw.protocol === 'register') chip.registerMap = compileRegisterMap(raw, chip, problems);
  if (raw.protocol === 'stream') {
    chip.stream = { read: raw.stream?.read, onRead: compileEffects(raw.stream?.onRead, 'stream.onRead', chip, problems), onWrite: compileEffects(raw.stream?.onWrite, 'stream.onWrite', chip, problems) };
    chip.exprs.push([chip.stream.read, 'stream.read']);
  }
  chip.nack = { read: null, write: null };
  if (raw.nack !== undefined) {
    if (!isObject(raw.nack) || Object.keys(raw.nack).some((k) => !['read', 'write'].includes(k))) problems.push('nack must be {read?: expression, write?: expression}');
    else for (const k of ['read', 'write']) if (k in raw.nack) { chip.nack[k] = raw.nack[k]; chip.exprs.push([raw.nack[k], `nack.${k}`]); }
  }
  chip.spi = compileSpi(raw.spi, chip, problems);
  if (chip.state !== null && !isObject(chip.state)) problems.push('state must be an object of expressions');
  /* 状态投影一律带 unmodeled 计数（HOST_CONTRACT §9.1）：描述文件没写这一项时补上，宿主不必按芯片猜去哪里找 */
  else if (chip.state !== null && !Object.hasOwn(chip.state, 'unmodeled')) chip.state = { ...chip.state, unmodeled: 'c.unmodeled' };
  for (const [k, v] of Object.entries(chip.state ?? {})) {
    if (k.includes('.')) problems.push(`state key "${k}" cannot contain "."; use an object value for nested state`);
    chip.exprs.push([v, `state.${k}`]);
  }
  chip.published = [];
  if (raw.published !== undefined) {
    const pub = raw.published;
    if (!isObject(pub) || typeof pub.kind !== 'string' || !isObject(pub.fields)) problems.push('published needs {kind, fields: {statePath: [type, description, unit?]}}');
    else {
      for (const [path, field] of Object.entries(pub.fields)) {
        if (!Object.hasOwn(chip.state ?? {}, path) || !Array.isArray(field) || !['number', 'boolean', 'string', 'mixed'].includes(field[0]) || typeof field[1] !== 'string') problems.push(`published.fields.${path}: needs a state path, type and description`);
      }
      if (!problems.length) chip.published = publishes(pub.kind, pub.fields);
    }
  }
  for (const [frame, where] of chip.frameRefs) if (!chip.frames[frame]) problems.push(`${where}: unknown frame "${frame}"`);
  for (const [name, where] of chip.programRefs) if (!chip.programs[name]) problems.push(`${where}: unknown program "${name}"`);
  for (const [runner, where] of chip.stops) if (!chip.runners.has(runner)) problems.push(`${where}: no effect ever starts runner "${runner}"`);
  for (const [value, where] of chip.exprs) {
    problems.push(...shapeProblems(value, where));
    for (const ref of refsOf(value)) { const p = refProblem(ref, chip); if (p) problems.push(`${where}: ${p}`); }
  }
  return { chip: problems.length ? null : chip, problems };
}

/* ------------------------------------------------------------------ *
 *  运行
 * ------------------------------------------------------------------ */
const CRC8_TABLES = new Map();
function crc8Table(poly) {
  let table = CRC8_TABLES.get(poly);
  if (!table) {
    table = new Uint8Array(256);
    for (let b = 0; b < 256; b++) {
      let c = b;
      for (let i = 0; i < 8; i++) c = c & 0x80 ? ((c << 1) ^ poly) & 0xff : (c << 1) & 0xff;
      table[b] = c;
    }
    CRC8_TABLES.set(poly, table);
  }
  return table;
}

function crc8(bytes, { poly, init, xorOut }) {
  const table = crc8Table(poly);
  let crc = init & 0xff;
  for (let i = 0; i < bytes.length; i++) crc = table[crc ^ bytes[i]];
  return (crc ^ xorOut) & 0xff;
}

const toBytes = (value, n, order) => {
  const out = new Array(n);
  if (order === 'le') {
    for (let i = 0; i < n; i++) out[i] = (value >>> (8 * i)) & 0xff;
  } else {
    for (let i = 0; i < n; i++) out[i] = (value >>> (8 * (n - 1 - i))) & 0xff;
  }
  return out;
};
const fromBytes = (bytes, order) => {
  let v = 0;
  if (order === 'le') {
    for (let i = bytes.length - 1; i >= 0; i--) v = v * 256 + bytes[i];
  } else {
    for (let i = 0; i < bytes.length; i++) v = v * 256 + bytes[i];
  }
  return v;
};

const REF_PARTS = new Map();
const EMPTY_CTX = Object.freeze({});
function parseRef(name) {
  let parts = REF_PARTS.get(name);
  if (!parts) {
    const dot1 = name.indexOf('.');
    const dot2 = dot1 >= 0 ? name.indexOf('.', dot1 + 1) : -1;
    parts = dot2 >= 0
      ? [name.slice(0, dot1), name.slice(dot1 + 1, dot2), name.slice(dot2 + 1)]
      : [name.slice(0, dot1), name.slice(dot1 + 1), undefined];
    REF_PARTS.set(name, parts);
  }
  return parts;
}

const SMBUS_CRC = { width: 8, poly: 0x07, init: 0x00, xorOut: 0x00 };
const EMPTY = { name: null, bytes: [], event: null, ctx: {} };

function createChip(chip, io, { bus, address, values, params }) {
  const q = { ...values };
  const p = { ...params };
  let r = {}; let l = {};
  const c = Object.fromEntries(COUNTERS.map((k) => [k, 0]));
  const runners = new Map(); const slots = new Map();
  let last = null; let readyAt = 0; let bounded = null;
  let cmdBuf = []; let out = EMPTY; let sent = 0;
  let pointer = 0; let ptrGot = 0; let wbuf = [];
  const pecOn = bus !== 'spi' && chip.i2c.pec;
  let pecBuf = []; let pecSent = false; let pecPending = null;
  let readRl = null; let readLimit = null; let readCount = 0;
  const rp = chip.resetPin && io.has(chip.resetPin.pin) ? chip.resetPin : null;
  const gp = chip.gatePin && io.has(chip.gatePin.pin) ? chip.gatePin : null;
  const gateOpen = () => gp === null || io.level(gp.pin) === gp.activeLevel;
  /* reset 脚：active = 引脚处于有效电平；held = 有效满 minActiveUs、芯片处于复位；pulse = 等满时长的定时器 */
  let active = false; let held = false; let activeAt = 0; let pulse = null;
  let pinDriver = null;
  let pinsDirty = false;
  let effectDepth = 0;
  const flushPins = () => {
    if (!pinsDirty || !pinDriver) return;
    pinsDirty = false;
    pinDriver.sync();
  };

  let curCtx = EMPTY_CTX;
  const resolveRef = (name) => {
    let value;
    if (name === 'cmd') value = curCtx.cmd;
    else if (name === 'v') value = curCtx.v;
    else if (name === 'arg') value = curCtx.arg;
    else if (name === 'now') value = io.nowUs();
    else if (name === 'last') value = last;
    else {
      const parts = parseRef(name);
      const ns = parts[0]; const a = parts[1]; const b = parts[2];
      switch (ns) {
        case 'q': value = (curCtx.q ?? q)[a]; break;
        case 'p': value = p[a]; break;
        case 'r': value = r[a]; break;
        case 'l': value = l[a]; break;
        case 'c': value = c[a]; break;
        case 'w': value = curCtx.w?.[a]; break;
        case 'f': value = curCtx.f?.[a]; break;
        case 'run': { const run = runners.get(a); value = b === undefined ? Boolean(run) : (run?.labels[b] ?? null); break; }
        case 'pin': flushPins(); value = pinDriver.read(a); break;
        case 'reset': value = held; break;
        case 'gate': value = gateOpen(); break;
        default: value = undefined;
      }
    }
    if (value === undefined) throw new Error(`${chip.type}: reference "${name}" has no value here (a descriptor uses it outside a measurement or command)`);
    return value;
  };
  const val = (expr, ctx = EMPTY_CTX) => {
    if (expr === null || typeof expr === 'number' || typeof expr === 'boolean') return expr;
    const prev = curCtx;
    curCtx = ctx;
    try { return evaluate(expr, resolveRef); }
    finally { curCtx = prev; }
  };
  const evalReadLen = (rl, firstByte = null) => {
    if (rl.kind === 'header') return Math.max(0, (((firstByte & rl.mask) >>> rl.shift) + rl.offset));
    if (rl.kind === 'register') {
      const raw = r[rl.register];
      const masked = rl.mask === null ? raw : (raw & rl.mask);
      return Math.max(0, ((masked >>> rl.shift) + rl.offset));
    }
    const v = Number(val(rl.expr));
    return Number.isFinite(v) && v >= 0 ? Math.trunc(v) : 0;
  };

  const resetValues = () => {
    r = Object.fromEntries(Object.entries(chip.registers).map(([k, reg]) => [k, reg.reset]));
    l = { ...chip.labels };
  };

  /* 帧：字段逐个编码，CRC 跟在每个字段之后；测量里装的帧记住采样值（事件按它报告），其余帧的 q 读当刻值 */
  const buildFrame = (name, ctx) => {
    const def = chip.frames[name];
    const f = { ...(ctx.f ?? {}) }; const bytes = [];
    for (const field of def.fields) {
      const value = val(field.value, { ...ctx, f });
      const part = toBytes(value, field.bytes, field.order);
      bytes.push(...part);
      if (def.crc) bytes.push(crc8(part, def.crc));
      if (field.name) f[field.name] = value;
    }
    return { name, bytes, event: def.event, ctx: { f, ...(ctx.q ? { q: ctx.q, w: ctx.w } : {}) } };
  };
  const fire = (frame) => {
    c.reads++;
    io.emit(frame.event.kind, Object.fromEntries(Object.entries(frame.event.data).map(([k, e]) => [k, val(e, frame.ctx)])));
  };

  /* 测量运行器：一个窗口 = 捕获量 + 定时器；均值采样在 set 时分段累计 */
  const stop = (name) => { runners.get(name)?.cancel(); runners.delete(name); };
  const stopAll = () => { for (const name of [...runners.keys()]) stop(name); };
  const arm = (run) => {
    const now = io.nowUs();
    run.w = Object.fromEntries(Object.entries(run.m.capture).map(([k, e]) => [k, val(e)]));
    run.windowUs = now; run.fromUs = now; run.sums = Object.fromEntries(Object.keys(q).map((k) => [k, 0]));
    const time = val(run.m.timeUs, { w: run.w });
    const delay = run.e.repeat === 'periodic' ? Math.max(0, run.startAt + run.count * run.e.periodUs + time - now) : time;
    run.cancel = io.after(delay, () => complete(run));
    runEffects(run.e.onStart, { w: run.w });
  };
  const start = (e) => {
    stop(e.runner);
    const run = { name: e.runner, e, m: chip.measurements[e.measure], labels: e.labels, startAt: io.nowUs(), count: 0, cancel: () => {} };
    runners.set(e.runner, run);
    arm(run);
  };
  const integrate = () => {
    const now = io.nowUs();
    for (const run of runners.values()) {
      if (run.m.sample !== 'mean') continue;
      for (const k of Object.keys(q)) run.sums[k] += q[k] * (now - run.fromUs);
      run.fromUs = now;
    }
  };
  const sampled = (run) => {
    if (run.m.sample !== 'mean') return { ...q };
    const now = io.nowUs(); const span = now - run.windowUs;
    return Object.fromEntries(Object.keys(q).map((k) => [k, span > 0 ? (run.sums[k] + q[k] * (now - run.fromUs)) / span : q[k]]));
  };
  function complete(run) {
    const ctx = { q: sampled(run), w: run.w };
    const f = {};
    for (const [k, e] of Object.entries(run.m.fields)) f[k] = val(e, { ...ctx, f });
    ctx.f = f;
    /* 没有字段的窗口只是计时（如两次转换之间的休眠），不算一次测量 */
    if (Object.keys(f).length) { c.measurements++; last = { ...f }; }
    runEffects(run.e.done, ctx);
    if (runners.get(run.name) !== run) return;
    if (run.e.repeat === 'once') { runners.delete(run.name); runEffects(run.e.then, ctx); return; }
    if (run.e.repeat === 'continuous') run.startAt = io.nowUs(); else run.count++;
    arm(run);
  }

  const resetAll = () => {
    stopAll(); slots.clear(); cmdBuf = []; pending = null; wbuf = []; out = EMPTY;
    pecBuf = []; pecSent = false; pecPending = null; readRl = null; readLimit = null; readCount = 0;
    resetValues();
  };
  const EFFECTS = {
    reg: (e, ctx) => { r[e.reg] = val(e.set, ctx); pinsDirty = true; },
    label: (e) => { Object.assign(l, e.label); },
    start: (e) => start(e),
    program: (e) => start(chip.programs[e.program]),
    stop: (e) => stop(e.runner),
    slot: (e, ctx) => {
      if (e.clear) slots.delete(e.slot);
      else if (e.from !== undefined) { const moved = slots.get(e.from); slots.delete(e.from); if (moved) slots.set(e.slot, moved); else slots.delete(e.slot); }
      else slots.set(e.slot, buildFrame(e.frame, ctx));
    },
    /* bound: 'max'：手册只给上限、也没写这段时间里芯片怎么回应，记下窗口，提前来的命令见 execute */
    busy: (e) => { readyAt = io.nowUs() + e.us; bounded = e.max ? { at: io.nowUs(), us: e.us } : null; },
    reset: () => resetAll(),
    refuse: (e, ctx) => { ctx.refused = true; },
    unmodeled: (e) => { c.unmodeled++; io.emit('unmodeled', { reason: e.reason }); },
    if: (e, ctx) => runEffects(val(e.cond, ctx) ? e.then : e.else, ctx),
  };
  function runEffects(list, ctx = EMPTY_CTX) {
    effectDepth++;
    try {
      for (let i = 0; i < list.length; i++) EFFECTS[list[i].kind](list[i], ctx);
    } finally {
      effectDepth--;
    }
    if (effectDepth === 0) {
      flushPins();
      if (chip.published.length) io.mark();
    }
  }

  /* 固件用到模型里没有的命令码 / 寄存器地址：计 unmodeled 并发事件，事件带原因与码 */
  const unmodeledAccess = (reason, detail) => { c.unmodeled++; io.emit('unmodeled', { reason, ...detail }); };

  /* ---------------- 命令/应答 ---------------- */
  const lookup = (code) => chip.command.list.find((x) => (x.code !== undefined ? x.code === code : (code & x.mask) === x.match));
  /* 命令执行：带参数的命令在参数字节收齐后才执行，arg 是参数字节按大端拼成的数 */
  const execute = (code, entry, arg) => {
    if (io.nowUs() < readyAt) {
      /* 只有上限的忙窗口：真片不慢于上限，提前来的命令按忙已结束照常执行，计 unmodeled 并给出早了多少（HOST_CONTRACT §9.1） */
      if (!bounded || readyAt !== bounded.at + bounded.us) { c.ignored++; return; }
      unmodeledAccess('command before the datasheet maximum busy time elapsed', { command: code, atUs: io.nowUs() - bounded.at, maxUs: bounded.us });
      readyAt = io.nowUs(); bounded = null;
    }
    const cmd = chip.command;
    const ctx = { cmd: code, arg };
    /* 命令表里没有的码：描述文件给了手册定义的反应（command.unknown，如 SHT3x 状态字的“命令未处理”位）就照做、计 ignored；
     * 没给就是模型不知道真片会怎样：不执行，计 unmodeled 并发事件（HOST_CONTRACT §9.1） */
    if (!entry) {
      if (cmd.unknown.length) { c.ignored++; runEffects(cmd.unknown, ctx); } else unmodeledAccess('command not in the datasheet command table', { command: code });
      return;
    }
    runEffects(cmd.prelude, ctx);
    runEffects(entry.do, ctx);
    pinDriver?.sync();
    if (cmd.repeat) cmdBuf = [];
    if (ctx.refused) c.ignored++;
  };
  /* 收参数中的命令：{code, entry, bytes}；写事务结束前没收齐就丢弃（计入 ignored） */
  let pending = null;
  const dropPending = () => { if (pending) { c.ignored++; pending = null; } };
  /* 地址头 NACK 条件（描述文件的 nack.read / nack.write，如测量进行中整片不应答） */
  const nacked = (write) => { const e = chip.nack[write ? 'write' : 'read']; return e !== null && Boolean(val(e)); };
  const stretching = () => [...runners.values()].some((run) => run.e.stretch);
  const commandDevice = {
    accept(write) {
      if (active || !gateOpen() || nacked(write)) return false;
      if (write) return true;
      /* SMBus Combined Read（写命令后未发写 PEC 直接 Repeated START 转读）：在此刻把待提交命令执行掉，再判是否有应答可读 */
      if (pecOn && pecPending !== null) {
        const p = pecPending; pecPending = null;
        execute(p.code, p.entry, p.arg);
      }
      return slots.has('answer') || stretching() || chip.command.idle !== null;
    },
    /* 写事务以 STOP 结束而参数或写 PEC 没收齐：命令丢弃（重复起始由 begin 处理） */
    end() {
      dropPending();
      if (pecPending) { c.ignored++; pecPending = null; }
      pecBuf = []; pecSent = false;
      runEffects(chip.onStop);
    },
    begin(write) {
      dropPending();
      if (write) {
        if (pecPending) { c.ignored++; pecPending = null; }
        cmdBuf = [];
        if (pecOn) pecBuf = [(address << 1) | 0];
        return;
      }
      if (pecOn) {
        pecBuf = pecBuf.length ? [...pecBuf, (address << 1) | 1] : [(address << 1) | 1];
        pecSent = false;
      }
      /* 时钟延展：读头早到时测量当场完成，延展不占仿真时间 */
      for (const run of [...runners.values()]) if (run.e.stretch) { run.cancel(); complete(run); }
      if (slots.has('answer')) { out = slots.get('answer'); slots.delete('answer'); } else out = buildFrame(chip.command.idle, {});
      const rl = (out.name ? chip.frames[out.name]?.readLenFrom : null) ?? chip.readLenFrom;
      if (rl) {
        const len = rl.kind === 'header' ? (out.bytes.length ? 1 + evalReadLen(rl, out.bytes[0]) : 0) : evalReadLen(rl);
        out = { ...out, bytes: Array.from({ length: len }, (_, i) => out.bytes[i] ?? chip.fill) };
      }
      sent = 0;
      if (out.event?.at === 'begin') fire(out);
    },
    write(byte) {
      if (active || !gateOpen()) return false;
      if (pecOn && pecPending) {
        const expected = crc8(pecBuf, SMBUS_CRC);
        const p = pecPending; pecPending = null;
        if (byte !== expected) { c.ignored++; io.emit('pec-error', { expected, got: byte }); return false; }
        pecBuf.push(byte);
        execute(p.code, p.entry, p.arg);
        return true;
      }
      if (pending) {
        if (pecOn) pecBuf.push(byte);
        pending.bytes.push(byte);
        if (pending.bytes.length === pending.entry.args) {
          const p = pending; pending = null;
          const arg = fromBytes(p.bytes, 'be');
          if (pecOn) pecPending = { code: p.code, entry: p.entry, arg };
          else execute(p.code, p.entry, arg);
        }
        return true;
      }
      if (cmdBuf.length >= chip.command.bytes) { c.ignored++; return true; }
      if (pecOn) pecBuf.push(byte);
      cmdBuf.push(byte);
      if (cmdBuf.length === chip.command.bytes) {
        const code = cmdBuf.reduce((v, b) => (v << 8) | b, 0);
        const entry = lookup(code);
        if (entry?.args) pending = { code, entry, bytes: [] };
        else if (pecOn) pecPending = { code, entry, arg: null };
        else execute(code, entry, null);
      }
      return true;
    },
    read() {
      if (sent < out.bytes.length) {
        const byte = out.bytes[sent++];
        if (pecOn) pecBuf.push(byte);
        if (sent === out.bytes.length && out.event?.at === 'complete') fire(out);
        return byte;
      }
      if (pecOn && !pecSent) { pecSent = true; return crc8(pecBuf, SMBUS_CRC); }
      return chip.fill;
    },
  };

  /* ---------------- 寄存器指针 ---------------- */
  const regs = chip.registerMap;
  /* 指针递增：next = 按字节地址跨过整个寄存器；register = 每个寄存器占一个地址（字寻址的芯片）；none = 不动 */
  const nextAddress = (at) => (regs.increment === 'none' || !val(regs.incrementWhen) ? at
    : regs.map.get(at)?.next !== undefined ? val(regs.map.get(at).next)
      : (at + (regs.increment === 'register' ? 1 : (regs.map.get(at)?.bytes ?? 1))) % regs.wrap);
  const registerBytes = (at, { peek = false } = {}) => {
    const m = regs.map.get(at);
    if (!m) {
      if (!peek && regs.unmappedRead !== 'fill') unmodeledAccess('register not in the datasheet register map', { register: at });
      return [chip.fill];
    }
    if (m.access === 'w') return [chip.fill];
    return toBytes(m.read === undefined ? r[m.register] : val(m.read), m.bytes, m.order);
  };
  /* 读出：寄存器在读到它的第一个字节时取值；读满它的最后一个字节后执行 onRead（读清标志位这类副作用） */
  const loadOut = (at) => ({ bytes: registerBytes(at), event: null, ctx: {}, at });
  /* 写入只改可写位；onWrite 的 v 是“照写的值”（只读位也按写入的样子，未写到的字节取寄存器当前值），一次性触发位（如 OS）由它判断 */
  const commit = (m, value, lanes = 2 ** (8 * m.bytes) - 1) => {
    if (m.access === 'r' || !val(m.writeWhen)) { c.ignored++; return; }
    const old = r[m.register];
    r[m.register] = ((old & ~(m.writable & lanes)) | (value & m.writable & lanes)) >>> 0;
    c.writes++;
    pinsDirty = true;
    runEffects(m.onWrite, { v: ((old & ~lanes) | (value & lanes)) >>> 0 });
    flushPins();
  };
  /* 数据字节：写进指针所指的寄存器 / 从它读出，两种总线共用（I2C 先收指针字节，SPI 的指针来自头字节） */
  const writeData = (byte) => {
    const m = regs.map.get(pointer);
    if (!m) { unmodeledAccess('register not in the datasheet register map', { register: pointer }); pointer = nextAddress(pointer); return; }
    wbuf.push(byte);
    /* 按字节提交：每个字节到达即落进它的字节位（大端第一个字节是最高字节） */
    if (m.commit === 'byte') {
      const shift = 8 * (m.order === 'le' ? wbuf.length - 1 : m.bytes - wbuf.length);
      commit(m, byte * 2 ** shift, 0xff * 2 ** shift);
    }
    if (wbuf.length === m.bytes) { if (m.commit === 'word') commit(m, fromBytes(wbuf, m.order)); wbuf = []; pointer = nextAddress(pointer); }
  };
  const readData = () => {
    if (sent >= out.bytes.length) { pointer = nextAddress(pointer); out = loadOut(pointer); sent = 0; }
    const byte = out.bytes[sent++];
    if (sent === out.bytes.length) { const m = regs.map.get(out.at); if (m && m.access !== 'w') runEffects(m.onRead, {}); }
    return byte;
  };
  const registerDevice = {
    accept: (write) => !active && gateOpen() && !nacked(write),
    begin(write) {
      if (pecPending) { c.ignored++; pecPending = null; }
      ptrGot = 0; wbuf = [];
      if (write) {
        if (pecOn) pecBuf = [(address << 1) | 0];
        return;
      }
      if (pecOn) {
        pecBuf = pecBuf.length ? [...pecBuf, (address << 1) | 1] : [(address << 1) | 1];
        pecSent = false;
      }
      out = loadOut(pointer); sent = 0; readCount = 0;
      readRl = regs.map.get(pointer)?.readLenFrom ?? chip.readLenFrom;
      readLimit = readRl ? (readRl.kind === 'header' ? null : evalReadLen(readRl)) : (pecOn ? out.bytes.length : null);
    },
    write(byte) {
      if (active || !gateOpen()) return false;
      if (pecOn && pecPending) {
        const expected = crc8(pecBuf, SMBUS_CRC);
        const p = pecPending; pecPending = null;
        if (byte !== expected) { c.ignored++; io.emit('pec-error', { expected, got: byte }); return false; }
        pecBuf.push(byte);
        if (p.m.commit === 'word') commit(p.m, fromBytes(p.bytes, p.m.order));
        else {
          p.bytes.forEach((b, idx) => {
            const shift = 8 * (p.m.order === 'le' ? idx : p.m.bytes - 1 - idx);
            commit(p.m, b * 2 ** shift, 0xff * 2 ** shift);
          });
        }
        pointer = nextAddress(pointer);
        return true;
      }
      if (ptrGot < regs.pointerBytes) {
        if (pecOn) pecBuf.push(byte);
        pointer = ptrGot ? ((pointer << 8) | byte) : byte; ptrGot++;
        /* 指针写满即执行该地址的 onPointer（如写指针触发测量） */
        if (ptrGot === regs.pointerBytes) runEffects(regs.map.get(pointer)?.onPointer ?? [], {});
        return true;
      }
      if (!pecOn) { writeData(byte); return true; }
      const m = regs.map.get(pointer);
      pecBuf.push(byte);
      if (!m) { unmodeledAccess('register not in the datasheet register map', { register: pointer }); pointer = nextAddress(pointer); return true; }
      wbuf.push(byte);
      if (wbuf.length === m.bytes) { pecPending = { m, bytes: wbuf }; wbuf = []; }
      return true;
    },
    read() {
      if (readLimit !== null && readCount >= readLimit) {
        if (pecOn && !pecSent) { pecSent = true; return crc8(pecBuf, SMBUS_CRC); }
        return chip.fill;
      }
      const byte = readData();
      readCount++;
      if (pecOn) pecBuf.push(byte);
      if (readRl?.kind === 'header' && readCount === 1) readLimit = 1 + evalReadLen(readRl, byte);
      return byte;
    },
    end() {
      if (pecPending) { c.ignored++; pecPending = null; }
      pecBuf = []; pecSent = false; readRl = null; readLimit = null; readCount = 0;
      runEffects(chip.onStop);
    },
  };

  /* ---------------- SPI（寄存器指针型） ----------------
   * 片选有效开始一次事务：前 addrBytes（1 或 2）字节按描述文件的位声明给出读写方向、是否突发与寄存器地址，之后每个字节是一个数据字节，
   * 读写与 I2C 共用同一套寄存器、可写位、递增与 onRead；没有突发时只传头字节所指的那一个寄存器（或 readLenFrom 指定的变长帧）。
   * 首字节期间若声明 statusByte 则同步回传状态字节，其余头字节按 headerMiso 驱动（缺省不驱动）；写数据期间不驱动 MISO；读数据只在描述文件的 miso 条件为真时驱动；没接 miso 的器件由世界层挡住，字节到不了 MCU。
   * gatePin 未处于有效电平时忽略片选与字节；手册没有定义、这里不编造的：MCU 的 SPI 模式与手册不符时芯片移进的位（整笔事务不受理）、没有突发位却继续时钟的字节（不写、不驱动），都计 unmodeled 并发事件。 */
  const spi = chip.spi;
  let tx = null;
  let resetRun = 0;
  const headerField = (b, f) => (b & f.mask) === f.match;
  const unmodeled = (reason) => { tx.lost = true; c.unmodeled++; io.emit('unmodeled', { reason }); };
  /* 读数据的下一个字节先“预看”（位翻转时它要在字节的时钟之前出现在 MISO 上），不推进指针也不触发 unmodeled；真正交付与 onRead 仍在 byte() 里执行 */
  const peekData = () => (sent < out.bytes.length ? out.bytes[sent] : registerBytes(nextAddress(pointer), { peek: true })[0]);
  const misoDriven = () => spi.miso === null || Boolean(val(spi.miso));
  const headerOut = (idx) => {
    if (!misoDriven()) return undefined;
    if (idx === 0 && spi.statusByte !== null) return val(spi.statusByte) & 0xff;
    if (spi.headerMiso !== null) return val(spi.headerMiso) & 0xff;
    return undefined;
  };
  const newTx = () => ({ header: true, headerBytes: [], read: false, burst: false, limit: 0, count: 0, lost: false, readRl: null, varLen: false });
  const spiDevice = {
    clock: spi?.clock,
    select(on) {
      if (!gateOpen()) { tx = null; wbuf = []; resetRun = 0; return; }
      tx = on ? newTx() : null; wbuf = []; resetRun = 0;
      /* 片选释放：手册写“CS 变高时生效”的动作（如 MAX31865 的单次转换） */
      if (!on && !active) runEffects(spi.onRelease);
    },
    next() {
      if (!tx || tx.lost || active || !gateOpen()) return undefined;
      if (tx.header) return headerOut(tx.headerBytes.length);
      if (!tx.read) return undefined;
      if (tx.varLen && tx.limit !== null && tx.count >= tx.limit) return tx.burst ? (misoDriven() ? chip.fill : undefined) : undefined;
      if (!tx.varLen && !tx.burst && tx.count === tx.limit) return undefined;
      const byte = peekData();
      return misoDriven() ? byte : undefined;
    },
    byte(b, mode) {
      if (!tx || tx.lost || active || !gateOpen()) return undefined;
      if (mode !== null && !spi.modes.includes(mode)) { unmodeled(`SPI mode ${mode}; the datasheet mode is ${spi.modes.join(' or ')}`); return undefined; }
      /* MOSI 上没有确定的数据（器件的 MOSI 脚悬空或接在 MCU 不驱动的线上）：头字节与写数据都无从解出，不编造 */
      if (b === null && (tx.header || !tx.read)) { unmodeled('no data on MOSI for the header or write byte'); return undefined; }
      if (spi.resetBytes) {
        resetRun = b === spi.resetBytes.byte ? resetRun + 1 : 0;
        if (resetRun === spi.resetBytes.count) {
          resetRun = 0;
          resetAll();
          runEffects(chip.powerUp);
          tx = newTx();
          return undefined;
        }
      }
      if (tx.header) {
        const hOut = headerOut(tx.headerBytes.length);
        tx.headerBytes.push(b);
        if (tx.headerBytes.length < spi.addrBytes) return hOut;
        const hdr = spi.addrBytes === 1 ? tx.headerBytes[0]
          : (spi.addrOrder === 'le' ? (tx.headerBytes[0] | (tx.headerBytes[1] << 8)) : ((tx.headerBytes[0] << 8) | tx.headerBytes[1]));
        tx.headerBytes = [];
        if (spi.valid && !headerField(hdr, spi.valid)) return hOut;
        tx.header = false;
        tx.read = headerField(hdr, spi.read);
        tx.burst = spi.burst === 'always' || (spi.burst !== 'none' && headerField(hdr, spi.burst));
        pointer = (hdr & spi.address.mask) >>> spi.address.shift;
        tx.count = 0;
        tx.readRl = tx.read ? (regs.map.get(pointer)?.readLenFrom ?? chip.readLenFrom) : null;
        tx.varLen = Boolean(tx.readRl);
        if (tx.read) { out = loadOut(pointer); sent = 0; }
        tx.limit = tx.readRl ? (tx.readRl.kind === 'header' ? null : evalReadLen(tx.readRl)) : (regs.map.get(pointer)?.bytes ?? 1);
        return hOut;
      }
      if (!tx.read) {
        if (!tx.burst && tx.count === tx.limit) { unmodeled('data bytes beyond the addressed register without the burst bit'); return undefined; }
        tx.count++;
        writeData(b);
        if (spi.framed && tx.count === tx.limit) { tx.header = true; tx.headerBytes = []; tx.count = 0; }
        return undefined;
      }
      if (tx.varLen && tx.limit !== null && tx.count >= tx.limit) {
        if (!tx.burst) { unmodeled('data bytes beyond the addressed register without the burst bit'); return undefined; }
        return misoDriven() ? chip.fill : undefined;
      }
      if (!tx.varLen && !tx.burst && tx.count === tx.limit) { unmodeled('data bytes beyond the addressed register without the burst bit'); return undefined; }
      tx.count++;
      const byte = readData();
      if (tx.readRl?.kind === 'header' && tx.count === 1) tx.limit = 1 + evalReadLen(tx.readRl, byte);
      if (spi.framed && tx.limit !== null && tx.count === tx.limit) { tx.header = true; tx.headerBytes = []; tx.count = 0; }
      return misoDriven() ? byte : undefined;
    },
  };

  const streamDevice = {
    accept: (write) => !active && gateOpen() && !nacked(write),
    write(v) { if (active || !gateOpen()) return false; c.writes++; runEffects(chip.stream.onWrite, { v }); pinDriver.sync(); return true; },
    read() { const v = val(chip.stream.read); c.reads++; runEffects(chip.stream.onRead, { v }); return v; },
    end() { runEffects(chip.onStop); },
  };
  if (bus === 'spi') io.spi(spiDevice);
  else io.i2c(address, { command: commandDevice, register: registerDevice, stream: streamDevice }[chip.protocol]);

  const stopPulse = () => { pulse?.(); pulse = null; };
  /* 进入复位：像上电复位一样清空，释放前地址头全部 NACK；释放后再经 recoverUs 才受理命令 */
  const hold = () => { stopPulse(); held = true; pinDriver?.power(false); resetAll(); readyAt = io.nowUs() + rp.recoverUs; };
  const release = () => { stopPulse(); active = false; held = false; resetAll(); pinDriver?.power(true); readyAt = io.nowUs() + rp.recoverUs; runEffects(chip.powerUp); };
  /* 上电：reset 脚若仍处于有效电平，芯片从复位开始，释放后才进入空闲 */
  const powerUp = () => {
    stopPulse(); held = false;
    active = rp !== null && io.level(rp.pin) === rp.active; activeAt = io.nowUs();
    if (active) hold(); else { resetAll(); pinDriver?.power(true); readyAt = io.nowUs() + chip.powerUpUs; runEffects(chip.powerUp); }
  };
  if (rp) {
    if (rp.pull !== null) io.wirePull(rp.pin, rp.pull);
    io.onPin(rp.pin, (level, us) => {
      if (level === rp.active) {
        if (active) return;
        active = true; activeAt = us;
        /* 没有精确边沿的引擎量不出脉宽：进入有效电平即复位 */
        if (!io.preciseEdges) hold();
        else pulse = io.after(Math.max(0, activeAt + rp.minActiveUs - io.nowUs()), hold);
        return;
      }
      if (!active) return;
      if (held || us - activeAt >= rp.minActiveUs) release();
      else { stopPulse(); active = false; }
    });
  }
  if (gp) {
    if (gp.pull !== null) io.wirePull(gp.pin, gp.pull);
    io.onPin(gp.pin, () => {
      if (!gateOpen()) { tx = null; wbuf = []; resetRun = 0; }
    });
  }
  pinDriver = descriptorPins(chip.pins, io, val, runEffects);
  powerUp();

  const defaultState = () => ({ ...q, ...r, ...l, ...c, measuring: runners.size > 0, raw: last });
  const stateEntries = chip.state ? Object.entries(chip.state) : null;
  const state = () => {
    if (!stateEntries) return defaultState();
    const out = {};
    for (let i = 0; i < stateEntries.length; i++) {
      const entry = stateEntries[i];
      out[entry[0]] = val(entry[1]);
    }
    return out;
  };
  let pubState = defaultState;
  if (chip.published.length && stateEntries) {
    const pubKeys = new Set(chip.published.map((o) => o.path));
    const pubEntries = stateEntries.filter(([k]) => pubKeys.has(k));
    pubState = () => {
      const out = {};
      for (let i = 0; i < pubEntries.length; i++) {
        const entry = pubEntries[i];
        out[entry[0]] = val(entry[1]);
      }
      return out;
    };
  }
  return {
    state,
    ...(chip.published.length ? { publish: publisher(chip.published, pubState) } : {}),
    power: (on) => {
      if (on) { powerUp(); return; }
      stopPulse(); stopAll(); slots.clear(); active = false; held = false; tx = null; resetRun = 0; pinDriver.power(false);
    },
    actions: {
      set: (a) => {
        const changed = Object.keys(q).filter((k) => a[k] !== undefined);
        if (!changed.length) return;
        integrate();
        for (const k of changed) q[k] = chip.quantities[k].type === 'boolean' ? Boolean(a[k]) : Number(a[k]);
        runEffects(chip.onSet);
        pinDriver.sync();
      },
    },
  };
}

/* ------------------------------------------------------------------ *
 *  设备定义
 * ------------------------------------------------------------------ */
const quantitySpec = (s) => (s.type === 'boolean' ? flag(s.default) : num(s.min, s.max, s.default));

const quantityInputs = (chip) => Object.fromEntries(Object.entries(chip.quantities).map(([name, spec]) =>
  [name, input(quantitySpec(spec), spec.unit ?? null, spec.description ?? `Input quantity "${name}" of ${chip.type}.`)],
));

const BOOLEAN_OPS = new Set(['bool', 'not', 'eq', 'ne', 'lt', 'le', 'gt', 'ge']);
const NUMBER_OPS = new Set(['sub', 'mul', 'div', 'min', 'max', 'clamp', 'round', 'floor', 'ceil', 'trunc', 'abs', 'sqrt', 'pow', 'log2', 'ln', 'exp', 'and', 'or', 'xor', 'andNot', 'shl', 'shr', 'signed', 'twos']);
const valueType = (value) => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
const commonType = (types) => {
  const present = new Set(types.filter((type) => type !== 'null'));
  return present.size === 1 ? [...present][0] : 'mixed';
};
function expressionType(expr, chip) {
  if (Array.isArray(expr)) {
    let type = expressionType(expr[0], chip);
    for (const [op, ...args] of expr.slice(1)) {
      if (BOOLEAN_OPS.has(op)) type = 'boolean';
      else if (NUMBER_OPS.has(op)) type = 'number';
      else if (op === 'if') type = commonType(args.map((arg) => expressionType(arg, chip)));
      else if (op === 'else') type = commonType([type, expressionType(args[0], chip)]);
      else if (op === 'table') type = Array.isArray(args[0]?.lit) ? commonType(args[0].lit.map(valueType)) : 'mixed';
      else if (op === 'add') type = type === 'string' || expressionType(args[0], chip) === 'string' ? 'string'
        : type === 'number' && expressionType(args[0], chip) === 'number' ? 'number' : 'mixed';
    }
    return type;
  }
  if (isRef(expr)) {
    if (/^q\./.test(expr) && chip?.quantities[expr.split('.')[1]]?.type === 'boolean') return 'boolean';
    if (/^(?:q|p|c)\./.test(expr) || ['cmd', 'arg', 'v', 'now'].includes(expr)) return 'number';
    if (/^run\.[^.]+$/.test(expr) || expr === 'reset.held' || expr === 'gate.active') return 'boolean';
    if (expr === 'last') return 'object';
    return 'mixed';
  }
  return valueType(expr && typeof expr === 'object' && 'lit' in expr ? expr.lit : literal(expr));
}

function chipObservations(chip) {
  if (chip.state) return Object.entries(chip.state).map(([path, expr]) => (chip.published.find((o) => o.path === path) ?? {
    path, type: commonType([expressionType(expr, chip)]),
    unit: expr === 'now' ? 'µs' : typeof expr === 'string' && expr.startsWith('q.') ? chip.quantities[expr.split('.')[1]].unit ?? null : null,
    ...(refsOf(expr).includes('now') ? { requiresControlledClock: true } : {}),
  }));
  const observations = [
    ...Object.entries(chip.quantities).map(([path, spec]) => ({ path, type: spec.type === 'boolean' ? 'boolean' : 'number', unit: spec.unit ?? null })),
    // A descriptor can assign an expression to a register or label, including a Boolean or literal.
    ...[...Object.keys(chip.registers), ...Object.keys(chip.labels)].map((path) => ({ path, type: 'mixed', unit: null })),
    ...observe({ number: COUNTERS.join(' '), boolean: 'measuring', object: 'raw' }),
  ];
  return [...new Map(observations.map((entry) => [entry.path, entry])).values()];
}

const addressParam = (chip) => ({
  ...addressSpec(chip.address.default),
  check: (v) => chip.address.allowed.includes(v),
  hint: chip.address.hint ?? chip.address.allowed.map((a) => `0x${a.toString(16)}`).join(' | '),
});

const pick = (source, names) => Object.fromEntries(names.map((k) => [k, source[k]]));

/** 内置描述文件 → 设备定义：参数 = 地址 + 物理量 + 常量参数，动作 set 改物理量。 */
export function describedDevice(descriptor) {
  const { chip, problems } = compileDescriptor(descriptor);
  if (problems.length) throw new Error(`descriptor ${descriptor?.type}: ${problems.join('; ')}`);
  if (chip.address === null) throw new Error(`descriptor ${chip.type} is SPI-only (no address); use describedSpiDevice`);
  return {
    type: chip.type, chips: chip.chips, ...(chip.chipsBy ? { chipsBy: chip.chipsBy } : {}), needs: ['i2c', ...pinNeeds(chip)], pins: ['sda', 'scl'], optionalPins: [...Object.keys(chip.pins), ...(chip.resetPin ? [chip.resetPin.pin] : []), ...(chip.gatePin ? [chip.gatePin.pin] : [])], actions: Object.keys(chip.quantities).length ? ['set'] : [],
    setParams: quantityInputs(chip), observations: chipObservations(chip),
    params: {
      address: addressParam(chip),
      ...Object.fromEntries(Object.entries(chip.quantities).map(([k, s]) => [k, quantitySpec(s)])),
      ...Object.fromEntries(Object.entries(chip.params).map(([k, s]) => [k, quantitySpec(s)])),
    },
    create: (io) => createChip(chip, io, {
      bus: 'i2c', address: io.params.address, values: pick(io.params, Object.keys(chip.quantities)), params: pick(io.params, Object.keys(chip.params)),
    }),
  };
}

const pinNeeds = (chip) => [...new Set(Object.values(chip.pins).flatMap((p) => p.kind === 'analog' ? ['adc'] : ['gpio-in', 'gpio-out']))];

/** 声明了 spi 的内置描述文件 → 四线 SPI 设备定义：同时有 I2C 的芯片 type 加 -spi（与手写的 bmp280-spi 同一命名），只有 SPI 的芯片（没有 address）就用 type 本身；
 *  同一份寄存器、物理量与状态，没有 I2C 地址。 */
export function describedSpiDevice(descriptor) {
  const { chip, problems } = compileDescriptor(descriptor);
  if (problems.length) throw new Error(`descriptor ${descriptor?.type}: ${problems.join('; ')}`);
  if (!chip.spi) throw new Error(`descriptor ${chip.type} declares no spi section`);
  return {
    /* 寄存器指针型 SPI 靠 MOSI 上的头字节寻址，mosi 必接；sck 定总线、cs 定事务 */
    type: chip.address === null ? chip.type : `${chip.type}-spi`, chips: chip.chips, needs: ['spi', ...pinNeeds(chip)], pins: ['mosi', 'sck', 'cs'], optionalPins: ['miso', ...Object.keys(chip.pins), ...(chip.resetPin ? [chip.resetPin.pin] : []), ...(chip.gatePin ? [chip.gatePin.pin] : [])], actions: Object.keys(chip.quantities).length ? ['set'] : [],
    setParams: quantityInputs(chip), observations: chipObservations(chip),
    params: {
      ...Object.fromEntries(Object.entries(chip.quantities).map(([k, s]) => [k, quantitySpec(s)])),
      ...Object.fromEntries(Object.entries(chip.params).map(([k, s]) => [k, quantitySpec(s)])),
    },
    create: (io) => createChip(chip, io, {
      bus: 'spi', address: null, values: pick(io.params, Object.keys(chip.quantities)), params: pick(io.params, Object.keys(chip.params)),
    }),
  };
}

/* 电路里内联的描述文件：同一个对象只编译一次 */
const compiled = new WeakMap();
const compileOnce = (descriptor) => {
  if (!isObject(descriptor)) return { chip: null, problems: ['descriptor must be an object'] };
  if (!compiled.has(descriptor)) compiled.set(descriptor, compileDescriptor(descriptor));
  return compiled.get(descriptor);
};

const inlineChip = (options) => {
  if (options?.descriptor === undefined) return null;
  const { chip, problems } = compileOnce(options.descriptor);
  if (problems.length) throw fail('SIM_CIRCUIT_INVALID', `descriptor: ${problems.join('; ')}`, { exit: EXIT.USAGE });
  if (chip.address === null) return null;
  const problem = Object.keys(chip.pins).length ? 'pin-driving descriptors must be registered as a built-in device with declared wiring'
    : chip.resetPin && chip.resetPin.pin !== 'rst' ? 'an inline descriptor names its reset pin "rst" (the i2c-sensor wiring)'
      : chip.gatePin && chip.gatePin.pin !== 'gate' ? 'an inline descriptor names its gate pin "gate" (the i2c-sensor wiring)' : null;
  if (problem) throw fail('SIM_CIRCUIT_INVALID', `descriptor: ${problem}`, { exit: EXIT.USAGE });
  return chip;
};

const inlineSpiChip = (options) => {
  if (options?.descriptor === undefined) return null;
  const { chip, problems } = compileOnce(options.descriptor);
  if (problems.length) throw fail('SIM_CIRCUIT_INVALID', `descriptor: ${problems.join('; ')}`, { exit: EXIT.USAGE });
  if (!chip.spi) return null;
  const problem = Object.keys(chip.pins).length ? 'pin-driving descriptors must be registered as a built-in device with declared wiring'
    : chip.resetPin && chip.resetPin.pin !== 'rst' ? 'an inline SPI descriptor names its reset pin "rst" (the spi-sensor wiring)'
      : chip.gatePin && chip.gatePin.pin !== 'gate' ? 'an inline SPI descriptor names its gate pin "gate" (the spi-sensor wiring)' : null;
  if (problem) throw fail('SIM_CIRCUIT_INVALID', `descriptor: ${problem}`, { exit: EXIT.USAGE });
  return chip;
};

/* values 里的名字必须是描述文件声明的物理量或常量参数，取值在各自规格内 */
function valueProblems(chip, values) {
  if (!isObject(values)) return 'values must be an object of quantity and parameter values';
  const specs = { ...chip.quantities, ...chip.params };
  for (const [k, raw] of Object.entries(values)) {
    const s = specs[k];
    if (!s) return `values.${k} is not a quantity or parameter of ${chip.type} (${Object.keys(specs).join(', ') || 'none'})`;
    if (s.type === 'boolean') { if (typeof raw !== 'boolean') return `values.${k} = ${JSON.stringify(raw)} is not true | false`; continue; }
    const v = Number(raw);
    if (!(Number.isFinite(v) && v >= s.min && v <= s.max)) return `values.${k} = ${JSON.stringify(raw)} is outside ${s.min}..${s.max}`;
  }
  return null;
}

const numbers = (values) => Object.fromEntries(Object.entries(values).map(([k, v]) => [k, typeof v === 'boolean' ? v : Number(v)]));
const defaults = (specs) => Object.fromEntries(Object.entries(specs).map(([k, s]) => [k, s.default]));

export const i2cSensor = {
  type: 'i2c-sensor', needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: ['rst', 'gate'], actions: ['set'],
  setParamsFrom: 'descriptor',
  setParams(options) { const chip = inlineChip(options); return chip ? quantityInputs(chip) : {}; },
  observations(options) { const chip = inlineChip(options); return chip ? chipObservations(chip) : []; },
  params: {
    descriptor: { ...any(), hint: 'descriptor object: quantities, protocol (command | register), frames, measurements … (docs/HOST_CONTRACT.md §13)' },
    address: { default: null, required: false, parse: (v) => (v === null ? null : typeof v === 'string' ? parseInt(v, 16) : Number(v)), check: (v) => v === null || (Number.isInteger(v) && v >= 0x03 && v <= 0x77), hint: '7-bit address; default: the descriptor address.default' },
    values: { ...any({}), hint: 'initial quantity / parameter values by name, e.g. {"temperature": 21.5}' },
  },
  checkParams(params) {
    const { chip, problems } = compileOnce(params.descriptor);
    if (problems.length) return `descriptor: ${problems.join('; ')}`;
    if (chip.address === null) return 'descriptor: an inline descriptor talks I2C and needs an address';
    if (Object.keys(chip.pins).length) return 'descriptor: pin-driving descriptors must be registered as a built-in device with declared wiring';
    if (chip.resetPin && chip.resetPin.pin !== 'rst') return 'descriptor: an inline descriptor names its reset pin "rst" (the i2c-sensor wiring)';
    if (chip.gatePin && chip.gatePin.pin !== 'gate') return 'descriptor: an inline descriptor names its gate pin "gate" (the i2c-sensor wiring)';
    if (params.address !== null && !chip.address.allowed.includes(params.address)) return `address 0x${params.address.toString(16)} is not one of ${chip.type}'s addresses (${addressParam(chip).hint})`;
    return valueProblems(chip, params.values);
  },
  create(io) {
    const { chip } = compileOnce(io.params.descriptor);
    const values = numbers(io.params.values);
    return createChip(chip, io, {
      bus: 'i2c', address: io.params.address ?? chip.address.default,
      values: { ...defaults(chip.quantities), ...pick(values, Object.keys(chip.quantities).filter((k) => k in values)) },
      params: { ...defaults(chip.params), ...pick(values, Object.keys(chip.params).filter((k) => k in values)) },
    });
  },
};

export const spiSensor = {
  type: 'spi-sensor', needs: ['spi'], pins: ['mosi', 'sck', 'cs'], optionalPins: ['miso', 'rst', 'gate'], actions: ['set'],
  setParamsFrom: 'descriptor',
  setParams(options) { const chip = inlineSpiChip(options); return chip ? quantityInputs(chip) : {}; },
  observations(options) { const chip = inlineSpiChip(options); return chip ? chipObservations(chip) : []; },
  params: {
    descriptor: { ...any(), hint: 'descriptor object with spi section: quantities, protocol ("register"), map, spi …' },
    values: { ...any({}), hint: 'initial quantity / parameter values by name, e.g. {"temperature": 21.5}' },
  },
  checkParams(params) {
    const { chip, problems } = compileOnce(params.descriptor);
    if (problems.length) return `descriptor: ${problems.join('; ')}`;
    if (!chip.spi) return 'descriptor: an inline SPI descriptor must declare an spi section';
    if (Object.keys(chip.pins).length) return 'descriptor: pin-driving descriptors must be registered as a built-in device with declared wiring';
    if (chip.resetPin && chip.resetPin.pin !== 'rst') return 'descriptor: an inline SPI descriptor names its reset pin "rst" (the spi-sensor wiring)';
    if (chip.gatePin && chip.gatePin.pin !== 'gate') return 'descriptor: an inline SPI descriptor names its gate pin "gate" (the spi-sensor wiring)';
    return valueProblems(chip, params.values);
  },
  create(io) {
    const { chip } = compileOnce(io.params.descriptor);
    const values = numbers(io.params.values);
    return createChip(chip, io, {
      bus: 'spi', address: null,
      values: { ...defaults(chip.quantities), ...pick(values, Object.keys(chip.quantities).filter((k) => k in values)) },
      params: { ...defaults(chip.params), ...pick(values, Object.keys(chip.params).filter((k) => k in values)) },
    });
  },
};
