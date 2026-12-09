/**
 * [INPUT]: 依赖 ../define 的 int；寄存器与 Code B 字形依据 Maxim MAX7219 公开数据手册。
 * [OUTPUT]: 对外提供 max7219 设备定义。
 * [POS]: sim/devices/display 的 LED 驱动；级联就是一条 16 位 × N 的移位寄存器，LOAD 上升沿时每片锁存自己位置上的 16 位，不存在“发给第几片”的特殊逻辑。
 *        segments 事件里每片带 on（显示测试越过关断；关断不亮），与 state 同源；LED 点阵没有反色。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { int, observe } from '../define.mjs';

/* Code B：D7=DP，D6..D0 = a b c d e f g；0..9、-、E、H、L、P、空白 */
const CODE_B = [0x7e, 0x30, 0x6d, 0x79, 0x33, 0x5b, 0x5f, 0x70, 0x7f, 0x7b, 0x01, 0x4f, 0x37, 0x0e, 0x67, 0x00];
const REG = { DECODE: 9, INTENSITY: 10, SCAN_LIMIT: 11, SHUTDOWN: 12, TEST: 15 };
const freshModule = () => ({ digits: new Array(8).fill(0), decode: 0, intensity: 0, scanLimit: 0, shutdown: true, test: false });

function applyWord(m, reg, value) {
  if (reg >= 1 && reg <= 8) { m.digits[reg - 1] = value; return; }
  if (reg === REG.DECODE) m.decode = value;
  if (reg === REG.INTENSITY) m.intensity = value & 0x0f;
  if (reg === REG.SCAN_LIMIT) m.scanLimit = value & 7;
  if (reg === REG.SHUTDOWN) m.shutdown = !(value & 1);
  if (reg === REG.TEST) m.test = Boolean(value & 1);
}

/* 段码输出：测试模式全亮，关断全灭，超过扫描上限的位灭，译码位查 Code B */
function segments(m) {
  const out = new Array(8);
  if (m.test) { out.fill(0xff); return out; }
  if (m.shutdown) { out.fill(0); return out; }
  const d = m.digits; const limit = m.scanLimit; const dec = m.decode;
  for (let i = 0; i < 8; i++) {
    if (i > limit) { out[i] = 0; continue; }
    const v = d[i];
    out[i] = (dec >> i) & 1 ? CODE_B[v & 0x0f] | (v & 0x80) : v;
  }
  return out;
}

export const max7219 = {
  type: 'max7219', needs: ['spi'], pins: ['mosi', 'sck', 'cs'], params: { count: int(1, 64, 1) },
  observations: observe({number: 'loads', array: 'modules'}),
  create(io) {
    const { count } = io.params;
    const shiftLen = count * 2;
    let modules = Array.from({ length: count }, freshModule);
    const shift = new Uint8Array(shiftLen);
    let head = 0;
    let loads = 0;
    const latch = () => {
      for (let i = 0; i < count; i++) {
        const regIdx = (head - 2 - i * 2 + shiftLen) % shiftLen;
        const valIdx = (head - 1 - i * 2 + shiftLen) % shiftLen;
        applyWord(modules[i], shift[regIdx] & 0x0f, shift[valIdx]);
      }
      loads++;
      io.mark();
    };
    io.spi({
      byte: (b) => { shift[head] = b; if (++head === shiftLen) head = 0; },
      select: (selected) => { if (!selected) latch(); },
    });
    /* on：这片此刻是否在点亮（显示测试越过关断，关断时不亮），与 segments 同源；宿主不必自己组合 shutdown 与 test */
    const state = () => ({ loads, modules: modules.map((m) => ({ ...m, digits: [...m.digits], on: m.test || !m.shutdown, segments: segments(m) })) });
    let hasPublished = false;
    const lastPub = new Uint8Array(count * 10);
    return {
      state,
      publish() {
        let changed = !hasPublished;
        for (let i = 0; i < count; i++) {
          const m = modules[i];
          const base = i * 10;
          const on = m.test || !m.shutdown ? 1 : 0;
          if (lastPub[base] !== on) { lastPub[base] = on; changed = true; }
          if (lastPub[base + 1] !== m.intensity) { lastPub[base + 1] = m.intensity; changed = true; }
          const d = m.digits; const limit = m.scanLimit; const dec = m.decode;
          for (let j = 0; j < 8; j++) {
            const seg = m.test ? 0xff : (m.shutdown || j > limit) ? 0 : ((dec >> j) & 1 ? CODE_B[d[j] & 0x0f] | (d[j] & 0x80) : d[j]);
            if (lastPub[base + 2 + j] !== seg) { lastPub[base + 2 + j] = seg; changed = true; }
          }
        }
        if (!changed) return null;
        hasPublished = true;
        return { kind: 'segments', data: state() };
      },
      power: (on) => { if (!on) { modules = Array.from({ length: count }, freshModule); shift.fill(0); head = 0; } },
    };
  },
};
