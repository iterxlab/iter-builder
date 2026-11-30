export default {
  model: 'gnss',
  library: { name: 'TinyGPSPlus', version: '1.0.3', why: 'Mikal Hart TinyGPS++：库管理器 NMEA 解析下载量最高的库，NEO-6M 模块教程几乎都用它（examples/DeviceExample）' },
  libs: ['TinyGPSPlus@1.0.3'],
  device: (p) => ({ type: 'gnss', pins: { tx: p.TX1, rx: p.RX1 }, model: 'neo-6m', lat: -33.5, lon: 151.25, altitude: 120.5, satellites: 9, utc: '2026-11-03T12:00:00Z' }),
  change: { lat: 22.5431, lon: 114.0579, altitude: 35.2, satellites: 11 },
  // NEO-6M：经纬度分 5 位小数（1.7e-7°）；库 lat()/lng() 是 double（AVR 上 32 位 float，114° 处 ulp 7.6e-6）→ 容差 lat 5e-6、lon 1e-5；高度 1 位小数；卫星数整数
  expect: { first: [-33.5, 151.25, 120.5, 9, 2026, 11, 3], second: [22.5431, 114.0579, 35.2, 11, 2026, 11, 3] },
  tol: [5e-6, 1e-5, 0.051, 0, 0, 0, 0],
  duration: '8s',
};
