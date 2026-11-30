/**
 * [INPUT]: test/sim/described-firmware 的驱动器、Rob Tillaart TCA9555 0.4.4（TCA9535 类）与 sketches/db_xl9535/。
 * [OUTPUT]: xl9535 描述文件的固件证据：真实库 begin() 成功（错误地址失败）、P00 输出被 MCU 读到、P10 输入跟随 MCU 驱动、
 *           write16 两字节落到成对寄存器、极性反转只改读数、INT 在输入变化时拉低并在读口后释放；预期值按 XL9535 Rev 2.3 手册在本文件给出。
 * [POS]: 描述文件批量的端到端回归（只跑 UNO；ESP32-C3 的替身 Wire/SPI/UART 调用形态各留一项代表（见 test/sim/CLAUDE.md），其余 C3 半边不跑）；ITERB_E2E=1 启用，一次只跑这一个文件（内存）。ITERB_DP_ONLY=<type,…> 只跑列出的芯片。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { BOARDS, numbers, runSketch } from './described-firmware.mjs';

const enabled = process.env.ITERB_E2E === '1';
const only = process.env.ITERB_DP_ONLY ? new Set(process.env.ITERB_DP_ONLY.split(',')) : null;
const skip = (type) => !enabled || (only !== null && !only.has(type));
const gpio = (board, n) => `${board === BOARDS.uno ? 'D' : 'GPIO'}${n}`;

for (const board of [BOARDS.uno]) {
  test(`${board.label}: Rob Tillaart TCA9555 0.4.4 (TCA9535) drives the xl9535 descriptor device`, { skip: skip('xl9535') }, async () => {
    const { r, lines } = await runSketch(board, 'xl9535', {
      lockedLibraries: ['TCA9555@0.4.4'],
      devices: [{ id: 'part', type: 'xl9535', pins: { ...board.i2c, p00: gpio(board, 4), p10: gpio(board, 5), int: gpio(board, 6) } }],
    });
    assert.deepEqual(numbers(lines, 'begin'), [1, 0]);
    assert.deepEqual(numbers(lines, 'pins'), [0, 1, 1, 0], 'P00 output low/high reaches the MCU; P10 input follows the MCU drive');
    assert.deepEqual(numbers(lines, 'out16'), [0xfe, 0xa5], 'write16 low byte to Output Port 0, high byte to its pair Output Port 1 (9.6.1)');
    assert.deepEqual(numbers(lines, 'polarity'), [1], 'P10 held low reads 1 with its polarity bit set (9.2.4)');
    assert.deepEqual(numbers(lines, 'int'), [1, 0, 1], 'INT idle high, asserted by the P10 change, released by reading port 1 (9.5)');
    assert.equal(r.devices.part.level, 'device');
    assert.equal(r.devices.part.state.unmodeled, 0);
  });
}

/* ---------------- TM1650（Titan Micro V2.1）：48H 系统参数、68H..6EH 显存、4FH 读键码 ----------------
 * TM1650 1.1.0 includes avr/pgmspace.h unconditionally, so it only builds for AVR; ESP32-C3 is not run. */
for (const board of [BOARDS.uno]) {
  test(`${board.label}: arkhipenko TM1650 1.1.0 drives the tm1650 device; 4FH returns the datasheet key codes`, { skip: skip('tm1650') }, async () => {
    const key = (action, dig, ki) => [{ device: 'part', action, dig, ki }];
    const { r, lines } = await runSketch(board, 'tm1650', {
      lockedLibraries: ['TM1650@1.1.0'],
      devices: [{ id: 'part', type: 'tm1650', pins: board.i2c }],
      script: [
        { match: /ready1\r?\n/, send: key('press', 2, 5) },
        { match: /ready2\r?\n/, send: key('release', 2, 5) },
        { match: /ready3\r?\n/, send: key('press', 1, 1) },
      ],
    });
    assert.deepEqual(numbers(lines, 'k0'), [0x2e], 'initial key code 0010_1110B');
    assert.deepEqual(numbers(lines, 'k1'), [0x65], 'DIG2 + KI5 pressed: 0110_0101B');
    assert.deepEqual(numbers(lines, 'k2'), [0x25], 'released: P6 cleared');
    assert.deepEqual(numbers(lines, 'k3'), [0x25], 'display off: no keyboard scan, the code keeps its value');
    const s = r.devices.part.state;
    assert.equal(s.text, '12.34');
    assert.deepEqual(s.segments, [0x06, 0x5b | 0x80, 0x4f, 0x66]);
    assert.equal(s.on, false);
    assert.equal(s.brightness, 3);
    /* the library writes each control byte to 48H, 4AH, 4CH, 4EH; only 48H is a datasheet command: init (on) + setBrightness + displayOff */
    assert.equal(s.unmodeled, 3 * 3);
    assert.equal(r.devices.part.level, 'device');
  });
}
