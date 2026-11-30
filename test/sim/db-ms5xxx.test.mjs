/**
 * [INPUT]: 依赖 test/sim/described-harness 的手动时钟外设世界与 devices/described/ms5xxx 的描述文件；不需要固件、工具链与网络。
 * [OUTPUT]: 离线回归（scripts/descriptor-pipeline 第 4 步）：MS5611、MS5803-01BA、MS5803-14BA、MS5837-30BA、MS5837-02BA 的地址、复位与 PROM（CRC-4 用 AN520 例题核对）、
 *           命令表、转换时间、ADC 读 0 的三种情形、物理量 → D1/D2 → 手册整数换算的往返（一个 LSB 以内，覆盖低温/极低温/高温各支）。
 * [POS]: test/sim 的描述文件批量证据，npm test 必跑；正向换算按各手册流程图用 BigInt 整数独立写出（先用手册例题核对），不从模型输出回填。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { compileDescriptor } from '../../src/sim/devices/described/engine.mjs';
import { DESCRIPTORS } from '../../src/sim/devices/described/index.mjs';
import { crc4 } from '../../src/sim/devices/described/ms5xxx.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { be16, one } from './described-harness.mjs';

const catalog = describeDevices();
const B = BigInt;
/* 手册流程图的整数除以 2^n 是向下取整（MS5837-30BA 例题：dT = −5962 → TEMP = 1981，向零截断会得 1982） */
const div = (a, b) => { const q = a / b; return q * b > a ? q - 1n : q; };

/* 各手册的流程图：C1..C6（Example / Typical 列）、OFF/SENS/P 的 2 的幂、二阶补偿，单位 P 的 LSB（mbar） */
const PARTS = {
  ms5611: { chips: ['MS5611-01BA03', 'MS5611-01BA'], addr: 0x77, alt: 0x76, c: [40127, 36924, 23317, 23282, 33464, 28312], a: 16, b: 7, cc: 15, d: 8, e: 15, lsb: 0.01, words: 8, osr: [540, 1060, 2080, 4130, 8220], reset: 2800,
    example: { d1: 9085466, d2: 8569150, temp: 2007, p: 100009 }, t: [-40, 85], p: [10, 1200],
    second(temp, dT) {
      if (temp >= 2000n) return [0n, 0n, 0n];
      let off2 = div(5n * (temp - 2000n) ** 2n, 2n); let sens2 = div(5n * (temp - 2000n) ** 2n, 4n);
      if (temp < -1500n) { off2 += 7n * (temp + 1500n) ** 2n; sens2 += div(11n * (temp + 1500n) ** 2n, 2n); }
      return [div(dT * dT, 2n ** 31n), off2, sens2];
    } },
  'ms5803-01ba': { chips: ['MS5803-01BA'], addr: 0x77, alt: 0x76, c: [40127, 36924, 23317, 23282, 33464, 28312], a: 16, b: 7, cc: 15, d: 8, e: 15, lsb: 0.01, words: 8, osr: [540, 1060, 2080, 4130, 8220], reset: 2800,
    example: { d1: 9085466, d2: 8569150, temp: 2007, p: 100009 }, t: [-40, 85], p: [10, 1300],
    second(temp, dT) {
      if (temp >= 2000n) return [0n, 0n, temp >= 4500n ? -div((temp - 4500n) ** 2n, 8n) : 0n];
      let sens2 = div(7n * (temp - 2000n) ** 2n, 8n);
      if (temp < -1500n) sens2 += 2n * (temp + 1500n) ** 2n;
      return [div(dT * dT, 2n ** 31n), 3n * (temp - 2000n) ** 2n, sens2];
    } },
  'ms5803-14ba': { chips: ['MS5803-14BA'], addr: 0x76, alt: 0x77, c: [46546, 42845, 29751, 29457, 32745, 29059], a: 16, b: 7, cc: 15, d: 8, e: 15, lsb: 0.1, words: 8, osr: [540, 1060, 2080, 4130, 8220], reset: 2800,
    example: { d1: 4311550, d2: 8387300, temp: 2015, p: 10005 }, t: [-40, 85], p: [0, 14000],
    second(temp, dT) {
      if (temp >= 2000n) return [div(7n * dT * dT, 2n ** 37n), div((temp - 2000n) ** 2n, 16n), 0n];
      let off2 = div(3n * (temp - 2000n) ** 2n, 2n); let sens2 = div(5n * (temp - 2000n) ** 2n, 8n);
      if (temp < -1500n) { off2 += 7n * (temp + 1500n) ** 2n; sens2 += 4n * (temp + 1500n) ** 2n; }
      return [div(3n * dT * dT, 2n ** 33n), off2, sens2];
    } },
  'ms5837-30ba': { chips: ['MS5837-30BA', 'MS5837-30BA01'], addr: 0x76, c: [34982, 36352, 20328, 22354, 26646, 26146], a: 16, b: 7, cc: 15, d: 8, e: 13, lsb: 0.1, words: 7, osr: [540, 1060, 2080, 4130, 8220, 16440], reset: 0,
    example: { d1: 4958179, d2: 6815414, temp: 1981, p: 39998 }, t: [-20, 85], p: [0, 30000],
    second(temp, dT) {
      if (temp >= 2000n) return [div(2n * dT * dT, 2n ** 37n), div((temp - 2000n) ** 2n, 16n), 0n];
      let off2 = div(3n * (temp - 2000n) ** 2n, 2n); let sens2 = div(5n * (temp - 2000n) ** 2n, 8n);
      if (temp < -1500n) { off2 += 7n * (temp + 1500n) ** 2n; sens2 += 4n * (temp + 1500n) ** 2n; }
      return [div(3n * dT * dT, 2n ** 33n), off2, sens2];
    } },
  'ms5837-02ba': { chips: ['MS5837-02BA', 'MS5837-02BA01'], addr: 0x76, c: [46372, 43981, 29059, 27842, 31553, 28165], a: 17, b: 6, cc: 16, d: 7, e: 15, lsb: 0.01, words: 7, osr: [560, 1100, 2170, 4320, 8610, 17200], reset: 0,
    example: { d1: 6465444, d2: 8077636, temp: 2000, p: 110002 }, t: [-40, 85], p: [10, 2000],
    second(temp, dT) {
      if (temp >= 2000n) return [0n, 0n, 0n];
      return [div(11n * dT * dT, 2n ** 35n), div(31n * (temp - 2000n) ** 2n, 8n), div(63n * (temp - 2000n) ** 2n, 32n)];
    } },
};

/* 手册流程图的正向整数换算：返回 [TEMP（0.01 °C）, P（LSB）]，first = 只算一阶 */
function forward(part, d1, d2, first = false) {
  const [C1, C2, C3, C4, C5, C6] = part.c.map(B);
  const dT = B(d2) - C5 * 256n;
  let temp = 2000n + div(dT * C6, 2n ** 23n);
  let off = C2 * 2n ** B(part.a) + div(C4 * dT, 2n ** B(part.b));
  let sens = C1 * 2n ** B(part.cc) + div(C3 * dT, 2n ** B(part.d));
  if (!first) { const [t2, off2, sens2] = part.second(temp, dT); temp -= t2; off -= off2; sens -= sens2; }
  return [Number(temp), Number(div(div(B(d1) * sens, 2n ** 21n) - off, 2n ** B(part.e)))];
}

async function convert(s, addr, cmd, us) {
  assert.ok(s.write(addr, [cmd]));
  s.advance(us);
  assert.ok(s.write(addr, [0x00]));
  const [h, m, l] = s.read(addr, 3);
  return (h << 16) | (m << 8) | l;
}

test('ms5611: AN520 CRC-4 example (0x3132..0x4500 → 0xB)', () => {
  assert.equal(crc4([0x3132, 0x3334, 0x3536, 0x3738, 0x3940, 0x4142, 0x4344, 0x4500], 'word7'), 0xb);
});

for (const [type, part] of Object.entries(PARTS)) {
  test(`${type}: datasheet example D1/D2 → TEMP/P checks the independent forward conversion`, () => {
    const [temp, p] = forward(part, part.example.d1, part.example.d2, true);
    assert.equal(temp, part.example.temp);
    assert.ok(Math.abs(p - part.example.p) <= 1, `${p} vs ${part.example.p}`);
  });

  test(`${type}: catalog chips, address, reset then PROM with C1..C6 and a valid CRC-4`, async () => {
    assert.deepEqual(compileDescriptor(DESCRIPTORS[type]).problems, []);
    assert.deepEqual(catalog.find((d) => d.type === type).chips, part.chips);
    const s = await one(type);
    assert.equal(s.read(part.addr, 2), null, 'no answer before a command');
    assert.ok(s.write(part.addr, [0x1e]));
    s.advance(part.reset);
    const words = [];
    for (let k = 0; k < part.words; k++) { assert.ok(s.write(part.addr, [0xa0 + 2 * k])); const [h, l] = s.read(part.addr, 2); words.push((h << 8) | l); }
    assert.deepEqual(words.slice(1, 7), part.c);
    const layout = part.words === 8 ? 'word7' : 'word0';
    assert.equal(layout === 'word7' ? words[7] & 0xf : words[0] >> 12, crc4(words, layout));
    if (part.words === 7) {
      assert.equal((words[0] >> 5) & 0x7f, 0, 'product type bits [11:5] = 0000000 (-30BA01 / -02BA01)');
      assert.ok(s.write(part.addr, [0xae]));
      assert.equal(s.state().unmodeled, 1, '0xAE is not in the MS5837 command table');
    } else assert.equal(s.state().unmodeled, 0);
    if (part.alt !== undefined) { const t = await one(type, { address: `0x${part.alt.toString(16)}` }); assert.ok(t.write(part.alt, [0x1e])); }
  });

  test(`${type}: conversion takes the table time per OSR; ADC reads 0 before, after a repeat and during a conversion`, async () => {
    const s = await one(type);
    s.write(part.addr, [0x1e]); s.advance(part.reset);
    assert.ok(s.write(part.addr, [0x00]));
    assert.deepEqual(s.read(part.addr, 3), [0, 0, 0], 'no conversion yet');
    for (const [i, us] of part.osr.entries()) {
      assert.ok(s.write(part.addr, [0x50 + 2 * i]));
      s.advance(us - 1);
      assert.equal(s.state().converting, true, `OSR index ${i}`);
      s.advance(1);
      assert.equal(s.state().converting, false);
      assert.ok(s.write(part.addr, [0x00]));
      assert.notDeepEqual(s.read(part.addr, 3), [0, 0, 0]);
      assert.ok(s.write(part.addr, [0x00]));
      assert.deepEqual(s.read(part.addr, 3), [0, 0, 0], 'repeated ADC read gives 0');
    }
    assert.ok(s.write(part.addr, [0x48]));
    assert.ok(s.write(part.addr, [0x00]));
    assert.deepEqual(s.read(part.addr, 3), [0, 0, 0], 'ADC read during a conversion gives 0');
    assert.ok(s.write(part.addr, [0x58]));
    assert.equal(s.state().unmodeled, 2, 'read during conversion and a second conversion command are unmodeled');
  });

  test(`${type}: injected temperature and pressure read back through the datasheet integer math within one LSB`, async () => {
    const [t0, t1] = part.t; const [p0, p1] = part.p;
    const temps = [t0, -17.3, -2.5, 12.34, 19.99, 20, 25.6, 44.9, 50.2, t1].filter((t) => t >= t0 && t <= t1);
    const pressures = [Math.max(p0, 10), (p0 + p1) / 2, 1013.25, p1];
    for (const temperature of temps) {
      for (const pressure of pressures) {
        const s = await one(type, { temperature, pressure });
        s.write(part.addr, [0x1e]); s.advance(part.reset);
        const d1 = await convert(s, part.addr, 0x48, 10000);
        const d2 = await convert(s, part.addr, 0x58, 10000);
        const [temp, p] = forward(part, d1, d2);
        assert.ok(Math.abs(temp - Math.round(temperature * 100)) <= 1, `${type} ${temperature} °C ${pressure} mbar: TEMP ${temp}`);
        assert.ok(Math.abs(p - Math.round(pressure / part.lsb)) <= 1, `${type} ${temperature} °C ${pressure} mbar: P ${p}`);
        assert.ok(d1 > 0 && d1 < 0xffffff && d2 > 0 && d2 < 0xffffff, 'codes inside 24 bits');
      }
    }
  });
}

test('ms5611: commands are dropped for the 2.8 ms reload after reset; PROM read before reset is unmodeled', async () => {
  const s = await one('ms5611');
  assert.ok(s.write(0x77, [0xa2]));
  assert.deepEqual(s.read(0x77, 2), be16(40127));
  assert.equal(s.state().unmodeled, 1);
  s.write(0x77, [0x1e]);
  s.advance(2799);
  assert.ok(s.write(0x77, [0xa2]));
  assert.equal(s.read(0x77, 2), null, 'command dropped during reload');
  assert.equal(s.state().ignored, 1);
  s.advance(1);
  assert.ok(s.write(0x77, [0xa2]));
  assert.deepEqual(s.read(0x77, 2), be16(40127));
  s.write(0x77, [0x41]);
  assert.equal(s.state().unmodeled, 2, 'odd conversion code is not in the command table');
});

/* 各型号自己的二阶分支与命令档（名字以设备类型开头，供流水线审计逐型号对上） */
async function codesAt(type, values) {
  const part = PARTS[type];
  const s = await one(type, values);
  s.write(part.addr, [0x1e]); s.advance(part.reset);
  return [await convert(s, part.addr, 0x48, 10000), await convert(s, part.addr, 0x58, 10000)];
}

test('ms5803-01ba: at and above 45 °C the very-high branch subtracts (TEMP − 4500)² / 8 from SENS', async () => {
  const [d1, d2] = await codesAt('ms5803-01ba', { temperature: 70, pressure: 1200 });
  const [, pFirst] = forward(PARTS['ms5803-01ba'], d1, d2, true);
  const [temp, p] = forward(PARTS['ms5803-01ba'], d1, d2);
  assert.equal(temp, 7000);
  assert.ok(Math.abs(p - 120000) <= 1);
  assert.ok(pFirst - 120000 < -100, `first-order alone reads ${pFirst}: the SENS2 term is in the codes`);
});

test('ms5803-14ba: above 20 °C T2 = 7·dT² / 2^37 and OFF2 = (TEMP − 2000)² / 16 are in the codes', async () => {
  const [d1, d2] = await codesAt('ms5803-14ba', { temperature: 80, pressure: 10000 });
  const [tFirst] = forward(PARTS['ms5803-14ba'], d1, d2, true);
  const [temp, p] = forward(PARTS['ms5803-14ba'], d1, d2);
  assert.equal(temp, 8000);
  assert.ok(Math.abs(p - 100000) <= 1);
  assert.ok(tFirst - 8000 >= 5, `first-order TEMP ${tFirst} carries the high-temperature T2`);
});

test('ms5837-30ba: OSR 8192 commands 0x4A / 0x5A convert in the typical 16.44 ms; P has 0.1 mbar LSB (/2^13)', async () => {
  const s = await one('ms5837-30ba', { temperature: 10, pressure: 20000 });
  s.write(0x76, [0x1e]);
  assert.ok(s.write(0x76, [0x4a])); s.advance(16439); assert.equal(s.state().converting, true); s.advance(1);
  s.write(0x76, [0x00]); const [a, b, c] = s.read(0x76, 3); const d1 = (a << 16) | (b << 8) | c;
  const d2 = await convert(s, 0x76, 0x5a, 16440);
  const [temp, p] = forward(PARTS['ms5837-30ba'], d1, d2);
  assert.equal(temp, 1000);
  assert.ok(Math.abs(p - 200000) <= 1);
});

test('ms5837-02ba: the datasheet gives only maximum conversion times; OSR 8192 completes at 17.2 ms', async () => {
  const s = await one('ms5837-02ba');
  s.write(0x76, [0x1e]);
  assert.ok(s.write(0x76, [0x5a])); s.advance(17199); assert.equal(s.state().converting, true); s.advance(1);
  assert.equal(s.state().converting, false);
  assert.equal(s.state().unmodeled, 0);
});
