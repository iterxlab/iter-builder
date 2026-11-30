/**
 * [INPUT]: 依赖 core/errors，../define 的 int；world 的 io.spi 外设接线（片选回调 select、字节回调 byte、MISO 定下后的 seen）。
 * [OUTPUT]: 对外提供 spiMonitor（SPI 总线监视器）设备定义。
 * [POS]: sim/devices/input 的 SPI 通用件，与 i2c.mjs 的 i2c-monitor 对等：没有协议模型的 SPI 元件用它兜底，把片选期间的收发变成可断言的数据。
 *        只看接口（level 上限 interface）：记录 MCU 发了什么、收回什么、用的什么模式，不解释器件语义。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { int, observe } from '../define.mjs';

const hex = (b) => `0x${b.toString(16).padStart(2, '0')}`;

/*
 * 事务 = 自己的 CS 有效（低电平）期间的全部字节，CS 释放时结束；CS 只是拉低又拉高、中间没有字节的记 emptySelects（上电时 GPIO 的初值抖动也落在这里），不算事务。
 * 每个字节记线上顺序的 MOSI（没接 mosi 记 null：只读器件没有 MOSI 脚，整笔都没有时 mosi: null，也不计 commands）、交回固件的 MISO（只写流、没有回读通道的引擎交不回去，记 null；
 * 位翻转 SPI 记 miso 脚在采样边沿的电平，没接或悬空记 null）与 MCU 外设当时的模式（引擎不知道时 null）。
 * 应答：默认不驱动 MISO。没有模型的器件说不出它该回什么，不驱动时 MISO 是总线空闲电平 0xFF——与这个器件没接时固件读到的一样，监视不改变固件行为；
 * reply 给定时在 MISO 上回这个固定字节（需要接 miso，否则固件根本读不到它），用来满足“读 ID 不是 0x00/0xFF”这类最简单的在线检查。
 */
export const spiMonitor = {
  type: 'spi-monitor', level: 'interface', needs: ['spi'], pins: ['sck', 'cs'], optionalPins: ['mosi', 'miso'],
  observations: observe({ number: 'transactions bytes emptySelects mode.expected mode.observed mode.mismatches', boolean: 'selected', object: 'mode last open commands', array: 'recent' }),
  params: { mode: int(0, 3, null), reply: int(0, 255, null), keep: int(1, 4096, 64), maxBytes: int(1, 4096, 64) },
  create(io) {
    const { mode: expected, reply, keep, maxBytes } = io.params;
    if (reply !== null && !io.has('miso')) {
      throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (spi-monitor): reply needs the miso pin wired; without it the firmware cannot read the byte`, {
        exit: EXIT.USAGE, fix: 'wire pins.miso to the MCU MISO pin, or drop reply',
      });
    }
    const recent = []; const commands = {};
    let transactions = 0; let bytes = 0; let emptySelects = 0; let mismatches = 0; let observed = null;
    let open = null; let last = null;

    const begin = (us) => ({ at: Math.round(us), us: null, mosi: [], miso: [], length: 0, truncated: false, mode: null, modeOk: true });
    const snapshot = (t) => ({
      at: t.at, us: t.us, mosi: t.mosi.every((b) => b === null) ? null : [...t.mosi], miso: t.miso.every((b) => b === null) ? null : [...t.miso],
      length: t.length, truncated: t.truncated, mode: t.mode, ...(expected === null ? {} : { modeOk: t.modeOk }),
    });
    const close = (us) => {
      const t = open; open = null;
      if (!t.length) { emptySelects++; return; }
      t.us = Math.round(us);
      transactions++;
      if (!t.modeOk) mismatches++;
      if (t.mosi[0] !== null) { const key = hex(t.mosi[0]); commands[key] = (commands[key] ?? 0) + 1; }
      last = snapshot(t);
      recent.push(last);
      if (recent.length > keep) recent.shift();
      io.emit('transaction', last);
    };

    io.spi({
      select(on, us = io.nowUs()) {
        if (on && !open) open = begin(us);
        else if (!on && open) close(us);
      },
      byte: () => (reply === null ? undefined : reply),
      seen(mosi, miso, mode) {
        open ??= begin(io.nowUs());
        bytes++;
        if (open.length === 0) open.mode = mode;
        if (mode !== null) {
          observed = mode;
          if (expected !== null && mode !== expected) open.modeOk = false;
        }
        if (open.mosi.length < maxBytes) { open.mosi.push(mosi); open.miso.push(miso); } else open.truncated = true;
        open.length++;
      },
    });
    return {
      state: () => ({
        transactions, bytes, emptySelects, selected: open !== null,
        mode: { expected, observed, mismatches },
        commands, last, open: open && open.length ? snapshot(open) : null, recent,
      }),
      /* 掉电：片选期间已看到的字节照样记一笔（它们确实上过总线），之后的不再看 */
      power(on) { if (!on && open) close(io.nowUs()); },
    };
  },
};
