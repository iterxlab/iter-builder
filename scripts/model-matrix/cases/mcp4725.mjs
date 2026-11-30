import { i2c, BUSIO } from '../lib/batch-b-common.mjs';

// MCP4725：VOUT = VDD × 码 / 4096，接 MCU ADC0 读回。UNO（VDD 5 V）analogRead 10 位：码 1024/3072/4095 → 256/768/1023；
// ESP（VDD 3.3 V）analogReadMilliVolts：825/2475/3299 mV。期望值随板子不同，用 verify 按板比对。
const WANT = { uno: [256, 768, 1023], c3: [825, 2475, 3299], s3: [825, 2475, 3299] };
const TOL = { uno: 1, c3: 2, s3: 2 };   // UNO：10 位 ADC 一个码的量化；ESP：analogReadMilliVolts 换算取整
export default {
  model: 'mcp4725',
  library: { name: 'Adafruit MCP4725', version: '2.0.2', why: 'Adafruit 官方 MCP4725 驱动，库管理器 MCP4725 主流库；依赖 BusIO' },
  libs: ['Adafruit MCP4725@2.0.2', BUSIO],
  monitor: 'i2c',
  device: (p, board) => ({ type: 'mcp4725', pins: { ...i2c(p), out: p.ADC0 }, vdd: board === 'uno' ? 5 : 3.3 }),
  serial: ['^MM first \\d+ \\d+ \\d+'],
  verify: (r, p, board, tags) => {
    const got = (tags.first ?? []).map(Number);
    const ok = got.length === 3 && WANT[board].every((w, i) => Math.abs(got[i] - w) <= TOL[board]);
    return [{ what: `DAC → ADC readback ${board === 'uno' ? 'counts' : 'mV'}`, ok, detail: `want [${WANT[board]}] ±${TOL[board]} got [${got}]` }];
  },
  checks: () => [{ device: 'part', path: 'code', equals: 4095 }, { device: 'part', path: 'powerDown', equals: 0 }],
  duration: '4s',
};
