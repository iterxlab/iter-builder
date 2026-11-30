/**
 * [INPUT]: 依赖 node:net，sim/engines/avr 的 AVR_MCUS（芯片 Flash 尺寸）。
 * [OUTPUT]: 对外提供 VIRTUAL_PROTOCOLS、startVirtualAvr({protocol, mcu}) → {port, flash, stats, close}、compareFlash(flash, hexText)。
 * [POS]: device 的虚拟目标芯片；以 TCP 实现 Arduino bootloader 的 STK500v1（optiboot：UNO/Nano）与 STK500v2（wiring：Mega）协议，
 *        让真实 avrdude 经 -Pnet:127.0.0.1:<port> 走完整条上传配方——写入、读回校验都发生在协议层，没有任何捷径。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import net from 'node:net';
import { AVR_MCUS } from '../sim/engines/avr.mjs';

const SIGNATURES = { atmega328p: [0x1e, 0x95, 0x0f], atmega328: [0x1e, 0x95, 0x14], atmega168: [0x1e, 0x94, 0x06], atmega2560: [0x1e, 0x98, 0x01], atmega1280: [0x1e, 0x97, 0x03] };
export const VIRTUAL_PROTOCOLS = new Set(['arduino', 'stk500v1', 'wiring', 'stk500v2']);

/* ------------------------------------------------------------------ *
 *  STK500v1（optiboot）：命令以 0x20 结尾，应答 0x14 … 0x10；按命令码确定长度，不靠 0x20 分帧
 *  取值来源：values observed from avrdude talking to optiboot / stk500v2 bootloaders; protocol per Atmel AVR061 / AVR068
 * ------------------------------------------------------------------ */
function stk500v1(chip) {
  let addr = 0;
  const ok = (...b) => Buffer.from([0x14, ...b, 0x10]);
  return (buf) => {
    if (buf.length < 2) return null;
    const c = buf[0];
    const need = { 0x30: 2, 0x31: 2, 0x50: 2, 0x51: 2, 0x52: 2, 0x75: 2, 0x41: 3, 0x55: 4, 0x56: 6, 0x42: 22 }[c];
    if (need) {
      if (buf.length < need) return null;
      const reply = c === 0x41 ? ok({ 0x81: 4, 0x82: 4, 0x80: 2 }[buf[1]] ?? 3)
        : c === 0x55 ? (addr = buf.readUInt16LE(1) * 2, ok())
          : c === 0x56 ? ok(0) : c === 0x75 ? ok(...chip.sig) : c === 0x31 ? Buffer.from([0x14, ...Buffer.from('AVR STK'), 0x10]) : ok();
      return { used: need, reply };
    }
    if (c === 0x45) { if (buf.length < 2 || buf.length < buf[1] + 2) return null; return { used: buf[1] + 2, reply: ok() }; } /* 长度字节含自身 */
    if (c === 0x64 || c === 0x74) {
      if (buf.length < 4) return null;
      const len = buf.readUInt16BE(1); const mem = String.fromCharCode(buf[3]);
      if (c === 0x74) {
        if (buf.length < 5) return null;
        const data = mem === 'F' ? chip.flash.subarray(addr, addr + len) : Buffer.alloc(len, 0xff);
        return { used: 5, reply: Buffer.concat([Buffer.from([0x14]), data, Buffer.from([0x10])]) };
      }
      if (buf.length < 5 + len) return null;
      if (mem === 'F') { buf.copy(chip.flash, addr, 4, 4 + len); chip.stats.pages++; chip.stats.bytes += len; }
      return { used: 5 + len, reply: ok() };
    }
    return { used: 1, reply: Buffer.from([0x15]) };
  };
}

/* ------------------------------------------------------------------ *
 *  STK500v2（wiring bootloader）：0x1B seq len16 0x0E body xor 帧；地址按字（bit31 为扩展标志）
 *  取值来源：values observed from avrdude talking to optiboot / stk500v2 bootloaders; protocol per Atmel AVR061 / AVR068
 * ------------------------------------------------------------------ */
function stk500v2(chip) {
  let addr = 0;
  const frame = (seq, body) => {
    const head = Buffer.from([0x1b, seq, body.length >> 8, body.length & 0xff, 0x0e]);
    const all = Buffer.concat([head, body]);
    return Buffer.concat([all, Buffer.from([all.reduce((x, b) => x ^ b, 0)])]);
  };
  const handle = (b) => {
    const cmd = b[0]; const okb = (...x) => Buffer.from([cmd, 0x00, ...x]);
    if (cmd === 0x01) return Buffer.concat([okb(8), Buffer.from('AVRISP_2')]);
    if (cmd === 0x03) return okb({ 0x90: 0x0f, 0x91: 0x02, 0x92: 0x0a, 0x98: 0x00 }[b[1]] ?? 0);
    if (cmd === 0x06) { addr = (b.readUInt32BE(1) & 0x7fffffff) * 2; return okb(); }
    if (cmd === 0x13) {
      const n = b.readUInt16BE(1); b.copy(chip.flash, addr, 10, 10 + n); addr += n; chip.stats.pages++; chip.stats.bytes += n; return okb();
    }
    if (cmd === 0x14) {
      const n = b.readUInt16BE(1); const data = chip.flash.subarray(addr, addr + n); addr += n;
      return Buffer.concat([okb(), data, Buffer.from([0x00])]);
    }
    if (cmd === 0x1b) return okb(chip.sig[b[4] & 3] ?? 0, 0x00);
    if (cmd === 0x1d) return Buffer.concat([okb(), Buffer.alloc(b[2], 0), Buffer.from([0x00])]); /* [cmd numTx numRx rxStart tx…] */
    return okb();
  };
  return (buf) => {
    if (buf.length < 6) return null;
    if (buf[0] !== 0x1b) return { used: 1, reply: Buffer.alloc(0) };
    const len = buf.readUInt16BE(2);
    if (buf.length < 6 + len) return null;
    return { used: 6 + len, reply: frame(buf[1], handle(buf.subarray(5, 5 + len))) };
  };
}

/** 起一个虚拟芯片：TCP 监听本机随机端口，返回已写入的 Flash 镜像与统计。 */
export function startVirtualAvr({ protocol, mcu }) {
  const profile = AVR_MCUS[mcu];
  const sig = SIGNATURES[mcu];
  if (!profile || !sig || !VIRTUAL_PROTOCOLS.has(protocol)) return null;
  const chip = { flash: Buffer.alloc(profile.flash, 0xff), sig, stats: { pages: 0, bytes: 0, connections: 0 } };
  const parser = () => (protocol === 'wiring' || protocol === 'stk500v2' ? stk500v2(chip) : stk500v1(chip));
  const server = net.createServer((sock) => {
    chip.stats.connections++;
    const step = parser(); let buf = Buffer.alloc(0);
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (let r = step(buf); r; r = step(buf)) { buf = buf.subarray(r.used); if (r.reply.length) sock.write(r.reply); }
    });
    sock.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    port: `net:127.0.0.1:${server.address().port}`, flash: chip.flash, stats: chip.stats,
    close: () => new Promise((r) => server.close(r)),
  })));
}

/** 写入的 Flash 与 HEX 逐字节比对（只比 HEX 覆盖的地址）。 */
export function compareFlash(flash, hexText) {
  let base = 0; let covered = 0; let mismatched = 0;
  for (const line of hexText.split(/\r?\n/)) {
    if (!line.startsWith(':')) continue;
    const b = Buffer.from(line.slice(1).trim(), 'hex');
    if (b[3] === 0) for (let i = 0; i < b[0]; i++) { covered++; if (flash[base + b.readUInt16BE(1) + i] !== b[4 + i]) mismatched++; }
    if (b[3] === 2) base = b.readUInt16BE(4) << 4;
    if (b[3] === 4) base = b.readUInt16BE(4) << 16;
  }
  return { covered, mismatched, identical: covered > 0 && mismatched === 0 };
}
