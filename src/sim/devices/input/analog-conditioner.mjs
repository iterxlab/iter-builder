/**
 * [INPUT]: 依赖 ../../world/frame 的 EdgeMeter，../define 的 chipsByParam/flag/inputs/num/observe/oneOf/orModel/publisher/publishes。
 * [OUTPUT]: 对外提供 ANALOG_CONDITIONER_CHIPS（LM358/LM393/LM324/LMV324/ACS712/ZMPT101B 参数表）与 analogConditioner（type: 'analog-conditioner'）设备定义。
 * [POS]: sim/devices/input 的模拟调理/比较器/电流电压调理前端；依据 TI LM358（SLOS068AA）、LM393（SLCS005AH，集电极开路比较器）、
 *        LM324（SLOS066Y）、LMV324（SLOS263Y，3.3V 轨到轨）、Allegro ACS712（Rev.21：2.5V 零点偏置，5A 档 185 mV/A）与
 *        ZMPT101B 电压互感调理板（2.5V 中点偏置）公开手册实现三种工作模式：
 *        - 'comparator'：带迟滞窗口 [thresholdV - hysteresisV/2, thresholdV + hysteresisV/2] 的模拟阈值比较器，驱动数字脚 dout（LM393 走集电极开路+上拉，运放走推挽）；
 *        - 'pwm-to-voltage'：通过 EdgeMeter 测量 in 上 MCU PWM 占空比与频率，按 vMin..vMax 换算并可选一阶 RC 平滑（tauMs）输出至 aout（io.analog）与 state.outputV；
 *        - 'sensor-amp'：把物理量 current / voltage 按 offsetV + value * sensitivity * gain 放大并钳位在 vMin..vMax，驱动 aout（供 MCU analogRead 读取）与 state.outputV。
 *        不建模运放压摆率、输入失调电压温漂、电源纹波与高频非线性失真。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { EdgeMeter } from '../../world/frame.mjs';
import { chipsByParam, flag, inputs, num, observe, oneOf, orModel, publisher, publishes } from '../define.mjs';

const STOP_PERIODS = 3;
const SETTLE_EPS_V = 0.0005;
const round6 = (v) => +Number(v).toFixed(6);

/* 芯片默认特征：默认模式、输出级（LM393 集电极开路）、默认轨压与传感器偏置/灵敏度 */
export const ANALOG_CONDITIONER_CHIPS = {
  lm358: { chips: ['LM358', 'LM358A', 'LM2904'], defaultMode: 'pwm-to-voltage', openCollector: false, vMin: 0, vMax: 5, offsetV: 0, sensitivity: 1, quantity: 'voltage' },
  lm393: { chips: ['LM393', 'LM393A', 'LM2903'], defaultMode: 'comparator', openCollector: true, vMin: 0, vMax: 5, offsetV: 0, sensitivity: 1, quantity: 'voltage' },
  lm324: { chips: ['LM324', 'LM324A', 'LM2902'], defaultMode: 'sensor-amp', openCollector: false, vMin: 0, vMax: 5, offsetV: 0, sensitivity: 1, quantity: 'voltage' },
  lmv324: { chips: ['LMV324', 'LMV358'], defaultMode: 'sensor-amp', openCollector: false, vMin: 0, vMax: 3.3, offsetV: 0, sensitivity: 1, quantity: 'voltage' },
  acs712: { chips: ['ACS712', 'ACS712-05B', 'ACS712-20A', 'ACS712-30A'], defaultMode: 'sensor-amp', openCollector: false, vMin: 0, vMax: 5, offsetV: 2.5, sensitivity: 0.185, quantity: 'current' },
  zmpt101b: { chips: ['ZMPT101B'], defaultMode: 'sensor-amp', openCollector: false, vMin: 0, vMax: 5, offsetV: 2.5, sensitivity: 0.005, quantity: 'voltage' },
};

const MODES = ['comparator', 'pwm-to-voltage', 'sensor-amp'];
const QUANTITIES = ['voltage', 'current'];

const SET_SPECS = {
  voltage: num(-1000, 1000, 0),
  current: num(-1000, 1000, 0),
  thresholdV: num(-100, 100, 2.5),
};

const ANALOG_CONDITIONER_SET_PARAMS = inputs(SET_SPECS, {
  voltage: ['V', 'Physical input voltage applied to the comparator or voltage conditioning stage.'],
  current: ['A', 'Physical input current applied to the current sensing stage (e.g., ACS712).'],
  thresholdV: ['V', 'Comparator reference threshold voltage (models onboard potentiometer adjustment).'],
});

const CONDITIONER_OUTPUTS = publishes('analog-conditioner', {
  mode: ['string', 'Active analog conditioning mode (comparator, pwm-to-voltage, or sensor-amp).'],
  outputV: ['number', 'Conditioned analog output voltage on aout (or comparator output rail voltage).', 'V'],
  dout: ['number', 'Digital comparator output logic level on dout (0, 1, or null when floating or unpowered).'],
  triggered: ['boolean', 'Comparator hysteresis latched trigger state (true when signal exceeds upper threshold).'],
  dutyPct: ['number', 'Measured PWM input duty cycle percentage on in (0..100).', '%'],
  frequencyHz: ['number', 'Measured PWM input frequency on in (0 when steady DC or idle).', 'Hz'],
});

const CONDITIONER_OBSERVATIONS = [
  ...CONDITIONER_OUTPUTS,
  ...observe({
    string: 'chip quantity activeLevel',
    boolean: 'saturated pullup',
    number: 'voltage current inputV thresholdV hysteresisV offsetV sensitivity gain vMin vMax tauMs transitions',
  }, {
    voltage: 'V',
    current: 'A',
    inputV: 'V',
    thresholdV: 'V',
    hysteresisV: 'V',
    offsetV: 'V',
    vMin: 'V',
    vMax: 'V',
    tauMs: 'ms',
  }),
];

export const analogConditioner = {
  type: 'analog-conditioner',
  ...chipsByParam('chip', ANALOG_CONDITIONER_CHIPS),
  needs: ['gpio-in', 'gpio-out', 'adc'],
  pins: [],
  optionalPins: ['in', 'dout', 'aout'],
  actions: ['set'],
  params: {
    chip: oneOf(Object.keys(ANALOG_CONDITIONER_CHIPS), 'lm358'),
    mode: orModel(oneOf(MODES), 'operating mode (comparator | pwm-to-voltage | sensor-amp); null uses the chip default'),
    quantity: orModel(oneOf(QUANTITIES), 'physical input quantity (voltage | current); null uses the chip default'),
    vMin: orModel(num(-100, 100), 'minimum output voltage in V; null uses chip default (0 V)'),
    vMax: orModel(num(-100, 100), 'maximum output voltage in V; null uses chip default (5 V, or 3.3 V for LMV324)'),
    thresholdV: { ...num(-100, 100, 2.5), unit: 'V', hint: 'comparator switching threshold voltage in V' },
    hysteresisV: { ...num(0, 100, 0.1), unit: 'V', hint: 'comparator hysteresis window width in V (upper = thresholdV + hysteresisV/2, lower = thresholdV - hysteresisV/2)' },
    activeLevel: { ...oneOf(['high', 'low'], 'high'), hint: 'digital output level on dout when comparator is triggered' },
    pullup: { ...flag(true), hint: 'onboard pull-up resistor on dout for open-collector chips (LM393)' },
    offsetV: orModel(num(-100, 100), 'zero-input bias voltage in V; null uses chip default (2.5 V for ACS712/ZMPT101B, 0 V for op-amps)'),
    sensitivity: orModel(num(-1000, 1000), 'sensor sensitivity in V/A (current) or V/V (voltage); null uses chip default'),
    gain: { ...num(-1000, 1000, 1), hint: 'additional amplifier voltage gain multiplier' },
    tauMs: { ...num(0, 60_000, 0), unit: 'ms', hint: 'RC low-pass smoothing time constant in ms for pwm-to-voltage (0 = immediate averaged duty conversion)' },
    voltage: { ...num(-1000, 1000, 0), unit: 'V', hint: 'initial physical input voltage in V' },
    current: { ...num(-1000, 1000, 0), unit: 'A', hint: 'initial physical input current in A' },
  },
  checkParams(params) {
    const spec = ANALOG_CONDITIONER_CHIPS[params.chip];
    const vMin = params.vMin ?? spec.vMin;
    const vMax = params.vMax ?? spec.vMax;
    if (vMin >= vMax) return `vMin (${vMin}) must be strictly less than vMax (${vMax})`;
    return null;
  },
  setParams: ANALOG_CONDITIONER_SET_PARAMS,
  observations: CONDITIONER_OBSERVATIONS,
  create(io) {
    const spec = ANALOG_CONDITIONER_CHIPS[io.params.chip];
    const chip = io.params.chip;
    const mode = io.params.mode ?? spec.defaultMode;
    const quantity = io.params.quantity ?? spec.quantity;
    const openCollector = spec.openCollector;
    const vMin = io.params.vMin ?? spec.vMin;
    const vMax = io.params.vMax ?? spec.vMax;
    const offsetV = io.params.offsetV ?? spec.offsetV;
    const sensitivity = io.params.sensitivity ?? spec.sensitivity;
    const { hysteresisV, activeLevel, pullup, gain, tauMs } = io.params;
    const activeBit = activeLevel === 'high' ? 1 : 0;

    let voltage = io.params.voltage;
    let current = io.params.current;
    let thresholdV = io.params.thresholdV;
    let powered = true;
    let triggered = false;
    let saturated = false;
    let inputV = 0;
    let outputV = vMin;
    let targetV = vMin;
    let dout = null;
    let dutyPct = 0;
    let frequencyHz = 0;
    let transitions = 0;

    const meter = new EdgeMeter();
    const hasIn = io.has('in');
    const hasDout = io.has('dout');
    const hasAout = io.has('aout');
    let lastSmoothUs = io.nowUs();
    let smoothTimer = null;
    let idleTimer = null;
    let lastAnalogWritten = null;

    const cancelTimers = () => {
      smoothTimer?.(); smoothTimer = null;
      idleTimer?.(); idleTimer = null;
    };

    const writeAnalog = (volts) => {
      if (!hasAout) return;
      if (volts === lastAnalogWritten) return;
      lastAnalogWritten = volts;
      io.analog('aout', volts);
    };

    const driveDout = (nextTriggered, us, countTransition = true) => {
      const changed = nextTriggered !== triggered;
      triggered = nextTriggered;
      if (changed && countTransition) transitions++;
      if (!powered) {
        if (hasDout) {
          if (openCollector && pullup) io.wirePull('dout', null);
          io.drive('dout', null, us);
        }
        dout = null;
        return;
      }
      if (mode !== 'comparator' && !hasDout) {
        dout = null;
        return;
      }
      if (hasDout && openCollector && pullup) io.wirePull('dout', 1);
      const logic = triggered ? activeBit : 1 - activeBit;
      if (hasDout) {
        io.drive('dout', openCollector ? (logic === 0 ? 0 : null) : logic, us);
      }
      dout = openCollector && logic === 1 && !pullup ? (hasDout ? io.level('dout') : null) : logic;
    };

    const evaluateHysteresis = (signalV, initial = false) => {
      if (hysteresisV <= 0) return signalV >= thresholdV;
      const vHigh = thresholdV + hysteresisV / 2;
      const vLow = thresholdV - hysteresisV / 2;
      if (initial) return signalV >= thresholdV;
      if (!triggered && signalV >= vHigh) return true;
      if (triggered && signalV <= vLow) return false;
      return triggered;
    };

    const advanceSmoothing = (nowUs) => {
      const dtMs = Math.max(0, (nowUs - lastSmoothUs) / 1000);
      lastSmoothUs = nowUs;
      if (tauMs <= 0) {
        outputV = round6(targetV);
        return;
      }
      if (dtMs > 0) {
        const next = targetV + (outputV - targetV) * Math.exp(-dtMs / tauMs);
        outputV = Math.abs(next - targetV) <= SETTLE_EPS_V ? round6(targetV) : round6(next);
      }
    };

    const scheduleSmoothStep = () => {
      smoothTimer?.(); smoothTimer = null;
      if (!powered || tauMs <= 0 || Math.abs(outputV - targetV) <= SETTLE_EPS_V) return;
      const stepUs = Math.max(1000, Math.round((tauMs * 1000) / 8));
      smoothTimer = io.after(stepUs, () => {
        smoothTimer = null;
        const now = io.nowUs();
        advanceSmoothing(now);
        writeAnalog(outputV);
        if (hasDout) driveDout(evaluateHysteresis(outputV, false), now, true);
        io.mark();
        scheduleSmoothStep();
      });
    };

    const updatePwm = (nowUs, initial = false) => {
      if (!powered) {
        dutyPct = 0;
        frequencyHz = 0;
        inputV = 0;
        outputV = 0;
        saturated = false;
        writeAnalog(0);
        driveDout(false, nowUs, false);
        return;
      }
      advanceSmoothing(nowUs);
      if (meter.active(nowUs)) {
        dutyPct = meter.dutyPct(nowUs) ?? 0;
        frequencyHz = meter.frequencyHz(nowUs);
      } else {
        const lvl = hasIn ? io.level('in') : null;
        dutyPct = lvl === 1 ? 100 : 0;
        frequencyHz = 0;
      }
      targetV = round6(vMin + (dutyPct / 100) * (vMax - vMin));
      inputV = targetV;
      saturated = false;
      if (tauMs <= 0 || initial) {
        outputV = targetV;
        lastSmoothUs = nowUs;
      }
      writeAnalog(outputV);
      if (hasDout) driveDout(evaluateHysteresis(outputV, initial), nowUs, !initial);
      scheduleSmoothStep();
    };

    const updateAnalogModes = (nowUs, initial = false) => {
      const phys = quantity === 'current' ? current : voltage;
      const rawV = offsetV + phys * sensitivity * gain;
      inputV = round6(rawV);
      if (!powered) {
        outputV = 0;
        saturated = false;
        writeAnalog(0);
        driveDout(false, nowUs, false);
        return;
      }
      if (mode === 'comparator') {
        const nextTrig = evaluateHysteresis(rawV, initial);
        driveDout(nextTrig, nowUs, !initial);
        const logic = triggered ? activeBit : 1 - activeBit;
        outputV = round6(logic === 1 ? vMax : vMin);
        saturated = false;
        writeAnalog(outputV);
        return;
      }
      /* sensor-amp 模式 */
      const clamped = Math.min(vMax, Math.max(vMin, rawV));
      saturated = rawV < vMin || rawV > vMax;
      outputV = round6(clamped);
      writeAnalog(outputV);
      if (hasDout) driveDout(evaluateHysteresis(outputV, initial), nowUs, !initial);
    };

    const refresh = (nowUs = io.nowUs(), initial = false) => {
      if (mode === 'pwm-to-voltage') updatePwm(nowUs, initial);
      else updateAnalogModes(nowUs, initial);
    };

    if (hasIn) {
      io.onPin('in', (level, us) => {
        const t = us ?? io.nowUs();
        if (mode !== 'pwm-to-voltage') return;
        advanceSmoothing(t);
        meter.edge(level === 1 ? 1 : 0, t);
        idleTimer?.(); idleTimer = null;
        if (meter.active(t) && meter.periodUs !== null) {
          const stopAt = t + meter.periodUs * STOP_PERIODS + 1;
          idleTimer = io.at(stopAt, () => {
            idleTimer = null;
            updatePwm(io.nowUs(), false);
            io.mark();
          });
        }
        updatePwm(t, false);
        io.mark();
      });
    }

    refresh(io.nowUs(), true);

    const liveOutputs = () => {
      let curDuty = dutyPct;
      let curFreq = frequencyHz;
      let curOutV = outputV;
      if (powered && mode === 'pwm-to-voltage') {
        const now = io.nowUs();
        if (meter.active(now)) {
          curDuty = meter.dutyPct(now) ?? 0;
          curFreq = meter.frequencyHz(now);
        } else {
          const lvl = hasIn ? io.level('in') : null;
          curDuty = lvl === 1 ? 100 : 0;
          curFreq = 0;
        }
        const curTarget = round6(vMin + (curDuty / 100) * (vMax - vMin));
        if (tauMs <= 0) {
          curOutV = curTarget;
        } else {
          const dtMs = Math.max(0, (now - lastSmoothUs) / 1000);
          const est = curTarget + (outputV - curTarget) * Math.exp(-dtMs / tauMs);
          curOutV = Math.abs(est - curTarget) <= SETTLE_EPS_V ? curTarget : round6(est);
        }
      }
      const outPinLevel = hasDout ? io.level('dout') : dout;
      return {
        mode,
        outputV: powered ? curOutV : 0,
        dout: powered ? (mode === 'comparator' || hasDout ? outPinLevel : null) : null,
        triggered: powered && triggered,
        dutyPct: powered ? curDuty : 0,
        frequencyHz: powered ? curFreq : 0,
      };
    };

    const state = () => ({
      ...liveOutputs(),
      chip,
      quantity,
      activeLevel,
      saturated,
      pullup,
      voltage,
      current,
      inputV,
      thresholdV,
      hysteresisV,
      offsetV,
      sensitivity,
      gain,
      vMin,
      vMax,
      tauMs,
      transitions,
    });

    return {
      state,
      publish: publisher(CONDITIONER_OUTPUTS, liveOutputs),
      power(on) {
        powered = on;
        cancelTimers();
        if (!on) {
          meter.reset();
          lastAnalogWritten = null;
        }
        lastSmoothUs = io.nowUs();
        refresh(io.nowUs(), true);
        io.mark();
      },
      actions: {
        set(args) {
          if (args.voltage !== undefined) voltage = Number(args.voltage);
          if (args.current !== undefined) current = Number(args.current);
          if (args.thresholdV !== undefined) thresholdV = Number(args.thresholdV);
          refresh(io.nowUs(), false);
          io.mark();
        },
      },
    };
  },
};

export default analogConditioner;
