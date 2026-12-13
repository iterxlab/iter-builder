/**
 * [INPUT]: 场景提供探头状态、按键初态或测值与启停阈值。公共端电平仅由外部接线声明。
 * [OUTPUT]: contactRelay、keyLatchRelay 与 limitRelay 给出继电器动作与输入有效性。仅探头板允许接点读回。
 * [POS]: 独立继电器控制逻辑。无射频、线圈负载、触点抖动、瞬态或模拟量采样电路。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { flag, inputs, num, oneOf, publisher, publishes } from '../define.mjs';

const contacts = {
  on: ['boolean', 'Controller commands the relay on.'],
  active: ['boolean', 'Relay output is engaged while powered.'],
  configured: ['boolean', 'The input is configured for the selected controller mode.'],
};
const common = oneOf(['ground', 'floating'], 'floating');
const switchover = {
  noClosed: ['boolean', 'Normally open contact is connected to common.'],
  ncClosed: ['boolean', 'Normally closed contact is connected to common.'],
};

function stage(io, outputs, read, contactsPresent) {
  let powered = true;
  let on = false;
  let configured = false;
  function update() {
    const decision = read(on);
    configured = decision !== null;
    on = powered && decision === true;
    if (contactsPresent) {
      // 干接点只传导接到 COM 的外部低电平，不给悬空端加默认偏置。
      const level = io.params.common === 'ground' ? 0 : null;
      if (io.has('no')) io.drive('no', on ? level : null, io.nowUs());
      if (io.has('nc')) io.drive('nc', on ? null : level, io.nowUs());
    }
    io.mark();
  }
  function state() {
    return { on, active: on, configured, ...(contactsPresent ? { noClosed: on, ncClosed: !on } : {}) };
  }
  update();
  return {
    update,
    state,
    publish: publisher(outputs, state),
    power(next) {
      powered = next;
      update();
    },
  };
}

const binary = { detected: flag(false) };
const binaryOutputs = publishes('contact-relay', { ...contacts, ...switchover });
export const contactRelay = {
  type: 'contact-relay',
  needs: ['gpio-in'],
  pins: [],
  optionalPins: ['no', 'nc'],
  actions: ['set'],
  params: { common, invert: flag(false), ...binary },
  setParams: inputs(binary, {
    detected: [
      null,
      'Probe above its configured threshold, water present, contact closed, paired link established or magnetic field present.',
      { required: true },
    ],
  }),
  observations: binaryOutputs,
  create(io) {
    let sensed = io.params.detected;
    const output = stage(io, binaryOutputs, () => sensed !== io.params.invert, true);
    return {
      ...output,
      actions: {
        set({ detected }) {
          sensed = detected;
          output.update();
        },
      },
    };
  },
};

// 单键双稳态。上电初态须由场景给出。未给定时只报告未配置，不能推断掉电记忆。
const keyOutputs = publishes('key-latch-relay', contacts);
export const keyLatchRelay = {
  type: 'key-latch-relay',
  params: {},
  needs: [],
  pins: [],
  actions: ['set'],
  setParams: inputs(
    { initialOn: { ...flag(), required: false }, pressed: { ...flag(), required: false } },
    {
      initialOn: [null, 'Observed startup state for the current power cycle. Ignored once initialized.'],
      pressed: [null, 'Physical on-board key, true means pressed. Every new press toggles the relay.'],
    },
  ),
  observations: keyOutputs,
  create(io) {
    let powered = true,
      held = false,
      latched = null;
    const output = stage(io, keyOutputs, () => latched, false);
    return {
      ...output,
      power(next) {
        powered = next;
        if (!next) {
          held = false;
          latched = null;
        }
        output.power(next);
      },
      actions: {
        set({ initialOn, pressed }) {
          if (!powered) return;
          if (latched === null && initialOn !== undefined) latched = initialOn;
          if (pressed && !held && latched !== null) latched = !latched;
          if (pressed !== undefined) held = pressed;
          output.update();
        },
      },
    };
  },
};

// 场景使用同一单位下的三个量。启停值相等表示尚未设置，拒绝用假定出厂值开始动作。
const value = () => ({ ...num(-10000, 10000), required: false });
const levels = { reading: value(), cutIn: value(), cutOut: value() };
const limitOutputs = publishes('limit-relay', contacts);
export const limitRelay = {
  type: 'limit-relay',
  needs: [],
  pins: [],
  actions: ['set'],
  params: { direction: oneOf(['auto', 'falling', 'rising'], 'auto'), strict: flag(false) },
  setParams: inputs(levels, {
    reading: [null, 'Sensor reading in the same unit as both thresholds.'],
    cutIn: [null, 'Turn-on threshold. Set lower than cutOut for heating, higher for cooling.'],
    cutOut: [null, 'Turn-off threshold. Equal thresholds disable the simulation.'],
  }),
  observations: limitOutputs,
  create(io) {
    const values = {};
    const { direction, strict } = io.params;
    function next(previous) {
      const { reading, cutIn, cutOut } = values;
      if (reading === undefined || cutIn === undefined || cutOut === undefined || cutIn === cutOut) return null;
      const sign = cutIn > cutOut ? 1 : -1;
      if (direction !== 'auto' && direction !== (sign > 0 ? 'rising' : 'falling')) return null;
      const above = sign * (reading - cutIn),
        below = sign * (cutOut - reading);
      if (strict ? above > 0 : above >= 0) return true;
      if (strict ? below > 0 : below >= 0) return false;
      return previous;
    }
    const output = stage(io, limitOutputs, next, false);
    return {
      ...output,
      actions: {
        set(input) {
          for (const key of Object.keys(levels)) if (input[key] !== undefined) values[key] = input[key];
          output.update();
        },
      },
    };
  },
};
