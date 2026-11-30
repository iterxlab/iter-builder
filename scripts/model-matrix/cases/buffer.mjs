export default {
  model: 'buffer',
  library: { name: 'Arduino 核心', version: '平台自带', why: '74xx125/126 三态缓冲是纯逻辑门，没有也不需要库：直接 digitalWrite 输入与 OE、digitalRead 输出' },
  libs: [],
  // a1 ← G0（MCU 输出），oe1 ← G2（低有效），y1 → G1（MCU 输入上拉）：OE 低时 Y=A，OE 高时高阻、读到上拉 1
  device: (p) => ({ type: 'buffer', pins: { a1: p.G0, oe1: p.G2, y1: p.G1 } }),
  expect: { first: [1, 0, 1, 1] },
  duration: '3s',
};
