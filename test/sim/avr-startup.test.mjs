/**
 * [INPUT]: 依赖 src/sim/engines/avr/startup 的熔丝换算、src/sim/engines/avr 的 runAvr（可选依赖 avr8js），不需要工具链与网络。
 * [OUTPUT]: 离线回归：各板卡 boards.txt 熔丝（Arduino AVR 1.8.8）换算出的复位时间；保留与未建模的组合如实 unverifiable；
 *           引擎在复位时间里不执行、世界照常走（定时器准时触发、外部输入在释放后被读到），没有熔丝时与原来一样从 0 开始执行；关电再上电重新计一次。
 * [POS]: test/sim 的 AVR 上电复位证据，npm test 必跑；预期值按数据手册的表独立算出（ATmega328P DS40002061B §9 / Atmel 8025 §6：
 *        Number of Watchdog Oscillator Cycles 5.0 V 列 4.1 / 65 ms，起振表 16K CK、1K CK、258 CK、6 CK 加 14CK），不从模拟器输出回填。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { avrStartup } from '../../src/sim/engines/avr/startup.mjs';
import { AVR_MCUS } from '../../src/sim/engines/avr/profiles.mjs';
import { runAvr } from '../../src/sim/engines/avr.mjs';

const at = (mcu, fuses, fCpu = 16e6) => avrStartup({ fuses, fCpu, clock: AVR_MCUS[mcu].clock });
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, `${a} ≈ ${b}`);

test('UNO / Nano / Mega / Leonardo fuses 0xFF: low-power crystal, slowly rising power — 16K CK + 14 CK + 65 ms', () => {
  for (const [mcu, fuses] of [
    ['atmega328p', { low: '0xFF', high: '0xDE', extended: '0xFD' }],   // uno
    ['atmega328p', { low: '0xFF', high: '0xDA', extended: '0xFD' }],   // nano atmega328 / atmega328old
    ['atmega2560', { low: '0xFF', high: '0xD8', extended: '0xFD' }],   // mega atmega2560
    ['atmega1280', { low: '0xFF', high: '0xDA', extended: '0xF5' }],   // mega atmega1280
    ['atmega32u4', { low: '0xff', high: '0xd8', extended: '0xcb' }],   // leonardo
  ]) {
    const s = at(mcu, fuses);
    assert.equal(s.level, 'device', mcu);
    assert.equal(s.source, 'low-power-crystal');
    assert.equal(s.condition, 'crystal oscillator, slowly rising power');
    assert.equal(s.startupCk, 16384); assert.equal(s.resetCk, 14); assert.equal(s.timeoutMs, 65); assert.equal(s.vcc, 5);
    close(s.us, (16384 + 14) / 16 + 65000);   // 66 024.875 µs
  }
});

test('Pro Mini 3.3 V 8 MHz (0xFF): the 16K CK count is at the 8 MHz crystal', () => {
  close(at('atmega328p', { low: '0xFF', high: '0xDA', extended: '0xFD' }, 8e6).us, (16384 + 14) / 8 + 65000);
});

test('ATmega168 Pro 8 MHz (0xC6): full-swing crystal, CKSEL0 0, SUT 00 — ceramic resonator, fast rising power: 258 CK + 14 CK + 4.1 ms', () => {
  const s = at('atmega168', { low: '0xc6', high: '0xdd', extended: '0xF8' }, 8e6);
  assert.equal(s.source, 'full-swing-crystal');
  assert.equal(s.condition, 'ceramic resonator, fast rising power');
  close(s.us, (258 + 14) / 8 + 4100);
});

test('LilyPad ATmega168 (0xE2): calibrated internal RC, SUT 10 — 6 CK + 14 CK + 65 ms', () => {
  const s = at('atmega168', { low: '0xe2', high: '0xdd', extended: '0xF8' }, 8e6);
  assert.equal(s.source, 'internal-rc');
  close(s.us, (6 + 14) / 8 + 65000);
});

test('CKDIV8 programmed: the start-up cycles are counted at the clock source, eight times the system clock', () => {
  /* 0x7F：CKDIV8 编程、低功耗晶振 SUT 11；f_cpu 1 MHz 是 8 MHz 晶振的 1/8 */
  close(at('atmega328p', { low: '0x7F' }, 1e6).us, (16384 + 14) / 8 + 65000);
});

test('internal 128 kHz oscillator uses its own table (4 ms / 64 ms); RSTDISBL turns the BOD row into 14 CK + 4.1 ms', () => {
  close(at('atmega328p', { low: '0xE3' }, 128e3).us, (20 / 128e3) * 1e6 + 64000);
  close(at('atmega328p', { low: '0xC3', high: '0xDE' }, 128e3).us, (20 / 128e3) * 1e6);
  close(at('atmega328p', { low: '0xC3', high: '0x5E' }, 128e3).us, (20 / 128e3) * 1e6 + 4100);
  /* 2560 没有 RSTDISBL：高熔丝 bit 7 是 OCDEN，不改变 BOD 那一行 */
  close(at('atmega2560', { low: '0xC3', high: '0x58' }, 128e3).us, (20 / 128e3) * 1e6);
});

test('crystal BOD-enabled row has no time-out: 16K CK + 14 CK only', () => {
  close(at('atmega328p', { low: '0xDF' }).us, (16384 + 14) / 16);
});

test('reserved and unmodelled fuse combinations are unverifiable, with no invented delay', () => {
  for (const [mcu, low, why] of [
    ['atmega328p', '0xF1', /reserved/],              // CKSEL 0001
    ['atmega32u4', '0xF7', /reserved/],              // 32U4 没有满摆幅晶振
    ['atmega32u4', '0xF3', /reserved/],              // 32U4 没有 128 kHz
    ['atmega328p', '0xF2', /SUT 11/],                // 内部 RC 的 SUT 11 保留
    ['atmega328p', '0xF5', /low-frequency crystal/],
  ]) {
    const s = at(mcu, { low });
    assert.equal(s.level, 'unverifiable', `${mcu} ${low}`);
    assert.equal(s.us, 0);
    assert.match(s.reason, why);
  }
  const none = at('atmega328p', null);
  assert.equal(none.level, 'unverifiable'); assert.equal(none.us, 0); assert.match(none.reason, /no bootloader\.low_fuses/);
});

/* sbi DDRB,5 ; sbi PORTB,5 ; L: rjmp L —— D13 在第一条可执行指令后两个周期内变高 */
const LED_ON = [0x9a25, 0x9a2d, 0xcfff];
function intelHex(words) {
  const bytes = words.flatMap((w) => [w & 0xff, w >> 8]);
  const rec = [bytes.length, 0, 0, 0, ...bytes];
  const sum = (0x100 - (rec.reduce((a, b) => a + b, 0) & 0xff)) & 0xff;
  return `:${[...rec, sum].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase()}\n:00000001FF\n`;
}

async function withHex(words, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-startup-'));
  const hexFile = path.join(dir, 'p.hex');
  await fs.writeFile(hexFile, intelHex(words));
  try { return await fn(hexFile); } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

test('runAvr holds the CPU in reset for the fuse start-up time while the world keeps running', async () => {
  const UNO = { low: '0xFF', high: '0xDE', extended: '0xFD' };
  const releaseUs = (16384 + 14) / 16 + 65000;
  await withHex(LED_ON, async (hexFile) => {
    const seen = [];
    const attach = (port) => {
      /* 世界在复位期间照常走：定时器在它的时刻触发，CPU 还没执行，D13 仍是复位态（高阻） */
      port.after(1000, () => seen.push([port.nowUs(), port.level('D13')]));
      port.after(releaseUs - 1, () => seen.push([port.nowUs(), port.level('D13')]));
      return null;
    };
    const r = await runAvr({ hexFile, mcu: 'atmega328p', fCpu: 16e6, durationMs: 70, fuses: UNO, attach });
    close(seen[0][0], 1000); assert.equal(seen[0][1], null);
    close(seen[1][0], releaseUs - 1); assert.equal(seen[1][1], null);
    const rise = r.pins.find((e) => e.pin === 'D13' && e.level === 1);
    /* sbi 两个周期 ×2：D13 输出高在释放后 4 个周期（0.25 µs）内 */
    assert.ok(rise.ms * 1000 >= releaseUs && rise.ms * 1000 <= releaseUs + 0.5, `D13 rose at ${rise.ms} ms`);
    assert.equal(r.startup.level, 'device');
    close(r.startup.powerOns[0].runAt, releaseUs);
    assert.equal(r.startup.powerOns[0].at, 0);
  });
});

test('runAvr without fuse data starts executing at power-on (unchanged behaviour, reported unverifiable)', async () => {
  await withHex(LED_ON, async (hexFile) => {
    const r = await runAvr({ hexFile, mcu: 'atmega328p', fCpu: 16e6, durationMs: 1 });
    const rise = r.pins.find((e) => e.pin === 'D13' && e.level === 1);
    assert.ok(rise.ms * 1000 <= 0.5);
    assert.equal(r.startup.level, 'unverifiable');
  });
});

test('runAvr: a power cycle goes through the reset time-out again', async () => {
  const UNO = { low: '0xFF', high: '0xDE', extended: '0xFD' };
  const releaseUs = (16384 + 14) / 16 + 65000;
  await withHex(LED_ON, async (hexFile) => {
    const attach = (port) => {
      port.after(80_000, () => port.powerOff());
      port.after(90_000, () => port.powerOn());
      return null;
    };
    const r = await runAvr({ hexFile, mcu: 'atmega328p', fCpu: 16e6, durationMs: 160, fuses: UNO, attach });
    const rises = r.pins.filter((e) => e.pin === 'D13' && e.level === 1).map((e) => e.ms * 1000);
    assert.equal(rises.length, 2);
    assert.ok(rises[1] >= 90_000 + releaseUs && rises[1] <= 90_000 + releaseUs + 0.5, `second rise at ${rises[1]} µs`);
    assert.deepEqual(r.startup.powerOns.map((p) => Math.round(p.at)), [0, 90_000]);
  });
});
