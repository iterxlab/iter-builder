/**
 * [INPUT]: 同版 ASCII 命令表、串口助手截图与真实 McuPort 的 uartWorld 测试时钟。
 * [OUTPUT]: 核验 92693 温湿度、79459 RGB 及 79466/7 测温整板的动态字节与协议边界。
 * [POS]: 硬件串口设备的离线协议回归，不模拟内部裸芯片或传感器标定。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asciiProbe } from '../src/sim/devices/uart/ascii-probe.mjs';
import { DEVICE_TYPES } from '../src/sim/devices/index.mjs';
import { uartWorld, MS } from './sim/uart-harness.mjs';

const setup = (model, params = {}) => uartWorld([{
  type: asciiProbe.type, id: 'probe', pins: { tx: 'TX', rx: 'RX' }, model, baud: 9600, ...params,
}]);
const send = (h, text) => { h.send(text); h.advance(60 * MS); return h.text(); };
const set = (h, values) => h.act({ device: 'probe', action: 'set', ...values });

test('ASCII probe is registered only for the serial boards', () => {
  assert.equal(DEVICE_TYPES.get(asciiProbe.type), asciiProbe);
  assert.deepEqual(asciiProbe.chips, ['SHT30-UART', 'TCS230-UART', 'MAX31865-UART']);
});

test('SHT30 serial: automatic at 1 Hz, stop, change physical values, read once and resume', async () => {
  const h = await setup('sht30', { temperature: 32.4, humidity: 70 });
  h.advance(999 * MS);
  assert.equal(h.text(), '');
  h.advance(30 * MS);
  assert.equal(h.text(), 'R:070.0RH 032.4C\r\n');
  assert.equal(send(h, 'Hand\r\n'), 'OK\r\n');
  h.advance(3000 * MS);
  assert.equal(h.text(), '');
  set(h, { temperature: 0, humidity: 100 });
  assert.equal(send(h, 'Read\r\n'), 'R:100.0RH 000.0C\r\n');
  assert.equal(send(h, 'Auto\r\n'), 'OK\r\n');
  set(h, { temperature: 125, humidity: 0.2 });
  h.advance(2010 * MS);
  assert.equal(h.text(), 'R:000.2RH 125.0C\r\n'.repeat(2));
  assert.equal(h.state('probe').unmodeled, 0);
});

test('RGB module: requires CRLF and emits variable-width ASCII, not frequency data', async () => {
  const h = await setup('tcs230');
  assert.equal(send(h, 'AT\r\n'), 'OK\r\n');
  set(h, { red: 206, green: 147, blue: 204 });
  assert.equal(send(h, 'AT+COL'), '');
  const text = send(h, 'OR\r\n');
  assert.equal(text.length, 31);
  assert.equal(text, '+COLOR= R:206 G:147 B:204\r\nOK\r\n');
  set(h, { red: 1, blue: 22, green: 0 });
  assert.equal(send(h, 'AT+COLOR\r\n'), '+COLOR= R:1 G:0 B:22\r\nOK\r\n');
  assert.equal(send(h, 'AT+FRE\r\nAT+COLOR\n'), '');
  assert.equal(h.state('probe').unmodeled, 2);
});

test('RTD board: respond to AT+T with two decimals, no invented relay or calibration responses', async () => {
  const h = await setup('max31865', { temperature: 24.62 });
  assert.equal(send(h, 'AT\r\nAT+T\r\n'), 'OK\r\n+T=24.62\r\nOK\r\n');
  set(h, { temperature: -20.21 });
  assert.equal(send(h, 'AT+T\r\n'), '+T=-20.21\r\nOK\r\n');
  assert.equal(send(h, 'AT+TERRUP+26\r\n'), '');
  assert.equal(h.state('probe').unmodeled, 1);
});

test('bad rates, out-of-range values and cross-model inputs fail before simulation', async () => {
  for (const args of [['sht30', { baud: 115200 }], ['sht30', { temperature: -1 }],
    ['max31865', { temperature: 651 }], ['tcs230', { red: 256 }]]) {
    await assert.rejects(setup(...args), { code: 'SIM_CIRCUIT_INVALID' });
  }
  const h = await setup('sht30');
  for (const values of [{ red: 42 }, { temperature: -1 }, { humidity: 101 }]) {
    assert.throws(() => set(h, values), { code: 'SIM_CIRCUIT_INVALID' });
  }
  assert.throws(() => set(h, { temperature: 126 }), { code: 'SIM_CIRCUIT_INVALID' });
});

test('power cycling cancels pending replies and resets the periodic timer and partial line', async () => {
  const h = await setup('sht30', { humidity: 50, temperature: 10 });
  assert.equal(send(h, 'Hand\r\n'), 'OK\r\n');
  h.send('Read\r\nHa');
  h.act({ device: 'probe', power: false });
  h.advance(2000 * MS);
  assert.equal(h.text(), '');
  h.act({ device: 'probe', power: true });
  assert.equal(send(h, 'nd\r\n'), '');
  h.advance(999 * MS);
  assert.equal(h.text(), 'R:050.0RH 010.0C\r\n');
  assert.equal(h.state('probe').automatic, true);
});

test('oversized or non-ASCII inputs cannot smuggle a valid suffix', async () => {
  const h = await setup('tcs230');
  assert.equal(send(h, 'X'.repeat(4096) + 'AT\r\n'), '');
  assert.equal(send(h, [193, 84, 13, 10]), '');
  assert.equal(send(h, 'AT\r\n'), 'OK\r\n');
  assert.equal(h.state('probe').unmodeled, 2);
});
