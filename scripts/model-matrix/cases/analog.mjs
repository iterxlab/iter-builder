export default {
  model: 'analog',
  library: { name: 'Arduino core analogRead / analogReadMilliVolts', version: '平台自带', why: '电位器/模拟传感器没有专用库，官方示例 AnalogReadSerial 与 ESP32 示例 AnalogReadSerial 直接用核心 API' },
  libs: [],
  device: (p) => ({ type: 'analog', pins: { pin: p.ADC0 }, volts: 1.25 }),
  change: { volts: 2.0 },
  // UNO：10 位、5 V 参考，mV = raw×5000/1024（1 LSB ≈ 4.9 mV）；ESP：analogReadMilliVolts 直接给 mV。容差 = UNO 的 1 LSB
  expect: { first: [1250], second: [2000] },
  tol: [5],
  duration: '3s',
};
