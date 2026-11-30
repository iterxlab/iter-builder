export default {
  model: 'keypad',
  library: { name: 'Keypad', version: '3.1.1', why: 'Mark Stanley / Alexander Brevig Keypad：Arduino 官方 Playground 的矩阵键盘库，库管理器 keypad 搜索第一，几乎所有 4x3/4x4 教程用它' },
  libs: ['Keypad@3.1.1'],
  device: (p) => ({ type: 'keypad', keys: ['123', '456', '789', '*0#'], pins: { r1: p.G0, r2: p.G1, r3: p.G2, r4: p.G3, c1: p.G4, c2: p.G5, c3: p.G6 } }),
  steps: [{ on: '^MM ready', send: { action: 'hold', key: '5', ms: 80 } }, { on: '^MM first', send: { action: 'hold', key: '#', ms: 80 } }],
  expect: { first: ['5'], second: ['#'] },
  checks: () => [{ device: 'part', path: 'presses', equals: 2 }, { device: 'part', path: 'shorts', equals: 0 }],
  duration: '4s',
};
