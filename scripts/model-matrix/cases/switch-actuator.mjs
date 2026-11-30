import { runsOk } from '../lib/batch-d-util.mjs';
export default {
  model: 'switch-actuator',
  library: { name: 'Arduino 核心', version: '平台自带', why: '继电器 / 有源蜂鸣器 / MOSFET 负载模块的通用写法就是 digitalWrite（模块厂示例与 Arduino 教程都不用库）' },
  libs: [],
  sketch: 'switch_actuator',
  device: (p) => ({ type: 'switch-actuator', pins: { pin: p.G0 }, kind: 'relay', activeLevel: 'high' }),
  serial: ['^MM switched'],
  checks: () => [{ device: 'part', path: 'on', equals: false }, { device: 'part', path: 'onCount', equals: 2 }],
  verify: (r) => [{ what: 'relay 2×300 ms, gap 200 ms', ...runsOk(r.devices?.part?.state?.intervals, { count: 2, onMs: [300, 0.5], gapMs: [200, 0.5] }) }],
  duration: '4s',
};
