/**
 * [INPUT]: 依赖 ../reply 的 replyPort；../define 的 any、chipsByParam、int、oneOf、observe、publishes、publisher。
 * [OUTPUT]: 对外提供 serialHmi（Nextion / 淘晶驰 TJC 串口屏）设备定义、HMI_MODELS、hmiProjectProblem(pages)（工程数据校验）。
 * [POS]: sim/devices/uart 的串口屏：屏里跑的是用户的 HMI 工程（页面、控件、属性初值、事件代码），模型按电路给出的工程数据执行主机发来的指令，
 *        把固件设置的页面与属性作为可观测状态，场景用 touch 动作“按”控件。屏幕像素不建模（绘图指令计 unmodeled）。
 *        依据：Nextion Instruction Set（nextion.tech/instruction-set，下称 NIS）与淘晶驰串口屏资料中心（wiki.tjc1688.com，下称 TJC：返回数据格式、bkcmd、get、click、page、sendme、0x65、0x71、baud 各页），
 *        两家的指令与返回格式在这里用到的部分逐条相同（TJC 的返回码表与 NIS §7 同码同义），型号差异只在 chips。逐条：
 *        - 指令以三个 0xFF 结束（NIS §1、TJC 返回数据格式），屏发出的数据同样以 FF FF FF 结束；名字区分大小写（NIS）。
 *        - bkcmd（NIS / TJC bkcmd 页）：0 不回、1 只回成功 0x01、2 只回失败（上电缺省 2）、3 都回；只管串口指令，0x65/0x66/0x70/0x71 与工程事件代码的错误不受它影响
 *          （TJC：“上位软件编辑时写进资源文件的代码不受 bkcmd 影响，执行有错误时一定会返回错误数据”）。
 *        - 返回码（NIS §7 / TJC）：0x00 无效指令、0x02 控件名或 ID 无效、0x03 页面无效、0x11 波特率无效、0x1A 变量名或属性无效、0x1B 变量运算无效（t0.txt=23、j0.val="50" 这类类型不符）、
 *          0x1E 参数数量无效、0x20 转义字符无效。
 *        - 赋值：<控件>.<属性>=<表达式>、<页面>.<控件>.<属性>（只有 vscope 为全局的控件可跨页访问，NIS）、系统变量 sys0–sys2（32 位有符号）、dp（写 = 换页）、bkcmd、dim/dims（0–100）、
 *          baud/bauds（TJC 列出的波特率，baud 在应答之后生效）、sleep、thup、sendxy 等记下数值。表达式从左到右求值（NIS：没有优先级），文字只能 "…" 字面量与 .txt 相加（不能前置），
 *          数值是整数字面量、数值属性与 + - * /；++ -- += -=。字符串转义 \" \\ \r，其他转义 0x20。
 *        - page <id|名字>：卸载当前页、装入新页（属性回到工程初值，全局控件保留），执行页面的初始化事件代码（工程数据 init；sendme 写在那里时自动发 0x66，NIS sendme）。
 *        - get <属性>：文字 0x70 + 字节 + FF FF FF，数值 0x71 + 4 字节小端 + FF FF FF（NIS §7、TJC 0x71 页）；sendme：0x66 + 页号。
 *        - click <控件>,<0|1>：执行控件的弹起/按下事件代码（TJC：只对当前页）。“发送键值”（Send Component ID）的 0x65 是否随 click 发出两份文档都没写：计 unmodeled。
 *        - 场景 touch {component, event: press|release|tap, value?}：只有当前页上可见且没被 tsw 关掉的控件响应真实触摸；勾了发送键值时发 0x65 页号 控件号 事件（按下 1、弹起 0，NIS / TJC 0x65 页），
 *          再执行事件代码；value 先写进 val（滑块、双态按钮这类触摸改值的控件）。tap = 同一时刻按下再弹起（文档没有按压时长）。
 *        - 事件代码（工程数据）支持本文件解释的同一套指令，另有 printh（原样发出十六进制字节）与 prints <属性>,0（文字原样、数值 4 字节小端）。
 *        - 上电：工程 Program.s 里的语句（参数 startup，NIS：上电的 00 00 00 FF FF FF 与 0x88 自 Editor v1.65 起是 Program.s 里用户可删改的 printh），然后装入第 0 页。
 *        - vis / tsw（255 = 本页全部）/ ref 记下或接受，rest 重新上电；cls、fill、line、draw、xstr、pic 等绘图指令与其余表外指令：计 unmodeled，按无效指令以外的方式不应答。
 *        - 睡眠（sleep=1）中的串口指令文档没写哪些会被执行：除 sleep=0 外计 unmodeled。
 *        - 应答时刻（../reply.mjs）：文档没有时延，指令的应答在端口安静一个字符时间后开始；触摸事件在发生的时刻发出。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { any, chipsByParam, int, oneOf, observe, publishes, publisher } from '../define.mjs';
import { replyPort } from '../reply.mjs';

export const HMI_MODELS = {
  nextion: { chips: ['Nextion'], source: 'Nextion Instruction Set (nextion.tech/instruction-set)' },
  tjc: { chips: ['TJC'], source: '淘晶驰串口屏资料中心 wiki.tjc1688.com（返回数据格式与 NIS 同码同义）' },
};

const END = [0xff, 0xff, 0xff];
const CODE = { invalid: 0x00, ok: 0x01, component: 0x02, page: 0x03, baud: 0x11, variable: 0x1a, operation: 0x1b, params: 0x1e, escape: 0x20 };
/* TJC baud 页列出的设备波特率 */
const BAUDS = [2400, 4800, 9600, 19200, 38400, 57600, 115200, 230400, 256000, 512000, 921600];
const BAUDS_SET = new Set(BAUDS);
/* 文档里有、但模型不画像素或没有对应事实的指令：计 unmodeled，不当成“无效指令” */
const UNMODELED = new Set(['cls', 'fill', 'line', 'draw', 'cir', 'cirs', 'xstr', 'xpic', 'pic', 'picq', 'add', 'addt', 'cle', 'covx', 'cov', 'wept', 'rept', 'wepo', 'repo', 'doevents', 'strlen', 'btlen', 'substr', 'spstr', 'touch_j', 'randset', 'beep', 'play', 'twfile', 'delfile', 'refile', 'findfile', 'rdfile', 'newfile', 'newdir', 'deldir', 'redir', 'findir', 'udelete', 'crcrest', 'crcputs', 'crcputh', 'crcputu', 'setlayer', 'move', 'movepanel', 'gmov', 'gvid', 'gpic', 'code_c', 'tsw_all', 'cfgpio', 'ucopy', 'lock', 'unlock', 'zstr']);
const SYSTEM = { sys0: 0, sys1: 0, sys2: 0, dim: 100, dims: 100, thup: 0, sendxy: 0, ussp: 0, thsp: 0, usup: 0, wup: 255, volume: 100 };
const INT32 = (v) => v | 0;
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DIGITS_RE = /^\d+$/;
const INT_RE = /^-?\d+$/;
const TOKEN_RE = /-?\d+|[A-Za-z_][A-Za-z0-9_.[\]]*/y;
const ASSIGN_RE = /^([A-Za-z_][A-Za-z0-9_.[\]]*)\s*(\+\+|--|\+=|-=|=)\s*(.*)$/s;
const ASSIGN_TEST_RE = /^[A-Za-z_][A-Za-z0-9_.[\]]*\s*(=|\+=|-=|\+\+|--)/;
const CMD_PREFIX_RE = /^(page|get|click|vis|tsw|ref|sendme|printh|prints)\b/;
const HEX_PAIRS_RE = /^([0-9a-fA-F]{2})+$/;

function bytesToLatin1(bytes) {
  const n = bytes.length;
  if (n === 0) return '';
  if (n <= 64) {
    let s = '';
    for (let i = 0; i < n; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }
  return Buffer.from(bytes).toString('latin1');
}

function latin1Bytes(str) {
  const n = str.length;
  const out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = str.charCodeAt(i) & 0xff;
  return out;
}

/** 工程数据：pages: [{name, init?: [指令], components: [{name, id?, attrs?: {txt?, val?, …}, global?, sendPress?, sendRelease?, press?: [指令], release?: [指令]}]}] */
export function hmiProjectProblem(pages) {
  if (!Array.isArray(pages) || !pages.length) return 'pages must be a non-empty array (the HMI project: page 0 first)';
  const seen = new Set();
  for (const [i, p] of pages.entries()) {
    if (!p || typeof p.name !== 'string' || !NAME.test(p.name)) return `pages[${i}].name must be a component-style name`;
    if (seen.has(p.name)) return `page name ${p.name} is used twice`;
    seen.add(p.name);
    const lines = (v, at) => (v === undefined || (Array.isArray(v) && v.every((l) => typeof l === 'string')) ? null : `${at} must be an array of instruction lines`);
    const bad = lines(p.init, `pages[${i}].init`); if (bad) return bad;
    const names = new Set(); const ids = new Set();
    for (const [j, c] of (p.components ?? []).entries()) {
      const at = `pages[${i}].components[${j}]`;
      if (!c || typeof c.name !== 'string' || !NAME.test(c.name)) return `${at}.name must be a component name`;
      const id = c.id ?? j + 1;
      if (names.has(c.name) || ids.has(id) || !Number.isInteger(id) || id < 1 || id > 255) return `${at}: duplicate or invalid name/id`;
      names.add(c.name); ids.add(id);
      for (const [k, v] of Object.entries(c.attrs ?? {})) if (!(typeof v === 'string' || Number.isInteger(v)) || !NAME.test(k)) return `${at}.attrs.${k} must be a string (text attribute) or an integer`;
      for (const key of ['press', 'release']) { const e = lines(c[key], `${at}.${key}`); if (e) return e; }
    }
  }
  return null;
}

const OUTPUTS = publishes('hmi', {
  page: ['number', 'Current page id (the firmware changed it with page / dp, or the project did).'],
  pageName: ['string', 'Current page name as given in the HMI project data.'],
  attributes: ['object', 'Current page component attributes {component: {attribute: value}} as the firmware and the scene left them.'],
});

const projectParam = { ...any(undefined), check: (v) => hmiProjectProblem(v) === null, hint: 'HMI project: [{name, init?, components: [{name, id?, attrs, global?, sendPress?, sendRelease?, press?, release?}]}]' };

export const serialHmi = {
  type: 'serial-hmi', ...chipsByParam('model', HMI_MODELS), needs: ['uart'], pins: ['tx', 'rx'], actions: ['touch'],
  params: {
    model: oneOf(Object.keys(HMI_MODELS), 'nextion'),
    baud: int(2400, 921_600, 9600),
    pages: projectParam,
    startup: { ...any([]), check: (v) => Array.isArray(v) && v.every((l) => typeof l === 'string'), hint: 'Program.s statements run at power-up before page 0 (e.g. "printh 00 00 00 ff ff ff 88 ff ff ff")' },
    encoding: oneOf(['latin1', 'utf-8', 'gbk'], 'latin1'),
  },
  checkParams: ({ pages }) => { const p = hmiProjectProblem(pages); return p ? `pages: ${p}` : null; },
  validate: {
    touch: (a, params) => {
      if (!['press', 'release', 'tap'].includes(a.event ?? 'tap')) return 'event must be press, release or tap';
      if (typeof a.component !== 'string') return 'component (name) is required';
      if (!params.pages.some((p) => (p.components ?? []).some((c) => c.name === a.component))) return `no component ${a.component} in the project`;
      if (a.value !== undefined && !Number.isInteger(a.value)) return 'value must be an integer';
      return null;
    },
  },
  observations: [
    ...observe({ string: 'model', number: 'baud bkcmd sleep commands unmodeled', object: 'system pages', array: 'log touches' }),
    ...OUTPUTS,
  ],
  create(io) {
    const project = io.params.pages;
    const decoder = io.params.encoding === 'latin1' ? null : new TextDecoder(io.params.encoding);
    const show = (s) => (decoder ? decoder.decode(Buffer.from(s, 'latin1')) : s);
    let page = 0; let bkcmd = 2; let sleeping = 0; let baud = io.params.baud; let system = { ...SYSTEM };
    let commands = 0; let unmodeled = 0;
    const LOG_CAP = 200;
    const log = new Array(LOG_CAP); let logHead = 0; let logLen = 0;
    const pushLog = (line) => {
      if (logLen < LOG_CAP) log[(logHead + logLen++) % LOG_CAP] = line;
      else { log[logHead] = line; logHead = (logHead + 1) % LOG_CAP; }
    };
    const readLog = () => {
      const out = new Array(logLen);
      for (let i = 0; i < logLen; i++) out[i] = log[(logHead + i) % LOG_CAP];
      return out;
    };
    const touches = [];
    const pageByName = new Map(project.map((p, i) => [p.name, i]));
    const pageIdMaps = project.map((p) => {
      const m = new Map();
      const list = p.components;
      if (list) for (let j = 0; j < list.length; j++) m.set(list[j].id ?? j + 1, list[j].name);
      return m;
    });
    let pubRev = 1; let lastPubRev = 0;
    /* 每页控件的当前属性；全局控件跨页保留（attrs 经 hmiProjectProblem 校验只含原始字符串/整数，无需 structuredClone） */
    const fresh = (p) => {
      const out = {};
      const list = project[p].components;
      if (list) {
        for (let j = 0; j < list.length; j++) {
          const c = list[j];
          out[c.name] = { id: c.id ?? j + 1, def: c, attrs: { vis: 1, tsw: 1, ...c.attrs } };
        }
      }
      return out;
    };
    let comps = project.map((_, p) => fresh(p));
    const gap = (reason, extra = {}) => { unmodeled++; io.emit('unmodeled', { reason, ...extra }); io.mark(); };
    const timers = new Set();
    const later = (us, fn) => { const cancel = () => { stop(); timers.delete(cancel); }; const stop = io.after(Math.max(0, us), () => { timers.delete(cancel); fn(); }); timers.add(cancel); return cancel; };

    let rx = []; let ffs = 0;
    const wire = replyPort(io, baud, (byte) => {
      rx.push(byte);
      ffs = byte === 0xff ? ffs + 1 : 0;
      if (ffs < 3) return;
      rx.length -= 3;
      const line = bytesToLatin1(rx); rx.length = 0; ffs = 0;
      onInstruction(line);
    }, later);
    const send = (bytes) => wire([...bytes, ...END]);

    /* ---------------- 名字与表达式 ---------------- */
    const pageIndex = (token) => {
      if (DIGITS_RE.test(token)) { const n = Number(token); return n < project.length ? n : -1; }
      return pageByName.get(token) ?? -1;
    };
    /* 引用 → {get(), set(v), kind: 'text' | 'number'} | {error: 返回码} */
    const ref = (name) => {
      const parts = name.split('.');
      if (parts.length === 1) {
        if (name === 'dp') return { kind: 'number', get: () => page, set: (v) => loadPage(v) };
        if (name === 'bkcmd') return { kind: 'number', get: () => bkcmd, set: (v) => { if (v < 0 || v > 3) return CODE.operation; bkcmd = v; return null; } };
        if (name === 'sleep') return { kind: 'number', get: () => sleeping, set: (v) => { sleeping = v ? 1 : 0; io.emit('sleep', { sleeping }); return null; } };
        if (name === 'baud' || name === 'bauds') return { kind: 'number', get: () => baud, set: (v) => { if (!BAUDS_SET.has(v)) return CODE.baud; later(0, () => wire.whenQuiet(() => { wire.setBaud(v); io.mark(); })); baud = v; return null; } };
        if (name in system) return { kind: 'number', get: () => system[name], set: (v) => { if ((name === 'dim' || name === 'dims') && (v < 0 || v > 100)) v = Math.max(0, Math.min(100, v)); system[name] = INT32(v); if (name === 'dims') system.dim = system.dims; return null; } };
        return { error: CODE.variable };
      }
      let p = page; let rest = parts;
      if (parts.length === 3) { p = pageIndex(parts[0]); if (p < 0) return { error: CODE.page }; rest = parts.slice(1); }
      if (rest.length !== 2) return { error: CODE.variable };
      const c = comps[p][rest[0]];
      if (!c) return { error: CODE.component };
      if (p !== page && !c.def.global) return { error: CODE.variable };
      const attr = rest[1];
      if (!(attr in c.attrs)) return { error: CODE.variable };
      const kind = typeof c.attrs[attr] === 'string' ? 'text' : 'number';
      return { kind, get: () => c.attrs[attr], set: (v) => { c.attrs[attr] = kind === 'number' ? INT32(v) : v; if (p === page) pubRev++; io.mark(); return null; }, where: { page: p, component: rest[0], attr } };
    };
    /* 字面量：文字 "…"（\" \\ \r 转义）或整数；引用；返回 {kind, value} | {error} */
    const tokenize = (expr) => {
      const out = []; let i = 0;
      while (i < expr.length) {
        const ch = expr[i];
        if (ch === '"') {
          let s = ''; i++;
          for (;;) {
            if (i >= expr.length) return { error: CODE.operation };
            const c = expr[i];
            if (c === '\\') { const n = expr[i + 1]; if (n === '"' || n === '\\') s += n; else if (n === 'r') s += '\r\n'; else return { error: CODE.escape }; i += 2; continue; }
            if (c === '"') { i++; break; }
            s += c; i++;
          }
          out.push({ kind: 'text', value: s }); continue;
        }
        if ((ch === '+' || ch === '-' || ch === '*' || ch === '/') && out.length && out[out.length - 1].op === undefined) { out.push({ op: ch }); i++; continue; }
        TOKEN_RE.lastIndex = i;
        const m = TOKEN_RE.exec(expr);
        if (!m) return { error: CODE.operation };
        const tok = m[0];
        i += tok.length;
        if (INT_RE.test(tok)) { out.push({ kind: 'number', value: Number(tok) }); continue; }
        const r = ref(tok);
        if (r.error !== undefined) return { error: r.error };
        out.push({ kind: r.kind, value: r.get() });
      }
      return { tokens: out };
    };
    const evaluate = (expr, want) => {
      const t = tokenize(expr.trim());
      if (t.error !== undefined) return t;
      const toks = t.tokens;
      if (!toks.length || toks[0].op !== undefined || toks.at(-1).op !== undefined) return { error: CODE.operation };
      let acc = toks[0];
      for (let k = 1; k < toks.length; k += 2) {
        const op = toks[k].op; const b = toks[k + 1];
        if (acc.kind !== b.kind) return { error: CODE.operation };
        if (acc.kind === 'text') { if (op !== '+') return { error: CODE.operation }; acc = { kind: 'text', value: acc.value + b.value }; continue; }
        const v = op === '+' ? acc.value + b.value : op === '-' ? acc.value - b.value : op === '*' ? acc.value * b.value : b.value === 0 ? null : Math.trunc(acc.value / b.value);
        if (v === null) return { error: CODE.operation };
        acc = { kind: 'number', value: INT32(v) };
      }
      if (acc.kind !== want) return { error: CODE.operation };
      return acc;
    };

    /* ---------------- 指令 ---------------- */
    /* 结果：null 成功；数字 返回码；'unmodeled'（已计）；'silent' 成功但没有“指令成功”这回事（不会发生在这里） */
    const assign = (line) => {
      const m = ASSIGN_RE.exec(line);
      if (!m) return CODE.invalid;
      const [, name, op, rhs] = m;
      const target = ref(name);
      if (target.error !== undefined) return target.error;
      let value;
      if (op === '++' || op === '--') { if (target.kind !== 'number' || rhs.trim()) return CODE.operation; value = target.get() + (op === '++' ? 1 : -1); }
      else {
        /* NIS：文字加法不能前置，右边出现自身时自身必须在最前——"x"+t0.txt 里自身不在最前就是无效运算 */
        if (target.kind === 'text' && op === '=' && rhs.includes(name) && !rhs.trim().startsWith(name)) return CODE.operation;
        const e = evaluate(rhs, target.kind);
        if (e.error !== undefined) return e.error;
        value = e.value;
        if (op === '+=') value = target.kind === 'text' ? target.get() + value : target.get() + value;
        if (op === '-=') { if (target.kind !== 'number') return CODE.operation; value = target.get() - value; }
      }
      return target.set(value) ?? null;
    };
    const args = (rest) => rest.split(',').map((s) => s.trim());
    const compOnPage = (token) => {
      const pageComps = comps[page];
      const name = DIGITS_RE.test(token) ? pageIdMaps[page].get(Number(token)) : token;
      const c = name !== undefined ? pageComps[name] : undefined;
      return c ? { name, id: c.id, def: c.def, attrs: c.attrs } : null;
    };
    const runEvent = (lines, from) => { for (const l of lines ?? []) { const r = execute(l, from); if (typeof r === 'number' && r !== CODE.ok) send([r]); } };
    const loadPage = (p) => {
      if (!Number.isInteger(p) || p < 0 || p >= project.length) return CODE.page;
      const prev = comps[p];
      const next = fresh(p);
      /* 全局控件的值跨页保留 */
      for (const name in prev) if (prev[name].def.global) next[name] = prev[name];
      comps[p] = next;
      page = p; pubRev++; io.emit('page', { page, name: project[p].name }); io.mark();
      later(0, () => runEvent(project[p].init, 'init'));
      return null;
    };
    const touchEvent = (c, event, real) => {
      const press = event === 'press';
      if (real && (press ? c.def.sendPress : c.def.sendRelease)) send([0x65, page, c.id, press ? 1 : 0]);
      if (!real && (press ? c.def.sendPress : c.def.sendRelease)) gap('whether click sends the component ID (0x65) is not documented', { component: c.name, event });
      runEvent(press ? c.def.press : c.def.release, `${c.name}.${event}`);
    };
    const printBytes = (rest) => {
      const hex = rest.replace(/\s+/g, '');
      if (!HEX_PAIRS_RE.test(hex)) return CODE.params;
      wire([...Buffer.from(hex, 'hex')]);
      return null;
    };
    /* from：'serial' 是主机发来的指令（受 bkcmd 管），其余是工程事件代码 */
    const execute = (line, from) => {
      const text = line.trim();
      const sp = text.indexOf(' ');
      const name = sp < 0 ? text : text.slice(0, sp); const rest = sp < 0 ? '' : text.slice(sp + 1);
      if (sleeping && from === 'serial' && text.replace(/\s/g, '') !== 'sleep=0') { gap('which serial instructions a sleeping screen executes is not documented', { instruction: text }); return 'unmodeled'; }
      if (ASSIGN_TEST_RE.test(text) && !CMD_PREFIX_RE.test(text)) return assign(text);
      switch (name) {
        case 'page': { if (!rest.trim()) return CODE.params; const p = pageIndex(rest.trim()); return p < 0 ? CODE.page : loadPage(p); }
        case 'sendme': wire([0x66, page, 0xff, 0xff, 0xff]); return null;
        case 'get': {
          const r = ref(rest.trim());
          if (r.error !== undefined) return r.error;
          if (r.kind === 'text') {
            const s = r.get();
            const n = s.length;
            const out = new Array(n + 4);
            out[0] = 0x70;
            for (let i = 0; i < n; i++) out[i + 1] = s.charCodeAt(i) & 0xff;
            out[n + 1] = 0xff; out[n + 2] = 0xff; out[n + 3] = 0xff;
            wire(out);
          } else {
            const v = r.get();
            wire([0x71, v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff, 0xff, 0xff, 0xff]);
          }
          return null;
        }
        case 'click': {
          const a = args(rest); if (a.length !== 2) return CODE.params;
          const c = compOnPage(a[0]); if (!c) return CODE.component;
          if (a[1] !== '0' && a[1] !== '1') return CODE.params;
          touchEvent(c, a[1] === '1' ? 'press' : 'release', false);
          return null;
        }
        case 'vis': case 'tsw': {
          const a = args(rest); if (a.length !== 2) return CODE.params;
          if (a[1] !== '0' && a[1] !== '1') return CODE.params;
          /* NIS：255 = 本页全部控件 */
          const val = Number(a[1]);
          if (a[0] === '255') {
            const pageComps = comps[page];
            for (const n in pageComps) pageComps[n].attrs[name] = val;
          } else {
            const hit = compOnPage(a[0]);
            if (!hit) return CODE.component;
            hit.attrs[name] = val;
          }
          pubRev++;
          io.mark();
          return null;
        }
        case 'rest': later(0, () => { wire.cancel(); boot(); }); return null;
        case 'ref': { const a = rest.trim(); if (a !== '0' && !compOnPage(a)) return CODE.component; return null; }
        case 'printh': return printBytes(rest);
        case 'prints': {
          const [attr, n] = args(rest); const r = ref(attr ?? '');
          if (r.error !== undefined) return r.error;
          if (r.kind === 'text') wire(latin1Bytes(r.get()));
          else {
            const v = r.get();
            const count = Number(n) || 4;
            const out = [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
            wire(count < 4 ? out.slice(0, count) : out);
          }
          return null;
        }
        default: break;
      }
      if (UNMODELED.has(name)) { gap('instruction not modeled (no pixels, files or audio in the model)', { instruction: text }); return 'unmodeled'; }
      return CODE.invalid;
    };
    function onInstruction(line) {
      commands++;
      pushLog(line);
      io.emit('instruction', { line });
      const r = execute(line, 'serial');
      io.mark();
      if (r === 'unmodeled') return;
      const code = r ?? CODE.ok;
      const report = code === CODE.ok ? bkcmd === 1 || bkcmd === 3 : bkcmd >= 2;
      if (report) wire.whenQuiet(() => send([code]));
    }

    const boot = () => {
      page = 0; bkcmd = 2; sleeping = 0; system = { ...SYSTEM }; rx = []; ffs = 0;
      comps = project.map((_, p) => fresh(p));
      runEvent(io.params.startup, 'startup');
      loadPage(0);
    };
    later(0, boot);

    const pageAttributes = (pageIndex) => {
      const src = comps[pageIndex];
      const out = {};
      for (const n in src) {
        const attrs = src[n].attrs;
        const copy = {};
        for (const k in attrs) {
          const v = attrs[k];
          copy[k] = typeof v === 'string' ? show(v) : v;
        }
        out[n] = copy;
      }
      return out;
    };
    const pubState = () => ({ page, pageName: project[page].name, attributes: pageAttributes(page) });
    const rawPublish = publisher(OUTPUTS, pubState);
    const state = () => {
      const pagesOut = {};
      for (let i = 0; i < project.length; i++) {
        const src = comps[i];
        const pOut = {};
        const isCurrent = i === page;
        for (const n in src) {
          const c = src[n];
          if (!isCurrent && !c.def.global) continue;
          const attrs = c.attrs;
          const copy = {};
          for (const k in attrs) {
            const v = attrs[k];
            copy[k] = typeof v === 'string' ? show(v) : v;
          }
          pOut[n] = copy;
        }
        pagesOut[project[i].name] = pOut;
      }
      return {
        model: io.params.model, baud, bkcmd, sleep: sleeping, page, pageName: project[page].name,
        attributes: pageAttributes(page),
        pages: pagesOut,
        system: { ...system }, log: readLog(), touches: touches.map((t) => ({ ...t })), commands, unmodeled,
      };
    };
    return {
      state,
      publish() {
        if (pubRev === lastPubRev) return null;
        lastPubRev = pubRev;
        return rawPublish();
      },
      power: (on) => { for (const cancel of [...timers]) cancel(); wire.cancel(); if (on) later(0, boot); },
      actions: {
        touch({ component, event = 'tap', value }) {
          const entry = comps[page][component];
          const record = { component, event, page, us: Math.round(io.nowUs()) };
          if (!entry || !entry.attrs.vis || !entry.attrs.tsw) { record.ignored = !entry ? 'not on the current page' : 'hidden or touch disabled'; touches.push(record); io.emit('touch', record); io.mark(); return; }
          const c = { name: component, id: entry.id, def: entry.def, attrs: entry.attrs };
          if (value !== undefined && 'val' in entry.attrs) { entry.attrs.val = INT32(value); pubRev++; }
          touches.push(record); io.emit('touch', record);
          if (event !== 'release') touchEvent(c, 'press', true);
          if (event !== 'press') touchEvent(c, 'release', true);
          io.mark();
        },
      },
    };
  },
};
