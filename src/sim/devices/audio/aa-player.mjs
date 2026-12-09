/**
 * [INPUT]: 依赖 ../reply 的 replyPort，../define 的 int、oneOf、inputs、observe、observeInputs、publishes、publisher，./playback 的 trackClock、busyLevels。
 * [OUTPUT]: 对外提供 jqDyPlayer（jq-dy-player：JQ8400/JQ8900 与 DY-SV5W/DY-HV20T 的 0xAA 串口语音模块）设备定义与 aaFrame(cmd, data)。
 * [POS]: sim/devices/audio 的 UART 协议模型：固件看到的是串口应答与 BUSY 脚，声音不建模，播放进度按曲目时长推进。依据：
 *        - 《JQ8400-FL 语音模块使用说明书》V2.1 与英译本 V1.3（sparks.gogo.co.nz）、《JQ8900-16P 语音模块使用说明书》V2.1：两者命令表相同；
 *        - DY-SV5W 英文说明书与《DY-HV20T 20W Amplifier Voice Playback Module》（深圳登野）：串口协议、命令码、缺省值与应答格式与 JQ8400 逐字节相同。
 *        帧 AA CMD LEN DATA… SM，9600 8N1，SM = AA 起到最后一个数据字节之和的低 8 位，多字节值高字节在前。模块从不主动发：没有上电消息、没有 ACK、没有播完上报，
 *        只有查询命令有应答（AA CMD LEN DATA SM）。上电空闲（停止）、音量 20（0..30）、播放模式“单曲停止”（02）、EQ NORMAL。
 *        卡内容（setParams）：一个存储器（SD/TF，盘符 01；在线盘位 bit1）根目录 tracks 个文件、每首 trackMs 毫秒，曲目号按拷贝顺序 1..tracks。
 *        命令：01 查状态（00 停止 / 01 播放 / 02 暂停）、02 从当前曲目开头播放、03 暂停、04 停止、05/06 上一首/下一首（首尾回绕）、07 指定曲目播放、
 *        09 查在线盘（0x02）、0A 查当前盘（01）、0B 切到 SD 盘（停止并指向第 1 首）、0C 查总曲目数、0D 查当前曲目、10 结束播放（插播不建模，等同停止）、
 *        13 设音量、14/15 音量加减（0..30 内步进）、18 播放模式（00 全盘循环、01 单曲循环、02 单曲停止、07 全盘顺序播完停止）、1A EQ（00..04）、1F 选曲不播放。
 *        取舍（说明书未写）：应答在收完 SM、端口安静一个字符时间后开始（../reply.mjs 的统一规则，手册没给应答时延）；SM 不符的帧不执行、不应答（badFrames，从下一个 0xAA 重新对齐）；
 *        曲目号 0 或大于 tracks、音量大于 30、模式或 EQ 越界：说明书没写会怎样，不执行，计 unmodeled；切到不在线的 USB/FLASH 盘不改状态（ignored）。
 *        随机与目录类模式（03..06）、按路径播放（08、17）、目录（0E、0F、11、12）、插播（16）、循环次数（19）、组合播放（1B、1C）、通道（1D）、文件名（1E）、
 *        A-B 复读与快进快退（20..23）、时间（24..26）不建模：不执行、不应答，计 unmodeled 并发 unmodeled 事件（HOST_CONTRACT §9.1）。
 *        BUSY 脚：JQ8400-FL P02“播放时为高”、JQ8900-16P“有音频输出时高”，busyActive 缺省 'high'；DY-SV5W 说明书引脚表写播放时低、同一份文档的模式说明与 DY-HV20T 写播放时高，
 *        两处矛盾，没有可靠依据，DY 模块的 BUSY 断言须自己给 busyActive 并按实物核对。一线串口（JQ8400 VPP、DY IO4）与 IO 触发模式不在本设备（IO 触发见 trigger-player）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { int, oneOf, inputs, observe, observeInputs, publishes, publisher } from '../define.mjs';
import { replyPort } from '../reply.mjs';
import { busyLevels, trackClock } from './playback.mjs';

const BAUD = 9600;
const START = 0xaa;
const MAX_VOLUME = 30;
const DEFAULT_VOLUME = 20;
const MAX_EQ = 4;
const SD_DRIVE = 0x01;
const ONLINE_SD = 0x02; // 0x09 的盘位：bit0 USB、bit1 SD、bit2 FLASH
const STATUS = { stopped: 0, playing: 1, paused: 2 };
const MODE = { loopAll: 0x00, singleLoop: 0x01, singleStop: 0x02, sequence: 0x07 };
const CMD = {
  status: 0x01, play: 0x02, pause: 0x03, stop: 0x04, previous: 0x05, next: 0x06, track: 0x07, online: 0x09, drive: 0x0a, switchDrive: 0x0b,
  total: 0x0c, current: 0x0d, end: 0x10, volume: 0x13, volumeUp: 0x14, volumeDown: 0x15, mode: 0x18, eq: 0x1a, select: 0x1f,
};

const sum8Range = (bytes, end) => {
  let acc = 0;
  for (let i = 0; i < end; i++) acc += bytes[i];
  return acc & 0xff;
};
/** 一帧：AA CMD LEN DATA… SM。 */
export function aaFrame(command, data = []) {
  const n = data.length;
  const out = new Array(4 + n);
  out[0] = START;
  out[1] = command;
  out[2] = n;
  let acc = START + command + n;
  for (let i = 0; i < n; i++) {
    const b = data[i];
    out[3 + i] = b;
    acc += b;
  }
  out[3 + n] = acc & 0xff;
  return out;
}

const CARD = { tracks: int(0, 65535, 10), trackMs: int(1, 3_600_000, 3000) };
const CARD_INPUTS = inputs(CARD, {
  tracks: [null, 'Number of audio files on the SD card, numbered 1..tracks in copy order.'],
  trackMs: ['ms', 'Playing time of every track on the card.'],
});

const OUTPUTS = publishes('player', {
  status: ['string', 'Playback status: stopped / playing / paused.'],
  track: ['number', 'Current track number (1..tracks, copy order on the card).'],
  volume: ['number', 'Volume 0..30 (20 after power-up).'],
  mode: ['number', 'Play mode set by 0x18: 0 loop all, 1 single loop, 2 single stop (power-up), 7 sequence then stop.'],
  finished: ['number', 'Tracks played to their end.'],
});

export const jqDyPlayer = {
  type: 'jq-dy-player', chips: ['JQ8400', 'JQ8900', 'DY-SV5W', 'DY-HV20T'], needs: ['uart'], pins: ['tx', 'rx'], optionalPins: ['busy'], actions: ['set'],
  params: { ...CARD, busyActive: oneOf(['high', 'low'], 'high') },
  setParams: CARD_INPUTS,
  observations: [...observeInputs(CARD_INPUTS), ...observe({ number: 'eq commands badFrames ignored unmodeled' }), ...OUTPUTS],
  create(io) {
    const card = { tracks: io.params.tracks, trackMs: io.params.trackMs };
    let volume = DEFAULT_VOLUME; let mode = MODE.singleStop; let eq = 0;
    let finished = 0; let commands = 0; let badFrames = 0; let ignored = 0; let unmodeled = 0;
    let rx = [];
    const timers = new Set();
    const later = (us, fn) => {
      const cancel = () => { stop(); timers.delete(cancel); };
      const stop = io.after(Math.max(0, us), () => { timers.delete(cancel); fn(); });
      timers.add(cancel);
    };
    const wire = replyPort(io, BAUD, (byte) => receive(byte), later);
    /* 应答按顺序排在线上：后一帧在前一帧发完之后才开始 */
    const reply = (command, data) => wire.afterSent(aaFrame(command, data));

    const clock = trackClock(io, { trackMs: () => card.trackMs, busy: busyLevels(io.params.busyActive), onEnd: ended });
    const next = (n) => (n >= card.tracks ? 1 : n + 1);
    function ended(track) {
      finished++; io.emit('finished', { track });
      if (mode === MODE.singleLoop) { clock.play(track); return; }
      if (mode === MODE.loopAll) { clock.play(next(track)); return; }
      if (mode === MODE.sequence && track < card.tracks) { clock.play(track + 1); return; }
      clock.stop();
    }
    const gap = (command, reason, value) => { unmodeled++; io.emit('unmodeled', { reason, command, value }); return false; };
    const inRange = (n) => n >= 1 && n <= card.tracks;
    const u16 = (d) => ((d[0] ?? 0) << 8) | (d[1] ?? 0);

    /* 命令表：返回 false 表示没有执行（已计入 unmodeled / ignored） */
    const run = {
      [CMD.status]: () => reply(CMD.status, [STATUS[clock.status]]),
      [CMD.play]: () => (inRange(clock.track) ? clock.play(clock.track) : gap(CMD.play, 'no track on the card')),
      [CMD.pause]: () => clock.pause(),
      [CMD.stop]: () => clock.stop(),
      [CMD.end]: () => clock.stop(),
      [CMD.previous]: () => (card.tracks ? clock.play(clock.track <= 1 ? card.tracks : clock.track - 1) : gap(CMD.previous, 'no track on the card')),
      [CMD.next]: () => (card.tracks ? clock.play(next(clock.track)) : gap(CMD.next, 'no track on the card')),
      [CMD.track]: (d) => (inRange(u16(d)) ? clock.play(u16(d)) : gap(CMD.track, 'track number outside the card', u16(d))),
      [CMD.select]: (d) => { if (!inRange(u16(d))) return gap(CMD.select, 'track number outside the card', u16(d)); clock.stop(); clock.point(u16(d)); },
      [CMD.online]: () => reply(CMD.online, [ONLINE_SD]),
      [CMD.drive]: () => reply(CMD.drive, [SD_DRIVE]),
      [CMD.switchDrive]: (d) => { if (d[0] !== SD_DRIVE) { ignored++; return false; } clock.stop(); clock.point(1); },
      [CMD.total]: () => reply(CMD.total, [card.tracks >> 8, card.tracks & 0xff]),
      [CMD.current]: () => reply(CMD.current, [clock.track >> 8, clock.track & 0xff]),
      [CMD.volume]: (d) => { if (d[0] > MAX_VOLUME) return gap(CMD.volume, 'volume above 30', d[0]); volume = d[0]; },
      [CMD.volumeUp]: () => { volume = Math.min(MAX_VOLUME, volume + 1); },
      [CMD.volumeDown]: () => { volume = Math.max(0, volume - 1); },
      [CMD.mode]: (d) => { if (!Object.values(MODE).includes(d[0])) return gap(CMD.mode, 'random and folder play modes are not modelled', d[0]); mode = d[0]; },
      [CMD.eq]: (d) => { if (d[0] > MAX_EQ) return gap(CMD.eq, 'EQ outside 00..04', d[0]); eq = d[0]; },
    };
    const execute = (command, data) => {
      commands++;
      io.emit('command', { command, data });
      const handler = run[command];
      if (!handler) { gap(command, 'command not modelled'); return; }
      handler(data);
      io.mark();
    };
    /* AA 对齐：凑齐 4 + LEN 字节后核对 SM，不符丢掉这个起点从下一个 0xAA 再试 */
    const receive = (byte) => {
      if (rx.length === 0) {
        if (byte === START) rx.push(byte);
        return;
      }
      rx.push(byte);
      if (rx.length < 4) return;
      for (;;) {
        const at = rx[0] === START ? 0 : rx.indexOf(START);
        if (at < 0) { rx.length = 0; return; }
        if (at > 0) rx = rx.slice(at);
        if (rx.length < 3) return;
        const size = 4 + rx[2];
        if (rx.length < size) return;
        const cmd = rx[1];
        if (sum8Range(rx, size - 1) !== rx[size - 1]) {
          const bad = rx.length === size ? rx : rx.slice(0, size);
          badFrames++; io.emit('bad-frame', { bytes: bad });
          rx = rx.slice(1);
          continue;
        }
        const data = rx.slice(3, size - 1);
        rx = rx.length === size ? [] : rx.slice(size);
        execute(cmd, data);
        if (rx.length < 4) return;
      }
    };

    const boot = () => { volume = DEFAULT_VOLUME; mode = MODE.singleStop; eq = 0; rx = []; clock.stop(); clock.point(1); };
    boot();

    const pubState = () => ({ status: clock.status, track: clock.track, volume, mode, finished });
    const state = () => ({ ...card, status: clock.status, track: clock.track, volume, mode, eq, finished, commands, badFrames, ignored, unmodeled });
    return {
      state,
      publish: publisher(OUTPUTS, pubState),
      power(on) { for (const cancel of [...timers]) cancel(); wire.cancel(); clock.off(); if (on) boot(); io.mark(); },
      actions: { set(args) { for (const key of Object.keys(CARD)) if (args[key] !== undefined) card[key] = args[key]; io.mark(); } },
    };
  },
};
