export default {
  model: 'stepper-driver',
  library: { name: 'AccelStepper', version: '1.64.0', why: 'AccelStepper（Mike McCauley）：库管理器步进电机下载量最高的库，A4988/DRV8825 的 STEP/DIR 驱动教程普遍用 DRIVER 模式' },
  libs: ['AccelStepper@1.64.0'],
  sketch: 'stepper',
  // A4988，MS1..3 未接（片内下拉）= 整步：位置单位即整步
  device: (p) => ({ type: 'stepper-driver', chip: 'a4988', pins: { step: p.G0, dir: p.G1 } }),
  expect: { first: [200], second: [-50] },
  checks: () => [{ device: 'part', path: 'position', equals: -50 }, { device: 'part', path: 'steps', equals: 450 }, { device: 'part', path: 'direction', equals: 'reverse' }],
  duration: '5s',
};
