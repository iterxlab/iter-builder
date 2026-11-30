export default {
  model: 'hx711',
  library: { name: 'HX711 Arduino Library', version: '0.7.5', why: 'bogde/HX711：库管理器 HX711 称重最常用的库（绝大多数电子秤教程与 examples/HX711_full_example 用它）' },
  libs: ['HX711 Arduino Library@0.7.5'],
  device: (p) => ({ type: 'hx711', pins: { dout: p.G1, sck: p.G0 }, grams: 250, capacity: 1000, sensitivity: 1 }),
  change: { grams: 500 },
  // 手册：码 = 灵敏度(1 mV/V) × 载荷/量程 × 增益 × 2^24。A/128：250 g → 536871，500 g → 1073742；set_gain(64) 后 500 g → 536871
  expect: { first: [536871], second: [1073742], third: [536871] },
  tol: [0],
  checks: () => [{ device: 'part', path: 'gain', equals: 64 }, { device: 'part', path: 'channel', equals: 'A' }],
  duration: '6s',
};
