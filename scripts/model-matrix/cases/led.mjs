import { runsOk, near } from '../lib/batch-d-util.mjs';
export default {
  model: 'led',
  library: { name: 'Arduino 核心', version: '平台自带', why: 'LED 没有专用库的必要：Arduino 官方 Blink / Fade 示例直接用 digitalWrite / analogWrite' },
  libs: [],
  device: (p) => ({ type: 'led', pins: { pin: p.PWM0 } }),
  serial: ['^MM blinked'],
  // 三次 200 ms 亮 / 100 ms 灭，然后 analogWrite(64) 100 ms（区间表只留最近 256 段，PWM 段不能挤掉闪烁段）：UNO D9 是 Timer1 8 位相位修正 PWM（64/255，约 490.2 Hz），ESP analogWrite 是 LEDC 8 位 1 kHz（64/256）
  verify: (r, p, b) => {
    // 区间表最多 256 段：intervalsDropped 必须为 0，否则闪烁段已被挤掉
    const s = r.devices?.part?.state ?? {};
    const duty = b === 'uno' ? 64 / 255 * 100 : 25;
    const freq = b === 'uno' ? 16e6 / 64 / 510 : 1000;
    return [
      { what: 'no intervals dropped', ok: s.intervalsDropped === 0, detail: `intervalsDropped ${s.intervalsDropped}` },
      { what: 'blink intervals 3×200 ms, gap 100 ms', ...runsOk(s.intervals, { count: 3, onMs: [200, 0.5], gapMs: [100, 0.5], minMs: 50 }) },
      { what: 'PWM duty', ok: near(s.dutyPct, duty, 0.05), detail: `dutyPct ${s.dutyPct} want ${duty.toFixed(3)}` },
      { what: 'PWM frequency', ok: near(s.frequencyHz, freq, 0.5), detail: `frequencyHz ${s.frequencyHz} want ${freq.toFixed(2)}` },
    ];
  },
  duration: '4s',
};
