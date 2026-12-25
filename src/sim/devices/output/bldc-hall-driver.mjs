/**
 * [INPUT]: 依赖 core/errors 的 fail/EXIT，./pwm-input 的占空比输入、./shaft 的转轴与开漏测速脉冲，../define 的参数与发布工具。
 * [OUTPUT]: 对外提供 bldcHallDriver（bldc-hall-driver 设备定义）：自带换相的无刷调速驱动，外部只给速度、方向和使能。
 * [POS]: sim/devices/output 的整机无刷驱动。类型名是历史接口名，两颗芯片取转子位置的方式不同：
 *        jy01——有霍尔。JY01 V3.5（上海居逸，JY01_V3.5_20171020）第 4 页引脚表、第 12 页（霍尔模式下 1 脚是使能，高 = 正常驱动，低 = 无输出）、第 3 页（线性调速）；
 *               外部接法依据同厂驱动板《JYQD-V7.3E2》说明第 2 页：Z/F 接 5 V 或悬空 = 正转、接地 = 反转；VR 用 PWM 调速时 1–20 kHz、占空比 0–100 %、输入电阻 20 kΩ；EL 悬空 = 允许、接地 = 禁止。
 *               测速输出 M 每转几个脉冲，两份资料都没写：不驱动 fg，由 state.unverified 说明。JY01A 没有找到资料，不收。
 *        drv11873——无霍尔（靠反电动势）。TI SLWS237A（November 2014）第 3 页引脚表（FR 高 = 反转，低或悬空 = 正转）、第 6 页（PWM 7–100 kHz）、
 *               第 10 页：转速与占空比近似线性，PWMIN 内部上拉（悬空 = 满速），FG 开漏、RPM = FG × 60 / 极对数，FR 上电时锁存、PWMIN 拉低 300 µs（FS 高）或 600 µs（FS 低）后随 PWM 上升沿重读；
 *               FS 没有接口，这里按 600 µs。芯片没有使能脚。cw 是某些成品板上的焊盘，没有公开资料：接了不起作用并说明。
 *        转速 = 占空比 × maxRpm，立即到位；启动过程、堵转保护、限流和 VCC 调速不建模。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { EXIT, fail } from '../../../core/errors.mjs';
import { chipsByParam, inputs, int, num, oneOf, orModel, publisher, publishes } from '../define.mjs';
import { pwmInput } from './pwm-input.mjs';
import { openDrainPulses, shaft } from './shaft.mjs';

/* 更慢的周期信号当作开和关 */
const MAX_PERIOD_US = 100_000;

/* idle：速度脚悬空时的电平；reverseLevel：方向脚取哪个电平是反转；relatchUs：方向锁存，速度脚拉低这么久才重读，null 是随时跟随 */
const CHIPS = {
  jy01: {
    chips: ['JY01'], pins: ['pwm', 'dir', 'en', 'fg'], idle: 0, reverseLevel: 0, relatchUs: null, kHz: [1, 20], dutyPct: 0, fg: false,
    unverified: { fg: 'fg: the JY01 documents do not give the speed pulses per revolution; the pin is not driven' },
  },
  drv11873: {
    chips: ['DRV11873'], pins: ['pwm', 'dir', 'fg', 'cw'], idle: 1, reverseLevel: 1, relatchUs: 600, kHz: [7, 100], dutyPct: 100, fg: true,
    unverified: { cw: 'cw: not a DRV11873 pin and no public document describes the pad; its level does not change the rotation' },
  },
};

const OUTPUTS = publishes('bldc-hall-driver', {
  enabled: ['boolean', 'Whether the driver output is enabled (powered, and the enable pin allows operation).'],
  duty: ['number', 'Effective speed command (0..1) from the PWM pin, or dutyPct when that pin is not wired.'],
  direction: ['string', 'Commanded rotation direction: stopped, forward, or reverse.'],
  rpm: ['number', 'Estimated rotor speed, duty × maxRpm; negative in reverse.', 'rpm'],
  fgHz: ['number', 'Speed-feedback pulse frequency on the fg pin; null where the pulses per revolution are undocumented.', 'Hz'],
});

const params = {
  chip: oneOf(Object.keys(CHIPS), 'jy01'), maxRpm: num(100, 50_000, 3000), polePairs: int(1, 24, 4),
  dutyPct: orModel(num(0, 100), 'speed command without a PWM wire: jy01 0, drv11873 100 (PWMIN is pulled up inside)'),
};

export const bldcHallDriver = {
  type: 'bldc-hall-driver', ...chipsByParam('chip', CHIPS), needs: ['gpio-out'],
  pins: [], optionalPins: ['pwm', 'dir', 'en', 'fg', 'cw'], params,
  actions: ['set'],
  setParams: inputs({ dutyPct: num(0, 100, 0) }, { dutyPct: ['%', 'Speed command (0..100 %) of the onboard potentiometer; used when the PWM pin is not wired.'] }),
  observations: [...OUTPUTS, { path: 'unmodeled', type: 'number', unit: null }, { path: 'unverified', type: 'mixed', unit: null }],
  create(io) {
    const { maxRpm, polePairs } = io.params;
    const chip = CHIPS[io.params.chip];
    const foreign = bldcHallDriver.optionalPins.filter((pin) => io.has(pin) && !chip.pins.includes(pin));
    if (foreign.length) {
      throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}": ${chip.chips[0]} has no ${foreign.join(', ')} pin`, { exit: EXIT.USAGE, fix: `pins of ${chip.chips[0]}: ${chip.pins.join(', ')}` });
    }
    const unverified = Object.entries(chip.unverified).filter(([pin]) => io.has(pin)).map(([, note]) => note).join('; ') || null;
    const rotor = shaft(io, chip.fg && io.has('fg') ? { marksPerRev: 2 * polePairs, onMark: openDrainPulses(io, 'fg') } : {});
    const reported = new Set();
    let on = true; let unmodeled = 0; let reverse = false; let lowSince = null;
    let manual = (io.params.dutyPct ?? chip.dutyPct) / 100;
    const input = io.has('pwm') ? pwmInput(io, 'pwm', { idle: chip.idle, maxPeriodUs: MAX_PERIOD_US, onChange: follow }) : null;

    const report = (reason, data = {}) => {
      if (reported.has(reason)) return;
      reported.add(reason); unmodeled++;
      io.emit('unmodeled', { reason, ...data });
    };
    const checkFrequency = (us) => {
      const frequencyHz = input?.frequencyHz(us) ?? 0;
      const [low, high] = chip.kHz;
      if (frequencyHz === 0 || (frequencyHz >= low * 1000 && frequencyHz <= high * 1000)) return;
      report(`PWM frequency outside the documented ${low}..${high} kHz of ${chip.chips[0]}`, { frequencyHz });
    };
    const readDirection = () => { reverse = io.has('dir') && io.level('dir') === chip.reverseLevel; };
    /* 随时跟随的芯片每次都读；锁存的芯片只在速度指令拉低够久后重新变高时读 */
    const steer = (us) => {
      const low = input ? input.level() === 0 : manual === 0;
      if (chip.relatchUs === null || (!low && lowSince !== null && us - lowSince >= chip.relatchUs)) readDirection();
      lowSince = low ? lowSince ?? us : null;
    };
    const enabled = () => on && (!io.has('en') || io.level('en') !== 0);
    const duty = (us) => (input ? input.duty(us) : manual);
    const speed = (us) => (enabled() ? (reverse ? -1 : 1) * duty(us) * maxRpm : 0);
    function follow(us) {
      if (!on) return;
      steer(us);
      checkFrequency(us);
      rotor.drive(speed(us), 0, us);
      io.mark();
    }
    if (io.has('dir')) io.onPin('dir', (_, us) => follow(us));
    if (io.has('en')) io.onPin('en', (_, us) => follow(us));
    if (io.has('cw')) io.onPin('cw', () => { report(chip.unverified.cw); io.mark(); });
    readDirection();
    follow(io.nowUs());

    const state = () => {
      const us = io.nowUs();
      const rpm = speed(us) || 0;
      return {
        enabled: enabled(), duty: on ? duty(us) : 0, direction: rpm > 0 ? 'forward' : rpm < 0 ? 'reverse' : 'stopped', rpm: +rpm.toFixed(1),
        fgHz: chip.fg ? +((Math.abs(rpm) / 60) * polePairs).toFixed(2) : null, unmodeled, unverified,
      };
    };
    return {
      state,
      publish: publisher(OUTPUTS, state),
      actions: {
        set({ dutyPct }) {
          if (dutyPct === undefined) return;
          manual = dutyPct / 100;
          follow(io.nowUs());
        },
      },
      power(powered) {
        on = powered;
        lowSince = null;
        if (on) { readDirection(); follow(io.nowUs()); return; }
        rotor.stop(io.nowUs());
        input?.reset(); reported.clear();
        io.mark();
      },
    };
  },
};
