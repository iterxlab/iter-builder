/**
 * [INPUT]: 依赖可选依赖 rp2040js（MIT）的 RP2040/RPUART，src/sim/engines/rp2040 的 bindUartTx，src/sim/world/bus 的 UartLink；不需要固件与网络。
 * [OUTPUT]: 离线回归：PL011 写 DR 的字节在写入时刻 + 一帧（由 IBRD/FBRD、WLEN、PEN、STP2 算出）之后才到达外设，背靠背写入一帧接一帧；
 *           UARTFR 的 TXFE / TXFF / BUSY 跟着发送 FIFO 走（FEN = 0 时只有一级，满了写入丢弃）；上游 rp2040js 写入即上报、UARTFR 恒空的存证。
 * [POS]: test/sim 的 RP2040 UART 证据，npm test 必跑；帧长按 RP2040 数据手册 §4.2 的波特率除数（clk_peri / (16 × 波特率)，IBRD + FBRD/64）独立算出。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { RP2040 } from 'rp2040js';
import { bindUartTx } from '../../src/sim/engines/rp2040.mjs';
import { UartLink } from '../../src/sim/world/bus.mjs';

const DR = 0x0; const FR = 0x18; const IBRD = 0x24; const FBRD = 0x28; const LCR_H = 0x2c; const CR = 0x30;
const TXFE = 1 << 7; const TXFF = 1 << 5; const BUSY = 1 << 3;

/* 一条只有定时器的时钟：run(t) 按到期先后执行到 t */
function rig({ fifo = true, lcr = 0x60 } = {}) {
  let now = 0; const timers = [];
  const clock = { nowUs: () => now, at: (due, fn) => { const t = { due, fn }; timers.push(t); return () => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); }; } };
  const link = new UartLink((us, fn) => clock.at(now + us, fn), clock);
  const got = []; link.onByte((b) => got.push([now, b]));
  const mcu = new RP2040();
  const uart = mcu.uart[0];
  bindUartTx(mcu, uart, link);
  /* 115200 波特：除数 125 MHz / (16 × 115200) = 67.817 → IBRD 67、FBRD round(0.817 × 64) = 52 */
  uart.writeUint32(IBRD, 67); uart.writeUint32(FBRD, 52);
  uart.writeUint32(LCR_H, lcr | (fifo ? 0x10 : 0)); uart.writeUint32(CR, 0x301);
  const run = (t) => { for (;;) { timers.sort((a, b) => a.due - b.due); if (!timers.length || timers[0].due > t) break; const x = timers.shift(); now = x.due; x.fn(); } now = t; };
  return { uart, got, run, at: (t) => { now = t; }, fr: () => uart.readUint32(FR) & (TXFE | TXFF | BUSY) };
}
const frame8N1 = (10 * 16 * (67 + 52 / 64)) / 125;

test('PL011: a byte reaches the device one frame after the DR write; back-to-back bytes follow frame by frame', () => {
  const r = rig();
  r.at(1000);
  assert.equal(r.fr(), TXFE);
  for (const b of [0x41, 0x42, 0x43]) r.uart.writeUint32(DR, b);
  assert.equal(r.fr(), BUSY, 'two bytes wait in the FIFO, one is on the line');
  r.run(1000 + frame8N1 - 0.01);
  assert.deepEqual(r.got, []);
  r.run(1000 + 3 * frame8N1 + 0.01);
  assert.deepEqual(r.got.map(([t, b]) => [Math.round((t - 1000) / frame8N1 * 1000) / 1000, b]), [[1, 0x41], [2, 0x42], [3, 0x43]]);
  assert.equal(r.fr(), TXFE, 'last stop bit sent: FIFO empty, not busy');
});

test('PL011 frame length follows LCR_H: 7 data bits, parity and two stop bits make an 11-bit frame', () => {
  const r = rig({ lcr: 0x40 | 0x02 | 0x08 });
  r.uart.writeUint32(DR, 0x55);
  r.run(100);
  assert.equal(r.got.length, 1);
  assert.ok(Math.abs(r.got[0][0] - frame8N1 * 1.1) < 1e-9);
});

test('PL011 with FIFOs off: one holding register; TXFF while it is full and a further write is dropped', () => {
  const r = rig({ fifo: false });
  r.uart.writeUint32(DR, 1);
  r.uart.writeUint32(DR, 2);
  assert.equal(r.fr(), TXFF | BUSY);
  r.uart.writeUint32(DR, 3);
  r.run(10 * frame8N1);
  assert.deepEqual(r.got.map(([, b]) => b), [1, 2]);
});

test('upstream rp2040js still reports the byte at the DR write and never sets BUSY (the deviation bindUartTx corrects)', () => {
  const mcu = new RP2040(); const uart = mcu.uart[0]; const got = [];
  uart.onByte = (b) => got.push(b);
  uart.writeUint32(DR, 7);
  assert.deepEqual(got, [7]);
  assert.equal(uart.readUint32(FR) & (TXFE | BUSY), TXFE);
});
