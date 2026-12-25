/**
 * [INPUT]: 依赖 output-harness 的手动时钟台架与 bldc-hall-driver 模型。
 * [OUTPUT]: 无刷调速驱动（JY01、DRV11873）的离线回归：调速、方向、使能、换向锁存、测速输出、频率越界、没有资料的脚与芯片上没有的脚。
 * [POS]: test/sim 的 bldc-hall-driver 证据。期望值来自
 *        JY01 V3.5（上海居逸，JY01_V3.5_20171020）第 3、4、12 页与同厂驱动板 JYQD-V7.3E2 说明第 2 页（Z/F、VR、EL、Signal 的接法）；
 *        TI DRV11873 数据手册 SLWS237A（November 2014）第 3 页引脚表（FR 高 = 反转，低或悬空 = 正转）、第 6 页（PWM 7–100 kHz）、
 *        第 10 页 8.3.1（占空比与转速近似线性，PWMIN 内部上拉）、8.3.2（FG 开漏，RPM = FG × 60 / 极对数）、8.3.5（PWMIN 拉低 600 µs 后 FR 才重新生效）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { bench, INVALID, near } from './output-harness.mjs';

const make = (chip, pins, extra = {}) => bench([{ id: 'm', type: 'bldc-hall-driver', chip, pins, maxRpm: 3000, polePairs: 4, ...extra }]);
const reasons = (b) => b.events.filter((e) => e.kind === 'unmodeled').map((e) => e.data.reason);

test('jy01: PWM duty sets the speed, dir low reverses, en low forbids operation, both open = forward and allowed', async () => {
  const b = await make('jy01', { pwm: 'D9', dir: 'D8', en: 'D7' });
  assert.deepEqual([b.state('m').direction, b.state('m').enabled], ['stopped', true]);
  b.pwm('D9', 25, 100, 200);
  let s = b.state('m');
  near(s.duty, 0.25, 0.001); near(s.rpm, 750, 3);
  assert.equal(s.direction, 'forward');
  b.set({ D8: 0 }); b.pwm('D9', 25, 100, 200);
  s = b.state('m');
  near(s.rpm, -750, 3);
  assert.equal(s.direction, 'reverse');
  b.set({ D8: 1, D7: 0 }); b.pwm('D9', 25, 100, 200);
  s = b.state('m');
  assert.deepEqual([s.enabled, s.rpm, s.direction], [false, 0, 'stopped']);
  assert.deepEqual(reasons(b), []);
});

test('jy01: the speed-pulse count per revolution is undocumented, so M is not driven and the state says so', async () => {
  const b = await make('jy01', { pwm: 'D9', fg: 'D2' });
  b.pwm('D9', 50, 100, 500);
  const s = b.state('m');
  assert.equal(s.fgHz, null);
  assert.match(s.unverified, /pulses per revolution/);
  assert.equal(b.out('D2'), null);
});

test('drv11873: speed is linear with duty; FG is open drain at rpm / 60 × pole pairs', async () => {
  const b = await make('drv11873', { pwm: 'D9', fg: 'D2' });
  b.port.wirePull('D2', 1);
  let falls = 0;
  b.port.onPin('D2', (level) => { if (level === 0) falls++; });
  b.pwm('D9', 20, 40, 1000);
  falls = 0;
  b.pwm('D9', 20, 40, 25_000);
  const s = b.state('m');
  near(s.rpm, 1500, 5); near(s.fgHz, 100, 0.5);
  near(falls, 100, 1, '1500 rpm × 4 pole pairs for one second');
});

test('drv11873: PWMIN is pulled up inside, so an open input runs at full speed', async () => {
  const wired = await make('drv11873', { pwm: 'D9' });
  near(wired.state('m').rpm, 3000, 0.1);
  const open = await make('drv11873', {});
  near(open.state('m').rpm, 3000, 0.1);
});

test('drv11873: FR is latched at power-up and only read again after PWMIN was low for 600 µs', async () => {
  const b = await make('drv11873', { pwm: 'D9', dir: 'D8' });
  b.set({ D8: 0 }); b.pwm('D9', 20, 40, 100);
  assert.equal(b.state('m').direction, 'forward');
  b.set({ D8: 1 }); b.pwm('D9', 20, 40, 1000);
  assert.equal(b.state('m').direction, 'forward', 'changing FR while running does nothing');
  b.set({ D9: 0 }); b.advance(200); b.pwm('D9', 20, 40, 100);
  assert.equal(b.state('m').direction, 'forward', '200 µs low is too short for either FS setting');
  b.set({ D9: 0 }); b.advance(700); b.pwm('D9', 20, 40, 100);
  assert.equal(b.state('m').direction, 'reverse');
  b.set({ D8: 0 });
  b.send({ device: 'm', power: false });
  assert.deepEqual([b.state('m').enabled, b.state('m').rpm], [false, 0]);
  b.send({ device: 'm', power: true }); b.pwm('D9', 20, 40, 100);
  assert.equal(b.state('m').direction, 'forward', 'power-up reads FR again');
});

test('bldc-hall-driver: a PWM frequency outside the documented range is reported once', async () => {
  for (const [chip, range] of [['jy01', /1\.\.20 kHz/], ['drv11873', /7\.\.100 kHz/]]) {
    const b = await make(chip, { pwm: 'D9' });
    b.pwm('D9', 1020, 2040, 200);
    near(b.state('m').duty, 0.5, 0.001);
    assert.equal(reasons(b).length, 1, chip);
    assert.match(reasons(b)[0], range);
    assert.equal(b.state('m').unmodeled, 1);
  }
});

test('bldc-hall-driver: without a PWM wire the potentiometer command dutyPct sets the speed', async () => {
  const b = await make('jy01', {});
  assert.equal(b.state('m').rpm, 0);
  b.send({ device: 'm', action: 'set', dutyPct: 40 });
  near(b.state('m').rpm, 1200, 0.1);
  b.advance(100_000);
  near(b.events.filter((event) => event.kind === 'bldc-hall-driver').at(-1).data.rpm, 1200, 0.1);
  const drv = await make('drv11873', {}, { dutyPct: 0 });
  assert.equal(drv.state('m').rpm, 0);
});

test('bldc-hall-driver: pins the chip does not have are refused; the undocumented cw pad does nothing and says so', async () => {
  await assert.rejects(make('drv11873', { pwm: 'D9', en: 'D7' }), INVALID(/en/));
  await assert.rejects(make('jy01', { pwm: 'D9', cw: 'D7' }), INVALID(/cw/));
  const b = await make('drv11873', { pwm: 'D9', cw: 'D7' });
  b.set({ D7: 1 }); b.pwm('D9', 20, 40, 100); b.set({ D7: 0 }); b.pwm('D9', 20, 40, 100);
  assert.equal(b.state('m').direction, 'forward');
  assert.match(b.state('m').unverified, /cw/);
  assert.equal(b.state('m').unmodeled, 1);
});
