const UUID = 'beb5483e-36e1-4688-b7f5-ea07361b26a8';
export default {
  model: 'ble-central',
  sketch: 'ble_central',
  library: { name: 'BLE（arduino-esp32 平台自带）', version: '平台自带 3.3.12', why: 'ESP32 做 BLE 外设的标准写法：平台自带 BLE 库（examples/Server、Notify），教程普遍用它；NimBLE-Arduino 是替代但不是缺省' },
  libs: [],
  boards: { uno: { skip: 'UNO 没有射频，也没有 BLE 库；物理上做不到' } },
  device: () => ({ type: 'ble-central', pins: {}, autoConnect: true }),
  // 手机连上后先读特征（固件 setValue 的 "hello-mm"），再写 "mm42"，固件 onWrite 收到
  steps: [
    { on: '^MM first', send: { action: 'read', uuid: UUID } },
    { on: '^MM first', send: { action: 'write', uuid: UUID, text: 'mm42' } },
  ],
  expect: { first: [1], second: ['mm42'] },
  verify: (r) => {
    const s = r.devices?.part?.state ?? {};
    const read = (s.log ?? []).find((e) => e.kind === 'read');
    return [
      { what: 'phone read the characteristic value', ok: read?.value === Buffer.from('hello-mm').toString('base64'), detail: read ?? s.log },
      { what: 'phone write acknowledged', ok: (s.log ?? []).some((e) => e.kind === 'written'), detail: s.log },
      { what: 'no phone failures', ok: (s.failures ?? []).length === 0, detail: s.failures },
    ];
  },
  duration: '15s',
};
