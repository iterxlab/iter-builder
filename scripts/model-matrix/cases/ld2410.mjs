export default {
  model: 'ld2410',
  library: { name: 'ld2410', version: '0.2.2', why: 'ncmreynolds/ld2410：库管理器最早、最常被教程引用的 HLK-LD2410 库（examples/basicSensor）；钉最新 0.2.2——0.1.4 的 begin() 在不开 autoReadTask 时从不把串口字节搬进内部环形缓冲（read_frame_ 只读缓冲），实机同样等不到 ACK' },
  libs: ['ld2410@0.2.2'],
  boards: { uno: { skip: 'UNO 唯一的硬件串口被仿真控制台占用，SoftwareSerial 收不了模块出厂的 256000 波特（HOST_CONTRACT ld2410 一行同样说明）' } },
  device: (p) => ({ type: 'ld2410', pins: { tx: p.TX1, rx: p.RX1 }, movingCm: 150, movingEnergy: 90, stationaryCm: 120, stationaryEnergy: 85 }),
  change: { movingCm: 300, movingEnergy: 95, stationaryCm: 225, stationaryEnergy: 88 },
  // 基础上报帧原样给出距离 cm 与能量；写配置 setMaxValues(6, 6, 5)（0x0060）
  expect: { first: [1, 150, 90, 120, 85], second: [1, 300, 95, 225, 88] },
  tol: [0],
  checks: () => [{ device: 'part', path: 'maxMovingGate', equals: 6 }, { device: 'part', path: 'maxStaticGate', equals: 6 }, { device: 'part', path: 'noOneS', equals: 5 }],
  duration: '8s',
};
