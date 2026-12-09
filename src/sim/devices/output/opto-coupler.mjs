/**
 * [INPUT]: 依赖 core/errors 的 fail/EXIT，../define 的 chipsByParam/flag/int/inputs/num/observe/oneOf/orModel/publisher/publishes。
 * [OUTPUT]: 对外提供 OPTO_COUPLER_CHIPS（PC817/EL817/TLP521/LTV-817/PS2501 手册开关延时表）与 optoCoupler（type: 'opto-coupler'）设备定义。
 * [POS]: sim/devices/output 的光电耦合隔离器（1..8 通道）；依据 Sharp PC817X（D2-A03102EN：tr=4 µs, tf=3 µs）、Everlight EL817（Rev.7：tr=6 µs, tf=8 µs）、
 *        Toshiba TLP521（ton=3 µs, toff=3 µs）、Lite-On LTV-817（tr=4 µs, tf=3 µs）与 Renesas PS2501（R08DS0095EJ：tr=3 µs, tf=5 µs）公开数据手册：
 *        输入侧 LED 按 activeLevel（high/low）导通，经过 tonUs / toffUs 开关延时后驱动输出侧 NPN 光敏三极管；
 *        短于 tonUs / toffUs 的毛刺会被滤除。输出默认按共射集电极开路（openCollector=true, invert=true, pullup=true）建模：
 *        LED 导通时输出拉低（0），截止时释放驱动（有板上上拉时为 1，无上拉时为高阻 null，交给 MCU INPUT_PULLUP 或外部上拉）；
 *        invert=false 时反相输出逻辑（LED 导通为高、截止为低）。兼容单通道 in/out 与多通道 in1..in8/out1..out8 及 net: 虚拟网；
 *        输入脚未接（或浮空）时可通过场景 set 动作（channel, active）注入隔离侧输入电平。
 *        不建模 CTR 线性区、LED 限流电阻功耗、耐压击穿与温度漂移。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { EXIT, fail } from '../../../core/errors.mjs';
import { chipsByParam, flag, inputs, int, num, observe, oneOf, orModel, publisher, publishes } from '../define.mjs';

const MAX_CHANNELS = 8;
const CHANNELS = Array.from({ length: MAX_CHANNELS }, (_, i) => i + 1);
const invalid = (message, fix) => fail('SIM_CIRCUIT_INVALID', message, { exit: EXIT.USAGE, fix });

/* 典型开关响应时间（RL = 100 Ω, IC = 2 mA, VCE = 2 V），依据各原厂数据手册电光特性表 */
export const OPTO_COUPLER_CHIPS = {
  pc817: { chips: ['PC817', 'PC817C', 'PC847'], tonUs: 4, toffUs: 3 },
  el817: { chips: ['EL817', 'EL817C'], tonUs: 6, toffUs: 8 },
  tlp521: { chips: ['TLP521', 'TLP521-1', 'TLP521-2', 'TLP521-4'], tonUs: 3, toffUs: 3 },
  ltv817: { chips: ['LTV-817', 'LTV-827', 'LTV-847'], tonUs: 4, toffUs: 3 },
  ps2501: { chips: ['PS2501', 'PS2501-1', 'PS2501-4'], tonUs: 3, toffUs: 5 },
};

const OPTO_SET_SPECS = {
  channel: { ...int(1, MAX_CHANNELS, 1), maxFrom: { param: 'channels', offset: 0 } },
  active: flag(false),
};

const OPTO_SET_PARAMS = inputs(OPTO_SET_SPECS, {
  channel: [null, 'Optocoupler channel index (1..channels) driven by the scenario input.'],
  active: [null, 'Isolated LED energized state used when the channel input pin is unwired or floating.'],
});

const OPTO_OUTPUTS = publishes('opto-coupler', {
  conducting: ['boolean', 'Channel 1 phototransistor conduction state (true while isolated output transistor conducts).'],
  output: ['number', 'Channel 1 output logic level (0, 1, or null when open-collector floats or device is unpowered).'],
  activeMask: ['number', 'Bitmask of currently conducting optocoupler channels (bit 0 = channel 1).'],
  edges: ['number', 'Total isolated output switching transitions across all configured channels.'],
});

const OPTO_OBSERVATIONS = [
  ...OPTO_OUTPUTS,
  ...observe({
    string: 'chip activeLevel',
    boolean: 'invert pullup',
    number: 'channelCount tonUs toffUs',
    array: 'channels',
  }, { tonUs: 'µs', toffUs: 'µs' }),
];

const OPTIONAL_PINS = ['in', 'out', ...CHANNELS.flatMap((n) => [`in${n}`, `out${n}`])];

function resolveChannels(io) {
  if ((io.has('in') && io.has('in1')) || (io.has('out') && io.has('out1'))) {
    throw invalid(
      `device "${io.id}" (opto-coupler): cannot mix shorthand in/out with numbered in1/out1`,
      'use either in/out for single channel or in1..in8 / out1..out8',
    );
  }
  let highestWired = 0;
  for (const n of CHANNELS) {
    if (io.has(`in${n}`) || io.has(`out${n}`)) highestWired = n;
  }
  const count = Math.max(io.params.channels, highestWired, 1);
  return Array.from({ length: count }, (_, idx) => {
    const n = idx + 1;
    const inPin = n === 1 && io.has('in') ? 'in' : io.has(`in${n}`) ? `in${n}` : null;
    const outPin = n === 1 && io.has('out') ? 'out' : io.has(`out${n}`) ? `out${n}` : null;
    return {
      channel: n,
      inPin,
      outPin,
      injected: false,
      ledOn: false,
      conducting: false,
      output: null,
      transitions: 0,
      pending: null,
      pendingTarget: null,
    };
  });
}

export const optoCoupler = {
  type: 'opto-coupler',
  ...chipsByParam('chip', OPTO_COUPLER_CHIPS),
  needs: ['gpio-out', 'gpio-in'],
  pins: [],
  optionalPins: OPTIONAL_PINS,
  actions: ['set'],
  params: {
    chip: oneOf(Object.keys(OPTO_COUPLER_CHIPS), 'pc817'),
    channels: { ...int(1, MAX_CHANNELS, 1), hint: 'number of optocoupler channels (1..8)' },
    activeLevel: { ...oneOf(['high', 'low'], 'high'), hint: 'input logic level that energizes the internal IR LED' },
    invert: { ...flag(true), hint: 'true = common-emitter inverting output (LED on -> output low); false = non-inverting output' },
    openCollector: { ...flag(true), hint: 'true = open-collector NPN phototransistor output (sinks low, releases high to pull-up); false = push-pull' },
    pullup: { ...flag(true), hint: 'true = onboard collector pull-up resistor to isolated supply (only affects open-collector outputs)' },
    tonUs: orModel(num(0, 1_000_000), 'phototransistor turn-on delay in µs; null uses the chip datasheet typical value'),
    toffUs: orModel(num(0, 1_000_000), 'phototransistor turn-off delay in µs; null uses the chip datasheet typical value'),
  },
  setParams: OPTO_SET_PARAMS,
  observations: OPTO_OBSERVATIONS,
  create(io) {
    const spec = OPTO_COUPLER_CHIPS[io.params.chip];
    const activePinLevel = io.params.activeLevel === 'high' ? 1 : 0;
    const { chip, activeLevel, invert, openCollector, pullup } = io.params;
    const tonUs = io.params.tonUs ?? spec.tonUs;
    const toffUs = io.params.toffUs ?? spec.toffUs;
    const list = resolveChannels(io);

    let powered = true;
    let edges = 0;

    const cancelPending = (ch) => {
      ch.pending?.();
      ch.pending = null;
      ch.pendingTarget = null;
    };

    const readInput = (ch) => (ch.inPin ? io.level(ch.inPin) : null);

    const desiredLed = (ch) => {
      const pinLevel = readInput(ch);
      if (pinLevel !== null) return pinLevel === activePinLevel;
      return ch.injected;
    };

    const logicLevelFor = (conducting) => (invert ? (conducting ? 0 : 1) : (conducting ? 1 : 0));

    const driveOutput = (ch, us) => {
      if (!powered) {
        if (ch.outPin) {
          if (openCollector && pullup) io.wirePull(ch.outPin, null);
          io.drive(ch.outPin, null, us);
        }
        ch.output = null;
        return;
      }
      if (ch.outPin && openCollector && pullup) io.wirePull(ch.outPin, 1);
      const logic = logicLevelFor(ch.conducting);
      if (ch.outPin) {
        io.drive(ch.outPin, openCollector ? (logic === 0 ? 0 : null) : logic, us);
      }
      ch.output = openCollector && logic === 1 && !pullup ? (ch.outPin ? io.level(ch.outPin) : null) : logic;
    };

    const applyConduction = (ch, next, us, countEdge = true) => {
      const changed = ch.conducting !== next;
      ch.conducting = next;
      driveOutput(ch, us);
      if (changed && countEdge) {
        ch.transitions++;
        edges++;
      }
      io.mark();
    };

    const evaluateChannel = (ch, us, immediate = false) => {
      const led = desiredLed(ch);
      ch.ledOn = led;
      if (!powered) return;
      if (immediate) {
        cancelPending(ch);
        applyConduction(ch, led, us, false);
        return;
      }
      if (led === ch.conducting) {
        cancelPending(ch);
        return;
      }
      if (ch.pendingTarget === led) return;
      cancelPending(ch);
      const delayUs = led ? tonUs : toffUs;
      if (delayUs <= 0) {
        applyConduction(ch, led, us, true);
        return;
      }
      const dueUs = us + delayUs;
      ch.pendingTarget = led;
      ch.pending = io.at(dueUs, () => {
        ch.pending = null;
        ch.pendingTarget = null;
        applyConduction(ch, led, dueUs, true);
      });
    };

    for (const ch of list) {
      if (ch.inPin) {
        io.onPin(ch.inPin, (_level, us) => evaluateChannel(ch, us ?? io.nowUs(), false));
      }
      evaluateChannel(ch, io.nowUs(), true);
    }

    const state = () => {
      let activeMask = 0;
      const channels = list.map((ch, i) => {
        if (ch.conducting) activeMask |= (1 << i);
        const outVal = ch.outPin ? io.level(ch.outPin) : ch.output;
        return {
          channel: ch.channel,
          ledOn: powered && ch.ledOn,
          conducting: powered && ch.conducting,
          input: readInput(ch),
          output: powered ? outVal : null,
          transitions: ch.transitions,
        };
      });
      const first = channels[0];
      return {
        conducting: first.conducting,
        output: first.output,
        activeMask,
        edges,
        chip,
        activeLevel,
        invert,
        pullup,
        channelCount: list.length,
        tonUs,
        toffUs,
        channels,
      };
    };

    const pubState = () => {
      let activeMask = 0;
      for (let i = 0; i < list.length; i++) if (list[i].conducting) activeMask |= (1 << i);
      const first = list[0];
      const outVal = first.outPin ? io.level(first.outPin) : first.output;
      return {
        conducting: powered && first.conducting,
        output: powered ? outVal : null,
        activeMask,
        edges,
      };
    };

    return {
      state,
      publish: publisher(OPTO_OUTPUTS, pubState),
      power(on) {
        powered = on;
        const now = io.nowUs();
        for (const ch of list) {
          cancelPending(ch);
          if (!on) {
            ch.conducting = false;
            driveOutput(ch, now);
          } else {
            evaluateChannel(ch, now, true);
          }
        }
        io.mark();
      },
      actions: {
        set(args) {
          const index = (args.channel ?? 1) - 1;
          const ch = list[index];
          if (!ch) return;
          if (args.active !== undefined) ch.injected = Boolean(args.active);
          evaluateChannel(ch, io.nowUs(), false);
          io.mark();
        },
      },
    };
  },
};

export default optoCoupler;
