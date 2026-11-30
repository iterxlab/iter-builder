/**
 * [INPUT]: uart-harness 的真实 McuPort + 外设世界；测试自己当 MCU 发 AT 命令行。
 * [OUTPUT]: at-modem 离线回归：V.250 命令行（回显、V0 数字结果码、拼接、A/ 重复）、上电 readyMs 前不应答、自动波特率型号必须给 baud、
 *           TinyGSM SIM800 init 序列（AT、ATE0、+CMEE=0、+CLTS=1、+CPIN?）、+CSQ/+CREG 与注册 URC、SIM 锁与 +CPIN=、错误按 CMEE、
 *           文本短信 '> ' / Ctrl-Z / ESC、未注册 +CMS ERROR: 331、来短信 +CMTI 与 +CMGR/+CMGL/+CMGD、CNMI 未知时计 unmodeled、
 *           来电 RING/+CLIP/ATA/ATH 与对方挂断 NO CARRIER、ATD 语音呼叫、表外命令（+CIPSTART、+HTTPINIT）不应答计 unmodeled、型号身份字符串。
 * [POS]: test/sim 中无需工具链的 AT 模组行为测试；取舍依据见 src/sim/devices/uart/at-modem.mjs 与 ./at.mjs 文件头。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { MS, uartWorld } from './uart-harness.mjs';

async function modem(params = {}) {
  const h = await uartWorld([{ id: 'm', type: 'at-modem', pins: { tx: 'TX', rx: 'RX' }, baud: 115200, readyMs: 0, ...params }]);
  h.advance(1 * MS);
  /* 发一行命令（CR 结尾），推进 ms 后取回模组写回的全部文本 */
  const at = (line, ms = 20) => { h.send(`${line}\r`); h.advance(ms * MS); return h.text(); };
  return { ...h, at };
}

test('catalog: chips, the scene inputs and actions', () => {
  const entry = describeDevices().find((d) => d.type === 'at-modem');
  for (const chip of ['SIM800C', 'SIM800L', 'SIM868', 'A7670C', 'SIM7600CE', 'Air724UG']) assert.ok(entry.chips.includes(chip), chip);
  assert.deepEqual(entry.actions, ['set', 'sms', 'call', 'hangup']);
  assert.deepEqual(entry.setParams.map((p) => p.name), ['sim', 'registration', 'rssi', 'operator']);
  assert.equal(entry.params.baud.default, null);
});

test('V.250 line: echo, ATE0, concatenation, V0 numeric codes and A/', async () => {
  const m = await modem();
  assert.equal(m.at('AT'), 'AT\r\r\nOK\r\n', 'E1 echoes the line, then the V1 result');
  assert.equal(m.at('ATE0'), 'ATE0\r\r\nOK\r\n', 'echo stays on for the line that turns it off');
  assert.equal(m.at('AT+CSQ;+CREG?'), '\r\n+CSQ: 20,99\r\n\r\n+CREG: 0,1\r\n\r\nOK\r\n');
  m.send('A/'); m.advance(20 * MS);
  assert.equal(m.text(), '\r\n+CSQ: 20,99\r\n\r\n+CREG: 0,1\r\n\r\nOK\r\n', 'A/ repeats the last line');
  assert.equal(m.at('ATV0'), '0\r');
  assert.equal(m.at('AT+CPIN?'), '+CPIN: READY\r\n0\r', 'V0: information text then the numeric code');
  m.at('ATV1');
  assert.equal(m.at('AT+'), '\r\nERROR\r\n', 'malformed extended command');
});

test('power-up: nothing is answered before readyMs; auto-bauding models need the firmware baud', async () => {
  const h = await uartWorld([{ id: 'm', type: 'at-modem', model: 'sim800', baud: 9600, pins: { tx: 'TX', rx: 'RX' } }]);
  h.send('AT\r'); h.advance(2000 * MS);
  assert.equal(h.text(), '');
  h.advance(1100 * MS);
  h.send('AT\r'); h.advance(50 * MS);
  assert.equal(h.text(), 'AT\r\r\nOK\r\n');
  await assert.rejects(uartWorld([{ id: 'm', type: 'at-modem', model: 'sim800', pins: { tx: 'TX', rx: 'RX' } }]), /auto-bauds/);
  const a = await uartWorld([{ id: 'm', type: 'at-modem', model: 'a7670', pins: { tx: 'TX', rx: 'RX' } }]);
  assert.equal(a.state('m').baud, 115200);
});

test('TinyGSM SIM800 init sequence gets OK for every command it checks', async () => {
  const m = await modem();
  assert.match(m.at('AT'), /OK\r\n$/);
  assert.match(m.at('ATE0'), /OK\r\n$/);
  assert.equal(m.at('AT+CMEE=0'), '\r\nOK\r\n');
  assert.equal(m.at('AT+CLTS=1'), '\r\nOK\r\n');
  assert.equal(m.at('AT+CBATCHK=1'), '', 'not in the SIM800 manual: no answer');
  assert.equal(m.state('m').unmodeled, 1);
  assert.equal(m.at('AT+CPIN?'), '\r\n+CPIN: READY\r\n\r\nOK\r\n');
  assert.equal(m.at('AT+CLTS?'), '\r\n+CLTS: 1\r\n\r\nOK\r\n');
});

test('SIM states and errors follow +CMEE', async () => {
  const m = await modem({ sim: 'pin', cmee: 1 });
  m.at('ATE0');
  assert.equal(m.at('AT+CPIN?'), '\r\n+CPIN: SIM PIN\r\n\r\nOK\r\n');
  assert.equal(m.at('AT+CREG?'), '\r\n+CREG: 0,0\r\n\r\nOK\r\n', 'not registered while locked');
  assert.equal(m.at('AT+CPIN="0000"'), '\r\n+CME ERROR: 16\r\n');
  assert.equal(m.at('AT+CPIN="1234"'), '\r\nOK\r\n');
  assert.equal(m.at('AT+CREG?'), '\r\n+CREG: 0,1\r\n\r\nOK\r\n');
  m.at('AT+CMEE=2');
  m.act({ device: 'm', action: 'set', sim: 'absent' });
  assert.equal(m.at('AT+CPIN?'), '\r\n+CME ERROR: SIM not inserted\r\n');
  m.at('AT+CMEE=0');
  assert.equal(m.at('AT+CPIN?'), '\r\nERROR\r\n');
  const unknown = await modem({ sim: 'absent' });
  assert.equal(unknown.at('AT+CPIN?'), 'AT+CPIN?\r', 'SIM800: factory CMEE unknown, the error is not answered');
  assert.equal(unknown.state('m').unmodeled, 1);
});

test('registration URC and signal follow the scene', async () => {
  const m = await modem({ registration: 'searching', rssi: 99 });
  m.at('ATE0');
  assert.equal(m.at('AT+CREG=1'), '\r\nOK\r\n');
  assert.equal(m.at('AT+CSQ'), '\r\n+CSQ: 99,99\r\n\r\nOK\r\n');
  assert.equal(m.at('AT+COPS?'), '\r\n+COPS: 0\r\n\r\nOK\r\n');
  m.act({ device: 'm', action: 'set', registration: 'home', rssi: 18 });
  m.advance(5 * MS);
  assert.equal(m.text(), '\r\n+CREG: 1\r\n');
  assert.equal(m.at('AT+COPS?'), '\r\n+COPS: 0,0,"CHINA MOBILE"\r\n\r\nOK\r\n');
  assert.equal(m.state('m').registered, true);
  assert.equal(m.at('AT+CEREG?'), '', 'SIM800 has no +CEREG');
});

test('text SMS: prompt, Ctrl-Z, message reference; ESC cancels; not registered is +CMS ERROR: 331', async () => {
  const m = await modem({ submitMs: 500, cmee: 1 });
  m.at('ATE0'); m.at('AT+CMGF=1'); m.at('AT+CSCS="GSM"');
  assert.equal(m.at('AT+CMGS="+8613800000000"'), '\r\n> ');
  m.send('Alarm: door open'); m.send([0x1a]);
  m.advance(100 * MS);
  assert.equal(m.text(), '', 'ATE0: the body is not echoed; the network has not answered yet');
  m.advance(500 * MS);
  assert.equal(m.text(), '\r\n+CMGS: 1\r\n\r\nOK\r\n');
  assert.deepEqual(m.state('m').lastSms, { to: '+8613800000000', text: 'Alarm: door open' });
  m.at('AT+CMGS="10086"');
  m.send('never'); m.send([0x1b]); m.advance(20 * MS);
  assert.equal(m.text(), '\r\nOK\r\n', 'ESC quits without sending');
  m.act({ device: 'm', action: 'set', registration: 'none' });
  m.at('AT+CMGS="10086"'); m.send('x'); m.send([0x1a]); m.advance(600 * MS);
  assert.equal(m.text(), '\r\n+CMS ERROR: 331\r\n');
  assert.equal(m.state('m').smsSent, 1);
  const pdu = await modem();
  pdu.at('ATE0');
  assert.equal(pdu.at('AT+CMGS=20'), '', 'PDU mode (factory +CMGF=0) is not decoded');
  assert.equal(pdu.state('m').unmodeled, 1);
});

test('incoming SMS: +CMTI with CNMI 2,1, read changes the status, list and delete', async () => {
  const m = await modem({ networkTime: '2026-11-15T08:00:00Z' });
  m.at('ATE0'); m.at('AT+CMGF=1'); m.at('AT+CNMI=2,1,0,0,0');
  m.advance(1000 * MS);
  m.act({ device: 'm', action: 'sms', from: '+8613900000000', text: 'ON' });
  m.advance(10 * MS);
  assert.equal(m.text(), '\r\n+CMTI: "SM",1\r\n');
  assert.equal(m.at('AT+CMGR=1'), '\r\n+CMGR: "REC UNREAD","+8613900000000","","26/11/15,08:00:01+00"\r\nON\r\n\r\nOK\r\n');
  assert.match(m.at('AT+CMGR=1'), /"REC READ"/);
  m.act({ device: 'm', action: 'sms', from: '10086', text: 'balance' });
  m.advance(10 * MS); m.take();
  assert.equal(m.at('AT+CMGL="REC UNREAD"'), '\r\n+CMGL: 2,"REC UNREAD","10086","","26/11/15,08:00:01+00"\r\nbalance\r\n\r\nOK\r\n');
  assert.equal(m.at('AT+CMGD=1,4'), '\r\nOK\r\n');
  assert.equal(m.at('AT+CMGL="ALL"'), '\r\nOK\r\n');
  assert.throws(() => m.act({ device: 'm', action: 'sms', from: 'mom', text: 'x' }), /phone number/);
});

test('incoming SMS without a known indication setting is stored and counted unmodeled', async () => {
  const m = await modem();
  m.at('ATE0'); m.at('AT+CMGF=1');
  m.act({ device: 'm', action: 'sms', from: '10086', text: 'hi' });
  m.advance(10 * MS);
  assert.equal(m.text(), '');
  assert.equal(m.state('m').inbox.length, 1);
  assert.equal(m.state('m').unmodeled, 1);
});

test('calls: RING and +CLIP repeat until ATA; remote hang-up is NO CARRIER; ATD voice call', async () => {
  const m = await modem({ ringMs: 1000 });
  m.at('ATE0'); m.at('AT+CLIP=1');
  m.act({ device: 'm', action: 'call', from: '+8613700000000' });
  m.advance(1500 * MS);
  assert.equal(m.text(), '\r\nRING\r\n\r\n+CLIP: "+8613700000000",145,"",0,"",0\r\n'.repeat(2));
  assert.equal(m.at('ATA'), '\r\nOK\r\n');
  assert.equal(m.state('m').call, 'active');
  m.advance(3000 * MS);
  assert.equal(m.text(), '', 'no RING once answered');
  m.act({ device: 'm', action: 'hangup' });
  m.advance(10 * MS);
  assert.equal(m.text(), '\r\nNO CARRIER\r\n');
  assert.equal(m.at('ATD10086;'), '\r\nOK\r\n', 'COLP=0: OK right after dialing');
  assert.equal(m.at('ATH'), '\r\nOK\r\n');
  assert.deepEqual(m.state('m').dialed, ['10086']);
  assert.equal(m.at('ATD10086'), '', 'data call: not modeled');
});

test('data and HTTP commands are not modeled; the rest of the line is not run', async () => {
  const m = await modem();
  m.at('ATE0');
  assert.equal(m.at('AT+CIPSTART="TCP","example.com",80'), '');
  assert.equal(m.at('AT+CSQ;+HTTPINIT;+CREG?'), '\r\n+CSQ: 20,99\r\n', 'answers before the unknown command stay, nothing after');
  assert.equal(m.state('m').unmodeled, 2);
  assert.ok(m.events.some((e) => e.kind === 'unmodeled' && e.data.command === '+HTTPINIT'));
});

test('identity strings come from each model manual; unknown ones are not answered', async () => {
  const air = await modem({ model: 'air724ug' });
  air.at('ATE0');
  assert.equal(air.at('AT+CGMI'), '\r\n+CGMI: "AirM2M"\r\n\r\nOK\r\n');
  assert.equal(air.at('ATI'), '\r\nAirM2M_Air724UG_V401874_LTE_AT\r\n\r\nOK\r\n');
  const sim = await modem({ model: 'sim800' });
  sim.at('ATE0');
  assert.equal(sim.at('ATI'), '\r\nSIM800 R11.08\r\n\r\nOK\r\n');
  assert.equal(sim.at('AT+CGMM'), '');
  const named = await modem({ model: 'sim800', modelName: 'SIMCOM_SIM800C' });
  named.at('ATE0');
  assert.equal(named.at('AT+CGMM'), '\r\nSIMCOM_SIM800C\r\n\r\nOK\r\n');
  const a = await modem({ model: 'a7670' });
  a.at('ATE0');
  assert.equal(a.at('AT+CGMI'), '\r\nSIMCOM INCORPORATED\r\n\r\nOK\r\n');
  assert.equal(a.at('AT+CEREG?'), '\r\n+CEREG: 0,1\r\n\r\nOK\r\n');
  assert.equal(a.at('AT+CTZU=1'), '\r\nOK\r\n');
});

test('a host that ends lines with CR LF: the LF is not part of the next line or of the SMS body', async () => {
  const m = await modem({ submitMs: 0 });
  m.send('ATE0\r\n'); m.advance(20 * MS); m.take();
  m.send('AT+CMGF=1\r\n'); m.advance(20 * MS); m.take();
  m.send('AT+CMGS="10086"\r\n'); m.advance(20 * MS);
  assert.equal(m.text(), '\r\n> ');
  m.send('body'); m.send([0x1a]); m.advance(20 * MS);
  assert.equal(m.state('m').lastSms.text, 'body');
});

test('incoming SMS with CNMI 2,2: +CMT routes the text directly and nothing is stored (27.005 §3.4.1)', async () => {
  const m = await modem({ networkTime: '2026-11-15T08:00:00Z' });
  m.at('ATE0'); m.at('AT+CMGF=1');
  assert.equal(m.at('AT+CNMI=2,2,0,0,0'), '\r\nOK\r\n');
  assert.equal(m.at('AT+CNMI?'), '\r\n+CNMI: 2,2,0,0,0\r\n\r\nOK\r\n');
  assert.equal(m.at('AT+CSDH?'), '\r\n+CSDH: 0\r\n\r\nOK\r\n', 'SIM800 §20.7: the factory header has no detail fields');
  m.advance(1000 * MS);
  m.act({ device: 'm', action: 'sms', from: '+8613900000000', text: 'LED ON' });
  m.advance(10 * MS);
  assert.equal(m.text(), '\r\n+CMT: "+8613900000000","","26/11/15,08:00:01+00"\r\nLED ON\r\n');
  assert.deepEqual(m.state('m').inbox, [], 'mt = 2: a no-class message is not stored');
  assert.equal(m.at('AT+CMGL="ALL"'), '\r\nOK\r\n');
  assert.deepEqual(m.events.filter((e) => e.kind === 'sms-received').map((e) => e.data), [{ index: null, from: '+8613900000000', text: 'LED ON' }]);
  assert.equal(m.state('m').unmodeled, 0);
});

test('CNMI mt 0 stores silently, mt 1 and mt 3 store and send +CMTI', async () => {
  const m = await modem();
  m.at('ATE0'); m.at('AT+CMGF=1');
  m.at('AT+CNMI=2,0,0,0,0');
  m.act({ device: 'm', action: 'sms', from: '10086', text: 'a' }); m.advance(10 * MS);
  assert.equal(m.text(), '');
  m.at('AT+CNMI=1,1');
  assert.equal(m.at('AT+CNMI?'), '\r\n+CNMI: 1,1,0,0,0\r\n\r\nOK\r\n', 'omitted parameters are 0');
  m.act({ device: 'm', action: 'sms', from: '10086', text: 'b' }); m.advance(10 * MS);
  assert.equal(m.text(), '\r\n+CMTI: "SM",2\r\n');
  m.at('AT+CNMI=2,3,0,0,0');
  m.act({ device: 'm', action: 'sms', from: '10086', text: 'c' }); m.advance(10 * MS);
  assert.equal(m.text(), '\r\n+CMTI: "SM",3\r\n', 'mt = 3 routes only class 3 directly');
  assert.deepEqual(m.state('m').inbox.map((x) => x.text), ['a', 'b', 'c']);
  assert.equal(m.state('m').unmodeled, 0);
  assert.equal(m.at('AT+CNMI=2,4'), '', 'out of range: SIM800 factory CMEE unknown, so the +CMS error is not answered');
});

test('CNMI mode 0 buffers the indications in the TA; mode 1-3 flushes them after OK (bfr 0) or drops them (bfr 1)', async () => {
  const m = await modem({ networkTime: '2026-11-15T08:00:00Z' });
  m.at('ATE0'); m.at('AT+CMGF=1');
  m.at('AT+CNMI=0,2,0,0,0');
  m.act({ device: 'm', action: 'sms', from: '10086', text: 'one' }); m.advance(10 * MS);
  m.at('AT+CNMI=0,1,0,0,0');
  m.act({ device: 'm', action: 'sms', from: '10086', text: 'two' }); m.advance(10 * MS);
  assert.equal(m.text(), '');
  assert.equal(m.state('m').buffered.length, 2);
  assert.equal(m.at('AT+CNMI=2,1,0,0,0'), '\r\nOK\r\n\r\n+CMT: "10086","","26/11/15,08:00:00+00"\r\none\r\n\r\n+CMTI: "SM",1\r\n');
  assert.deepEqual(m.state('m').buffered, []);
  m.at('AT+CNMI=0,1,0,0,0');
  m.act({ device: 'm', action: 'sms', from: '10086', text: 'three' }); m.advance(10 * MS);
  assert.equal(m.at('AT+CNMI=2,1,0,0,1'), '\r\nOK\r\n', 'bfr 1 clears the buffer');
  assert.deepEqual(m.state('m').buffered, []);
  assert.equal(m.state('m').inbox.length, 2, 'the stored messages stay stored');
});

test('+CSDH=1 shows the detailed header in +CMT, +CMGR and +CMGL; without smsc it is unmodeled', async () => {
  const m = await modem({ networkTime: '2026-11-15T08:00:00Z', smsc: '+8613800210500' });
  m.at('ATE0'); m.at('AT+CMGF=1');
  assert.equal(m.at('AT+CSDH=1'), '\r\nOK\r\n');
  m.at('AT+CNMI=2,2,0,0,0');
  m.act({ device: 'm', action: 'sms', from: '+8613900000000', text: 'weather' }); m.advance(10 * MS);
  assert.equal(m.text(), '\r\n+CMT: "+8613900000000","","26/11/15,08:00:00+00",145,4,0,0,"+8613800210500",145,7\r\nweather\r\n');
  m.at('AT+CNMI=2,1,0,0,0');
  m.act({ device: 'm', action: 'sms', from: '10086', text: 'Good!' }); m.advance(10 * MS); m.take();
  assert.equal(m.at('AT+CMGR=1'), '\r\n+CMGR: "REC UNREAD","10086","","26/11/15,08:00:00+00",129,4,0,0,"+8613800210500",145,5\r\nGood!\r\n\r\nOK\r\n');
  assert.equal(m.at('AT+CMGL="ALL"'), '\r\n+CMGL: 1,"REC READ","10086","","26/11/15,08:00:00+00",129,5\r\nGood!\r\n\r\nOK\r\n');
  assert.equal(m.at('AT+CSDH=0'), '\r\nOK\r\n');
  assert.equal(m.at('AT+CMGR=1'), '\r\n+CMGR: "REC READ","10086","","26/11/15,08:00:00+00"\r\nGood!\r\n\r\nOK\r\n');
  const bare = await modem();
  bare.at('ATE0'); bare.at('AT+CMGF=1'); bare.at('AT+CSDH=1'); bare.at('AT+CNMI=2,2,0,0,0');
  bare.act({ device: 'm', action: 'sms', from: '10086', text: 'x' }); bare.advance(10 * MS);
  assert.equal(bare.text(), '', '<sca> unknown: no +CMT');
  assert.equal(bare.state('m').unmodeled, 1);
});

test('+CMT text: TE character set conversion (27.005 §3.1); PDU mode stays unmodeled', async () => {
  const m = await modem({ networkTime: '2026-11-15T08:00:00Z' });
  m.at('ATE0'); m.at('AT+CMGF=1'); m.at('AT+CNMI=2,2,0,0,0');
  m.at('AT+CSCS="UCS2"');
  m.act({ device: 'm', action: 'sms', from: '+86139', text: '开灯' }); m.advance(10 * MS);
  assert.equal(m.text(), '\r\n+CMT: "002B00380036003100330039","","26/11/15,08:00:00+00"\r\n5F00706F\r\n', 'UCS2 <dcs> 8: octets in hex; <oa> in UCS2');
  m.at('AT+CSCS="IRA"');
  m.act({ device: 'm', action: 'sms', from: '10086', text: '开灯' }); m.advance(10 * MS);
  assert.equal(m.text(), '\r\n+CMT: "10086","","26/11/15,08:00:00+00"\r\n5F00706F\r\n', 'UCS2 data is hex whatever the TE character set');
  m.at('AT+CSCS="HEX"');
  m.act({ device: 'm', action: 'sms', from: '10086', text: 'ON' }); m.advance(10 * MS);
  assert.equal(m.text(), '\r\n+CMT: "3130303836","","26/11/15,08:00:00+00"\r\n4F4E\r\n');
  m.at('AT+CSCS="IRA"');
  m.act({ device: 'm', action: 'sms', from: '10086', text: 'Ψ' }); m.advance(10 * MS);
  assert.equal(m.text(), '', 'a GSM character IRA does not have: Annex A substitution is not modeled');
  assert.equal(m.state('m').unmodeled, 1);
  m.at('AT+CMGF=0');
  m.act({ device: 'm', action: 'sms', from: '10086', text: 'ON' }); m.advance(10 * MS);
  assert.equal(m.text(), '', 'PDU mode +CMT is not encoded');
  assert.equal(m.state('m').unmodeled, 2);
});

test('model data: Air724UG leaves <alpha> empty; A7670C takes CNMI mode 0-2 and errors mt 2 with mode 0', async () => {
  const air = await modem({ model: 'air724ug', networkTime: '2026-11-15T08:00:00Z' });
  air.at('ATE0'); air.at('AT+CMGF=1'); air.at('AT+CNMI=2,2,0,0,0');
  air.act({ device: 'm', action: 'sms', from: '+8613900000000', text: 'Report' }); air.advance(10 * MS);
  assert.equal(air.text(), '\r\n+CMT: "+8613900000000",,"26/11/15,08:00:00+00"\r\nReport\r\n');
  const a = await modem({ model: 'a7670' });
  a.at('ATE0');
  assert.equal(a.at('AT+CNMI=3,1,0,0,0'), '\r\n+CMS ERROR: operation not allowed\r\n', 'mode 3 is not in the A76XX list');
  assert.equal(a.at('AT+CNMI=0,2,0,0,0'), '', 'the manual says error but not which: unmodeled');
  assert.equal(a.state('m').unmodeled, 1);
  assert.equal(a.at('AT+CNMI=1,2,0,0,0'), '\r\nOK\r\n');
  await assert.rejects(uartWorld([{ id: 'm', type: 'at-modem', model: 'a7670', cnmi: '0,2', pins: { tx: 'TX', rx: 'RX' } }]), /does not take \+CNMI 0,2/);
});
