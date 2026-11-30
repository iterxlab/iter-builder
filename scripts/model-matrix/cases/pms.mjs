const pms = (model) => ({
  id: model,
  model,
  sketch: 'pms',
  library: { name: 'PMS Library', version: '1.1.0', why: 'fu-hsi/PMS Library：库管理器 Plantower PMS 系列（PMS5003/PMS7003 同协议）最常用的库，examples/Advanced 用 passiveMode + requestRead + readUntil' },
  libs: ['PMS Library@1.1.0'],
  device: (p) => ({ type: model, pins: { tx: p.TX1, rx: p.RX1 }, pm1_0: 11, pm2_5: 22, pm10: 33, atm1_0: 10, atm2_5: 20, atm10: 30 }),
  change: { pm1_0: 101, pm2_5: 202, pm10: 303, atm1_0: 100, atm2_5: 200, atm10: 300 },
  // 帧里 6 个浓度字（标准颗粒物 CF=1 与大气环境），库 PM_SP_UG_* / PM_AE_UG_* 原样给出；写配置 passiveMode（0xE1 00）与 sleep（0xE4 00）
  expect: { first: [11, 22, 33, 10, 20, 30], second: [101, 202, 303, 100, 200, 300] },
  tol: [0],
  checks: () => [{ device: 'part', path: 'mode', equals: 'passive' }, { device: 'part', path: 'asleep', equals: true }],
  duration: '8s',
});
export default [pms('pms5003'), pms('pms7003')];
