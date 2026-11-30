import { i2c, BUSIO } from '../lib/batch-b-common.mjs';

// MCP23017（BANK=0）：GPA0 输出接 MCU G0，GPB0 输入（内部上拉）由 MCU G1 驱动。最后 GPA0 写低：IODIRA 0xFE、OLATA 0x00
export default {
  model: 'mcp23017',
  library: { name: 'Adafruit MCP23017 Arduino Library', version: '2.3.2', why: 'Adafruit 官方 MCP23X17 驱动，库管理器 MCP23017 下载最多的库；依赖 BusIO' },
  libs: ['Adafruit MCP23017 Arduino Library@2.3.2', BUSIO],
  monitor: 'i2c',
  device: (p) => ({ type: 'mcp23017', pins: { ...i2c(p), gpa0: p.G0, gpb0: p.G1 } }),
  expect: { first: [0, 1, 0, 1] },
  tol: [0, 0, 0, 0],
  checks: () => [{ device: 'part', path: 'directionA', equals: 0xfe }, { device: 'part', path: 'latchA', equals: 0 }],
  duration: '4s',
};
