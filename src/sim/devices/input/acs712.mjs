/**
 * [INPUT]: 依赖 ../define 的 chipsByParam、inputs、num、observe、oneOf、orModel。
 * [OUTPUT]: 对外提供 ACS712_MODELS 与 acs712（Allegro ACS712ELCTR-05B / 20A / 30A 线性霍尔电流传感器）设备定义。
 * [POS]: sim/devices/input 的独立霍尔电流传感器；依据 Allegro Microsystems《ACS712》Rev. 21 公开数据手册实现：
 *        - 三档量程与 5 V 标称灵敏度：05B（±5 A，185 mV/A）、20A（±20 A，100 mV/A）、30A（±30 A，66 mV/A）；
 *        - 比例式（ratiometric）输出：零电流输出 VIOUT(Q) = Vcc / 2（5 V 时 2.500 V），灵敏度随供电电压按 Vcc / 5 比例缩放，
 *          输出 Vout = clamp(Vcc / 2 + sensitivity * current, 0, Vcc) 直接驱动 MCU 模拟输入脚 out；
 *        - 掉电时输出归 0 V；不建模磁滞、噪声、温漂与带宽响应延迟。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { chipsByParam, inputs, num, observe, oneOf, orModel } from '../define.mjs';

const round6 = (v) => +Number(v).toFixed(6);

/* Allegro ACS712 Rev.21 订货型号表（与 analog-conditioner 的通用芯片名零重复，覆盖全部标准 ELCTR 料号） */
export const ACS712_MODELS = {
  '05B': { chips: ['ACS712ELCTR-05B', 'ACS712ELCTR-05B-T', 'ACS712-5A'], sensitivity: 0.185, rangeA: 5 },
  '20A': { chips: ['ACS712ELCTR-20A', 'ACS712ELCTR-20A-T'], sensitivity: 0.100, rangeA: 20 },
  '30A': { chips: ['ACS712ELCTR-30A', 'ACS712ELCTR-30A-T'], sensitivity: 0.066, rangeA: 30 },
};

const CURRENT_SPEC = { current: num(-100, 100, 0) };

export const acs712 = {
  type: 'acs712',
  ...chipsByParam('model', ACS712_MODELS),
  needs: ['adc'],
  pins: ['out'],
  actions: ['set'],
  params: {
    model: oneOf(Object.keys(ACS712_MODELS), '05B'),
    vcc: { ...num(4.5, 5.5, 5), unit: 'V', hint: 'supply voltage Vcc in V (4.5..5.5 V; zero-current output is Vcc / 2)' },
    ...CURRENT_SPEC,
    sensitivity: orModel(num(0.001, 10), 'output sensitivity in V/A; null uses ratiometric datasheet nominal (0.185 / 0.100 / 0.066 V/A at 5 V)'),
  },
  setParams: inputs(CURRENT_SPEC, {
    current: ['A', 'Measured primary current Ip in amperes (positive or negative).', { required: true }],
  }),
  observations: observe(
    { string: 'model', boolean: 'saturated', number: 'current vcc zeroV sensitivity outputV rangeA' },
    { current: 'A', vcc: 'V', zeroV: 'V', outputV: 'V', rangeA: 'A' },
  ),
  create(io) {
    const model = io.params.model;
    const spec = ACS712_MODELS[model];
    const vcc = io.params.vcc;
    const zeroV = round6(vcc / 2);
    const sensitivity = round6(io.params.sensitivity ?? (spec.sensitivity * (vcc / 5)));
    const rangeA = spec.rangeA;

    let current = io.params.current;
    let powered = true;
    let outputV = zeroV;
    let saturated = false;

    const update = () => {
      if (!powered) {
        outputV = 0;
        saturated = false;
        io.analog('out', 0);
        return;
      }
      const rawV = zeroV + current * sensitivity;
      const clamped = Math.min(vcc, Math.max(0, rawV));
      saturated = clamped !== rawV;
      outputV = round6(clamped);
      io.analog('out', outputV);
    };

    update();
    return {
      state: () => ({ model, current, vcc, zeroV, sensitivity, outputV, rangeA, saturated }),
      power: (on) => { powered = Boolean(on); update(); },
      actions: {
        set: (a) => {
          if (a.current !== undefined) {
            current = Number(a.current);
            update();
            io.mark();
          }
        },
      },
    };
  },
};
