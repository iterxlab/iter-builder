/**
 * [INPUT]: 依赖 src/sim/world/i2c-pins 的 watchI2cPins 与 world/bus 的 I2cBus；手写的开漏引脚模型，不需要固件。
 * [OUTPUT]: 引脚级 I2C 离线回归：按 arduino-pico _probe 的波形（起始、7 位地址 + 写位、第 9 个时钟读应答、停止）探测，
 *           有设备的地址在应答位读到 SDA 低、没设备的地址读到高，设备应答后放开 SDA；写字节逐个交给设备并应答。
 * [POS]: test/sim 的引脚级 I2C 语义，npm test 必跑；真实固件的证据在 firmware.test.mjs 的 Pico I2C 扫描。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { I2cBus } from '../../src/sim/world/bus.mjs';
import { watchI2cPins } from '../../src/sim/world/i2c-pins.mjs';

/* 开漏线：MCU 拉低（out 0）或释放（null），设备 drive 0/null，上拉为 1 */
function openDrainPort() {
  const pins = new Map();
  const rec = (pin) => { if (!pins.has(pin)) pins.set(pin, { out: null, ext: null, level: 1, listeners: [] }); return pins.get(pin); };
  const settle = (pin) => { const r = rec(pin); const level = r.out ?? r.ext ?? 1; if (level === r.level) return; r.level = level; for (const fn of r.listeners) fn(level); };
  return {
    level: (pin) => rec(pin).level,
    onPin: (pin, fn) => rec(pin).listeners.push(fn),
    drive: (pin, level) => { rec(pin).ext = level; settle(pin); },
    mcu: (pin, level) => { rec(pin).out = level === 0 ? 0 : null; settle(pin); },
  };
}

/* arduino-pico _probe 的顺序：起始 → 8 位（地址 + 写位）→ 第 9 个时钟读 SDA → 停止 */
function probe(port, address, bytes = []) {
  const sda = (v) => port.mcu('SDA', v); const scl = (v) => port.mcu('SCL', v);
  const clockByte = (byte) => {
    for (let i = 7; i >= 0; i--) { sda((byte >> i) & 1); scl(1); scl(0); }
    sda(1); scl(1); const ack = port.level('SDA') === 0; scl(0); return ack;
  };
  sda(1); scl(1); sda(0); scl(0);
  const acks = [clockByte(address << 1), ...bytes.map(clockByte)];
  sda(0); scl(1); sda(1);
  return acks;
}

test('pin-level I2C: a zero-length probe is acknowledged only by an attached address, and SDA is released after the ACK clock', () => {
  const port = openDrainPort(); const bus = new I2cBus(); const seen = [];
  bus.attach(0x3c, { begin: (write) => seen.push(['begin', write]), write: (b) => { seen.push(['write', b]); return true; }, end: () => seen.push(['end']) });
  watchI2cPins(port, 'SDA', 'SCL', bus);
  assert.deepEqual(probe(port, 0x3c), [true]);
  assert.equal(port.level('SDA'), 1, 'line idle high after STOP');
  assert.deepEqual(probe(port, 0x3d), [false]);
  assert.deepEqual(probe(port, 0x3c, [0x00, 0xaf]), [true, true, true]);
  assert.deepEqual(seen, [['begin', true], ['end'], ['begin', true], ['write', 0x00], ['write', 0xaf], ['end']]);
});
