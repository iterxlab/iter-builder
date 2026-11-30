// LM75 族：温度寄存器 16 位左对齐补码，码 = 温度 × 2^(位数−8) 就近取整（模型与各手册一致）；库按 1/256 °C 解码并按型号分辨率屏蔽低位。
// 注入值故意不落在分辨率格点上，读回必须是就近格点：9 位 0.5 °C、11 位 0.125 °C、12 位 0.0625 °C。
const lib = { name: 'I2C Temperature Sensors derived from the LM75', version: '1.0.3', why: 'jeremycole/Temperature_LM75_Derived：库管理器里唯一按型号区分 LM75/LM75A/LM75B/TMP75/TMP275 分辨率与配置位的通用驱动（其它 LM75 库只认 9 位 LM75）' };
const q = (t, bits) => Math.round(t * 2 ** (bits - 8)) / 2 ** (bits - 8);
const mk = (model, bits) => ({
  model, library: lib, libs: ['I2C Temperature Sensors derived from the LM75@1.0.3'], monitor: 'i2c',
  device: (p) => ({ type: model, pins: { sda: p.SDA, scl: p.SCL }, temperature: 23.4 }),
  change: { temperature: -12.3 },
  // 限值：LM75 族存 9 位、TMP 存 12 位，30.5 / 28.0 在两种格点上都精确
  expect: { first: [q(23.4, bits)], second: [q(-12.3, bits)], limits: [30.5, 28] }, tol: [0.00005, 0.00005],
  checks: () => [{ device: 'part', path: 'tos', equals: 30.5 }, { device: 'part', path: 'thyst', equals: 28 }, { device: 'part', path: 'resolution', equals: bits }],
  duration: '4s',
});
export default [
  mk('lm75', 9),     // TI LM75B/C 固定 9 位（库类 TI_LM75）
  mk('lm75a', 11),   // NXP LM75A 固定 11 位（NXP_LM75A）
  mk('lm75b', 11),   // NXP LM75B 固定 11 位（NXP_LM75B）
  mk('tmp75', 12),   // TI TMP75：写配置 setResolution(12 位)（TI_TMP75）
  mk('tmp275', 12),  // TI TMP275：同上（TI_TMP275）
];
