/**
 * [INPUT]: uart-harness 的真实 McuPort + 外设世界；测试自己当 MCU 发字节、驱动 KEY / SET / M0 / M1。
 * [OUTPUT]: uart-bridge 离线回归：透传（连接型连上前丢字节、广播型一直透传、空中注入回到 MCU、serial 事件）、HC-05 KEY 高上电进 38400 AT 模式与命令表、
 *           设置掉电保存与 AT+UART 改数据波特率、STATE 随连接、HC-06 未连接时按字节间隔受理 AT、HC-12 SET 低 40 ms 后受理、参数退出后生效、
 *           E32 M1M0 配置态 C1C1C1 读参数、C0 写参数改波特率、未建模命令计 unmodeled、型号外的引脚在加载时失败。
 * [POS]: test/sim 中无需工具链的透传模组行为测试；取舍依据见 src/sim/devices/uart/uart-bridge.mjs 文件头。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { MS, uartWorld } from './uart-harness.mjs';

const bridge = (params, options) => uartWorld([{ id: 'b', type: 'uart-bridge', pins: { tx: 'TX', rx: 'RX' }, ...params }], options);

test('catalog: send / connect / disconnect, per-model optional pins', () => {
  const entry = describeDevices().find((d) => d.type === 'uart-bridge');
  assert.deepEqual(entry.actions, ['send', 'connect', 'disconnect']);
  assert.deepEqual(entry.variants.pins.hc05.optional, ['key', 'state']);
  assert.deepEqual(entry.variants.pins.e32.optional, ['m0', 'm1', 'aux']);
  assert.ok(entry.chips.includes('HC-05'));
});

test('transparent connection link: bytes before connect are dropped, then both directions pass', async () => {
  const h = await bridge({ model: 'transparent', baud: 115200, link: 'connection' });
  h.send('lost'); h.advance(5 * MS);
  assert.equal(h.state('b').dropped, 4);
  h.act({ device: 'b', action: 'connect' });
  h.send('hello\n'); h.advance(50 * MS);
  assert.deepEqual(h.state('b').air.lines, ['hello']);
  h.act({ device: 'b', action: 'send', text: 'from phone' });
  h.advance(5 * MS);
  assert.equal(h.text(), 'from phone');
  const serial = h.events.filter((e) => e.kind === 'serial').map((e) => [e.data.direction, e.data.text]);
  assert.deepEqual(serial, [['rx', 'hello\n'], ['tx', 'from phone']]);
  await assert.rejects(bridge({ model: 'transparent' }), /give baud/);
});

test('broadcast radio passes bytes without a connection', async () => {
  const h = await bridge({ model: 'hc12' });
  h.send([1, 2, 3]); h.advance(50 * MS);
  assert.equal(h.state('b').air.hex, '010203');
  assert.equal(h.state('b').connected, true);
});

test('HC-05: KEY high at power-up is AT mode at 38400; settings survive power; AT+UART changes the data baud', async () => {
  const h = await bridge({ model: 'hc05', pins: { tx: 'TX', rx: 'RX', key: 'KEY', state: 'STATE' } }, { before: (port) => port.driver('KEY', 1, null) });
  const at = (line) => { h.send(`${line}\r\n`); h.advance(20 * MS); return h.text(); };
  assert.equal(h.state('b').mode, 'config');
  assert.equal(h.state('b').baud, 38400);
  assert.equal(at('AT'), 'OK\r\n');
  assert.equal(at('AT+VERSION?'), '+VERSION:2.0-20100601\r\nOK\r\n');
  assert.equal(at('AT+NAME?'), '+NAME:HC-05\r\nOK\r\n');
  assert.equal(at('AT+NAME=Door'), 'OK\r\n');
  assert.equal(at('AT+UART?'), '+UART:9600,0,0\r\nOK\r\n');
  assert.equal(at('AT+UART=115200,0,0'), 'OK\r\n');
  assert.equal(at('AT+PSWD?'), '+PSWD:1234\r\nOK\r\n');
  assert.equal(at('AT+ROLE?'), '+ROLE:0\r\nOK\r\n');
  assert.equal(at('AT+INQ'), '');
  assert.equal(h.state('b').unmodeled, 1);
  h.port.driver('KEY', 0, null);
  h.act({ device: 'b', power: false }); h.act({ device: 'b', power: true });
  const s = h.state('b');
  assert.deepEqual([s.mode, s.baud, s.settings.name], ['data', 115200, 'Door']);
  assert.equal(h.port.level('STATE'), 0);
  h.act({ device: 'b', action: 'connect' });
  assert.equal(h.port.level('STATE'), 1, 'STATE high while connected (POLAR 1,1)');
  assert.equal(at('AT+ORGL').length, 0, 'data mode: AT text is data');
  assert.match(h.state('b').air.text, /AT\+ORGL/);
});

test('HC-05: AT+ORGL restores the documented defaults', async () => {
  const h = await bridge({ model: 'hc05', pins: { tx: 'TX', rx: 'RX', key: 'KEY' } }, { before: (port) => port.driver('KEY', 1, null) });
  h.send('AT+ORGL\r\n'); h.advance(20 * MS); h.take();
  h.send('AT+NAME?\r\n'); h.advance(20 * MS);
  assert.equal(h.text(), '+NAME:H-C-2010-06-01\r\nOK\r\n');
  assert.equal(h.state('b').settings.dataBaud, 38400);
});

test('HC-06: AT is taken at the data baud only while not connected, ended by a pause', async () => {
  const h = await bridge({ model: 'hc06', atGapMs: 500 });
  h.send('AT'); h.advance(600 * MS);
  assert.equal(h.text(), 'OK');
  h.send('AT+NAMEgarage'); h.advance(600 * MS);
  assert.equal(h.text(), 'OKsetname');
  h.send('AT+BAUD8'); h.advance(600 * MS);
  assert.equal(h.text(), 'OK115200');
  assert.equal(h.state('b').baud, 115200, 'the new baud after the reply');
  h.act({ device: 'b', action: 'connect' });
  h.send('AT'); h.advance(600 * MS);
  assert.equal(h.text(), '');
  assert.equal(h.state('b').air.text, 'AT');
});

test('HC-12: SET low enters AT after 40 ms; new baud applies when SET goes high', async () => {
  const h = await bridge({ model: 'hc12', atGapMs: 100, pins: { tx: 'TX', rx: 'RX', set: 'SET' } }, { before: (port) => port.driver('SET', 1, null) });
  h.port.driver('SET', 0, null);
  h.send('AT'); h.advance(150 * MS);
  assert.equal(h.text(), '', 'within 40 ms of SET low: ignored');
  h.send('AT'); h.advance(150 * MS);
  assert.equal(h.text(), 'OK\r\n');
  h.send('AT+C021'); h.advance(150 * MS);
  assert.equal(h.text(), 'OK+C021\r\n');
  h.send('AT+B19200'); h.advance(150 * MS);
  assert.equal(h.text(), 'OK+B19200\r\n');
  h.send('AT+RX'); h.advance(150 * MS);
  assert.equal(h.text(), 'OK+FU3\r\nOK+B19200\r\nOK+C021\r\nOK+RP:+20dBm\r\n');
  assert.equal(h.state('b').baud, 9600, 'still the old baud inside AT mode');
  h.port.driver('SET', 1, null);
  h.advance(100 * MS);
  assert.deepEqual([h.state('b').mode, h.state('b').baud], ['data', 19200]);
});

test('E32: M1M0 = 11 is configuration at 9600; C1C1C1 reads the defaults; C0 writes and the baud applies in mode 0', async () => {
  const h = await bridge({ model: 'e32', pins: { tx: 'TX', rx: 'RX', m0: 'M0', m1: 'M1', aux: 'AUX' } }, { before: (port) => { port.driver('M0', 1, null); port.driver('M1', 1, null); } });
  assert.equal(h.state('b').mode, 'config');
  assert.equal(h.port.level('AUX'), 1);
  h.send([0xc1, 0xc1, 0xc1]); h.advance(20 * MS);
  assert.deepEqual(h.take(), [0xc0, 0x00, 0x00, 0x1a, 0x17, 0x44]);
  // SPED 0x3A = 00 111 010: UART 115200, air rate unchanged (010)
  h.send([0xc0, 0x00, 0x00, 0x3a, 0x17, 0x44]); h.advance(20 * MS);
  assert.deepEqual(h.take(), [], 'write reply not documented');
  assert.equal(h.state('b').unmodeled, 1);
  h.port.driver('M0', 0, null); h.port.driver('M1', 0, null);
  assert.deepEqual([h.state('b').mode, h.state('b').baud], ['data', 115200]);
  h.port.driver('M0', 1, null);
  assert.equal(h.state('b').mode, 'other', 'wake-up mode is not modeled');
});

test('pins that the model does not have fail when the circuit loads', async () => {
  await assert.rejects(bridge({ model: 'hc06', pins: { tx: 'TX', rx: 'RX', key: 'KEY' } }), /does not exist on this module/);
});
