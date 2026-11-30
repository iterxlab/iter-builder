/**
 * [INPUT]: test/sim/described-firmware 的驱动器、各光照传感器最常用的 Arduino 库（版本钉死在下面）与 sketches/db_<type>/。
 * [OUTPUT]: scripts/descriptor-pipeline 第 3 步的固件证据（光照族）：真实库 begin() 成功（地址可选的芯片另测错误地址失败）、读回场景注入的照度，
 *           原始码等于数据手册换算（一个 LSB 以内），库的 lux 按库自己的公式由这些原始码算出；UNO 每颗都跑；ESP32-C3 只跑 OPT3001（替身 I2C 写指针、STOP 后 requestFrom 多字节读与三字节写的代表，空地址 0x45 的写入 NACK）。
 * [POS]: 描述文件批量的端到端回归；ITERB_E2E=1 启用，一次只跑这一个文件（内存）。ITERB_DP_ONLY=<type,…> 只跑列出的芯片。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { BOARDS, numbers, runSketch } from './described-firmware.mjs';

const enabled = process.env.ITERB_E2E === '1';
const only = process.env.ITERB_DP_ONLY ? new Set(process.env.ITERB_DP_ONLY.split(',')) : null;
const skip = (type) => !enabled || (only !== null && !only.has(type));
const near = (got, want, tol, what) => assert.ok(Math.abs(got - want) <= tol, `${what}: read ${got}, datasheet conversion ${want} (± ${tol})`);
const BUSIO = 'Adafruit BusIO@1.17.4';
const set = (values) => [{ device: 'part', action: 'set', ...values }];
const close = (got, want, what) => assert.ok(Math.abs(got - want) <= Math.max(1e-4, Math.abs(want) * 1e-5), `${what}: printed ${got}, expected ${want}`);

/* ---------------- VEML7700：应用笔记 84323 分辨率表（lx/ct），库的 lux = raw × 0.0036 × (800/IT) × (2/gain)（Adafruit_VEML7700.h MAX_RES） ---------------- */
const VEML_RES = { 100: { 0.125: 0.5376 }, 800: { 2: 0.0042 } };
const vemlCode = (lux, it, gain) => Math.min(65535, Math.round(lux / VEML_RES[it][gain]));
const vemlLibLux = (raw, it, gain) => raw * 0.0036 * (800 / it) * (2 / gain);
for (const board of [BOARDS.uno]) {
  test(`${board.label}: Adafruit VEML7700 2.1.6 reads the veml7700 descriptor device`, { skip: skip('veml7700') }, async () => {
    const { r, lines } = await runSketch(board, 'veml7700', {
      lockedLibraries: ['Adafruit VEML7700 Library@2.1.6', BUSIO],
      devices: [{ id: 'part', type: 'veml7700', pins: board.i2c, lux: 300 }],
      script: [{ match: /ready1\r?\n/, send: set({ lux: 12.5 }) }],
    });
    assert.deepEqual(numbers(lines, 'begin'), [1]);
    const [raw1, lux1, gain1, it1] = numbers(lines, 'a1');
    assert.deepEqual([gain1, it1], [2, 0], 'begin() leaves gain 1/8 (code 2) and 100 ms (code 0)');
    assert.equal(raw1, vemlCode(300, 100, 0.125), r.serial);
    close(lux1, vemlLibLux(raw1, 100, 0.125), 'a1 lux');
    const [raw2, lux2, gain2, it2] = numbers(lines, 'a2');
    assert.deepEqual([gain2, it2], [1, 3]);
    assert.equal(raw2, vemlCode(12.5, 800, 2));
    close(lux2, vemlLibLux(raw2, 800, 2), 'a2 lux');
    assert.equal(r.devices.part.level, 'device');
    assert.equal(r.devices.part.state.unmodeled, 0);
  });
}

/* ---------------- OPT3001：SBOS681C 式 3（lux = 0.01 × 2^E × R），自动量程按文件头的最少假设取装得下的最小 E；库 lux = 0.01 × pow(2, E) × R ---------------- */
const optAuto = (lux) => { for (let e = 0; e < 12; e++) { const m = Math.round(lux / (0.01 * 2 ** e)); if (m <= 4095) return [e, m]; } return [11, 4095]; };
const optManual = (lux, e) => [e, Math.min(4095, Math.round(lux / (0.01 * 2 ** e)))];
for (const board of [BOARDS.uno, BOARDS.c3]) {
  test(`${board.label}: ClosedCube OPT3001 1.1.2 reads the opt3001 descriptor device`, { skip: skip('opt3001') }, async () => {
    const { r, lines } = await runSketch(board, 'opt3001', {
      lockedLibraries: ['ClosedCube OPT3001@1.1.2'],
      devices: [{ id: 'part', type: 'opt3001', pins: board.i2c, lux: 88.8 }],
      script: [{ match: /ready1\r?\n/, send: set({ lux: 52000 }) }, { match: /ready2\r?\n/, send: set({ lux: 1234.5 }) }],
    });
    assert.deepEqual(numbers(lines, 'id'), [0x5449, 0x3001, 0], 'IDs at 0x44; the empty address 0x45 reads 0 (write error)');
    assert.deepEqual(numbers(lines, 'write'), [0]);
    const injected = { r1: 88.8, r2: 52000, r3: 1234.5 };
    for (const [tag, [e, m]] of [['r1', optAuto(88.8)], ['r2', optAuto(52000)], ['r3', optManual(1234.5, 6)]]) {
      const [lux, ge, gm, err] = numbers(lines, tag);
      assert.deepEqual([ge, gm, err], [e, m, 0], tag);
      close(lux, 0.01 * 2 ** e * m, `${tag} lux`);
      assert.ok(Math.abs(lux - injected[tag]) <= 0.01 * 2 ** e / 2 + 1e-3, `${tag}: within half an LSB of the injected value`);
    }
    /* 单次转换后 M 回 00；转换完成置的 CRF 在读配置时读回 1；L = 1 */
    assert.equal(numbers(lines, 'conf')[0], (6 << 12) | (1 << 11) | 0x80 | 0x10);
    assert.equal(r.devices.part.level, 'device');
    assert.equal(r.devices.part.state.unmodeled, 0);
  });
}

/* ---------------- OPT3002：SBOS745A 式 2（功率 = 1.2 nW/cm² × 2^E × R）；没有 OPT3002 专用库，ClosedCube OPT3001 驱动同一寄存器表，断言原始 E/R ---------------- */
const opt3002Auto = (p) => { for (let e = 0; e < 12; e++) { const m = Math.round(p / (1.2 * 2 ** e)); if (m <= 4095) return [e, m]; } return [11, 4095]; };
test(`${BOARDS.uno.label}: ClosedCube OPT3001 1.1.2 reads raw exponent and mantissa from the opt3002 descriptor device`, { skip: skip('opt3002') }, async () => {
  const board = BOARDS.uno;
  const { r, lines } = await runSketch(board, 'opt3002', {
    lockedLibraries: ['ClosedCube OPT3001@1.1.2'],
    devices: [{ id: 'part', type: 'opt3002', pins: board.i2c, irradiance: 384000 }],
    script: [{ match: /ready1\r?\n/, send: set({ irradiance: 4500 }) }],
  });
  assert.deepEqual(numbers(lines, 'id'), [0x5449]);
  assert.deepEqual(numbers(lines, 'p1'), [...opt3002Auto(384000), 0]);
  assert.deepEqual(numbers(lines, 'p2'), [...opt3002Auto(4500), 0]);
  assert.equal(r.devices.part.state.unmodeled, 0);
});

/* ---------------- TSL2561（TAOS059N）：计数 = floor(输入 × 增益 × 积分比例)，满量程 5047/37177/65535 ---------------- */
for (const board of [BOARDS.uno]) {
  test(`${board.label}: Adafruit TSL2561 1.1.3 reads the tsl2561 device`, { skip: skip('tsl2561') }, async () => {
    const { r, lines } = await runSketch(board, 'tsl2561', {
      lockedLibraries: ['Adafruit TSL2561@1.1.3', 'Adafruit Unified Sensor@1.1.15'],
      devices: [{ id: 'part', type: 'tsl2561', pins: board.i2c, ch0: 1234, ch1: 321 }],
      script: [{ match: /ready1\r?\n/, send: [{ device: 'part', action: 'set', ch0: 150, ch1: 40 }] }],
      duration: '10s',
    });
    assert.deepEqual(numbers(lines, 'begin'), [1, 0]);
    assert.deepEqual(numbers(lines, 'm1'), [1234, 321]);
    assert.deepEqual(numbers(lines, 'm2'), [Math.floor(150 * 16 * 81 / 322), Math.floor(40 * 16 * 81 / 322)]);
    assert.equal(r.devices.part.level, 'device');
    assert.equal(r.devices.part.state.unmodeled, 0);
  });
}

/* ---------------- MAX30105（19-8531 Rev 1）：多 LED 模式槽位 1/2/3 = 红/红外/绿，FIFO 每样本 3 × 3 字节、18 位 ---------------- */
for (const board of [BOARDS.uno]) {
  test(`${board.label}: SparkFun MAX3010x 1.1.2 reads red/IR/green FIFO samples from the max30105 device`, { skip: skip('max30105') }, async () => {
    const samples = [{ red: 123456, ir: 200001, green: 77777 }, { red: 1, ir: 262143, green: 0x1abcd }];
    const { r, lines } = await runSketch(board, 'max30105', {
      lockedLibraries: ['SparkFun MAX3010x Pulse and Proximity Sensor Library@1.1.2'],
      devices: [{ id: 'part', type: 'max30105', pins: board.i2c }],
      script: [{ match: /ready1\r?\n/, send: [{ device: 'part', action: 'push', samples }] }],
    });
    assert.deepEqual(numbers(lines, 'begin'), [1]);
    assert.deepEqual(numbers(lines, 'id'), [0x15]);
    assert.deepEqual(numbers(lines, 's0'), [samples[0].red, samples[0].ir, samples[0].green]);
    assert.deepEqual(numbers(lines, 's1'), [samples[1].red, samples[1].ir, samples[1].green]);
    assert.deepEqual(r.devices.part.state.channels, ['red', 'ir', 'green']);
    assert.equal(r.devices.part.level, 'device');
    assert.equal(r.devices.part.state.unmodeled, 0);
  });
}

/* ---------------- AP3216C（Rev0.86）：ALS = round(lux / 分辨率)（0.35 / 0.0788 lux/count），PS / IR 为 10 位原始计数，OBJ 迟滞（默认阈值 512） ---------------- */
for (const board of [BOARDS.uno]) {
  test(`${board.label}: AP3216_WE 1.2.2 reads the ap3216c device`, { skip: skip('ap3216c') }, async () => {
    const { r, lines, events } = await runSketch(board, 'ap3216c', {
      lockedLibraries: ['AP3216_WE@1.2.2'],
      devices: [{ id: 'part', type: 'ap3216c', pins: board.i2c, ambient: 123.4, proximity: 700, ir: 55 }],
      script: [{ match: /ready1\r?\n/, send: [{ device: 'part', action: 'set', ambient: 812, proximity: 300, ir: 12 }] }],
    });
    assert.deepEqual(numbers(lines, 'absent'), [0]);
    const [lx1, ps1, ir1, near1] = numbers(lines, 'm1');
    near(lx1, Math.round(123.4 / 0.35) * 0.35, 1e-3, 'm1 lux'); assert.deepEqual([ps1, ir1, near1], [700, 55, 1]);
    const [lx2, ps2, ir2, near2] = numbers(lines, 'm2');
    near(lx2, Math.round(812 / 0.0788) * 0.0788, 1e-2, 'm2 lux'); assert.deepEqual([ps2, ir2, near2], [300, 12, 0]);
    assert.equal(r.devices.part.level, 'device');
    /* init() writes the mode right after the software reset: those accesses fall inside the 10 ms window and are counted */
    const early = events.filter((e) => e.kind === 'unmodeled');
    assert.ok(early.length > 0 && early.every((e) => /software reset/.test(e.data.reason)), JSON.stringify(early));
    assert.equal(r.devices.part.state.unmodeled, early.length);
  });
}

/* ---------------- APDS-9900 / APDS-9930（AV02-2867EN / AV02-3190EN）：ALS 计数 = floor(每周期输入 × 增益 × 周期数)，接近为原始计数 ---------------- */
for (const [type, id] of [['apds9900', 0x29], ['apds9930', 0x39]]) for (const board of [BOARDS.uno]) {
  test(`${board.label}: Rob Tillaart APDS9900 0.2.1 reads the ${type} device`, { skip: skip(type) }, async () => {
    const { r, lines } = await runSketch(board, 'apds99x0', {
      lockedLibraries: ['APDS9900@0.2.1'],
      devices: [{ id: 'part', type, pins: board.i2c, ch0: 37.5, ch1: 9, proximity: 412 }],
      script: [{ match: /ready1\r?\n/, send: [{ device: 'part', action: 'set', ch0: 3, ch1: 1.25, proximity: 77 }] }],
    });
    assert.deepEqual(numbers(lines, 'begin'), [1]);
    assert.deepEqual(numbers(lines, 'id'), [id]);
    assert.deepEqual(numbers(lines, 'm1'), [Math.floor(37.5 * 16 * 10), 9 * 16 * 10, 412]);
    assert.deepEqual(numbers(lines, 'm2'), [3 * 16 * 10, Math.floor(1.25 * 16 * 10), 77]);
    assert.equal(r.devices.part.level, 'device');
    assert.equal(r.devices.part.state.unmodeled, 0);
  });
}
