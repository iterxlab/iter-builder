/**
 * [INPUT]: 依赖 ../define、../reply 的 replyPort。依据 RTrobot《Servo Motor Controller Instructions for use》Ver 3.15（34 页）：
 *          p.2 32 路、串口波特率六档、精度 1 µs、舵机初值 1500；p.4 默认 9600 8N1、指令表与“执行完回 OK”；p.22 上电输出初值。
 * [OUTPUT]: 对外提供 serialServoBoard（serial-servo-board 设备定义）。
 * [POS]: sim/devices/uart 的多路 PWM 舵机控制板；一行 ASCII 指令，各路脉宽在 T 毫秒内匀速走到目标，out1..out32 发真实脉冲沿，可经虚拟网接 servo。
 *        activeChannels 与 pulses 只列上电后收过指令的通道；没收过指令的输出脚也按初值 1500 发脉冲。
 *        rx 必接：引擎按 TX/RX 引脚对认出固件开的是哪路串口，只给 tx 时线路认不出来，板子什么也收不到。
 *        未核实：脉冲周期（手册没写，frameUs 默认 20000）、"OK" 后面有没有换行（只发两个字母）、OK 在 T 之后还是 D 之后（取 T）、上一条没走完时来的新指令是排队还是顶替（取排队，并计 unmodeled）。
 *        没做，计 unmodeled：动作组 G…F…（内容存在板上 Flash）、缺 T 或 D 的写法、超出范围的数值。手柄、MPU6500、IN1–IN6 触发与电脑软件的设置不建模。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { flag, int, observe, publisher, publishes } from '../define.mjs';
import { replyPort } from '../reply.mjs';

const CHANNELS = 32;
const BAUDS = [4800, 9600, 19200, 38400, 57600, 115200];
const INITIAL_US = 1500;
const MAX_LINE = 512;
const OUTPUT_PINS = Array.from({ length: CHANNELS }, (_, i) => `out${i + 1}`);
const LINE = /^((?:#\d{1,2}P\d{3,4})+)T(\d{1,4})D(\d{1,4})$/;

const outputs = publishes('serial-servo-board', {
  activeChannels: ['number', 'Number of channels that have received a pulse width since power-on.'],
  moving: ['boolean', 'Whether any channel is still travelling to its target pulse width.'],
  commands: ['number', 'Number of valid servo instructions accepted since power-on.'],
  pulses: ['object', 'Commanded channel number ("1".."32") mapped to its present pulse width in microseconds.'],
});

/* 一行 → {moves: [[通道, 脉宽]], travelUs, holdUs}；不符合指令表就是 null */
function parse(line) {
  const match = LINE.exec(line);
  if (!match) return null;
  const moves = [...match[1].matchAll(/#(\d+)P(\d+)/g)].map(([, channel, us]) => [Number(channel), Number(us)]);
  const legal = moves.every(([channel, us]) => channel >= 1 && channel <= CHANNELS && us >= 500 && us <= 2500);
  if (!legal || new Set(moves.map(([channel]) => channel)).size !== moves.length) return null;
  return { moves, travelUs: match[2] * 1000, holdUs: match[3] * 1000 };
}

export const serialServoBoard = {
  type: 'serial-servo-board', needs: ['uart'], pins: ['tx', 'rx'], optionalPins: OUTPUT_PINS, actions: [],
  params: {
    baud: { ...int(4800, 115200, 9600), check: (v) => BAUDS.includes(v), hint: BAUDS.join(' | ') },
    zeroBased: { ...flag(false), check: (v) => v === false, hint: 'false; the manual numbers the channels 1..32' },
    frameUs: { ...int(3000, 100_000, 20_000), hint: 'integer 3000..100000; pulse period, not given by the manual' },
  },
  observations: [...outputs, ...observe({ number: 'unmodeled' })],
  create(io) {
    const wired = OUTPUT_PINS.map((pin, i) => [pin, i + 1]).filter(([pin]) => io.has(pin));
    const timers = new Set();
    let axes; let queue; let line; let busyUntil; let commands = 0; let unmodeled = 0;
    const later = (us, fn) => { const cancel = io.after(us, () => { timers.delete(cancel); fn(); }); timers.add(cancel); return cancel; };
    const port = replyPort(io, io.params.baud, receive, later);

    const note = (reason, text) => { unmodeled++; io.emit('unmodeled', { reason, line: text }); io.mark(); };
    const travelling = ({ startUs, travelUs }) => io.nowUs() < startUs + travelUs;
    const widthOf = (channel) => {
      const axis = axes.get(channel);
      if (!axis) return INITIAL_US;
      const part = travelling(axis) ? (io.nowUs() - axis.startUs) / axis.travelUs : 1;
      return Math.round(axis.from + (axis.to - axis.from) * part);
    };
    const moving = () => [...axes.values()].some(travelling);

    function run() {
      const next = queue[0];
      if (!next || io.nowUs() < busyUntil) return;
      queue.shift();
      const startUs = io.nowUs();
      for (const [channel, to] of next.moves) axes.set(channel, { from: widthOf(channel), to, startUs, travelUs: next.travelUs });
      busyUntil = startUs + next.travelUs + next.holdUs;
      later(next.travelUs, () => { port.afterSent([...Buffer.from('OK')]); io.mark(); });
      later(next.travelUs + next.holdUs, run);
    }
    function accept(text) {
      const instruction = parse(text);
      if (!instruction) { note('line not in the modeled instruction table, or a value outside its printed range', text); return; }
      if (moving()) note('sent before the previous instruction finished; the manual does not say what happens, so it waits here', text);
      commands++;
      queue.push(instruction);
      run();
      io.mark();
    }
    function receive(byte) {
      line += String.fromCharCode(byte);
      /* 指令表里 ~ST、~RE 后面没有回车换行，收齐三个字符就生效；这里没有动作组，~ST 没有东西可停 */
      if (line === '~ST') { line = ''; return; }
      if (line === '~RE') { reset(); io.mark(); return; }
      if (byte !== 0x0a && line.length < MAX_LINE) return;
      const text = line.trimEnd(); const ended = line.endsWith('\r\n');
      line = '';
      if (!text) return;
      if (ended) accept(text); else note('instruction not terminated by CR LF', text);
    }
    function frame() {
      for (const [pin, channel] of wired) { io.drive(pin, 1); later(widthOf(channel), () => io.drive(pin, 0)); }
      if (axes.size) io.mark();
      later(io.params.frameUs, frame);
    }
    function clear() {
      for (const cancel of timers) cancel();
      timers.clear(); port.cancel();
      axes = new Map(); queue = []; line = ''; busyUntil = 0;
    }
    const reset = () => { clear(); frame(); };
    const state = () => ({
      activeChannels: axes.size, moving: moving(), commands,
      pulses: Object.fromEntries([...axes.keys()].sort((a, b) => a - b).map((channel) => [channel, widthOf(channel)])), unmodeled,
    });
    reset();
    return {
      state, publish: publisher(outputs, state), actions: {},
      power(on) {
        commands = 0;
        if (on) { reset(); return; }
        clear();
        for (const [pin] of wired) io.drive(pin, null);
      },
    };
  },
};
