/**
 * [INPUT]: 依赖 core/errors，./bus 的 SpiBus/UartLink，McuPort。
 * [OUTPUT]: 对外提供 i2cFor、spiFor(port, sck, mosi?)、uartFor：把一组引脚解析成设备可用的总线（SPI 按 SCK 归属，MOSI 可选；UART 的 tx 与 rx 是同一根脚时按单线半双工，只给一根时只走那个方向，都不给报 SIM_CIRCUIT_INVALID）；端口提供 watchI2cPins 时，I2C 引脚对同时按电平解码（world/i2c-pins）。
 * [POS]: sim/world 的接线层；硬件外设走事务，同一组引脚上的位翻转（shiftOut、SoftwareSerial、软件 SPI）走位流解码并汇入同一条总线，设备不区分两者；
 *        位流 SPI 按外设逐个解码（自己的片选、MOSI 脚与数据手册的时钟相位），声明了 next() 的外设在 MISO 脚上逐位驱动。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../core/errors.mjs';
import { SpiBus, UartLink } from './bus.mjs';

export function i2cFor(port, sda, scl) {
  const bus = port.i2cBus(sda, scl);
  if (!bus) {
    throw fail('SIM_BUS_UNSUPPORTED', `${sda}/${scl} are not a hardware I2C pair on this ${port.engine} target`, {
      exit: EXIT.USAGE, fix: 'wire the device to the board\'s hardware SDA/SCL pins',
    });
  }
  /* 引擎声明了引脚级 I2C（固件会绕开外设直接翻这对引脚，如 arduino-pico 的零长度探测）时，同一条总线也按电平解码 */
  port.watchI2cPins?.(sda, scl, bus);
  return bus;
}

/* 位流 SPI：固件直接翻 SCK（软件 SPI、shiftOut）时按外设逐个解码，每个外设看自己的片选与自己的 MOSI 脚（没接为 null）。
 * 外设声明了时钟相位 clock {cpha, cpol: 0 | 1 | 'auto'}（数据手册的移出 / 采样边沿；'auto' = 片选有效时 SCK 的电平即空闲电平）时按它的边沿工作：
 *   前沿 = 离开空闲电平的边沿、后沿 = 回到空闲电平的边沿；CPHA 0：片选有效即移出第一位，前沿采样、每个后沿移出下一位；CPHA 1：每个前沿移出下一位、后沿采样。
 *   一个时钟周期 = 前沿 + 随后的后沿：片选有效时 SCK 停在非空闲电平（上一笔留下的），它回到空闲电平的那个边沿前面没有前沿，不算周期，不移位不采样
 *   （Adafruit MAX6675 库每次读完把 SCK 留在高电平，下一次读的第一个 SCK 下降沿不让 MAX6675 丢掉 D15）。
 *   外设带 next()（下一个要移出的字节，undefined = 不驱动；{value, hiz} 的 hiz 位高阻）且接了 miso 时，MISO 按位驱动到它的脚上，片选释放时放开。
 * 没有声明时钟相位的外设照旧：上升沿采样 MOSI（模式 0 与模式 3 共用），不驱动 MISO（字节层的应答到不了位翻转的固件）。
 * 满 8 位交给外设的 byte(mosi, null)；seen 的 MISO 是外设自己 miso 脚在采样边沿的电平（没接或悬空为 null）。 */
const BIT_STATE = Symbol('spiBitstream');

function resetBitState(s) {
  s.bits = 0; s.mosi = 0; s.miso = 0; s.misoKnown = true;
  s.outValid = false; s.outValue = 0; s.outHiz = 0; s.outBit = 0;
  s.driving = false; s.cpol = null; s.cpha = null; s.lead = false;
  return s;
}

function attachBitstream(port, bus, sck) {
  const fresh = () => ({ bits: 0, mosi: 0, miso: 0, misoKnown: true, outValid: false, outValue: 0, outHiz: 0, outBit: 0, driving: false, cpol: null, cpha: null, lead: false });
  const resolveCpha = (clock, cpol) => (clock.cpha === 'cpol' ? cpol : clock.cpha === 'inv-cpol' ? 1 - cpol : clock.cpha);
  const drive = (peer, s, level) => { s.driving = level !== null; peer.bits.drive(level); };
  /* 移出 s.outBit 位；位 0 是一个新字节，先向外设要它 */
  const emit = (peer, s) => {
    if (s.outBit === 0) {
      const next = peer.bits.next();
      if (next === undefined) { s.outValid = false; }
      else if (typeof next === 'number') { s.outValid = true; s.outValue = next; s.outHiz = 0; }
      else { s.outValid = true; s.outValue = next.value; s.outHiz = next.hiz ?? 0; }
    }
    const mask = 0x80 >> s.outBit;
    const level = !s.outValid || (s.outHiz & mask) ? null : (s.outValue & mask ? 1 : 0);
    if (level !== null || s.driving) drive(peer, s, level);
  };
  const advance = (peer, s) => { if (!peer.bits.next) return; s.outBit = (s.outBit + 1) & 7; emit(peer, s); };
  const sample = (peer, s) => {
    s.mosi = (s.mosi << 1) | (peer.bits.mosi() === 1 ? 1 : 0);
    const line = peer.bits.miso();
    if (line === 0 || line === 1) s.miso = (s.miso << 1) | line; else s.misoKnown = false;
    if (++s.bits < 8) return;
    const mosi = peer.bits.mosi() === undefined ? null : s.mosi & 0xff;
    const miso = s.misoKnown ? s.miso & 0xff : null;
    s.bits = 0; s.mosi = 0; s.miso = 0; s.misoKnown = true;
    peer.byte(mosi, null);
    peer.seen?.(mosi, miso, null);
  };
  bus.bitstream = {
    select(peer, on) {
      const existing = peer[BIT_STATE];
      const wasDriving = existing ? existing.driving : false;
      const s = existing ? resetBitState(existing) : (peer[BIT_STATE] = fresh());
      /* 片选释放：输出高阻 */
      if (!on) { if (wasDriving) drive(peer, s, null); return; }
      const clock = peer.bits.clock;
      if (!clock) return;
      s.cpol = clock.cpol === 'auto' ? (port.level(sck) === 1 ? 1 : 0) : clock.cpol;
      s.cpha = resolveCpha(clock, s.cpol);
      /* CPHA 0 片选有效即移出第一位；CPHA 1 等第一个前沿 */
      if (s.cpha === 0) { if (peer.bits.next) emit(peer, s); } else s.outBit = 7;
    },
  };
  port.onPin(sck, (level) => {
    if (level !== 0 && level !== 1) return;
    const peers = bus.peers;
    for (let i = 0; i < peers.length; i++) {
      const peer = peers[i];
      if (!peer.selected()) continue;
      const s = peer[BIT_STATE] ?? (peer[BIT_STATE] = fresh());
      const clock = peer.bits.clock;
      if (!clock) { if (level === 1) sample(peer, s); continue; }
      /* 没有片选的外设：第一个边沿之前的电平就是空闲电平 */
      if (s.cpol === null) {
        s.cpol = clock.cpol === 'auto' ? 1 - level : clock.cpol;
        s.cpha = resolveCpha(clock, s.cpol);
        if (s.cpha === 1) s.outBit = 7; else if (peer.bits.next) emit(peer, s);
      }
      const leading = level !== s.cpol;
      if (!leading && !s.lead) continue;
      s.lead = leading;
      if (s.cpha === 0) { if (leading) sample(peer, s); else advance(peer, s); } else if (leading) advance(peer, s); else sample(peer, s);
    }
  });
}

/* SPI 总线按时钟线归属：引擎声明这根 SCK（与给出的 MOSI，若接了）属于某个硬件外设实例就用它的总线，否则是只走位流的软件总线；
 * 同一根 SCK 上的器件共用一条总线，各自的 MOSI 脚只决定它听到什么（没接 MOSI 的只读器件照样挂得上） */
export function spiFor(port, sck, mosi) {
  port.softSpi ??= new Map();
  const hardware = port.spiBus(sck, mosi);
  const key = hardware ?? `soft|${sck}`;
  const known = port.softSpi.get(key);
  if (known) return known;
  const bus = hardware ?? new SpiBus();
  attachBitstream(port, bus, sck);
  port.softSpi.set(key, bus);
  return bus;
}

/* 位流 UART（8N1）：起始位下降沿后 1.5 位处采样第一位，MCU 接收脚空闲为高。
 * 交付时刻与硬件 USART 相同（./bus.mjs 的约定）：字节在停止位结束时（起始位 + 10 位）到达外设，fromMcu 带起始位时刻。
 * 起始位检测在停止位中点采样之后重新打开：ATmega328P 数据手册（DS40002061B §20.8.2 Asynchronous Data Recovery，Atmel 8025 §17.8.2 同文）
 * “A new high to low transition indicating the start bit of a new frame can come right after the last of the bits used for majority voting”，
 * 所以停止位略短的位翻转发送器（SoftwareSerial 的 tunedDelay 取整）背靠背发的下一个字节不会丢；上一个字节仍在它自己的停止位结束时交付 */
function softUart(port, tx, rx) {
  const link = new UartLink((us, fn) => port.after(us, fn), port);
  /* 只收不发的接法（只接了 MCU TX → 外设 RX）：MCU 没有接收脚，不驱动任何线 */
  if (rx !== undefined) port.drive(rx, 1);
  link.feed = (byte) => { if (rx !== undefined) sendFrame(port, rx, byte, link.byteUs / 10); return true; };
  /* 只发不收的外设（uart-event：只接了模块 TX → MCU RX）：MCU TX 没接，没有要采样的位流 */
  if (tx === undefined) return link;
  /* sampling：正在采样一帧（起始位检测关闭）；inFlight：起始位已上线、还没交付的字节数——外设据此知道 MCU 正在发（应答时刻规则，devices/reply.mjs） */
  let sampling = false; let inFlight = 0;
  link.mcuSending = () => inFlight > 0;
  port.onPin(tx, (level, us) => {
    if (level !== 0 || sampling) return;
    sampling = true; inFlight++;
    const startUs = us ?? port.nowUs();
    sampleFrame(port, tx, startUs, link.byteUs / 10, () => { sampling = false; }, (byte) => { inFlight--; link.fromMcu(byte, startUs); });
  });
  return link;
}

/* 仅在电平实际跳变时排期（跳过连续同电平位，单闭包链式排期，保持完全一致的波形与时间戳） */
function sendFrame(port, rx, byte, bitUs) {
  const base = port.nowUs();
  let curLevel = 0;
  let nextBit = 0;
  const step = () => {
    port.drive(rx, curLevel);
    while (nextBit < 8) {
      const b = (byte >> nextBit) & 1;
      const slot = nextBit + 1;
      nextBit++;
      if (b !== curLevel) {
        curLevel = b;
        port.at(base + slot * bitUs, step);
        return;
      }
    }
    if (nextBit === 8) {
      nextBit = 9;
      if (curLevel !== 1) {
        curLevel = 1;
        port.at(base + 9 * bitUs, step);
      }
    }
  };
  port.at(base, step);
}

/* 位中点采样（起始位 + 1.5 … 8.5 位），停止位中点（9.5 位）采样完 sampled()，停止位结束（10 位）delivered(byte)；单闭包链式按起始位绝对时刻排 */
function sampleFrame(port, tx, startUs, bitUs, sampled, delivered) {
  let byte = 0;
  let idx = 0;
  const step = () => {
    if (idx < 8) {
      if (port.level(tx) === 1) byte |= 1 << idx;
      idx++;
      port.at(startUs + bitUs * (idx < 8 ? 1.5 + idx : 9.5), step);
    } else if (idx === 8) {
      idx = 9;
      sampled();
      port.at(startUs + bitUs * 10, step);
    } else {
      delivered(byte);
    }
  };
  port.at(startUs + bitUs * 1.5, step);
}

/* 单线半双工：收发共用一根脚，线上有上拉。只听 MCU 正在驱动时的帧；外设的字节在上一帧停止位结束后立即放开这根线 */
function softHalfDuplex(port, pin) {
  const link = new UartLink((us, fn) => port.after(us, fn), port);
  let sampling = false; let inFlight = 0; let sending = 0;
  port.wirePull(pin, 1);
  link.mcuSending = () => inFlight > 0;
  link.feed = (byte) => {
    sending++;
    sendFrame(port, pin, byte, link.byteUs / 10);
    port.after(link.byteUs, () => { if (--sending === 0) port.drive(pin, null); });
    return true;
  };
  port.onPin(pin, (level, us) => {
    if (level !== 0 || sampling || port.mcu(pin).out === null) return;
    sampling = true; inFlight++;
    const startUs = us ?? port.nowUs();
    sampleFrame(port, pin, startUs, link.byteUs / 10, () => { sampling = false; }, (byte) => { inFlight--; link.fromMcu(byte, startUs); });
  });
  return link;
}

export function uartFor(port, tx, rx) {
  if ((tx ?? rx) === undefined) throw fail('SIM_CIRCUIT_INVALID', 'a UART device needs at least one of tx and rx wired', { exit: EXIT.USAGE });
  port.softUarts ??= new Map();
  const key = `${tx}|${rx}`;
  const hardware = port.uartLink(tx, rx);
  if (hardware) return hardware;
  if (!port.softUarts.has(key)) port.softUarts.set(key, tx === rx ? softHalfDuplex(port, tx) : softUart(port, tx, rx));
  return port.softUarts.get(key);
}
