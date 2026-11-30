/**
 * [INPUT]: 依赖 src/sim 的 ESP 端口与行协议（o 帧）、电路合同、设备世界与 ds18b20 模型；手动时钟，不需要固件与工具链。
 * [OUTPUT]: ESP 上 1-Wire 逻辑时隙的离线回归：复位应答、上电暂存器 +85 °C 与 CRC、CONVERT T 期间读 0 完成读 1（固件时间）、
 *           MATCH ROM 按 ROM 分别读两只探头、按替身同一算法（Maxim AN187）搜索出两只探头的 ROM、没有模型的引脚回 [0, 0]。
 * [POS]: test/sim 的 ESP 1-Wire 接管证据，npm test 必跑；真实 OneWire/DallasTemperature 固件的证据在 firmware 级用例。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { createEspPort } from '../../src/sim/esp/port.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

/* 与 ds18b20 模型同一 CRC-8（X^8+X^5+X^4+1，LSB 先） */
function crc8(bytes) {
  let crc = 0;
  for (const byte of bytes) for (let i = 0; i < 8; i++) { const fb = (crc ^ (byte >> i)) & 1; crc >>= 1; if (fb) crc ^= 0x8c; }
  return crc;
}

async function bus(devices) {
  let t = 0; const replies = [];
  const hw = { nowUs: () => t, input: () => {}, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const { port, hostlink } = createEspPort({ engine: 'fake-esp', chip: 'esp32c3', hw, write: (b) => replies.push(Buffer.from(b).toString()), onConsole: () => {} });
  port.powered = true;
  const w = createWorld({ circuit: await loadCircuit({ devices }), port });
  const ask = (gpio, op, value = 0) => {
    hostlink.feed(`\x1eo${Buffer.from([gpio, op, value]).toString('hex')}\n`);
    return [...Buffer.from(replies.pop().slice(1).trim(), 'hex')];
  };
  const ow = {
    reset: () => ask(4, 0)[1],
    write: (byte) => ask(4, 2, byte),
    read: () => ask(4, 3)[1],
    slot: (bit) => ask(4, 1, bit)[1],
    select(rom) { ow.write(0x55); for (const b of rom) ow.write(b); },
    /* 与替身 __wrap__ZN7OneWire6searchEPhb 同一算法 */
    searchAll() {
      const found = []; let last = 0; let done = false; const rom = new Array(8).fill(0);
      while (!done) {
        if (!ow.reset()) break;
        ow.write(0xf0);
        let lastZero = 0;
        for (let bit = 1; bit <= 64; bit++) {
          const id = ow.slot(1); const cmp = ow.slot(1);
          if (id && cmp) return found;
          const mask = 1 << ((bit - 1) & 7); const i = (bit - 1) >> 3;
          let dir;
          if (id !== cmp) dir = id;
          else { dir = bit < last ? ((rom[i] & mask) ? 1 : 0) : (bit === last ? 1 : 0); if (!dir) lastZero = bit; }
          rom[i] = dir ? rom[i] | mask : rom[i] & ~mask;
          ow.slot(dir);
        }
        last = lastZero; if (!last) done = true;
        found.push([...rom]);
      }
      return found;
    },
  };
  return { port, w, ow, ask, advance: (us) => { t += us; port.fireDue(); } };
}

const probes = [{ id: 't', type: 'ds18b20', pins: { dq: 'GPIO4' }, count: 2, serial: 0x1234, temperature: 31.5 }];

test('reset answers presence and the power-up scratchpad reads +85 °C with a valid CRC', async () => {
  const b = await bus(probes);
  assert.equal(b.ow.reset(), 1);
  b.ow.write(0xcc); b.ow.write(0xbe);
  const pad = Array.from({ length: 9 }, () => b.ow.read());
  assert.equal(((pad[1] << 8) | pad[0]) / 16, 85, 'power-up temperature register');
  assert.equal(pad[8], crc8(pad.slice(0, 8)));
});

test('CONVERT T reads busy (0) until the 12-bit conversion time passes in firmware time', async () => {
  const b = await bus(probes);
  b.ow.reset(); b.ow.write(0xcc); b.ow.write(0x44);
  assert.equal(b.ow.slot(1), 0, 'converting');
  b.advance(749_000);
  assert.equal(b.ow.slot(1), 0, 'still converting before 750 ms');
  b.advance(2_000);
  assert.equal(b.ow.slot(1), 1, 'done');
});

test('search finds both probes and MATCH ROM reads each probe on its own', async () => {
  const b = await bus(probes);
  const roms = b.ow.searchAll();
  assert.equal(roms.length, 2);
  for (const rom of roms) { assert.equal(rom[0], 0x28); assert.equal(rom[7], crc8(rom.slice(0, 7))); }
  assert.notDeepEqual(roms[0], roms[1]);
  b.w.send({ device: 't', action: 'set', sensor: 1, temperature: 40 }); b.w.pump();
  b.ow.reset(); b.ow.write(0xcc); b.ow.write(0x44); b.advance(760_000);
  const celsius = (rom) => { b.ow.reset(); b.ow.select(rom); b.ow.write(0xbe); const lo = b.ow.read(); const hi = b.ow.read(); return (((hi << 8) | lo) << 16 >> 16) / 16; };
  const byIndex = b.w.report().t.state.sensors.map((s) => s.rom);
  const hexOf = (rom) => rom.map((x) => x.toString(16).padStart(2, '0')).join('');
  for (const rom of roms) assert.equal(celsius(rom), byIndex.indexOf(hexOf(rom)) === 1 ? 40 : 31.5);
});

test('a pin without a 1-Wire model answers "no model" so the shim keeps the real library', async () => {
  const b = await bus(probes);
  assert.deepEqual(b.ask(5, 0), [0, 0]);
});
