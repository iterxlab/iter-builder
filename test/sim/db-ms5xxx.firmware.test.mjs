/**
 * [INPUT]: test/sim/described-firmware 的驱动器、各芯片最常用的 Arduino 库（版本钉死在下面）与 sketches/db_ms5*。
 * [OUTPUT]: scripts/descriptor-pipeline 第 3 步的固件证据：MS5611 / MS5803-01BA（Rob Tillaart MS5611 0.5.2）、MS5803-14BA（SparkFun 1.1.4）、
 *           MS5837-30BA / -02BA（BlueRobotics 1.1.1）真实库 begin()/init() 成功（MS5611 错误地址失败），读回场景注入的温度与气压，
 *           与注入值相差不超过手册换算的一个 LSB（0.01 °C；0.01 或 0.1 mbar）；UNO 每颗都跑（ESP32-C3 的替身 Wire/SPI/UART 调用形态各留一项代表（见 test/sim/CLAUDE.md），其余 C3 半边不跑）。
 * [POS]: 描述文件批量的端到端回归；ITERB_E2E=1 启用，一次只跑这一个文件（内存）。ITERB_DP_ONLY=<type,…> 只跑列出的芯片。
 *        库的已知限制（不是模型问题）：BlueRobotics 1.1.1 的 30BA 高温支 Ti = 2*(dT*dT)/2^37 用 int32 相乘，TEMP > ~21.4 °C 时溢出，所以 30BA 只注入 20 °C 以下；
 *        MS5803-01BA 没有实现它二阶补偿的库，用一阶公式相同的 MS5611 库，只注入 20..45 °C（两者二阶都为 0）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { BOARDS, numbers, runSketch } from './described-firmware.mjs';

const enabled = process.env.ITERB_E2E === '1';
const only = process.env.ITERB_DP_ONLY ? new Set(process.env.ITERB_DP_ONLY.split(',')) : null;
const skip = (type) => !enabled || (only !== null && !only.has(type));
const set = (values) => [{ device: 'part', action: 'set', ...values }];
/* 一个 LSB：手册的 TEMP 0.01 °C、P 0.01 / 0.1 mbar；串口按两位（14BA 气压一位）小数打印，打印的舍入不超过半个 LSB */
const near = (got, want, lsb, what) => assert.ok(Math.abs(got - want) <= lsb * 1.001, `${what}: read ${got}, injected ${want} (± ${lsb})`);

const CASES = [
  { type: 'ms5611', skip: skip('ms5611'), sketch: 'ms5611', lib: ['MS5611@0.5.2'], boards: [BOARDS.uno], lsbP: 0.01, wrongAddress: true,
    values: [{ temperature: 23.45, pressure: 1013.25 }, { temperature: -12.3, pressure: 850.5 }, { temperature: 41.07, pressure: 1100.2 }] },
  { type: 'ms5803-01ba', skip: skip('ms5803-01ba'), sketch: 'ms5803_01ba', lib: ['MS5611@0.5.2'], boards: [BOARDS.uno], lsbP: 0.01, wrongAddress: true,
    values: [{ temperature: 25.31, pressure: 1013.25 }, { temperature: 40.5, pressure: 1250.75 }, { temperature: 21.02, pressure: 702.4 }] },
  { type: 'ms5803-14ba', skip: skip('ms5803-14ba'), sketch: 'ms5803_14ba', lib: ['SparkFun MS5803-14BA Pressure Sensor@1.1.4'], boards: [BOARDS.uno], lsbP: 0.1, address: '0x76',
    values: [{ temperature: 23.45, pressure: 1013.2 }, { temperature: -15.7, pressure: 5000.3 }, { temperature: 60.06, pressure: 12000.7 }] },
  { type: 'ms5837-30ba', skip: skip('ms5837-30ba'), sketch: 'ms5837_30ba', lib: ['BlueRobotics MS5837 Library@1.1.1'], boards: [BOARDS.uno], lsbP: 0.1,
    values: [{ temperature: 12.5, pressure: 2500.4 }, { temperature: -17.5, pressure: 15000.1 }, { temperature: 19.37, pressure: 1013.3 }] },
  { type: 'ms5837-02ba', skip: skip('ms5837-02ba'), sketch: 'ms5837_02ba', lib: ['BlueRobotics MS5837 Library@1.1.1'], boards: [BOARDS.uno], lsbP: 0.01,
    values: [{ temperature: 15.3, pressure: 1013.25 }, { temperature: 30.1, pressure: 1500.55 }, { temperature: -5.5, pressure: 800.02 }] },
];

for (const c of CASES) {
  for (const board of c.boards) {
    test(`${board.label}: ${c.lib[0]} reads the ${c.type} descriptor device`, { skip: c.skip }, async () => {
      const [first, ...later] = c.values;
      const { r, lines } = await runSketch(board, c.sketch, {
        lockedLibraries: c.lib,
        devices: [{ id: 'part', type: c.type, pins: board.i2c, ...(c.address ? { address: c.address } : {}), ...first }],
        script: later.map((v, i) => ({ match: new RegExp(`ready${i + 1}\\r?\\n`), send: set(v) })),
      });
      const begin = numbers(lines, 'begin');
      if (c.wrongAddress) assert.deepEqual(begin, [1, 0], 'begin() at the device address succeeds, at the other address fails');
      else if (c.type.startsWith('ms5837')) assert.deepEqual(begin, [1], 'init() passes the PROM CRC-4 check');
      for (const [i, tag] of ['a', 'b', 'c'].entries()) {
        const row = numbers(lines, tag);
        const [t, p] = row.length === 3 ? row.slice(1) : row;
        if (row.length === 3) assert.equal(row[0], 0, `${tag}: read() result code`);
        near(t, c.values[i].temperature, 0.01, `${tag} temperature`);
        near(p, c.values[i].pressure, c.lsbP, `${tag} pressure`);
      }
      assert.equal(r.devices.part.level, 'device');
      assert.equal(r.devices.part.state.unmodeled, 0);
    });
  }
}
