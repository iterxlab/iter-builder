/**
 * [INPUT]: AVR engine with a minimal HEX and ESP port with a host-side clock.
 * [OUTPUT]: Analog-only AVR pins and per-chip ESP ADC injection boundaries.
 * [POS]: Offline behavior regression for ADC pin resolution and physical inputs.
 * [PROTOCOL]: Update test/AGENTS.md when coverage changes.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { runAvr } from '../../src/sim/engines/avr.mjs';
import { createEspPort } from '../../src/sim/esp/port.mjs';

async function checkAvr(variant, attach) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'iterb-adc-'));
  const hexFile = path.join(dir, 'loop.hex');
  await writeFile(hexFile, ':02000000FFCF30\n:00000001FF\n'); // rjmp . (no toolchain needed)
  try {
    return await runAvr({ hexFile, mcu: 'atmega328p', variant, fCpu: 16e6, durationMs: 1, attach });
  } finally {
    await unlink(hexFile);
    await rmdir(dir);
  }
}

test('AVR eight-input variant accepts A6 and A7 as analog-only pins', async () => {
  await checkAvr('eightanaloginputs', (port) => {
    const a6 = port.pinName('A6');
    const a7 = port.pinName('A7');
    port.analog(a6, 1);
    port.analog(a7, 3);
    assert.equal(port.analogs.get(a6), 1);
    assert.equal(port.analogs.get(a7), 3);
    assert.throws(() => port.drive(a7, 1), { code: 'SIM_PIN_NOT_DIGITAL' });
    assert.throws(() => port.onPin(a6, () => {}), { code: 'SIM_PIN_NOT_DIGITAL' });
    assert.throws(() => port.pinName('D21'), { code: 'SIM_PIN_UNKNOWN' });
  });
});

test('AVR standard variant still has six analog pins', async () => {
  await checkAvr('standard', (port) => {
    port.analog(port.pinName('A5'), 1);
    assert.throws(() => port.pinName('A7'), { code: 'SIM_PIN_UNKNOWN' });
  });
});

test('ESP ADC injection follows the resolved chip GPIO, not a board alias number', () => {
  const { port } = createEspPort({
    engine: 'esp-emu', chip: 'esp32c3', aliases: new Map([['D6', 21], ['A1', 2]]),
    hw: { nowUs: () => 0, input: () => {}, analog: () => {} },
    write: () => {}, onConsole: () => {},
  });
  port.analog(port.pinName('A1'), 1.2);
  assert.equal(port.analogs.get('GPIO2'), 1.2);
  // Physical ADC2 exists even when the SDK disables its default oneshot driver.
  port.analog(port.pinName('GPIO5'), 2);
  assert.throws(() => port.analog(port.pinName('D6'), 1), { code: 'SIM_PIN_NOT_ANALOG' });
  assert.throws(() => port.analog(port.pinName('GPIO10'), 1), { code: 'SIM_PIN_NOT_ANALOG' });
});

test('ESP ADC injection honors the physical channel boundaries of the supported chips', () => {
  const boundaries = [
    ['esp32', 'GPIO38', 'GPIO23'],
    ['esp32s3', 'GPIO20', 'GPIO21'],
    ['esp32c5', 'GPIO1', 'GPIO0'],
    ['esp32c6', 'GPIO0', 'GPIO7'],
    ['esp32h2', 'GPIO1', 'GPIO0'],
    ['esp32p4', 'GPIO54', 'GPIO55'],
  ];
  for (const [chip, input, nonInput] of boundaries) {
    const { port } = createEspPort({
      engine: 'test', chip, hw: { nowUs: () => 0, input: () => {}, analog: () => {} },
      write: () => {}, onConsole: () => {},
    });
    port.analog(port.pinName(input), 1.2);
    assert.throws(() => port.analog(port.pinName(nonInput), 1.2), { code: 'SIM_PIN_NOT_ANALOG' }, chip);
  }
});

test('firmware ADC requests distinguish a sample from unsupported or invalid reads', () => {
  const replies = [];
  const { port, hostlink } = createEspPort({
    engine: 'esp-emu', chip: 'esp32c3', hw: { nowUs: () => 0, input: () => {}, analog: () => {} },
    write: (bytes) => replies.push(Buffer.from(bytes).toString('ascii')), onConsole: () => {},
  });
  port.analog('GPIO2', 1.25);
  hostlink.feed('\x1eA02\n'); // valid sample: synchronous millivolt response
  hostlink.feed('\x1eA0a\n'); // the host also refuses an invalid pin request
  hostlink.feed('\x1eA0502\n\x1eA0502\n'); // fixed SDK rejected oneshot, no reply expected
  assert.deepEqual(replies, ['\x1ee2040000\n', '\x1e00000000\n']);
  assert.deepEqual(port.runWarnings().filter((warning) => warning.driver === 'adc').map((warning) => warning.message), [
    'SIM_PIN_NOT_ANALOG: GPIO10 has no physical ADC channel on esp32c3',
    'SIM_ADC_ONESHOT_UNSUPPORTED: GPIO5 ADC oneshot is disabled by this SDK',
  ]);
});
