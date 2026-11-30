export default {
  model: 'tcs3200',
  library: { name: 'Arduino core pulseIn', version: '平台自带', why: 'TCS3200/TCS230 没有占主导的库（MD_TCS230 依赖 AVR 定时器计频、只支持 AVR），模块厂与主流教程（lastminuteengineers、howtomechatronics）都用 S0..S3 选通 + pulseIn(OUT, LOW)' },
  libs: [],
  device: (p) => ({ type: 'tcs3200', pins: { s0: p.G0, s1: p.G1, s2: p.G2, s3: p.G3, out: p.G4 }, red: 10, green: 20, blue: 30, clear: 60 }),
  change: { red: 40, green: 5 },
  // 手册：f = 比例 × (暗频 2 Hz + 331 Hz/(µW/cm²) × Ee)，50% 方波；S0=H S1=L → 20%。低电平宽 = 1e6/(2f)：
  // red 10 → 662.4 Hz → 754.8 µs；green 20 → 1324.4 Hz → 377.5 µs；red 40 → 188.8 µs；green 5 → 1508.7 µs。容差 3 µs（pulseIn 计时粒度）
  expect: { first: [755, 378], second: [189, 1509] },
  tol: [3, 3],
  checks: () => [{ device: 'part', path: 'scalingPct', equals: 20 }, { device: 'part', path: 'photodiode', equals: 'green' }],
  duration: '3s',
};
