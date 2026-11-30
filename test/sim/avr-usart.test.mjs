/**
 * [INPUT]: 依赖可选依赖 avr8js（MIT）、src/sim/engines/avr/usart-tx 的发送器；不需要工具链与网络。
 * [OUTPUT]: 离线回归：字节在写入时刻 + 一帧（起始位 + 数据位 + 校验位 + 停止位，按 UBRR/U2X 换成周期）之后才交给外设；
 *           背靠背写入一帧接一帧（双缓冲：第二个字节留在 UDR，第三个在 UDRE 为 0 时写入被忽略）；UDRE/TXC 的置位时刻；
 *           7E2 帧与 U2X 的帧长；写 UCSRA 不抹掉只读的 UDRE、写 1 清 TXC；TXEN 关着不发；上游 avr8js 0.21.1 写入即上报的存证。
 * [POS]: test/sim 的 AVR USART 证据，npm test 必跑；预期值按 ATmega328P 数据手册 §20.6 / §20.11 与波特率公式独立算出，不从模拟器输出回填。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import * as avr from 'avr8js';
import { attachUsartTx } from '../../src/sim/engines/avr/usart-tx.mjs';

const C = avr.usart0Config;
const UDRE = 0x20; const TXC = 0x40; const U2X = 0x02; const TXEN = 0x08;

/* 只有 NOP 的 CPU，16 MHz；寄存器经 writeData 写入（与固件的 STS 走同一组 writeHooks） */
function machine({ ubrr = 103, ucsra = 0, ucsrc = 0x06, patch = true } = {}) {
  const cpu = new avr.CPU(new Uint16Array(0x4000), 2048);
  const usart = new avr.AVRUSART(cpu, C, 16e6);
  const got = [];
  if (patch) attachUsartTx(cpu, usart, (b) => got.push([cpu.cycles, b]));
  else usart.onByteTransmit = (b) => got.push([cpu.cycles, b]);
  cpu.writeData(C.UBRRH, ubrr >> 8); cpu.writeData(C.UBRRL, ubrr & 0xff);
  cpu.writeData(C.UCSRA, ucsra); cpu.writeData(C.UCSRC, ucsrc); cpu.writeData(C.UCSRB, TXEN);
  const run = (until) => { while (cpu.cycles < until) { avr.avrInstruction(cpu); cpu.tick(); } };
  const flags = () => cpu.data[C.UCSRA] & (UDRE | TXC);
  return { cpu, got, run, flags };
}

test('a byte reaches the device at the end of its stop bit: write time + one 8N1 frame', () => {
  const m = machine();
  /* 9600 波特、16 MHz、U2X=0：UBRR 103，一位 (103+1)·16 = 1664 周期，8N1 一帧 10 位 */
  const frame = 104 * 16 * 10;
  m.run(100);
  const t0 = m.cpu.cycles;
  m.cpu.writeData(C.UDR, 0x41);
  assert.equal(m.flags(), UDRE, 'the shift register took the byte: UDR is empty again, frame not done');
  m.run(t0 + frame - 2);
  assert.deepEqual(m.got, [], 'nothing arrives before the stop bit ends');
  m.run(t0 + frame + 2);
  assert.deepEqual(m.got, [[t0 + frame, 0x41]]);
  assert.equal(m.flags(), UDRE | TXC);
});

test('back-to-back writes: the second waits in UDR and starts at the first stop bit; a third with UDRE clear is ignored', () => {
  const m = machine();
  const frame = 104 * 16 * 10;
  m.run(100);
  const t0 = m.cpu.cycles;
  m.cpu.writeData(C.UDR, 1);
  m.cpu.writeData(C.UDR, 2);
  assert.equal(m.flags(), 0, 'second byte buffered: UDRE clear, TXC clear');
  m.cpu.writeData(C.UDR, 3);
  m.run(t0 + frame + 2);
  assert.equal(m.flags(), UDRE, 'the buffered byte moved into the shift register: UDRE set, TXC still clear');
  m.run(t0 + 3 * frame);
  assert.deepEqual(m.got, [[t0 + frame, 1], [t0 + 2 * frame, 2]]);
  assert.equal(m.flags(), UDRE | TXC);
});

test('frame length follows UCSRC and U2X: 7E2 at U2X=1 is 11 bits of (UBRR+1)·8 cycles; 7-bit frames drop the top bit', () => {
  /* UCSZ 2 = 7 位（UCSZ1:0 = 10），UPM 10 = 偶校验，USBS 1 = 两个停止位 */
  const m = machine({ ubrr: 16, ucsra: U2X, ucsrc: 0x20 | 0x08 | 0x04 });
  m.run(100);
  const t0 = m.cpu.cycles;
  m.cpu.writeData(C.UDR, 0xc1);
  m.run(t0 + 17 * 8 * 11 + 2);
  assert.deepEqual(m.got, [[t0 + 17 * 8 * 11, 0x41]]);
});

test('writing UCSRA keeps the read-only UDRE and clears TXC only when written one', () => {
  const m = machine();
  const frame = 104 * 16 * 10;
  m.run(100);
  const t0 = m.cpu.cycles;
  m.cpu.writeData(C.UDR, 7);
  /* HardwareSerial::write：写 UDR 后 UCSR0A = (UCSR0A & (U2X|MPCM)) | TXC */
  m.cpu.writeData(C.UCSRA, (m.cpu.data[C.UCSRA] & 0x03) | TXC);
  assert.equal(m.flags(), UDRE);
  m.run(t0 + frame + 2);
  assert.equal(m.flags(), UDRE | TXC);
  m.cpu.writeData(C.UCSRA, 0);
  assert.equal(m.flags(), UDRE | TXC, 'writing zero leaves TXC');
  m.cpu.writeData(C.UCSRA, TXC);
  assert.equal(m.flags(), UDRE);
});

test('with TXEN clear nothing is sent', () => {
  const m = machine();
  m.cpu.writeData(C.UCSRB, 0);
  m.cpu.writeData(C.UDR, 9);
  m.run(50_000);
  assert.deepEqual(m.got, []);
});

test('upstream avr8js 0.21.1 still reports the byte at the UDR write (the deviation this module corrects)', () => {
  const m = machine({ patch: false });
  m.run(100);
  const t0 = m.cpu.cycles;
  m.cpu.writeData(C.UDR, 0x41);
  assert.deepEqual(m.got, [[t0, 0x41]]);
});
