// TI HDC1080：结果总是 14 位左对齐（8.6 节），T = 码/2^16×165 − 40、RH = 码/2^16×100；模型按 LSB 4 四舍五入；ClosedCube 用同式（double）解码
const serial = 0x0abcdef1234;
const hex = (n) => n.toString(16).toUpperCase();
const words = [Math.floor(serial / 2 ** 25) & 0xffff, Math.floor(serial / 512) & 0xffff, (serial & 0x1ff) << 7].map(hex);
const lib = (t, h) => {
  const ct = Math.min(65532, Math.max(0, Math.round((t + 40) / 165 * 65536 / 4) * 4));
  const ch = Math.min(65532, Math.max(0, Math.round(h / 100 * 65536 / 4) * 4));
  return [ct / 65536 * 165 - 40, ch / 65536 * 100];
};
export default {
  model: 'hdc1080',
  library: { name: 'ClosedCube HDC1080', version: '1.3.2', why: 'ClosedCube HDC1080：库管理器 HDC1080 下载最多的驱动（CJMCU-1080 / GY-213V 模块教程都用它；TI 无官方 Arduino 库）' },
  libs: ['ClosedCube HDC1080@1.3.2'], monitor: 'i2c',
  device: (p) => ({ type: 'hdc1080', pins: { sda: p.SDA, scl: p.SCL }, temperature: 23.5, humidity: 41.3, serial }),
  change: { temperature: -12.25, humidity: 87.6 },
  expect: { ids: ['5449', '1050'], serial: words, first: lib(23.5, 41.3), second: lib(-12.25, 87.6), third: lib(-12.25, 87.6) }, tol: [0.0002, 0.0002],
  // 写配置：setResolution(11 位, 11 位) → 配置寄存器 TRES = 1、HRES = 01 → 0x0500
  checks: () => [{ device: 'part', path: 'config', equals: 0x0500 }],
  duration: '4s',
};
