/**
 * [INPUT]: 依赖 ../reply 的 replyPort，../define 的 int、inputs、observe、observeInputs、publishes、publisher。
 * [OUTPUT]: 对外提供 syn6288（宇音天下 SYN6288 中文语音合成芯片，UART）设备定义与 synFrame(cmd, param, bytes)。
 * [POS]: sim/devices/audio 的 UART 协议模型：观测的是固件送去朗读的文本（按帧里声明的编码解码）、文本里的控制标记与 BUSY 脚；不合成声音。
 *        依据《SYN6288 中文语音合成芯片数据手册》（北京宇音天下，2011-09-06 更新，DFRobot 镜像）：
 *        - 帧 FD 长度高 长度低 命令字 参数 文本… 异或校验；长度 = 命令字 + 参数 + 文本 + 校验的字节数，必须与实际相符；校验 = FD 起到最后一个文本字节的逐字节异或；
 *          文本不超过 200 字节；帧内字节间隔不超过 8 ms（超过即丢弃已收到的半帧），9600 8N1（每次复位回到 9600）。
 *        - 命令：01 合成（参数 bit7..3 背景音乐 0..15、bit2..0 文本编码 0 GB2312 / 1 GBK / 2 BIG5 / 3 UNICODE 大端），新的合成帧打断正在合成的；
 *          02 停止、03 暂停、04 恢复、21 查询状态（回 0x4E 忙 / 0x4F 空闲）、31 设波特率（参数 0 9600 / 1 19200 / 2 38400）、88 掉电。
 *        - 单字节回传：上电初始化成功 0x4A；收到正确的帧 0x41；帧错误 0x45；合成结束自动回 0x4F。
 *        - 文本内控制标记 [v?] 前景音量 0..16（默认 10）、[m?] 背景音量 0..16（默认 4）、[t?] 语速 0..5（默认 4），超出取最大值；[d] 恢复默认；
 *          其余标记（[n?] [y?] [x?] [b?] [o?] [r] [2] [3]）只原样保留在文本里，不改变观测量。spoken 是去掉全部 [..] 标记后的文本。
 *        - Ready/Busy 脚：高 = 忙（合成或播放中）、低 = 空闲。
 *        取舍（手册未写）：手册没给合成时长与初始化时长，朗读时长按 charMs × 字符数（spoken 的字符数；缺省 250 ms/字，模型取舍）计，BUSY 时长与 0x4F 的时刻据此而来，
 *        这类时序断言没有依据；初始化 0x4A 在上电 initMs（缺省 0）后发出；对命令帧的回传在帧收齐、端口安静一个字符时间后开始（../reply.mjs 的统一规则，手册没给应答时延），合成结束的 0x4F 在结束时发出。0x31 回 0x41 发完后本端改用新波特率。
 *        0x88 掉电之后的唤醒方式与 10 s 自动回睡的细节手册写得不完整，掉电期间收到的帧不执行，计 unmodeled；表外命令字回 0x45 并计 unmodeled。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { int, inputs, observe, observeInputs, publishes, publisher } from '../define.mjs';
import { replyPort } from '../reply.mjs';

const BAUDS = [9600, 19200, 38400];
const START = 0xfd;
const MAX_TEXT = 200;
const GAP_US = 8000;
const REPLY = { init: 0x4a, ok: 0x41, error: 0x45, busy: 0x4e, idle: 0x4f };
const CMD = { speak: 0x01, stop: 0x02, pause: 0x03, resume: 0x04, status: 0x21, baud: 0x31, powerDown: 0x88 };
const ENCODINGS = ['gb2312', 'gbk', 'big5', 'utf-16be'];
const DEFAULTS = { volume: 10, music: 4, speed: 4 };
const TAGS = { v: ['volume', 16], m: ['music', 16], t: ['speed', 5] };

const DECODERS = Object.create(null);
const decodeText = (encoding, bytes) => (DECODERS[encoding] ??= new TextDecoder(encoding)).decode(bytes);
const xorRange = (bytes, end) => {
  let acc = 0;
  for (let i = 0; i < end; i++) acc ^= bytes[i];
  return acc;
};
/** 一帧：FD LenH LenL CMD PARAM 文本… XOR（PARAM 为 null 时没有参数字节，如 02/03/04/21/88）。 */
export function synFrame(command, param = null, bytes = []) {
  const hasParam = param !== null;
  const n = bytes.length;
  const length = 2 + (hasParam ? 1 : 0) + n;
  const out = new Array(3 + length);
  let pos = 0;
  out[pos++] = START;
  out[pos++] = length >> 8;
  out[pos++] = length & 0xff;
  out[pos++] = command;
  if (hasParam) out[pos++] = param;
  for (let i = 0; i < n; i++) out[pos++] = bytes[i];
  out[pos] = xorRange(out, pos);
  return out;
}

const SPEECH = { charMs: int(1, 10_000, 250) };
const SPEECH_INPUTS = inputs(SPEECH, { charMs: ['ms', 'Speaking time per character (model assumption; the datasheet gives none).'] });

const OUTPUTS = publishes('tts', {
  status: ['string', 'Synthesis status: idle / speaking / paused / asleep.'],
  text: ['string', 'The last text sent for synthesis, decoded with the encoding its frame declared, control tags included.'],
  spoken: ['string', 'The last text without its [..] control tags.'],
  volume: ['number', 'Foreground volume 0..16 set by [v?] tags (10 by default).'],
  speed: ['number', 'Speaking speed 0..5 set by [t?] tags (4 by default).'],
  utterances: ['number', 'Synthesis frames accepted.'],
});

export const syn6288 = {
  type: 'syn6288', chips: ['SYN6288'], needs: ['uart'], pins: ['tx', 'rx'], optionalPins: ['busy'], actions: ['set'],
  params: { ...SPEECH, initMs: int(0, 10_000, 0) },
  setParams: SPEECH_INPUTS,
  observations: [
    ...observeInputs(SPEECH_INPUTS),
    ...observe({ string: 'encoding', number: 'music backgroundMusic baud frames badFrames unmodeled', array: 'texts' }),
    ...OUTPUTS,
  ],
  create(io) {
    const speech = { charMs: io.params.charMs };
    let status = 'idle'; let text = ''; let spoken = ''; let encoding = null; let backgroundMusic = 0;
    let tone = { ...DEFAULTS }; let baud = BAUDS[0];
    let utterances = 0; let frames = 0; let badFrames = 0; let unmodeled = 0; let texts = [];
    let rx = []; let lastByteUs = -Infinity; let remainingUs = 0; let startedUs = 0; let endCancel = null;
    const timers = new Set();
    const later = (us, fn) => {
      const cancel = () => { stop(); timers.delete(cancel); };
      const stop = io.after(Math.max(0, us), () => { timers.delete(cancel); fn(); });
      timers.add(cancel);
      return cancel;
    };
    const wire = replyPort(io, baud, (byte) => receive(byte), later);
    let nextBaud = null;
    /* 对命令帧的回传；0x31 的新波特率在 0x41 发完之后生效 */
    const send = (byte) => { const rate = nextBaud; nextBaud = null; wire.afterSent([byte], rate === null ? null : () => { baud = rate; wire.setBaud(rate); io.mark(); }); };

    const hasBusy = io.has('busy');
    const busyPin = () => { if (hasBusy) io.drive('busy', status === 'speaking' ? 1 : 0); };
    const setStatus = (next) => { status = next; busyPin(); io.mark(); };
    const finish = () => { endCancel = null; remainingUs = 0; setStatus('idle'); wire([REPLY.idle]); io.emit('spoken', { text }); };
    const runClock = () => { startedUs = io.nowUs(); endCancel = later(remainingUs, finish); };
    const freeze = () => { if (status === 'speaking') remainingUs -= io.nowUs() - startedUs; endCancel?.(); endCancel = null; };

    /* 控制标记：[v?] [m?] [t?] 改音量/背景音量/语速（超出取最大），[d] 恢复默认；其余只保留在文本里 */
    const applyTags = (value) => {
      for (const [, name, digits] of value.matchAll(/\[([a-z])(\d*)\]/gi)) {
        const tag = name.toLowerCase();
        if (tag === 'd') { tone = { ...DEFAULTS }; continue; }
        if (!(tag in TAGS) || digits === '') continue;
        const [key, max] = TAGS[tag];
        tone[key] = Math.min(max, Number(digits));
      }
    };
    const speak = (param, bytes) => {
      encoding = ENCODINGS[param & 0x07];
      if (!encoding) { unmodeled++; io.emit('unmodeled', { reason: 'text encoding code not in the datasheet', command: CMD.speak, param }); return false; }
      backgroundMusic = param >> 3;
      text = decodeText(encoding, bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes)).replace(/\0+$/, '');
      spoken = text.replace(/\[[^\]]*\]/g, '');
      applyTags(text);
      utterances++; texts = [...texts, text].slice(-20);
      freeze(); remainingUs = [...spoken].length * speech.charMs * 1000;
      io.emit('speak', { text, encoding, backgroundMusic });
      setStatus('speaking'); runClock();
      return true;
    };
    const run = {
      [CMD.speak]: (param, bytes) => speak(param, bytes),
      [CMD.stop]: () => { freeze(); remainingUs = 0; setStatus('idle'); return true; },
      [CMD.pause]: () => { if (status === 'speaking') { freeze(); setStatus('paused'); } return true; },
      [CMD.resume]: () => { if (status === 'paused') { setStatus('speaking'); runClock(); } return true; },
      [CMD.status]: () => { wire.afterSent([status === 'speaking' ? REPLY.busy : REPLY.idle]); return 'answered'; },
      [CMD.baud]: (param) => {
        if (!(param in BAUDS)) { unmodeled++; io.emit('unmodeled', { reason: 'baud code not in the datasheet', command: CMD.baud, param }); return false; }
        nextBaud = BAUDS[param];
        return true;
      },
      [CMD.powerDown]: () => { freeze(); remainingUs = 0; setStatus('asleep'); return true; },
    };
    /* 带参数字节的命令：01、31；其余命令帧只有命令字 */
    const WITH_PARAM = new Set([CMD.speak, CMD.baud]);
    const execute = (frame) => {
      frames++;
      const command = frame[3];
      const handler = run[command];
      if (!handler) { unmodeled++; io.emit('unmodeled', { reason: 'command not in the datasheet', command }); send(REPLY.error); return; }
      if (status === 'asleep') { unmodeled++; io.emit('unmodeled', { reason: 'wake-up after 0x88 is not modelled', command }); return; }
      const param = WITH_PARAM.has(command) ? frame[4] : null;
      const bytes = frame.slice(WITH_PARAM.has(command) ? 5 : 4, -1);
      io.emit('command', { command, param, length: bytes.length });
      const outcome = handler(param, bytes);
      if (outcome === 'answered') return;
      send(outcome ? REPLY.ok : REPLY.error);
    };
    const bad = (bytes) => { badFrames++; io.emit('bad-frame', { bytes }); send(REPLY.error); };
    const receive = (byte) => {
      const now = io.nowUs();
      if (rx.length && now - lastByteUs > GAP_US) rx = [];
      lastByteUs = now;
      if (!rx.length && byte !== START) return;
      rx.push(byte);
      if (rx.length < 3) return;
      const length = (rx[1] << 8) | rx[2];
      const textLength = length - 3;
      if (length < 2 || textLength > MAX_TEXT) { const frame = rx; rx = []; bad(frame); return; }
      if (rx.length < 3 + length) return;
      const frame = rx; rx = [];
      if (xorRange(frame, frame.length - 1) !== frame[frame.length - 1]) { bad(frame); return; }
      execute(frame);
    };

    const boot = () => {
      rx = []; status = 'idle'; tone = { ...DEFAULTS }; baud = BAUDS[0]; wire.setBaud(baud); remainingUs = 0; busyPin();
      later(io.params.initMs * 1000, () => wire([REPLY.init]));
    };
    boot();

    const pubState = () => ({ status, text, spoken, volume: tone.volume, speed: tone.speed, utterances });
    const state = () => ({
      ...speech, status, text, spoken, encoding, backgroundMusic, volume: tone.volume, music: tone.music, speed: tone.speed, baud,
      utterances, frames, badFrames, unmodeled, texts,
    });
    return {
      state,
      publish: publisher(OUTPUTS, pubState),
      power(on) { for (const cancel of [...timers]) cancel(); wire.cancel(); endCancel = null; if (on) boot(); else if (hasBusy) io.drive('busy', null); io.mark(); },
      actions: { set(args) { if (args.charMs !== undefined) speech.charMs = args.charMs; io.mark(); } },
    };
  },
};
