export default {
  model: 'mhz19',
  library: { name: 'MH-Z19', version: '1.5.4', why: 'WifWaf/MH-Z19（Jonathan Dempsey）：库管理器 MH-Z19 系列最常用的库，examples/BasicUsage 用 begin + autoCalibration + getCO2' },
  libs: ['MH-Z19@1.5.4'],
  device: (p) => ({ type: 'mhz19', pins: { tx: p.TX1, rx: p.RX1 }, model: 'mhz19b', ppm: 800 }),
  change: { ppm: 1200 },
  // first：getCO2(false) 走手册 0x86；unlim：库缺省的 getCO2() 走 0x85（手册未列的“无限量程”命令）；写配置 autoCalibration(false) → 0x79 关、setRange(2000) → 0x99
  // change 在 "MM first" 整行到达时生效，0x85 请求在那之后才发出，所以 unlim 读到的是改后的 1200（0x85 有模型之前这一项从没被真正读到过）
  expect: { first: [800], unlim: [1200], second: [1200] },
  tol: [0],
  checks: () => [{ device: 'part', path: 'abc', equals: false }, { device: 'part', path: 'range', equals: 2000 }],
  duration: '8s',
};
