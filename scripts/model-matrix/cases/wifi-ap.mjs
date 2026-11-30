const NO_RADIO = 'UNO 没有射频，也没有 WiFi/HTTPClient（平台库只在 ESP32 上有）；物理上做不到';
export default {
  model: 'wifi-ap',
  sketch: 'wifi_ap',
  library: { name: 'WiFi + HTTPClient（arduino-esp32 平台自带）', version: '平台自带 3.3.12', why: 'ESP32 联网的标准写法：平台自带 WiFi 与 HTTPClient（examples/BasicHttpClient），没有更主流的第三方替代' },
  libs: [],
  boards: { uno: { skip: NO_RADIO } },
  device: () => ({ type: 'wifi-ap', pins: {}, ssid: 'iterb', password: 'iterb-password', dns: { 'device.lan': '10.0.0.5' }, http: { '/value': '42.5', '/log': 'logged' } }),
  // GET /value 读到电路声明的正文；POST /log 写入后虚拟主机记下 POST 请求
  expect: { first: [200, '42.5'], second: [200, 'logged'] },
  verify: (r) => {
    const http = r.devices?.part?.state?.http ?? [];
    return [
      { what: 'wifi-ap saw GET /value', ok: http.some((h) => h.method === 'GET' && h.path === '/value' && h.status === 200), detail: http },
      { what: 'wifi-ap saw POST /log', ok: http.some((h) => h.method === 'POST' && h.path === '/log' && h.status === 200), detail: http },
    ];
  },
  duration: '20s',
};
