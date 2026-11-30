/**
 * [INPUT]: McuPort with a fake engine, createWorld/loadCircuit, the ad9833 device.
 * [OUTPUT]: AD9833 (Data Sheet Rev. G) facts without firmware: the Table 9 / 10 / 11 write sequences, FREQ/PHASE selection,
 *           f = fMCLK / 2^28 x FREQREG and 2pi / 4096 x PHASEREG, Table 15 outputs, RESET / SLEEP1 / SLEEP12, unknown power-up contents,
 *           and the unmodeled cases (reserved bits, reserved output, split B28 pair, FSYNC mid-word, SPI mode other than 2).
 * [POS]: Unit regression for src/sim/devices/output/ad9833.mjs; expected values are computed here from the datasheet.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function world(extra = {}) {
  const hw = { nowUs: () => 0, input: () => {}, adcPin: () => false, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, spiIndex: () => 0 };
  const port = new McuPort({ engine: 'fake', caps: ['gpio-out', 'gpio-in', 'spi'], resolve: (n) => n, hw, buses: { spi: 1 } });
  port.powered = true;
  port.driver('F', 1, null);
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'g', type: 'ad9833', pins: { mosi: 'M', sck: 'K', cs: 'F' }, mclkHz: 25e6, ...extra }] }), port, onEvent: (e) => events.push(e) });
  const bus = port.spiBus('K');
  /* 一次 FSYNC 低期间连续送若干 16 位字，MSB 在前 */
  const send = (words, mode = 2) => {
    port.driver('F', 0, null);
    for (const word of words) { bus.transfer(word >> 8, { mode }); bus.transfer(word & 0xff, { mode }); }
    port.driver('F', 1, null);
  };
  const reasons = () => events.filter((e) => e.kind === 'unmodeled').map((e) => e.data.reason);
  return { port, bus, send, reasons, state: () => w.report().g.state };
}

test('ad9833: register contents are unknown until written (Powering Up)', async () => {
  const b = await world();
  const s = b.state();
  assert.deepEqual([s.control, s.waveform, s.status, s.outputHz, s.freq, s.phase], [null, null, null, null, [null, null], [null, null]]);
});

test('ad9833: Table 9 writes 0xFFFC000 to FREQ0 in two B28 words; output f = 25 MHz / 2^28 x FREQREG', async () => {
  const b = await world();
  b.send([0x2100, 0x4000, 0x7fff]);
  assert.equal(b.state().freq[0], 0xfffc000);
  assert.equal(b.state().status, 'reset');
  assert.equal(b.state().outputHz, 0);
  b.send([0xc000, 0x2000]); // PHASE0 = 0, out of reset, sine
  const s = b.state();
  assert.deepEqual([s.waveform, s.status, s.phaseDeg], ['sine', 'running', 0]);
  assert.equal(s.outputHz, (25e6 * 0xfffc000) / 2 ** 28);
});

test('ad9833: Tables 10 and 11 alter 14-bit halves with B28 = 0 and HLB', async () => {
  const b = await world();
  b.send([0x2000, 0x8000, 0x8000]); // FREQ1 = 0 via B28
  b.send([0x0000, 0xbfff]);          // Table 10: FREQ1 LSBs = 0x3FFF
  assert.equal(b.state().freq[1], 0x3fff);
  b.send([0x2000, 0x4000, 0x4000]); // FREQ0 = 0
  b.send([0x1000, 0x40ff]);          // Table 11: FREQ0 MSBs = 0x00FF
  assert.equal(b.state().freq[0], 0xff << 14);
});

test('ad9833: FSELECT/PSELECT, phase 2pi/4096, Table 15 outputs and the sleep bits', async () => {
  const b = await world();
  // 1 kHz word for 25 MHz: round(1000 * 2^28 / 25e6) = 10737 = 0x29F1 → LSB 0x29F1, MSB 0.
  b.send([0x2000, 0x8000 | 0x29f1, 0x8000, 0xe000 | 1024]);
  b.send([0x2000 | 0x0800 | 0x0400]); // FSELECT 1, PSELECT 1
  let s = b.state();
  assert.equal(s.outputHz, (25e6 * 10737) / 2 ** 28);
  assert.equal(s.phaseDeg, 90);
  b.send([0x2000 | 0x0800 | 0x0002]); // triangle
  assert.equal(b.state().waveform, 'triangle');
  b.send([0x2000 | 0x0800 | 0x0020 | 0x0008]); // OPBITEN + DIV2: DAC MSB
  s = b.state();
  assert.deepEqual([s.waveform, s.outputHz], ['square', (25e6 * 10737) / 2 ** 28]);
  b.send([0x2000 | 0x0800 | 0x0020 | 0x0040]); // MSB/2, SLEEP12 does not stop the MSB output
  s = b.state();
  assert.deepEqual([s.waveform, s.status, s.outputHz], ['square-half', 'running', (25e6 * 10737) / 2 ** 29]);
  b.send([0x2000 | 0x0800 | 0x0040]); // sine with the DAC powered down
  assert.deepEqual([b.state().status, b.state().outputHz], ['dac-off', 0]);
  b.send([0x2000 | 0x0800 | 0x0080]); // SLEEP1: internal clock off
  assert.deepEqual([b.state().status, b.state().outputHz, b.state().frequencyHz], ['held', 0, (25e6 * 10737) / 2 ** 28]);
  assert.deepEqual(b.reasons(), []);
});

test('ad9833: reserved bits and output, split B28 pairs, FSYNC mid-word and SPI mode are unmodeled', async () => {
  const b = await world();
  b.send([0x2000 | 0x0001]);
  b.send([0x2000 | 0x0020 | 0x0002]);
  b.send([0x2000, 0x4001, 0x8002, 0x8000]);
  assert.deepEqual(b.state().freq, [null, 2], 'the split pair loaded nothing into FREQ0; the FREQ1 word started a new pair');
  b.send([0x2000, 0x4001, 0xc000, 0x4002, 0x4000]);
  assert.equal(b.state().freq[0], 2, 'the phase word dropped the first half');
  b.port.driver('F', 0, null); b.bus.transfer(0x20, { mode: 2 }); b.port.driver('F', 1, null);
  b.send([0x2000], 0);
  assert.equal(b.reasons().length, 6);
  assert.equal(b.state().unmodeled, 6);
  assert.equal(b.state().waveform, 'sine');
});
