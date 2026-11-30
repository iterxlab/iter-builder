/**
 * [INPUT]: 依赖可选依赖 avr8js（MIT）、src/sim/engines/avr/timer 的比较匹配修正、src/sim/engines/avr 的 runAvr；不需要工具链与网络。
 * [OUTPUT]: 离线回归：Timer0/1/2 全部快速 PWM 模式（8/9/10 位、ICR 为 TOP、OCRA 为 TOP、反相、OCR=0 与 OCR=TOP 极值）的高电平计数，
 *           相位修正 PWM 对照，CTC 翻转频率（含 OCR=0）、Normal 模式 OCF 置位时刻、写 TCNT 屏蔽下一次匹配、OCR 大于 TOP 不匹配；
 *           上游 avr8js 0.21.1 的偏差存证；手工汇编固件经 runAvr 在 D5/D6 上的波形。
 * [POS]: test/sim 的 AVR 定时器证据，npm test 必跑；预期值按 ATmega328P 数据手册独立算出（快速 PWM 非反相高电平 OCR+1 个计数、
 *        反相 TOP−OCR、OCR=TOP 恒高；相位修正 2·OCR / 2·TOP；CTC 翻转半周期 OCR+1），不从模拟器输出回填。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as avr from 'avr8js';
import { runAvr } from '../../src/sim/engines/avr.mjs';
import { avrTimerClass } from '../../src/sim/engines/avr/timer.mjs';

const Fixed = avrTimerClass(avr);
const CONFIGS = [avr.timer0Config, avr.timer1Config, avr.timer2Config];
const PORTS = { B: avr.portBConfig, D: avr.portDConfig };

/* 只有 NOP 的 CPU；寄存器经 writeData 写入（与固件的 STS/OUT 走同一组 writeHooks）。预分频 1：计数器每个 CPU 周期加一 */
function machine(Timer, timer) {
  const cpu = new avr.CPU(new Uint16Array(0x4000), 2048);
  const t = new Timer(cpu, CONFIGS[timer]);
  return { cpu, t, cfg: CONFIGS[timer], run: (until) => { while (cpu.cycles < until) { avr.avrInstruction(cpu); cpu.tick(); } } };
}

/* 在第 3 个周期之后统计 periods 个整周期的高电平计数；同一周期里的两次翻转记为毛刺 */
function waveform(Timer, { timer, tccra, tccrb, regs = [], pin, period, periods = 4 }) {
  const { cpu, cfg, run } = machine(Timer, timer);
  const portCfg = PORTS[pin[0]]; const bit = Number(pin[1]);
  const io = new avr.AVRIOPort(cpu, portCfg);
  const edges = []; let last = 0;
  io.addListener((v) => { const lv = (v >> bit) & 1; if (lv !== last) { edges.push([cpu.cycles, lv]); last = lv; } });
  cpu.writeData(portCfg.DDR, 1 << bit);
  for (const [addr, val] of regs) cpu.writeData(addr, val);
  cpu.writeData(cfg.TCCRA, tccra);
  cpu.writeData(cfg.TCCRB, tccrb);
  const start = 3 * period; const end = start + periods * period;
  run(end + 2);
  let level = 0; let t = start; let high = 0;
  for (const [c, lv] of edges) if (c <= start) level = lv;
  for (const [c, lv] of edges) {
    if (c <= start || c > end) continue;
    if (level) high += c - t;
    t = c; level = lv;
  }
  if (level) high += end - t;
  const glitches = edges.filter((e, i) => i > 0 && e[0] === edges[i - 1][0]).length;
  return { high: high / periods, glitches };
}

const T0 = avr.timer0Config; const T1 = avr.timer1Config; const T2 = avr.timer2Config;
const w16 = (addr, v) => [[addr + 1, v >> 8], [addr, v & 0xff]];
/* COM 位：非反相 2、反相 3；A 通道在 bit7:6，B 通道在 bit5:4 */
const COM_A = (m) => m << 6; const COM_B = (m) => m << 4;
/* 快速 PWM 手册公式：周期 TOP+1 个计数；非反相高电平 OCR+1（OCR=TOP 时恒高 = TOP+1），反相是其补 */
const fastHigh = (ocr, top, inverting = false) => (inverting ? top + 1 - Math.min(ocr + 1, top + 1) : Math.min(ocr + 1, top + 1));

const FAST = [
  ['Timer0 WGM3 OC0B (D5) OCR=64', { timer: 0, tccra: COM_B(2) | 3, tccrb: 1, regs: [[T0.OCRB, 64]], pin: 'D5' }, 64, 255],
  ['Timer0 WGM3 OC0A (D6) OCR=191', { timer: 0, tccra: COM_A(2) | 3, tccrb: 1, regs: [[T0.OCRA, 191]], pin: 'D6' }, 191, 255],
  ['Timer0 WGM3 OCR=0 is a one-count spike', { timer: 0, tccra: COM_B(2) | 3, tccrb: 1, regs: [[T0.OCRB, 0]], pin: 'D5' }, 0, 255],
  ['Timer0 WGM3 OCR=TOP is constant high', { timer: 0, tccra: COM_B(2) | 3, tccrb: 1, regs: [[T0.OCRB, 255]], pin: 'D5' }, 255, 255],
  ['Timer0 WGM3 inverting OCR=64', { timer: 0, tccra: COM_B(3) | 3, tccrb: 1, regs: [[T0.OCRB, 64]], pin: 'D5', inverting: true }, 64, 255],
  ['Timer0 WGM3 inverting OCR=TOP is constant low', { timer: 0, tccra: COM_B(3) | 3, tccrb: 1, regs: [[T0.OCRB, 255]], pin: 'D5', inverting: true }, 255, 255],
  ['Timer0 WGM7 (TOP=OCR0A=99) OC0B OCR=30', { timer: 0, tccra: COM_B(2) | 3, tccrb: 0x08 | 1, regs: [[T0.OCRA, 99], [T0.OCRB, 30]], pin: 'D5' }, 30, 99],
  ['Timer2 WGM3 OC2B (D3) OCR=64', { timer: 2, tccra: COM_B(2) | 3, tccrb: 1, regs: [[T2.OCRB, 64]], pin: 'D3' }, 64, 255],
  ['Timer2 WGM3 OC2A (D11) OCR=100', { timer: 2, tccra: COM_A(2) | 3, tccrb: 1, regs: [[T2.OCRA, 100]], pin: 'B3' }, 100, 255],
  ['Timer2 WGM7 (TOP=OCR2A=149) OC2B OCR=0', { timer: 2, tccra: COM_B(2) | 3, tccrb: 0x08 | 1, regs: [[T2.OCRA, 149], [T2.OCRB, 0]], pin: 'D3' }, 0, 149],
  ['Timer1 WGM5 (8-bit) OC1B (D10) OCR=64', { timer: 1, tccra: COM_B(2) | 1, tccrb: 0x08 | 1, regs: w16(T1.OCRB, 64), pin: 'B2' }, 64, 255],
  ['Timer1 WGM6 (9-bit) OC1B OCR=300', { timer: 1, tccra: COM_B(2) | 2, tccrb: 0x08 | 1, regs: w16(T1.OCRB, 300), pin: 'B2' }, 300, 511],
  ['Timer1 WGM7 (10-bit) OC1A (D9) OCR=700', { timer: 1, tccra: COM_A(2) | 3, tccrb: 0x08 | 1, regs: w16(T1.OCRA, 700), pin: 'B1' }, 700, 1023],
  ['Timer1 WGM14 (TOP=ICR1=999) OC1A OCR=250', { timer: 1, tccra: COM_A(2) | 2, tccrb: 0x18 | 1, regs: [...w16(T1.ICR, 999), ...w16(T1.OCRA, 250)], pin: 'B1' }, 250, 999],
  ['Timer1 WGM14 inverting OCR=999 (TOP)', { timer: 1, tccra: COM_A(3) | 2, tccrb: 0x18 | 1, regs: [...w16(T1.ICR, 999), ...w16(T1.OCRA, 999)], pin: 'B1', inverting: true }, 999, 999],
  ['Timer1 WGM15 (TOP=OCR1A=499) OC1B OCR=100', { timer: 1, tccra: COM_B(2) | 3, tccrb: 0x18 | 1, regs: [...w16(T1.OCRA, 499), ...w16(T1.OCRB, 100)], pin: 'B2' }, 100, 499],
];

for (const [name, c, ocr, top] of FAST) {
  test(`fast PWM high time follows the datasheet: ${name}`, () => {
    const r = waveform(Fixed, { ...c, period: top + 1 });
    assert.deepEqual(r, { high: fastHigh(ocr, top, c.inverting), glitches: 0 });
  });
}

/* 相位修正 PWM 不经过修正的代码路径，作为对照：周期 2·TOP，高电平 2·OCR */
test('phase-correct PWM (unchanged path) keeps duty OCR/TOP on Timer1 and Timer2', () => {
  assert.deepEqual(waveform(Fixed, { timer: 2, tccra: COM_B(2) | 1, tccrb: 1, regs: [[T2.OCRB, 64]], pin: 'D3', period: 510 }), { high: 128, glitches: 0 });
  assert.deepEqual(waveform(Fixed, { timer: 1, tccra: COM_B(2) | 1, tccrb: 1, regs: w16(T1.OCRB, 192), pin: 'B2', period: 510 }), { high: 384, glitches: 0 });
});

/* CTC 翻转（COM=1）：f = f_clk / (2·N·(1+OCR))，半周期 OCR+1 个计数；OCR=0 时每个计数都翻转（上游 issue #122 的情形） */
test('CTC toggle half-period is OCR+1 counts, including OCR=0', () => {
  for (const ocr of [0, 9]) {
    const half = ocr + 1;
    const r = waveform(Fixed, { timer: 0, tccra: COM_A(1) | 2, tccrb: 1, regs: [[T0.OCRA, ocr]], pin: 'D6', period: 2 * half, periods: 8 });
    assert.deepEqual(r, { high: half, glitches: 0 }, `OCR0A=${ocr}`);
  }
  const t1 = waveform(Fixed, { timer: 1, tccra: COM_A(1), tccrb: 0x08 | 1, regs: w16(T1.OCRA, 0), pin: 'B1', period: 2, periods: 8 });
  assert.deepEqual(t1, { high: 1, glitches: 0 }, 'Timer1 WGM4 OCR1A=0');
});

/* Normal 模式、预分频 1：OCR0A=10，TCNT 从 0 起；TCNT 变成 10 的那个时钟 OCF0A 还没置，变成 11 时（离开 10）才置 */
test('OCF is set on the timer clock after TCNT equals OCR', () => {
  const { cpu, t, cfg, run } = machine(Fixed, 0);
  cpu.writeData(cfg.OCRA, 10);
  cpu.writeData(cfg.TCCRB, 1);
  const flag = () => cpu.data[cfg.TIFR] & cfg.OCFA;
  while (t.debugTCNT < 10) run(cpu.cycles + 1);
  assert.equal(t.debugTCNT, 10); assert.equal(flag(), 0);
  while (t.debugTCNT === 10) run(cpu.cycles + 1);
  assert.equal(t.debugTCNT, 11); assert.ok(flag());
});

/* 手册：CPU 写 TCNT 会屏蔽紧接着那一个定时器时钟里的比较匹配；绕一圈回来再到 OCR 时照常匹配 */
test('writing TCNT blocks the compare match of the next timer clock', () => {
  const { cpu, t, cfg, run } = machine(Fixed, 0);
  cpu.writeData(cfg.OCRA, 50);
  cpu.writeData(cfg.TCCRB, 1);
  run(5);
  cpu.writeData(cfg.TCNT, 50);
  run(cpu.cycles + 4);
  assert.ok(t.debugTCNT > 50 && t.debugTCNT < 60);
  assert.equal(cpu.data[cfg.TIFR] & cfg.OCFA, 0, 'match on the written value is blocked');
  run(cpu.cycles + 256);
  assert.ok(cpu.data[cfg.TIFR] & cfg.OCFA, 'next lap matches');
});

/* CTC（TOP=OCR0A=99）里 OCR0B=200 永远到不了：OCF0B 不置位、OC0B 不动 */
test('a compare value above TOP never matches', () => {
  const { cpu, cfg, run } = machine(Fixed, 0);
  cpu.writeData(cfg.OCRA, 99); cpu.writeData(cfg.OCRB, 200);
  cpu.writeData(cfg.TCCRA, 2); cpu.writeData(cfg.TCCRB, 1);
  run(1000);
  assert.ok(cpu.data[cfg.TIFR] & cfg.OCFA);
  assert.equal(cpu.data[cfg.TIFR] & cfg.OCFB, 0);
});

/*
 * 存证：上游 avr8js 在计数到达 OCR 时就匹配（快速 PWM 少一个计数、OCR=0 变常高、CTC 的 OCR=0 永不匹配）。
 * 这条失败说明上游行为变了（修了或改了内部结构）：重新评估 src/sim/engines/avr/timer.mjs 是否还需要、版本钉是否要动。
 */
test('upstream avr8js 0.21.1 still has the early compare match this module corrects', () => {
  assert.equal(waveform(avr.AVRTimer, { timer: 0, tccra: COM_B(2) | 3, tccrb: 1, regs: [[T0.OCRB, 64]], pin: 'D5', period: 256 }).high, 64);
  assert.equal(waveform(avr.AVRTimer, { timer: 0, tccra: COM_B(2) | 3, tccrb: 1, regs: [[T0.OCRB, 0]], pin: 'D5', period: 256 }).high, 256);
  assert.equal(waveform(avr.AVRTimer, { timer: 0, tccra: COM_A(1) | 2, tccrb: 1, regs: [[T0.OCRA, 0]], pin: 'D6', period: 2, periods: 8 }).high, 0);
});

/*
 * 引擎级：手工汇编的 ATmega328P 程序（编码按 AVR Instruction Set Manual），和 Arduino 核心对 Timer0 的配置相同（WGM=3，64 分频）：
 *   ldi r16,0x60 ; out DDRD,r16 ; ldi r16,64 ; out OCR0B,r16 ; ldi r16,191 ; out OCR0A,r16 ; ldi r16,0xA3 ; out TCCR0A,r16 ;
 *   ldi r16,3 ; out TCCR0B,r16 ; L: rjmp L
 * 一个计数 4 µs，周期 1024 µs：D5 高 (64+1)·4 = 260 µs，D6 高 (191+1)·4 = 768 µs。
 */
const FAST_PWM_D5_D6 = [0xe600, 0xb90a, 0xe400, 0xbd08, 0xeb0f, 0xbd07, 0xea03, 0xbd04, 0xe003, 0xbd05, 0xcfff];

function intelHex(words) {
  const bytes = words.flatMap((w) => [w & 0xff, w >> 8]);
  const rec = [bytes.length, 0, 0, 0, ...bytes];
  const sum = (0x100 - (rec.reduce((a, b) => a + b, 0) & 0xff)) & 0xff;
  return `:${[...rec, sum].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase()}\n:00000001FF\n`;
}

test('runAvr: Timer0 fast PWM on D5/D6 has the datasheet high time', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-pwm-'));
  const hexFile = path.join(dir, 'pwm.hex');
  await fs.writeFile(hexFile, intelHex(FAST_PWM_D5_D6));
  const r = await runAvr({ hexFile, mcu: 'atmega328p', fCpu: 16e6, durationMs: 10 });
  await fs.rm(dir, { recursive: true, force: true });
  for (const [pin, highUs] of [['D5', 260], ['D6', 768]]) {
    const edges = r.pins.filter((e) => e.pin === pin && e.ms > 2);
    const rise = edges.findIndex((e) => e.level === 1);
    const [up, down, next] = edges.slice(rise, rise + 3);
    assert.equal(Math.round((down.ms - up.ms) * 1000), highUs, pin);
    assert.equal(Math.round((next.ms - up.ms) * 1000), 1024, pin);
  }
});
