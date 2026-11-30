export default {
  model: 'hd44780',
  library: { name: 'LiquidCrystal', version: '1.0.7', why: 'LiquidCrystal：Arduino 官方 HD44780 并口库（IDE 自带示例 HelloWorld）' },
  libs: ['LiquidCrystal@1.0.7'],
  // 4 位并口：RS=G0、E=G1、D4..D7=G2..G5
  device: (p) => ({ type: 'hd44780', pins: { rs: p.G0, e: p.G1, d4: p.G2, d5: p.G3, d6: p.G4, d7: p.G5 } }),
  serial: ['^MM printed'],
  checks: () => [{ device: 'part', path: 'lines', equals: ['hello, MM       ', '42  cursor      '] }, { device: 'part', path: 'on', equals: true }, { device: 'part', path: 'cursor', equals: true }],
  duration: '3s',
};
