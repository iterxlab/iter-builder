export default {
  model: 'mfrc522',
  library: { name: 'MFRC522', version: '1.4.12', why: 'miguelbalboa/MFRC522：库管理器 RC522 读卡器下载量最高的库（examples/ReadNUID、DumpInfo、ReadAndWrite）' },
  libs: ['MFRC522@1.4.12'],
  device: (p) => ({ type: 'mfrc522', pins: { mosi: p.MOSI, miso: p.MISO, sck: p.SCK, cs: p.CS, rst: p.RST } }),
  steps: [
    { on: '^MM ready', send: { action: 'set', present: true, uid: '04A1B2C3', card: 'mifare-classic-1k' } },
    { on: '^MM auth', send: { action: 'set', uid: '04112233445566', card: 'mifare-ultralight' } },
  ],
  // VersionReg 0x92（2.0）；Classic 1K：SAK 0x08；ReadAndWrite 示例的核心一步 PCD_Authenticate(KEY_A, 块 4, 出厂密钥 FF..FF) 期望 STATUS_OK(0)；Ultralight SAK 0x00
  expect: { version: [146], first: ['04A1B2C3', 8], auth: [0], second: ['04112233445566', 0] },
  tol: [0],
  checks: () => [{ device: 'part', path: 'antenna', equals: true }],
  duration: '8s',
};
