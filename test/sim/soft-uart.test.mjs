/**
 * [INPUT]: 依赖 src/sim/world/wires 的 uartFor（位流 UART 解码）与 McuPort，一个手搓的 hw（时钟由测试推进）；不需要引擎与工具链。
 * [OUTPUT]: 离线回归：MCU 在普通引脚上位翻转发出的字节（SoftwareSerial）在停止位结束时（起始位 + 10 位）交给外设，带起始位时刻，与硬件 USART 同一约定（world/bus.mjs）；
 *           mcuSending 从起始位下降沿到交付为真；停止位略短、下一个起始位落在停止位中点之后的背靠背字节照样收到（提前起始位检测）。
 * [POS]: test/sim 的软串口时刻证据，npm test 必跑；预期值按 8N1 帧长（10 位 × 1e6 / 波特率）与 ATmega328P 手册 §20.8.2 的起始位检测规则独立算出。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { McuPort } from '../../src/sim/world/port.mjs';
import { uartFor } from '../../src/sim/world/wires.mjs';

const BAUD = 9600;
const BIT = 1e6 / BAUD;

function bench() {
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const port = new McuPort({ engine: 'fake', caps: ['gpio-out', 'gpio-in', 'edges'], resolve: (n) => (/^D\d+$/.test(n) ? n : null), hw });
  port.powered = true;
  const to = (end) => { while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  return { port, to, now: () => t };
}

/* MCU 在 D3 上按位发一个 8N1 字节：起始位从 t0 开始，stopBits 是停止位的长度（位） */
function sendBits(b, pin, t0, byte, stopBits = 1, bitUs = BIT) {
  const bits = [0, ...Array.from({ length: 8 }, (_, i) => (byte >> i) & 1)];
  bits.forEach((bit, i) => { b.to(t0 + i * bitUs); b.port.driver(pin, bit, null); });
  b.to(t0 + 9 * bitUs); b.port.driver(pin, 1, null);
  return t0 + (9 + stopBits) * bitUs;
}

test('a bit-banged byte reaches the device at the end of its stop bit (start + 10 bits), with its start-bit time', () => {
  const b = bench();
  b.port.driver('D3', 1, null);
  const link = uartFor(b.port, 'D3', 'D2');
  link.setBaud(BAUD);
  const got = [];
  link.onByte((byte, startUs) => got.push({ at: b.now(), byte, startUs }));
  const t0 = 1000;
  sendBits(b, 'D3', t0, 0x55);
  b.to(t0 + 9.75 * BIT);
  assert.deepEqual(got, [], 'nothing is delivered while the stop bit is still on the line');
  assert.equal(link.mcuSending(), true, 'the MCU is still sending during its stop bit');
  b.to(t0 + 20 * BIT);
  assert.equal(got.length, 1);
  assert.equal(got[0].byte, 0x55);
  assert.ok(Math.abs(got[0].at - (t0 + 10 * BIT)) < 1e-6, `delivered at ${got[0].at}, expected ${t0 + 10 * BIT}`);
  assert.equal(got[0].startUs, t0);
  assert.equal(link.mcuSending(), false);
});

test('back-to-back bytes with a short stop bit: the next start bit after the stop-bit sample is detected, each byte delivered at its own stop-bit end', () => {
  const b = bench();
  b.port.driver('D3', 1, null);
  const link = uartFor(b.port, 'D3', 'D2');
  link.setBaud(BAUD);
  const got = [];
  link.onByte((byte, startUs) => got.push({ at: b.now(), byte, startUs }));
  const t0 = 500;
  /* 停止位只有 0.7 位：下一个起始位在第一个字节的停止位中点（9.5 位）之后、停止位结束（10 位）之前 */
  const t1 = sendBits(b, 'D3', t0, 0x41, 0.7);
  sendBits(b, 'D3', t1, 0x0d);
  b.to(t1 + 20 * BIT);
  assert.deepEqual(got.map((g) => g.byte), [0x41, 0x0d]);
  assert.ok(Math.abs(got[0].at - (t0 + 10 * BIT)) < 1e-6);
  assert.ok(Math.abs(got[1].at - (t1 + 10 * BIT)) < 1e-6);
  assert.deepEqual(got.map((g) => g.startUs), [t0, t1]);
});
