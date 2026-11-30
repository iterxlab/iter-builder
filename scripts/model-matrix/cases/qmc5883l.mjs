import { i2c } from '../lib/batch-b-common.mjs';

// QMC5883L：2 G 量程 12000 LSB/G，8 G 量程 3000 LSB/G；库 getX/Y/Z 返回原始计数（未标定）
export default {
  model: 'qmc5883l',
  library: { name: 'QMC5883LCompass', version: '1.2.3', why: 'MPrograms 的 QMC5883LCompass：库管理器 QMC5883L 最常见的库，GY-271（QMC 版）教程几乎都用它' },
  libs: ['QMC5883LCompass@1.2.3'],
  monitor: 'i2c',
  device: (p) => ({ type: 'qmc5883l', pins: i2c(p), x: 0.2, y: -0.3, z: 0.4 }),
  change: { x: -0.1, y: 0.5, z: -0.2 },
  expect: { first: [2400, -3600, 4800], second: [-1200, 6000, -2400], third: [-300, 1500, -600] },
  tol: [0, 0, 0],
  checks: () => [{ device: 'part', path: 'rangeGauss', equals: 8 }, { device: 'part', path: 'odrHz', equals: 200 }],
  duration: '5s',
};
