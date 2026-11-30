export default {
  model: 'h-bridge',
  library: { name: 'Arduino 核心', version: '平台自带', why: 'TB6612FNG / L298N 等 H 桥没有压倒性主流库（L298N@2.0.3 等只包一层 digitalWrite/analogWrite），模块厂示例（SparkFun TB6612 hookup、L298N 教程）都直接写 IN/PWM 脚' },
  libs: [],
  sketch: 'hbridge',
  // TB6612FNG A 通道：AIN1=G0、AIN2=G1、PWMA=G3（UNO D5 = Timer0 快速 PWM：129/256、976.6 Hz；ESP LEDC 8 位 1 kHz：128/256）、STBY=G2
  device: (p) => ({ type: 'h-bridge', chip: 'tb6612fng', pins: { ain1: p.G0, ain2: p.G1, pwma: p.G3, stby: p.G2 } }),
  serial: ['^MM forward', '^MM reversed'],
  checks: (p, b) => [
    { device: 'part', path: 'a.direction', equals: 'reverse' },
    { device: 'part', path: 'a.dutyPct', near: [b === 'uno' ? 129 / 256 * 100 : 50, 0.05] },
    { device: 'part', path: 'a.frequencyHz', near: [b === 'uno' ? 16e6 / 64 / 256 : 1000, 0.5] },
  ],
  duration: '3s',
};
