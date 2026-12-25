/**
 * [INPUT]: 依赖 ../define。依据是元件库里“八路模拟循迹模块（IR红外功能关闭输入）”条目 IR 脚说明转引的一句话（2026-12-25 经 iterx parts get 读到），没有见到原始页面，也没有原理图或数据手册：
 *          条目没有给原件链接；它登记的商品页 http://item.taobao.com/item.htm?id=1001509304438 没能打开，所以 IR 的有效电平是二手资料，未核实。条目内容：
 *          供电 3.3–5 V；引脚 VCC、GND、IR、D1–D8；D1–D8 是模拟输出；原句“其中，IR引脚为关闭红外功能，低电平有效。”
 * [OUTPUT]: 对外提供 irTrackerAnalog（ir-tracker-analog）设备定义；发布 tracker 事件。
 * [POS]: sim/devices/input 的多路反射式模拟循迹。各路电压由场景直接给，不从反射率或距离推算。
 *        未核实：IR 低电平关闭（见上）；IR 悬空或没接时按不关闭处理；关闭的是发射还是整体传感、关闭后 D1–D8 的电压、响应时间资料都没写，
 *        所以 darkVolts 没有默认值：不给时一关闭就计 unmodeled，输出保持原值。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { inputs, num, oneOf, publisher, publishes } from '../define.mjs';

const CHANNELS = [1, 2, 3, 4, 5, 6, 7, 8];
const volts = num(0, 5, 2.5);
const SCENE = Object.fromEntries(CHANNELS.map((n) => [`ch${n}`, volts]));
const SET = inputs(SCENE, Object.fromEntries(CHANNELS.map((n) => [`ch${n}`, ['V', `Analog voltage of channel ${n} while the infrared function is on.`]])));
const OUTPUTS = publishes('tracker', {
  irEnabled: ['boolean', 'Whether the infrared function is on; a low level on the IR pin turns it off.'],
  ...Object.fromEntries(CHANNELS.map((n) => [`out${n}`, ['number', `Voltage at output D${n} after the IR pin is taken into account.`, 'V']])),
});

export const irTrackerAnalog = {
  type: 'ir-tracker-analog', needs: ['adc', 'gpio-out'], pins: [], optionalPins: ['en', ...CHANNELS.map((n) => `ao${n}`)], actions: ['set'],
  params: {
    disableLevel: { ...oneOf(['low'], 'low'), hint: 'low (from a parts-catalogue entry quoting the supplier; the original page was not seen)' },
    darkVolts: { ...num(0, 5), required: false, hint: 'number 0..5: output voltage while the infrared function is off, as measured; undocumented' },
    ...SCENE,
  },
  setParams: SET,
  observations: [...OUTPUTS, { path: 'unmodeled', type: 'number', unit: null }],
  create(io) {
    const { darkVolts } = io.params;
    const scene = CHANNELS.map((n) => io.params[`ch${n}`]);
    const out = CHANNELS.map(() => 0);
    let powered = true; let unmodeled = 0;
    const enabled = () => powered && !(io.has('en') && io.level('en') === 0);
    const voltage = (i) => (!powered ? 0 : enabled() ? scene[i] : darkVolts ?? out[i]);
    let shut = false;
    /* 红外刚被关掉（或关着上电）而场景没给关闭后的电压 */
    const noteShut = () => {
      const now = powered && !enabled();
      if (now && !shut && darkVolts === undefined) {
        unmodeled++;
        io.emit('unmodeled', { reason: 'the product data gives no output voltage for the infrared function off; set darkVolts to a measured value' });
      }
      shut = now;
    };
    const apply = () => {
      noteShut();
      CHANNELS.forEach((n, i) => { out[i] = voltage(i); if (io.has(`ao${n}`)) io.analog(`ao${n}`, out[i]); });
      io.mark();
    };
    const state = () => ({ irEnabled: enabled(), ...Object.fromEntries(CHANNELS.map((n, i) => [`out${n}`, out[i]])), unmodeled });
    if (io.has('en')) io.onPin('en', apply);
    apply();
    return {
      state,
      publish: publisher(OUTPUTS, state),
      power(on) { powered = on; apply(); },
      actions: { set(args) { CHANNELS.forEach((n, i) => { scene[i] = args[`ch${n}`] ?? scene[i]; }); apply(); } },
    };
  },
};
