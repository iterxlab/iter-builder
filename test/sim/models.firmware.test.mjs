/**
 * [INPUT]: 依赖 src/index 的 simulate/createContext，test/sim/sketches 下的真实固件，联网安装平台与库（首次）：Adafruit RTClib、SparkFun MAX3010x、Adafruit SHT31、claws BH1750、avishorp TM1637 1.2.0。
 * [OUTPUT]: 端到端证据：真实 Arduino 库驱动 ds3231、max30102、h-bridge 模型，avishorp TM1637Display 经 pinMode 位翻转驱动 tm1637（UNO 与 ESP32-C3），描述文件驱动的 sht3x、bh1750、tmp102（Adafruit SHT31、claws BH1750、手写 Wire），
 *           第二批描述文件设备 sht4x、hdc1080、ads1115、ina3221、adxl345（手写 Wire 按数据手册事务读原始字节），以及 AVR EEPROM 库的写读与断电保持。
 *           UNO/C3 上真实 Adafruit TSL2591、VL6180X 库读取注入后变化的光谱计数与距离，DHT11 解码自身线格式；C3 上 DHT22 的 2 s 固件轮询事件时间戳不受重复 getter 或相同读值影响。
 * [POS]: test/sim 的外设模型固件级回归；设置 ITERB_E2E=1（npm run test:sim）才运行。预期值按数据手册与 ATmega328P 定时器公式独立算出。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simDevices, simulate } from '../../src/index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const enabled = process.env.ITERB_E2E === '1';
const LIBS = ['RTClib', 'SparkFun MAX3010x Pulse and Proximity Sensor Library', 'Adafruit SHT31 Library', 'BH1750', 'TM1637@1.2.0', 'OneWire', 'DallasTemperature'];
const ESP = process.env.ITERB_E2E_ESP === '1';
const SENSOR_CASES = [
  {
    type: 'tsl2591', library: 'Adafruit TSL2591 Library@1.4.5',
    params: { ch0: 4800, ch1: 1700 },
    change: { ch0: 2400, ch1: 500 },
    output: /full=4800 ir=1700\r?\nfull=2400 ir=500/,
  },
  {
    type: 'vl6180x', library: 'Adafruit_VL6180X@1.4.4',
    params: { mm: 62 }, change: { mm: 94 },
    output: /range=62 status=0\r?\nrange=94 status=0/,
  },
];

async function run(name, fqbn, circuit, duration, extra = {}) {
  const ctx = await createContext({ quiet: true });
  return simulate(ctx, { sketch: path.join(HERE, 'sketches', name), fqbn, duration, circuit, ...extra });
}

test.before(() => {
  if (!enabled) return;
  const bin = path.join(HERE, '..', '..', 'bin', 'iterb.mjs');
  for (const lib of LIBS) execFileSync(process.execPath, [bin, 'lib', 'install', lib], { stdio: 'ignore' });
});

test('ESP32-C3: DHT22 reports the time of each real firmware poll, including unchanged readings', { skip: !enabled }, async () => {
  const events = [];
  const event = simDevices().find(({ type }) => type === 'dht')?.events?.find(({ kind }) => kind === 'read');
  assert.ok(event?.requiresControlledClock, 'the device catalogue declares the timestamped read evidence');
  const r = await run('dht22_period', 'esp32:esp32:esp32c3', {
    devices: [{ id: 'air', type: 'dht', pins: { data: 'GPIO4' }, temperature: 26, humidity: 52 }],
    stimuli: [{ at: '3s', device: 'air', action: 'set', temperature: 29 }],
  }, '6500ms', {
    lockedLibraries: ['DHT sensor library@1.4.7', 'Adafruit Unified Sensor@1.1.15'],
    onDeviceEvent: (entry) => { if (entry.device === 'air' && entry.kind === event.kind) events.push(entry); },
  });
  assert.equal(r.clock.controlled, true);
  assert.equal(r.devices.air.via, 'dht-library-takeover');
  assert.deepEqual(events.map(({ data }) => data), [26, 26, 29, 29].map((temperature, i) => ({ temperature, humidity: 52, reads: i + 1 })));
  assert.equal(r.devices.air.state.reads, 4, 'the second getter reuses the first getter’s sample');
  assert.equal(r.serial.match(/t=(?:26|29)\.0 h=52\.0/g)?.length, 4);
  for (let i = 1; i < events.length; i++) {
    const interval = events[i].us - events[i - 1].us;
    assert.ok(Math.abs(interval - 2_000_000) <= 15_000, `firmware poll ${i} occurred ${interval} µs after the previous poll`);
  }
});

for (const [board, fqbn, sda, scl, data] of [
  ['UNO', 'arduino:avr:uno', 'A4', 'A5', 'D4'],
  ['ESP32-C3', 'esp32:esp32:esp32c3', 'GPIO8', 'GPIO9', 'GPIO4'],
]) {
  for (const { type, library, params, change, output } of SENSOR_CASES) {
    test(`${board}: X4 ${type} real library follows the injected physical value`, { skip: !enabled }, async () => {
      const bin = path.join(HERE, '..', '..', 'bin', 'iterb.mjs');
      execFileSync(process.execPath, [bin, 'lib', 'install', library]);
      const r = await run(`${type}_library`, fqbn, {
        devices: [{ id: 'sensor', type, pins: { sda, scl }, ...params }],
        stimuli: [{ at: '1500ms', device: 'sensor', action: 'set', ...change }],
      }, '4s');
      assert.match(r.serial, output);
      assert.equal(r.devices.sensor.level, 'device');
    });
  }

  test(`${board}: X4 DHT11 real library decodes the DHT11 wire format`, { skip: !enabled }, async () => {
    const bin = path.join(HERE, '..', '..', 'bin', 'iterb.mjs');
    execFileSync(process.execPath, [bin, 'lib', 'install', 'DHT sensor library@1.4.7']);
    const r = await run('dht11_library', fqbn, {
      devices: [{ id: 'sensor', type: 'dht', pins: { data }, model: 'dht11', temperature: 27.6, humidity: 62.3 }],
    }, '3s');
    assert.match(r.serial, /temperature=28\.0 humidity=62\.0/);
    assert.ok(r.devices.sensor.state.reads > 0);
  });
}
/* i2c-regs 经裸 Wire：UNO 的 ACK/NACK、重复起始读与写入保留在 firmware.test.mjs；C3 裸 Wire 的有无应答、写指针重复起始读在 firmware.test.mjs 的 esp-emu 外设用例 */

/* DS3231 在仿真开始时已在走（备用电池），1 s、2 s 处进位；adjust() 写秒复位分频链，1.2 s 后正好进一秒 */
async function rtcCase(fqbn, sda, scl) {
  const r = await run('rtc_ds3231', fqbn, {
    devices: [{ id: 'rtc', type: 'ds3231', pins: { sda, scl }, time: '2026-11-03T12:34:56', temperature: 25.25 }],
  }, '4s');
  assert.match(r.serial, /lost=0/);
  assert.match(r.serial, /t0=2026-11-03T12:34:56/);
  assert.match(r.serial, /temp=25\.25/);
  assert.match(r.serial, /t1=2026-11-03T12:34:57/);
  assert.match(r.serial, /t2=2030-01-02T03:04:06/);
  /* 2030-01-02 是星期三；RTClib 按“周一 = 1 … 周日 = 7”写星期寄存器 */
  assert.equal(r.devices.rtc.state.dayOfWeek, 3);
  assert.equal(r.devices.rtc.state.time.slice(0, 13), '2030-01-02T03');
  /* 串口时间线按行切段、带固件时刻，拼起来与 serial 逐字相同；adjust() 之后的 t2 行晚于开机行 */
  const lines = r.serialTimeline.segments;
  assert.equal(lines.map((l) => l.text).join(''), r.serial);
  const at = (re) => lines.find((l) => re.test(l.text)).us;
  assert.ok(at(/^t2=/) - at(/^t0=/) >= 2_000_000, 't2 is printed at least 2 s of firmware time after t0');
  return r;
}

test('UNO: Adafruit RTClib reads a ticking DS3231, its temperature, and sets it', { skip: !enabled }, async () => {
  await rtcCase('arduino:avr:uno', 'A4', 'A5');
});

test('UNO: an RTC backup cell carries the firmware-set time through MCU power-off', { skip: !enabled }, async () => {
  for (const battery of [true, false]) {
    const r = await run('rtc_ds3231', 'arduino:avr:uno', {
      devices: [{ id: 'rtc', type: 'ds3231', pins: { sda: 'A4', scl: 'A5' }, time: '2026-11-03T12:34:56', battery }],
      stimuli: [{ at: '2400ms', power: false }, { at: '7200ms', power: true }],
    }, '7900ms');
    const restarts = [...r.serial.matchAll(/lost=(\d)\r?\nt0=([^\r\n]+)/g)]
      .map(([, lost, time]) => ({ lost, time }));
    assert.deepEqual(restarts, [
      { lost: '0', time: '2026-11-03T12:34:56' },
      battery ? { lost: '0', time: '2030-01-02T03:04:10' } : { lost: '1', time: '2000-01-01T00:00:00' },
    ], r.serial);
  }
});

/*
 * SparkFun setup() 默认：Multi-LED 三槽（Red/IR/Green→无 LED）、400 sps 平均 4、411 µs、量程 4096 nA、LED 0x1F；随后 Red 改 0x0A。
 * IR DC = floor(250 nA/mA × 6.2 mA / (4096 nA / 2^18)) = 99200；Red DC = floor(200 × 2.0 / 0.015625) = 25600。
 * 72 bpm 的周期 833 ms；FIFO 100 样本/s，节拍检测量化到 10 ms，所以读出在 70..74 bpm。
 */
async function ppgCase(fqbn, sda, scl) {
  const r = await run('ppg_max30102', fqbn, {
    devices: [{ id: 'hr', type: 'max30102', pins: { sda, scl }, bpm: 72, spo2: 98, perfusion: 0.4 }],
  }, '7s');
  assert.match(r.serial, /sensor-ok/);
  assert.match(r.serial, /temp=30\.00/);
  const [, ir, red] = r.serial.match(/ir=(\d+) red=(\d+)/).map(Number);
  assert.ok(ir <= 99200 && ir >= 99200 * (1 - 0.004), `ir=${ir}`);
  assert.ok(red <= 25600 && red >= 25600 * (1 - 0.004 * 0.48), `red=${red}`);
  const bpms = [...r.serial.matchAll(/beat bpm=([\d.]+)/g)].map((m) => Number(m[1]));
  const steady = bpms.slice(-3);
  assert.equal(steady.length, 3, r.serial.slice(-600));
  for (const b of steady) assert.ok(b >= 70 && b <= 74, `bpm ${bpms.join(', ')}`);
  assert.deepEqual(r.devices.hr.state.channels, ['red', 'ir', 'none']);
  return r;
}

test('UNO: SparkFun MAX3010x begins, reads IR/Red and detects the heartbeat', { skip: !enabled }, async () => {
  await ppgCase('arduino:avr:uno', 'A4', 'A5');
});

/* 预置 EEPROM[100]=7；每次上电 boots 加一、[100] 加一；100 ms 断电后再上电，内容保留 */
test('UNO: EEPROM get/put/read/update/write survive a power cycle and start from the preset', { skip: !enabled }, async () => {
  const r = await run('eeprom_persist', 'arduino:avr:uno', {
    devices: [], stimuli: [{ at: '300ms', power: false }, { at: '400ms', power: true }],
  }, '700ms', { eeprom: [{ at: 100, data: [7] }] });
  assert.match(r.serial, /boots=1 b100=7 len=1024/);
  assert.match(r.serial, /boots=2 b100=8 len=1024/);
  const bytes = Buffer.from(r.eeprom.hex, 'hex');
  assert.equal(bytes.length, 1024);
  /* magic 0xC0FFEE42、boots=2（小端）、1.5f = 0x3FC00000 */
  assert.deepEqual([...bytes.subarray(0, 10)], [0x42, 0xee, 0xff, 0xc0, 0x02, 0x00, 0x00, 0x00, 0xc0, 0x3f]);
  assert.equal(bytes[100], 9);
  assert.equal(bytes[200], 0x5a);
  assert.equal(bytes[10], 0xff, 'untouched bytes stay erased');
});

/*
 * 预期值按 ATmega328P 数据手册与 Arduino 核心 wiring.c 的定时器配置独立算出（64 分频，16 MHz）：
 * Timer0 快速 PWM（D5 = OC0B、D6 = OC0A）：f = 16 MHz / (64 × 256) = 976.5625 Hz，非反相高电平 OCR+1 个计数：
 *   analogWrite(5, 64) → 65/256 = 25.390625 %；analogWrite(6, 191) → 192/256 = 75 %。
 * 相位修正 PWM（D10 = OC1B 8 位、D3 = OC2B）：f = 16 MHz / (64 × 510) = 490.196 Hz，占空比 OCR/255：192 → 75.294 %，64 → 25.098 %。
 * analogWrite(255) 在 Arduino 核心里是 digitalWrite(HIGH)，常高 100 %。
 * 容差来自引擎的时间分辨率：avr8js 在每条指令结束后才处理定时器事件，边沿时刻最多晚一条指令（≤ 5 个周期 ≈ 0.31 µs），
 * 量的是单个周期，所以频率容差 f²·0.31 µs（976.56 Hz → 0.3，490.2 Hz → 0.08，取 0.5 / 0.2），占空比容差 0.1 个百分点；
 * 快速 PWM 少一个计数时是 64/256 = 25.00 %、191/256 = 74.61 %，都在容差之外。
 */
test('UNO: analogWrite/digitalWrite drive TB6612FNG and DRV8833 through their truth tables', { skip: !enabled }, async () => {
  const r = await run('motor_bridge', 'arduino:avr:uno', {
    devices: [
      { id: 'tb', type: 'h-bridge', chip: 'tb6612fng', pins: { ain1: 'D7', ain2: 'D8', pwma: 'D5', bin1: 'D2', bin2: 'D4', pwmb: 'D6', stby: 'D9' } },
      { id: 'drv', type: 'h-bridge', chip: 'drv8833', pins: { ain1: 'D10', ain2: 'D12', bin1: 'D3', bin2: 'D13' } },
    ],
    expect: [
      { at: '250ms', device: 'tb', path: 'a.direction', equals: 'forward' },
      { at: '250ms', device: 'tb', path: 'a.dutyPct', near: [25.39, 0.1] },
      { at: '250ms', device: 'tb', path: 'a.frequencyHz', near: [976.56, 0.5] },
      { at: '250ms', device: 'tb', path: 'b.direction', equals: 'reverse' },
      { at: '250ms', device: 'tb', path: 'b.dutyPct', near: [75, 0.1] },
      { at: '250ms', device: 'tb', path: 'b.frequencyHz', near: [976.56, 0.5] },
      { at: '250ms', device: 'drv', path: 'a.direction', equals: 'forward' },
      { at: '250ms', device: 'drv', path: 'a.dutyPct', near: [75.29, 0.1] },
      { at: '250ms', device: 'drv', path: 'a.frequencyHz', near: [490.2, 0.2] },
      { at: '250ms', device: 'drv', path: 'b.direction', equals: 'forward' },
      { at: '250ms', device: 'drv', path: 'b.dutyPct', near: [25.1, 0.1] },
      { at: '250ms', device: 'drv', path: 'b.frequencyHz', near: [490.2, 0.2] },
      { device: 'tb', path: 'a.direction', equals: 'brake' },
      { device: 'tb', path: 'a.dutyPct', equals: 0 },
      { device: 'tb', path: 'b.direction', equals: 'reverse' },
      { device: 'tb', path: 'b.dutyPct', equals: 100 },
    ],
  }, '500ms');
  for (const c of r.checks) assert.equal(c.ok, true, JSON.stringify(c));
});

/* ESP32-C3（esp-emu + 固件替身）：同样的库走 HAL 替身的 I2C；平台下载较大，ITERB_E2E_ESP=1 时才跑 */
test('ESP32-C3: RTClib on DS3231 and SparkFun MAX3010x through the HAL shim', { skip: !enabled || !ESP }, async () => {
  await rtcCase('esp32:esp32:esp32c3', '8', '9');
  await ppgCase('esp32:esp32:esp32c3', '8', '9');
});

/*
 * TM1637（avishorp TM1637Display 1.2.0）：库只靠 pinMode 切 OUTPUT/INPUT 位翻转，高电平来自模块上拉，第 9 个时钟读 ACK。
 * 预期值按库源码算出：showNumberDecEx(1234, 0b01000000, true) 的冒号位落在第二位 → "12:34"；showNumberDec(-42) 不补零，
 * 第二位是负号、第一位空白 → " -42"；showNumberHexEx(0xbeef) → "bEEF"。每次 setSegments 是三个事务共 7 个字节（数据命令、地址 + 4 字节、显示控制），
 * 三次共 21 次应答、12 个显示字节。亮度：setBrightness(5) → 0x8D，setBrightness(2) → 0x8A，setBrightness(7, false) → 0x87（关显示）。
 */
async function tm1637Case(fqbn, clk, dio) {
  const shown = [];
  const r = await run('tm1637_display', fqbn, { devices: [{ id: 'disp', type: 'tm1637', pins: { clk, dio } }] }, '1500ms', {
    onDeviceEvent: (e) => { if (e.device === 'disp' && e.kind === 'segments') shown.push(e.data); },
  });
  assert.match(r.serial, /phase=off/);
  const phases = shown.filter((d, i) => i === 0 || d.text !== shown[i - 1].text || d.on !== shown[i - 1].on).map((d) => [d.text, d.on, d.brightness]);
  assert.deepEqual(phases.slice(-3), [['12:34', true, 5], [' -42', true, 2], ['bEEF', false, 7]], JSON.stringify(shown));
  const s = r.devices.disp.state;
  assert.deepEqual([s.text, s.colon, s.on, s.brightness, s.writes, s.acks], ['bEEF', false, false, 7, 12, 21]);
  assert.deepEqual(s.segments, [0x7c, 0x79, 0x79, 0x71]);
  return r;
}

test('UNO: avishorp TM1637Display bit-bangs a TM1637 through pinMode and its pull-ups', { skip: !enabled }, async () => {
  const r = await tm1637Case('arduino:avr:uno', 'D2', 'D3');
  assert.equal(r.devices.disp.level, 'device');
});

test('ESP32-C3: avishorp TM1637Display through the HAL shim (pinMode frames, digitalRead of the ACK)', { skip: !enabled || !ESP }, async () => {
  const r = await tm1637Case('esp32:esp32:esp32c3', 'GPIO4', 'GPIO5');
  assert.deepEqual([r.devices.disp.level, r.devices.disp.via], ['device', 'hal-shim']);
});

/*
 * 描述文件设备（sht3x、bh1750）在真实库下的读数。预期值独立算出：
 * SHT3x 4.13 节 S_T = round((T + 45) / 175 × 65535)、S_RH = round(RH / 100 × 65535)；Adafruit SHT31 2.2.2 用整数换算 ((4375·S_T) >> 14 − 4500) / 100、((625·S_RH) >> 12) / 100。
 * BH1750 计数 = floor(lux × 1.2 × MTreg/69 × (H2 ? 2 : 1))（L 量化到 4），claws BH1750 读数 = 计数 × 69/MTreg ÷ (H2 ? 2 : 1) ÷ 1.2（单精度）。
 * 时间线：r1/r2 在 1.5 s 的 set 之前，r3 之后；照度 1.7 s 改 54321、2.3 s 改 0.7，r4/r5、r6.. 读到的是改后完整积分窗口的结果。
 * 迁移成描述文件前后，同一固件在 UNO 与 ESP32-S3 上的串口输出逐字相同（迁移时比对过，那时还没有 TMP102 一段），这里锁住的是按手册算出的值。
 */
const shtT = (t) => (((4375 * Math.round(((t + 45) / 175) * 65535)) >> 14) - 4500) / 100;
const shtH = (h) => ((625 * Math.round((h / 100) * 65535)) >> 12) / 100;
const luxOf = (lux, { mt = 69, h2 = false, step = 1 } = {}) => {
  const counts = Math.floor((lux * 1.2 * mt * (h2 ? 2 : 1)) / 69 / step) * step;
  /* 库里是单精度浮点：逐步按 float 舍入 */
  const f = Math.fround;
  let level = f(Math.min(counts, 65535));
  if (mt !== 69) level = f(level * f(69 / mt));
  if (h2) level = f(level / 2);
  return f(level / f(1.2));
};

/* 刺激是按固件自己的时间线排的（r3 读到 1.5 s 的 set、1.7 s 改照度之前积分完）。UNO 低熔丝 0xFF 上电后先被复位按住 16K CK + 14 CK + 65 ms
   （HOST_CONTRACT §4.1 boot.startup，只在 AVR），固件时间 = 宿主时刻 − 这段时间，所以 UNO 上刺激整体后移同样的量；ESP32 没有这段 */
const AVR_RESET_MS = ((16384 + 14) / 16 + 65000) / 1000;

async function cmdSensorsCase(fqbn, sda, scl) {
  const reset = fqbn.startsWith('arduino:avr:') ? AVR_RESET_MS : 0;
  const fw = (ms) => ms + reset;
  const r = await run('i2c_cmd_sensors', fqbn, {
    devices: [
      { id: 'th', type: 'sht3x', pins: { sda, scl }, temperature: 23.45, humidity: 41.7 },
      { id: 'lx', type: 'bh1750', pins: { sda, scl }, lux: 321.5 },
      { id: 'tp', type: 'tmp102', pins: { sda, scl }, temperature: 21.3 },
    ],
    stimuli: [
      { at: fw(1500), device: 'th', action: 'set', temperature: -12.3, humidity: 88.8 },
      { at: fw(1700), device: 'lx', action: 'set', lux: 54321 },
      { at: fw(2300), device: 'lx', action: 'set', lux: 0.7 },
      { at: fw(1500), device: 'tp', action: 'set', temperature: -7.7 },
    ],
  }, '4s');
  if (reset) assert.ok(Math.abs(r.boot.startup.powerOns[0].runAt - reset * 1000) < 1e-6, `reset released at ${r.boot.startup.powerOns[0].runAt} us`);
  const num = (re) => Number(r.serial.match(re)?.[1]);
  const near = (re, want, digits) => assert.ok(Math.abs(num(re) - want) <= 0.5 * 10 ** -digits + 1e-9, `${re} → ${num(re)}, want ${want}\n${r.serial}`);
  assert.match(r.serial, /sht=1\r?\nstatus=0x8010\r?\nboth=1/);
  near(/both=1 t=(-?[\d.]+)/, shtT(23.45), 4);
  near(/both=1 t=[-\d.]+ h=([\d.]+)/, shtH(41.7), 4);
  assert.match(r.serial, /heater=1\r?\nheater=0\r?\nbh=1/);
  near(/\nh=([\d.]+)/, luxOf(321.5), 3);
  near(/mt138=([\d.]+)/, luxOf(321.5, { mt: 138 }), 3);
  near(/h2=([\d.]+)/, luxOf(321.5, { h2: true }), 3);
  near(/\nl=([\d.]+)/, luxOf(321.5, { step: 4 }), 3);
  near(/r2 t=(-?[\d.]+)/, shtT(23.45), 4);
  near(/r3 t=(-?[\d.]+)/, shtT(-12.3), 4);
  near(/r3 t=[-\d.]+ h=([\d.]+)/, shtH(88.8), 4);
  near(/r3 .* lux=([\d.]+)/, luxOf(321.5), 3);
  near(/r5 .* lux=([\d.]+)/, luxOf(54321), 3);
  near(/r8 .* lux=([\d.]+)/, luxOf(0.7), 3);
  assert.deepEqual(r.devices.th.state.raw, { temperature: Math.round((-12.3 + 45) / 175 * 65535), humidity: Math.round(88.8 / 100 * 65535) });
  assert.equal(r.devices.th.state.reads, r.devices.th.state.measurements);
  assert.equal(r.devices.lx.state.mode, 'H');
  assert.equal(r.devices.lx.state.continuous, true);
  assert.equal(r.devices.lx.state.raw, 0);
  /* TMP102（SBOS397I 6.3.1 节）：21.3 °C → round(21.3 / 0.0625) = 341 = 155h → 1550h；−7.7 °C → −123 → F85h → F850h；配置上电值 60A0h */
  assert.match(r.serial, /tmpcfg=0x60A0/);
  assert.match(r.serial, /r1 .* tmp=0x1550/);
  assert.match(r.serial, /r8 .* tmp=0xF850/);
  return r;
}

test('UNO: descriptor-driven sht3x, bh1750 and tmp102 under Adafruit SHT31, claws BH1750 and raw Wire', { skip: !enabled }, async () => {
  await cmdSensorsCase('arduino:avr:uno', 'A4', 'A5');
});

test('ESP32-S3: descriptor-driven sht3x, bh1750 and tmp102 through the HAL shim', { skip: !enabled || !ESP }, async () => {
  await cmdSensorsCase('esp32:esp32:esp32s3', 'GPIO8', 'GPIO9');
});

/* 第二批描述文件设备：期望字节按各数据手册公式独立算出（与 described-sensors.test.mjs 同源，不从模型输出回填） */
function crc31(bytes) {
  let crc = 0xff;
  for (const b of bytes) { crc ^= b; for (let i = 0; i < 8; i++) crc = crc & 0x80 ? ((crc << 1) ^ 0x31) & 0xff : (crc << 1) & 0xff; }
  return crc;
}
const hx = (bytes) => bytes.map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join('');
const w16 = (v) => [v >> 8, v & 0xff];

test('UNO: second-batch descriptors (sht4x, hdc1080, ads1115, ina3221, adxl345) under raw Wire', { skip: !enabled }, async () => {
  const sda = 'A4'; const scl = 'A5';
  const r = await run('i2c_reg_sensors', 'arduino:avr:uno', {
    devices: [
      { id: 'sht', type: 'sht4x', pins: { sda, scl }, temperature: 21.3, humidity: 47.5 },
      { id: 'hdc', type: 'hdc1080', pins: { sda, scl }, temperature: 25, humidity: 40 },
      { id: 'adc', type: 'ads1115', pins: { sda, scl }, ain0: 1.5 },
      { id: 'ina', type: 'ina3221', pins: { sda, scl }, address: '0x41', amps1: -0.8, volts1: 12 },
      { id: 'acc', type: 'adxl345', pins: { sda, scl }, x: -10, y: 3, z: 1 },
    ],
  }, '1s');
  const st = Math.round(((21.3 + 45) / 175) * 65535); const srh = Math.round(((47.5 + 6) / 125) * 65535);
  const word = (v) => [...w16(v), crc31(w16(v))];
  assert.match(r.serial, /sht-early=0\r?\n/, r.serial);
  assert.match(r.serial, new RegExp(`sht=${hx([...word(st), ...word(srh)])}\r?\n`), r.serial);
  assert.match(r.serial, /hdc-id=54491050/);
  assert.match(r.serial, /hdc-early=0\r?\n/);
  const ht = Math.round(((25 + 40) / 165) * 65536 / 4) * 4; const hrh = Math.round((40 / 100) * 65536 / 4) * 4;
  assert.match(r.serial, new RegExp(`hdc=${hx([...w16(ht), ...w16(hrh)])}\r?\n`));
  assert.match(r.serial, /ads-cfg=8583/);
  assert.match(r.serial, new RegExp(`ads=${hx(w16(Math.round(1.5 / 4.096 * 32768)))}\r?\n`));
  assert.match(r.serial, /ina-id=54493220/);
  assert.match(r.serial, new RegExp(`ina=C180${hx(w16(Math.round(12 / 0.008) * 8))}\r?\n`), 'SBOS576C example: −80 mV = C180h');
  assert.match(r.serial, /adxl-id=E5/);
  const le = (v) => [(v + 65536) & 0xff, ((v + 65536) >> 8) & 0xff];
  assert.match(r.serial, new RegExp(`adxl=${hx([...le(-2560), ...le(768), ...le(256)])}\r?\n`));
  assert.match(r.serial, /done/);
});

/* ESP32-C3：OneWire 库的公开方法被替身接管成逻辑时隙。两只探头一条总线：搜索出两个地址、上电暂存器是 0550h（85 °C）、
 * 不阻塞的转换按 12 位 750 ms 固件时间完成、按地址读到各自温度；结果的 level/via 说明走的是接管路径 */
test('ESP32-C3: OneWire + DallasTemperature read two DS18B20 probes through the 1-Wire takeover', { skip: !(enabled && ESP) }, async () => {
  const r = await run('temp_ds18b20', 'esp32:esp32:esp32c3', {
    devices: [{ id: 't', type: 'ds18b20', pins: { dq: 'GPIO4' }, count: 2, serial: 0x1234, temperature: 31.5 }],
    stimuli: [{ at: 0, device: 't', action: 'set', sensor: 1, temperature: 40 }],
  }, '4s', { until: 'DONE' });
  assert.match(r.serial, /count=2/);
  assert.match(r.serial, /addr0=28341200000000D0/);
  assert.match(r.serial, /boot0-raw=5,50/);
  const conv = Number(/conv-ms=(\d+)/.exec(r.serial)[1]);
  assert.ok(conv >= 750 && conv < 800, `conversion took ${conv} ms of firmware time`);
  assert.match(r.serial, /t0=31\.50/);
  assert.match(r.serial, /t1=40\.00/);
  const at = (re) => r.serialTimeline.segments.find((l) => re.test(l.text)).us;
  assert.ok(at(/^t0=/) - at(/^count=/) >= 750_000, 'readings come after the 750 ms conversion in firmware time');
  assert.equal(r.devices.t.via, 'onewire-library-takeover');
  assert.equal(r.devices.t.level, 'device');
});
