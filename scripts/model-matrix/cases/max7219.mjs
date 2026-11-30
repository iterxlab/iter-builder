export default {
  model: 'max7219',
  library: { name: 'MD_MAX72XX', version: '3.5.1', why: 'MajicDesigns MD_MAX72XX：库管理器 MAX7219 点阵主流库（FC-16 模块，MD_Parola 的底层）；LedControl 在 ESP32 上不能编译（README）' },
  libs: ['MD_MAX72XX@3.5.1'],
  device: (p) => ({ type: 'max7219', pins: { mosi: p.MOSI, sck: p.SCK, cs: p.CS }, count: 1 }),
  serial: ['^MM drawn'],
  checks: () => [
    { device: 'part', path: 'modules.0.on', equals: true },
    { device: 'part', path: 'modules.0.test', equals: false },
    { device: 'part', path: 'modules.0.decode', equals: 0 },
    { device: 'part', path: 'modules.0.scanLimit', equals: 7 },
    { device: 'part', path: 'modules.0.intensity', equals: 3 },
  ],
  verify: (r) => {
    // FC16_HW（MD_MAX72xx.cpp）：_hwDigRows = true、_hwRevCols = false、_hwRevRows = false → 像素 (r, c) 是 dig[r] 的 bit c，dig[i] 发往 DIGIT0+i。
    // setColumn(0, 0x81)：行 0 与行 7 的 bit0 → dig[0] = dig[7] = 0x01；setPoint(3, 5)：dig[3] = 0x20。
    const d = r.devices?.part?.state?.modules?.[0]?.digits;
    return [{ what: 'digit registers', ok: JSON.stringify(d) === JSON.stringify(EXPECT), detail: `digits ${JSON.stringify(d)} want ${JSON.stringify(EXPECT)}` }];
  },
  duration: '3s',
};
const EXPECT = [0x01, 0, 0, 0x20, 0, 0, 0, 0x01];
