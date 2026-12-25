/**
 * [INPUT]: 依赖 McuPort（电平、总线、1-Wire 逻辑时隙 askRead('onewire')、总线活动括号、ADC、定时器、I2S 枢纽、BLE 控制器、文字层 port.text：../world/text-frames 的 textFrameOps（GFX C 帧、U8g2 Y 帧、TFT_eSPI E 帧、清屏 K 帧、擦除 X 帧、括号 [ ]）、射频事实 port.radio：V 帧、启动事实 port.boot：Z 帧（带 esp_reset_reason）与 ! 帧（panic）、随机数种子 port.random：r 帧、深度睡眠 port.sleep（../esp/sleep.mjs）：y/z/b/j 帧、引脚保持：k 帧）、./pulses 的 PwmTrains、RmtTrains、bytesToSymbols。
 * [OUTPUT]: 对外提供 createHostlink({port, write, onConsole, window?}) → {feed(text), console(bytes), reset({releaseRmtPins?}), sleep(), keepHolds(pins), releaseHolds(), waveforms()}（waveforms：此刻还在跑的主机 PWM / RMT 波形所在的脚；sleep：入睡时停下 LEDC/RMT 波形；keepHolds / releaseHolds：深睡唤醒后只留仍保持的脚 / 关电解除全部保持）、hostInput(write, window?) → {line, raw, credit, reset}（主机 → 固件字节流的限流）、UART_RX_FIFO_BYTES（ESP32 族 UART 接收 FIFO，128）。
 * [POS]: sim/esp 的主机侧行协议；n / m 帧是固件软 AP 的数据面（交给 port.softAp，见 ./softap-peer）；R 帧标志字节 bit1（经典 ESP32 / QEMU 的替身给）：这一帧在主机时间放完时回复一字节，复位、入睡作废未回的确认；把固件替身的 HAL 调用翻译成 McuPort 上的事实，操作码查表；回复以完整十六进制行一次编码，设备不感知固件通道。
 *        引脚保持（gpio_hold_en）：保持期间 P / L 帧只记下来、不改变驱动，解除时按当时的配置落定；固件自己复位不解除，关电解除。未保持时 P 帧切回输入会停下该脚正在跑的 PWM 波形。
 *        不接管深睡的端口（没有 port.sleep：QEMU）对 z 回 [0]（退回 IDF 原实现）、对 b 回 [0, port.bootCaps]（不是唤醒，携带宿主能力位图）；l 帧（浅睡请求）同样回 [0]、e 帧（浅睡返回）忽略；接管深睡的端口在模拟器自己睡眠时（port.sleep.enter 给出回复）同样回 [0]。
 *        window（QEMU 给 UART_RX_FIFO_BYTES）：回复行与控制台字节同一条有序流，一段不超过固件接收 FIFO，长回复每段末尾放 '+'、等固件的 '+' 帧再写下一段（QEMU 的 Windows 标准输入在 FIFO 满时丢字节）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { textFrameOps } from '../world/text-frames.mjs';
import { PwmTrains, RmtTrains, bytesToSymbols } from './pulses.mjs';

const MARK = '\x1e';
const MARK_BYTE = 0x1e;
const LF_BYTE = 0x0a;
/* R 帧 p[5] 的位（与 esp32_shim.cpp 的 RMT_END / RMT_END_ACK 相同） */
const RMT_END = 1; const RMT_END_ACK = 2;
const GPIO_NAMES = Array.from({ length: 64 }, (_, i) => `GPIO${i}`);
const gpioName = (n) => (n >= 0 && n < 64 ? GPIO_NAMES[n] : `GPIO${n}`);
const signed = (b) => (b === 0xff ? -1 : b);

/* 十六进制编解码查表：单次 Buffer 分配直接拼出 \x1e<hex>\n，解码免中间子串 */
const HEX_HI = new Uint8Array(256);
const HEX_LO = new Uint8Array(256);
const HEX_CHARS = '0123456789abcdef';
for (let i = 0; i < 256; i++) {
  HEX_HI[i] = HEX_CHARS.charCodeAt(i >> 4);
  HEX_LO[i] = HEX_CHARS.charCodeAt(i & 0x0f);
}
const HEX_VAL = new Int8Array(128).fill(-1);
for (let i = 0; i < 10; i++) HEX_VAL[48 + i] = i;
for (let i = 0; i < 6; i++) { HEX_VAL[65 + i] = 10 + i; HEX_VAL[97 + i] = 10 + i; }
const CAM_PIXFORMATS = ['rgb565', 'yuv422', 'yuv420', 'grayscale', 'jpeg', 'rgb888', 'raw', 'rgb444', 'rgb555', 'raw8'];
const EMPTY_BUF = Buffer.alloc(0);
const DEFAULT_MODE = Object.freeze({ output: false, pull: null });

const REPLY_EMPTY_LINE = Buffer.from('\x1e\n', 'ascii');
const REPLY_0_LINE = Buffer.from('\x1e00\n', 'ascii');
const REPLY_1_LINE = Buffer.from('\x1e01\n', 'ascii');
const REPLY_00_LINE = Buffer.from('\x1e0000\n', 'ascii');
const REPLY_PULSE_NONE_LINE = Buffer.from('\x1e0000000000\n', 'ascii');

function encodeReplyLine(bytes) {
  const n = bytes.length;
  if (n === 0) return REPLY_EMPTY_LINE;
  if (n === 1) {
    const b0 = bytes[0];
    if (b0 === 0) return REPLY_0_LINE;
    if (b0 === 1) return REPLY_1_LINE;
  }
  const out = Buffer.allocUnsafe(n * 2 + 2);
  out[0] = MARK_BYTE;
  for (let i = 0; i < n; i++) {
    const b = bytes[i] & 0xff;
    out[1 + (i << 1)] = HEX_HI[b];
    out[2 + (i << 1)] = HEX_LO[b];
  }
  out[n * 2 + 1] = LF_BYTE;
  return out;
}

function decodeHexPayload(str, start, end, scratch = null) {
  const len = end - start;
  if (len < 2) return EMPTY_BUF;
  const n = len >> 1;
  const out = scratch && n <= scratch.length ? scratch : Buffer.allocUnsafe(n);
  let j = 0;
  for (let i = start; i + 1 < end; i += 2) {
    const c1 = str.charCodeAt(i);
    const c2 = str.charCodeAt(i + 1);
    if (c1 >= 128 || c2 >= 128) return out.subarray(0, j);
    const h1 = HEX_VAL[c1];
    const h2 = HEX_VAL[c2];
    if (h1 < 0 || h2 < 0) return out.subarray(0, j);
    out[j++] = (h1 << 4) | h2;
  }
  return out === scratch ? out.subarray(0, j) : out;
}

/* 仅同步消费载荷（不保留 subarray 引用）的高频操作码可安全复用实例内暂存缓冲，免每帧 Buffer.allocUnsafe */
const SAFE_OP = new Uint8Array(128);
for (const ch of ['L', 'G', 'P', 'A', 'T', 'W', 'S', 's', 'F', 't', 'w', 'x', 'I', 'p', 'o', 'k', 'u', 'a', 'q', 'm', 'h', '+']) {
  SAFE_OP[ch.charCodeAt(0)] = 1;
}

function hexByteAt(str, pos) {
  const c1 = str.charCodeAt(pos);
  const c2 = str.charCodeAt(pos + 1);
  if (c1 >= 128 || c2 >= 128) return -1;
  const h1 = HEX_VAL[c1];
  const h2 = HEX_VAL[c2];
  return (h1 | h2) < 0 ? -1 : (h1 << 4) | h2;
}

/* Arduino-ESP32 pinMode 取值：bit1 输出、bit2 上拉、bit3 下拉（公开常量 INPUT/OUTPUT/PULLUP/PULLDOWN）；预建 16 槽常量表免分配 */
const PIN_MODE_TABLE = Array.from({ length: 16 }, (_, mode) => Object.freeze({ output: Boolean(mode & 2), pull: mode & 4 ? 1 : mode & 8 ? 0 : null }));
const pinModeFacts = (mode) => PIN_MODE_TABLE[mode & 15];

/* 常用固定短回复与单块合并快路径：encodeReplyLine 同步消费完字节，不保留引用 */
const REPLY_0 = [0];
const REPLY_1 = [1];
const joinChunks = (chunks) => {
  const out = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
  chunks.length = 0;
  return out;
};

/* ESP32 族 UART 的接收 FIFO：128 字节（IDF soc_caps.h 的 SOC_UART_FIFO_LEN，ESP32/S3/C3/C5/C6/H2/P4 相同；替身里有 static_assert 对照） */
export const UART_RX_FIFO_BYTES = 128;
/* 段尾的暂停符：固件读到它就回一个 '+' 帧（此时这一段已全部读走），主机才写下一段；不是十六进制数字，也不是帧标记或行尾 */
const PAUSE = Buffer.from('+', 'ascii');

/**
 * 主机 → 固件的字节流，按 window 限流（不给 = 不限：esp-emu 上 255 字节的 HCI 事件、200 字节的 I2S 读这类长回复在端到端用例里一直完整到达，不分段，时序与以前相同）。
 * QEMU 的标准输入后端在 Windows 上把固件 UART 接收 FIFO 满时到达的字节直接丢掉（char-win-stdio，实测：一次写 600 字节，固件一直轮询也只收到 470~540 个），
 * 固件读 FIFO 的快慢又取决于 QEMU 的 vCPU 线程此刻有没有被宿主调度：回复一长、宿主一忙，HCI 事件就缺字节或丢了行尾，BLE 协议栈停在等命令完成。
 * 所以一段最多 window 字节（FIFO 容量）：回复行更长时每段末尾放 PAUSE，固件读到它回 '+'（FIFO 此刻已空）才写下一段，任何调度下都装得下。
 * 控制台字节排在还没写完的回复之后，不会插进回复行中间。
 */
export function hostInput(write, window = Infinity) {
  const queue = []; let head = 0; let waiting = false;
  const pump = () => {
    while (!waiting && head < queue.length) {
      const { bytes, pause } = queue[head];
      queue[head++] = undefined;
      if (head === queue.length) { queue.length = 0; head = 0; }
      write(bytes);
      waiting = pause;
    }
  };
  return {
    line(bytes) {
      if (bytes.length <= window) {
        if (!waiting && head === queue.length) { write(bytes); return; }
        queue.push({ bytes, pause: false });
        pump();
        return;
      }
      for (let at = 0; at < bytes.length;) {
        const last = bytes.length - at <= window;
        const take = last ? bytes.length - at : window - PAUSE.length;
        queue.push({ bytes: last ? bytes.subarray(at) : Buffer.concat([bytes.subarray(at, at + take), PAUSE]), pause: !last });
        at += take;
      }
      pump();
    },
    raw(bytes) {
      if (!waiting && head === queue.length) { write(bytes); return; }
      queue.push({ bytes, pause: false });
      pump();
    },
    credit() { waiting = false; pump(); },
    reset() { queue.length = 0; head = 0; waiting = false; },
  };
}

export function createHostlink({ port, write, onConsole, window }) {
  const i2cPins = new Map(); let spiPins = null; let spiBusCached = null; let spiWriteOpts = null; let spiDuplexOpts = null;
  let partial = ''; const rmtPending = []; const hciIn = []; const apIn = [];
  const camSession = { entry: null, pendingFrame: null };
  const rxScratch = Buffer.allocUnsafe(4096);
  const i2cOutScratch = new Uint8Array(256);
  const spiOutScratch = Buffer.allocUnsafe(256);
  const onewireBuf = new Uint8Array(2);
  const tsBuf = Buffer.allocUnsafe(8); const adcBuf = Buffer.allocUnsafe(4); const pulseBuf = Buffer.allocUnsafe(5);
  const levelsArr = new Uint8Array(64);
  const modesArr = new Array(64);
  const levelsExtra = new Map(); const modesExtra = new Map(); const uarts = new Map();
  /* 被 gpio_hold_en 锁住的脚（GPIO 号）：保持期间 pinMode / digitalWrite 只记下来、不改变驱动，gpio_hold_dis 时按当时的配置落定；
   * 固件自己复位时保持照旧（IDF：看门狗、软件复位不解除保持），关电解除，深睡唤醒只留下唤醒后仍保持的脚（keepHolds） */
  const held = new Set();
  /* 保持期间收到切回输入的 P 帧时记录待停 PWM：若解除前又切回 OUTPUT，解除保持仍须停掉已被固件释放的旧 PWM 波形 */
  const heldStopPwm = new Set();
  const trains = new PwmTrains(port);
  const rmt = new RmtTrains(port);
  /* 待回复的 RMT 结束确认（定时器的取消函数）：复位、入睡时作废，迟到的回复不能落进下一次启动的串口 */
  const rmtAcks = new Set();
  const dropRmtAcks = () => { for (const cancel of rmtAcks) cancel(); rmtAcks.clear(); };
  const input = hostInput(write, window);
  const reply = (bytes) => input.line(encodeReplyLine(bytes));
  const applyPin = (pin) => {
    if (held.size && held.has(pin)) return;
    const mode = (pin < 64 ? modesArr[pin] : modesExtra.get(pin)) ?? DEFAULT_MODE;
    const lvl = pin < 64 ? levelsArr[pin] : (levelsExtra.get(pin) ?? 0);
    port.driver(gpioName(pin), mode.output ? lvl : null, mode.pull);
  };
  const i2cBusOf = (num) => i2cPins.get(num)?.bus ?? null;
  /* 一次主机事务：write 段 + 可选重复起始 + read 段；任何一步无应答都回 NACK：地址头无应答回 [1]；
     数据字节无应答时与真驱动一样就此中止、发停止位（IDF i2c_master.h：disable_ack_check 为 0 时“the transaction will be stopped and API returns error when nack is detected”，Arduino 3.x 的 esp32-hal-i2c-ng 设为 0），
     回 [2, n 低, n 高]，n = 已上线的数据字节数（含被 NACK 的那个），替身据此算线上时长并让 endTransmission 报错 */
  const i2cExchange = (p) => {
    const num = p[0]; const address = p.readUInt16LE(1); const readLength = p.readUInt16LE(3); const dataLen = p.length - 5;
    const bus = i2cBusOf(num);
    if (!bus) return reply(REPLY_1);
    bus.start();
    if (!bus.connect(address, dataLen > 0 || readLength === 0)) { bus.stop(); return reply(REPLY_1); }
    for (let i = 0; i < dataLen; i++) if (!bus.write(p[5 + i])) { bus.stop(); return reply([2, (i + 1) & 0xff, (i + 1) >> 8]); }
    if (!readLength) { bus.stop(); return reply(REPLY_0); }
    if (dataLen) { bus.start(); if (!bus.connect(address, false)) { bus.stop(); return reply(REPLY_1); } }
    const out = readLength < i2cOutScratch.length ? i2cOutScratch.subarray(0, readLength + 1) : new Uint8Array(readLength + 1);
    out[0] = 0;
    for (let i = 0; i < readLength; i++) out[i + 1] = bus.read(i < readLength - 1);
    bus.stop();
    return reply(out);
  };
  /* 第二路串口：引脚由固件配置，-1 表示这次不变，从没给过的脚就是 undefined（没有这根线）；波特率 0 同样表示不变（setPins）。
   * 设备的线按 TX、RX 各自归属（./uart-lines）；两根脚都还没给时没有线可用，link 为 null */
  const configureUart = (p) => {
    const line = uarts.get(p[0]) ?? { rx: undefined, tx: undefined, baud: 0, link: null };
    if (signed(p[1]) >= 0) line.rx = gpioName(p[1]);
    if (signed(p[2]) >= 0) line.tx = gpioName(p[2]);
    line.baud = p.readUInt32LE(3) || line.baud;
    const link = (line.tx ?? line.rx) === undefined ? null : port.uartLink(line.tx, line.rx);
    link?.open(line.baud, line.link);
    line.link = link;
    uarts.set(p[0], line);
  };
  const askPulse = (p) => {
    const us = port.askRead('pulse', gpioName(p[0]), p[1], p.readUInt32LE(2));
    if (us === undefined || us === null) return input.line(REPLY_PULSE_NONE_LINE);
    pulseBuf[0] = 1; pulseBuf.writeUInt32LE(us, 1);
    return reply(pulseBuf);
  };
  const OPS = {
    P: (p) => {
      const pin = p[0]; const m = pinModeFacts(p[1]);
      if (pin < 64) modesArr[pin] = m; else modesExtra.set(pin, m);
      if (!m.output) {
        if (held.size && held.has(pin)) heldStopPwm.add(pin);
        else trains.stop(gpioName(pin));
      }
      applyPin(pin);
    },
    p: askPulse,
    D: (p) => reply(port.askRead('dht', gpioName(p[0])) ?? EMPTY_BUF),
    /* 1-Wire 逻辑时隙：[gpio, 操作, 值] → [有模型, 结果]；操作 0 复位、1 时隙、2 写字节、3 读字节（设备 answer('onewire')） */
    o: (p) => { const r = port.askRead('onewire', gpioName(p[0]), p[1], p[2]); if (r === undefined || r === null) input.line(REPLY_00_LINE); else { onewireBuf[0] = 1; onewireBuf[1] = r & 0xff; reply(onewireBuf); } },
    U: configureUart,
    /* 固件写出的字节：替身只交来“写了什么”，线上的字节时间由 UartLink 按波特率排期 */
    u: (p) => uarts.get(p[0])?.link?.send(p.subarray(1)),
    a: (p) => reply(uarts.get(p[0])?.link?.rx.splice(0, p.readUInt16LE(1)) ?? []),
    /* flush(false)：固件丢掉已收到、还没读走的字节（uart_flush_input）；线上还在路上的照常到达 */
    q: (p) => { uarts.get(p[0])?.link?.rx.splice(0); },
    /* 直接写电平就是把这只脚从 PWM 外设收回来 */
    L: (p) => {
      const pin = p[0];
      if (pin < 64) levelsArr[pin] = p[1]; else levelsExtra.set(pin, p[1]);
      heldStopPwm.delete(pin);
      trains.stop(gpioName(pin));
      applyPin(pin);
    },
    G: (p) => reply(port.level(gpioName(p[0])) === 1 ? REPLY_1 : REPLY_0),
    A: (p) => {
      const pin = gpioName(p[0]);
      if (p.length === 2) { port.adc.rejected(pin, p[1]); return; }
      if (p.length !== 1) throw new Error('invalid ADC frame');
      adcBuf.writeUInt32LE(port.adc.millivolts(pin, port.analogs.get(pin) ?? 0));
      reply(adcBuf);
    },
    W: (p) => { heldStopPwm.delete(p[0]); trains.set(gpioName(p[0]), p.readUInt32LE(1), p.readUInt32LE(5), p[9]); },
    /* p[5]：bit0 结束帧（放这一串符号）；bit1 放完这一帧时回复（墙钟引擎 QEMU 上替身等这条回复再返回，固件不会跑到灯带前面） */
    R: (p) => {
      rmtPending.push(p.subarray(6));
      if (!(p[5] & RMT_END)) return;
      const pin = gpioName(p[0]);
      const endUs = rmt.play(pin, p.readUInt32LE(1), joinChunks(rmtPending));
      if (p[5] & RMT_END_ACK) {
        const cancel = port.at(endUs, () => { rmtAcks.delete(cancel); reply(REPLY_1); });
        rmtAcks.add(cancel);
      }
    },
    B: (p) => rmtPending.push(bytesToSymbols(p.readUInt32LE(1), p.readUInt32LE(5), p[9], p.subarray(10))),
    I: (p) => {
      const sda = gpioName(signed(p[1])); const scl = gpioName(signed(p[2]));
      i2cPins.set(p[0], { sda, scl, bus: port.i2cBus(sda, scl) });
    },
    w: i2cExchange,
    x: i2cExchange,
    /* SPI 引脚与模式：替身在引脚或模式（SPI_MODE0..3）变化时整组上报；字节已是线上顺序（LSB 先行在替身里倒序） */
    S: (p) => {
      if (p.length !== 4 || p[3] > 3) throw new Error('invalid SPI pin frame');
      const mosiPin = signed(p[0]); const sckPin = signed(p[2]); const mode = p[3];
      spiPins = { mosi: mosiPin, miso: signed(p[1]), sck: sckPin, mode };
      spiBusCached = sckPin >= 0 ? port.spiBus(gpioName(sckPin)) : null;
      const mosiName = mosiPin >= 0 ? gpioName(mosiPin) : null;
      spiWriteOpts = { mode, duplex: false, mosi: mosiName };
      spiDuplexOpts = { mode, duplex: true, mosi: mosiName };
    },
    /* 只写流（s、F）的 MISO 不交回固件；t 是同步收发，结果原样回给固件 */
    s: (p) => {
      const bus = spiBusCached;
      if (!bus) return;
      const opts = spiWriteOpts;
      for (let i = 0; i < p.length; i++) bus.transfer(p[i], opts);
    },
    F: (p) => {
      const width = p[0];
      if (p.length < 4 || !width || width > 4 || p.length !== width + 3) throw new Error('invalid SPI repeat frame');
      const count = p.readUInt16LE(1); const bus = spiBusCached;
      if (!bus || !count) return;
      const opts = spiWriteOpts;
      if (width === 1) {
        const b0 = p[3];
        for (let n = 0; n < count; n++) bus.transfer(b0, opts);
      } else if (width === 2) {
        const b0 = p[3]; const b1 = p[4];
        for (let n = 0; n < count; n++) { bus.transfer(b0, opts); bus.transfer(b1, opts); }
      } else {
        for (let n = 0; n < count; n++) {
          for (let j = 0; j < width; j++) bus.transfer(p[3 + j], opts);
        }
      }
    },
    t: (p) => {
      const bus = spiBusCached;
      const len = p.length;
      const out = len <= spiOutScratch.length ? spiOutScratch.subarray(0, len) : Buffer.allocUnsafe(len);
      if (bus) {
        const opts = spiDuplexOpts;
        for (let i = 0; i < len; i++) out[i] = bus.transfer(p[i], opts);
      } else {
        out.fill(0xff);
      }
      reply(out);
    },
    N: (p) => port.i2sHub(gpioName(p[1]), gpioName(p[2])).configure({ tx: Boolean(p[0]), rate: p.readUInt32LE(3), bits: p[7], channels: p[8], slotBits: p[9] }),
    /* I2S 通道 enable / disable：DMA 开始 / 停止按配置出时钟；BCLK = 采样率 × 槽宽 × 2（标准模式一帧两个槽），WS = 采样率，占空比 50% */
    M: (p) => {
      const { rate, slotBits } = port.i2sHub(gpioName(p[1]), gpioName(p[2])).config; const on = Boolean(p[3]) && rate > 0;
      /* 没接的脚（I2S_GPIO_UNUSED = -1）没有时钟 */
      if (signed(p[1]) >= 0) port.clock(port.pinName(gpioName(p[1])), on ? { hz: rate * slotBits * 2, dutyPct: 50, source: 'i2s-bclk' } : null);
      if (signed(p[2]) >= 0) port.clock(port.pinName(gpioName(p[2])), on ? { hz: rate, dutyPct: 50, source: 'i2s-ws' } : null);
    },
    O: (p) => port.i2sHub(gpioName(p[0]), gpioName(p[1])).write(p.subarray(2)),
    Q: (p) => reply(port.i2sHub(gpioName(p[0]), gpioName(p[1])).read(p.readUInt16LE(2))),
    H: (p) => { hciIn.push(p.subarray(1)); if (p[0]) port.ble.fromHost(joinChunks(hciIn)); },
    h: () => reply(port.ble.nextEvent()),
    /* 固件软 AP 的数据面（./softap-peer）：n 帧是 AP 接口发出的以太网帧（分块，首字节 1 = 末块），m 帧取一帧给 AP 接口（回复首字节 0 没有虚拟手机 / 1 现在没有 / 2 后跟一帧） */
    n: (p) => { apIn.push(p.subarray(1)); if (p[0]) port.softAp?.fromFirmware(joinChunks(apIn)); },
    m: () => reply(port.softAp?.poll() ?? REPLY_0),
    T: () => {
      const us = Math.round(port.nowUs());
      tsBuf.writeUInt32LE(us >>> 0, 0);
      tsBuf.writeUInt32LE(Math.floor(us / 4294967296) >>> 0, 4);
      reply(tsBuf);
    },
    /* 屏上文字：[ ] C E Y K X 帧（world/text-frames，与 RP2040 的 BKPT 通道同一套载荷） */
    ...textFrameOps(port),
    V: (p) => port.radio.fact(p),
    /* Arduino 核心的 loopTask 调用 setup() 的那一刻（替身接管 _Z5setupv）：固件走完了启动与全局构造函数；载荷是这次启动的 esp_reset_reason() */
    Z: (p) => port.boot.setup(p),
    /* 生命周期（esp/sleep.mjs、esp/boot.mjs）：panic 钩子、引脚保持、深睡（RTC 段上传 y、睡眠请求 z）、每次启动在全局构造函数之前问是不是深睡唤醒（b）与按块取回 RTC 段（j）。
     * 不接管深睡的端口（QEMU，没有 port.sleep）对 z 回 [0]，替身退回 IDF 的原实现；对 b 回 [0]（不是唤醒） */
    '!': (p) => port.boot.panic(p),
    /* GPIO 中断服务没装上（attachInterrupt 什么也没挂上）：IDF 错误码与调度器是否已启动，见 port.mjs 的 isrServiceWarnings */
    J: (p) => port.isrServiceFailed(p),
    k: (p) => {
      if (p[1]) { held.add(p[0]); return; }
      const pin = p[0];
      held.delete(pin);
      const stoppedDeferred = heldStopPwm.delete(pin);
      const mode = (pin < 64 ? modesArr[pin] : modesExtra.get(pin)) ?? DEFAULT_MODE;
      if (!mode.output || stoppedDeferred) trains.stop(gpioName(pin));
      applyPin(pin);
    },
    y: (p) => port.sleep?.upload(p),
    /* 接管深睡的端口：主机接管时不回复（CPU 停在等回复处），交给模拟器自己睡（esp/sleep.mjs 的原生睡眠）时回 [0] */
    z: (p) => { const answer = port.sleep ? port.sleep.enter(p) : [0]; if (answer) reply(answer); },
    b: () => {
      const caps = port.bootCaps ?? 0;
      reply(port.sleep ? port.sleep.wakeReply(caps) : [0, caps]);
    },
    /* 浅睡（esp_light_sleep_start）：l 是入睡请求——能如实仿真时回 [0]（固件走 IDF 原实现，模拟器自己睡、自己叫醒），不能时不回复、运行停在这一刻（esp/sleep.mjs 的 lightEnter）；
     * 不接管睡眠的端口（QEMU）回 [0]、替身照原样调用 IDF。e 是返回（IDF 返回值、唤醒原因） */
    l: (p) => { const answer = port.sleep ? port.sleep.lightEnter(p) : [0]; if (answer) reply(answer); },
    e: (p) => port.sleep?.lightExit(p),
    j: (p) => reply(port.sleep?.chunk(p) ?? []),
    /* 硬件随机数：替身紧接着 Z 帧取本次启动的种子（64 位小端），之后固件的 esp_random / esp_fill_random 由它决定 */
    r: () => reply(port.random.bootSeedBytes()),
    /* 经典 ESP32 摄像头替身（esp32_shim_camera.cpp）v 帧：0=init、1=grab、2=chunk、3=deinit、4=configure、5=sccbRead、6=sccbWrite */
    v: (p) => {
      if (!p.length) return reply(REPLY_0);
      const sub = p[0];
      if (sub === 0 && p.length >= 8) {
        const sda = signed(p[1]); const scl = signed(p[2]);
        const format = CAM_PIXFORMATS[p[3]] ?? 'jpeg';
        const width = p.readUInt16LE(4); const height = p.readUInt16LE(6);
        const list = port.cameras ?? [];
        const entry = (sda >= 0 && scl >= 0)
          ? list.find((c) => c.info.pins?.sda === gpioName(sda) && c.info.pins?.scl === gpioName(scl))
          : list[0];
        if (!entry || entry.call('awake') !== true) { camSession.entry = null; camSession.pendingFrame = null; return reply(REPLY_0); }
        const cfg = entry.call('configure', { width, height, format, streaming: true });
        if (!cfg?.ok) { camSession.entry = null; camSession.pendingFrame = null; return reply(REPLY_0); }
        camSession.entry = entry; camSession.pendingFrame = null;
        const info = entry.info;
        const out = Buffer.allocUnsafe(12);
        out[0] = 1;
        out[1] = info.modelEnum & 0xff;
        out.writeUInt16LE(info.pid & 0xffff, 2);
        out[4] = info.ver & 0xff;
        out[5] = info.midh & 0xff;
        out[6] = info.midl & 0xff;
        out[7] = info.address & 0xff;
        out.writeUInt16LE(cfg.width & 0xffff, 8);
        out.writeUInt16LE(cfg.height & 0xffff, 10);
        return reply(out);
      }
      if (sub === 1 && p.length >= 6) {
        if (!camSession.entry) return reply(REPLY_0);
        const format = CAM_PIXFORMATS[p[1]] ?? 'jpeg';
        const width = p.readUInt16LE(2); const height = p.readUInt16LE(4);
        const frame = camSession.entry.call('grab', { format, width, height });
        if (!frame?.data?.length) { camSession.pendingFrame = null; return reply(REPLY_0); }
        camSession.pendingFrame = frame.data;
        const out = Buffer.allocUnsafe(9);
        out[0] = 1;
        out.writeUInt16LE(frame.width & 0xffff, 1);
        out.writeUInt16LE(frame.height & 0xffff, 3);
        out.writeUInt32LE(frame.data.length >>> 0, 5);
        return reply(out);
      }
      if (sub === 2 && p.length >= 7) {
        if (!camSession.pendingFrame) return reply(EMPTY_BUF);
        const off = p.readUInt32LE(1); const want = p.readUInt16LE(5);
        return reply(camSession.pendingFrame.subarray(off, off + want));
      }
      if (sub === 3) {
        camSession.entry?.call('configure', { streaming: false });
        camSession.entry = null; camSession.pendingFrame = null;
        return reply(REPLY_1);
      }
      if (sub === 4 && p.length >= 6) {
        const format = CAM_PIXFORMATS[p[1]] ?? 'jpeg';
        const width = p.readUInt16LE(2); const height = p.readUInt16LE(4);
        camSession.entry?.call('configure', { format, width, height });
        return reply(REPLY_1);
      }
      if (sub === 5 && p.length >= 3) {
        const val = camSession.entry?.call('sccbRead', { reg: p.readUInt16LE(1) });
        return reply(val === null || val === undefined ? [0, 0] : [1, val & 0xff]);
      }
      if (sub === 6 && p.length >= 4) {
        const ok = camSession.entry?.call('sccbWrite', { reg: p.readUInt16LE(1), value: p[3] });
        return reply(ok ? REPLY_1 : REPLY_0);
      }
      return reply(REPLY_0);
    },
    /* 固件读完了一段限流的回复（hostInput）：写下一段 */
    '+': () => input.credit(),
  };
  const OPS_BY_CODE = new Array(128);
  for (const k in OPS) {
    if (Object.hasOwn(OPS, k) && k.length === 1) {
      const code = k.charCodeAt(0);
      if (code < 128) OPS_BY_CODE[code] = OPS[k];
    }
  }
  return {
    /* 输入是串口流：帧从流里摘走，其余原样是用户串口；行可能跨批次到达 */
    feed(text) {
      const rest = partial ? partial + text : text;
      partial = '';
      let pos = 0;
      let at;
      while ((at = rest.indexOf(MARK, pos)) >= 0) {
        if (at > pos) onConsole(rest.slice(pos, at));
        const end = rest.indexOf('\n', at + 1);
        if (end < 0) { partial = rest.slice(at); return; }
        if (end > at + 1) {
          const code = rest.charCodeAt(at + 1);
          const pStart = at + 2;
          const pLen = end - pStart;
          if (code === 76 && pLen >= 4) { /* 'L': GPIO write 零 Buffer 分配快路径 */
            const pin = hexByteAt(rest, pStart);
            const val = hexByteAt(rest, pStart + 2);
            if (pin >= 0 && val >= 0) {
              if (pin < 64) levelsArr[pin] = val; else levelsExtra.set(pin, val);
              heldStopPwm.delete(pin);
              trains.stop(gpioName(pin));
              applyPin(pin);
              pos = end + 1;
              continue;
            }
          } else if (code === 71 && pLen >= 2) { /* 'G': GPIO read 零 Buffer 分配快路径 */
            const pin = hexByteAt(rest, pStart);
            if (pin >= 0) {
              input.line(port.level(gpioName(pin)) === 1 ? REPLY_1_LINE : REPLY_0_LINE);
              pos = end + 1;
              continue;
            }
          } else if (code === 84) { /* 'T': timestamp 零解码分配快路径 */
            const us = Math.round(port.nowUs());
            tsBuf.writeUInt32LE(us >>> 0, 0);
            tsBuf.writeUInt32LE(Math.floor(us / 4294967296) >>> 0, 4);
            reply(tsBuf);
            pos = end + 1;
            continue;
          } else if (code === 115) { /* 's': SPI 只写流，直接按十六进制字节送总线零 Buffer 分配 */
            const bus = spiBusCached;
            if (bus) {
              const opts = spiWriteOpts;
              for (let i = pStart; i + 1 < end; i += 2) {
                const b = hexByteAt(rest, i);
                if (b < 0) break;
                bus.transfer(b, opts);
              }
            }
            pos = end + 1;
            continue;
          } else if (code === 116) { /* 't': SPI 同步收发，单遍直接编码回复行（省去解码与中间 out 两次 Buffer 分配） */
            const n = pLen >> 1;
            if (n === 0) {
              input.line(REPLY_EMPTY_LINE);
            } else {
              const bus = spiBusCached;
              const opts = spiDuplexOpts;
              const out = Buffer.allocUnsafe(n * 2 + 2);
              out[0] = MARK_BYTE;
              let j = 0;
              for (let i = pStart; i + 1 < end; i += 2) {
                const tx = hexByteAt(rest, i);
                if (tx < 0) break;
                const rx = bus ? (bus.transfer(tx, opts) & 0xff) : 0xff;
                out[1 + (j << 1)] = HEX_HI[rx];
                out[2 + (j << 1)] = HEX_LO[rx];
                j++;
              }
              out[j * 2 + 1] = LF_BYTE;
              input.line(j === n ? out : out.subarray(0, j * 2 + 2));
            }
            pos = end + 1;
            continue;
          }
          const op = code < 128 ? OPS_BY_CODE[code] : undefined;
          if (op) op(decodeHexPayload(rest, pStart, end, SAFE_OP[code] ? rxScratch : null));
        }
        pos = end + 1;
      }
      if (pos < rest.length) onConsole(pos === 0 ? rest : rest.slice(pos));
    },
    /* 宿主给固件的控制台字节：与回复同一条流，排在没写完的回复之后 */
    console: (bytes) => input.raw(Buffer.from(bytes)),
    /* 入睡：LEDC / RMT 的波形停下（外设断电）；引脚怎么放由 esp/sleep.mjs 决定 */
    sleep() { heldStopPwm.clear(); trains.stopAll(); rmtPending.length = 0; dropRmtAcks(); rmt.stopAll(); },
    /* 此刻还在跑的主机合成波形（LEDC 的 PWM、RMT 的帧）所在的脚，排序 */
    waveforms: () => [...new Set([...trains.trains.keys(), ...rmt.trains.keys()])].sort(),
    /* 深睡唤醒复位之后只有这些脚（GPIO 号）仍保持 */
    keepHolds(pins) { for (const pin of [...held]) if (!pins.has(pin)) { held.delete(pin); heldStopPwm.delete(pin); } },
    /* 关电解除全部保持 */
    releaseHolds() { held.clear(); heldStopPwm.clear(); },
    reset({ releaseRmtPins = true } = {}) {
      input.reset();
      partial = ''; rmtPending.length = 0; apIn.length = 0; port.softAp?.reset(); dropRmtAcks();
      camSession.entry = null; camSession.pendingFrame = null;
      levelsArr.fill(0); modesArr.fill(undefined); levelsExtra.clear(); modesExtra.clear();
      heldStopPwm.clear();
      i2cPins.clear(); spiPins = null; spiBusCached = null; spiWriteOpts = null; spiDuplexOpts = null;
      trains.stopAll(); rmt.stopAll((name) => releaseRmtPins && !held.has(Number(name.slice(4))));
      port.activity.clear(); port.text.reset();
      /* 固件重启（含深睡唤醒）外设复位：I2S 通道没了，时钟随之停 */
      for (const [pin, { source }] of [...port.clocks]) if (source.startsWith('i2s-')) port.clock(pin, null);
      for (const { link } of uarts.values()) link?.close();
      uarts.clear();
    },
  };
}
