export default {
  model: '74hc595',
  library: { name: 'Arduino 核心', version: '平台自带', why: '74HC595 的标准写法是核心 shiftOut()（Arduino 官方 ShiftOut 教程）；专用库只是它的包装' },
  libs: [],
  sketch: 'hc595',
  // 两片级联：先移 0x3C 再移 0xA5（MSBFIRST），锁存后第一片 = 0xA5，第二片 = 0x3C；q7s（第二片 Q7'）= 0x3C 的 bit7 = 0
  device: (p) => ({ type: '74hc595', pins: { ds: p.G0, shcp: p.G1, stcp: p.G2, q7s: p.G3 }, count: 2 }),
  expect: { first: [0] },
  checks: () => [{ device: 'part', path: 'latched', equals: [0xa5, 0x3c] }, { device: 'part', path: 'latches', equals: 1 }],
  duration: '3s',
};
