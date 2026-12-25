/**
 * [INPUT]: 无依赖。
 * [OUTPUT]: 对外提供参数规格 int、num、holdMs（按住多久，不设上限）、oneOf、flag、address、any、text（带 pattern 的字符串）、orModel（不给时按型号取值）、chipsByParam（按参数覆盖多组型号时导出 chips 与 chipsBy）、tied 参数（tiedParam / tiedProblem / tiedAndWired：接在电源轨上、没接 MCU 的输入），动作参数的声明工具（actionArgs 可同时从规格生成参数 JSON Schema；actionValues / listOf / noArgs；JSON_TYPE 与 set 共用），set 参数和状态观测的声明工具（含 publishes / publishedData / publisher：发布事件带的输出与去重的 publish()），以及 dcSpi、playLevels。
 * [POS]: sim/devices 的定义工具；设备用数据声明参数，校验只写一次，由 world/circuit 统一执行；设备模型共用的小型接线与时序原语也在这里。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
const spec = (def, parse, check, hint) => ({ default: def, required: def === undefined, parse, check, hint });

export const int = (min, max, def) => ({ ...spec(def, Number, (v) => Number.isInteger(v) && v >= min && v <= max, `integer ${min}..${max}`), type: 'number', min, max, integer: true });
export const num = (min, max, def) => ({ ...spec(def, Number, (v) => Number.isFinite(v) && v >= min && v <= max, `number ${min}..${max}`), type: 'number', min, max });
/* 手按住多久的毫秒数：场景要多久就多久，上限只到 JSON 数能精确表示的整数（宿主据此读到一个有限的 max） */
export const holdMs = (def) => num(0, Number.MAX_SAFE_INTEGER, def);
export const oneOf = (values, def) => ({ ...spec(def, String, (v) => values.includes(v), values.join(' | ')), type: 'enum', values });
export const flag = (def) => ({ ...spec(def, Boolean, () => true, 'boolean'), type: 'boolean' });
export const any = (def) => ({ default: def, required: def === undefined });
/* 有格式的字符串：pattern 是完整锚定的 ECMAScript 正则源码，校验与设备描述（setParams[].pattern）用同一份，宿主据此在运行前校验 */
export const text = (pattern, def, hint) => {
  const re = new RegExp(pattern);
  return { ...spec(def, String, (v) => re.test(v), hint), type: 'string', pattern };
};

/* 可缺省的参数：不给（或给 null）时由设备按自己的型号取值（如模组的出厂波特率），describeDevices 里 default 为 null，hint 写明取值规则 */
export const orModel = (spec, hint) => ({
  ...spec, default: null, required: false, hint,
  parse: (v) => (v === null ? null : spec.parse(v)), check: (v) => v === null || spec.check(v),
});

/* 一台设备按参数（chip / model / part）覆盖多组型号：table 是 {参数取值: {chips: [型号], ...}}，导出目录的 chipsBy 与它们的并集 chips（按出现顺序去重） */
export const chipsByParam = (param, table) => ({
  chips: [...new Set(Object.values(table).flatMap((entry) => entry.chips))],
  chipsBy: { param, values: Object.fromEntries(Object.entries(table).map(([value, entry]) => [value, entry.chips])) },
});

/* tied：本电路里没接到 MCU、而是接在电源轨上的输入（板上跳线或用户把它接到 VCC/GND），{引脚: 0 | 1}；覆盖该脚不接时的模块默认接法。
   一种参数、一套校验：inputs 是这台设备（按它的 chip）可以 tied 的输入，owner 是出现在说明里的芯片名；同一引脚既接线又 tied 由 tiedAndWired 查出 */
export const tiedParam = (hint) => ({ ...any({}), hint });
export function tiedProblem(tied, inputs, owner) {
  if (tied === null || typeof tied !== 'object' || Array.isArray(tied)) return 'tied must be an object {pin: 0 | 1}';
  const allowed = new Set(inputs);
  for (const [pin, level] of Object.entries(tied)) {
    if (!allowed.has(pin)) return `tied pin "${pin}" is not a control input of ${owner} (inputs: ${[...allowed].join(', ')})`;
    if (level !== 0 && level !== 1) return `tied.${pin} must be 0 or 1`;
  }
  return null;
}
export const tiedAndWired = (io) => Object.keys(io.params.tied).filter((pin) => io.has(pin));

/* I2C 地址：接受 60 或 "0x3c" */
export const address = (def) => ({ ...int(0x03, 0x77, def), parse: (v) => (typeof v === 'string' ? parseInt(v, 16) : Number(v)), hint: '7-bit address 0x03..0x77' });

/* set 的值规格与初始化规格共用；声明物理意义、单位及可选的额外注入约束。 */
export const SET_ENVELOPE = new Set(['at', 'device', 'action', 'power', 'console']);
/* 规格类型对应的 JSON 值类型：set 与动作参数都按它严格校验，不做类型转换 */
export const JSON_TYPE = { number: 'number', boolean: 'boolean', enum: 'string', datetime: 'string', string: 'string' };

/* 动作参数（set 以外的动作）：每个动作都在设备定义的 validate 里声明自己读哪些参数，由 world/circuit 在规范化刺激时执行
   （定时刺激与运行中注入一样），坏参数在调度前以 SIM_CIRCUIT_INVALID 失败，动作本身不再防御。注册表拒绝没有声明的动作。
   actionArgs(specs)：参数与电路参数同一套规格形状（int/num/oneOf/listOf…，没有 default 的必填），值必须是规格声明的 JSON 类型；
   actionValues(specs, args)：动作里取值（缺省补 default）；noArgs：动作不读任何参数。 */
const shown = (v) => { const s = JSON.stringify(v) ?? String(v); return s.length > 60 ? `${s.slice(0, 57)}...` : s; };
export const noArgs = () => null;
function argumentSchema(spec) {
  if (spec.argumentSchema) return spec.argumentSchema;
  if (spec.type === 'array') return { type: 'array', items: argumentSchema(spec.items) };
  if (spec.type === 'number') return { type: spec.integer ? 'integer' : 'number', minimum: spec.min, maximum: spec.max };
  throw new Error(`No catalogue schema for action argument ${spec.hint}`);
}

export const actionArgs = (specs, { describe = false } = {}) => {
  const entries = Object.entries(specs);
  const validate = (args) => {
    for (const [key, spec] of entries) {
      const value = args[key];
      if (value === undefined) {
        if (spec.required) return `"${key}" is required (${spec.hint})`;
        continue;
      }
      const type = JSON_TYPE[spec.type];
      if (type && typeof value !== type) return `"${key}" must be a ${type} (${spec.hint}), got ${shown(value)}`;
      const problem = spec.problem ? spec.problem(value) : spec.check(value) ? null : ` = ${shown(value)} is invalid (${spec.hint})`;
      if (problem) return `"${key}"${problem}`;
    }
    return null;
  };
  if (describe) {
    validate.argumentSchema = {
      type: 'object',
      required: entries.filter(([, spec]) => spec.required).map(([key]) => key),
      properties: Object.fromEntries(entries.map(([key, spec]) => [key, argumentSchema(spec)])),
    };
  }
  return validate;
};
export const actionValues = (specs, args) => Object.fromEntries(Object.entries(specs).map(([key, spec]) => [key, args[key] === undefined ? spec.default : args[key]]));
/* 数组参数：每一项按 item 的 check 校验（数组本身不做转换），问题指出第几项 */
export const listOf = (item, hint = `array of ${item.hint}`) => ({
  default: undefined, required: true, parse: (v) => v, type: 'array', hint, items: item,
  check: (v) => Array.isArray(v) && v.every((x) => item.check(x)),
  problem: (v) => {
    if (!Array.isArray(v)) return ` must be an ${hint}, got ${shown(v)}`;
    const i = v.findIndex((x) => !item.check(x));
    return i < 0 ? null : `[${i}] = ${shown(v[i])} is not ${item.hint}`;
  },
});
export const input = (spec, unit, description, options) => ({ ...spec, unit, description, ...options });
export const inputs = (specs, descriptions) => Object.fromEntries(Object.entries(descriptions).map(
  ([name, [unit, description, options]]) => [name, input(specs[name], unit, description, options)],
));

/* 按值类型成组写状态路径，单位只在有物理意义时声明。 */
export const observe = (paths, units = {}) => Object.entries(paths).flatMap(([type, names]) =>
  names.split(' ').map((path) => ({ path, type, unit: units[path] ?? null })),
);
/* 发布事件带的状态字段：宿主画布逐事件跟得上，可直接作为输出断言。fields = { path: [type, description, unit?] }；
   description 写给宿主（它据此公布输出，不再手抄词表），publish() 用 publishedData 从同一份声明取值，所以事件字段与描述不会漂移 */
export const publishes = (kind, fields) => Object.entries(fields).map(([path, [type, description, unit = null]]) => ({ path, type, unit, description, published: kind }));
export function publishedData(observations, state) {
  const out = {};
  for (let i = 0; i < observations.length; i++) {
    const path = observations[i].path;
    out[path] = state[path];
  }
  return out;
}
/* 设备的 publish()：事件数据正好是声明的路径在 state 里的当前值；与上次发布相同就不发（同样的事实不重复），
   所以设备只需在可能改动这些路径的地方 io.mark()，不必逐项判断是否真的变了 */
export function publisher(outputs, state) {
  const kinds = new Set(outputs.map((o) => o.published));
  if (kinds.size !== 1) throw new Error(`a device publishes exactly one event kind, got ${[...kinds].join(', ') || 'none'}`);
  const [kind] = kinds;
  const paths = outputs.map((o) => o.path);
  const n = paths.length;
  let hasLast = false;
  const lastVals = new Array(n);
  const lastJson = new Array(n);
  return () => {
    const s = state();
    let changed = !hasLast;
    if (!changed) {
      for (let i = 0; i < n; i++) {
        const v = s[paths[i]];
        if (v !== null && typeof v === 'object') {
          const j = JSON.stringify(v);
          if (lastJson[i] !== j) { changed = true; break; }
        } else {
          const prev = lastVals[i];
          if (lastJson[i] !== undefined || (v !== prev && (v === v || prev === prev))) { changed = true; break; }
        }
      }
    }
    if (!changed) return null;
    const data = {};
    for (let i = 0; i < n; i++) {
      const path = paths[i];
      const v = s[path];
      data[path] = v;
      if (v !== null && typeof v === 'object') {
        lastVals[i] = undefined;
        lastJson[i] = JSON.stringify(v);
      } else {
        lastVals[i] = v;
        lastJson[i] = undefined;
      }
    }
    hasLast = true;
    return { kind, data };
  };
}
export const observeInputs = (specs) => Object.entries(specs).map(([path, spec]) => ({
  path, type: spec.type === 'datetime' || spec.type === 'enum' ? 'string' : spec.type, unit: spec.unit,
}));

/* 四线 SPI：DC 高 = 数据，低 = 命令；RST 低电平复位 */
export function dcSpi(io, { command, data, reset }) {
  io.spi({ byte: (b) => { if (io.level('dc') === 1) data(b); else command(b); } });
  if (io.has('rst')) io.onPin('rst', (level) => { if (level === 0) reset(); });
}

/* 按 [电平, 持续微秒] 序列驱动一个引脚，结束后释放（单闭包链式排期，避免一次向定时器堆塞入数十条定时器） */
export function playLevels(io, key, steps, done) {
  const base = io.nowUs();
  let at = 0;
  let i = 0;
  const step = () => {
    if (i < steps.length) {
      const [level, us] = steps[i++];
      io.drive(key, level);
      at += us;
      io.at(base + at, step);
    } else {
      io.drive(key, null);
      done?.();
    }
  };
  io.at(base, step);
}
