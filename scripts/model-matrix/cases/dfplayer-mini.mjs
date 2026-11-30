export default {
  model: 'dfplayer-mini',
  sketch: 'dfplayer',
  library: { name: 'DFRobotDFPlayerMini', version: '1.0.6', why: 'DFRobot 官方 DFPlayer Mini 库（模块厂官方，examples/GetStarted、FullFunction）' },
  libs: ['DFRobotDFPlayerMini@1.0.6'],
  device: (p) => ({ type: 'dfplayer-mini', pins: { tx: p.TX1, rx: p.RX1, busy: p.G0 }, tracks: 3, trackMs: 5000 }),
  change: { tracks: 7 },
  // begin（带 ACK 与复位）→ 1；写配置 volume(20) 后 readVolume；readFileCounts = TF 卡文件数；play(2) 后 BUSY 低（0）、readCurrentFileNumber = 2
  expect: { first: [1, 20, 3, 0, 2], second: [7] },
  tol: [0],
  checks: () => [{ device: 'part', path: 'volume', equals: 20 }, { device: 'part', path: 'status', equals: 'playing' }, { device: 'part', path: 'track', equals: 2 }],
  duration: '10s',
};
