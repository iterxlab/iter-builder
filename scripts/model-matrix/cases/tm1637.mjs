export default {
  model: 'tm1637',
  library: { name: 'TM1637', version: '1.2.0', why: 'avishorp TM1637Display（库管理器名 TM1637）：四位 TM1637 数码管模块最常用的库，模块教程普遍使用' },
  libs: ['TM1637@1.2.0'],
  device: (p) => ({ type: 'tm1637', pins: { clk: p.G0, dio: p.G1 } }),
  serial: ['^MM first'],
  // setBrightness(5) → 显示控制 0x8D（开、脉宽档 5）；showNumberDecEx(56, 0b01000000, true) → "00:56"，冒号是 GRID2 的 SEG8
  checks: () => [{ device: 'part', path: 'on', equals: true }, { device: 'part', path: 'brightness', equals: 5 }, { device: 'part', path: 'colon', equals: true }, { device: 'part', path: 'text', equals: '00:56' }],
  duration: '3s',
};
