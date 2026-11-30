export default {
  model: 'bh1750',
  library: { name: 'BH1750', version: '1.3.0', why: 'claws/BH1750：Arduino 库管理器里 BH1750 的主流库（搜 BH1750 排第一，GY-30/GY-302 模块教程几乎都用它）' },
  libs: ['BH1750@1.3.0'],
  monitor: 'i2c',
  device: (p) => ({ type: 'bh1750', pins: { sda: p.SDA, scl: p.SCL }, lux: 100 }),
  change: { lux: 250 },
  // H 模式 MTreg 69：计数 = lux×1.2，库除以 1.2；MTreg 138 时计数翻倍，库按 69/MTreg 补偿回同一照度
  expect: { first: [100], second: [250], third: [250] },
  tol: [0.5],
  checks: () => [{ device: 'part', path: 'mtreg', equals: 138 }],
  duration: '5s',
};
