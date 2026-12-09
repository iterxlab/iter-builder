/**
 * [INPUT]: 依赖 ../reply 的 replyPort，../define 的 int、inputs、observe、observeInputs、publishes、publisher。
 * [OUTPUT]: 对外提供 dfplayerMini（DFRobot DFPlayer Mini 串口 MP3 模块，dfplayer-mini 设备定义）、yx5300（Catalex Serial MP3 Player 的 YX5300-24SS，同一帧协议）、
 *           DFPLAYER（命令号、错误码、时序常量）、dfplayerFrame(cmd, param, feedback) 与 shortFrame(cmd, param, feedback)（不带校验和的 8 字节帧）。
 * [POS]: sim/devices/audio 的 UART 协议模型：固件看到的是串口应答与 BUSY 脚，声音本身不建模（不输出 PCM），播放进度按曲目时长推进。
 *        依据 DFPlayer Mini 手册（DFRobot SKU DFR0299）与 DFRobotDFPlayerMini 1.0.6 的实际收发；两者冲突处按真实库与真机取舍，逐条如下：
 *        - 帧 7E FF 06 CMD FB DH DL CKH CKL EF，9600 8N1。校验和 = -(VER..DL 之和)，16 位、高字节在前：这是库 calculateCheckSum/validateStack 的算法，
 *          库收到校验不符的帧判 WrongStack；手册各示例的校验和写错，不采用。
 *        - 上电或 0x0C 复位后初始化 initMs，然后主动发 0x3F（参数 = 在线设备位，本模型只有 TF 卡：0x0002）。手册 3.3.1 写 1.5–3 s、随文件数变化，
 *          因此做成参数，默认取下限 1500 ms：库 begin() 复位后只等 2000 ms 的 0x3F，官方库按典型卡在 2 s 内上报设计。初始化期间收到的命令回 0x40 错误 Busy。
 *        - FB=1 时每条合法命令先回 0x41 ACK（库把 0x41 单独处理、只清发送中标志），查询命令随后再回结果；FB=1 收不到 ACK 时库下一次发送会等满 500 ms 超时，
 *          所以“查询也回 ACK”是库能正常工作的前提。出错时回 0x40 代替 ACK（不论 FB）。
 *        - 0x40 的参数按库常量：1 Busy、2 Sleeping、3 SerialWrongStack、4 CheckSumNotMatch、5 FileIndexOut、6 FileMismatch；手册 3.3.4 的 0/1/2 编码与库不一致，不采用。
 *        - TF 卡曲目播完发 0x3D（参数 = 曲目号）：库把 0x3C/0x3D 当 PlayFinished、0x3E 当普通回执；DFRobot 维基为 0x3C U 盘、0x3D TF 卡、0x3E Flash。
 *          手册 3.3.2 的表与正文互相矛盾，不采用。真机有的批次把播完消息连发两次（随芯片变体而异），不建模。
 *        - BUSY 脚：播放时低、其它（暂停、停止、睡眠、初始化）为高——手册引脚表与 DFRobot 维基、真机一致；手册 3.3.2“播放输出高”不采用。
 *        卡内容（setParams）：TF 卡根目录 tracks 个文件、每首 trackMs 毫秒，没有文件夹。所以文件夹类命令（0x0F、0x12、0x13、0x14、0x17）回 FileMismatch，0x4F 回 0；
 *        play(n) 的 n 为 0 或大于 tracks 回 FileIndexOut。播完一首后指针移到下一首并停止（手册 3.3.2 第 1、4 条）；最后一首之后回到第一首。
 *        0x11 全部循环（参数 1 开、0 关）播完自动接下一首；0x08 loop(n) 与 0x19（参数 0 开、1 关）单曲循环，循环播放中不发播完消息（曲目没有停）。
 *        音量上电/复位默认 30（手册 3.4.2），0x04/0x05 在 0..30 内步进，0x06 超过 30 按 30；EQ 0..5，越界不改。0x09 输出设备：2（TF）回到第一首并暂停，
 *        4（SLEEP）进入睡眠，U 盘/AUX/Flash 不在线不改状态；0x0A 睡眠、0x0B 恢复正常工作；睡眠中除 0x0B、0x0C、0x09 外回 Sleeping。
 *        0x10 输出设置与 0x1A DAC 只记录参数。查询：0x42 状态（高字节 0x02 = TF 卡，低字节 0 停止 / 1 播放 / 2 暂停）、0x43 音量、0x44 EQ、0x48 TF 文件数、0x4C 当前曲目、0x4F 文件夹数。
 *        未建模（发 unmodeled 事件、不应答）：0x18 随机播放、0x45 播放模式、0x46 版本、0x47/0x49/0x4B/0x4D（不在线的 U 盘/Flash）、0x4E 与其它未知命令；
 *        对命令的应答在收完帧尾、端口安静一个字符时间后开始（../reply.mjs 的统一规则，手册没给应答时延）；主动上报（上线、播完）在发生时发出。
 *        yx5300：同一个模型，型号差异是数据（MODELS），依据《YX5300-24SS Datasheet V1.0》（广州悦言）与 Catalex《Serial MP3 Player manual》v1.0.1（2015-03-17）：
 *        - §5.3.4 兼容模式：带校验和的 10 字节帧与不带校验和的 8 字节帧 7E FF 06 CMD FB DH DL EF 都收（Catalex 手册的命令表全是 8 字节）；芯片发出的帧一律带校验和。
 *          两种长度不会混淆：校验和高字节 = -(VER..DL 之和) 的高字节，和在 0x105..0x5FA 之间，所以只会是 0xFA..0xFE，不会是帧尾 0xEF。
 *          数据手册前几个例子的校验和算错（03 … FF E6 等），后面的例子表按同一算法正确，取算法。
 *        - 上电 500 ms 内发 0x3F（数据手册：500 ms 内没有即为初始化出错），initMs 默认取这个上限；默认音量 30；BUSY 播放时低（数据手册引脚 10；Catalex 载板只引出 LED，不引出 BUSY）。
 *        - 0x40 错误码与 DFRobot 库的常量相同（1 忙、2 睡眠、3 串口接收错、4 校验和错、5 曲目越界、6 找不到文件），另有 8“数据不合规则”（如最小为 1 处给 0），
 *          所以 play(0)/loop(0) 回 8，大于文件数回 5。
 *        - 0x22 带音量播放（DH 音量、DL 曲目号）；0x17 数据手册写只用于 FLASH、Catalex 手册写 TF 卡文件夹循环，两份互相矛盾，0x28（只见于 MD_YX5300 库）、0x21 组合播放（帧长不同）同样计 unmodeled。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { int, inputs, observe, observeInputs, publishes, publisher } from '../define.mjs';
import { replyPort } from '../reply.mjs';

const BAUD = 9600;
const BITS_PER_BYTE = 10; // 8N1
const FRAME = { start: 0x7e, version: 0xff, length: 0x06, end: 0xef, size: 10 };
const TF_ONLINE = 0x0002;
const DEVICE = { uDisk: 1, sd: 2, aux: 3, sleep: 4, flash: 5 };
const MAX_VOLUME = 30;
const MAX_EQ = 5;
const SHORT_SIZE = 8;
const STATE_DEVICE = 0x0200; // 0x42 回执高字节：TF 卡

export const DFPLAYER = Object.freeze({
  baud: BAUD,
  cmd: {
    next: 0x01, previous: 0x02, play: 0x03, volumeUp: 0x04, volumeDown: 0x05, volume: 0x06, eq: 0x07, loop: 0x08, device: 0x09,
    sleep: 0x0a, normal: 0x0b, reset: 0x0c, start: 0x0d, pause: 0x0e, folder: 0x0f, output: 0x10, loopAll: 0x11, mp3Folder: 0x12,
    advertise: 0x13, largeFolder: 0x14, stopAdvertise: 0x15, stop: 0x16, loopFolder: 0x17, random: 0x18, singleLoop: 0x19, dac: 0x1a,
    finishedTf: 0x3d, online: 0x3f, error: 0x40, ack: 0x41,
    readState: 0x42, readVolume: 0x43, readEq: 0x44, readTfFiles: 0x48, readTfTrack: 0x4c, readFolders: 0x4f,
  },
  error: { busy: 1, sleeping: 2, wrongStack: 3, checksum: 4, fileIndexOut: 5, fileMismatch: 6 },
});
const C = DFPLAYER.cmd;
const E = DFPLAYER.error;

const checksum6 = (f) => (-(f[1] + f[2] + f[3] + f[4] + f[5] + f[6])) & 0xffff;

/** 不带校验和的 8 字节帧：7E FF 06 CMD FB DH DL EF（YX5300 兼容模式）。 */
export function shortFrame(command, param = 0, feedback = 0) {
  return [FRAME.start, FRAME.version, FRAME.length, command, feedback, (param >> 8) & 0xff, param & 0xff, FRAME.end];
}

/** 一帧 10 字节：7E FF 06 CMD FB DH DL CKH CKL EF。 */
export function dfplayerFrame(command, param = 0, feedback = 0) {
  const dh = (param >> 8) & 0xff;
  const dl = param & 0xff;
  const sum = (-(FRAME.version + FRAME.length + command + feedback + dh + dl)) & 0xffff;
  return [FRAME.start, FRAME.version, FRAME.length, command, feedback, dh, dl, sum >> 8, sum & 0xff, FRAME.end];
}

const CARD = { tracks: int(0, 2999, 10), trackMs: int(1, 3_600_000, 3000) };
const CARD_INPUTS = inputs(CARD, {
  tracks: [null, 'Number of files in the TF card root folder (play(n) addresses them in order).'],
  trackMs: ['ms', 'Playing time of every track on the card.'],
});

/* player 事件带的输出：固件命令进入的播放状态、曲目、音量与播完次数，宿主据此公布可断言的输出 */
const OUTPUTS = publishes('player', {
  status: ['string', 'Playback status: stopped / playing / paused (BUSY is low while playing).'],
  track: ['number', 'Current track: the n-th file in the TF card root folder; points at the next track after one finishes.'],
  volume: ['number', 'Volume 0..30 (30 after power-up and reset).'],
  finished: ['number', 'Tracks played to their end (each TF card 0x3D finished report; none while single-loop repeats).'],
});

/* 型号数据：chips 是数据手册核对过的主控型号；initMs 是 0x3F 前的初始化时长缺省值；shortFrames 是否收 8 字节无校验和帧；
   zeroIndex 是曲目号 0 的错误码；folder 是回 FileMismatch 的文件夹命令；unmodeled 是本型号手册互相矛盾或没有依据、不执行的命令；extra 是本型号多出的命令 */
const MODELS = {
  'dfplayer-mini': {
    chips: ['YX5200-24SS', 'MH2024K-24SS'], initMs: 1500, shortFrames: false, zeroIndex: E.fileIndexOut,
    folder: [C.folder, C.mp3Folder, C.advertise, C.largeFolder, C.loopFolder], unmodeled: [], extra: {},
  },
  yx5300: {
    chips: ['YX5300-24SS', 'YX5300'], initMs: 500, shortFrames: true, zeroIndex: 8,
    folder: [C.folder], unmodeled: [C.loopFolder, 0x21, 0x28], extra: { playWithVolume: 0x22 },
  },
};


const AWAKE_COMMANDS = new Set([C.normal, C.reset, C.device]);
const STATUS_CODE = { stopped: 0, playing: 1, paused: 2 };
const OK = Object.freeze({});

const serialPlayer = (type) => { const model = MODELS[type]; const FOLDER_COMMANDS = new Set(model.folder); const UNMODELED = new Set(model.unmodeled); return {
  type, chips: model.chips, needs: ['uart'], pins: ['tx', 'rx'], optionalPins: ['busy'], actions: ['set'],
  params: { ...CARD, initMs: int(0, 10_000, model.initMs) },
  setParams: CARD_INPUTS,
  observations: [
    ...observeInputs(CARD_INPUTS),
    ...observe(
      { boolean: 'initializing playing paused sleeping loopAll singleLoop dacEnabled', number: 'eq commands acks errors badFrames unmodeled' },
    ),
    ...OUTPUTS,
  ],
  create(io) {
    const card = { tracks: io.params.tracks, trackMs: io.params.trackMs };
    const timers = new Set();
    let initializing = false; let sleeping = false;
    let status = 'stopped'; // stopped | playing | paused
    let track = 1; let volume = MAX_VOLUME; let eq = 0;
    let loopAll = false; let singleLoop = false; let dacEnabled = true;
    let remainingUs = 0; let startedUs = 0; let endCancel = null;
    let finished = 0; let commands = 0; let acks = 0; let errors = 0; let badFrames = 0; let unmodeled = 0;
    let rx = [];

    const later = (us, fn) => {
      const cancel = () => { stop(); timers.delete(cancel); };
      const stop = io.after(Math.max(0, us), () => { timers.delete(cancel); fn(); });
      timers.add(cancel);
      return cancel;
    };
    const cancelAll = () => { for (const cancel of [...timers]) cancel(); wire.cancel(); endCancel = null; };

    const wire = replyPort(io, BAUD, (byte) => receive(byte), later);
    /* 对命令的应答等端口安静；主动上报立即上线。帧在线上按顺序排队，后一帧在前一帧发完之后才开始 */
    const send = (command, param = 0, then = null) => wire.afterSent(dfplayerFrame(command, param, 0), then);
    const notify = (command, param = 0) => wire(dfplayerFrame(command, param, 0));
    const fail = (code) => { errors++; io.emit('error', { code }); send(C.error, code); };

    const hasBusy = io.has('busy');
    const minFrame = model.shortFrames ? SHORT_SIZE : FRAME.size;
    const busyPin = () => { if (hasBusy) io.drive('busy', status === 'playing' ? 0 : 1); };
    const setStatus = (next) => { status = next; busyPin(); io.mark(); };

    /* 播放进度：剩余时长随暂停冻结，继续时从剩余处接着走 */
    const stopClock = () => {
      if (status === 'playing') remainingUs -= io.nowUs() - startedUs;
      endCancel?.(); endCancel = null;
    };
    const runClock = () => {
      startedUs = io.nowUs();
      endCancel = later(remainingUs, trackEnded);
    };
    const begin = (n) => {
      stopClock();
      track = n; remainingUs = card.trackMs * 1000;
      setStatus('playing'); runClock();
      io.emit('play', { track });
    };
    const nextTrack = (n) => (n >= card.tracks ? 1 : n + 1);
    function trackEnded() {
      endCancel = null;
      if (singleLoop) { begin(track); return; }
      finished++;
      notify(C.finishedTf, track);
      io.emit('finished', { track });
      if (loopAll) { begin(nextTrack(track)); return; }
      track = nextTrack(track); remainingUs = 0;
      setStatus('stopped');
    }
    const halt = (next) => { stopClock(); if (next === 'stopped') remainingUs = 0; setStatus(next); };
    /* 曲目号合法才开始播放；返回值同 run 的约定 */
    const playIndex = (n) => {
      if (n === 0) return { error: model.zeroIndex };
      if (n > card.tracks) return { error: E.fileIndexOut };
      begin(n);
      return OK;
    };

    const boot = () => {
      cancelAll(); rx = [];
      initializing = true; sleeping = false;
      track = 1; volume = MAX_VOLUME; eq = 0; loopAll = false; singleLoop = false; dacEnabled = true; remainingUs = 0;
      setStatus('stopped');
      later(io.params.initMs * 1000, () => { initializing = false; notify(C.online, TF_ONLINE); io.mark(); });
    };
    const pauseForSleep = () => { if (status === 'playing') halt('paused'); sleeping = true; return OK; };

    /* 命令表：返回 OK（合法执行）、{ reply }（查询结果，排在 ACK 之后）或 { error }（回 0x40 代替 ACK） */
    const reply = (command, param) => ({ reply: [command, param] });
    const run = {
      [C.next]: () => playIndex(nextTrack(track)),
      [C.previous]: () => playIndex(track <= 1 ? card.tracks : track - 1),
      [C.play]: (p) => playIndex(p),
      [C.volumeUp]: () => { volume = Math.min(MAX_VOLUME, volume + 1); return OK; },
      [C.volumeDown]: () => { volume = Math.max(0, volume - 1); return OK; },
      [C.volume]: (p) => { volume = Math.min(MAX_VOLUME, p); return OK; },
      [C.eq]: (p) => { if (p <= MAX_EQ) eq = p; return OK; },
      [C.loop]: (p) => {
        if (p === 0) return { error: model.zeroIndex };
        if (p > card.tracks) return { error: E.fileIndexOut };
        singleLoop = true; begin(p);
        return OK;
      },
      [C.device]: (p) => {
        if (p === DEVICE.sleep) return pauseForSleep();
        if (p === DEVICE.sd) { sleeping = false; halt('stopped'); track = 1; }
        return OK; // U 盘 / AUX / Flash 不在线：不改状态
      },
      [C.sleep]: pauseForSleep,
      [C.normal]: () => { sleeping = false; return OK; },
      [C.reset]: () => OK,
      [C.start]: () => {
        if (status === 'playing') return OK;
        if (status === 'paused' && remainingUs > 0) { setStatus('playing'); runClock(); return OK; }
        return playIndex(track);
      },
      [C.pause]: () => { if (status === 'playing') halt('paused'); return OK; },
      [C.output]: () => OK,
      [C.loopAll]: (p) => { loopAll = p === 1; return OK; },
      [C.stopAdvertise]: () => OK,
      [C.stop]: () => { halt('stopped'); return OK; },
      [C.singleLoop]: (p) => { singleLoop = p === 0; return OK; },
      [C.dac]: (p) => { dacEnabled = p === 0; return OK; },
      [C.readState]: () => reply(C.readState, STATE_DEVICE | STATUS_CODE[status]),
      [C.readVolume]: () => reply(C.readVolume, volume),
      [C.readEq]: () => reply(C.readEq, eq),
      [C.readTfFiles]: () => reply(C.readTfFiles, card.tracks),
      [C.readTfTrack]: () => reply(C.readTfTrack, track),
      [C.readFolders]: () => reply(C.readFolders, 0),
      /* YX5300 0x22：DH 音量、DL 曲目号 */
      ...(model.extra.playWithVolume ? { [model.extra.playWithVolume]: (p) => { volume = Math.min(MAX_VOLUME, p >> 8); return playIndex(p & 0xff); } } : {}),
    };

    const execute = (command, feedback, param) => {
      commands++;
      io.emit('command', { command, param, feedback });
      const handler = run[command];
      const outcome = initializing && command !== C.reset ? { error: E.busy }
        : sleeping && !AWAKE_COMMANDS.has(command) ? { error: E.sleeping }
          : FOLDER_COMMANDS.has(command) ? { error: E.fileMismatch }
            : handler && !UNMODELED.has(command) ? handler(param) : null;
      if (outcome === null) { unmodeled++; io.emit('unmodeled', { command, param }); return; }
      if (outcome.error) { fail(outcome.error); io.mark(); return; }
      /* 复位：ACK 发完后重新初始化（不要 ACK 时立即） */
      const reset = command === C.reset ? () => { io.emit('reset', {}); boot(); } : null;
      if (feedback) { acks++; send(C.ack, 0, outcome.reply ? null : reset); }
      if (outcome.reply) send(...outcome.reply.slice(0, 2), reset);
      if (reset && !feedback && !outcome.reply) later(0, reset);
      io.mark();
    };

    /* 帧按 7E 对齐；版本、长度、帧尾不符为 SerialWrongStack，校验不符为 CheckSumNotMatch，丢掉这个起点重新对齐 */
    const receive = (byte) => {
      if (rx.length === 0) {
        if (byte === FRAME.start) rx.push(byte);
        return;
      }
      rx.push(byte);
      if (rx.length < minFrame) return;
      for (;;) {
        const at = rx[0] === FRAME.start ? 0 : rx.indexOf(FRAME.start);
        if (at < 0) { rx.length = 0; return; }
        if (at > 0) rx = rx.slice(at);
        /* YX5300 兼容模式：第 8 个字节是帧尾就是不带校验和的 8 字节帧（带校验和时这里是 0xFA..0xFE 的校验和高字节） */
        if (model.shortFrames && rx.length >= SHORT_SIZE && rx[SHORT_SIZE - 1] === FRAME.end && rx[1] === FRAME.version && rx[2] === FRAME.length) {
          const cmd = rx[3]; const fb = rx[4] === 1; const param = (rx[5] << 8) | rx[6];
          rx = rx.length === SHORT_SIZE ? [] : rx.slice(SHORT_SIZE);
          execute(cmd, fb, param);
          if (rx.length < minFrame) return;
          continue;
        }
        if (rx.length < FRAME.size) return;
        if (rx[1] !== FRAME.version || rx[2] !== FRAME.length || rx[9] !== FRAME.end) {
          badFrames++; rx = rx.slice(1); fail(E.wrongStack); continue;
        }
        if (checksum6(rx) !== ((rx[7] << 8) | rx[8])) {
          badFrames++; rx = rx.length === FRAME.size ? [] : rx.slice(FRAME.size); fail(E.checksum);
          if (rx.length < minFrame) return;
          continue;
        }
        const cmd = rx[3]; const fb = rx[4] === 1; const param = (rx[5] << 8) | rx[6];
        rx = rx.length === FRAME.size ? [] : rx.slice(FRAME.size);
        execute(cmd, fb, param);
        if (rx.length < minFrame) return;
      }
    };

    boot();

    const pubState = () => ({ status, track, volume, finished });
    const state = () => ({
      ...card, initializing, playing: status === 'playing', paused: status === 'paused', sleeping, status, track, volume, eq,
      loopAll, singleLoop, dacEnabled, finished, commands, acks, errors, badFrames, unmodeled,
    });
    return {
      state,
      publish: publisher(OUTPUTS, pubState),
      power(on) { cancelAll(); rx = []; status = 'stopped'; if (on) boot(); else if (hasBusy) io.drive('busy', null); },
      actions: { set(args) {
        for (const key of Object.keys(CARD)) if (args[key] !== undefined) card[key] = args[key];
        io.mark();
      } },
    };
  },
}; };

export const dfplayerMini = serialPlayer('dfplayer-mini');
export const yx5300 = serialPlayer('yx5300');
