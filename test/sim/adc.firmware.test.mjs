/**
 * [INPUT]: Pinned AVR and ESP Arduino cores, ADC firmware fixtures and real simulator engines.
 * [OUTPUT]: End-to-end ADC6/7 routing and Arduino read results for physical inputs,
 *           invalid GPIO, the default C3 SDK, and the classic ESP32 SDK software lock.
 * [POS]: ITERB_E2E opt-in firmware proof; no physical board or radio is required.
 * [PROTOCOL]: Update test/AGENTS.md when coverage changes.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createContext, simulate } from '../../src/index.mjs';
import { adcReadingOk, adcSpecText } from './esp-adc-spec.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const enabled = process.env.ITERB_E2E === '1';
const sketch = (name) => path.join(HERE, 'sketches', name);
const input = (id, pin, volts) => ({ id, type: 'analog', pins: { pin }, volts });

/* Nano 旧引导程序（cpu=atmega328old）与 Pro 16 MHz 328 只改上传波特率 / 引导程序：同为 atmega328p + eightanaloginputs（engines/avr/profiles.mjs），
 * 构建与仿真路径与这一块相同，只留一块 */
for (const fqbn of ['arduino:avr:nano:cpu=atmega328']) {
  test(`${fqbn}: ADC6 and ADC7 each read their wired voltage and A7 follows the change`, { skip: !enabled }, async () => {
    const ctx = await createContext({ quiet: true });
    const result = await simulate(ctx, {
      sketch: sketch('e6_avr_adc'), fqbn, platformVersion: '1.8.8', duration: '180ms',
      circuit: {
        devices: [input('a6', 'A6', 1), input('a7', 'A7', 3)],
        stimuli: [{ at: '75ms', device: 'a7', action: 'set', volts: 2 }],
      },
    });
    const values = [...result.serial.matchAll(/adc6=(\d+) adc7=(\d+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
    assert.ok(values.some(([a6, a7]) => a6 >= 202 && a6 <= 207 && a7 >= 611 && a7 <= 616), result.serial);
    assert.ok(values.some(([a6, a7]) => a6 >= 202 && a6 <= 207 && a7 >= 407 && a7 <= 412), result.serial);
  });
}

// The installed 3.3.12 classic and S3 SDKs use the same IDF b774170ff46 and
// byte-identical esp32-hal-adc.c as 3.3.11. C3 exercises the desktop pin directly.
async function espRun(fqbn, adc1, adc2, duration, platformVersion) {
  const ctx = await createContext({ quiet: true });
  return simulate(ctx, {
    sketch: sketch('e6_esp_adc'), fqbn, platformVersion, duration, until: 'adc-e6-done',
    circuit: { devices: [input('primary', `GPIO${adc1}`, 1.25), input('secondary', `GPIO${adc2}`, 2.1)] },
  });
}

/* One e6 stage line: "<stage> adc1=<raw>/<mV> adc2=<raw>/<mV> invalid=<raw>" */
const stage = (serial, name) => {
  const m = new RegExp(`^${name} adc1=(\\d+)/(\\d+) adc2=(\\d+)/(\\d+) invalid=(\\d+)\\r?$`, 'm').exec(serial);
  assert.ok(m, `${name} line in ${serial.slice(-2000)}`);
  const [raw1, mv1, raw2, mv2, invalid] = m.slice(1).map(Number);
  return { raw1, mv1, raw2, mv2, invalid };
};

test('ESP32-C3 fixed SDK rejects ADC2 oneshot both before and after Wi-Fi starts', { skip: !enabled }, async () => {
  const result = await espRun('esp32:esp32:esp32c3', 2, 5, '4s', '3.3.11');
  assert.match(result.serial, /adc2-unit=ESP_ERR_INVALID_ARG/);
  assert.match(result.serial, /wifi-mode=1 start=1/);
  for (const name of ['idle', 'wifi']) {
    const r = stage(result.serial, name);
    // ADC1 reads the 1.25 V held on the pad within the datasheet's calibrated error; ADC2 and the non-ADC pin read 0, as the fixed SDK returns on silicon.
    assert.ok(adcReadingOk('esp32c3', 1250, r.mv1), `${name}: ${r.mv1} mV, want ${adcSpecText('esp32c3', 1250)}`);
    assert.ok(r.raw1 > 0, `${name}: raw ${r.raw1}`);
    assert.deepEqual([r.raw2, r.mv2, r.invalid], [0, 0, 0], name);
  }
  // Judged statically when the voltage reaches the pad: the fixed SDK cannot sample C3 ADC2.
  assert.ok(result.warnings?.some((w) => w.message.startsWith('SIM_ADC_ONESHOT_UNSUPPORTED: GPIO5')));
  assert.deepEqual(result.boot.restarts, []);
});

test('ESP32-C3 firmware: a change on ADC1 starts a 300 ms high-trigger vibration pulse and later PWM', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, {
    sketch: sketch('c3_adc_vibration'), fqbn: 'esp32:esp32:esp32c3', platformVersion: '3.3.11', duration: '1400ms',
    circuit: {
      devices: [input('soil', 'GPIO4', 0.5), { id: 'vibration', type: 'switch-actuator', kind: 'vibration', activeLevel: 'high', pins: { pin: 'GPIO3' } }],
      stimuli: [{ at: '150ms', device: 'soil', action: 'set', volts: 2 }],
      expect: [
        { device: 'vibration', at: 100, path: 'on', equals: false },
        { device: 'vibration', at: 260, path: 'on', equals: true },
        { device: 'vibration', at: 550, path: 'on', equals: false },
        { device: 'vibration', at: 550, path: 'lastOnMs', min: 298, max: 302 },
        { pin: 'GPIO3', at: 1300, path: 'dutyPct', min: 24, max: 26 },
      ],
    },
  });
  assert.ok(r.checks.every((check) => check.ok === true), JSON.stringify(r.checks));
});

test('classic ESP32 ADC2 reacts to the real SDK Wi-Fi lock and recovers after release', { skip: !enabled }, async () => {
  const result = await espRun('esp32:esp32:esp32', 32, 25, '25s', '3.3.12');
  assert.match(result.serial, /idle adc1=[1-9]\d*\/1250 adc2=[1-9]\d*\/2100 invalid=0\n/);
  assert.match(result.serial, /lock=ESP_OK/);
  assert.match(result.serial, /busy adc1=[1-9]\d*\/1250 adc2=0\/0 invalid=0\n/);
  assert.match(result.serial, /unlock=ESP_OK/);
  assert.match(result.serial, /released adc1=[1-9]\d*\/1250 adc2=[1-9]\d*\/2100 invalid=0\n/);
  assert.ok(result.warnings?.some((w) => w.message.startsWith('SIM_ADC2_BUSY: GPIO25')));
});

test('ESP32-S3 ADC2 is not disabled just because Wi-Fi starts', { skip: !enabled }, async () => {
  const result = await espRun('esp32:esp32:esp32s3', 3, 15, '4s', '3.3.12');
  assert.match(result.serial, /wifi-mode=1 start=1/);
  for (const name of ['idle', 'wifi']) {
    const r = stage(result.serial, name);
    assert.ok(adcReadingOk('esp32s3', 1250, r.mv1), `${name} ADC1: ${r.mv1} mV, want ${adcSpecText('esp32s3', 1250)}`);
    assert.ok(adcReadingOk('esp32s3', 2100, r.mv2), `${name} ADC2: ${r.mv2} mV, want ${adcSpecText('esp32s3', 2100)}`);
    assert.ok(r.raw1 > 0 && r.raw2 > r.raw1, `${name}: raw ${r.raw1} / ${r.raw2}`);
    assert.equal(r.invalid, 0, name);
  }
  assert.ok(result.warnings?.some((w) => w.message.startsWith('SIM_ADC2_ARBITRATION_UNMODELED: GPIO15')));
});

/* esp-emu: the voltage sits on the pad (sim/esp/pad-analog), so the IDF oneshot driver and Arduino analogRead read the same value and follow a change.
 * Expected readings are the input voltage within the chip datasheet's calibrated error at 12 dB (esp-adc-spec.mjs), not values copied from a run;
 * both drivers configure the same channel the same way (12-bit, 12 dB), so at one voltage they must return the same raw count. */
const PAD = { esp32c3: 'GPIO2', esp32s3: 'GPIO4' };
const HIGH_MV = 1500; const LOW_MV = 600;
const padCircuit = (pin) => ({
  devices: [input('a', pin, HIGH_MV / 1000)],
  stimuli: [{ at: '150ms', device: 'a', action: 'set', volts: LOW_MV / 1000 }, { at: '450ms', device: 'a', action: 'set', volts: HIGH_MV / 1000 }],
});
const readings = (serial, driver) => [...serial.matchAll(new RegExp(`${driver} t=(\\d+)(?: err=0)? raw=(\\d+) mv=(\\d+)`, 'g'))].map((m) => m.slice(1).map(Number));
for (const [chip, pin] of Object.entries(PAD)) {
  test(`${chip}: adc_oneshot_read and analogRead read the voltage held on the pad and follow its changes`, { skip: !enabled }, async () => {
    const ctx = await createContext({ quiet: true });
    const r = await simulate(ctx, { sketch: sketch('esp_adc_pad'), fqbn: `esp32:esp32:${chip}`, platformVersion: '3.3.11', duration: '700ms', until: 'adc-pad-done', circuit: padCircuit(pin) });
    assert.match(r.serial, /io=ESP_OK\nunit=ESP_OK\nchan=ESP_OK\ncali=ESP_OK/);
    const idf = readings(r.serial, 'idf'); const arduino = readings(r.serial, 'arduino');
    assert.ok(idf.length >= 6 && arduino.length >= 6, r.serial);
    // A read in the 40 ms around a change can land on either side; the rest must match the voltage applied at that time.
    const applied = (t) => (t < 150 || t >= 450 ? HIGH_MV : LOW_MV);
    const settled = (rows) => rows.filter(([t]) => Math.abs(t - 150) > 40 && Math.abs(t - 450) > 40);
    for (const [t, , mv] of settled([...idf, ...arduino])) assert.ok(adcReadingOk(chip, applied(t), mv), `t=${t}: ${mv} mV, want ${adcSpecText(chip, applied(t))}`);
    // The two drivers agree count for count at each voltage, and both see the voltage go down and back up.
    const rawAt = (rows, mv) => new Set(settled(rows).filter(([t]) => applied(t) === mv).map(([, raw]) => raw));
    for (const mv of [HIGH_MV, LOW_MV]) {
      const a = rawAt(idf, mv); const b = rawAt(arduino, mv);
      assert.equal(a.size, 1, `IDF raw at ${mv} mV: ${[...a]}`);
      assert.deepEqual([...b], [...a], `analogRead raw at ${mv} mV`);
    }
    assert.ok([...rawAt(idf, HIGH_MV)][0] > [...rawAt(idf, LOW_MV)][0]);
    assert.deepEqual(r.warnings?.filter((w) => w.driver === 'adc' || w.driver === 'adc-idf') ?? [], []);
  });
}

test('esp32s3: the IDF continuous ADC (DMA) samples the voltage held on the pad', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, { sketch: sketch('esp_adc_continuous'), fqbn: 'esp32:esp32:esp32s3', platformVersion: '3.3.11', duration: '400ms', circuit: padCircuit('GPIO4') });
  assert.match(r.serial, /new=ESP_OK\nconfig=ESP_OK\ncali=ESP_OK\nstart=ESP_OK/);
  const frames = [...r.serial.matchAll(/cont t=(\d+) err=ESP_OK n=64 raw=(\d+) mv=(\d+)/g)].map((m) => m.slice(1).map(Number));
  // One frame is queued (max_store_buf_size = one frame), so a read returns the frame converted before the previous read: at most 80 ms behind.
  for (const [t, , mv] of frames) {
    if (t < 150) assert.ok(adcReadingOk('esp32s3', HIGH_MV, mv), `t=${t}: ${mv} mV, want ${adcSpecText('esp32s3', HIGH_MV)}`);
    if (t > 230) assert.ok(adcReadingOk('esp32s3', LOW_MV, mv), `t=${t}: ${mv} mV, want ${adcSpecText('esp32s3', LOW_MV)}`);
  }
  assert.ok(frames.length >= 8, r.serial);
});

test('esp32c3: holding a voltage on the pad keeps the run reproducible (same circuit twice, same serial and events)', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const run = async () => {
    const events = [];
    const r = await simulate(ctx, { sketch: sketch('esp_adc_pad'), fqbn: 'esp32:esp32:esp32c3', platformVersion: '3.3.11', duration: '700ms', circuit: padCircuit('GPIO2'), onDeviceEvent: (e) => events.push(e) });
    return { serial: r.serial, events, pins: r.pins };
  };
  const [a, b] = [await run(), await run()];
  assert.ok(readings(a.serial, 'idf').length >= 6);
  assert.deepEqual(b, a);
});
