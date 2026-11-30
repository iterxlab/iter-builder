/**
 * [INPUT]: Public simulate API, TinyGSM 0.12.0 and the e8_tinygsm sketch; the library-free e8_sms_cmt sketch.
 * [OUTPUT]: UNO evidence for the at-modem model as a SIM800 over SoftwareSerial at 9600: TinyGSM init() succeeds no earlier than the 3 s
 *           serial-ready time, SIM READY (1), waitForNetwork() follows the scene from searching to home, CSQ, sendSMS() through the '> '
 *           prompt and Ctrl-Z, +CMTI for an injected message and its +CMGR body, an incoming call's +CLIP, callAnswer / callHangup, and the
 *           modem event carrying the published outputs. A plain SoftwareSerial sketch with AT+CNMI=2,2,0,0,0 gets each SMS as a direct +CMT
 *           (header line, then the text) and switches the D13 LED on with "ON" and off with "OFF"; nothing is stored and nothing is unmodeled.
 *           TinyGSM 0.12.0 has no SMS receive API (no +CNMI / +CMT handling), so the +CMT path has no TinyGSM case.
 * [POS]: End-to-end regression; ITERB_E2E=1 opts in.
 * [PROTOCOL]: Update this header and check CLAUDE.md when changing the test.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

const sketch = fileURLToPath(new URL('./sketches/e8_tinygsm/', import.meta.url));
const enabled = process.env.ITERB_E2E === '1';

test('UNO: TinyGSM SIM800 initializes, registers, sends an SMS, sees an incoming SMS and answers a call', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const control = {}; const events = [];
  const script = [
    { match: /registering\r?\n/, send: { action: 'set', registration: 'home', rssi: 17 } },
    { match: /waiting sms\r?\n/, send: { action: 'sms', from: '+8613900000000', text: 'ARM' } },
    { match: /waiting call\r?\n/, send: { action: 'call', from: '+8613700000000' } },
  ];
  let output = ''; let next = 0;
  const result = await simulate(ctx, {
    sketch, fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries: ['TinyGSM@0.12.0'],
    duration: '40s', until: 'GSM done', control,
    onSerial(chunk) {
      output += chunk;
      while (script[next]?.match.test(output)) control.send({ device: 'gsm', ...script[next++].send });
    },
    onDeviceEvent: (e) => events.push(e),
    circuit: { devices: [{ id: 'gsm', type: 'at-modem', model: 'sim800', baud: 9600, pins: { tx: 'D3', rx: 'D2' }, registration: 'searching', submitMs: 500 }] },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  assert.match(result.serial, /init 1 1\r?\nsim 1\r?\n/);
  assert.match(result.serial, /network 1\r?\ncsq 17\r?\nsms 1\r?\ncnmi 1\r?\n/);
  assert.match(result.serial, /got \+CMTI: "SM",1\r?\nbody ARM\r?\n/);
  assert.match(result.serial, /ring \+CLIP: "\+8613700000000",145,"",0,"",0\r?\nanswer 1\r?\nhangup 1\r?\n/);
  const s = result.devices.gsm.state;
  assert.deepEqual(s.sent.map(({ to, text }) => ({ to, text })), [{ to: '+8613800000000', text: 'Door open' }]);
  assert.equal(s.inbox[0].stat, 'REC READ');
  // TinyGSM init sends AT+CBATCHK=1, which the SIM800 V1.09 manual does not list: the only unmodeled command.
  assert.equal(s.unmodeled, 1);
  assert.ok(events.some((e) => e.kind === 'unmodeled' && e.data.command === '+CBATCHK=1'));
  const published = events.filter((e) => e.kind === 'modem').map((e) => e.data);
  assert.deepEqual(published.at(-1), { registered: true, smsSent: 1, lastSms: { to: '+8613800000000', text: 'Door open' }, call: 'idle' });
});

const cmtSketch = fileURLToPath(new URL('./sketches/e8_sms_cmt/', import.meta.url));

test('UNO: SoftwareSerial sketch with CNMI=2,2 switches an LED from +CMT text messages', { skip: !enabled }, async () => {
  const ctx = await createContext({ quiet: true });
  const control = {};
  const script = [
    { match: /ready\r?\n/, send: { action: 'sms', from: '+8613900000000', text: 'ON' } },
    { match: /led 1\r?\n/, send: { action: 'sms', from: '10086', text: 'OFF' } },
  ];
  let output = ''; let next = 0;
  const result = await simulate(ctx, {
    sketch: cmtSketch, fqbn: 'arduino:avr:uno', platformVersion: '1.8.8',
    duration: '20s', until: 'SMS done', control,
    onSerial(chunk) {
      output += chunk;
      while (script[next]?.match.test(output)) control.send({ device: 'gsm', ...script[next++].send });
    },
    circuit: { devices: [
      { id: 'gsm', type: 'at-modem', model: 'sim800', baud: 9600, pins: { tx: 'D3', rx: 'D2' }, networkTime: '2026-11-15T08:00:00Z' },
      { id: 'led', type: 'led', pins: { pin: 'D13' } },
    ] },
  });
  assert.equal(result.stoppedBy, 'until', result.serial);
  // What the firmware itself read back over SoftwareSerial: the echo of its CR LF, then the reply, not garbled by the trailing LF.
  assert.match(result.serial, /^AT\r\n\r\nOK\r\nAT\+CMGF=1\r\n\r\nOK\r\nAT\+CNMI=2,2,0,0,0\r\n\r\nOK\r\n/);
  assert.match(result.serial, /cmt \+CMT: "\+8613900000000","","26\/11\/15,08:00:0\d\+00"\r?\nled 1\r?\n/);
  assert.match(result.serial, /cmt \+CMT: "10086","","26\/11\/15,08:00:0\d\+00"\r?\nled 0\r?\nSMS done/);
  const s = result.devices.gsm.state;
  assert.deepEqual(s.settings.cnmi, [2, 2, 0, 0, 0]);
  assert.deepEqual(s.inbox, [], '+CMT delivery does not store the message');
  assert.equal(s.unmodeled, 0);
  const led = result.devices.led.state;
  assert.equal(led.on, false);
  assert.equal(led.onCount, 1, 'lit once by ON, cleared by OFF');
});
