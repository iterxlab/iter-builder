// GxEPD2_213_BN（DEPG0213BN，SSD1680，122×250，RAM 每行 16 字节）：库按 1 = 白、0 = 黑写黑白 RAM，全屏刷新后 bw 帧就是面板内容。
// 画：整屏白、左上 8×8 黑块、右下角 (121,249) 一个黑点。UNO 用分页缓冲（GxEPD2 示例的 MAX_HEIGHT 写法），其余整屏缓冲。
function verifyPanel(r) {
  const s = r.devices?.part?.state ?? {};
  const f = s.bw;
  if (!f?.data) return [{ what: 'bw panel', ok: false, detail: 'no bw frame' }];
  const got = Buffer.from(f.data, 'base64');
  const stride = 16; const diffs = [];
  const black = (x, y) => (x < 8 && y < 8) || (x === 121 && y === 249);
  for (let y = 0; y < 250 && diffs.length < 8; y++) for (let x = 0; x < 122 && diffs.length < 8; x++) {
    const bit = (got[y * stride + (x >> 3)] >> (7 - (x & 7))) & 1;
    if (bit !== (black(x, y) ? 0 : 1)) diffs.push(`(${x},${y}) got ${bit}`);
  }
  return [{ what: 'bw panel (1 = white)', ok: diffs.length === 0 && f.width === 122 && f.height === 250, detail: `${f.width}x${f.height} ${diffs.join(' ')}` }];
}
export default {
  model: 'ssd1680',
  library: { name: 'GxEPD2', version: '1.6.9', why: 'ZinggJM GxEPD2：库管理器电子纸主流库，2.13" SSD1680 黑白屏（GxEPD2_213_BN / WeAct 等模块）教程普遍使用' },
  libs: ['GxEPD2@1.6.9', 'Adafruit GFX Library@1.13.0', 'Adafruit BusIO@1.17.4'],
  device: (p) => ({ type: 'ssd1680', pins: { mosi: p.MOSI, sck: p.SCK, dc: p.DC, cs: p.CS, rst: p.RST, busy: p.BUSY }, refreshMs: 300 }),
  serial: ['^MM drawn'],
  checks: () => [{ device: 'part', path: 'refreshes', min: 1 }, { device: 'part', path: 'sleeping', equals: true }],
  verify: verifyPanel,
  duration: '20s',
};
