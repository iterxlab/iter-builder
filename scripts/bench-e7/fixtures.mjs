/**
 * [INPUT]: 无。
 * [OUTPUT]: 对外提供 FIXTURES（4 个真实 ESP32-C3 工程的电路与场景，外加 delay() 为主的合成工程 idle）与 circuitOf(fixture) → iterb 电路。
 * [POS]: scripts/bench-e7 的样本表，bench.mjs 与 idle.mjs 共用。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
/* 电路按各工程的网表与固件引脚；场景按桌面端的形状：steps 的边界 boundaries，at 探针取步界值，步内时间窗不带 every（缺省 1 ms） */
export const FIXTURES = {
  /* 盆栽：土壤湿度模拟量 + 低电平有源蜂鸣器；读数偏干，2 s 采样后连响 3 声 */
  plant: {
    devices: [{ id: 'soil', type: 'analog', pins: { pin: 'GPIO0' }, volts: 2.6 }, { id: 'buzzer', type: 'led', pins: { pin: 'GPIO1' }, activeLow: true }],
    boundaries: [0, 1500, 5000],
    expect: [
      { pin: 'GPIO1', path: 'level', from: 300, to: 1500, mode: 'always', equals: 1 },
      { device: 'buzzer', path: 'on', from: 1500, to: 5000, mode: 'ever', equals: true },
    ],
    probePaths: [{ device: 'buzzer', path: 'on' }, { pin: 'GPIO1', path: 'level' }, { pin: 'GPIO1', path: 'transitions' }],
  },
  /* 手环：MAX30102 + SSD1306（U8g2），手指在、72 次/分 */
  heartband: {
    devices: [
      { id: 'oled', type: 'ssd1306', pins: { sda: 'GPIO7', scl: 'GPIO10' }, address: 0x3c },
      { id: 'hr', type: 'max30102', pins: { sda: 'GPIO7', scl: 'GPIO10' }, address: 0x57, finger: true, bpm: 72 },
    ],
    boundaries: [0, 2000, 5000],
    expect: [
      { text: 'oled', path: 'text', from: 0, to: 2000, mode: 'ever', matches: '\\S' },
      { text: 'oled', path: 'text', from: 2000, to: 5000, mode: 'ever', matches: '\\d' },
    ],
    probePaths: [{ device: 'oled', path: 'frame.sha256' }, { device: 'oled', path: 'on' }, { text: 'oled', path: 'text' }],
  },
  /* 时钟：SH1106（U8g2）+ SHT40 + DS3231（带电池），时间预置，固件不走 __DATE__ 校时 */
  clock: {
    devices: [
      { id: 'oled', type: 'sh1106', pins: { sda: 'GPIO3', scl: 'GPIO10' }, address: 0x3c },
      { id: 'sht', type: 'sht4x', pins: { sda: 'GPIO3', scl: 'GPIO10' } },
      { id: 'rtc', type: 'ds3231', pins: { sda: 'GPIO3', scl: 'GPIO10' }, time: '2026-11-13T08:30:00' },
    ],
    boundaries: [0, 3000, 5000],
    expect: [
      { text: 'oled', path: 'text', from: 0, to: 3000, mode: 'ever', matches: ':' },
      { text: 'oled', path: 'text', from: 3000, to: 5000, mode: 'ever', matches: '08:3' },
    ],
    probePaths: [{ device: 'oled', path: 'frame.sha256' }, { device: 'oled', path: 'on' }, { text: 'oled', path: 'text' }],
  },
  /* 时钟断电 60 s（第 4 轮 power-cycle 验收的形状）：3 s 断电、63 s 复电，断电这一步同样有不带 every 的时间窗；不在缺省集合里（--only clockPower） */
  clockPower: {
    extra: true, duration: '66s', fixture: 'clock',
    devices: [
      { id: 'oled', type: 'sh1106', pins: { sda: 'GPIO3', scl: 'GPIO10' }, address: 0x3c },
      { id: 'sht', type: 'sht4x', pins: { sda: 'GPIO3', scl: 'GPIO10' } },
      { id: 'rtc', type: 'ds3231', pins: { sda: 'GPIO3', scl: 'GPIO10' }, time: '2026-11-13T08:30:00', power: 'external' },
    ],
    stimuli: [{ at: '3000ms', power: false }, { at: '63000ms', power: true }],
    boundaries: [0, 3000, 63000, 66000],
    expect: [
      { text: 'oled', path: 'text', from: 0, to: 3000, mode: 'ever', matches: '08:30' },
      { device: 'oled', path: 'on', from: 3000, to: 63000, mode: 'always', equals: false },
      { text: 'oled', path: 'text', from: 63000, to: 66000, mode: 'ever', matches: '08:31' },
    ],
    probePaths: [{ device: 'oled', path: 'frame.sha256' }, { device: 'oled', path: 'on' }, { text: 'oled', path: 'text' }, { device: 'rtc', path: 'time' }],
  },
  /* 贪吃蛇：SSD1306（Adafruit GFX）+ 五向键的四个方向（接地触点，固件 INPUT_PULLUP）；2 s 时按右 */
  snake: {
    devices: [
      { id: 'oled', type: 'ssd1306', pins: { sda: 'GPIO10', scl: 'GPIO6' }, address: 0x3c },
      ...[['up', 'GPIO5'], ['down', 'GPIO7'], ['left', 'GPIO3'], ['right', 'GPIO4']].map(([id, pin]) => ({ id, type: 'button', pins: { pin }, to: 'gnd', pull: 'none' })),
    ],
    stimuli: [{ at: '2000ms', device: 'right', action: 'hold', ms: 120 }],
    boundaries: [0, 2000, 5000],
    expect: [
      { text: 'oled', path: 'text', from: 0, to: 2000, mode: 'ever', matches: '\\S' },
      { device: 'oled', path: 'on', from: 2000, to: 5000, mode: 'always', equals: true },
    ],
    probePaths: [{ device: 'oled', path: 'frame.sha256' }, { device: 'oled', path: 'on' }, { text: 'oled', path: 'text' }],
  },
  /* 合成：delay() 为主的固件（esp-emu 原生基准 idle 草图加一个按键、两个 LED），几乎全部时间在空闲任务；2 s 时按住按键 300 ms */
  idle: {
    devices: [
      { id: 'key', type: 'button', pins: { pin: 'GPIO4' }, to: 'gnd', pull: 'none' },
      { id: 'follow', type: 'led', pins: { pin: 'GPIO5' } },
      { id: 'blink', type: 'led', pins: { pin: 'GPIO6' } },
    ],
    stimuli: [{ at: '2000ms', device: 'key', action: 'hold', ms: 300 }],
    boundaries: [0, 2000, 5000],
    expect: [
      { device: 'follow', path: 'on', from: 100, to: 1990, mode: 'always', equals: false },
      { device: 'follow', path: 'on', from: 2015, to: 2295, mode: 'always', equals: true },
      { device: 'follow', path: 'on', from: 2315, to: 5000, mode: 'always', equals: false },
      { device: 'blink', path: 'on', from: 2000, to: 5000, mode: 'ever', equals: true },
    ],
    probePaths: [{ device: 'follow', path: 'on' }, { device: 'blink', path: 'on' }, { pin: 'GPIO6', path: 'transitions' }],
  },
};

const ms = (v) => `${v}ms`;
export function circuitOf(fx) {
  const probes = fx.probePaths.flatMap((p) => fx.boundaries.map((at) => ({ ...p, at: ms(at) })));
  const expect = fx.expect.map((e) => ({ ...e, from: ms(e.from), to: ms(e.to) }));
  return { devices: fx.devices, stimuli: fx.stimuli ?? [], expect, probes };
}

