export default {
  model: 'ir-receiver',
  sketch: 'ir_receiver',
  library: { name: 'IRremote', version: '4.7.1', why: 'Arduino-IRremote：库管理器红外收发下载量最高的库（Arduino 官方库列表收录，examples/ReceiveDemo / SimpleReceiver）' },
  libs: ['IRremote@4.7.1'],
  device: (p) => ({ type: 'ir-receiver', pins: { out: p.G0 } }),
  // NEC：地址 0x04 命令 0x08；扩展 NEC 地址 0xBF00 命令 0x16（16 位地址）
  steps: [{ on: '^MM ready', send: { action: 'send', address: 0x04, command: 0x08 } }, { on: '^MM first', send: { action: 'send', address: 0xbf00, command: 0x16 } }],
  expect: { first: ['NEC', 4, 8, 0], second: ['NEC', 48896, 22, 0] },
  tol: [0],
  checks: () => [{ device: 'part', path: 'presses', equals: 2 }],
  duration: '5s',
};
