/**
 * [INPUT]: 依赖 ../define 的 chipsByParam、input、num、observe、oneOf、publisher、publishes；协议依据公开数据手册：
 *          HLW Technology《HLW8012 Single Phase Energy Metering IC》Rev. 1.2 §§2–4（Vref=2.43 V, fosc=3.579545 MHz,
 *          f_CF = (V1 * V2 * 48 / Vref^2) * (fosc / 128), f_CF1(SEL=1) = (V2 * 2 / Vref) * (fosc / 512), f_CF1(SEL=0) = (V1 * 24 / Vref) * (fosc / 512)）
 *          与上海贝岭《BL0937 单相电能计量芯片》Rev. 1.02 §§2, 5（Vref=1.218 V, fosc=2.0 MHz,
 *          f_CF = 1721506 * V_I * V_V / Vref^2, f_CFU(SEL=1) = 15397 * V_V / Vref, f_CFI(SEL=0) = 94638 * V_I / Vref）。
 * [OUTPUT]: 对外提供 hlw8012（HLW8012 / BL0937 交流脉冲频率功率计量芯片）设备定义。
 * [POS]: sim/devices/input 的交流电量脉冲频率输出传感器；chip 枚举通过 chipsBy 导出 HLW8012 与 BL0937：
 *        - cf 脚持续输出与 activePower 严格线性对应的 50% 占空比方波（0 W 时保持低电平）；
 *        - cf1 脚由 sel 引脚实时多路选择：SEL=高电平输出与 voltage 严格线性对应的频率，SEL=低电平输出与 current 严格线性对应的频率（0 时保持低电平）；
 *        - 边沿按 t0 + k * halfUs 绝对时间网格排期，无步长漂移，物理量 set 阶跃时平滑重定时而不产生截短毛刺；
 *        - 外部采样电阻网络（currentResistor / voltageUpstream / voltageDownstream）可配置，缺省取常见 1 mΩ + 2.35 MΩ / 1 kΩ；
 *        - 导出 cf1Mode、cfHz、cf1Hz、voltage、current、activePower 发布遥测（遵循 SET_ENVELOPE 命名，有功功率用 activePower）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { chipsByParam, input, num, observe, oneOf, publisher, publishes } from '../define.mjs';

const CHIPS = {
  hlw8012: {
    chips: ['HLW8012'],
    vref: 2.43,
    fosc: 3_579_545,
    kPower: (48 * 3_579_545) / (128 * 2.43 * 2.43),
    kVoltage: (2 * 3_579_545) / (512 * 2.43),
    kCurrent: (24 * 3_579_545) / (512 * 2.43),
  },
  bl0937: {
    chips: ['BL0937'],
    vref: 1.218,
    fosc: 2_000_000,
    kPower: 1_721_506 / (1.218 * 1.218),
    kVoltage: 15_397 / 1.218,
    kCurrent: 94_638 / 1.218,
  },
};

const SET_PARAMS = {
  voltage: input(num(0, 600, 220), 'V', 'RMS AC mains voltage applied across the voltage divider network.'),
  current: input(num(0, 200, 0), 'A', 'RMS AC load current flowing through the current-sense shunt resistor.'),
  activePower: input(num(0, 50_000, 0), 'W', 'Active AC load power driving the CF output pulse frequency.'),
};

const OUTPUTS = publishes('meter', {
  cf1Mode: ['string', 'Measurement selected onto CF1 by the SEL pin: "voltage" (SEL high) or "current" (SEL low).'],
  cfHz: ['number', 'Pulse frequency currently driven onto the active-power CF output pin.', 'Hz'],
  cf1Hz: ['number', 'Pulse frequency currently driven onto the multiplexed CF1 output pin.', 'Hz'],
  voltage: ['number', 'Configured RMS AC voltage input on the metering chip.', 'V'],
  current: ['number', 'Configured RMS AC current input on the metering chip.', 'A'],
  activePower: ['number', 'Configured active power input driving the CF pulse output.', 'W'],
});

const roundHz = (hz) => (hz > 0 ? +hz.toFixed(6) : 0);

function createSquareWave(io, pin) {
  let hz = 0;
  let roundedHz = 0;
  let half = 0;
  let t0 = 0;
  let k = 0;
  let level = 0;
  let edges = 0;
  let timer = null;
  let driven;

  const drive = (v) => {
    if (v !== driven) {
      driven = v;
      io.drive(pin, v);
    }
  };
  const cancelTimer = () => { timer?.(); timer = null; };

  const toggle = () => {
    k++;
    edges++;
    level ^= 1;
    drive(level);
    timer = io.after(Math.max(0, t0 + (k + 1) * half - io.nowUs()), toggle);
  };

  const stop = () => {
    cancelTimer();
    hz = 0;
    roundedHz = 0;
    half = 0;
    level = 0;
    drive(0);
  };

  const start = (nextHz) => {
    cancelTimer();
    if (!(nextHz > 0)) { stop(); return; }
    hz = nextHz;
    roundedHz = roundHz(nextHz);
    half = 500_000 / nextHz;
    t0 = io.nowUs();
    k = 0;
    level = 1;
    edges++;
    drive(1);
    timer = io.after(half, toggle);
  };

  const update = (nextHz, restart = false) => {
    if (!(nextHz > 0)) { stop(); return; }
    if (restart || !(hz > 0)) { start(nextHz); return; }
    if (nextHz === hz) return;
    /* 保留当前半周期已走比例，避免物理量变化时产生毛刺窄脉冲 */
    const now = io.nowUs();
    const done = Math.min(1, Math.max(0, (now - (t0 + k * half)) / half));
    hz = nextHz;
    roundedHz = roundHz(nextHz);
    half = 500_000 / nextHz;
    const due = now + (1 - done) * half;
    t0 = due - (k + 1) * half;
    cancelTimer();
    timer = io.after(Math.max(0, due - now), toggle);
  };

  const powerOff = () => {
    cancelTimer();
    hz = 0;
    roundedHz = 0;
    half = 0;
    level = 0;
    driven = null;
  };

  return {
    update,
    powerOff,
    hz: () => roundedHz,
    edges: () => edges,
  };
}

export const hlw8012 = {
  type: 'hlw8012',
  ...chipsByParam('chip', CHIPS),
  needs: ['gpio-out', 'gpio-in', 'edges'],
  pins: ['cf', 'cf1', 'sel'],
  actions: ['set'],
  params: {
    chip: oneOf(Object.keys(CHIPS), 'hlw8012'),
    ...SET_PARAMS,
    currentResistor: num(1e-4, 1.0, 0.001),
    voltageUpstream: num(1e4, 1e7, 2_350_000),
    voltageDownstream: num(100, 1e5, 1000),
  },
  setParams: SET_PARAMS,
  observations: [
    ...OUTPUTS,
    ...observe({
      string: 'chip',
      number: 'currentResistor voltageUpstream voltageDownstream cfEdges cf1Edges',
    }, { currentResistor: 'Ω', voltageUpstream: 'Ω', voltageDownstream: 'Ω' }),
  ],
  create(io) {
    const chipKey = io.params.chip;
    const spec = CHIPS[chipKey];
    const { currentResistor, voltageUpstream, voltageDownstream } = io.params;
    const divider = voltageDownstream / (voltageUpstream + voltageDownstream);
    const q = {
      voltage: io.params.voltage,
      current: io.params.current,
      activePower: io.params.activePower,
    };

    const cfWave = createSquareWave(io, 'cf');
    const cf1Wave = createSquareWave(io, 'cf1');

    const cf1Mode = () => (io.level('sel') === 1 ? 'voltage' : 'current');
    const calcCfHz = () => q.activePower * currentResistor * divider * spec.kPower;
    const calcCf1Hz = () => (cf1Mode() === 'voltage'
      ? q.voltage * divider * spec.kVoltage
      : q.current * currentResistor * spec.kCurrent);

    const syncWaves = (restartCf1 = false) => {
      cfWave.update(calcCfHz(), false);
      cf1Wave.update(calcCf1Hz(), restartCf1);
      io.mark();
    };

    let lastMode = cf1Mode();
    io.onPin('sel', () => {
      const next = cf1Mode();
      if (next !== lastMode) {
        lastMode = next;
        cf1Wave.update(calcCf1Hz(), true);
        io.mark();
      }
    });

    syncWaves(true);

    const pubState = () => ({
      cf1Mode: cf1Mode(),
      cfHz: cfWave.hz(),
      cf1Hz: cf1Wave.hz(),
      voltage: q.voltage,
      current: q.current,
      activePower: q.activePower,
    });
    const state = () => ({
      ...pubState(),
      chip: chipKey,
      currentResistor,
      voltageUpstream,
      voltageDownstream,
      cfEdges: cfWave.edges(),
      cf1Edges: cf1Wave.edges(),
    });

    return {
      state,
      publish: publisher(OUTPUTS, pubState),
      power(on) {
        if (!on) {
          cfWave.powerOff();
          cf1Wave.powerOff();
          io.mark();
          return;
        }
        lastMode = cf1Mode();
        syncWaves(true);
      },
      actions: {
        set(args) {
          let changed = false;
          for (const key of ['voltage', 'current', 'activePower']) {
            if (args[key] !== undefined) {
              q[key] = args[key];
              changed = true;
            }
          }
          if (changed) syncWaves(false);
        },
      },
    };
  },
};

export default hlw8012;
