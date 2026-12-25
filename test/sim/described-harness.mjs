/**
 * [INPUT]: 依赖 src/sim 的 McuPort、电路合同与世界装配；不需要固件、工具链与网络。
 * [OUTPUT]: 对外提供 world(devices) / one(type, extra)：手动时钟的外设世界，测试当 MCU 做 I2C 事务（write / read / readReg）与四线 SPI 事务（txn），
 *           advance(µs) 推进时钟，drive / level 操作引脚，send 注入刺激，state 读设备状态，events 收设备事件。
 * [POS]: test/sim 的描述文件离线夹具，scripts/descriptor-pipeline 第 4 步（单元测试）共用；没有用例（node --test 加载它没有副作用）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

/** I2C 接 SDA/SCL；SPI 接 S（SCK）、M（MOSI）、I（MISO）、C（片选，低有效）。 */
export async function world(devices) {
  let t = 0;
  const caps = ['gpio-out', 'gpio-in', 'timed-read', 'i2c', 'spi', 'edges'];
  const hw = { nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0 };
  const port = new McuPort({ engine: 'fake', caps, resolve: (n) => n, hw, buses: { i2c: 1, spi: 1, uart: 1 } });
  port.powered = true;
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices }), port, onEvent: (e) => events.push(e) });
  const bus = port.i2c[0];
  const spi = port.spiBus('S', 'M');
  const select = (on) => port.driver('C', on ? 0 : 1, null);
  select(false);
  const readN = (n) => Array.from({ length: n }, (_, i) => bus.read(i < n - 1));
  return {
    events,
    now: () => t,
    advance(us) { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; },
    state: (id = 'd') => w.report()[id].state,
    send(s) { w.send(s); w.pump(); },
    /* I2C：写事务（地址头 + 字节），返回是否全部应答 */
    write(addr, bytes) { bus.start(); const ack = bus.connect(addr, true); const acks = ack ? bytes.map((b) => bus.write(b)) : []; bus.stop(); return ack && acks.every(Boolean); },
    /* I2C：读事务，地址头 NACK 时 null */
    read(addr, n) { bus.start(); if (!bus.connect(addr, false)) { bus.stop(); return null; } const out = readN(n); bus.stop(); return out; },
    /* I2C：写指针（1 或多字节）+ 重复起始读 n 个字节 */
    readReg(addr, reg, n) {
      bus.start(); if (!bus.connect(addr, true)) { bus.stop(); return null; }
      for (const b of [reg].flat()) bus.write(b);
      bus.start(); if (!bus.connect(addr, false)) { bus.stop(); return null; }
      const out = readN(n); bus.stop(); return out;
    },
    /* 引脚：当 MCU 驱动、读此刻电平 */
    drive: (pin, level) => port.driver(pin, level, null),
    level: (pin) => port.level(pin),
    /* SPI：一次片选里的全部字节，返回 MISO（undefined = 没驱动） */
    txn(bytes, mode = 0) { select(true); const back = bytes.map((b) => spi.transfer(b, { mode, duplex: true })); select(false); return back; },
  };
}

export const one = (type, extra = {}) => world([{ id: 'd', type, pins: { sda: 'SDA', scl: 'SCL' }, ...extra }]);
export const oneSpi = (type, extra = {}) => world([{ id: 'd', type, pins: { mosi: 'M', sck: 'S', cs: 'C', miso: 'I' }, ...extra }]);

export const be16 = (v) => [(v >> 8) & 0xff, v & 0xff];
export const le16 = (v) => [v & 0xff, (v >> 8) & 0xff];
export const u16 = (v) => (v < 0 ? v + 65536 : v);
export const s16 = (v) => (v & 0x8000 ? v - 65536 : v);
