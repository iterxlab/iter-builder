/**
 * [INPUT]: 无依赖（设备把 io.uart 的写函数与 io.after 交进来）。
 * [OUTPUT]: 对外提供 SILENT、RESULT_CODES、atCommandLine（ITU-T V.250 命令行引擎：回显、S3/S4/S5、A/ 重复、基本命令与扩展命令拼接、V0/V1 结果码格式）
 *           与 splitArgs（扩展命令参数按逗号切开，引号内的逗号不切）。
 * [POS]: sim/devices/uart 的共用 AT 层：at-modem 与 uart-bridge 的 AT 配置态都只写命令表，命令行的切分、回显与结果码格式只在这里写一次。
 *        依据 ITU-T V.250 (07/2003)：§5.2.1 命令行以 "AT"/"at" 开头、以 S3（缺省 CR）结束；§5.2.2 S5（缺省 BS）删去上一个字符；
 *        §5.2.4 "A/" 重复上一条命令行（不需要 S3）；§5.3 基本命令是一个字母（或 & + 字母）后跟可选数字，D 吃掉本行剩下的全部字符；
 *        扩展命令以 "+" 开头，多条扩展命令之间用 ";" 分隔；§5.7.1 结果码：V1 为 <S3><S4>文本<S3><S4>、V0 为数字<S3>；
 *        信息文本 V1 为 <S3><S4>文本<S3><S4>、V0 为 文本<S3><S4>。§6.2.4 E0/E1 回显。
 *        命令表给每条命令一个处理函数，返回 { info?: [行], result: 'OK' | 'ERROR' | {text, code} | null } 或 undefined（命令表外）：
 *        result null 表示命令自己稍后给出最终结果（异步，如 CMGS 的 '>' 提示、拨号）；SILENT 表示设备已自己计了 unmodeled、这次不应答；undefined 表示模型不认识这条命令（交给 onUnknown，
 *        本行剩下的命令不再执行、不发结果码——HOST_CONTRACT §9.1 unmodeled 的取舍由设备写在自己的文件头）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const CR = 0x0d; const LF = 0x0a;
/* 命令表认识这条命令、但这一次模型给不出真片的反应（已由设备自己计 unmodeled）：不应答，本行剩下的命令不执行，也不再交给 onUnknown */
export const SILENT = Object.freeze({ silent: true });

/* V.250 表 1：数字结果码 */
export const RESULT_CODES = { OK: 0, CONNECT: 1, RING: 2, 'NO CARRIER': 3, ERROR: 4, 'NO DIALTONE': 6, BUSY: 7, 'NO ANSWER': 8 };

const EXT_CHAR = new Uint8Array(128);
for (const s of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789!%-./:_') EXT_CHAR[s.charCodeAt(0)] = 1;
const BASIC_CHAR = new Uint8Array(128);
for (const s of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz&%\\') BASIC_CHAR[s.charCodeAt(0)] = 1;
const isDigit = (c) => c >= 48 && c <= 57;

/** 扩展命令参数：逗号分隔，引号内的逗号与空格保留，外层引号去掉；空串 → [] */
export function splitArgs(text) {
  const len = text.length;
  if (len === 0) return [];
  const out = [];
  let cur = '';
  let segStart = 0;
  let quoted = false;
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c === 34) {
      if (i > segStart) cur += text.slice(segStart, i);
      quoted = !quoted;
      segStart = i + 1;
    } else if (c === 44 && !quoted) {
      const item = cur ? (i > segStart ? cur + text.slice(segStart, i) : cur) : text.slice(segStart, i);
      out.push(item.trim());
      cur = '';
      segStart = i + 1;
    }
  }
  const last = cur ? (len > segStart ? cur + text.slice(segStart, len) : cur) : text.slice(segStart, len);
  out.push(last.trim());
  return out;
}

/* 一条命令行 → 命令序列 [{name, op, args, raw}]：name 规范为大写（'E'、'&F'、'+CSQ'、'D'），op 为 '' | '?' | '=?' | '=' */
function parseLine(body) {
  const cmds = []; let i = 0;
  const len = body.length;
  while (i < len) {
    const cc = body.charCodeAt(i);
    if (cc === 32 || cc === 59) { i++; continue; } // ' ' | ';'
    if (cc === 43 || cc === 94 || cc === 42 || cc === 36 || cc === 35) { // + ^ * $ #
      /* 扩展命令：名字到 '=' / '?' / ';' 为止；参数到不在引号内的 ';' 为止 */
      let j = i + 1;
      let hasLower = false;
      while (j < len) {
        const ch = body.charCodeAt(j);
        if (ch >= 128 || !EXT_CHAR[ch]) break;
        if (ch >= 97 && ch <= 122) hasLower = true;
        j++;
      }
      const rawName = body.slice(i, j);
      const name = hasLower ? rawName.toUpperCase() : rawName;
      /* 只有前缀没有名字：不合语法 */
      if (name.length === 1) { cmds.push({ name: null, op: '', args: '', raw: body.slice(i) }); break; }
      let op = ''; let args = '';
      if (j + 1 < len && body.charCodeAt(j) === 61 && body.charCodeAt(j + 1) === 63) { op = '=?'; j += 2; }
      else if (j < len && body.charCodeAt(j) === 63) { op = '?'; j++; }
      else if (j < len && body.charCodeAt(j) === 61) { op = '='; j++; }
      let k = j; let quoted = false;
      while (k < len) {
        const ch = body.charCodeAt(k);
        if (!quoted && ch === 59) break;
        if (ch === 34) quoted = !quoted;
        k++;
      }
      args = body.slice(j, k);
      cmds.push({ name, op, args, raw: body.slice(i, k) });
      i = k;
      continue;
    }
    if (cc < 128 && BASIC_CHAR[cc]) {
      let name = body[i].toUpperCase(); let j = i + 1;
      if ((cc === 38 || cc === 37 || cc === 92) && j < len) { name += body[j].toUpperCase(); j++; } // & % \
      if (name === 'D') { cmds.push({ name, op: '=', args: body.slice(j), raw: body.slice(i) }); break; }
      if (name === 'S') {
        /* Sn? / Sn=v */
        let k = j; while (k < len && isDigit(body.charCodeAt(k))) k++;
        const reg = body.slice(j, k);
        if (k < len && body.charCodeAt(k) === 63) { cmds.push({ name: 'S' + reg, op: '?', args: '', raw: body.slice(i, k + 1) }); i = k + 1; continue; }
        if (k < len && body.charCodeAt(k) === 61) { let m = k + 1; while (m < len && isDigit(body.charCodeAt(m))) m++; cmds.push({ name: 'S' + reg, op: '=', args: body.slice(k + 1, m), raw: body.slice(i, m) }); i = m; continue; }
        cmds.push({ name: 'S' + reg, op: '', args: '', raw: body.slice(i, k) }); i = k; continue;
      }
      let k = j; while (k < len && isDigit(body.charCodeAt(k))) k++;
      if (k < len && body.charCodeAt(k) === 63) { cmds.push({ name, op: '?', args: '', raw: body.slice(i, k + 1) }); i = k + 1; continue; }
      cmds.push({ name, op: '', args: body.slice(j, k), raw: body.slice(i, k) });
      i = k;
      continue;
    }
    /* 命令行里不合语法的字符：整行 ERROR（V.250 §5.2.1） */
    cmds.push({ name: null, op: '', args: '', raw: body.slice(i) });
    break;
  }
  return cmds;
}

/**
 * 命令行引擎。o = { write(bytes)（结果码、信息文本、URC、提示符）, echo?(bytes)（回显，缺省同 write）, whenQuiet?(fn)（命令行的应答何时开始，见 ../reply.mjs；不给则立即）,
 *                  commands: {name: handler}, onUnknown(cmd), onLine?(line), onBusy?(byte)（异步命令执行中收到的字节）, echo = true, verbose = true, rawInput?: () => (byte) => boolean }。
 * 一条命令行（S3 结束或 A/）的应答——信息文本、结果码、提示符，以及应答发出之前产生的 URC——先留着，等 whenQuiet 再按顺序写出：
 * V.250 §5.6.1 说主机会在 S3 之后追加 LF 等字符，应答不能压在主机还在发的终止序列上。回显随收随发。
 * rawInput 返回一个字节处理函数时，该字节交给它（如 CMGS 的正文输入），处理函数返回 false 表示退出原始输入。
 * handler(cmd, ctx) 的 ctx：{ final(result)（异步命令稍后给出最终结果）, settings }。
 */
export function atCommandLine(o) {
  const settings = { echo: o.echo ?? true, verbose: o.verbose ?? true, s3: CR, s4: LF, s5: 0x08 };
  const echoFn = o.echo ?? o.write;
  const lineBuf = Buffer.allocUnsafe(1025);
  let lineLen = 0; let last = null; let sawA = false; let busy = false; let raw = null; let justEnded = false;
  /* 命令行的应答在终止序列结束前留在 held 里 */
  let holding = false; let held = [];
  const send = (b) => {
    if (holding) { for (let i = 0; i < b.length; i++) held.push(b[i]); }
    else o.write(b);
  };
  const sendStr = (s) => {
    const len = s.length;
    if (holding) {
      for (let i = 0; i < len; i++) held.push(s.charCodeAt(i) & 0xff);
    } else {
      const out = new Array(len);
      for (let i = 0; i < len; i++) out[i] = s.charCodeAt(i) & 0xff;
      o.write(out);
    }
  };
  const release = () => { if (!holding) return; holding = false; const out = held; held = []; if (out.length) o.write(out); };
  const answer = (body) => { holding = true; run(body); if (o.whenQuiet) o.whenQuiet(release); else release(); };
  const crlf = () => (settings.s3 === CR && settings.s4 === LF ? '\r\n' : String.fromCharCode(settings.s3, settings.s4));
  const info = (text) => { const eol = crlf(); return settings.verbose ? `${eol}${text}${eol}` : `${text}${eol}`; };
  const finalText = (result) => {
    const text = typeof result === 'string' ? result : result.text;
    if (settings.verbose) { const eol = crlf(); return `${eol}${text}${eol}`; }
    const code = typeof result === 'string' ? RESULT_CODES[text] : result.code;
    /* 没有数字形式的结果码（+CME ERROR 等）在 V0 下仍是文本（3GPP TS 27.007 §9.1） */
    return code === undefined ? `${text}${crlf()}` : `${code}${String.fromCharCode(settings.s3)}`;
  };
  const api = {
    settings,
    /** 主动结果码（URC）与信息行：按当前 V 格式加行尾 */
    urc: (text) => sendStr(info(text)),
    /** 原样字节（提示符、正文） */
    raw: (s) => (typeof s === 'string' ? sendStr(s) : send(s)),
    final: (result) => { busy = false; sendStr(finalText(result)); },
    /** 异步命令结束但模型给不出最终结果（设备已计 unmodeled）：不发结果码，重新受理命令行 */
    idle: () => { busy = false; },
    /** 正在执行异步命令：期间不受理新命令行（V.250 §5.6.1 由 DCE 决定，模型取“忽略”） */
    get busy() { return busy; },
    enterRaw(handler) { raw = handler; },
    receive,
  };

  function run(body) {
    if (body.length === 0) { sendStr(finalText('OK')); return; }
    const cmds = parseLine(body);
    let out = '';
    for (let n = 0; n < cmds.length; n++) {
      const cmd = cmds[n];
      if (cmd.name === null) { sendStr(out + finalText('ERROR')); return; }
      const handler = o.commands[cmd.name];
      const r = handler ? handler(cmd, api) : undefined;
      if (r === undefined || r === SILENT) {
        if (out.length) sendStr(out);
        if (r === undefined) o.onUnknown(cmd);
        return;
      }
      if (r.info) for (let i = 0; i < r.info.length; i++) out += info(r.info[i]);
      if (r.result === null) { if (out.length) sendStr(out); busy = true; return; }
      if (r.result !== 'OK') { sendStr(out + finalText(r.result)); return; }
    }
    sendStr(out + finalText('OK'));
  }

  function receive(byte) {
    /* 主机按 CR LF 结束命令行（TinyGSM 的 AT_NL）：紧跟 S3 的 LF 属于上一行的结束符，不进下一行，也不进 '>' 之后的正文 */
    const afterS3 = justEnded; justEnded = false;
    if (afterS3 && byte === settings.s4) { if (settings.echo) echoFn([byte]); return; }
    if (raw) { if (raw(byte) === false) raw = null; return; }
    /* 异步命令执行中收到的字节不进命令行；设备可以如实回应（ESP8266 AT 的 busy p...），缺省忽略 */
    if (busy) { o.onBusy?.(byte); return; }
    if (settings.echo) echoFn([byte]);
    /* A/：重复上一行，不需要 S3（V.250 §5.2.4） */
    if (lineLen === 0 && (byte === 0x41 || byte === 0x61)) { sawA = true; lineBuf[lineLen++] = byte; return; }
    if (sawA && lineLen === 1 && byte === 0x2f) {
      lineLen = 0; sawA = false;
      if (last !== null) answer(last);
      return;
    }
    sawA = false;
    if (byte === settings.s5) { if (lineLen > 0) lineLen--; return; }
    if (byte === settings.s3) {
      justEnded = true;
      const len = lineLen; lineLen = 0;
      /* 行首的 "AT" 之前的字符是噪声（V.250 §5.2.1：DCE 一直在找 "AT"） */
      let at = -1;
      for (let i = 0; i + 1 < len; i++) {
        if ((lineBuf[i] | 0x20) === 0x61 && (lineBuf[i + 1] | 0x20) === 0x74) { at = i; break; }
      }
      if (at < 0) return;
      const body = lineBuf.toString('latin1', at + 2, len);
      if (o.onLine) o.onLine(lineBuf.toString('latin1', at, len));
      last = body;
      answer(body);
      return;
    }
    lineBuf[lineLen++] = byte;
    if (lineLen > 1024) lineLen = 0;
  }
  return api;
}
