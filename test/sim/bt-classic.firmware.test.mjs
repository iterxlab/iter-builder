/**
 * [INPUT]: 依赖 src/index 的 simulate/build/createContext，test/sim/sketches/esp_bt_spp（Arduino BluetoothSerial，经典蓝牙 SPP）。
 * [OUTPUT]: 端到端证据：经典 ESP32（QEMU + Bluedroid）上 BluetoothSerial 的固件如实得到“经典蓝牙没有建模”——radio.linked 有 bt-classic（没有 ble），
 *           warnings 有 driver 'bt-classic'，并列出虚拟 LE 控制器拒绝的 BR/EDR 命令；ESP32-C3 硅片没有 BR/EDR，同一 sketch 编译失败（BluetoothSerial 不存在），这是正确结果。
 * [POS]: test/sim 的固件级回归；ITERB_E2E=1 时运行（QEMU 需本机已装 qemu-xtensa，按需下载）。离线规则在 ble-peripheral.test.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build, createContext, simulate } from '../../src/index.mjs';
import { followFirmware } from './follow.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const enabled = process.env.ITERB_E2E === '1';
const SKETCH = path.join(HERE, 'sketches', 'esp_bt_spp');

/* 墙钟引擎：跟着固件的 bt-begin= 输出结束，duration 只是兜底上限 */
test('ESP32 classic (QEMU): BluetoothSerial is reported as unmodeled classic Bluetooth, not as BLE and not as silence', { skip: !enabled }, async () => {
  const follow = followFirmware([{ name: 'begun', serial: /bt-begin=\d/ }]);
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, { sketch: SKETCH, fqbn: 'esp32:esp32:esp32', duration: '60s', circuit: { devices: [{ id: 'led', type: 'led', pins: { pin: 'GPIO2' } }] },
    signal: follow.signal, onSerial: follow.onSerial, onDeviceEvent: follow.onDeviceEvent });
  assert.equal(r.engine, 'qemu');
  assert.deepEqual(r.radio.linked.map((l) => l.use), ['bt-classic']);
  const w = r.warnings.find((x) => x.driver === 'bt-classic');
  assert.ok(w, JSON.stringify(r.warnings));
  assert.ok(w.symbols.includes('esp_spp_enhanced_init'));
  assert.match(w.message, /classic Bluetooth .* not modeled/);
  assert.match(w.message, /Unknown HCI Command to .*Write_Class_Of_Device/, w.message);
  assert.match(r.serial, /bt-begin=[01]/);
});

test('ESP32 classic without a circuit: the gap is still reported from the ELF alone', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, { sketch: SKETCH, fqbn: 'esp32:esp32:esp32', duration: '2s' });
  assert.deepEqual(r.radio.linked.map((l) => l.use), ['bt-classic']);
  assert.match(r.warnings.find((x) => x.driver === 'bt-classic').message, /not observed/);
});

test('ESP32-C3 has no BR/EDR in silicon: BluetoothSerial does not compile', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  await assert.rejects(build(ctx, { sketch: SKETCH, fqbn: 'esp32:esp32:esp32c3' }), (e) => e.code === 'COMMAND_FAILED' && /'BluetoothSerial' does not name a type/.test(e.details.stderr));
});
