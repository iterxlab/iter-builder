// HX710A / HX710B：同一个库（Rob Tillaart HX710AB），草图只差类名
const common = (model, aux) => ({
  id: model,
  model,
  sketch: model,
  library: { name: 'HX710AB', version: '0.3.1', why: 'Rob Tillaart HX710AB：库管理器里同时支持 HX710A/HX710B 的通用库（另两个 HX710 库只覆盖单一型号、无示例），示例 HX710A_demo / HX710B_demo' },
  libs: ['HX710AB@0.3.1'],
  device: (p) => ({ type: model, pins: { dout: p.G1, sck: p.G0 }, mv: 5, aux: 12345, vref: 5 }),
  change: { mv: -10 },
  // 手册：差分码 = ΔV/VREF × 128 × 2^24：5 mV → 2147484，−10 mV → −4294967；read(false) 选第 26 脉冲那一路（A 温度 / B DVDD−AVDD），再读得 aux 原始码
  expect: { first: [2147484], second: [-4294967], third: [12345] },
  tol: [0],
  checks: () => [{ device: 'part', path: 'channel', equals: aux }],
  duration: '6s',
});
export default [
  { ...common('hx710a', 'temperature') },
  { ...common('hx710b', 'dvdd-avdd') },
];
