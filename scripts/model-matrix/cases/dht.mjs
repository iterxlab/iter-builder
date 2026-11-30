export default {
  model: 'dht',
  library: { name: 'DHT sensor library', version: '1.4.7', why: 'Adafruit DHT sensor library：库管理器 DHT11/DHT22 下载量最高的库，Arduino 官方教程与 ESP32 教程通用' },
  libs: ['DHT sensor library@1.4.7', 'Adafruit Unified Sensor@1.1.15'],
  device: (p) => ({ type: 'dht', pins: { data: p.G0 }, model: 'dht22', temperature: 25.3, humidity: 48.2 }),
  change: { temperature: -12.6, humidity: 63.4 },
  // DHT22 分辨率 0.1：注入值是 0.1 的整数倍，读回应当逐位相同
  expect: { first: [25.3, 48.2], second: [-12.6, 63.4] },
  tol: [0.051, 0.051],
  duration: '9s',
};
