/**
 * [INPUT]: 依赖真实 hd44780I2c 定义与 PCF8574 端口读写；手动执行显示库的探测顺序。
 * [OUTPUT]: 验证高电平背光模型的端口读取与输出锁存一致，自动探测不误判为低电平控制。
 * [POS]: test/sim 的字符屏背光回归；不依赖固件、工具链或桌面翻译。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { hd44780I2c } from '../../src/sim/devices/display/hd44780.mjs';

function backpack() {
  let bus;
  const lcd = hd44780I2c.create({
    params: { address: 0x27, columns: 16, rows: 2 },
    i2c(_address, handlers) { bus = handlers; },
    mark() {},
  });
  return { lcd, bus };
}

test('PCF8574 probe identifies the modeled active-high backlight', () => {
  const { lcd, bus } = backpack();
  bus.write(0xff);
  const enabled = bus.read();
  bus.write(0xfb);
  const disabledEnable = bus.read();

  assert.equal(enabled & 0x07, 0x07, 'the three control pins retain their levels');
  assert.equal(disabledEnable & 0xf0, 0xf0, 'released LCD data pins remain high');
  assert.equal(enabled & 0x08, 0, 'the NPN base loads the weakly pulled-up backlight pin');
  const activeLevel = (enabled & 0x08) ? 0 : 1;
  bus.write(activeLevel ? 0x08 : 0x00);
  assert.equal(lcd.state().backlight, true, 'the detected ON command lights the modeled backlight');
});

test('reading the PCF8574 pins does not replace the backlight output latch', () => {
  const { lcd, bus } = backpack();
  bus.write(0x08);
  bus.read();
  assert.equal(lcd.state().backlight, true);
  bus.write(0x00);
  bus.read();
  assert.equal(lcd.state().backlight, false);
  lcd.power(false);
  assert.equal(lcd.state().backlight, false);
});
