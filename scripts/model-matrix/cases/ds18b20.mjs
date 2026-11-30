// Maxim DS18B20：0.0625 °C/LSB，按分辨率就近量化（11 位步长 0.125 °C）；ROM = 28h + 48 位序列号 + CRC（serial 0x1234 → 28341200000000D0）
const q = (t, bits) => { const step = 2 ** (12 - bits); return Math.round(t * 16 / step) * step / 16; };
export default {
  model: 'ds18b20',
  library: { name: 'DallasTemperature', version: '4.0.6', why: 'DallasTemperature（Miles Burton）+ OneWire（PJRC）：库管理器 DS18B20 事实标准组合，Arduino/ESP32 教程通用' },
  libs: ['DallasTemperature@4.0.6', 'OneWire@2.3.8'],
  device: (p) => ({ type: 'ds18b20', pins: { dq: p.G0 }, temperature: 23.4, serial: 0x1234 }),
  change: { temperature: -12.3 },
  expect: { count: [1], rom: ['28341200000000D0'], resolution: [11], first: [q(23.4, 11)], second: [q(-12.3, 11)] }, tol: { first: [0.00005], second: [0.00005] },
  // 写配置：setResolution(11) 写暂存器配置字节 R1R0 = 10
  checks: () => [{ device: 'part', path: 'sensors.0.resolution', equals: 11 }],
  duration: '5s',
};
