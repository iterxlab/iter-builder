/**
 * [INPUT]: 依赖 src/sim/esp/link-audit 的 elfFunctions、src/sim/esp/cpu-trace 的 functionAt / createCpuTrace；ELF 夹具与模拟器替身现场生成。
 * [OUTPUT]: CPU 采样诊断的离线回归：函数符号表（只收已定义、STT_FUNC、有长度的符号，按地址排序）、PC 归属（函数之间为 null）、
 *           环形缓冲只留最近 depth 次、各核最后 PC、热点占比与最近 PC；第一次采样时只有核 0 在运行、之后双核固件放出核 1 时，核 1 的采样照样记下（核数不因第一次采样定死）。
 * [POS]: test/sim 的 cpu-trace 语义；真实固件上的证据（ESP32-S3 上 Adafruit GFX + ESP32Servo 卡在 attach）在 firmware.test.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { elfFunctions } from '../../src/sim/esp/link-audit.mjs';
import { createCpuTrace, functionAt } from '../../src/sim/esp/cpu-trace.mjs';

/* 最小 ELF32：节 0 空、节 1 symtab、节 2 strtab；entries 为 {name, addr, size, type, defined} */
function fakeElf(entries) {
  const strtab = Buffer.from(`\0${entries.map((e) => `${e.name}\0`).join('')}`, 'latin1');
  const symtab = Buffer.alloc(entries.length * 16);
  let nameAt = 1;
  entries.forEach((e, i) => {
    symtab.writeUInt32LE(nameAt, i * 16);
    symtab.writeUInt32LE(e.addr, i * 16 + 4);
    symtab.writeUInt32LE(e.size, i * 16 + 8);
    symtab[i * 16 + 12] = (1 << 4) | e.type; // STB_GLOBAL
    symtab.writeUInt16LE(e.defined === false ? 0 : 1, i * 16 + 14);
    nameAt += e.name.length + 1;
  });
  const header = Buffer.alloc(52);
  header.writeUInt32BE(0x7f454c46, 0); header[4] = 1; header[5] = 1;
  const shoff = header.length + symtab.length + strtab.length;
  header.writeUInt32LE(shoff, 32); header.writeUInt16LE(40, 46); header.writeUInt16LE(3, 48);
  const shdr = Buffer.alloc(3 * 40);
  shdr.writeUInt32LE(2, 40 + 4); shdr.writeUInt32LE(header.length, 40 + 16); shdr.writeUInt32LE(symtab.length, 40 + 20); shdr.writeUInt32LE(2, 40 + 24);
  shdr.writeUInt32LE(3, 80 + 4); shdr.writeUInt32LE(header.length + symtab.length, 80 + 16); shdr.writeUInt32LE(strtab.length, 80 + 20);
  return Buffer.concat([header, symtab, strtab, shdr]);
}

const FUNC = 2; const OBJECT = 1;

test('elfFunctions keeps defined, sized function symbols sorted by address', () => {
  const fns = elfFunctions(fakeElf([
    { name: 'loop', addr: 0x42000200, size: 0x20, type: FUNC },
    { name: 'setup', addr: 0x42000100, size: 0x40, type: FUNC },
    { name: 'Serial', addr: 0x3fc90000, size: 0x4c, type: OBJECT },
    { name: 'abs_rom', addr: 0x40000000, size: 0, type: FUNC },
    { name: 'extern_fn', addr: 0, size: 0x10, type: FUNC, defined: false },
  ]));
  assert.deepEqual(fns, [{ addr: 0x42000100, size: 0x40, name: 'setup' }, { addr: 0x42000200, size: 0x20, name: 'loop' }]);
});

test('functionAt maps a PC into [addr, addr + size) and nothing between functions', () => {
  const fns = [{ addr: 0x100, size: 0x10, name: 'a' }, { addr: 0x200, size: 0x10, name: 'b' }];
  assert.equal(functionAt(fns, 0x100), 'a');
  assert.equal(functionAt(fns, 0x10f), 'a');
  assert.equal(functionAt(fns, 0x110), null);
  assert.equal(functionAt(fns, 0x0ff), null);
  assert.equal(functionAt(fns, 0x205), 'b');
  assert.equal(functionAt([], 0x205), null);
});

/* 替身模拟器：每次采样依次吐出下一组各核 PC */
const fakeEmu = (frames) => {
  let i = 0; let cur = frames[0];
  return { next() { cur = frames[i++]; }, num_harts: () => cur.length, hart_pc: (h) => cur[h] };
};

test('createCpuTrace reports the last PCs, the hottest functions in the window and the recent PCs', () => {
  const functions = [{ addr: 0x1000, size: 0x100, name: 'idle' }, { addr: 0x2000, size: 0x100, name: 'spin' }, { addr: 0x3000, size: 0x100, name: 'inner' }];
  const frames = [[0x1004, 0x5000], ...Array.from({ length: 6 }, (_, k) => [0x1004, k % 2 ? 0x3008 : 0x2010]), [0x1004, 0x2020]];
  const emu = fakeEmu(frames);
  const trace = createCpuTrace({ functions, every: 4000, depth: 4 });
  for (const _ of frames) { emu.next(); trace.sample(emu); }
  const r = trace.report();
  assert.equal(r.level, 'sampled');
  assert.equal(r.every, 4000);
  assert.equal(r.samples, 4); // 环形缓冲只留最近 depth 次
  assert.equal(r.total, frames.length);
  assert.deepEqual(r.harts, [{ hart: 0, pc: '0x00001004', function: 'idle' }, { hart: 1, pc: '0x00002020', function: 'spin' }]);
  assert.deepEqual(r.hot.filter((h) => h.hart === 1), [{ hart: 1, function: 'inner', share: 0.5 }, { hart: 1, function: 'spin', share: 0.5 }]);
  assert.deepEqual(r.hot.filter((h) => h.hart === 0), [{ hart: 0, function: 'idle', share: 1 }]);
  assert.deepEqual(r.recent[1], { hart: 1, pcs: ['0x00003008', '0x00002010', '0x00003008', '0x00002020'] });
});

test('createCpuTrace names unknown code by its PC and reports nothing before the first sample', () => {
  const trace = createCpuTrace({ functions: [], every: 20000 });
  assert.deepEqual(trace.report(), { level: 'sampled', every: 20000, samples: 0, total: 0, harts: [], hot: [], recent: [] });
  const emu = fakeEmu([[0x40000400]]); emu.next(); trace.sample(emu);
  assert.deepEqual(trace.report().hot, [{ hart: 0, function: '0x40000400', share: 1 }]);
});

/* esp-emu 1.3.0 的 num_harts() 是此刻在运行的核数：双核固件启动时只有核 0，放出 APP_CPU 之后才是 2。
 * 第一次采样就把核数定死时，核 1 整次运行都没有采样（ESP32-S3 空闲不变量用例报 “hart 1 spends its time waiting: []”） */
test('createCpuTrace picks up a second core that starts after the first sample, without inventing samples for it', () => {
  const functions = [{ addr: 0x1000, size: 0x100, name: 'boot' }, { addr: 0x2000, size: 0x100, name: 'idle' }];
  const frames = [[0x1004], [0x1008], [0x2004, 0x2008], [0x2004, 0x200c], [0x2004, 0x2010]];
  const emu = fakeEmu(frames);
  const trace = createCpuTrace({ functions, every: 4000, depth: 8 });
  for (const _ of frames) { emu.next(); trace.sample(emu); }
  const r = trace.report();
  assert.equal(r.samples, 5);
  assert.equal(r.total, 5);
  assert.deepEqual(r.harts, [{ hart: 0, pc: '0x00002004', function: 'idle' }, { hart: 1, pc: '0x00002010', function: 'idle' }]);
  assert.deepEqual(r.hot.filter((h) => h.hart === 0), [{ hart: 0, function: 'idle', share: 0.6 }, { hart: 0, function: 'boot', share: 0.4 }]);
  assert.deepEqual(r.hot.filter((h) => h.hart === 1), [{ hart: 1, function: 'idle', share: 1 }], 'core 1 counts only the samples it was running for');
  assert.deepEqual(r.recent[1], { hart: 1, pcs: ['0x00002008', '0x0000200c', '0x00002010'] });
});
