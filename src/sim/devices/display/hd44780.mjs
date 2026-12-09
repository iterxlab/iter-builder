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
  if (!s.fourBit) { exec(s, rs, n << 4); return true; }
  if (s.high === null) { s.high = n; return false; }
  const value = (s.high << 4) | n;
  s.high = null;
  exec(s, rs, value);
  return true;
}

/* 字符码：可打印 ASCII 原样，自定义字符 0..7 → U+E000 起，其余不做映射、原码放进私有区，上层自己决定怎么解读 */
const CHAR_LUT = Array.from({ length: 256 }, (_, code) => (code >= 0x20 && code < 0x7f ? String.fromCharCode(code) : String.fromCharCode(0xe000 + code)));

function linesOf(s, columns, rows) {
  const lineLength = s.twoLine ? 40 : 80;
  const ddram = s.ddram;
  const shift = s.shift;
  const lines = new Array(rows);
  for (let row = 0; row < rows; row++) {
    const base = s.twoLine ? (row === 0 ? 0 : row === 1 ? 0x40 : row === 2 ? columns : 0x40 + columns) : (row === 0 ? 0 : -1);
    if (base < 0) { lines[row] = ' '.repeat(columns); continue; }
    const start = base & 0x40; const col = base - start;
    let text = '';
    for (let i = 0; i < columns; i++) {
      let idx = (col + i - shift) % lineLength;
      if (idx < 0) idx += lineLength;
      text += CHAR_LUT[ddram[start + idx]];
    }
    lines[row] = text;
  }
  return lines;
}

const sameLines = (a, b) => {
  if (!b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

function makeLcd(io) {
  const { columns, rows } = io.params;
  let s = fresh(); let rev = 0;
  let hasPublished = false; let pubRev = -1; let pubOn = false; let pubBacklight = undefined; let pubLines = null;
  const state = (extra = {}) => ({ lines: linesOf(s, columns, rows), on: s.on, cursor: s.cursor, blink: s.blink, cgram: [...s.cgram], ...extra });
  return {
    latch: (rs, n) => { if (nibble(s, rs, n)) rev++; io.mark(); },
    state,
    publish(extra) {
      const backlight = extra?.backlight;
      if (hasPublished && rev === pubRev && backlight === pubBacklight) return null;
      const lines = linesOf(s, columns, rows);
      if (hasPublished && s.on === pubOn && backlight === pubBacklight && sameLines(lines, pubLines)) {
        pubRev = rev;
        return null;
      }
      hasPublished = true; pubRev = rev; pubOn = s.on; pubBacklight = backlight; pubLines = lines;
      return { kind: 'text', data: { lines, on: s.on, ...extra } };
    },
    reset: () => { s = fresh(); rev++; },
  };
}

const lcdParams = { columns: int(8, 40, 16), rows: int(1, 4, 2) };
const BACKLIGHT_MASK = 1 << 3;
const BACKLIGHT_ON = { backlight: true };
const BACKLIGHT_OFF = { backlight: false };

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
    const extra = () => (last & BACKLIGHT_MASK ? BACKLIGHT_ON : BACKLIGHT_OFF);
    return { state: () => lcd.state(extra()), publish: () => lcd.publish(extra()), power: (on) => { if (!on) { lcd.reset(); last = 0; } } };
  },
};
