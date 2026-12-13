/**
 * [INPUT]: 真实 McuPort 数字端口和 iterb 设备注册表。
 * [OUTPUT]: 验证 8/16 位并口写时序、RGB565 帧、片选与复位。拒绝断线或重复数据位。
 * [POS]: 不依赖固件工具或网络的控制器边沿回归。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadCircuit } from '../src/sim/world/circuit.mjs';
import { createWorld } from '../src/sim/world/world.mjs';
import { McuPort } from '../src/sim/world/port.mjs';

async function setup(controller, width, mutate) {
  const bits = Array.from({ length: width }, (_, i) => 'd' + i);
  const pins = Object.fromEntries([...bits, 'wr', 'dc', 'rd', 'cs', 'rst'].map(k => [k, k]));
  mutate?.(pins);
  const circuit = await loadCircuit({ devices: [{ id: 'screen', type: 'i80', controller, pins }] });
  const hw = { nowUs: () => 0, input() {}, boot() {}, halt() {}, idleTo() {} };
  const port = new McuPort({ engine: 'test', caps: ['gpio-out', 'edges'], resolve: name => name, hw });
  port.powered = true;
  const world = createWorld({ circuit, port });
  const pin = (name, level) => port.driver(name, level, null);
  for (const key of ['rd', 'cs', 'rst', 'wr']) pin(key, 1);
  const write = (dc, value) => {
    pin('dc', dc);
    pin('wr', 0);
    bits.forEach((key, i) => pin(key, value >> i & 1));
    pin('wr', 1);
  };
  return { write, pin, state: () => world.report().screen.state };
}

for (const [controller, width, x, y] of [['ili9341', 8, 240, 320], ['ili9341', 16, 240, 320],
  ['ili9486', 8, 320, 480], ['ili9486', 16, 320, 480], ['ili9488', 8, 320, 480]]) {
  test(controller + ' / ' + width + ' GPIO LCD bus writes commands and pixel windows', async () => {
    const { write, pin, state } = await setup(controller, width);
    write(0, 0x11); // CS 未拉低
    assert.equal(state().sleep, true);
    pin('cs', 0);
    pin('rd', 0);
    write(0, 0x11);
    assert.equal(state().sleep, true);
    pin('rd', 1);
    write(0, 0x11); write(0, 0x29);
    write(0, 0x36); write(1, controller === 'ili9488' ? 8 : 0x48);
    write(0, 0x3a); write(1, 0x55);
    write(0, 0x2a); for (const n of [0, 1, 0, 2]) write(1, n);
    write(0, 0x2b); for (const n of [0, 2, 0, 2]) write(1, n);
    write(0, 0x2c);
    for (const n of width === 8 ? [0xf8, 0, 0x07, 0xe0] : [0xf800, 0x07e0]) write(1, n);
    const out = state();
    assert.equal(out.on, true);
    assert.equal(out.sleep, false);
    assert.equal(out.bgr, true);
    assert.equal(out.pixelBytes, 4);
    assert.deepEqual([out.frame.width, out.frame.height], [x, y]);
    const pixel = (2 * x + 1) * 2;
    assert.deepEqual([...Buffer.from(out.frame.data, 'base64').subarray(pixel, pixel + 4)], [0xf8, 0, 7, 0xe0]);
    pin('rst', 0); write(0, 0x29);
    assert.equal(state().on, false);
    pin('rst', 1); write(0, 0x29);
    assert.equal(state().on, true);
  });
}
test('a partial upper byte or duplicate pin is never silently read as an 8-bit bus', async () => {
  await assert.rejects(setup('ili9341', 16, pins => { delete pins.d14; }), /data pins/);
  await assert.rejects(setup('ili9341', 8, pins => { pins.d3 = pins.d1; }), /distinct/);
});

for (const [controller, width, height] of [['ili9481', 320, 480], ['ssd1963', 800, 480]]) {
  test(controller + ' / 16-bit host format, reversed window and panel scan are independent', async () => {
    await assert.rejects(setup(controller, 8), /16 data pins/);
    const { write, pin, state } = await setup(controller, 16);
    pin('cs', 0);
    write(0, 0x11); write(0, 0x29);
    write(0, 0x36); write(1, 0x48);
    const ssd = controller === 'ssd1963';
    write(0, ssd ? 0x3a : 0xf0); write(1, ssd ? 0x55 : 3);
    write(0, 0x2c); write(1, 0xffff);
    assert.equal(state().pixelBytes, 0);
    assert.equal(state().unmodeled, 1);
    write(0, ssd ? 0xf0 : 0x3a); write(1, ssd ? 3 : 0x55);
    write(0, 0x2a); for (const n of [0, 1, 0, 2]) write(1, n);
    write(0, 0x2b); for (const n of [0, 2, 0, 2]) write(1, n);
    write(0, 0x2c); write(1, 0xf800); write(1, 0x07e0);
    const out = state();
    assert.deepEqual([out.frame.width, out.frame.height, out.bgr, out.on, out.sleep], [width, height, true, true, false]);
    const pixels = (frame, x, y) => Buffer.from(frame.data, 'base64').subarray((y * width + x) * 2, (y * width + x + 2) * 2).toString('hex');
    assert.equal(pixels(out.frame, 1, 2), '07e0f800');
    write(0, 0x36); write(1, 0x4b);
    assert.equal(pixels(state().frame, width - 3, height - 3), 'f80007e0');
    write(0, 0x36); write(1, 0x48);
    assert.equal(pixels(state().frame, 1, 2), '07e0f800');
    write(0, 0x36); write(1, 0x20);
    write(0, 0x2b); for (const n of [0, 2, 0, 3]) write(1, n);
    write(0, 0x2c); write(1, 0x001f); write(1, 0x07e0);
    write(0, 0x3c); write(1, 0xf800); write(1, 0xffe0); write(1, 0xffff);
    assert.equal(pixels(state().frame, 1, 2), '001ff800');
    assert.equal(pixels(state().frame, 1, 3), '07e0ffe0');
    assert.equal(state().pixelBytes, 12);
    write(0, 0x01);
    assert.equal(state().on, false);
    assert.equal(state().madctl, ssd ? 0 : 0x20);
    write(0, 0x2c); write(1, 0xffff);
    assert.equal(state().pixelBytes, ssd ? 12 : 14);
  });
}
