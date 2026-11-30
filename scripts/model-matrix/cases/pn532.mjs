export default {
  model: 'pn532',
  library: { name: 'Adafruit PN532', version: '1.3.4', why: 'Adafruit PN532：库管理器 PN532 NFC 最常用的库（examples/readMifare、iso14443a_uid）' },
  libs: ['Adafruit PN532@1.3.4', 'Adafruit BusIO@1.17.4'],
  monitor: 'i2c',
  device: (p) => ({ type: 'pn532', pins: { sda: p.SDA, scl: p.SCL, irq: p.G0, rst: p.G1 } }),
  steps: [
    { on: '^MM ready', send: { action: 'set', present: true, uid: '04A1B2C3', card: 'mifare-classic-1k' } },
    { on: '^MM auth', send: { action: 'set', uid: '04112233445566', card: 'mifare-ultralight' } },
  ],
  // GetFirmwareVersion → 0x32010607（PN532 V1.6）；readMifare 示例：读 UID 后 mifareclassic_AuthenticateBlock(块 4, KEY_A FF..FF) 期望 1（成功）
  expect: { fw: ['32010607'], first: ['04A1B2C3', 4], auth: [1], second: ['04112233445566', 7] },
  tol: [0],
  checks: () => [{ device: 'part', path: 'samMode', equals: 'normal' }],
  duration: '10s',
};
