/**
 * [INPUT]: McuPort with a fake engine, createWorld/loadCircuit, the esp I2sHub, the wm8960 device.
 * [OUTPUT]: WM8960 (Wolfson Production Data, August 2013, Rev 4.2) facts without firmware: write-only 2-wire interface (read header NACK,
 *           a third byte NACK, a lone byte has no effect), register-map reset values and R15 reset, volume-update latching, the dB formulas
 *           of the register descriptions, the clocking tree (Table 39, PLL equations and Table 45), reserved registers / field values as
 *           unmodeled, and DACDAT capture from the firmware-shim hub and from I2S pin edges.
 * [POS]: Unit regression for src/sim/devices/audio/wm8960.mjs; expected values are computed from the datasheet, not read back from the model.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { I2sHub } from '../../src/sim/esp/i2s-hub.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const ALL_CAPS = ['gpio-out', 'gpio-in', 'edges', 'timed-read', 'pulses', 'adc', 'i2c', 'spi', 'i2s', 'uart', 'wifi', 'ble'];

async function world(device, hub = null) {
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0 };
  const port = new McuPort({ engine: 'fake', caps: ALL_CAPS, resolve: (n) => n, hw, buses: { i2c: 1, spi: 1, uart: 1 } });
  port.powered = true;
  if (hub) port.i2sHub = () => hub;
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'c', type: 'wm8960', pins: { sda: 'A4', scl: 'A5' }, ...device }] }), port, onEvent: (e) => events.push(e) });
  const bus = port.i2c[0];
  /* 控制字：B15..B9 寄存器地址，B8..B0 数据 */
  const reg = (r, v) => { bus.start(); assert.ok(bus.connect(0x1a, true)); const a = bus.write((r << 1) | (v >> 8)); const b = bus.write(v & 0xff); bus.stop(); return [a, b]; };
  return {
    port, events, bus, reg, setNow: (v) => { t = v; }, now: () => t,
    state: () => w.report().c.state, unmodeled: () => events.filter((e) => e.kind === 'unmodeled').map((e) => e.data),
  };
}

test('wm8960: 0x1A write-only control port; a read header, a third byte and a lone byte are refused', async () => {
  const b = await world();
  b.bus.start(); assert.equal(b.bus.connect(0x1a, false), false, 'R/W = 1: back to idle, no ACK'); b.bus.stop();
  assert.equal(b.bus.connect(0x34, true), false, '0x34 is the 8-bit form of 0011010, not a 7-bit address');
  b.bus.start(); b.bus.connect(0x1a, true);
  assert.equal(b.bus.write(0x02 << 1), true); assert.equal(b.bus.write(0x7f), true); assert.equal(b.bus.write(0x55), false, 'idle after one control word');
  b.bus.stop();
  b.bus.start(); b.bus.connect(0x1a, true); b.bus.write(0x05 << 1); b.bus.stop();
  const s = b.state();
  assert.deepEqual([s.readAttempts, s.ignored, s.writes], [1, 2, 1]);
  assert.equal(s.registers[0x02], 0x07f);
  assert.equal(s.registers[0x05], 0x008, 'a lone first byte writes nothing');
});

test('wm8960: register-map reset values decode per the register descriptions; R15 resets everything', async () => {
  const b = await world();
  let s = b.state();
  // R0 0_1001_0111: LINMUTE 1, LINVOL 010111 = 23 → -17.25 + 0.75 × 23 = 0 dB.
  assert.deepEqual(s.volume.inputPga, { left: 0, right: 0 });
  assert.deepEqual(s.volume.inputMute, { left: true, right: true });
  // LOUT1VOL 0000000 ≤ 0101111 → analogue mute; LDACVOL 1111 1111 = 0 dB; LADCVOL 1100 0011 = 195 → 0 dB.
  assert.deepEqual(s.volume.headphone, { left: null, right: null });
  assert.deepEqual(s.volume.dac, { left: 0, right: 0 });
  assert.deepEqual(s.volume.adc, { left: 0, right: 0 });
  assert.equal(s.volume.dacSoftMute, true, 'R5 DACMU default 1');
  // R7 0_0000_1010: WL 10 = 24 bits, FORMAT 10 = I2S, slave.
  assert.deepEqual([s.interface.format, s.interface.wordLength, s.interface.master], ['i2s', 24, false]);
  assert.equal(s.power.vref, false);
  assert.equal(s.routing.leftInput.n1, true, 'R32 LMN1 default 1');
  assert.equal(s.routing.leftOutputMixer.input3Db, -15, 'LI2LOVOL 101 → -15 dB');
  assert.deepEqual([s.clocking.mclkHz, s.clocking.sysclkHz, s.clocking.dacRateHz], [null, null, null], 'no MCLK given: no invented rates');
  assert.equal(s.clocking.pll.n, 8); assert.equal(s.clocking.pll.k, 0x3126e9);
  b.reg(0x19, 0x0c0); b.reg(0x07, 0x002);
  b.reg(0x0f, 0x000);
  s = b.state();
  assert.equal(s.registers[0x19], 0); assert.equal(s.registers[0x07], 0x00a);
});

test('wm8960: volume update bits latch both channels; dB per the register descriptions', async () => {
  const b = await world();
  b.reg(0x02, 0x07f);
  assert.deepEqual(b.state().volume.headphone, { left: null, right: null }, 'OUT1VU = 0: stored, not applied');
  b.reg(0x03, 0x100 | 0x30);
  // 1111111 = +6 dB; 0110000 = -73 dB.
  assert.deepEqual(b.state().volume.headphone, { left: 6, right: -73 });
  // LDACVOL 195 → -127 dB + 0.5 × 194 = -30 dB (what SparkFun setDacLeftDigitalVolumeDB(0) writes); 1 → -127 dB.
  b.reg(0x0a, 0x0c3); b.reg(0x0b, 0x100 | 0x01);
  assert.deepEqual(b.state().volume.dac, { left: -30, right: -127 });
  // LINMUTE cleared and LINVOL 111111 = +30 dB only when IPVU is written.
  b.reg(0x00, 0x03f);
  assert.deepEqual(b.state().volume.inputMute, { left: true, right: true });
  b.reg(0x01, 0x100 | 0x000);
  assert.deepEqual(b.state().volume.inputPga, { left: 30, right: -17.25 });
  assert.deepEqual(b.state().volume.inputMute, { left: false, right: false });
  // SPKLVOL 0101111 → mute; ADC 0000 0001 → -97 dB, 1111 1111 → +30 dB.
  b.reg(0x28, 0x100 | 0x2f); b.reg(0x15, 0x001); b.reg(0x16, 0x1ff);
  assert.deepEqual(b.state().volume.speaker, { left: null, right: null });
  assert.deepEqual(b.state().volume.adc, { left: -97, right: 30 });
  // R43 LIN3BOOST 001 = -12 dB, LIN2BOOST 111 = +6 dB; R32 LMICBOOST 11 = +29 dB; R51 DCGAIN 101 = +5.1 dB.
  b.reg(0x2b, (1 << 4) | (7 << 1)); b.reg(0x20, 0x100 | (3 << 4) | 0x08); b.reg(0x33, 0x080 | (5 << 3));
  const s = b.state();
  assert.deepEqual([s.routing.leftInput.input3BoostDb, s.routing.leftInput.input2BoostDb, s.routing.leftInput.micBoostDb, s.routing.leftInput.pgaToBoost], [-12, 6, 29, true]);
  assert.equal(s.volume.speakerBoost.dcDb, 5.1);
});

test('wm8960: clocking tree per Table 39 and the PLL equations (Table 45: 24 MHz → 11.2896 MHz → 44.1 kHz)', async () => {
  const b = await world({ mclkHz: 24e6 });
  // PLLPRESCALE /2, SDM fractional, N = 7, K = 86C226h; CLKSEL PLL, SYSCLKDIV /2; PLL_EN.
  b.reg(0x34, 0x020 | 0x010 | 7); b.reg(0x35, 0x86); b.reg(0x36, 0xc2); b.reg(0x37, 0x26);
  b.reg(0x04, (2 << 1) | 1);
  assert.equal(b.state().clocking.sysclkHz, null, 'PLL selected but powered down');
  b.reg(0x1a, 0x001);
  let c = b.state().clocking;
  const sysclk = (24e6 / 2) * (7 + 0x86c226 / 2 ** 24) / 4 / 2;
  assert.ok(Math.abs(c.sysclkHz - 11.2896e6) < 1, `${c.sysclkHz}`);
  assert.ok(Math.abs(c.sysclkHz - sysclk) < 0.001);
  assert.ok(Math.abs(c.dacRateHz - 44100) < 0.01, `${c.dacRateHz}`);
  // DCLKDIV default 111 = /16 → 705.6 kHz (the "Class D clocks running at 705.6kHz" example).
  assert.ok(Math.abs(c.classDHz - 705600) < 0.1);
  assert.equal(c.bclkHz, null, 'slave mode: BCLK comes from the host');
  // Integer mode ignores K: 12 MHz × 7 / 4 / 2 = 10.5 MHz.
  b.reg(0x34, 0x010 | 7);
  assert.equal(b.state().clocking.sysclkHz, 10.5e6);
  // MCLK direct, DACDIV 110 = 6 → 12.288 MHz / (6 × 256) = 8 kHz (Table 40); master BCLKDIV 0100 = /4.
  const d = await world({ mclkHz: 12.288e6 });
  d.reg(0x04, (6 << 3) | (4 << 6)); d.reg(0x07, 0x00a | 0x040); d.reg(0x08, 0x1c0 | 4);
  c = d.state().clocking;
  assert.deepEqual([c.source, c.sysclkHz, c.dacRateHz, c.adcRateHz, c.bclkHz], ['mclk', 12.288e6, 8000, 12000, 3.072e6]);
  d.reg(0x19, 0x001);
  assert.equal(d.state().clocking.sysclkHz, null, 'DIGENB = 1 stops the master clock');
});

test('wm8960: reserved registers, addresses past R55, reserved field values and PLLN out of range are unmodeled', async () => {
  const b = await world({ mclkHz: 12.288e6 });
  b.reg(0x0c, 0x001); b.reg(0x38, 0x001); b.reg(0x04, 7 << 3); b.reg(0x34, 0x004);
  const s = b.state();
  assert.equal(s.unmodeled, 4);
  assert.deepEqual(b.unmodeled().map((u) => u.register), [0x0c, 0x38, 0x04, 0x34]);
  assert.equal(s.registers[0x0c], 0, 'reserved register not changed');
  assert.equal(s.clocking.dacRateHz, null, 'DACDIV 111 is reserved');
});

const enablePlayback = (b) => { b.reg(0x19, 0x0c0); b.reg(0x1a, 0x180); b.reg(0x05, 0x000); };

test('wm8960: DACDAT from the firmware hub counts only while a DAC path can play; DLRSWAP and mono', async () => {
  const hub = new I2sHub();
  const b = await world({ pins: { sda: 'A4', scl: 'A5', bclk: 'G4', ws: 'G5', din: 'G6' } }, hub);
  const send = (samples, channels = 2) => {
    hub.configure({ rate: 44100, bits: 16, channels });
    const buf = Buffer.alloc(samples.length * 2); samples.forEach((v, i) => buf.writeInt16LE(v, i * 2)); hub.write(buf);
  };
  send([1000, -2000]);
  let a = b.state().audio;
  assert.deepEqual([a.received, a.left.samples, a.signal, a.rateHz], [2, 0, false, 44100], 'powered down and soft-muted: nothing plays');
  enablePlayback(b);
  send([1000, -2000, 3000, 4000]);
  a = b.state().audio;
  assert.deepEqual([a.left, a.right, a.signal], [{ samples: 2, peak: 3000 }, { samples: 2, peak: 4000 }, true]);
  b.reg(0x07, 0x00a | 0x020);
  send([-5000, 100]);
  a = b.state().audio;
  assert.deepEqual([a.left.peak, a.right.peak], [3000, 5000], 'DLRSWAP: the left slot goes to the right DAC');
  b.reg(0x07, 0x00a); b.reg(0x1a, 0x100);
  send([7000], 1);
  a = b.state().audio;
  assert.deepEqual([a.left.peak, a.right.samples], [7000, 3], 'mono feeds both; DACR off counts nothing on the right');
  b.reg(0x07, 0x00a | 0x040);
  send([9000, 9000]); send([9000, 9000]);
  a = b.state().audio;
  assert.equal(a.left.peak, 7000);
  assert.equal(b.state().unmodeled, 1, 'master mode capture reported once');
});

test('wm8960: DACDAT decoded from I2S pin edges at the programmed word length', async () => {
  const b = await world({ pins: { sda: 'A4', scl: 'A5', bclk: 'C', ws: 'W', din: 'D' } });
  enablePlayback(b);
  b.reg(0x07, 0x002); // WL 00 = 16 bits, I2S.
  let us = 0;
  /* Philips I2S: WS changes one BCLK before the MSB; data changes on the falling edge, sampled on the rising edge; 16 BCLK per slot. */
  const frame = (left, right) => {
    for (const [ws, word] of [[0, left], [1, right]]) {
      for (let i = 0; i < 16; i++) {
        b.port.driver('C', 0, null);
        b.port.driver('W', i === 15 ? 1 - ws : ws, null);
        b.port.driver('D', (word >> (15 - i)) & 1, null);
        us += 1; b.setNow(us);
        b.port.driver('C', 1, null);
        us += 1; b.setNow(us);
      }
    }
  };
  b.port.driver('W', 1, null);
  for (const [l, r] of [[0x1234, 0x0100], [0x2000, 0x7fff], [0x0001, 0x0002]]) frame(l, r);
  const a = b.state().audio;
  assert.equal(a.left.peak, 0x2000);
  assert.equal(a.right.peak, 0x7fff);
  assert.ok(a.rateHz > 0);
});
