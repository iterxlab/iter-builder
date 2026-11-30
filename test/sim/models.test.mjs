/**
 * [INPUT]: 依赖 src/sim 的 McuPort、电路合同、世界装配、ds3231/max30102/h-bridge 设备模型、AVR 引擎与 EEPROM 数据层；不需要工具链与网络。
 * [OUTPUT]: 离线回归：DS3231 日历进位/12 小时制/读缓冲/写秒复位分频链/温度编码与转换/状态位/闹钟/掉电；MAX30102 FIFO 指针、溢出、回绕、
 *           读后清除、分辨率与量程、采样率上限、温度、多 LED 槽位、注入样本；h-bridge 三颗芯片真值表各分支与 PWM 占空比、输入始终不变时仍在第一个发布窗口发布初始状态；AVR EEPROM 预置、断电保持、校验。
 * [POS]: test/sim 的外设模型证据，npm test 必跑；预期值按数据手册独立算出（BCD、10 位补码、LSB、真值表），不从模型输出回填。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { ppgPulse } from '../../src/sim/devices/input/max30102.mjs';
import { runAvr } from '../../src/sim/engines/avr.mjs';
import { eepromImage } from '../../src/sim/engines/avr/eeprom.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const ALL_CAPS = ['gpio-out', 'gpio-in', 'edges', 'timed-read', 'pulses', 'adc', 'i2c', 'spi', 'i2s', 'uart', 'wifi', 'ble'];

/* 手动时钟的假引擎：测试自己推进时间、自己当 MCU */
async function world(circuit) {
  let t = 0;
  const hw = { nowUs: () => t, input: () => {}, adcPin: () => true, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {}, i2cIndex: () => 0, spiIndex: () => 0, uartIndex: () => 0 };
  const port = new McuPort({ engine: 'fake', caps: ALL_CAPS, resolve: (n) => n, hw, buses: { i2c: 1, spi: 1, uart: 1 } });
  port.powered = true;
  const events = [];
  const w = createWorld({ circuit: await loadCircuit(circuit), port, onEvent: (e) => events.push(e) });
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  const send = (s) => { w.send(s); w.pump(); };
  return { port, w, events, advance, send, now: () => t, bus: port.i2c[0], state: (id) => w.report()[id].state };
}

const i2cWrite = (bus, addr, bytes) => { bus.start(); const ack = bus.connect(addr, true); for (const b of bytes) bus.write(b); bus.stop(); return ack; };
const i2cRead = (bus, addr, reg, n) => {
  bus.start(); bus.connect(addr, true); bus.write(reg);
  bus.start(); bus.connect(addr, false);
  const out = Array.from({ length: n }, (_, i) => bus.read(i < n - 1));
  bus.stop();
  return out;
};

/* ================================ DS3231 ================================ */
const rtc = (extra = {}, pins = {}) => world({ devices: [{ id: 'rtc', type: 'ds3231', pins: { sda: 'A4', scl: 'A5', ...pins }, ...extra }] });
const S = 1e6;

test('ds3231 carries seconds through to the year, with an ISO weekday default', async () => {
  const r = await rtc({ time: '2026-12-31T23:59:58' });
  /* 2026-12-31 是星期四（ISO 4）；两秒后进位到 2027-01-01 星期五 00:00:00 */
  assert.deepEqual(i2cRead(r.bus, 0x68, 0x00, 7), [0x58, 0x59, 0x23, 0x04, 0x31, 0x12, 0x26]);
  r.advance(2.5 * S);
  assert.deepEqual(i2cRead(r.bus, 0x68, 0x00, 7), [0x00, 0x00, 0x00, 0x05, 0x01, 0x01, 0x27]);
  assert.equal(r.state('rtc').time, '2027-01-01T00:00:00');
});

test('ds3231 leap years every fourth year up to 2100 and the century bit toggles at 99 → 00', async () => {
  const leap = await rtc({ time: '2028-02-28T23:59:59' });
  leap.advance(1 * S);
  assert.deepEqual(i2cRead(leap.bus, 0x68, 0x04, 3), [0x29, 0x02, 0x28]);
  const plain = await rtc({ time: '2027-02-28T23:59:59' });
  plain.advance(1 * S);
  assert.deepEqual(i2cRead(plain.bus, 0x68, 0x04, 2), [0x01, 0x03]);
  const century = await rtc({ time: '2099-12-31T23:59:59' });
  century.advance(1 * S);
  assert.deepEqual(i2cRead(century.bus, 0x68, 0x04, 3), [0x01, 0x81, 0x00], 'month register carries the century bit');
  assert.equal(century.state('rtc').year, 2100);
});

test('ds3231 12-hour mode: 11 PM rolls to 12 AM of the next day, 11 AM to 12 PM', async () => {
  const r = await rtc({ time: '2026-03-01T00:00:00' });
  /* 12 小时制：bit6=1，bit5=PM；0x71 = 11 PM，0x51 = 11 AM，0x52 = 12 AM，0x72 = 12 PM */
  i2cWrite(r.bus, 0x68, [0x00, 0x59, 0x59, 0x71]);
  r.advance(1 * S);
  assert.deepEqual(i2cRead(r.bus, 0x68, 0x00, 5), [0x00, 0x00, 0x52, 0x01, 0x02]);
  i2cWrite(r.bus, 0x68, [0x00, 0x59, 0x59, 0x51]);
  r.advance(1 * S);
  assert.deepEqual(i2cRead(r.bus, 0x68, 0x00, 3), [0x00, 0x00, 0x72]);
  assert.equal(r.state('rtc').hours, 12);
  assert.equal(r.state('rtc').hour12, true);
});

test('ds3231 hour12 parameter loads the preset time in 12-hour form', async () => {
  const r = await rtc({ time: '2026-03-01T13:05:00', hour12: true });
  assert.deepEqual(i2cRead(r.bus, 0x68, 0x02, 1), [0x61]);
});

test('ds3231 reads come from the buffer captured at START; pointer wraps from 12h to 00h', async () => {
  const r = await rtc({ time: '2026-01-01T00:00:59' });
  r.advance(0.9 * S);
  r.bus.start(); r.bus.connect(0x68, true); r.bus.write(0x00);
  r.bus.start(); r.bus.connect(0x68, false);
  assert.equal(r.bus.read(true), 0x59);
  r.advance(0.2 * S);
  assert.equal(r.bus.read(false), 0x00, 'minutes still from the buffer taken before the rollover');
  r.bus.stop();
  assert.deepEqual(i2cRead(r.bus, 0x68, 0x00, 2), [0x00, 0x01]);
  const wrap = i2cRead(r.bus, 0x68, 0x12, 2);
  assert.equal(wrap[1], 0x00, 'register after 12h is 00h (seconds)');
});

test('ds3231 writing the seconds register resets the countdown chain', async () => {
  const r = await rtc({ time: '2026-01-01T00:00:00' });
  r.advance(0.7 * S);
  i2cWrite(r.bus, 0x68, [0x00, 0x10]);
  r.advance(0.9 * S);
  assert.deepEqual(i2cRead(r.bus, 0x68, 0x00, 1), [0x10]);
  r.advance(0.15 * S);
  assert.deepEqual(i2cRead(r.bus, 0x68, 0x00, 1), [0x11]);
});

test('ds3231 temperature is a 10-bit two\'s complement in 0.25 °C steps, updated only by conversions', async () => {
  const r = await rtc({ temperature: 25.25 });
  assert.deepEqual(i2cRead(r.bus, 0x68, 0x11, 2), [0x19, 0x40], 'datasheet example 00011001 01b = +25.25 °C');
  r.send({ device: 'rtc', action: 'set', temperature: -10.75 });
  assert.deepEqual(i2cRead(r.bus, 0x68, 0x11, 2), [0x19, 0x40], 'no conversion yet');
  i2cWrite(r.bus, 0x68, [0x0e, 0x1c | 0x20]);
  const busy = i2cRead(r.bus, 0x68, 0x0e, 2);
  assert.equal(busy[0] & 0x20, 0x20, 'CONV stays set during the conversion');
  assert.equal(busy[1] & 0x04, 0x04, 'BSY');
  r.advance(0.2 * S);
  /* -10.75 × 4 = -43 → 10 位补码 0x3D5 → MSB 0xF5，LSB 01b<<6 = 0x40 */
  assert.deepEqual(i2cRead(r.bus, 0x68, 0x0e, 1)[0] & 0x20, 0);
  assert.deepEqual(i2cRead(r.bus, 0x68, 0x11, 2), [0xf5, 0x40]);
  assert.equal(r.state('rtc').temperature, -10.75);
  r.send({ device: 'rtc', action: 'set', temperature: 30 });
  r.advance(63 * S);
  assert.deepEqual(i2cRead(r.bus, 0x68, 0x11, 2), [0xf5, 0x40]);
  r.advance(1.3 * S);
  assert.deepEqual(i2cRead(r.bus, 0x68, 0x11, 2), [0x1e, 0x00], 'the 64-second TCXO cycle picks up the new temperature');
});

test('ds3231 status: OSF and alarm flags can only be cleared, EN32kHz is writable', async () => {
  const r = await rtc({ osf: true });
  assert.deepEqual(i2cRead(r.bus, 0x68, 0x0e, 3), [0x1c, 0x88, 0x00], 'control POR 1Ch, status OSF|EN32kHz, aging 0');
  i2cWrite(r.bus, 0x68, [0x0f, 0xff]);
  assert.deepEqual(i2cRead(r.bus, 0x68, 0x0f, 1), [0x88]);
  i2cWrite(r.bus, 0x68, [0x0f, 0x00]);
  assert.deepEqual(i2cRead(r.bus, 0x68, 0x0f, 1), [0x00]);
  i2cWrite(r.bus, 0x68, [0x10, 0xfe]);
  assert.equal(r.state('rtc').aging, -2);
});

test('ds3231 alarm 1 every second asserts INT when enabled; alarm 2 matches minutes at :00', async () => {
  const r = await rtc({ time: '2026-01-01T00:00:58' }, { int: 'D2' });
  assert.equal(r.port.level('D2'), 1, 'INT/SQW idles high through the pull-up');
  i2cWrite(r.bus, 0x68, [0x07, 0x80, 0x80, 0x80, 0x80, 0x01, 0x80, 0x80]);
  i2cWrite(r.bus, 0x68, [0x0e, 0x1c | 0x01]);
  r.advance(1 * S);
  assert.equal(i2cRead(r.bus, 0x68, 0x0f, 1)[0] & 0x03, 0x01, 'A1F set, A2F not yet (00:00:59)');
  assert.equal(r.port.level('D2'), 0);
  i2cWrite(r.bus, 0x68, [0x0f, 0x00]);
  assert.equal(r.port.level('D2'), 1, 'clearing A1F releases INT');
  r.advance(1 * S);
  assert.equal(i2cRead(r.bus, 0x68, 0x0f, 1)[0] & 0x03, 0x03, 'at 00:01:00 alarm 2 (minutes = 01) matches too');
  assert.ok(r.events.some((e) => e.kind === 'alarm' && e.data.alarm === 2));
});

test('ds3231 alarm 1 with all masks clear matches date, hours, minutes and seconds', async () => {
  const r = await rtc({ time: '2026-01-05T06:07:07' });
  i2cWrite(r.bus, 0x68, [0x07, 0x09, 0x07, 0x06, 0x05]);
  r.advance(1 * S);
  assert.equal(i2cRead(r.bus, 0x68, 0x0f, 1)[0] & 0x01, 0);
  r.advance(1 * S);
  assert.equal(i2cRead(r.bus, 0x68, 0x0f, 1)[0] & 0x01, 1);
  /* DY/DT=1：比星期；2026-01-05 是星期一（1） */
  const day = await rtc({ time: '2026-01-05T06:07:08' });
  i2cWrite(day.bus, 0x68, [0x07, 0x09, 0x07, 0x06, 0x40 | 0x02]);
  day.advance(1 * S);
  assert.equal(i2cRead(day.bus, 0x68, 0x0f, 1)[0] & 0x01, 0, 'day 2 does not match Monday');
});

test('ds3231 1 Hz square wave goes high 500 ms into each second', async () => {
  const r = await rtc({}, { int: 'D2' });
  i2cWrite(r.bus, 0x68, [0x0e, 0x00]);
  r.advance(0.2 * S);
  assert.equal(r.port.level('D2'), 0);
  r.advance(0.4 * S);
  assert.equal(r.port.level('D2'), 1);
  r.advance(0.5 * S);
  assert.equal(r.port.level('D2'), 0);
});

test('ds3231 keeps time on battery, stops with EOSC set (OSF), and resets without a battery', async () => {
  const r = await rtc({ time: '2026-01-01T00:00:00' });
  r.send({ device: 'rtc', power: false });
  r.advance(10 * S);
  r.send({ device: 'rtc', power: true });
  assert.equal(r.state('rtc').time, '2026-01-01T00:00:10');
  assert.equal(r.state('rtc').osf, false);
  i2cWrite(r.bus, 0x68, [0x0e, 0x80 | 0x1c]);
  r.send({ device: 'rtc', power: false });
  r.advance(5 * S);
  r.send({ device: 'rtc', power: true });
  assert.equal(r.state('rtc').time, '2026-01-01T00:00:10', 'EOSC=1 stops the oscillator on battery');
  assert.equal(r.state('rtc').osf, true);
  const bare = await rtc({ time: '2026-06-01T12:00:00', battery: false, temperature: 22 });
  bare.send({ device: 'rtc', power: false });
  bare.advance(1 * S);
  bare.send({ device: 'rtc', power: true });
  /* 上电复位：01/01/00 星期 01 00:00:00，温度寄存器 0 °C 直到第一次转换结束 */
  assert.deepEqual(i2cRead(bare.bus, 0x68, 0x00, 7), [0x00, 0x00, 0x00, 0x01, 0x01, 0x01, 0x00]);
  assert.deepEqual(i2cRead(bare.bus, 0x68, 0x0e, 2), [0x1c, 0x8c], 'OSF, EN32kHz and BSY (conversion running)');
  assert.deepEqual(i2cRead(bare.bus, 0x68, 0x11, 2), [0x00, 0x00]);
  bare.advance(0.2 * S);
  assert.deepEqual(i2cRead(bare.bus, 0x68, 0x11, 2), [0x16, 0x00]);
});

test('ds3231 set action moves the clock and rejects impossible times', async () => {
  const r = await rtc();
  r.send({ device: 'rtc', action: 'set', time: '2030-07-15T08:30:00' });
  r.advance(61 * S);
  assert.equal(r.state('rtc').time, '2030-07-15T08:31:01');
  assert.throws(() => r.send({ device: 'rtc', action: 'set', time: '2030-02-30T00:00:00' }), /2000\.\.2199/);
  await assert.rejects(rtc({ time: '1999-01-01T00:00:00' }), /parameter "time"/);
});

/* ================================ MAX30102 ================================ */
const ppg = (extra = {}, pins = {}) => world({ devices: [{ id: 'hr', type: 'max30102', pins: { sda: 'A4', scl: 'A5', ...pins }, ...extra }] });
const w8 = (r, reg, ...v) => i2cWrite(r.bus, 0x57, [reg, ...v]);
const r8 = (r, reg, n = 1) => i2cRead(r.bus, 0x57, reg, n);
const triplet = (v) => [(v >> 16) & 0x03, (v >> 8) & 0xff, v & 0xff];
/* SpO2 模式、量程 4096 nA（LSB 4096/2^18 nA）、100 sps、411 µs（18 位）、两路 LED 6.2 mA（0x1F × 0.2 mA） */
const spo2Setup = (r, fifoCfg = 0x00) => { w8(r, 0x08, fifoCfg); w8(r, 0x0a, (0b01 << 5) | (0b001 << 2) | 0b11); w8(r, 0x0c, 0x1f, 0x1f); w8(r, 0x09, 0x03); };
/* 预期光电流：增益 nA/mA × 6.2 mA；码 = floor(nA / LSB) */
const code = (gain, ma, rangeNa) => Math.floor((gain * ma) / (rangeNa / 2 ** 18));

test('max30102 identifies as 0x15 and reports power-ready once', async () => {
  const r = await ppg();
  assert.deepEqual(r8(r, 0xff), [0x15]);
  assert.deepEqual(r8(r, 0x00), [0x01]);
  assert.deepEqual(r8(r, 0x00), [0x00], 'cleared by reading');
});

test('max30102 SpO2 mode fills the FIFO at the sample rate; each read pops one 6-byte sample', async () => {
  const r = await ppg({ bpm: 0 });
  spo2Setup(r);
  r.advance(50_000);
  assert.deepEqual(r8(r, 0x04, 3), [5, 0, 0], 'WR=5, OVF=0, RD=0 after 50 ms at 100 sps');
  const red = code(200, 6.2, 4096); const ir = code(250, 6.2, 4096);
  assert.equal(red, 79360); assert.equal(ir, 99200);
  assert.deepEqual(r8(r, 0x07, 6), [...triplet(red), ...triplet(ir)]);
  assert.deepEqual(r8(r, 0x04, 3), [5, 0, 1]);
  assert.deepEqual(r8(r, 0x07, 12), [...triplet(red), ...triplet(ir), ...triplet(red), ...triplet(ir)], 'one transaction can pop several samples');
  assert.deepEqual(r8(r, 0x06), [3]);
});

test('max30102 full FIFO without rollover drops new samples and counts them; a pop clears OVF', async () => {
  const r = await ppg({ bpm: 0 });
  spo2Setup(r);
  w8(r, 0x02, 0xc0);
  r.advance(400_000);
  assert.deepEqual(r8(r, 0x04, 3), [0, 8, 0], '32 stored, 8 lost');
  assert.equal(r8(r, 0x00)[0] & 0xc0, 0xc0, 'A_FULL (FIFO_A_FULL=0 → 32 unread) and PPG_RDY');
  r8(r, 0x07, 6);
  assert.deepEqual(r8(r, 0x04, 3), [0, 0, 1]);
  assert.equal(r.state('hr').fifo.count, 31);
});

test('max30102 rollover overwrites the oldest samples', async () => {
  const r = await ppg({ bpm: 0 });
  spo2Setup(r, 0x10);
  r.advance(400_000);
  const s = r.state('hr').fifo;
  assert.deepEqual([s.writePointer, s.readPointer, s.count], [8, 8, 32]);
});

test('max30102 interrupt flags follow their enables and clear on the documented reads', async () => {
  const r = await ppg({ bpm: 0 }, { int: 'D2' });
  r8(r, 0x00);
  spo2Setup(r, 0x0f);
  r.advance(30_000);
  assert.deepEqual(r8(r, 0x00), [0x00], 'disabled interrupts never set');
  w8(r, 0x02, 0xc0);
  r.advance(10_000);
  assert.equal(r.port.level('D2'), 0, 'INT pulled low');
  r8(r, 0x07, 6);
  assert.equal(r.state('hr').interrupts.status1, 0x00, 'reading FIFO_DATA clears PPG_RDY');
  assert.equal(r.port.level('D2'), 1);
  /* 10/20/30/40 ms 四个样本、读走一个，再过 140 ms 增加 14 个：17 个未读，FIFO_A_FULL=0xF 正是在 17 个未读时触发 */
  r.advance(140_000);
  assert.equal(r.state('hr').fifo.count, 17);
  assert.equal(r8(r, 0x00)[0] & 0x80, 0x80);
  r8(r, 0x07, 6);
  assert.equal(r.state('hr').interrupts.status1 & 0x80, 0, 'A_FULL cleared by the status read');
});

test('max30102 resolution follows pulse width (left-justified), sample rate is capped by pulse width', async () => {
  const r = await ppg({ bpm: 0, irGain: 1, redGain: 1.2345 });
  w8(r, 0x0a, (0b00 << 5) | (0b001 << 2) | 0b00);
  w8(r, 0x0c, 0x01, 0x01); w8(r, 0x09, 0x03);
  r.advance(10_000);
  /* 15 位：最低 3 位为 0；1.2345 nA/mA × 0.2 mA = 0.2469 nA，LSB 7.8125 pA → 31 → 清低 3 位 → 24 */
  assert.deepEqual(r8(r, 0x07, 3), triplet(24));
  w8(r, 0x0a, (0b00 << 5) | (0b111 << 2) | 0b11);
  assert.equal((r8(r, 0x0a)[0] >> 2) & 7, 0b011, 'SpO2 with 411 µs: 3200 sps becomes 400 sps');
  w8(r, 0x09, 0x02);
  w8(r, 0x0a, (0b00 << 5) | (0b111 << 2) | 0b11);
  assert.equal((r8(r, 0x0a)[0] >> 2) & 7, 0b101, 'HR with 411 µs: capped at 1000 sps');
});

test('max30102 die temperature: 29 ms conversion, TINT two\'s complement + TFRAC sixteenths', async () => {
  const r = await ppg({ temperature: -1.5 });
  r8(r, 0x00);
  w8(r, 0x03, 0x02);
  w8(r, 0x21, 0x01);
  r.advance(28_000);
  assert.deepEqual(r8(r, 0x21), [0x01]);
  r.advance(1_000);
  assert.deepEqual(r8(r, 0x1f, 3), [0xfe, 0x08, 0x00], '-2 + 8/16 = -1.5; TEMP_EN self-cleared');
  assert.equal(r.state('hr').interrupts.status2, 0, 'reading TFRAC clears DIE_TEMP_RDY');
});

test('max30102 multi-LED mode samples every non-zero slot; an LED-less slot reads 0', async () => {
  const r = await ppg({ bpm: 0 });
  w8(r, 0x0a, (0b01 << 5) | (0b001 << 2) | 0b11); w8(r, 0x0c, 0x1f, 0x1f);
  w8(r, 0x11, (0b010 << 4) | 0b001); w8(r, 0x12, 0b011); w8(r, 0x09, 0x07);
  r.advance(10_000);
  assert.deepEqual(r.state('hr').channels, ['red', 'ir', 'none']);
  assert.deepEqual(r8(r, 0x07, 9), [...triplet(code(200, 6.2, 4096)), ...triplet(code(250, 6.2, 4096)), 0, 0, 0]);
});

test('max30102 sample averaging divides the FIFO rate; RESET and SHDN behave as documented', async () => {
  const r = await ppg({ bpm: 0 });
  w8(r, 0x08, 0b010 << 5);
  w8(r, 0x0a, (0b01 << 5) | (0b011 << 2) | 0b11); w8(r, 0x0c, 0x1f, 0x1f); w8(r, 0x09, 0x03);
  r.advance(100_000);
  assert.equal(r.state('hr').fifo.writePointer, 10, '400 sps averaged by 4 = 100 FIFO samples/s');
  w8(r, 0x09, 0x83);
  r.advance(100_000);
  assert.equal(r.state('hr').fifo.writePointer, 10, 'shutdown stops sampling');
  w8(r, 0x09, 0x40);
  assert.deepEqual(r8(r, 0x08, 3), [0, 0, 0], 'reset returns configuration to POR');
  assert.deepEqual(r8(r, 0x00), [0x00], 'RESET does not raise PWR_RDY');
});

test('max30102 synthetic PPG: IR dips by the perfusion index at systole, red by R × PI from SpO2', async () => {
  const r = await ppg({ bpm: 60, perfusion: 1, spo2: 97 });
  w8(r, 0x0a, (0b01 << 5) | (0b011 << 2) | 0b11); w8(r, 0x0c, 0x1f, 0x1f); w8(r, 0x09, 0x03);
  const reds = []; const irs = [];
  for (let i = 0; i < 400; i++) {
    r.advance(2_500);
    const bytes = r8(r, 0x07, 6);
    reds.push(((bytes[0] & 3) << 16) | (bytes[1] << 8) | bytes[2]);
    irs.push(((bytes[3] & 3) << 16) | (bytes[4] << 8) | bytes[5]);
  }
  /* 红外：DC 99200，收缩峰处 ×(1 − 1%)；红光：R = (110 − 97)/25 = 0.52，脉动 0.52% */
  const irDc = code(250, 6.2, 4096); const redDc = code(200, 6.2, 4096);
  assert.ok(Math.max(...irs) <= irDc && Math.max(...irs) >= irDc - 2);
  assert.ok(Math.abs(Math.min(...irs) - irDc * 0.99) <= irDc * 0.0005, `${Math.min(...irs)}`);
  assert.ok(Math.abs(Math.min(...reds) - redDc * (1 - 0.0052)) <= redDc * 0.0005, `${Math.min(...reds)}`);
  assert.equal(ppgPulse(0), 0);
  assert.ok(ppgPulse(0.15) > 0.99);
});

test('max30102 pushed samples replace the synthetic waveform in order; finger off reads dark', async () => {
  const r = await ppg({ bpm: 0 });
  spo2Setup(r);
  r.send({ device: 'hr', action: 'push', samples: [{ red: 1000, ir: 2000 }, { red: 0x3ffff, ir: 5 }] });
  r.send({ device: 'hr', action: 'set', finger: false });
  r.advance(30_000);
  assert.deepEqual(r8(r, 0x07, 18), [...triplet(1000), ...triplet(2000), ...triplet(0x3ffff), ...triplet(5), 0, 0, 0, 0, 0, 0]);
});

/* ================================ h-bridge ================================ */
const bridge = (chip, pins) => world({ devices: [{ id: 'm', type: 'h-bridge', chip, pins }] });
const drive = (r, levels) => { for (const [pin, level] of Object.entries(levels)) r.port.driver(pin, level, null); };
const dir = (r, ch = 'a') => r.state('m')[ch].direction;

test('h-bridge TB6612FNG truth table: every row', async () => {
  const r = await bridge('tb6612fng', { ain1: 'D7', ain2: 'D8', pwma: 'D5', stby: 'D9' });
  const rows = [
    [{ D9: 0, D7: 1, D8: 0, D5: 1 }, 'coast'],
    [{ D9: 1, D7: 1, D8: 1, D5: 1 }, 'brake'],
    [{ D7: 1, D8: 1, D5: 0 }, 'brake'],
    [{ D7: 0, D8: 1, D5: 1 }, 'reverse'],
    [{ D7: 0, D8: 1, D5: 0 }, 'brake'],
    [{ D7: 1, D8: 0, D5: 1 }, 'forward'],
    [{ D7: 1, D8: 0, D5: 0 }, 'brake'],
    [{ D7: 0, D8: 0, D5: 1 }, 'coast'],
    [{ D7: 0, D8: 0, D5: 0 }, 'coast'],
  ];
  for (const [levels, want] of rows) { drive(r, levels); assert.equal(dir(r), want, JSON.stringify(levels)); }
  drive(r, { D7: 1, D8: 0, D5: 1 });
  assert.deepEqual(r.state('m').a, { direction: 'forward', dutyPct: 100, frequencyHz: 0 });
});

test('h-bridge TB6612FNG: undriven inputs read low through the internal pull-down; unwired STBY is tied high', async () => {
  const r = await bridge('tb6612fng', { ain1: 'D7', ain2: 'D8', pwma: 'D5' });
  assert.equal(dir(r), 'coast');
  drive(r, { D7: 0, D8: 1, D5: 1 });
  assert.equal(dir(r), 'reverse');
});

/* rccar 回归（C3 用 TB6612FNG、S3 用 DRV8833）：固件把全部输入写低或 ledcAttach 占空 0，与片内下拉同一电平，输入没有任何边沿；
 * 宿主仍要在运行中拿到 coast 基线，而不是等到运行结束 */
for (const [chip, pins, low, run] of [
  ['tb6612fng', { ain1: 'D7', ain2: 'D8', pwma: 'D5', bin1: 'D2', bin2: 'D4', pwmb: 'D6', stby: 'D9' }, { D5: 0, D6: 0, D7: 0, D8: 0, D2: 0, D4: 0, D9: 0 }, { D9: 1, D7: 1, D5: 1 }],
  ['drv8833', { ain1: 'D7', ain2: 'D8', bin1: 'D2', bin2: 'D4' }, { D7: 0, D8: 0, D2: 0, D4: 0 }, { D7: 1 }],
]) {
  test(`h-bridge ${chip} publishes its initial state once even when the firmware never changes its inputs`, async () => {
    const r = await bridge(chip, pins);
    drive(r, low);
    r.advance(100_000);
    const coast = { direction: 'coast', dutyPct: 0, frequencyHz: 0 };
    assert.deepEqual(r.events, [{ us: 33_000, device: 'm', kind: 'motor', data: { a: coast, b: coast } }]);
    r.advance(1_000_000);
    assert.equal(r.events.length, 1, 'content unchanged: no further events');
    drive(r, run);
    r.advance(100_000);
    assert.equal(r.events.at(-1).data.a.direction, 'forward');
  });
}

test('h-bridge L298N truth table: EN low coasts, equal inputs brake', async () => {
  const r = await bridge('l298n', { in1: 'D7', in2: 'D8', ena: 'D5', in3: 'D2', in4: 'D4' });
  const rows = [
    [{ D5: 0, D7: 1, D8: 0 }, 'coast'],
    [{ D5: 1, D7: 1, D8: 0 }, 'forward'],
    [{ D5: 1, D7: 0, D8: 1 }, 'reverse'],
    [{ D5: 1, D7: 1, D8: 1 }, 'brake'],
    [{ D5: 1, D7: 0, D8: 0 }, 'brake'],
  ];
  for (const [levels, want] of rows) { drive(r, levels); assert.equal(dir(r), want, JSON.stringify(levels)); }
  drive(r, { D2: 0, D4: 1 });
  assert.equal(dir(r, 'b'), 'reverse', 'ENB not wired: module jumper ties it high');
});

test('h-bridge DRV8833 truth table and nSLEEP', async () => {
  const r = await bridge('drv8833', { ain1: 'D7', ain2: 'D8', nsleep: 'D9' });
  drive(r, { D9: 1 });
  const rows = [[{ D7: 0, D8: 0 }, 'coast'], [{ D7: 0, D8: 1 }, 'reverse'], [{ D7: 1, D8: 0 }, 'forward'], [{ D7: 1, D8: 1 }, 'brake'], [{ D9: 0 }, 'coast']];
  for (const [levels, want] of rows) { drive(r, levels); assert.equal(dir(r), want, JSON.stringify(levels)); }
});

const pwm = (r, pin, highUs, lowUs, periods) => {
  for (let i = 0; i < periods; i++) { r.port.driver(pin, 1, null); r.advance(highUs); r.port.driver(pin, 0, null); r.advance(lowUs); }
  r.port.driver(pin, 1, null);
};

test('h-bridge duty and frequency come from the time spent driving, whichever pin carries the PWM', async () => {
  const tb = await bridge('tb6612fng', { ain1: 'D7', ain2: 'D8', pwma: 'D5' });
  drive(tb, { D7: 1, D8: 0 });
  pwm(tb, 'D5', 512, 1536, 5);
  assert.deepEqual(tb.state('m').a, { direction: 'forward', dutyPct: 25, frequencyHz: 488.28 });
  /* DRV8833 慢衰减：IN1=1，IN2 上 PWM，IN2 低的时间才是正转 */
  const slow = await bridge('drv8833', { ain1: 'D7', ain2: 'D8' });
  drive(slow, { D7: 1 });
  pwm(slow, 'D8', 1500, 500, 5);
  assert.deepEqual(slow.state('m').a, { direction: 'forward', dutyPct: 25, frequencyHz: 500 });
  /* DRV8833 快衰减：IN2=0，IN1 上 PWM */
  const fast = await bridge('drv8833', { ain1: 'D7', ain2: 'D8' });
  drive(fast, { D8: 0 });
  pwm(fast, 'D7', 1500, 500, 5);
  assert.deepEqual(fast.state('m').a, { direction: 'forward', dutyPct: 75, frequencyHz: 500 });
  fast.advance(40_000);
  assert.deepEqual(fast.state('m').a, { direction: 'forward', dutyPct: 100, frequencyHz: 0 }, 'PWM stopped high: steady drive');
  assert.ok(fast.events.some((e) => e.kind === 'motor'));
});

test('h-bridge publishes motor events only when an output changes', async () => {
  const r = await bridge('l298n', { in1: 'D7', in2: 'D8', ena: 'D5' });
  drive(r, { D5: 1, D7: 1, D8: 0 });
  r.advance(40_000);
  drive(r, { D7: 1 });
  r.advance(40_000);
  const motors = r.events.filter((e) => e.kind === 'motor');
  assert.equal(motors.length, 1);
  assert.deepEqual(motors[0].data.a, { direction: 'forward', dutyPct: 100, frequencyHz: 0 });
});

test('h-bridge rejects pins that are not on the chip and channels that are half wired', async () => {
  await assert.rejects(bridge('drv8833', { ain1: 'D7', ain2: 'D8', pwma: 'D5' }), (e) => e.code === 'SIM_CIRCUIT_INVALID' && /pwma/.test(e.message));
  await assert.rejects(bridge('tb6612fng', { ain1: 'D7', pwma: 'D5' }), (e) => e.code === 'SIM_CIRCUIT_INVALID' && /ain2/.test(e.message));
  const tb = describeDevices().find((d) => d.type === 'h-bridge');
  assert.deepEqual(tb.variants.pins.l298n.channels.b, ['in3', 'in4', 'enb']);
});

test('the device catalogue lists the new models', () => {
  const types = describeDevices().map((d) => d.type);
  for (const t of ['ds3231', 'max30102', 'h-bridge']) assert.ok(types.includes(t), t);
});

/* ================================ AVR EEPROM ================================ */
test('eeprom presets: segments over an erased image, validated against the chip size', () => {
  const img = eepromImage(16, [{ data: [1, 2] }, { at: 14, data: 'aabb' }]);
  assert.deepEqual([...img], [1, 2, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xaa, 0xbb]);
  assert.throws(() => eepromImage(16, [{ at: 15, data: [1, 2] }]), (e) => e.code === 'SIM_EEPROM_INVALID');
  assert.throws(() => eepromImage(16, [{ data: [256] }]), (e) => e.code === 'SIM_EEPROM_INVALID');
  assert.throws(() => eepromImage(16, [{ data: 'abc' }]), (e) => e.code === 'SIM_EEPROM_INVALID');
  assert.throws(() => eepromImage(16, { data: [1] }), (e) => e.code === 'SIM_EEPROM_INVALID');
});

/*
 * 手工汇编的 ATmega328P 程序（指令编码按 AVR Instruction Set Manual）：读 EEPROM[0]，加一，按数据手册的 EEMPE→EEPE 顺序写回，然后停住。
 *   L1: sbic EECR,EEPE ; rjmp L1 ; ldi r16,0 ; out EEARH,r16 ; out EEARL,r16 ; sbi EECR,EERE ; in r17,EEDR ; inc r17 ; out EEDR,r17 ;
 *       sbi EECR,EEMPE ; sbi EECR,EEPE ; L2: rjmp L2
 */
const EEPROM_INC = [0x99f9, 0xcffe, 0xe000, 0xbd02, 0xbd01, 0x9af8, 0xb510, 0x9513, 0xbd10, 0x9afa, 0x9af9, 0xcfff];

function intelHex(words) {
  const bytes = words.flatMap((w) => [w & 0xff, w >> 8]);
  const rec = [bytes.length, 0, 0, 0, ...bytes];
  const sum = (0x100 - (rec.reduce((a, b) => a + b, 0) & 0xff)) & 0xff;
  return `:${[...rec, sum].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase()}\n:00000001FF\n`;
}

test('avr8js EEPROM: preset contents reach the firmware, writes land, and survive a power cycle', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-eeprom-'));
  const hexFile = path.join(dir, 'inc.hex');
  await fs.writeFile(hexFile, intelHex(EEPROM_INC));
  /* 每次冷启动加一：预置 0x41，上电两次 → 0x43；写入需 3.4 ms，断电点在 10 ms */
  const attach = (port) => { port.after(10_000, () => port.powerOff()); port.after(20_000, () => port.powerOn()); return null; };
  const r = await runAvr({ hexFile, mcu: 'atmega328p', fCpu: 16e6, durationMs: 40, attach, eeprom: [{ at: 0, data: [0x41] }, { at: 1023, data: 'a5' }] });
  assert.equal(r.eeprom.size, 1024);
  assert.equal(r.eeprom.hex.slice(0, 4), '43ff');
  assert.equal(r.eeprom.hex.slice(-2), 'a5');
  /* 不预置：擦除态 0xFF，加一回绕成 0x00；Mega 的容量是 4 KB */
  const mega = await runAvr({ hexFile, mcu: 'atmega2560', fCpu: 16e6, durationMs: 5 });
  assert.equal(mega.eeprom.size, 4096);
  assert.equal(mega.eeprom.hex.slice(0, 4), '00ff');
  await fs.rm(dir, { recursive: true, force: true });
});
