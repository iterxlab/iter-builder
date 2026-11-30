export default {
  model: 'button',
  library: { name: 'OneButton', version: '2.6.2', why: 'mathertel/OneButton：库管理器里按键消抖/单击/长按的主流库（与 Bounce2 并列），README 与 examples 是最常见的按键事件写法' },
  libs: ['OneButton@2.6.2'],
  device: (p) => ({ type: 'button', pins: { pin: p.G0 }, to: 'gnd', pull: 'none' }),
  // 按 120 ms → 一次单击（clickMs 400 后确认）；再按住 1200 ms → 一次长按开始（pressMs 800）
  steps: [{ on: '^MM ready', send: { action: 'hold', ms: 120 } }, { on: '^MM first', send: { action: 'hold', ms: 1200 } }],
  expect: { first: [1, 0], second: [1, 1] },
  checks: () => [{ device: 'part', path: 'presses', equals: 2 }, { device: 'part', path: 'pressed', equals: false }],
  duration: '8s',
};
