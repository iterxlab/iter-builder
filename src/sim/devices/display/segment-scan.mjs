/**
 * [INPUT]: TM1638 手册第 3–7 页，55828 / 55848 两种布线，74HC164-V3 与四位 8550 选通原理图。
 * [OUTPUT]: tm1638、hc164Display 和 parallelSegment 的数字端口、段输出与键扫描。
 * [POS]: sim/devices/display 的分立及三线显示器。只解码当前电平和寄存器，不估算段电流、余辉或按键去抖。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { observe, oneOf } from '../define.mjs';
import { glyph } from './tm1637.mjs';

function emitChanges(state) {
  let prior;
  return () => {
    const data = state();
    const id = JSON.stringify(data);
    if (id === prior) return null;
    prior = id;
    return { kind: 'segments', data };
  };
}

const segmentState = (segments) => {
  const glyphs = segments.map(glyph);
  const dots = segments.map(v => Boolean(v & 0x80));
  return { segments, dots, glyphs, text: glyphs.map((s, i) => dots[i] ? s + '.' : s).join('') };
};

// --- 共阳管的位驱动是 PNP。未驱动的悬空脚不被视为低电平。 ---
const segmentPins = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'dp'];
const digitPins = ['d1', 'd2', 'd3', 'd4'];
export const parallelSegment = {
  type: 'parallel-segment', needs: ['gpio-out'], pins: [...digitPins, ...segmentPins],
  observations: observe({ boolean: 'on', array: 'segments dots glyphs', string: 'text' }),
  create(io) {
    let powered = true;
    for (const pin of [...digitPins, ...segmentPins]) io.onPin(pin, () => io.mark());
    const state = () => {
      const bits = segmentPins.reduce((v, key, i) => io.level(key) === 0 ? v | (1 << i) : v, 0);
      const segments = digitPins.map(k => powered && io.level(k) === 0 ? bits : 0);
      return { on: segments.some(Boolean), ...segmentState(segments) };
    };
    return { state, publish: emitChanges(state), power(on) { powered = on; if (on) io.mark(); } };
  },
};

// --- U1 接 DAT 并选位，U2 接 U1 的 Q8 并驱动段。两片共享上升沿，无锁存脚。 ---
// 同款资料对共阳/共阴描述冲突。默认只报告寄存器，不以反相猜测显示值。
export const hc164Display = {
  type: 'hc164-display', needs: ['gpio-out'], pins: ['data', 'clk'],
  observations: observe({ number: 'digitMask segmentMask clocks', array: 'registers' }),
  create(io) {
    let shift = 0, clocks = 0;
    let high = io.level('clk') === 1;
    io.onPin('clk', level => {
      const rising = !high && level === 1;
      high = level === 1;
      if (!rising) return;
      shift = ((shift << 1) | Number(io.level('data') === 1)) & 0xffff;
      clocks++;
      io.mark();
    });
    const state = () => ({
      digitMask: shift & 255, segmentMask: shift >> 8, clocks, registers: [shift & 255, shift >> 8],
    });
    return {
      state, publish: emitChanges(state),
      power(on) { shift = 0; clocks = 0; high = io.level('clk') === 1; if (on) io.mark(); },
    };
  },
};

// --- TM1638：同一驱动，两种物理矩阵。逻辑显示顺序从左到右。 ---
const direct = 'digits-keys8';
const transpose = 'transpose-keys16';
const validateKey = ({ key }, params) => {
  const max = params.layout === direct ? 8 : 16;
  // 桌面键盘控件传字符串，离线脚本可传整数。拒绝非规范编号。
  const id = typeof key === 'string' && /^[1-9]\d?$/.test(key) ? Number(key) : key;
  return Number.isInteger(id) && id >= 1 && id <= max ? null : 'key must be 1..' + max;
};

function readKeys(keys, layout) {
  const bytes = new Uint8Array(4);
  for (const key of keys) {
    const index = key - 1;
    // LED&KEY 的 K3 按奇偶 KS 分为两组。QYF 的两排按键接 K1、K2。
    const ks = layout === direct ? (index % 4) * 2 + (index >> 2) : index % 8;
    const bit = layout === direct ? 0 : 2 - (index >> 3);
    bytes[ks >> 1] |= 1 << (bit + (ks % 2) * 4);
  }
  return bytes;
}

function scan(ram, layout) {
  if (layout === direct) {
    return {
      ...segmentState(Array.from({ length: 8 }, (_, i) => ram[i * 2])),
      leds: Array.from({ length: 8 }, (_, i) => Boolean(ram[i * 2 + 1] & 1)),
    };
  }
  const segments = Array(8).fill(0);
  for (let digit = 0; digit < 8; digit++) {
    for (let segment = 0; segment < 8; segment++) {
      if (ram[segment * 2] & (0x80 >> digit)) segments[digit] |= 1 << segment;
    }
  }
  return { ...segmentState(segments), leds: [] };
}

export const tm1638 = {
  type: 'tm1638', chips: ['TM1638'], needs: ['gpio-out', 'gpio-in'], pins: ['stb', 'clk', 'dio'],
  params: { layout: oneOf([direct, transpose], direct) },
  actions: ['press', 'release'], validate: { press: validateKey, release: validateKey },
  observations: observe({ boolean: 'on', number: 'brightness writes', string: 'text', array: 'segments glyphs dots leds ram' }),
  create(io) {
    const { layout } = io.params;
    const held = new Set();
    const ram = new Uint8Array(16);
    let on = false, brightness = 0, writes = 0;
    let fixed = false, writeMode = true;
    let open = false, clkHigh = io.level('clk') === 1;
    let bit = 0, value = 0, address = null, read = null, index = 0;
    const close = () => {
      open = false;
      read = null;
      address = null;
      bit = 0;
      value = 0;
      index = 0;
      io.drive('dio', null);
    };
    function take(byte) {
      if (index++ === 0) {
        // 每次 STB 拉低后的首字节才是命令，非法地址不能折返到首位。
        if (byte === 0x40 || byte === 0x44) {
          fixed = byte === 0x44;
          writeMode = true;
        } else if (byte === 0x42) {
          writeMode = false;
          read = readKeys(held, layout);
        } else if ((byte & 0xf0) === 0x80) {
          on = Boolean(byte & 8);
          brightness = byte & 7;
          io.mark();
        } else if ((byte & 0xf0) === 0xc0 && writeMode) {
          address = byte & 15;
        }
        return;
      }
      if (address === null || address >= ram.length) return;
      ram[address] = byte;
      writes++;
      if (!fixed) address++;
      io.mark();
    }
    io.wirePull('dio', 1);
    io.onPin('stb', level => {
      close();
      open = level === 0;
      clkHigh = io.level('clk') === 1;
    });
    io.onPin('clk', level => {
      if (!open || level === null || clkHigh === (level === 1)) return;
      clkHigh = level === 1;
      if (read) {
        // DIO 读窗：下降沿驱动，1 释放，由上拉给出高电平。
        if (!clkHigh) {
          const one = bit >= 32 || (read[bit >> 3] & (1 << (bit % 8)));
          io.drive('dio', one ? null : 0);
          bit++;
        }
        return;
      }
      if (!clkHigh) return;
      if (io.level('dio') === 1) value |= 1 << bit;
      if (++bit === 8) { take(value); bit = 0; value = 0; }
    });
    const view = () => ({ on, brightness, ...scan(ram, layout) });
    return {
      state: () => ({ ...view(), writes, ram: Array.from(ram) }),
      publish: emitChanges(view),
      actions: { press: ({ key }) => held.add(Number(key)), release: ({ key }) => held.delete(Number(key)) },
      power(enabled) {
        close();
        on = false; brightness = 0; writes = 0; fixed = false; writeMode = true;
        ram.fill(0);
        io.wirePull('dio', enabled ? 1 : null);
        if (enabled) io.mark();
      },
    };
  },
};
