/**
 * [INPUT]: Public simulate API; SparkFun SCD30 Arduino Library 1.0.20, AlashMHZ19 1.0.0, PMS Library 1.1.0 and the Arduino core (TCS3200);
 *          the published_* sketches.
 * [OUTPUT]: UNO evidence (and, for PMS, ESP32-C3) that the published outputs follow what real firmware does: every publish event of the device carries
 *           exactly its published paths, the last one equals the final state, and the firmware's commands show up in them
 *           (SCD30 interval, altitude, pressure, continuous on then off and the readout; MH-Z19 range, ABC, zero calibration and reads;
 *           PMS passive mode, the passive read and sleep; TCS3200 photodiode, scaling, OE and the OUT frequency).
 *           TCS3200 runs on UNO only: the model needs precise edges, which the ESP engines do not provide. TCS3200 pulseIn calibration:
 *           with interrupts off pulseIn equals the model half period within its own quantisation (−1..+2 µs); with interrupts on it is only ever shorter, by the Timer0
 *           overflow ISR cycles the counting loop does not see (core behaviour, same on silicon).
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in. On ESP32-C3 only the PMS case runs: the representative of a UART device on Serial1
 *        (commands out, frames in); the SCD30 (I2C) and MH-Z19 (UART) C3 halves repeat shim paths kept elsewhere (test/sim/CLAUDE.md).
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';

const enabled = process.env.ITERB_E2E === '1';
const sketch = (name) => fileURLToPath(new URL(`./sketches/${name}/`, import.meta.url));

/* 跑一次固件，返回该设备的发布事件（逐个核对字段正好是声明的路径）与最终 state */
async function run(board, { name, libraries, until, device }) {
  const outputs = describeDevices().find((d) => d.type === device.type).observations.filter((o) => o.published);
  const kind = outputs[0].published;
  const events = [];
  const ctx = await createContext({ quiet: true });
  const result = await simulate(ctx, {
    sketch: sketch(name), fqbn: board.fqbn, platformVersion: board.platformVersion, lockedLibraries: libraries,
    duration: '15s', until, onDeviceEvent: (e) => events.push(e), circuit: { devices: [{ id: 'd', ...device }] },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  const published = events.filter((e) => e.device === 'd' && e.kind === kind).map((e) => e.data);
  assert.ok(published.length, `${device.type}: no ${kind} event`);
  for (const data of published) assert.deepEqual(Object.keys(data), outputs.map((o) => o.path));
  const state = result.devices.d.state;
  assert.deepEqual(published.at(-1), Object.fromEntries(outputs.map(({ path }) => [path, state[path]])), 'the last event is the final state');
  return { serial: result.serial, published, state };
}

const BOARDS = [
  { board: 'UNO', fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', pin: (n) => 'D' + n, sda: 'A4', scl: 'A5' },
  { board: 'ESP32-C3', fqbn: 'esp32:esp32:esp32c3', platformVersion: '3.3.12', pin: (n) => 'GPIO' + n, sda: 'GPIO8', scl: 'GPIO9' },
];

for (const b of [BOARDS[0]]) {
  test(`${b.board}: SparkFun SCD30 settings, readout and stop are published by scd30`, { skip: !enabled }, async () => {
    const r = await run(b, { name: 'published_scd30', libraries: ['SparkFun SCD30 Arduino Library@1.0.20'], until: 'SCD done',
      device: { type: 'scd30', pins: { sda: b.sda, scl: b.scl }, co2: 800 } });
    assert.match(r.serial, /co2 800\r?\n/);
    assert.ok(r.published.some((p) => p.continuous && p.intervalS === 3 && p.altitudeM === 120 && p.pressureMbar === 1013),
      'continuous measurement with the firmware settings was published');
    assert.deepEqual(r.published.at(-1), { continuous: false, intervalS: 3, asc: false, altitudeM: 120, pressureMbar: 1013, temperatureOffset: 0, dataReady: false, reads: 1 });
  });

  test(`${b.board}: AlashMHZ19 range, ABC, zero calibration and reads are published by mhz19`, { skip: !enabled }, async () => {
    const r = await run(b, { name: 'published_mhz19', libraries: ['AlashMHZ19@1.0.0'], until: 'MHZ done',
      device: { type: 'mhz19', pins: { tx: b.pin(6), rx: b.pin(7) }, ppm: 800 } });
    assert.match(r.serial, /ppm 800\r?\nzeroed 400\r?\n/);
    assert.deepEqual(r.published.at(-1), { range: 2000, abc: false, preheated: false, reads: 2, zeroCalibrations: 1, spanCalibrations: 0 });
  });
}

for (const b of BOARDS) {
  test(`${b.board}: PMS Library passive mode, passive read and sleep are published by pms5003`, { skip: !enabled }, async () => {
    const r = await run(b, { name: 'published_pms', libraries: ['PMS Library@1.1.0'], until: 'PMS done',
      device: { type: 'pms5003', pins: { tx: b.pin(6), rx: b.pin(7) } } });
    assert.equal(r.serial.match(/pm25 (\d+)/)?.[1], String(r.state.atm2_5), r.serial);
    assert.ok(r.published.some((p) => p.mode === 'passive' && !p.asleep), 'passive mode while awake was published');
    assert.deepEqual(r.published.at(-1), { mode: 'passive', asleep: true, frames: 1, reads: 1 });
  });
}

test('UNO: select lines and OE written by the firmware are published by tcs3200', { skip: !enabled }, async () => {
  const r = await run(BOARDS[0], { name: 'published_tcs3200', libraries: [], until: 'TCS done',
    device: { type: 'tcs3200', pins: { out: 'D2', s0: 'D4', s1: 'D5', s2: 'D6', s3: 'D7', oe: 'D8' } } });
  const green = r.published.find((p) => p.photodiode === 'green' && p.scalingPct === 100 && p.hz > 0);
  const red = r.published.find((p) => p.photodiode === 'red' && p.scalingPct === 20 && p.hz > 0);
  assert.ok(green && red, JSON.stringify(r.published));
  // The firmware counts OUT edges for 100 ms: 2 × hz / 10, give or take the one edge a counting window can cut.
  for (const [name, published] of [['green', green], ['red', red]]) {
    const counted = Number(new RegExp(`${name} ([0-9]+)`).exec(r.serial)[1]);
    assert.ok(Math.abs(counted - published.hz / 5) <= 1, `${name}: ${counted} edges for ${published.hz} Hz`);
  }
  assert.deepEqual(r.published.at(-1), { photodiode: 'red', scalingPct: 20, enabled: false, hz: 0 });
});

/* pulseIn 标定（模型矩阵 tcs3200|uno 读数短 0.8–1.6 % 的根因）：countPulseASM 按循环次数计时（每圈 16 周期，wiring_pulse.c 的 width × 16 + 16），
 * 中断开着时中断服务程序占用的周期不计入，所以 pulseIn 只会偏短：Timer0 溢出中断（millis，每 1024 µs 一次）每次约短 6 µs，串口还在发送时 USART 发送中断更多（草图先 Serial.flush()），
 * 与真片同一份核心代码一致；关中断后读数落在模型半周期 500000 / f 的 [−1, +2] µs 内（公式的 +16 周期与两端轮询粒度），模型频率与 avr8js 计时都对。 */
test('UNO: pulseIn reads the TCS3200 half period exactly with interrupts off; with interrupts on only Timer0 overflows shorten it', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, {
    sketch: sketch('tcs3200_pulsein'), fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', duration: '5s', until: 'TCS done',
    circuit: { devices: [{ id: 'd', type: 'tcs3200', pins: { out: 'D8', s0: 'D2', s1: 'D3', s2: 'D4', s3: 'D5' }, red: 10, clear: 5 }] },
  });
  assert.equal(r.stoppedBy, 'until', r.serial);
  for (const [tag, irradiance] of [['red', 10], ['clear', 5]]) {
    const half = 500_000 / (0.2 * (2 + 331 * irradiance)); // 手册：f = 20 % × (2 Hz + 331 Hz/(µW/cm²) × Ee)
    const rows = [...r.serial.matchAll(new RegExp(`^${tag} ([0-9]+) ([0-9]+)`, 'gm'))].map((m) => [Number(m[1]), Number(m[2])]);
    assert.equal(rows.length, 4, r.serial);
    const overflows = Math.ceil(half / 1024);
    for (const [on, off] of rows) {
      // width × 16 + 16 周期：核心公式自带 +1 µs，两端边沿各有不到一圈（1 µs）的轮询粒度
      assert.ok(off >= half - 1 && off <= half + 2, `${tag}: interrupts off ${off} µs, half period ${half} µs`);
      assert.ok(on <= off + 1 && off - on <= overflows * 8, `${tag}: interrupts on ${on} µs vs off ${off} µs (${overflows} Timer0 overflow(s) can fall in a pulse)`);
    }
  }
});
