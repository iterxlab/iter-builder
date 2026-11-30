export default {
  model: 'dc-motor',
  library: { name: 'Arduino 核心', version: '平台自带', why: '直流电机两端由驱动输出直接给电平，Arduino 写法就是 digitalWrite / analogWrite；没有针对“电机本体”的库' },
  libs: [],
  sketch: 'dc_motor',
  // 额定 6 V 供 6 V，空载 200 rpm（输出轴），tau 80 ms：从 +200 反转 1 s 后（12.5 tau）离 -200 rpm 还差 400·e^-12.5 ≈ 0.0015 rpm
  device: (p) => ({ type: 'dc-motor', pins: { m1: p.G0, m2: p.G3 } }),
  serial: ['^MM forward', '^MM reversed'],
  checks: () => [
    { device: 'part', path: 'direction', equals: 'reverse' },
    { device: 'part', path: 'rpm', near: [-200, 0.01] },
  ],
  duration: '4s',
};
