// UNO: Servo 1.3.0 write(45) = writeMicroseconds(map(45,0,180,544,2400)=1008)，Timer1 0.5 µs 分辨率（库减 2 µs 的 TRIM 补 ISR 延迟，实物脉宽约等于 1008）。
// ESP: ESP32Servo 3.2.1 attach(pin) 默认 544..2400 µs、50 Hz、LEDC 10 位：ticks = int(1008 / (20000/1024)) = 51 → 51×19.53125 = 996.09 µs。
const pulse = (b) => (b === 'uno' ? 1008 : 51 * 20000 / 1024);
export default {
  model: 'servo',
  library: { name: 'Servo / ESP32Servo', version: '1.3.0 / 3.2.1', why: 'Servo 是 Arduino 官方库（AVR）；ESP32 上 Servo 不支持，库管理器里 ESP32 舵机最主流的是 ESP32Servo（Kevin Harrington）' },
  libsByBoard: { uno: ['Servo@1.3.0'], c3: ['ESP32Servo@3.2.1'], s3: ['ESP32Servo@3.2.1'] },
  device: (p) => ({ type: 'servo', pins: { signal: p.PWM0 } }),
  serial: ['^MM wrote 90', '^MM wrote 45'],
  checks: (p, b) => [
    { device: 'part', path: 'attached', equals: true },
    { device: 'part', path: 'pulseUs', near: [pulse(b), b === 'uno' ? 4 : 0.5] },
    { device: 'part', path: 'periodUs', near: [20000, b === 'uno' ? 30 : 1] },
    { device: 'part', path: 'angle', near: [(pulse(b) - 544) / 1856 * 180, b === 'uno' ? 0.4 : 0.05] },
  ],
  duration: '3s',
};
