export default {
  model: 'hcsr04',
  library: { name: 'NewPing', version: '1.9.7', why: 'Tim Eckel NewPing：库管理器 HC-SR04 / 超声测距下载量最高的库（支持 avr、esp32 架构）' },
  libs: ['NewPing@1.9.7'],
  device: (p) => ({ type: 'hcsr04', pins: { trig: p.G0, echo: p.G1 }, cm: 120 }),
  change: { cm: 240 },
  // 手册：回波高电平 µs = cm × 58。NewPing ping() 给回波 µs（库测量粒度约 ±12 µs），ping_cm() = (µs + 28) / 57 取整（库自己的 57 µs/cm 系数）
  expect: { first: [6960, 122], second: [13920, 244] },
  tol: [12, 0],
  duration: '3s',
};
