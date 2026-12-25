/**
 * [INPUT]: 依赖 ./pwm-input 的占空比输入、./shaft 的转轴与开漏测速脉冲，../define 的 int/num/oneOf/publishes/publisher。
 * [OUTPUT]: 对外提供 pwmFan（pwm-fan 设备定义：四线 PWM 风扇）。
 * [POS]: sim/devices/output 的风扇。依据 Intel《4-Wire Pulse Width Modulation (PWM) Controlled Fans Specification》Rev 1.3（September 2005）：
 *        第 9 页 2.1.3 测速输出每转两个脉冲、集电极或漏极开路，上拉在主板一侧；2.1.4 控制频率 25 kHz（21–28 kHz）、控制脚在风扇内部上拉；
 *        第 10 页 2.3.1 信号不反相，100 % 是最高转速；第 14 页 3.3 转速百分比与占空比相差 ±10 % 以内，没有控制信号时满速；
 *        第 14–17 页 3.4 低于最低占空比有三种做法，这里取 Type C（第 16 页，停转）；它允许已在转的风扇在更低占空比下继续转一段，手册没给停转点，不建模。
 *        转速按一阶响应逼近（tauMs），是近似；启动助推脉冲、负载与风压不建模。频率在 21–28 kHz 以外时转速仍按占空比给出，但计 unmodeled。
 *        activeLevel: 'low' 是经反相驱动的板子，规范里没有这种接法，只改输入极性。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { int, num, oneOf, publisher, publishes } from '../define.mjs';
import { pwmInput } from './pwm-input.mjs';
import { openDrainPulses, shaft } from './shaft.mjs';

const TICK_US = 50_000;
const MIN_HZ = 21_000;
const MAX_HZ = 28_000;

const OUTPUTS = publishes('fan', {
  running: ['boolean', 'Whether the rotor is turning.'],
  duty: ['number', 'Commanded duty cycle at the PWM input (0..1); 1 without a control signal.'],
  rpm: ['number', 'Fan speed, a first-order approximation of duty × maxRpm.', 'rpm'],
  spinningUp: ['boolean', 'Whether the speed is still changing; run longer before judging rpm or the fg pulses.'],
  fgHz: ['number', 'Tachometer pulse frequency on the fg pin.', 'Hz'],
});

export const pwmFan = {
  type: 'pwm-fan', needs: ['gpio-out'], pins: ['pwm'], optionalPins: ['fg'],
  params: {
    maxRpm: num(300, 30_000, 3000), minDutyPct: num(0, 50, 10), pulsesPerRev: int(1, 12, 2),
    tauMs: num(10, 5000, 200), activeLevel: oneOf(['high', 'low'], 'high'),
  },
  observations: [...OUTPUTS, { path: 'unmodeled', type: 'number', unit: null }],
  create(io) {
    const { maxRpm, minDutyPct, pulsesPerRev, tauMs, activeLevel } = io.params;
    const rotor = shaft(io, { marksPerRev: 2 * pulsesPerRev, onMark: openDrainPulses(io, 'fg') });
    let on = true; let unmodeled = 0; let reported = false; let ticking = false;
    const input = pwmInput(io, 'pwm', { idle: 1, maxPeriodUs: tauMs * 1000, onChange: follow });
    const duty = (us) => (activeLevel === 'high' ? input.duty(us) : 1 - input.duty(us));
    const targetRpm = (us) => (duty(us) * 100 < minDutyPct ? 0 : duty(us) * maxRpm);

    function tick() {
      if (ticking || !on || rotor.idle) return;
      ticking = true;
      io.after(TICK_US, () => { ticking = false; rotor.advance(io.nowUs()); io.mark(); tick(); });
    }
    function checkFrequency(us) {
      const frequencyHz = input.frequencyHz(us);
      if (reported || frequencyHz === 0 || (frequencyHz >= MIN_HZ && frequencyHz <= MAX_HZ)) return;
      reported = true; unmodeled++;
      io.emit('unmodeled', { reason: 'PWM frequency outside the 21..28 kHz of the 4-wire fan specification', frequencyHz });
    }
    function follow(us) {
      if (!on) return;
      checkFrequency(us);
      rotor.drive(targetRpm(us), tauMs, us);
      io.mark();
      tick();
    }
    const state = () => {
      const us = io.nowUs();
      rotor.advance(us);
      const { rpm } = rotor;
      return {
        running: rpm >= 1, duty: on ? duty(us) : 0, rpm: +rpm.toFixed(1),
        spinningUp: on && Math.abs(rpm - targetRpm(us)) > maxRpm * 0.02, fgHz: +((rpm / 60) * pulsesPerRev).toFixed(2), unmodeled,
      };
    };
    io.wirePull('pwm', 1);
    follow(io.nowUs());
    return {
      state,
      publish: publisher(OUTPUTS, state),
      power(powered) {
        on = powered;
        io.wirePull('pwm', on ? 1 : null);
        if (on) { reported = false; follow(io.nowUs()); return; }
        rotor.stop(io.nowUs());
        input.reset(); ticking = false;
        io.mark();
      },
    };
  },
};
