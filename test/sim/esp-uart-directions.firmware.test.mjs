/**
 * [INPUT]: 公开的 simulate 接口与 esp_uart_directions、esp_uart_tx_only、esp8266_uart1 草图；需要 esp32 与 esp8266 平台，不用外部库。
 * [OUTPUT]: 经典 ESP32 真实固件证据：两路串口都只给 RX（Serial1.begin(…, rx, -1)）、波特率不同，各收各的；begin 之后 setPins 才给 TX，只接 TX 的器件按原来的波特率收到指令；两脚都接时收发都通。
 *           两路串口都只给 TX、波特率不同时，各按各的波特率发（esp_uart_tx_only）。
 *           ESP8266 的 UART1 只有 TX（GPIO2）：接在这根脚上的板子收到指令。
 * [POS]: 端到端回归；ITERB_E2E=1 才跑。同样的接线规则在 uart-one-direction.test.mjs 有离线用例。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const enabled = process.env.ITERB_E2E === '1';

test('ESP32 classic: UART devices wired to RX only, TX only and both pins', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  let out = ''; let asked = false; const control = {};
  const result = await simulate(ctx, {
    sketch: fileURLToPath(new URL('./sketches/esp_uart_directions/', import.meta.url)), fqbn: 'esp32:esp32:esp32', duration: '10s', until: 'uart done', control,
    onSerial(chunk) {
      out += chunk;
      if (asked || !out.includes('listening')) return;
      asked = true;
      control.send({ device: 'reader', action: 'event', tag: '62E3086CED' });
      control.send({ device: 'voice', action: 'event', id: 1 });
    },
    circuit: {
      devices: [
        { id: 'reader', type: 'uart-event', model: 'rdm6300', pins: { rx: 'GPIO16' } },
        { id: 'voice', type: 'uart-event', baud: 115200, frames: '1=68 65 6C 6C 6F', pins: { rx: 'GPIO18' } },
        { id: 'txOnly', type: 'serial-servo-board', pins: { tx: 'GPIO17' } },
        { id: 'both', type: 'serial-servo-board', pins: { tx: 'GPIO21', rx: 'GPIO22' } },
      ],
    },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  const lines = result.serial.trim().split(/\r?\n/);
  /* RDM6300 规格书的例子：卡 62E3086CED，校验 08 */
  assert.deepEqual(lines.slice(lines.indexOf('listening')), ['listening', 'one 62E3086CED08', 'rate 9600', 'two hello', 'txonly 0', 'both OK', 'uart done']);
  assert.deepEqual(result.devices.txOnly.state.pulses, { 1: 1600 });
  assert.deepEqual(result.devices.both.state.pulses, { 2: 1700 });
  assert.deepEqual((result.warnings ?? []).filter((w) => w.driver === 'uart-silent'), []);
});

test('ESP32 classic: two UARTs opened without an RX pin each keep their own baud rate', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const accepted = {};
  const result = await simulate(ctx, {
    sketch: fileURLToPath(new URL('./sketches/esp_uart_tx_only/', import.meta.url)), fqbn: 'esp32:esp32:esp32', duration: '5s', until: 'tx done',
    onDeviceEvent: (e) => { if (e.data?.commands === 1) accepted[e.device] ??= e.us ?? e.at * 1000; },
    circuit: { devices: [{ id: 'slow', type: 'serial-servo-board', pins: { tx: 'GPIO17' } }, { id: 'fast', type: 'serial-servo-board', baud: 115200, pins: { tx: 'GPIO19' } }] },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  /* 15 个字节、每个 10 位：9600 波特 15.6 ms，115200 波特 1.3 ms */
  const laterMs = (accepted.slow - accepted.fast) / 1000;
  assert.ok(Math.abs(laterMs - 14.3) < 2, `the 9600 baud board finished ${laterMs} ms after the 115200 baud one`);
});

test('ESP8266: a board on GPIO2 obeys UART1, which has no RX pin', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const result = await simulate(ctx, {
    sketch: fileURLToPath(new URL('./sketches/esp8266_uart1/', import.meta.url)), fqbn: 'esp8266:esp8266:nodemcuv2', duration: '5s', until: 'uart1 done',
    circuit: { devices: [{ id: 'board', type: 'serial-servo-board', pins: { tx: 'GPIO2' } }] },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  assert.deepEqual(result.devices.board.state.pulses, { 1: 1600 });
});
