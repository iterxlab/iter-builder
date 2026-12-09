/**
 * [INPUT]: 依赖 core/errors 的 fail/EXIT，../define 的 oneOf、num、observe、actionArgs、actionValues。
 * [OUTPUT]: 对外提供 keypad（无源薄膜矩阵键盘：4x4、4x3/3x4、1x4 与自定义键位）设备定义（press {key}、release {key?}、hold {key, ms?}、type {keys, ms?, gap?}；键名不在键位上、时长不是 0..3600000 毫秒的数在调度前以 SIM_CIRCUIT_INVALID 失败）。
 * [POS]: sim/devices/input 的无源开关矩阵；依据 Parallax 4x4 Matrix Membrane Keypad (#27899) 数据手册 v1.2 “How it Works”与图 1：
 *        每个键下是一个按钮，一端接一条行线、一端接一条列线，按下即把这两条线导通；没有协议、没有时序，扫描方式全由固件决定。
 *        Adafruit 产品说明给出同一结构：#419 电话键盘 7 针（4 行 3 列）、#3844 4x4 8 针、#1332 1x4 5 针（公共端 + 每键一线，常见接法公共端接地）。
 *        电气解算：按下的键把行列线并成导通网（触点电阻远小于下面任何一档）；网内最强一档的源定电平，驱动网内其余没在输出的脚：
 *        直接接 MCU 的推挽输出与接死的公共端最强；经串联电阻接 MCU 的输出居中（series 指定哪一侧串了电阻，数据手册图 2 的列线 P4–P7 各串 1 kΩ）；
 *        内部上下拉最弱，只当弱上下拉传过去。同一档里出现两种电平即冲突：网不被驱动、不替固件猜读数，报 short。
 *        所以无论固件扫描行还是列、扫低还是扫高、几个键同时按下（含矩阵本身的“鬼键”），读回都出自同一个算式。
 *        图 2 的 BASIC Stamp 例程（列线全部输出低、一行输出高、再逐列切成输入去读）在 series 为 cols 时与实物一致：多键同行也读对、不报 short；
 *        series 为 none（不接串联电阻）时同样的扫描就是输出对输出直接短接，每次扫描都报 short，且同一行按住两个以上键时被读的那列浮空、读数不对。
 *        一次端口寄存器写入在硬件上同时生效：引擎整批上报（AVR 走 McuPort.drivers），onMcu 在整批落定后才通知，所以只按写完后的状态解算，
 *        驱动从同一端口的一只脚换到另一只脚时，网里其余的脚不会闪出中间电平（不会白白触发引脚变化中断）。
 *        导通网拓扑只在触点变化时重建；扫描时复用拓扑，仍逐次读取 MCU 当前驱动并重新解算电平与冲突。
 *        short 在引脚驱动落定后才计数（定时 0 后复核），逐脚上报的引擎里一瞬间的中间态冲突不算；冲突持续期间（哪怕有键加入或离开这张网、
 *        对顶的输出换了人）只计一次，落定时消失过、再出现才重新计。不模拟触点抖动；上拉对下拉（分压）不给读数。
 *        供电（HOST_CONTRACT §12，与 button 一致）：键是机械开关，按着哪些键、hold/type 的每一步按、松都是手的事实，与供电无关——掉电不松手，
 *        步骤走 io.handAfter 在自己的时刻发生（没电时也是），掉电期间发的动作照样生效；没电时不解算、不驱动任何线（世界层已释放），
 *        上电时按此刻按着的键与 MCU 的驱动重新解算（掉电期间按下、仍按着的键在上电那一刻接通）。行列线上的电平是解算结果、不是触点本身，所以走 io.drive 而不是 io.contact。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { actionArgs, actionValues, num, oneOf, observe } from '../define.mjs';

/* 常见成品的键位（行优先）；市售“3x4”指 3 列 4 行，与 4x3 是同一块电话键盘 */
const LAYOUTS = {
  '4x4': ['123A', '456B', '789C', '*0#D'],
  '4x3': ['123', '456', '789', '*0#'],
  '3x4': ['123', '456', '789', '*0#'],
  '1x4': ['1234'],
};
const MAX_LINES = 8;
const ROW_PINS = Array.from({ length: MAX_LINES }, (_, i) => `r${i + 1}`);
const COL_PINS = Array.from({ length: MAX_LINES }, (_, i) => `c${i + 1}`);
/* 行线（1x4 的公共端）接 MCU 脚，或直接接 GND / VCC */
const COMMON = { pin: null, gnd: 0, vcc: 1 };
/* 源的强度档：直接输出（含接死的公共端）> 经串联电阻的输出 > 内部上下拉；series 选哪一侧的线经串联电阻接 MCU */
const DIRECT = 2; const RESISTED = 1;
const SERIES = { none: null, rows: 'row', cols: 'col' };
const series = {
  ...oneOf(Object.keys(SERIES), 'none'),
  hint: `${Object.keys(SERIES).join(' | ')}: lines that reach the MCU through series resistors (Parallax #27899 Figure 2 puts 1 kΩ on the columns)`,
};

/* 键位参数：预设名，或行数组（每行一个字符串、一字一键，或一个标签数组）；解析成标签二维表 */
const toGrid = (v) => {
  const rows = typeof v === 'string' ? LAYOUTS[v] : v;
  if (!Array.isArray(rows)) return null;
  return rows.map((row) => (typeof row === 'string' ? [...row] : Array.isArray(row) ? row.map(String) : null));
};
const isGrid = (g) => Array.isArray(g) && g.length >= 1 && g.length <= MAX_LINES
  && g.every((row) => Array.isArray(row) && row.length === g[0].length && row.every((label) => label.length > 0))
  && g[0].length >= 1 && g[0].length <= MAX_LINES && new Set(g.flat()).size === g.flat().length;
const keyGrid = {
  default: '4x4', required: false, parse: toGrid, check: isGrid,
  hint: `${Object.keys(LAYOUTS).join(' | ')} | rows of unique labels such as ["123A", "456B"] or [["F1", "F2"]], up to 8x8`,
};

/* 动作参数：键名是键位上的标签（数字按字符串比较）；hold 的 ms、type 的每键按住 ms 与键间隔 gap 都是毫秒 */
const TIMING = { ms: num(0, 3_600_000, 50), gap: num(0, 3_600_000, 50) };
const HOLD_TIMING = { ms: TIMING.ms };
const keyLabels = (params) => toGrid(params.keys).flat();
/* type 的键序列：字符串一字一键，数组每项一个标签，单个标签也可 */
const keySequence = (keys) => (typeof keys === 'string' ? [...keys] : Array.isArray(keys) ? keys : [keys]);
function keyProblem(name, key, labels) {
  const known = `keys: ${labels.join(' ')}`;
  if (key === undefined) return `"${name}" is required (${known})`;
  if ((typeof key !== 'string' && typeof key !== 'number') || !labels.includes(String(key))) return `"${name}" = ${JSON.stringify(key)} is not a key on this keypad (${known})`;
  return null;
}
const ACTION_CHECKS = {
  press: (a, params) => keyProblem('key', a.key, keyLabels(params)),
  /* 不给 key 就松开全部 */
  release: (a, params) => (a.key === undefined ? null : keyProblem('key', a.key, keyLabels(params))),
  hold: (a, params) => keyProblem('key', a.key, keyLabels(params)) ?? actionArgs(HOLD_TIMING)(a),
  type: (a, params) => {
    const labels = keyLabels(params);
    if (a.keys === undefined) return `"keys" is required (a string of one-character keys or an array of labels; keys: ${labels.join(' ')})`;
    const seq = keySequence(a.keys);
    if (!seq.length) return '"keys" names no key';
    for (const [i, key] of seq.entries()) { const p = keyProblem(`keys[${i}]`, key, labels); if (p) return p; }
    return actionArgs(TIMING)(a);
  },
};

const invalid = (io, message, fix) => fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (keypad): ${message}`, { exit: EXIT.USAGE, fix });

/* 行线在前、列线在后；接死的行线不占引脚，是直接源；串了电阻那一侧的 MCU 输出降一档 */
function matrixLines(io, rows, cols) {
  const tie = COMMON[io.params.common];
  const resisted = SERIES[io.params.series];
  const line = (name, side, tied) => ({ name, tie: tied, pin: tied === null, strength: side === resisted ? RESISTED : DIRECT });
  const lines = [
    ...ROW_PINS.slice(0, rows).map((name) => line(name, 'row', tie)),
    ...COL_PINS.slice(0, cols).map((name) => line(name, 'col', null)),
  ];
  const need = lines.filter((l) => l.pin).map((l) => l.name);
  const missing = need.filter((name) => !io.has(name));
  const extra = [...ROW_PINS, ...COL_PINS].filter((name) => io.has(name) && !need.includes(name));
  if (missing.length || extra.length) {
    const why = [missing.length && `${missing.join(', ')} not wired`, extra.length && `${extra.join(', ')} not on this keypad`].filter(Boolean).join('; ');
    throw invalid(io, `${rows}x${cols}${tie === null ? '' : ` with rows to ${io.params.common}`}: ${why}`, `pins: ${need.join(', ')}`);
  }
  return lines;
}

export const keypad = {
  type: 'keypad', needs: ['gpio-in', 'gpio-out'], pins: ['c1'], optionalPins: [...ROW_PINS, ...COL_PINS.slice(1)],
  observations: observe({number: 'rows cols presses shorts', string: 'last', array: 'pressed shorted'}),
  params: { keys: keyGrid, common: oneOf(Object.keys(COMMON), 'pin'), series },
  /* 公共端接死时行线不经 MCU 脚，谈不上串联电阻 */
  checkParams: ({ common, series: side }) => (COMMON[common] !== null && side === 'rows' ? `series "rows" needs rows wired to the MCU, but common ties them to ${common}` : null),
  actions: ['press', 'release', 'hold', 'type'],
  validate: ACTION_CHECKS,
  create(io) {
    const grid = toGrid(io.params.keys);
    const rows = grid.length; const cols = grid[0].length;
    const lines = matrixLines(io, rows, cols);
    const labels = grid.flat();
    const byLabel = new Map(labels.map((label, k) => [label, k]));
    const down = new Set(); const driven = new Map();
    let presses = 0; let last = null; let shorts = 0; let shorted = []; let counted = []; let recheck = null; let on = true; let busy = false; let connected = null;
    const signature = (conflicts) => conflicts.map((c) => c.join()).join('|');

    /* 导通网：键 k 把第 k/cols 条行线与第 rows + k%cols 条列线并成一个网（并查集） */
    const nets = () => {
      if (connected !== null) return connected;
      const parent = lines.map((_, i) => i);
      const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
      for (const k of down) parent[find(Math.floor(k / cols))] = find(rows + (k % cols));
      const groups = new Map();
      lines.forEach((line, i) => groups.set(find(i), [...(groups.get(find(i)) ?? []), line]));
      connected = [...groups.values()];
      return connected;
    };
    /* short 等驱动落定再计数：逐脚上报的引擎里，中间态的冲突在同一时刻就消失了。定时 0 后与上次落定时的冲突比较：
       与上次任一冲突网共用线的是同一次短接在延续（有键加入或离开、对顶的输出换了人），不重计；其余各计一次。
       落定时消失过的冲突不再在 counted 里，再出现就重新计 */
    const tally = () => {
      recheck = null;
      for (const lines of shorted) {
        if (counted.some((c) => c.some((name) => lines.includes(name)))) continue;
        shorts++; io.emit('short', { lines, shorts });
      }
      counted = shorted;
    };
    const netOut = new Array(lines.length);
    const netPull = new Array(lines.length);
    /* 先挂新驱动再撤旧驱动，换档时 MCU 读不到中间态 */
    const apply = (name, ext, wire) => {
      const was = driven.get(name);
      const prevExt = was ? was.ext : null;
      const prevWire = was ? was.wire : null;
      if (ext === null) {
        if (prevWire !== wire) io.wirePull(name, wire);
        if (prevExt !== null) io.drive(name, null);
        if (wire === null) { if (was) driven.delete(name); }
        else if (was) { was.ext = null; was.wire = wire; }
        else driven.set(name, { ext: null, wire });
      } else {
        if (prevExt !== ext) io.drive(name, ext);
        if (prevWire !== wire) io.wirePull(name, wire);
        if (was) { was.ext = ext; was.wire = wire; }
        else driven.set(name, { ext, wire });
      }
    };
    const resolve = () => {
      if (busy || !on || (!down.size && !driven.size && !shorted.length)) return;
      busy = true;
      const conflicts = [];
      const allNets = nets();
      for (let ni = 0; ni < allNets.length; ni++) {
        const net = allNets[ni];
        const len = net.length;
        if (len === 1) {
          const line = net[0];
          if (line.pin && driven.has(line.name)) apply(line.name, null, null);
          continue;
        }
        /* 网内电平：输出（MCU 输出与接死的行线）按强度档取最强一档，那一档两种电平即冲突；没有输出时内部上下拉弱传递 */
        let topStrength = -1;
        let strongLevel = null;
        let conflict = false;
        let weakLevel = null;
        let weakConflict = false;
        for (let i = 0; i < len; i++) {
          const line = net[i];
          let out; let pull;
          if (line.pin) {
            const m = io.mcu(line.name);
            out = m.out; pull = m.pull;
          } else {
            out = line.tie; pull = null;
          }
          netOut[i] = out; netPull[i] = pull;
          if (out !== null) {
            const str = line.strength;
            if (str > topStrength) { topStrength = str; strongLevel = out; conflict = false; }
            else if (str === topStrength && out !== strongLevel) conflict = true;
          }
          if (pull !== null && !weakConflict) {
            if (weakLevel === null) weakLevel = pull;
            else if (pull !== weakLevel) weakConflict = true;
          }
        }
        if (conflict) {
          const names = new Array(len);
          for (let i = 0; i < len; i++) names[i] = net[i].name;
          conflicts.push(names);
        }
        const isStrong = !conflict && topStrength >= 0;
        const level = conflict ? null : isStrong ? strongLevel : (weakConflict ? null : weakLevel);
        for (let i = 0; i < len; i++) {
          const line = net[i];
          if (!line.pin) continue;
          const reaches = level !== null && (isStrong ? netOut[i] === null : netPull[i] === null);
          apply(line.name, reaches && isStrong ? level : null, reaches && !isStrong ? level : null);
        }
      }
      shorted = conflicts;
      busy = false;
      if (!recheck && (shorted.length > 0 || counted.length > 0) && signature(shorted) !== signature(counted)) recheck = io.after(0, tally);
    };
    /* 只跟 MCU 侧驱动事实走：自己挂的驱动遮住电平时 onPin 不会触发，onMcu 照样通知 */
    for (const line of lines) if (line.pin) io.onMcu(line.name, resolve);

    /* 键名已由 validate 核对过 */
    const keyOf = (label) => byLabel.get(String(label));
    const set = (k, pressed) => {
      if (down.has(k) === pressed) return;
      if (pressed) { down.add(k); presses++; last = labels[k]; } else down.delete(k);
      connected = null;
      resolve();
      io.emit(pressed ? 'press' : 'release', { key: labels[k], row: Math.floor(k / cols) + 1, col: (k % cols) + 1, presses });
    };
    /* 手指的时间线：hold/type 拆成到点的按、松步骤。键是机械开关，掉电时也照样被按下、松开：步骤走不受供电门控的 io.handAfter，
       在自己的时刻改变按着的键（没电时 resolve 不解算，上电时一并解算） */
    const plan = (us, k, pressed) => {
      if (us === 0) { set(k, pressed); return; }
      io.handAfter(us, () => set(k, pressed));
    };

    return {
      state: () => ({ rows, cols, pressed: labels.filter((_, k) => down.has(k)), presses, last, shorts, shorted }),
      /* 掉电不松手：按着的键与 hold/type 的后续步骤都留着（手的事实）；只丢掉电气状态——撤掉自己挂的弱上下拉（强驱动由世界层释放），
         没复核的 short 不再计。上电：按此刻按着的键与 MCU 驱动重新解算（掉电期间按下、仍按着的键此刻接通） */
      power: (up) => {
        on = up;
        if (up) { resolve(); return; }
        recheck?.();
        recheck = null;
        shorted = []; counted = [];
        for (const [name, d] of driven) if (d.wire !== null) io.wirePull(name, null);
        driven.clear();
      },
      actions: {
        press: ({ key }) => set(keyOf(key), true),
        /* 不给 key 就松开全部 */
        release: ({ key }) => { for (const k of key === undefined ? [...down] : [keyOf(key)]) set(k, false); },
        hold: (a) => { const k = keyOf(a.key); const { ms } = actionValues(HOLD_TIMING, a); plan(0, k, true); plan(ms * 1000, k, false); },
        /* 依次敲一串键：字符串一字一键，多字标签用数组；每键按 ms、键间隔 gap 毫秒 */
        type: (a) => {
          const seq = keySequence(a.keys).map(keyOf);
          const { ms, gap } = actionValues(TIMING, a);
          const holdUs = ms * 1000; const stepUs = holdUs + gap * 1000;
          seq.forEach((k, i) => {
            plan(i * stepUs, k, true);
            plan(i * stepUs + holdUs, k, false);
          });
        },
      },
    };
  },
};
