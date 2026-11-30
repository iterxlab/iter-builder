/**
 * [INPUT]: uart-harness 的真实 McuPort + 外设世界；测试自己当 MCU 发 Nextion 指令（FF FF FF 结尾）。
 * [OUTPUT]: serial-hmi 离线回归：Program.s 上电字节、赋值与 get（0x70 / 0x71 小端有符号）、bkcmd 0–3、返回码 0x02/0x03/0x1A/0x1B/0x1E/0x20、
 *           表达式从左到右与文字追加、page / dp / sendme 与页面 init 事件、全局控件跨页、click 执行事件代码（发送键值计 unmodeled）、
 *           touch 动作发 0x65 并执行 printh（EasyNextion 触发协议）、隐藏或 tsw 关掉的控件不响应、绘图指令 unmodeled、bauds 波特率。
 * [POS]: test/sim 中无需工具链的串口屏行为测试；取舍依据见 src/sim/devices/uart/serial-hmi.mjs 文件头。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { MS, uartWorld } from './uart-harness.mjs';

const PAGES = [
  { name: 'home', components: [
    { name: 't0', attrs: { txt: 'hello' } },
    { name: 'n0', attrs: { val: 0 } },
    { name: 'b0', attrs: { txt: 'Go' }, sendPress: true, sendRelease: true, release: ['printh 23 02 54 01'] },
    { name: 'h0', attrs: { val: 50 }, sendRelease: true },
    { name: 'g', attrs: { val: 7 }, global: true },
  ] },
  { name: 'setup', init: ['sendme'], components: [{ name: 't1', attrs: { txt: '' } }] },
];
const FF = 'ffffff';

async function screen(params = {}) {
  const h = await uartWorld([{ id: 'hmi', type: 'serial-hmi', pins: { tx: 'TX', rx: 'RX' }, pages: PAGES, ...params }]);
  h.advance(1 * MS);
  const cmd = (line, ms = 20) => { h.send(Buffer.concat([Buffer.from(line, 'latin1'), Buffer.from(FF, 'hex')])); h.advance(ms * MS); return Buffer.from(h.take()).toString('hex'); };
  return { ...h, cmd };
}

test('catalog: chips by model, touch action, project parameter is required', () => {
  const entry = describeDevices().find((d) => d.type === 'serial-hmi');
  assert.deepEqual(entry.chipsBy.values, { nextion: ['Nextion'], tjc: ['TJC'] });
  assert.deepEqual(entry.actions, ['touch']);
  assert.equal(entry.params.pages.required, true);
  assert.equal(entry.params.baud.default, 9600);
});

test('Program.s startup bytes, then page 0 loads', async () => {
  const s = await screen({ startup: ['printh 00 00 00 ff ff ff 88 ff ff ff'] });
  s.advance(20 * MS);
  assert.equal(Buffer.from(s.take()).toString('hex'), '000000ffffff88ffffff');
  assert.equal(s.state('hmi').pageName, 'home');
});

test('assignments, get (0x70 / signed little-endian 0x71) and bkcmd levels', async () => {
  const s = await screen();
  assert.equal(s.cmd('t0.txt="Temp 21"'), '', 'bkcmd 2: success is silent');
  assert.equal(s.cmd('get t0.txt'), `70${Buffer.from('Temp 21').toString('hex')}${FF}`);
  s.cmd('n0.val=-2');
  assert.equal(s.cmd('get n0.val'), `71feffffff${FF}`);
  assert.equal(s.cmd('t0.txt=23'), `1b${FF}`, 'NIS: t0.txt=23 is an invalid variable operation');
  assert.equal(s.cmd('n0.val="50"'), `1b${FF}`);
  assert.equal(s.cmd('t9.txt="x"'), `02${FF}`, 'no such component');
  assert.equal(s.cmd('t0.foo=1'), `1a${FF}`, 'no such attribute');
  assert.equal(s.cmd('t0.txt="a\\qb"'), `20${FF}`, 'unsupported escape');
  assert.equal(s.cmd('bogus'), `00${FF}`);
  s.cmd('bkcmd=3');
  assert.equal(s.cmd('n0.val=n0.val+3*2'), `01${FF}`);
  assert.equal(s.state('hmi').attributes.n0.val, 2, 'left to right: (-2 + 3) * 2');
  s.cmd('t0.txt+=" C"');
  assert.equal(s.state('hmi').attributes.t0.txt, 'Temp 21 C');
  assert.equal(s.cmd('t0.txt="Mr "+t0.txt'), `1b${FF}`, 'NIS: text addition cannot prepend');
  s.cmd('bkcmd=0');
  assert.equal(s.cmd('bogus'), '');
});

test('page, dp, sendme, page init event, global components across pages', async () => {
  const s = await screen();
  s.cmd('n0.val=9'); s.cmd('g.val=11');
  assert.equal(s.cmd('page setup'), `6601${FF}`, 'init event runs sendme');
  assert.equal(s.cmd('home.g.val=12'), '', 'global component reachable from another page');
  assert.equal(s.cmd('home.n0.val=1'), `1a${FF}`, 'local component is not');
  assert.equal(s.cmd('page 7'), `03${FF}`);
  s.cmd('dp=0');
  const st = s.state('hmi');
  assert.equal(st.page, 0);
  assert.equal(st.attributes.n0.val, 0, 'local attributes come back to the project values on page load');
  assert.equal(st.attributes.g.val, 12, 'global keeps its value');
  assert.equal(s.cmd('sendme'), `6600${FF}`);
});

test('touch: 0x65 with page and component id, release code printh (EasyNextion trigger), hidden components ignore touches', async () => {
  const s = await screen();
  s.act({ device: 'hmi', action: 'touch', component: 'b0' });
  s.advance(20 * MS);
  assert.equal(Buffer.from(s.take()).toString('hex'), `65000301${FF}65000300${FF}23025401`);
  s.act({ device: 'hmi', action: 'touch', component: 'h0', event: 'release', value: 80 });
  s.advance(20 * MS);
  assert.equal(Buffer.from(s.take()).toString('hex'), `65000400${FF}`);
  assert.equal(s.state('hmi').attributes.h0.val, 80);
  s.cmd('vis b0,0');
  s.act({ device: 'hmi', action: 'touch', component: 'b0' });
  s.advance(20 * MS);
  assert.equal(s.take().length, 0);
  assert.equal(s.state('hmi').touches.at(-1).ignored, 'hidden or touch disabled');
});

test('click runs the event code; whether it sends the component id is undocumented (unmodeled)', async () => {
  const s = await screen();
  assert.equal(s.cmd('click b0,0'), '23025401');
  assert.equal(s.state('hmi').unmodeled, 1);
  assert.equal(s.cmd('click zz,1'), `02${FF}`);
});

test('drawing instructions are unmodeled; bauds switches the port after the instruction', async () => {
  const s = await screen();
  assert.equal(s.cmd('cls 0'), '');
  assert.equal(s.state('hmi').unmodeled, 1);
  assert.equal(s.cmd('baud=1234'), `11${FF}`);
  s.cmd('bauds=115200');
  assert.equal(s.state('hmi').baud, 115200);
});
