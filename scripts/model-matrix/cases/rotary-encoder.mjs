export default {
  model: 'rotary-encoder',
  sketch: 'rotary_encoder',
  library: { name: 'Encoder', version: '1.4.4', why: 'PJRC Encoder（Paul Stoffregen）：库管理器旋转编码器下载量最高的正交解码库，Arduino 官方库列表收录' },
  libs: ['Encoder@1.4.4'],
  device: (p) => ({ type: 'rotary-encoder', pins: { a: p.G0, b: p.G1 }, variant: '20d20p' }),
  // EC11 20d20p：每个棘爪一个完整正交周期 = 4 个边沿；Encoder 每边沿计 1：+3 棘爪 → 12，再 −2 → 4
  steps: [{ on: '^MM ready', send: { action: 'rotate', detents: 3, speed: 40 } }, { on: '^MM first', send: { action: 'rotate', detents: -2, speed: 40 } }],
  expect: { first: [12], second: [4] },
  checks: () => [{ device: 'part', path: 'position', equals: 1 }],
  duration: '3s',
};
