/**
 * [INPUT]: 注入的物理量。
 * [OUTPUT]: 各芯片“手册编码 → 库换算”的期望读数（批次 A 用例用）：先按手册把物理量编成 ADC 码（与设备模型相同的取整规则），再按库源码的算式解码。
 * [POS]: scripts/model-matrix 批次 A 的期望值助手；每个函数注明手册节与库源码行。
 * [PROTOCOL]: 变更时更新此头部，然后检查 scripts/AGENTS.md
 */
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
/* Sensirion SHT3x 4.13 节：S_T = (T+45)/175×65535、S_RH = RH/100×65535，四舍五入 */
export const sht3xRaw = (t, h) => [clamp(Math.round((t + 45) / 175 * 65535), 0, 65535), clamp(Math.round(h / 100 * 65535), 0, 65535)];
/* Adafruit SHT31 2.2.2 readTempHum：整数算式 ((4375×S)>>14 − 4500)/100、((625×S)>>12)/100 */
export const sht31Lib = (t, h) => { const [st, sh] = sht3xRaw(t, h); return [(((4375 * st) >> 14) - 4500) / 100, ((625 * sh) >>> 12) / 100]; };
/* SHT4x 4.6 节：RH = −6 + 125×S/65535；Adafruit SHT4x 1.0.5 用同式浮点解码并把 RH 钳进 0..100 */
export const sht4xLib = (t, h) => {
  const st = clamp(Math.round((t + 45) / 175 * 65535), 0, 65535); const sh = clamp(Math.round((h + 6) / 125 * 65535), 0, 65535);
  return [-45 + 175 * st / 65535, clamp(-6 + 125 * sh / 65535, 0, 100)];
};
/* Aosong AHT20：20 位码 = 分数 × 2^20（模型四舍五入、钳 0xFFFFF）；Adafruit AHTX0 2.0.6：H = S×100/2^20，T = S×200/2^20 − 50 */
export const ahtLib = (t, h) => {
  const raw = (f) => Math.min(0xfffff, Math.round(f * 2 ** 20));
  return [raw((t + 50) / 200) * 200 / 2 ** 20 - 50, raw(h / 100) * 100 / 2 ** 20];
};
/* Sensirion SHT2x / TE HTU21D 第 6 节：T = −46.85 + 175.72×S/2^16、RH = −6 + 125×S/2^16；模型按分辨率步长四舍五入（res 0：T 步长 4、RH 16；res 3：都 32）。
   SHT2x 0.5.6 与 Adafruit HTU21DF 1.1.2 都用同式（float）解码，屏蔽低两位状态位 */
export const sht2xLib = (t, h, tStep = 4, hStep = 16) => {
  const st = clamp(Math.round((t + 46.85) / 175.72 * 65536 / tStep) * tStep, 0, 65536 - tStep);
  const sh = clamp(Math.round((h + 6) / 125 * 65536 / hStep) * hStep, 0, 65536 - hStep);
  return [-46.85 + 175.72 / 65536 * st, -6 + 125 / 65536 * sh];
};
