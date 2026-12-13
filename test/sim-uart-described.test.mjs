/**
 * [INPUT]: 依赖 uart-harness 的真实 McuPort + 外设世界、circuits/world 合同、devices/index 的 DEVICE_TYPES 与 describeDevices、
 *          devices/uart/transceiver、devices/uart/described-engine 与 devices/uart/described 的全部导出。
 * [OUTPUT]: Phase 2A 离线回归：
 *           - RS-485 autoDirection（自动流控收发/无回显/无 DE 悬空 unmodeled/Modbus 往返/总线争用 collision/与 DE/RE 或 tied 冲突拒建）与 autoDirection:false 默认合同保持、芯片别名扩充与 TP8485E 250 kbps 速率上限；
 *           - uart-described 引擎编解码与校验、Modbus 两字有符号值、描述符编译与 define.mjs 目录/观测/发布合同；
 *           - uart-sensor 内联 JSON 描述符（自定义魔数帧头、xor8、负温度 i16be + f32be 问答与周期上报、set 注入与越界拒建、兼容 I2C 描述符透传）；
 *           - 4 款内置声明式串口模型（modbus-meter、ndir-gas、mmwave-radar、dy-player）全芯片变体真实串口字节级收发、校验与状态输出验证。
 * [POS]: test/ 下的 Phase 2A 串口外设与收发器离线测试，无需固件工具链，npm test 必跑。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { DEVICE_TYPES, describeDevices } from '../src/sim/devices/index.mjs';
import { DESCRIPTORS } from '../src/sim/devices/described/index.mjs';
import { crc16Modbus } from '../src/sim/devices/uart/modbus.mjs';
import { TRANSCEIVERS } from '../src/sim/devices/uart/transceiver.mjs';
import {
  compileUartDescriptor,
  computeChecksum,
  decodeField,
  encodeField,
  uartSensor,
} from '../src/sim/devices/uart/described-engine.mjs';
import {
  PHASE2_UART_DEVICES,
  UART_DESCRIPTORS,
  dyPlayer,
  mmwaveRadar,
  modbusMeter,
  ndirGas,
} from '../src/sim/devices/uart/described/index.mjs';
import { loadCircuit, normalizeStimulus } from '../src/sim/world/circuit.mjs';
import { MS, uartWorld } from './sim/uart-harness.mjs';

const CHAR_US_9600 = 1e7 / 9600;
const withModbusCrc = (bytes) => [...bytes, ...computeChecksum('modbusCrc16', bytes)];
const withSum8 = (bytes) => [...bytes, ...computeChecksum('sum8', bytes)];
const withNegSum8 = (bytes, from = 0) => [...bytes, ...computeChecksum('negSum8', bytes.slice(from))];
const withXor8 = (bytes) => [...bytes, ...computeChecksum('xor8', bytes)];

const temporarilyRegistered = [];
before(() => {
  for (const def of PHASE2_UART_DEVICES) {
    if (!DEVICE_TYPES.has(def.type)) {
      DEVICE_TYPES.set(def.type, def);
      temporarilyRegistered.push(def.type);
    }
  }
});
after(() => {
  for (const type of temporarilyRegistered) DEVICE_TYPES.delete(type);
  temporarilyRegistered.length = 0;
});

/* ================================================================== *
 *  1. RS-485 自动流控（autoDirection）与收发器芯片扩充
 * ================================================================== */

test('RS-485 & RS-232 transceivers include all Phase 2A chip aliases and ratings', async () => {
  assert.deepEqual(TRANSCEIVERS.rs485.max485.chips, ['MAX485', 'MAX485ESA']);
  assert.deepEqual(TRANSCEIVERS.rs485.max3485.chips, ['MAX3485', 'MAX3485E']);
  assert.deepEqual(TRANSCEIVERS.rs485.sp3485.chips, ['SP3485', 'SP3485E']);
  assert.deepEqual(TRANSCEIVERS.rs485.sp485e.chips, ['SP485E']);
  assert.deepEqual(TRANSCEIVERS.rs485.tp8485e.chips, ['TP8485E']);
  assert.deepEqual(TRANSCEIVERS.rs232.max3232.chips, ['MAX3232', 'MAX3232E']);
  assert.deepEqual(TRANSCEIVERS.rs232.sp3232.chips, ['SP3232E', 'SP3232', 'SP3232EEN']);

  const okTp = await uartWorld([{ id: 'x', type: 'rs485', chip: 'tp8485e', baud: 115200, autoDirection: true, pins: { tx: 'TX', rx: 'RX' } }]);
  assert.equal(okTp.state('x').unmodeled, 0);
  const fastTp = await uartWorld([{ id: 'x', type: 'rs485', chip: 'tp8485e', baud: 500000, autoDirection: true, pins: { tx: 'TX', rx: 'RX' } }]);
  assert.equal(fastTp.state('x').unmodeled, 1, 'TP8485E is slew-rate limited to 250 kbps');
});

test('RS-485 autoDirection rejects wired DE/RE or tied.de/tied.re with SIM_CIRCUIT_INVALID', async () => {
  await assert.rejects(
    loadCircuit({ devices: [{ id: 'x', type: 'rs485', autoDirection: true, tied: { de: 1 }, pins: { tx: 'TX', rx: 'RX' } }] }),
    (e) => e.code === 'SIM_CIRCUIT_INVALID' && /autoDirection/.test(e.message),
  );
  await assert.rejects(
    loadCircuit({ devices: [{ id: 'x', type: 'rs485', autoDirection: true, tied: { re: 0 }, pins: { tx: 'TX', rx: 'RX' } }] }),
    (e) => e.code === 'SIM_CIRCUIT_INVALID' && /autoDirection/.test(e.message),
  );
  await assert.rejects(
    uartWorld([{ id: 'x', type: 'rs485', autoDirection: true, pins: { tx: 'TX', rx: 'RX', de: 'DE' } }]),
    (e) => e.code === 'SIM_CIRCUIT_INVALID' && /autoDirection/.test(e.message),
  );
  await assert.rejects(
    uartWorld([{ id: 'x', type: 'rs485', autoDirection: true, pins: { tx: 'TX', rx: 'RX', re: 'RE' } }]),
    (e) => e.code === 'SIM_CIRCUIT_INVALID' && /autoDirection/.test(e.message),
  );
});

test('RS-485 autoDirection: TX auto-enables driver without echo or floating DE unmodeled, RX listens when idle', async () => {
  const h = await uartWorld([{
    id: 'rs', type: 'rs485', chip: 'sp485e', autoDirection: true, pins: { tx: 'TX', rx: 'RX' },
    modbus: { address: 3, holding: { 0: 0x0898, 1: 0x00c8 } },
  }]);
  let s = h.state('rs');
  assert.deepEqual([s.autoDirection, s.driver, s.receiver, s.unmodeled], [true, false, true, 0]);

  /* 使用 UartLink.send 模拟真实异步串口发送：发字节期间驱动器自动开启、接收器关闭 */
  h.port.uart[0].send([0xaa, 0xbb]);
  h.advance(CHAR_US_9600 / 2);
  s = h.state('rs');
  assert.deepEqual([s.driver, s.receiver], [true, false], 'driver active while MCU transmits');
  h.advance(2 * CHAR_US_9600);
  s = h.state('rs');
  assert.deepEqual([s.driver, s.receiver, s.sent, s.echoed, s.unmodeled], [false, true, 2, 0, 0]);
  assert.deepEqual(h.take(), [], 'auto-direction suppresses self-echo');

  /* 空闲时接收对端 scene 发送 */
  h.act({ device: 'rs', action: 'send', hex: '112233' });
  h.advance(10 * MS);
  assert.deepEqual(h.take(), [0x11, 0x22, 0x33]);
  assert.equal(h.state('rs').delivered, 3);
  assert.equal(h.state('rs').unmodeled, 0);

  /* 经自动流控访问总线上的 Modbus 从站（无需手工控制 DE/RE） */
  const req = withModbusCrc([3, 3, 0, 0, 0, 2]);
  h.port.uart[0].send(req);
  h.advance(30 * MS);
  const reply = h.take();
  assert.deepEqual(reply, withModbusCrc([3, 3, 4, 0x08, 0x98, 0x00, 0xc8]));
  s = h.state('rs');
  assert.deepEqual([s.echoed, s.dropped, s.truncated, s.collisions, s.unmodeled], [0, 0, 0, 0, 0]);
});

test('RS-485 autoDirection records bus collisions when peer transmits during MCU TX', async () => {
  /* 情况 1：MCU 正在异步发字节（hostSending=true），对端同时发字节 → collision + unmodeled，不交付 */
  const a = await uartWorld([{ id: 'rs', type: 'rs485', autoDirection: true, pins: { tx: 'TX', rx: 'RX' } }]);
  a.port.uart[0].send([0x55, 0x66]);
  a.advance(CHAR_US_9600 / 4);
  a.act({ device: 'rs', action: 'send', hex: '99' });
  a.advance(5 * MS);
  assert.deepEqual(a.take(), [], 'contended peer byte must not be delivered');
  assert.ok(a.state('rs').collisions >= 1);
  assert.ok(a.state('rs').unmodeled >= 1);
  assert.ok(a.events.some((e) => e.kind === 'collision'));

  /* 情况 2：对端先占线，MCU 紧接着发重叠字节 → fromMcu 照常记 collision */
  const b = await uartWorld([{ id: 'rs', type: 'rs485', autoDirection: true, pins: { tx: 'TX', rx: 'RX' } }]);
  b.act({ device: 'rs', action: 'send', hex: 'aa' });
  b.advance(CHAR_US_9600 / 2);
  b.send([0x77]);
  assert.equal(b.state('rs').collisions, 1);
  assert.ok(b.events.some((e) => e.kind === 'collision' && e.data.from === 'mcu'));
});

test('RS-485 default (autoDirection: false) preserves floating DE unmodeled and DE=1/RE=0 echo', async () => {
  const floating = await uartWorld([{ id: 'x', type: 'rs485', pins: { tx: 'TX', rx: 'RX' } }]);
  assert.equal(floating.state('x').autoDirection, false);
  assert.equal(floating.state('x').driver, null);
  floating.advance(CHAR_US_9600);
  floating.send([0x42]);
  assert.equal(floating.state('x').unmodeled, 1);

  const manual = await uartWorld([{ id: 'x', type: 'rs485', pins: { tx: 'TX', rx: 'RX', de: 'DE', re: 'RE' } }]);
  manual.port.driver('DE', 1, null);
  manual.port.driver('RE', 0, null);
  manual.advance(CHAR_US_9600);
  manual.send([0xa5]);
  assert.equal(manual.state('x').echoed, 1);
  assert.deepEqual(manual.take(), [0xa5]);
});

/* ================================================================== *
 *  2. uart-described 引擎原语与 define.mjs 合同校验
 * ================================================================== */

test('uart-described checksums and multi-type quantity codecs (u8/u16/i16/u32/u32cdab/f32 + scale/offset/clamp)', () => {
  assert.deepEqual(computeChecksum('sum8', [0xaa, 0x07, 0x02, 0x00, 0x01]), [0xb4]);
  assert.deepEqual(computeChecksum('negSum8', [0x01, 0x86, 0x00, 0x00, 0x00, 0x00, 0x00]), [0x79]);
  assert.deepEqual(computeChecksum('negSum8', [0x10, 0x01, 0x03]), [0xec]);
  assert.deepEqual(computeChecksum('xor8', [0x55, 0x5a, 0x01, 0x02]), [0x0c]);
  assert.deepEqual(computeChecksum('modbusCrc16', [0x01, 0x03, 0x00, 0x00, 0x00, 0x0a]), [0xc5, 0xcd]);
  assert.equal(crc16Modbus([0xfe, 0x04, 0x00, 0x03, 0x00, 0x01]), 0xc5d5);

  assert.deepEqual(encodeField(25, { type: 'u8', offset: 40 }), [65]);
  assert.equal(decodeField([65], 0, { type: 'u8', offset: 40 }), 25);

  assert.deepEqual(encodeField(220.5, { type: 'u16be', scale: 10 }), [0x08, 0x9d]);
  assert.equal(decodeField([0x08, 0x9d], 0, { type: 'u16be', scale: 10 }), 220.5);

  assert.deepEqual(encodeField(200, { type: 'u16le' }), [0xc8, 0x00]);
  assert.equal(decodeField([0xc8, 0x00], 0, { type: 'u16le' }), 200);

  assert.deepEqual(encodeField(-12.5, { type: 'i16be', scale: 10 }), [0xff, 0x83]);
  assert.equal(decodeField([0xff, 0x83], 0, { type: 'i16be', scale: 10 }), -12.5);

  assert.deepEqual(encodeField(-12.5, { type: 'i16le', scale: 10 }), [0x83, 0xff]);
  assert.equal(decodeField([0x83, 0xff], 0, { type: 'i16le', scale: 10 }), -12.5);

  assert.deepEqual(encodeField(0x01020304, { type: 'u32be' }), [0x01, 0x02, 0x03, 0x04]);
  assert.equal(decodeField([0x01, 0x02, 0x03, 0x04], 0, { type: 'u32be' }), 0x01020304);

  assert.deepEqual(encodeField(0x01020304, { type: 'u32cdab' }), [0x03, 0x04, 0x01, 0x02]);
  assert.equal(decodeField([0x03, 0x04, 0x01, 0x02], 0, { type: 'u32cdab' }), 0x01020304);

  const fBytes = encodeField(101.325, { type: 'f32be' });
  assert.equal(fBytes.length, 4);
  assert.ok(Math.abs(decodeField(fBytes, 0, { type: 'f32be' }) - 101.325) < 1e-4);

  /* clamp 钳位验证 */
  assert.deepEqual(encodeField(99999, { type: 'u16be', clamp: [0, 5000] }), [0x13, 0x88]);
  assert.deepEqual(encodeField(-50, { type: 'u8', clamp: [0, 100] }), [0]);
});

test('all 4 built-in UART descriptors are pure JSON and satisfy define.mjs catalog/observations/publishes contracts', async () => {
  assert.deepEqual(PHASE2_UART_DEVICES.map((d) => d.type), ['uart-sensor', 'modbus-meter', 'ndir-gas', 'mmwave-radar', 'dy-player']);
  for (const [type, desc] of Object.entries(UART_DESCRIPTORS)) {
    assert.deepEqual(JSON.parse(JSON.stringify(desc)), desc, `${type} survives JSON round trip`);
    assert.deepEqual(compileUartDescriptor(desc).problems, [], `${type} compiles cleanly`);
  }

  for (const def of [modbusMeter, ndirGas, mmwaveRadar, dyPlayer]) {
    assert.deepEqual(def.needs, ['uart']);
    assert.deepEqual(def.pins, ['tx', 'rx']);
    assert.equal(def.actions.includes('set'), Object.keys(def.setParams).length > 0, def.type);
    for (const [k, spec] of Object.entries(def.setParams)) {
      assert.ok(typeof spec.description === 'string' && spec.description.length > 0, `${def.type}.setParams.${k} description`);
      assert.ok('unit' in spec, `${def.type}.setParams.${k} unit`);
    }
    if (def.chipsBy) {
      assert.deepEqual(Object.keys(def.chipsBy.values), def.params[def.chipsBy.param].values, `${def.type} chipsBy keys match enum`);
      assert.deepEqual(def.chips, [...new Set(Object.values(def.chipsBy.values).flat())], `${def.type} chips = union of chipsBy`);
    }
    const pub = def.observations.filter((o) => o.published !== undefined);
    assert.ok(pub.length > 0, `${def.type} declares published outputs`);
    assert.equal(new Set(pub.map((o) => o.published)).size, 1, `${def.type} publishes one event kind`);
    for (const o of pub) assert.ok(o.description.length > 20, `${def.type}.${o.path} description > 20 chars`);
    const paths = def.observations.map((o) => o.path);
    assert.equal(new Set(paths).size, paths.length, `${def.type} observation paths unique`);

    /* 在真实世界里实例化并核对 state 与 observations、首条发布一致 */
    const h = await uartWorld([{ id: 'd', type: def.type, pins: { tx: 'TX', rx: 'RX' } }]);
    const st = h.state('d');
    for (const key of Object.keys(st)) assert.ok(paths.includes(key), `${def.type}: state.${key} documented`);
    for (const { path, type } of def.observations) {
      assert.equal(Array.isArray(st[path]) ? 'array' : typeof st[path], type, `${def.type}.${path}`);
    }
    h.advance(50 * MS);
    const kind = pub[0].published;
    const ev = h.events.filter((e) => e.device === 'd' && e.kind === kind).at(-1);
    assert.ok(ev, `${def.type} emitted initial ${kind} publication`);
    const expected = Object.fromEntries(pub.map(({ path }) => [path, h.state('d')[path]]));
    assert.deepEqual(ev.data, expected, `${def.type} published data matches state`);
  }
});

/* ================================================================== *
 *  3. uart-sensor 内联 JSON 描述符
 * ================================================================== */

const CUSTOM_UART_DESCRIPTOR = {
  type: 'custom-env-uart',
  baud: 19200,
  quantities: {
    temperature: { min: -40, max: 125, default: -12.5, unit: '°C', description: 'Ambient temperature measured by the custom UART sensor.' },
    pressureKpa: { min: 30, max: 120, default: 101.25, unit: 'kPa', description: 'Barometric pressure in kilopascals.' },
  },
  rx: { header: [0x55, 0x5a], length: 4, checksum: { kind: 'xor8', from: 0 }, cmdOffset: 2 },
  frames: {
    envReply: {
      head: [0x55, 0x5a],
      fields: [
        { quantity: 'temperature', type: 'i16be', scale: 10, clamp: [-400, 1250] },
        { quantity: 'pressureKpa', type: 'f32be' },
      ],
      checksum: { kind: 'xor8', from: 0 },
    },
  },
  commands: [
    { prefix: [0x55, 0x5a, 0x01], reply: 'envReply' },
  ],
  periodic: { intervalMs: 200, frame: 'envReply' },
  published: {
    kind: 'env',
    fields: {
      temperature: ['number', 'Current ambient temperature configured on the custom sensor.', '°C'],
      reads: ['number', 'Query commands answered by the custom UART sensor.'],
    },
  },
};

test('i32be preserves bipolar high-word-first measurements and partial Modbus reads', async () => {
  const field = { type: 'i32be', scale: 1000 };
  for (const word of [-2147483648, -33539, 0, 33577, 2147483647]) {
    const bytes = Buffer.alloc(4);
    bytes.writeInt32BE(word);
    assert.deepEqual(encodeField(word / 1000, field), [...bytes]);
    assert.equal(decodeField([99, ...bytes], 1, field), word / 1000);
  }
  assert.equal(decodeField([255, 255, 255, 255], 0, { type: 'u32be' }), 0xffffffff);
  assert.deepEqual(encodeField(-2147483649, { type: 'i32be' }), [128, 0, 0, 0]);
  const descriptor = {
    type: 'bipolar-meter', baud: 9600,
    quantities: { current: { min: -70, max: 70, default: -33.539, unit: 'mA' } },
    modbus: { functions: [3], holding: [{ addr: 0, quantity: 'current', ...field }] },
  };
  const h = await uartWorld([{ id: 'meter', type: 'uart-sensor', pins: { tx: 'TX', rx: 'RX' }, descriptor }]);
  for (const [start, count, data] of [[0, 2, [255, 255, 124, 253]], [0, 1, [255, 255]], [1, 1, [124, 253]]]) {
    h.send(withModbusCrc([1, 3, 0, start, 0, count]));
    h.advance(50 * MS);
    assert.deepEqual(h.take(), withModbusCrc([1, 3, data.length, ...data]));
  }
});

test('uart-sensor inline descriptor: query/reply, periodic reporting, set injection, validation & foreign I2C safety', async () => {
  /* 传 I2C 描述符给 uartSensor.setParams/observations 不崩溃 */
  assert.deepEqual(uartSensor.setParams({ descriptor: DESCRIPTORS.bh1750 }), {});
  assert.deepEqual(uartSensor.observations({ descriptor: DESCRIPTORS.bh1750 }), []);

  /* 传合法 UART 描述符能动态导出 setParams 和 observations */
  const dynSet = uartSensor.setParams({ descriptor: CUSTOM_UART_DESCRIPTOR });
  assert.deepEqual(Object.keys(dynSet), ['temperature', 'pressureKpa']);
  assert.equal(dynSet.temperature.unit, '°C');

  const descriptor = JSON.parse(JSON.stringify(CUSTOM_UART_DESCRIPTOR));
  const h = await uartWorld([{
    id: 'env', type: 'uart-sensor', pins: { tx: 'TX', rx: 'RX' },
    descriptor, values: { temperature: -12.5, pressureKpa: 101.25 },
  }]);

  /* 被动问询：55 5A 01 + xor8 */
  h.send(withXor8([0x55, 0x5a, 0x01]));
  h.advance(20 * MS);
  const reply = h.take();
  assert.equal(reply.length, 9);
  assert.deepEqual(reply.slice(0, 2), [0x55, 0x5a]);
  assert.equal(decodeField(reply, 2, { type: 'i16be', scale: 10 }), -12.5);
  assert.ok(Math.abs(decodeField(reply, 4, { type: 'f32be' }) - 101.25) < 1e-4);
  assert.deepEqual([reply[8]], computeChecksum('xor8', reply.slice(0, 8)));
  assert.equal(h.state('env').reads, 1);

  /* set 注入新值 → 200 ms 周期主动上报帧带上更新值 */
  h.act({ device: 'env', action: 'set', temperature: 36.8, pressureKpa: 98.5 });
  h.advance(200 * MS);
  const periodic = h.take();
  assert.equal(periodic.length, 9);
  assert.equal(decodeField(periodic, 2, { type: 'i16be', scale: 10 }), 36.8);
  assert.ok(Math.abs(decodeField(periodic, 4, { type: 'f32be' }) - 98.5) < 1e-4);
  assert.equal(h.state('env').frames, 1);

  /* 非法内联描述符与越界 set 在加载前以 SIM_CIRCUIT_INVALID 拒绝 */
  await assert.rejects(
    loadCircuit({ devices: [{ id: 'bad', type: 'uart-sensor', pins: { tx: 'TX', rx: 'RX' }, descriptor: { ...descriptor, quantities: { at: { min: 0, max: 1, default: 0 } } } }] }),
    { code: 'SIM_CIRCUIT_INVALID' },
  );
  await assert.rejects(
    loadCircuit({ devices: [{ id: 'bad', type: 'uart-sensor', pins: { tx: 'TX', rx: 'RX' }, descriptor, values: { temperature: 500 } }] }),
    { code: 'SIM_CIRCUIT_INVALID' },
  );
  const circuit = await loadCircuit({ devices: [{ id: 'env', type: 'uart-sensor', pins: { tx: 'TX', rx: 'RX' }, descriptor }] });
  assert.throws(() => normalizeStimulus({ device: 'env', action: 'set', temperature: -100 }, circuit.devices), { code: 'SIM_CIRCUIT_INVALID' });
});

/* ================================================================== *
 *  4. 内置模型 1：modbus-meter（PZEM004T / AC301 / SUI-101A）
 * ================================================================== */

test('modbus-meter PZEM004T: 0x04/0x03 register encoding, set injection, 0x42 reset energy, CRC & exceptions', async () => {
  const h = await uartWorld([{
    id: 'm', type: 'modbus-meter', model: 'pzem004t', address: 1, pins: { tx: 'TX', rx: 'RX' },
    voltage: 220.5, current: 1.234, activePower: 272.1, energy: 12.345, frequency: 50.1, powerFactor: 0.98,
  }]);

  /* 读全部 10 个输入寄存器（0x04） */
  h.send(withModbusCrc([0x01, 0x04, 0x00, 0x00, 0x00, 0x0a]));
  h.advance(50 * MS);
  const rep = h.take();
  assert.equal(rep.length, 25); // addr + fn + len(20) + 20 data + 2 crc
  assert.deepEqual(rep.slice(0, 3), [0x01, 0x04, 20]);
  assert.deepEqual(rep.slice(-2), computeChecksum('modbusCrc16', rep.slice(0, -2)));
  assert.equal(decodeField(rep, 3, { type: 'u16be', scale: 10 }), 220.5);
  assert.equal(decodeField(rep, 5, { type: 'u32cdab', scale: 1000 }), 1.234);
  assert.equal(decodeField(rep, 9, { type: 'u32cdab', scale: 10 }), 272.1);
  assert.equal(decodeField(rep, 13, { type: 'u32cdab', scale: 1000 }), 12.345);
  assert.equal(decodeField(rep, 17, { type: 'u16be', scale: 10 }), 50.1);
  assert.equal(decodeField(rep, 19, { type: 'u16be', scale: 100 }), 0.98);
  assert.equal(decodeField(rep, 21, { type: 'u16be' }), 0);

  /* set 注入新值 + 0x03 读保持寄存器 */
  h.act({ device: 'm', action: 'set', voltage: 231.4, current: 5.5, activePower: 1272.7, energy: 45.678 });
  h.send(withModbusCrc([0x01, 0x03, 0x00, 0x00, 0x00, 0x07]));
  h.advance(50 * MS);
  const rep2 = h.take();
  assert.deepEqual(rep2.slice(0, 3), [0x01, 0x03, 14]);
  assert.equal(decodeField(rep2, 3, { type: 'u16be', scale: 10 }), 231.4);
  assert.equal(decodeField(rep2, 5, { type: 'u32cdab', scale: 1000 }), 5.5);
  assert.equal(decodeField(rep2, 9, { type: 'u32cdab', scale: 10 }), 1272.7);
  assert.equal(decodeField(rep2, 13, { type: 'u32cdab', scale: 1000 }), 45.678);

  /* PZEM004T 0x42 清零电能 */
  h.send(withModbusCrc([0x01, 0x42]));
  h.advance(30 * MS);
  assert.deepEqual(h.take(), withModbusCrc([0x01, 0x42]));
  assert.equal(h.state('m').energy, 0);

  /* 越界地址返回异常 0x02；坏 CRC 静默丢弃计 badFrames；未支持功能码 0x05 返回异常 0x01 并计 unmodeled */
  h.send(withModbusCrc([0x01, 0x04, 0x00, 0x20, 0x00, 0x01]));
  h.advance(30 * MS);
  assert.deepEqual(h.take(), withModbusCrc([0x01, 0x84, 0x02]));

  const bad = withModbusCrc([0x01, 0x04, 0x00, 0x00, 0x00, 0x01]);
  bad[7] ^= 0xff;
  h.send(bad);
  h.advance(30 * MS);
  assert.deepEqual(h.take(), []);
  assert.equal(h.state('m').badFrames, 1);

  h.send(withModbusCrc([0x01, 0x05, 0x00, 0x00, 0xff, 0x00]));
  h.advance(30 * MS);
  assert.deepEqual(h.take(), withModbusCrc([0x01, 0x85, 0x01]));
  assert.equal(h.state('m').unmodeled, 1);
});

test('modbus-meter AC301 and SUI-101A encode voltage/current/power/energy with model-specific register maps', async () => {
  const ac = await uartWorld([{
    id: 'm', type: 'modbus-meter', model: 'ac301', address: 2, pins: { tx: 'TX', rx: 'RX' },
    voltage: 225.3, current: 3.45, activePower: 777.2, energy: 88.25,
  }]);
  ac.send(withModbusCrc([0x02, 0x03, 0x00, 0x00, 0x00, 0x05]));
  ac.advance(50 * MS);
  const r1 = ac.take();
  assert.deepEqual(r1.slice(0, 3), [0x02, 0x03, 10]);
  assert.deepEqual(r1.slice(-2), computeChecksum('modbusCrc16', r1.slice(0, -2)));
  assert.equal(decodeField(r1, 3, { type: 'u16be', scale: 10 }), 225.3);
  assert.equal(decodeField(r1, 5, { type: 'u16be', scale: 100 }), 3.45);
  assert.equal(decodeField(r1, 7, { type: 'u16be', scale: 10 }), 777.2);
  assert.equal(decodeField(r1, 9, { type: 'u32be', scale: 100 }), 88.25);

  const sui = await uartWorld([{
    id: 'm', type: 'modbus-meter', model: 'sui-101a', address: 1, pins: { tx: 'TX', rx: 'RX' },
    voltage: 219.85, current: 2.345, activePower: 515.55, energy: 10.125,
  }]);
  sui.send(withModbusCrc([0x01, 0x04, 0x00, 0x00, 0x00, 0x06]));
  sui.advance(50 * MS);
  const r2 = sui.take();
  assert.deepEqual(r2.slice(0, 3), [0x01, 0x04, 12]);
  assert.equal(decodeField(r2, 3, { type: 'u16be', scale: 100 }), 219.85);
  assert.equal(decodeField(r2, 5, { type: 'u16be', scale: 1000 }), 2.345);
  assert.equal(decodeField(r2, 7, { type: 'u32be', scale: 100 }), 515.55);
  assert.equal(decodeField(r2, 11, { type: 'u32be', scale: 1000 }), 10.125);
});

/* ================================================================== *
 *  5. 内置模型 2：ndir-gas（MHZ14A / ACD1200 / ZE08 / S8）
 * ================================================================== */

test('ndir-gas MHZ14A: passive 0x86 query, mode switch to active periodic upload, negSum8 verification', async () => {
  const h = await uartWorld([{ id: 'g', type: 'ndir-gas', model: 'mhz14a', concentration: 850, temperature: 24, pins: { tx: 'TX', rx: 'RX' } }]);
  h.send(withNegSum8([0xff, 0x01, 0x86, 0, 0, 0, 0, 0], 1));
  h.advance(30 * MS);
  const rep = h.take();
  assert.equal(rep.length, 9);
  assert.deepEqual(rep.slice(0, 2), [0xff, 0x86]);
  assert.equal(decodeField(rep, 2, { type: 'u16be' }), 850);
  assert.equal(decodeField(rep, 4, { type: 'u8', offset: 40 }), 24);
  assert.deepEqual([rep[8]], computeChecksum('negSum8', rep.slice(1, 8)));

  /* 切换到主动模式并更新浓度，验证 1 s 周期主动上报帧 */
  h.send(withNegSum8([0xff, 0x01, 0x78, 0x40, 0, 0, 0, 0], 1));
  h.act({ device: 'g', action: 'set', concentration: 1420 });
  h.advance(1100 * MS);
  const active = h.take();
  assert.equal(active.length, 9);
  assert.equal(decodeField(active, 2, { type: 'u16be' }), 1420);
  assert.equal(h.state('g').mode, 'active');
  assert.equal(h.state('g').frames, 1);

  /* 坏校验和帧丢弃并计 badFrames */
  h.send([0xff, 0x01, 0x86, 0, 0, 0, 0, 0, 0x00]);
  h.advance(20 * MS);
  assert.equal(h.state('g').badFrames, 1);
});

test('ndir-gas ACD1200, ZE08 and Senseair S8 protocols encode gas concentration accurately', async () => {
  /* ACD1200: 10 01 03 EC → 20 05 03 hi lo 00 00 negSum8(from 0) */
  const acd = await uartWorld([{ id: 'g', type: 'ndir-gas', model: 'acd1200', concentration: 1120, pins: { tx: 'TX', rx: 'RX' } }]);
  acd.send([0x10, 0x01, 0x03, 0xec]);
  acd.advance(30 * MS);
  const rAcd = acd.take();
  assert.equal(rAcd.length, 8);
  assert.deepEqual(rAcd.slice(0, 3), [0x20, 0x05, 0x03]);
  assert.equal(decodeField(rAcd, 3, { type: 'u16be' }), 1120);
  assert.deepEqual([rAcd[7]], computeChecksum('negSum8', rAcd.slice(0, 7)));

  /* ZE08: 默认主动上报 1 s 帧 FF 17 04 00 hi lo 13 88 cs，且支持 0x78 41 切问答 + 0x86 查询 */
  const ze = await uartWorld([{ id: 'g', type: 'ndir-gas', model: 'ze08', concentration: 32, pins: { tx: 'TX', rx: 'RX' } }]);
  ze.advance(1050 * MS);
  const rZeActive = ze.take();
  assert.equal(rZeActive.length, 9);
  assert.deepEqual(rZeActive.slice(0, 4), [0xff, 0x17, 0x04, 0x00]);
  assert.equal(decodeField(rZeActive, 4, { type: 'u16be' }), 32);
  assert.deepEqual(rZeActive.slice(6, 8), [0x13, 0x88]);
  assert.deepEqual([rZeActive[8]], computeChecksum('negSum8', rZeActive.slice(1, 8)));

  ze.send(withNegSum8([0xff, 0x01, 0x78, 0x41, 0, 0, 0, 0], 1));
  ze.send(withNegSum8([0xff, 0x01, 0x86, 0, 0, 0, 0, 0], 1));
  ze.advance(30 * MS);
  const rZeQa = ze.take();
  assert.equal(rZeQa.length, 9);
  assert.equal(decodeField(rZeQa, 2, { type: 'u16be' }), 40, '32 ppb CH2O ≈ 40 µg/m³');
  assert.equal(decodeField(rZeQa, 6, { type: 'u16be' }), 32);

  /* Senseair S8: FE 04 00 03 00 01 D5 C5 → FE 04 02 hi lo crcLo crcHi */
  const s8 = await uartWorld([{ id: 'g', type: 'ndir-gas', model: 's8', concentration: 780, pins: { tx: 'TX', rx: 'RX' } }]);
  s8.send([0xfe, 0x04, 0x00, 0x03, 0x00, 0x01, 0xd5, 0xc5]);
  s8.advance(40 * MS);
  const rS8 = s8.take();
  assert.deepEqual(rS8, withModbusCrc([0xfe, 0x04, 0x02, 0x03, 0x0c]));
});

/* ================================================================== *
 *  6. 内置模型 3：mmwave-radar（LD2411S / LD6003 / R60A / S3KM111L）
 * ================================================================== */

test('mmwave-radar periodic presence/distance/stationary frames across all 4 radar models', async () => {
  /* LD2411S: 无人(0) → 运动(1, 200cm) → 静止微动(2, 135cm) + Hi-Link 固件查询 */
  const ld = await uartWorld([{ id: 'r', type: 'mmwave-radar', model: 'ld2411s', intervalMs: 100, pins: { tx: 'TX', rx: 'RX' } }]);
  assert.equal(ld.state('r').baud, 256000);
  ld.advance(120 * MS);
  assert.deepEqual(ld.take(), [0xaa, 0xaa, 0x00, 0x00, 0x00, 0x55, 0x55], 'no target frame');

  ld.act({ device: 'r', action: 'set', presence: true, motion: true, distanceCm: 200, energy: 80 });
  ld.advance(100 * MS);
  assert.deepEqual(ld.take(), [0xaa, 0xaa, 0x01, 0xc8, 0x00, 0x55, 0x55], 'moving target at 200 cm');

  ld.act({ device: 'r', action: 'set', presence: true, motion: false, distanceCm: 135 });
  ld.advance(100 * MS);
  assert.deepEqual(ld.take(), [0xaa, 0xaa, 0x02, 0x87, 0x00, 0x55, 0x55], 'stationary target at 135 cm');
  assert.equal(ld.state('r').targetState, 2);

  /* LD2411S 配置帧查询固件 */
  ld.send([0xfd, 0xfc, 0xfb, 0xfa, 0x02, 0x00, 0xa0, 0x00, 0x04, 0x03, 0x02, 0x01]);
  ld.advance(10 * MS);
  const ack = ld.take();
  assert.deepEqual(ack.slice(0, 8), [0xfd, 0xfc, 0xfb, 0xfa, 0x0c, 0x00, 0xa0, 0x01]);
  assert.deepEqual(ack.slice(-4), [0x04, 0x03, 0x02, 0x01]);

  /* LD6003: 55 5A 05 [state] [dist u16be] [energy] [motion] [sum8] */
  const ld6 = await uartWorld([{
    id: 'r', type: 'mmwave-radar', model: 'ld6003', intervalMs: 100,
    presence: true, motion: true, distanceCm: 310, energy: 72, pins: { tx: 'TX', rx: 'RX' },
  }]);
  ld6.advance(120 * MS);
  assert.deepEqual(ld6.take(), withSum8([0x55, 0x5a, 0x05, 0x01, 0x01, 0x36, 72, 0x01]));

  /* R60A: 53 59 80 02 00 04 [state] [dist u16be] [energy] [sum8] 54 43 */
  const r60 = await uartWorld([{
    id: 'r', type: 'mmwave-radar', model: 'r60a', intervalMs: 100,
    presence: true, motion: false, distanceCm: 180, energy: 55, pins: { tx: 'TX', rx: 'RX' },
  }]);
  r60.advance(120 * MS);
  const r60Body = [0x53, 0x59, 0x80, 0x02, 0x00, 0x04, 0x02, 0x00, 0xb4, 55];
  assert.deepEqual(r60.take(), [...withSum8(r60Body), 0x54, 0x43]);

  /* S3KM111L: FF [state] [dist u16be] [energy] [sum8] */
  const s3k = await uartWorld([{
    id: 'r', type: 'mmwave-radar', model: 's3km111l', intervalMs: 100,
    presence: true, motion: true, distanceCm: 95, energy: 64, pins: { tx: 'TX', rx: 'RX' },
  }]);
  s3k.advance(120 * MS);
  assert.deepEqual(s3k.take(), withSum8([0xff, 0x01, 0x00, 0x5f, 64]));
});

/* ================================================================== *
 *  7. 内置模型 4：dy-player（DY-SV17F/DY-HV20T/DY-HV8F/DY-HL50F/DY1900A）
 * ================================================================== */

test('dy-player: 0xAA play/pause/stop/track/volume/query commands and checksum error counted as unmodeled', async () => {
  assert.deepEqual(dyPlayer.chips, ['DY-SV17F', 'DY-HV20T', 'DY-HV8F', 'DY-HL50F', 'DY1900A']);
  const h = await uartWorld([{ id: 'p', type: 'dy-player', tracks: 12, pins: { tx: 'TX', rx: 'RX' } }]);
  assert.deepEqual([h.state('p').track, h.state('p').volume, h.state('p').playing, h.state('p').status], [1, 20, false, 'stopped']);

  /* 指定曲目 5 播放：AA 07 02 00 05 B8 */
  h.send(withSum8([0xaa, 0x07, 0x02, 0x00, 0x05]));
  assert.deepEqual([h.state('p').track, h.state('p').playing, h.state('p').status], [5, true, 'playing']);

  /* 查询播放状态（0x01）与当前曲目（0x0D） */
  h.send(withSum8([0xaa, 0x01, 0x00]));
  h.advance(20 * MS);
  assert.deepEqual(h.take(), withSum8([0xaa, 0x01, 0x01, 0x01]));

  h.send(withSum8([0xaa, 0x0d, 0x00]));
  h.advance(20 * MS);
  assert.deepEqual(h.take(), withSum8([0xaa, 0x0d, 0x02, 0x00, 0x05]));

  /* 暂停（0x03）、恢复播放（0x02）、下一曲（0x06）、上一曲（0x05） */
  h.send(withSum8([0xaa, 0x03, 0x00]));
  assert.deepEqual([h.state('p').playing, h.state('p').paused, h.state('p').status], [false, true, 'paused']);
  h.send(withSum8([0xaa, 0x02, 0x00]));
  assert.equal(h.state('p').playing, true);
  h.send(withSum8([0xaa, 0x06, 0x00]));
  assert.equal(h.state('p').track, 6);
  h.send(withSum8([0xaa, 0x05, 0x00]));
  assert.equal(h.state('p').track, 5);

  /* 音量设置（0x13）、音量加减（0x14/0x15）及钳位 */
  h.send(withSum8([0xaa, 0x13, 0x01, 29]));
  assert.equal(h.state('p').volume, 29);
  h.send(withSum8([0xaa, 0x14, 0x00]));
  h.send(withSum8([0xaa, 0x14, 0x00]));
  assert.equal(h.state('p').volume, 30, 'volume clamps at 30');
  h.send(withSum8([0xaa, 0x15, 0x00]));
  assert.equal(h.state('p').volume, 29);

  /* 查询总曲目数（0x0C） */
  h.send(withSum8([0xaa, 0x0c, 0x00]));
  h.advance(20 * MS);
  assert.deepEqual(h.take(), withSum8([0xaa, 0x0c, 0x02, 0x00, 0x0c]));

  /* 校验和错误计 badFrames 且计 unmodeled，不改变状态，后续合法帧自动重新对齐 */
  const bad = [0xaa, 0x13, 0x01, 0x05, 0x00]; // 正确校验和应为 0xC3
  h.send(bad);
  assert.equal(h.state('p').volume, 29, 'bad checksum must not mutate volume');
  assert.equal(h.state('p').badFrames, 1);
  assert.equal(h.state('p').unmodeled, 1);
  assert.ok(h.events.some((e) => e.kind === 'unmodeled' && /checksum/i.test(e.data.reason)));

  /* 超界音量（>30）与超界曲目（>tracks）计 unmodeled */
  h.send(withSum8([0xaa, 0x13, 0x01, 35]));
  h.send(withSum8([0xaa, 0x07, 0x02, 0x00, 0x63]));
  assert.equal(h.state('p').volume, 29);
  assert.equal(h.state('p').track, 5);
  assert.equal(h.state('p').unmodeled, 3);

  /* 重新对齐后继续正常响应停止命令（0x04） */
  h.send(withSum8([0xaa, 0x04, 0x00]));
  assert.deepEqual([h.state('p').playing, h.state('p').status], [false, 'stopped']);

  /* 前导噪声字节后自动对齐到 0xAA + 0x1F 选曲不播放 + 未知命令 0x22 计 unmodeled */
  h.send([0x00, 0x12, 0x55, ...withSum8([0xaa, 0x1f, 0x02, 0x00, 0x09])]);
  assert.deepEqual([h.state('p').track, h.state('p').playing, h.state('p').status], [9, false, 'stopped']);
  h.send(withSum8([0xaa, 0x22, 0x00]));
  assert.equal(h.state('p').unmodeled, 4);

  /* 发布输出校验 */
  h.advance(50 * MS);
  const lastPub = h.events.filter((e) => e.device === 'p' && e.kind === 'player').at(-1);
  assert.deepEqual(lastPub.data, { track: 9, volume: 29, playing: false, status: 'stopped' });

  /* 断电再上电重置易失播放状态，保留 tracks */
  h.act({ device: 'p', power: false });
  h.act({ device: 'p', power: true });
  assert.deepEqual([h.state('p').tracks, h.state('p').track, h.state('p').volume, h.state('p').playing], [12, 1, 20, false]);
});

test('uart-described compile rejects SET_ENVELOPE names and handles power cycle + split multi-byte headers', async () => {
  for (const reserved of ['at', 'device', 'action', 'power', 'console']) {
    const { spec, problems } = compileUartDescriptor({
      type: 'bad-env',
      quantities: { [reserved]: { min: 0, max: 10, default: 0 } },
    });
    assert.equal(spec, null);
    assert.ok(problems.some((p) => p.includes('set action envelope')), reserved);
  }

  /* 分段到达的前导噪声 + 多字节魔数头 [0x55, 0x5a] 对齐 */
  const h = await uartWorld([{
    id: 'env', type: 'uart-sensor', pins: { tx: 'TX', rx: 'RX' },
    descriptor: CUSTOM_UART_DESCRIPTOR,
  }]);
  h.send([0x11, 0x55]); // 噪声 + 部分帧头
  h.send([0x5a, 0x01, ...computeChecksum('xor8', [0x55, 0x5a, 0x01])]);
  h.advance(20 * MS);
  assert.equal(h.take().length, 9);
  assert.equal(h.state('env').reads, 1);

  /* 雷达断电停发周期帧，复电后恢复周期上报 */
  const r = await uartWorld([{ id: 'r', type: 'mmwave-radar', model: 'ld2411s', intervalMs: 100, pins: { tx: 'TX', rx: 'RX' } }]);
  r.act({ device: 'r', power: false });
  r.advance(250 * MS);
  assert.deepEqual(r.take(), []);
  assert.equal(r.state('r').frames, 0);
  r.act({ device: 'r', power: true });
  r.advance(120 * MS);
  assert.equal(r.take().length, 7);
  assert.equal(r.state('r').frames, 1);
});
