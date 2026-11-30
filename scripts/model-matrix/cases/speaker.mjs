import { near } from '../lib/batch-d-util.mjs';
export default {
  model: 'speaker',
  library: { name: 'Arduino 核心', version: '平台自带', why: '无源蜂鸣器 / 小喇叭的标准写法是核心 tone() / noTone()（Arduino 官方 toneMelody 示例）' },
  libs: [],
  device: (p) => ({ type: 'speaker', pins: { pin: p.G0 } }),
  serial: ['^MM toned'],
  // tone(1000 Hz, 300 ms)：一段声音从第一个上升沿到最后一个边沿 = 300 ms − 半个周期；之后 tone(2000) 持续到结束
  checks: () => [{ device: 'part', path: 'active', equals: true }, { device: 'part', path: 'frequencyHz', near: [2000, 1] }],
  verify: (r) => {
    const iv = r.devices?.part?.state?.intervals ?? [];
    return [
      { what: 'first sound 1000 Hz × 300 ms', ok: iv.length >= 1 && near(iv[0].ms, 299.5, 1), detail: JSON.stringify(iv.slice(0, 3)) },
      { what: 'gap 400 ms − then continuous tone', ok: iv.length === 2 && near(iv[1].atMs - (iv[0].atMs + iv[0].ms), 100.5, 1), detail: JSON.stringify(iv.slice(0, 3)) },
    ];
  },
  duration: '4s',
};
