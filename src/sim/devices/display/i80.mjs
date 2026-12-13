/**
 * [INPUT]: ILITEK ILI9341 V1.11 §7.1、ILI9486 V0.01 §7.1、ILI9488 V1.00 §4.7.1、ILI9481 V0.27 §8.2、SSD1963 Rev 1.1 §9.74 的 8080-I 写时序和 RGB565 格式。
 * [OUTPUT]: i80 设备以 GPIO 的 WR 上升沿写命令、参数和像素。输出复用原生 DCS 帧、方向、休眠和 BGR 状态。
 * [POS]: 只接收已绑定的数据线。并口设备不占 SPI 事务，不模拟读取、触摸、背光、SD 卡或 DMA。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { EXIT, fail } from '../../../core/errors.mjs';
import { int, oneOf, orModel, observe } from '../define.mjs';
import { dcsDevice, ili9341, ili9488 } from './dcs.mjs';
import { ili9486 } from './ili9486.mjs';

// 两款 16 位屏的 36h 低两位作用于面板，位 7..5 独立控制写窗顺序。
const ili9481 = dcsDevice('ili9481', { chips: ['ILI9481'], ram: ['320x480'], panel: [320, 480], formats: [5], colmod: 0x66, swKeeps: ['madctl', 'colmod'], windowOrder: true });
const ssd1963 = dcsDevice('ssd1963', { chips: ['SSD1963'], ram: ['800x480'], panel: [800, 480], formats: [5], colmod: 0x06, swKeeps: [], windowOrder: true, zeroWindow: true });
const controllers = { ili9341, ili9486, ili9488, ili9481, ssd1963 };
const data = Array.from({ length: 16 }, (_, index) => 'd' + index);
const high = data.slice(8);
const invalid = (io, error) => fail('SIM_CIRCUIT_INVALID', 'device "' + io.id + '" (i80): ' + error, { exit: EXIT.USAGE });

function parameters({ controller, ...panel }) {
  const model = controllers[controller];
  return Object.fromEntries(Object.entries(model.params).map(([key, spec]) => [key, panel[key] ?? spec.default]));
}

/* 上电默认方向与显存窗口由所选控制器定义。自定窗口也要通过同一控制器的越界检查。 */
export const i80 = {
  type: 'i80', needs: ['gpio-out', 'edges'], pins: ['wr', 'dc', 'cs', ...data.slice(0, 8)],
  optionalPins: ['rd', 'rst', ...high],
  params: {
    controller: oneOf(Object.keys(controllers)),
    width: orModel(int(1, 800, 800), 'panel width or the selected controller width'),
    height: orModel(ili9341.params.height, 'panel height or the selected controller height'),
    xOffset: ili9341.params.xOffset, yOffset: ili9341.params.yOffset,
    mount: orModel(ili9341.params.mount, 'glass orientation or the selected controller default'),
  },
  checkParams(params) {
    return controllers[params.controller].checkParams(parameters(params));
  },
  observations: [...ili9341.observations, ...observe({ number: 'unmodeled' })],
  create(io) {
    const upper = high.filter(k => io.has(k));
    if (upper.length && upper.length !== 8) throw invalid(io, 'wire all 8 or 16 data pins');
    const connections = Object.values(io.pins);
    if (connections.length !== new Set(connections).size) throw invalid(io, 'control and data pins must be distinct');
    const wide = upper.length > 0;
    const driver = controllers[io.params.controller];
    const ssd = driver === ssd1963;
    const windowOrder = ssd || driver === ili9481;
    if (windowOrder && !wide) throw invalid(io, io.params.controller + ' requires 16 data pins');
    // 接管原控制器字节入口。并口不注册 SPI 外设，不产生虚假的 MISO 返回值。
    let send;
    const display = driver.create({ ...io, params: parameters(io.params), spi(peer) { send = byte => peer.byte(byte); } });
    let op = -1;
    let rgb565 = false;
    let unmodeled = 0;
    const hasReset = io.has('rst'), hasRead = io.has('rd');
    const clear = () => { op = -1; rgb565 = false; };
    if (hasReset) io.onPin('rst', level => { if (level === 0) clear(); });

    io.onPin('wr', level => {
      if (level !== 1 || io.level('cs') !== 0 || (hasRead && io.level('rd') !== 1) || (hasReset && io.level('rst') !== 1)) return;
      const dc = io.level('dc');
      if (dc !== 0 && dc !== 1) return;
      const pixel = dc === 1 && (op === 0x2c || (op === 0x3c && (driver === ili9486 || windowOrder)));
      if (pixel && !rgb565) {
        if (!unmodeled++) io.emit('unmodeled', { reason: ssd ? 'SSD1963 requires RGB565 (F0h=03h)' : 'i80 pixel writes require RGB565 (COLMOD DBI=5)' });
        io.mark();
        return;
      }
      let word = 0;
      const bits = pixel && wide ? 16 : 8;
      for (let index = 0; index < bits; index++) {
        const value = io.level(data[index]);
        if (value !== 1 && value !== 0) return;
        word |= value << index;
      }
      const byte = word & 0xff;
      if (dc === 0) {
        op = byte;
        // ILI9341、ILI9481 的软件复位保留接口格式。SSD1963 选用 F0h，不能接受 3Ah 代替。
        if (op === 0x01 && driver !== ili9341 && driver !== ili9481) clear();
        if (ssd && op === 0xf0) return send(0x3a);
        if (ssd && op === 0x3a) return send(0x00);
      } else if (ssd && op === 0xf0) {
        rgb565 = byte === 0x03;
        return send(rgb565 ? 5 : 6);
      } else if (ssd && op === 0x3a) {
        return;
      } else if (op === 0x3a) {
        rgb565 = (byte & 7) === 5;
      }
      if (bits === 16) send(word >> 8);
      send(byte);
    });
    return {
      state() {
        const out = display.state();
        return { ...out, unmodeled: unmodeled + (out.unmodeled ?? 0) };
      },
      publish: display.publish,
      power(on) {
        if (!on) clear();
        display.power(on);
      },
    };
  },
};
export default i80;
