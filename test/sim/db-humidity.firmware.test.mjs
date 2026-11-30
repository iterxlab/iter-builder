/**
 * [INPUT]: test/sim/described-firmware 的驱动器、各芯片最常用的 Arduino 库（版本钉死在下面）与 sketches/db_<type>/。
 * [OUTPUT]: scripts/descriptor-pipeline 第 3 步的固件证据（温湿度族）：真实库 begin() 成功、读回场景注入的温湿度，在数据手册换算的一个 LSB 以内。
 * [POS]: 描述文件批量的端到端回归（只跑 UNO；ESP32-C3 的替身 Wire/SPI/UART 调用形态各留一项代表（见 test/sim/CLAUDE.md），其余 C3 半边不跑）；ITERB_E2E=1 启用，一次只跑一个文件（内存）；ITERB_DP_ONLY=<type,…> 只跑列出的芯片。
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
const SENSOR = 'Adafruit Unified Sensor@1.1.15';
const set = (values) => [{ device: 'part', action: 'set', ...values }];

/* ---------------- SHTC3：Datasheet Version 4 §5.11；库按 ((4375·ST) >> 14) − 4500 与 (625·SRH) >> 12 取 0.01 单位 ---------------- */
const shtc3 = (t, h) => {
  const st = Math.round(((t + 45) / 175) * 65536); const srh = Math.round((h / 100) * 65536);
  return [((4375 * st) >> 14) - 4500, (625 * srh) >>> 12].map((v) => v / 100);
};
for (const board of [BOARDS.uno]) {
  test(`${board.label}: Adafruit SHTC3 1.0.2 reads the shtc3 descriptor device`, { skip: skip('shtc3') }, async () => {
    const { r, lines } = await runSketch(board, 'shtc3', {
      lockedLibraries: ['Adafruit SHTC3 Library@1.0.2', BUSIO, SENSOR],
      devices: [{ id: 'part', type: 'shtc3', pins: board.i2c, temperature: 23.45, humidity: 41.2 }],
      script: [{ match: /ready1\r?\n/, send: set({ temperature: -12.3, humidity: 87.6 }) }],
    });
    assert.deepEqual(numbers(lines, 'begin'), [1]);
    for (const [tag, t, h] of [['a', 23.45, 41.2], ['b', -12.3, 87.6]]) {
      const [ok, temp, rh] = numbers(lines, tag);
      assert.equal(ok, 1, tag);
      assert.deepEqual([temp, rh], shtc3(t, h), `${tag}: library decode of the datasheet codes`);
      assert.ok(Math.abs(temp - t) <= 0.01 + 175 / 65536 && Math.abs(rh - h) <= 0.01 + 100 / 65536, `${tag}: within one LSB of the injected values`);
    }
    assert.equal(r.devices.part.state.sleeping, true, 'getEvent() ends with the sleep command');
    assert.equal(r.devices.part.state.unmodeled, 0);
  });
}

/* ---------------- DHT20（Aosong DHT20 Data Sheet V1.0）：aht 设备 model dht20；8.1/8.2 节 RH = SRH/2^20 × 100%，T = ST/2^20 × 200 − 50 ---------------- */
const ahtCode = (fraction) => Math.min(2 ** 20 - 1, Math.max(0, Math.round(fraction * 2 ** 20)));
const dht20T = (t) => ahtCode((t + 50) / 200) * 200 / 2 ** 20 - 50;
const dht20H = (h) => ahtCode(h / 100) * 100 / 2 ** 20;
for (const board of [BOARDS.uno]) {
  test(`${board.label}: Rob Tillaart DHT20 0.3.3 reads the aht device as a DHT20 (status 0x18, CRC, 80 ms conversion)`, { skip: skip('dht20') }, async () => {
    const { r, lines } = await runSketch(board, 'dht20', {
      lockedLibraries: ['DHT20@0.3.3'],
      devices: [{ id: 'part', type: 'aht', model: 'dht20', pins: board.i2c, temperature: 23.4, humidity: 41.7 }],
      script: [{ match: /ready1\r?\n/, send: [{ device: 'part', action: 'set', temperature: -12.6, humidity: 88.2 }] }],
      duration: '10s',
    });
    assert.deepEqual(numbers(lines, 'begin'), [1]);
    assert.deepEqual(numbers(lines, 'status'), [0x18]);
    const [rc1, t1, h1] = numbers(lines, 'm1');
    assert.equal(rc1, 0, 'DHT20_OK: CRC8 matched');
    near(t1, dht20T(23.4), 0.0002 + 1e-4, 't1');
    near(h1, dht20H(41.7), 0.0001 + 1e-4, 'h1');
    const [rc2, t2, h2] = numbers(lines, 'm2');
    assert.equal(rc2, 0);
    near(t2, dht20T(-12.6), 0.0002 + 1e-4, 't2');
    near(h2, dht20H(88.2), 0.0001 + 1e-4, 'h2');
    assert.equal(r.devices.part.level, 'device');
    assert.equal(r.devices.part.state.unmodeled, 0);
  });
}

/* ---------------- HTU31D（TE REV3 01/2021）：T = −40 + 165 × S/(2^16 − 1)，RH = 100 × S/(2^16 − 1)，CRC 初值 0x00 ---------------- */
const htu31T = (t) => Math.round((t + 40) / 165 * 65535) * 165 / 65535 - 40;
const htu31H = (h) => Math.round(h / 100 * 65535) * 100 / 65535;
const crc00 = (bytes) => { let c = 0; for (const b of bytes) { c ^= b; for (let i = 0; i < 8; i++) c = c & 0x80 ? ((c << 1) ^ 0x31) & 0xff : (c << 1) & 0xff; } return c; };
for (const board of [BOARDS.uno]) {
  test(`${board.label}: Adafruit HTU31D 1.1.3 reads the htu31d descriptor device`, { skip: skip('htu31d') }, async () => {
    const serial = 0x31d0ab;
    const { r, lines, events } = await runSketch(board, 'htu31d', {
      lockedLibraries: ['Adafruit HTU31D Library@1.1.3', 'Adafruit BusIO@1.17.4', 'Adafruit Unified Sensor@1.1.15', 'Adafruit SH110X@2.1.15', 'Adafruit GFX Library@1.13.0'],
      devices: [{ id: 'part', type: 'htu31d', pins: board.i2c, temperature: 22.7, humidity: 38.4, serial }],
      script: [{ match: /ready1\r?\n/, send: [{ device: 'part', action: 'set', temperature: -15.2, humidity: 91.6 }] }],
    });
    assert.deepEqual(numbers(lines, 'begin'), [1, 0]);
    assert.deepEqual(numbers(lines, 'serial'), [serial * 256 + crc00([0x31, 0xd0, 0xab])], 'the library returns the 24-bit serial and its CRC byte');
    const [ok1, t1, h1] = numbers(lines, 'm1');
    assert.equal(ok1, 1, 'both CRCs match');
    near(t1, htu31T(22.7), 1e-3, 't1'); near(h1, htu31H(38.4), 1e-3, 'h1');
    const [ok2, t2, h2] = numbers(lines, 'm2');
    assert.equal(ok2, 1);
    near(t2, htu31T(-15.2), 1e-3, 't2'); near(h2, htu31H(91.6), 1e-3, 'h2');
    assert.deepEqual(numbers(lines, 'heater'), [1, 1]);
    assert.equal(r.devices.part.level, 'device');
    /* Table 5 gives the soft reset only as a 15 ms maximum; the library waits delay(15), which on UNO covers it: nothing arrives inside the bound */
    assert.deepEqual(events.filter((e) => e.kind === 'unmodeled'), []);
    assert.equal(r.devices.part.state.unmodeled, 0);
  });
}
