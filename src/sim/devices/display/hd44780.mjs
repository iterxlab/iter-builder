/**
 * [INPUT]: 依赖 ../define 的 address、int；指令集依据 Hitachi HD44780U 手册，I2C 背板采用 P0=RS、P1=RW、P2=E、P3=NPN 高电平背光、P4..7=D4..7；端口读值依据 NXP PCF8574 数据手册第 8.1 节的实际针脚语义。
 * [OUTPUT]: 对外提供 hd44780（并口四线）、hd44780I2c 设备定义。
 * [POS]: sim/devices/display 的字符屏；并口与 I2C 背板共用半字节译码，I2C 读取区分输出锁存与 NPN 基极负载，供显示库识别背光有效电平。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { address, int, observe } from '../define.mjs';

const fresh = () => ({ ddram: new Uint8Array(128).fill(0x20), cgram: new Uint8Array(64), ac: 0, inCgram: false, increment: true, shiftOnWrite: false, shift: 0, on: false, cursor: false, blink: false, twoLine: false, fourBit: false, high: null });

const nextAddr = (s, delta) => {
  const a = s.ac + delta;
  if (!s.twoLine) return (a + 80) % 80;
  if (delta > 0) return a === 0x28 ? 0x40 : a === 0x68 ? 0 : a;
  return a === 0x3f ? 0x27 : a === -1 ? 0x67 : a;
};

/* 指令按最高置位查表：1 清屏、2 归位、4 进入模式、8 显示开关、0x10 移位、0x20 功能设置、0x40 CGRAM、0x80 DDRAM */
const INSTRUCTIONS = {
  0: (s) => { s.ddram.fill(0x20); s.ac = 0; s.shift = 0; s.inCgram = false; s.increment = true; },
  1: (s) => { s.ac = 0; s.shift = 0; s.inCgram = false; },
  2: (s, v) => { s.increment = Boolean(v & 2); s.shiftOnWrite = Boolean(v & 1); },
  3: (s, v) => { s.on = Boolean(v & 4); s.cursor = Boolean(v & 2); s.blink = Boolean(v & 1); },
  4: (s, v) => {
    const delta = v & 4 ? 1 : -1;
    if (v & 8) s.shift += delta; else s.ac = nextAddr(s, delta);
  },
  5: (s, v) => { s.fourBit = !(v & 0x10); s.twoLine = Boolean(v & 8); s.high = null; },
  6: (s, v) => { s.ac = v & 0x3f; s.inCgram = true; },
  7: (s, v) => { s.ac = v & 0x7f; s.inCgram = false; },
};

function exec(s, rs, value) {
  if (!rs) { if (value) INSTRUCTIONS[31 - Math.clz32(value)](s, value); return; }
  if (s.inCgram) { s.cgram[s.ac & 0x3f] = value & 0x1f; s.ac = (s.ac + 1) & 0x3f; return; }
  s.ddram[s.ac] = value;
  s.ac = nextAddr(s, s.increment ? 1 : -1);
  if (s.shiftOnWrite) s.shift += s.increment ? -1 : 1;
}

function nibble(s, rs, n) {
  if (!s.fourBit) { exec(s, rs, n << 4); return; }
  if (s.high === null) { s.high = n; return; }
  const value = (s.high << 4) | n;
  s.high = null;
  exec(s, rs, value);
}

/* 字符码：可打印 ASCII 原样，自定义字符 0..7 → U+E000 起，其余不做映射、原码放进私有区，上层自己决定怎么解读 */
const toChar = (code) => (code >= 0x20 && code < 0x7f ? String.fromCharCode(code) : String.fromCharCode(0xe000 + code));

function linesOf(s, columns, rows) {
  const offsets = [0, 0x40, columns, 0x40 + columns];
  const lineLength = s.twoLine ? 40 : 80;
  return Array.from({ length: rows }, (_, row) => {
    const base = s.twoLine ? offsets[row] : row === 0 ? 0 : -1;
    if (base < 0) return ' '.repeat(columns);
    const start = base & 0x40; const col = base - start;
    let text = '';
    for (let i = 0; i < columns; i++) text += toChar(s.ddram[start + ((col + i - s.shift) % lineLength + lineLength) % lineLength]);
    return text;
  });
}

function makeLcd(io) {
  let s = fresh(); let published = null;
  const state = (extra = {}) => ({ lines: linesOf(s, io.params.columns, io.params.rows), on: s.on, cursor: s.cursor, blink: s.blink, cgram: [...s.cgram], ...extra });
  return {
    latch: (rs, n) => { nibble(s, rs, n); io.mark(); },
    state,
    publish(extra) {
      const now = state(extra); const key = JSON.stringify([now.lines, now.on, now.backlight]);
      if (key === published) return null;
      published = key;
      return { kind: 'text', data: { lines: now.lines, on: now.on, ...extra } };
    },
    reset: () => { s = fresh(); },
  };
}

const lcdParams = { columns: int(8, 40, 16), rows: int(1, 4, 2) };
const BACKLIGHT_MASK = 1 << 3;

export const hd44780 = {
  type: 'hd44780', needs: ['gpio-out'], pins: ['rs', 'e', 'd4', 'd5', 'd6', 'd7'], params: lcdParams,
  observations: observe({array: 'lines cgram', boolean: 'on cursor blink'}),
  create(io) {
    const lcd = makeLcd(io);
    const bit = (key, shift) => (io.level(key) === 1 ? 1 : 0) << shift;
    io.onPin('e', (level) => {
      if (level !== 0) return;
      lcd.latch(io.level('rs') === 1, bit('d4', 0) | bit('d5', 1) | bit('d6', 2) | bit('d7', 3));
    });
    return { state: () => lcd.state(), publish: () => lcd.publish({}), power: (on) => { if (!on) lcd.reset(); } };
  },
};

export const hd44780I2c = {
  type: 'hd44780-i2c', needs: ['i2c'], pins: ['sda', 'scl'], params: { address: address(0x27), ...lcdParams },
  observations: observe({array: 'lines cgram', boolean: 'on cursor blink backlight'}),
  create(io) {
    const lcd = makeLcd(io);
    let last = 0;
    io.i2c(io.params.address, {
      write(byte) {
        if ((last & 4) && !(byte & 4)) lcd.latch(Boolean(last & 1), last >> 4);
        last = byte;
        io.mark();
        return true;
      },
      // PCF8574 读取实际针脚；NPN 基极把弱上拉的 P3 拉低，不能返回输出锁存。
      read: () => last & ~BACKLIGHT_MASK,
    });
    const extra = () => ({ backlight: Boolean(last & BACKLIGHT_MASK) });
    return { state: () => lcd.state(extra()), publish: () => lcd.publish(extra()), power: (on) => { if (!on) { lcd.reset(); last = 0; } } };
  },
};
