/**
 * [INPUT]: 设备机器可读目录（describeDevices）、真实 McuPort、电路合同与外设世界；测试自己推进时钟、自己当 MCU 写引脚、I2C 与串口字节。
 * [OUTPUT]: 发布输出合同的离线回归：带 published 的观测每台设备只有一种事件、都有说明、路径不重复；发布事件的数据正好是这些路径在 state 里的当前值；
 *           TCS3200 / SCD30 / MH-Z19 / PMS / LD2410 / DFPlayer 由固件改动的输出逐次发布（选择线与 OE、测量命令与读出、量程/ABC/校准与读数、
 *           模式/睡眠/被动读、工程模式与距离门、播放与播完），没有变化时不重复发布；TCS3200 OUT 每个高、低电平宽都正好是 500000 / f（pulseIn 标定的参照）。
 * [POS]: test/sim 中无需工具链的发布输出测试；宿主据这些声明公布可断言的输出（HOST_CONTRACT §observations），不再手抄词表。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { DFPLAYER, dfplayerFrame } from '../../src/sim/devices/audio/dfplayer.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const MS = 1000;
const S = 1e6;
const published = (d) => d.observations.filter((o) => o.published !== undefined);
const PUBLISHING = describeDevices().filter((d) => published(d).length);

/* 一台设备的假世界：所有总线各一路，引脚按名字接；事件全部收下 */
async function bench(device) {
  let t = 0;
  const port = new McuPort({ engine: 'fake', caps: ['uart', 'i2c', 'spi', 'gpio-in', 'gpio-out', 'edges', 'adc', 'pulses'], resolve: (pin) => pin,
    hw: { nowUs: () => t, input() {}, uartIndex: () => 0, i2cIndex: () => 0, spiIndex: () => 0, boot() {}, halt() {}, idleTo() {} },
    buses: { uart: 1, i2c: 1, spi: 1 } });
  port.powered = true;
  port.uart[0].feed = () => true;
  const events = [];
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'd', ...device }] }), port, onEvent: (e) => events.push(e) });
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  const description = describeDevices().find((d) => d.type === device.type);
  const outputs = published(description);
  const kind = outputs[0].published;
  const pick = (state) => Object.fromEntries(outputs.map(({ path }) => [path, state[path]]));
  const state = () => w.report().d.state;
  const publications = () => events.filter((e) => e.device === 'd' && e.kind === kind).map((e) => e.data);
  /* 等过一个发布窗口，最后一次发布必须正好是这些路径的当前值 */
  const settle = (us = 50 * MS) => {
    advance(us);
    const last = publications().at(-1);
    assert.ok(last, `${device.type}: no ${kind} event`);
    assert.deepEqual(Object.keys(last), outputs.map((o) => o.path), `${device.type}: the event carries exactly the published paths`);
    assert.deepEqual(last, pick(state()), `${device.type}: the event carries the current state`);
    return last;
  };
  const uart = (bytes) => { for (const byte of bytes) port.uart[0].fromMcu(byte); };
  const i2cWrite = (address, bytes) => { const bus = port.i2c[0]; bus.start(); assert.ok(bus.connect(address, true)); bytes.forEach((b) => bus.write(b)); bus.stop(); };
  const i2cRead = (address, n) => { const bus = port.i2c[0]; bus.start(); assert.ok(bus.connect(address, false)); const back = Array.from({ length: n }, (_, i) => bus.read(i < n - 1)); bus.stop(); return back; };
  const pin = (name, level) => port.driver(name, level, null);
  return { advance, settle, publications, uart, i2cWrite, i2cRead, pin, state };
}

test('every published observation belongs to the one event its device publishes, with a description and a unique path', () => {
  assert.deepEqual(PUBLISHING.map((d) => d.type).sort(),
    ['ad9833', 'analog-conditioner', 'at-modem', 'audio-amp', 'audio-line', 'bl0942', 'bldc-3pwm', 'bldc-hall-driver', 'bus-servo', 'can-transceiver', 'contact-relay', 'dfplayer-mini', 'digital-sensor', 'dy-player', 'esp-at', 'fingerprint', 'hc165', 'hlw8012', 'ht16k33', 'ir-tracker-analog', 'ir-transmitter', 'jq-dy-player', 'key-latch-relay', 'ld2410', 'ld2450', 'limit-relay', 'linear-actuator', 'mcp23017', 'mcp3008', 'mcp4725', 'mfrc522', 'mhz19', 'mmwave-radar', 'modbus-meter', 'ndir-gas', 'opto-coupler', 'panel-voltmeter', 'pca9685', 'pcf8574', 'pcf8591', 'pir', 'pms3003', 'pms5003', 'pms5003st', 'pms7003', 'pn532', 'power-timer-relay', 'pwm-esc', 'pwm-fan', 'rf-transmitter', 'rs485', 'scd30', 'serial-contact-bank', 'serial-hmi', 'serial-servo-board', 'servo-tester', 'sx127x', 'syn6288', 'tca9548a', 'tcs3200', 'touch-key', 'trigger-player', 'uart-bridge', 'winsen-gas', 'xl9535', 'xl9555', 'yx5300']);
  for (const d of PUBLISHING) {
    assert.equal(new Set(published(d).map((o) => o.published)).size, 1, `${d.type}: one event kind`);
    for (const o of published(d)) assert.ok(typeof o.description === 'string' && o.description.length > 20, `${d.type}.${o.path}: description`);
    const paths = d.observations.map((o) => o.path);
    assert.equal(new Set(paths).size, paths.length, `${d.type}: observation paths are unique`);
  }
});

test('the first publication of every publishing device is exactly its published paths at their current values', async () => {
  for (const d of PUBLISHING) {
    const pins = Object.fromEntries(d.pins.map((p) => [p, p.toUpperCase()]));
    /* 自动波特率模组与透传模组没有手册缺省的波特率 / 链路形态；trigger-player 的 BUSY 极性、winsen-gas 与 audio-amp 的型号是必给的配置 */
    if (d.type === 'trigger-player') pins.io0 = 'IO0';
    if (d.type === 'bus-servo') Object.assign(pins, { tx: 'TX', rx: 'RX' });
    const config = {
      'serial-contact-bank': { channels: 4 }, 'power-timer-relay': { model: 'yl21' },
      'at-modem': { baud: 9600 }, 'uart-bridge': { baud: 9600, link: 'broadcast' },
      'trigger-player': { busyActive: 'high' }, 'winsen-gas': { model: 'ze08-ch2o' }, 'audio-amp': { chip: 'pam8403' }, ad9833: { mclkHz: 25e6 },
      'serial-hmi': { pages: [{ name: 'p0', components: [{ name: 't0', attrs: { txt: '' } }] }] },
    }[d.type];
    const b = await bench({ type: d.type, pins, ...config });
    /* 风扇没有控制信号时满速：等转速稳定，事件才赶得上此刻的值 */
    b.settle(d.type === 'pwm-fan' ? 5 * S : undefined);
  }
});

test('tcs3200 publishes the photodiode and scaling the select lines choose, OE, and the OUT frequency', async () => {
  const b = await bench({ type: 'tcs3200', pins: { out: 'OUT', s0: 'S0', s1: 'S1', s2: 'S2', s3: 'S3', oe: 'OE' } });
  assert.deepEqual(b.settle(), { photodiode: 'red', scalingPct: 0, enabled: true, hz: 0 }, 'S0/S1 low: powered down');
  ['S0', 'S1', 'S2', 'S3'].forEach((p) => b.pin(p, 1));
  const on = b.settle();
  assert.deepEqual([on.photodiode, on.scalingPct, on.enabled], ['green', 100, true]);
  assert.ok(on.hz > 0);
  b.pin('OE', 1);
  assert.deepEqual(b.settle(), { photodiode: 'green', scalingPct: 100, enabled: false, hz: 0 });
  const count = b.publications().length;
  b.advance(S);
  assert.equal(b.publications().length, count, 'nothing changed: not published again');
});

/* pulseIn 标定的参照：OUT 的高、低电平宽都正好是半周期 500000 / f（50 % 方波，边沿排在绝对时刻上），不随推进步长漂移 */
test('tcs3200 OUT is an exact 50 % square wave: every high and low width is 500000 / f µs', async () => {
  let t = 0;
  const edges = [];
  const port = new McuPort({ engine: 'fake', caps: ['gpio-in', 'gpio-out', 'edges'], resolve: (pin) => pin,
    hw: { nowUs: () => t, input: (pin, level) => { if (pin === 'OUT') edges.push([t, level]); }, boot() {}, halt() {}, idleTo() {} }, buses: {} });
  port.powered = true;
  createWorld({ circuit: await loadCircuit({ devices: [{ id: 'd', type: 'tcs3200', pins: { out: 'OUT', s0: 'S0', s1: 'S1', s2: 'S2', s3: 'S3' }, red: 10, clear: 5 }] }), port, onEvent() {} });
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  for (const [s2, s3, irradiance] of [[0, 0, 10], [1, 0, 5]]) {
    port.driver('S0', 1, null); port.driver('S1', 0, null); port.driver('S2', s2, null); port.driver('S3', s3, null);
    advance(1000);
    edges.length = 0;
    advance(100 * MS);
    // 手册：f = 20 % × (暗频 2 Hz + 331 Hz/(µW/cm²) × Ee)
    const half = 500_000 / (0.2 * (2 + 331 * irradiance));
    const widths = edges.slice(1).map(([us], i) => us - edges[i][0]);
    assert.ok(widths.length > 40, `${widths.length} half periods`);
    for (const w of widths) assert.ok(Math.abs(w - half) < 1e-6, `width ${w} µs, half period ${half} µs`);
    assert.deepEqual([...new Set(edges.map(([, level]) => level))].sort(), [0, 1]);
  }
});

/* SCD30：16 位命令 + 参数字 + CRC-8（0x31，初值 0xFF） */
const crc8 = (bytes) => bytes.reduce((crc, byte) => {
  let c = crc ^ byte;
  for (let i = 0; i < 8; i++) c = c & 0x80 ? ((c << 1) ^ 0x31) & 0xff : (c << 1) & 0xff;
  return c;
}, 0xff);
const scdCommand = (code, arg) => [code >> 8, code & 0xff, ...(arg === undefined ? [] : [arg >> 8, arg & 0xff, crc8([arg >> 8, arg & 0xff])])];

test('scd30 publishes the measurement settings the firmware sets and each readout', async () => {
  const b = await bench({ type: 'scd30', pins: { sda: 'SDA', scl: 'SCL' } });
  assert.deepEqual(b.settle(), { continuous: false, intervalS: 2, asc: false, altitudeM: 0, pressureMbar: 0, temperatureOffset: 0, dataReady: false, reads: 0 });
  b.i2cWrite(0x61, scdCommand(0x4600, 5));
  b.i2cWrite(0x61, scdCommand(0x0010, 1013));
  b.i2cWrite(0x61, scdCommand(0x5306, 1));
  assert.deepEqual(b.settle(), { continuous: true, intervalS: 5, asc: true, altitudeM: 0, pressureMbar: 1013, temperatureOffset: 0, dataReady: false, reads: 0 });
  b.advance(7 * S); // 2 s start-up, then one 5 s interval
  assert.equal(b.settle().dataReady, true);
  b.i2cWrite(0x61, scdCommand(0x0300));
  b.i2cRead(0x61, 18);
  const read = b.settle();
  assert.deepEqual([read.dataReady, read.reads], [false, 1]);
});

/* MH-Z19：FF 01 命令 … 校验和 = -(Byte1..Byte7) */
const mhz = (cmd, ...args) => {
  const frame = [0xff, 0x01, cmd, ...args, 0, 0, 0, 0, 0].slice(0, 8);
  return [...frame, -frame.slice(1).reduce((a, x) => a + x, 0) & 0xff];
};

test('mhz19 publishes the range, ABC, calibrations and reads the firmware causes', async () => {
  const b = await bench({ type: 'mhz19', pins: { tx: 'TX', rx: 'RX' } });
  assert.deepEqual(b.settle(), { range: 5000, abc: true, preheated: false, reads: 0, zeroCalibrations: 0, spanCalibrations: 0 });
  b.uart(mhz(0x99, 0x00, 0x00, 0x00, 0x07, 0xd0)); // range 2000 in Byte4..7
  b.uart(mhz(0x79, 0x00)); // ABC off
  b.uart(mhz(0x87)); // zero point
  b.uart(mhz(0x86)); // read
  assert.deepEqual(b.settle(), { range: 2000, abc: false, preheated: false, reads: 1, zeroCalibrations: 1, spanCalibrations: 0 });
  b.advance(180 * S);
  assert.equal(b.settle().preheated, true);
});

/* PMS：42 4D CMD DATAH DATAL LRCH LRCL，校验为前 5 字节之和 */
const pms = (cmd, data) => {
  const head = [0x42, 0x4d, cmd, 0x00, data];
  const sum = head.reduce((a, x) => a + x, 0);
  return [...head, sum >> 8, sum & 0xff];
};

test('pms5003 publishes the mode and sleep the firmware sets, frames and passive reads', async () => {
  const b = await bench({ type: 'pms5003', pins: { tx: 'TX', rx: 'RX' } });
  assert.deepEqual(b.settle(), { mode: 'active', asleep: false, frames: 0, reads: 0 });
  b.uart(pms(0xe1, 0x00)); // passive
  assert.deepEqual(b.settle(), { mode: 'passive', asleep: false, frames: 0, reads: 0 });
  b.uart(pms(0xe2, 0x00)); // passive read
  assert.deepEqual(b.settle(), { mode: 'passive', asleep: false, frames: 1, reads: 1 });
  b.uart(pms(0xe4, 0x00)); // sleep
  assert.deepEqual(b.settle(), { mode: 'passive', asleep: true, frames: 1, reads: 1 });
});

/* LD2410 配置帧：FD FC FB FA、长度、命令字与值（小端）、04 03 02 01 */
const ld = (word, ...value) => {
  const data = [word & 0xff, word >> 8, ...value];
  return [0xfd, 0xfc, 0xfb, 0xfa, data.length, 0, ...data, 4, 3, 2, 1];
};

test('ld2410 publishes the reported target and the working parameters the firmware sets', async () => {
  const b = await bench({ type: 'ld2410', pins: { tx: 'TX', rx: 'RX' }, movingCm: 120, movingEnergy: 60 });
  const first = b.settle();
  assert.deepEqual([first.presence, first.targetState, first.reportedMovingCm, first.detectionCm, first.engineering, first.maxMovingGate, first.noOneS, first.baud],
    [true, 1, 120, 120, false, 8, 5, 256000]);
  b.uart(ld(0x00ff, 0x01, 0x00)); // enable configuration
  b.uart(ld(0x0062)); // engineering on
  b.uart(ld(0x0060, 0, 0, 4, 0, 0, 0, 1, 0, 3, 0, 0, 0, 2, 0, 10, 0, 0, 0)); // gates 4 / 3, no-one 10 s
  b.uart(ld(0x00fe)); // end configuration
  const set = b.settle();
  assert.deepEqual([set.engineering, set.maxMovingGate, set.maxStaticGate, set.noOneS], [true, 4, 3, 10]);
});

test('dfplayer-mini publishes status, track, volume and the finished count from one event', async () => {
  const C = DFPLAYER.cmd;
  const b = await bench({ type: 'dfplayer-mini', pins: { tx: 'TX', rx: 'RX' }, tracks: 3, trackMs: 1000 });
  b.advance(2 * S); // initialisation
  assert.deepEqual(b.settle(), { status: 'stopped', track: 1, volume: 30, finished: 0 });
  b.uart(dfplayerFrame(C.volume, 20, 0));
  b.uart(dfplayerFrame(C.play, 2, 0));
  assert.deepEqual(b.settle(), { status: 'playing', track: 2, volume: 20, finished: 0 });
  b.advance(S);
  assert.deepEqual(b.settle(), { status: 'stopped', track: 3, volume: 20, finished: 1 });
});
