/**
 * [INPUT]: 依赖 ../world/bus 的 UartLink；port 给出 nowUs / at / after。
 * [OUTPUT]: 对外提供 createUartLines(port) → {link(tx, rx)（这对引脚上的线，设备与固件共用；设备只接一个方向时另一个是 undefined）, warnings()}。
 *           线比 UartLink 多：rx（固件还没读走的字节）、open(baud, from)（固件在这对引脚上打开了串口；from 是这路串口换脚之前的线）、close()（关电、固件复位：清空同一路上各条线的收发）。
 * [POS]: sim/esp 的第二路串口线路，port.mjs 建、hostlink.mjs 的 U/u/a/q 帧用。两个方向是两根独立的导线：固件从 TX 脚发出的字节，接在这根脚上的每条线都听得到，
 *        设备写的字节进每个打开了同一根 RX 脚的固件串口；所以只接 TX、只接 RX、TX 与 RX 分给两个设备都照实物走，不要求设备的引脚对与固件的完全相同。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { UartLink } from '../world/bus.mjs';

/* 墙钟引擎（QEMU）定时器有毫秒级延迟：线上的字节按绝对时刻排，迟到时在下一次触发里补上，波特率才对得上；落后太久（超过这个量）不补。
 * 两个方向都在字节的停止位结束时到达（替身的接收缓冲拿到就算收到），线空闲后的下一段从写出的时刻起算，不往过去补 */
const UART_MAX_LAG_US = 5000;

const shares = (key, a) => (b) => a[key] !== undefined && a[key] === b[key];

class HostUartLine extends UartLink {
  rx = [];
  opened = false; // 固件打开过（运行结束的警告用）
  users = 0; // 此刻有几路固件串口在用

  constructor(port, lines, txPin, rxPin) {
    super((us, fn) => port.after(us, fn), port, { atStop: { maxLagUs: UART_MAX_LAG_US } });
    Object.assign(this, { lines, txPin, rxPin });
  }

  on(key) { return [...this.lines.values()].filter(shares(key, this)); }

  /* 设备 → 固件：此刻没有固件串口用着这根 RX 脚时先留在自己的缓冲里（固件随后打开同一对引脚时读得到） */
  feed = (byte) => {
    const readers = this.on('rxPin').filter((line) => line.users > 0);
    for (const line of readers.length ? readers : [this]) line.rx.push(byte);
    return true;
  };

  /* 固件 → 设备：同一根 TX 脚上的每条线 */
  fromMcu(byte, startUs) {
    for (const line of this.txPin === undefined ? [this] : this.on('txPin')) UartLink.prototype.fromMcu.call(line, byte, startUs);
  }

  mcuSending() { return this.on('txPin').some((line) => line.txCancel !== null); }

  joined() { return new Set([this, ...this.on('txPin'), ...this.on('rxPin')]); }

  /* 换脚：已经收到、还没读走的字节在这路串口的接收缓冲里，跟着过来。波特率给设备的线，不改别的固件串口正在用的线 */
  open(baud, from = null) {
    if (from !== this) {
      this.users++;
      if (from) from.leave(this);
    }
    this.opened = true;
    if (baud) for (const line of this.joined()) if (line === this || !line.users) line.setBaud(baud);
  }

  leave(to) {
    this.users--;
    if (!this.users) to.rx.unshift(...this.rx.splice(0));
  }

  close() {
    this.users = 0;
    for (const line of this.joined()) { line.reset(); line.rx.length = 0; }
  }

  /* 设备接上了线路，固件却从没在它的脚上打开过串口 */
  silent() { return this.listeners.length > 0 && !this.on(this.txPin === undefined ? 'rxPin' : 'txPin').some((line) => line.opened); }
}

export function createUartLines(port) {
  const lines = new Map();
  return {
    link(tx, rx) {
      const key = `${tx}|${rx}`;
      if (!lines.has(key)) lines.set(key, new HostUartLine(port, lines, tx, rx));
      return lines.get(key);
    },
    /* UART0 被行协议占着，cam(&Serial) 就是这种：设备一个字节也收不到，运行结束时如实写进 warnings */
    warnings: () => [...lines.values()].filter((line) => line.silent()).map(({ txPin, rxPin }) => ({
      driver: 'uart-silent', symbols: [],
      message: `the UART device on ${[txPin, rxPin].filter(Boolean).join('/')} ${txPin === undefined ? 'was never heard' : 'received nothing'}: no firmware UART opened those pins during this run; only Serial1/Serial2 reach devices, UART0 carries the simulation protocol`,
    })),
  };
}
