/**
 * [INPUT]: 依赖 ../../world/frame 的 EdgeMeter，../define 的 num/publishes/publisher。
 * [OUTPUT]: 对外提供 linearActuator（linear-actuator 设备定义：带丝杠的直流推杆）。
 * [POS]: sim/devices/output 的推杆。依据 Actuonix《Miniature Linear Motion Series · P16》数据手册（Copyright 2016）：
 *        第 1 页规格表——速度是空载值，断电保持位置；第 2 页 Option P——电机两脚正接伸出、反接缩回，滑动端电压随位置在两参考端之间线性变化；
 *        第 2 页 Option S——限位开关在行程末端切断电机电源，反向仍可退回。手册里 S 款没有电位器、P 款没有限位开关，这里两样都给，pot 不接就是 S 款。
 *        S 款在末端 0.5 mm 以内切断，这里算在行程端点。速度恒为空载速度，负载、加减速与电位器的 2 % 线性误差不建模。
 *        m1/m2 接 h-bridge 输出脚的虚拟网，或直接接 MCU 脚；两端电平不同才动，PWM 按占空比平均。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { EdgeMeter } from '../../world/frame.mjs';
import { num, publisher, publishes } from '../define.mjs';

const TICK_US = 10_000;

const OUTPUTS = publishes('linear-actuator', {
  direction: ['string', 'Current motion: extending, retracting, or stopped.'],
  positionMm: ['number', 'Rod extension from fully retracted (0) to strokeMm.', 'mm'],
  positionPct: ['number', 'Rod extension as a share of the stroke.', '%'],
  speedMmPerS: ['number', 'Signed speed, positive while extending; the average over a PWM period.', 'mm/s'],
  atMinLimit: ['boolean', 'Whether the retracted end-of-stroke switch is engaged.'],
  atMaxLimit: ['boolean', 'Whether the extended end-of-stroke switch is engaged.'],
});

export const linearActuator = {
  type: 'linear-actuator', needs: ['gpio-out'], pins: ['m1', 'm2'], optionalPins: ['pot'],
  params: { strokeMm: num(5, 2000, 100), speedMmPerS: num(0.5, 500, 20), initialMm: num(0, 2000, 0), potVref: num(1, 5, 5) },
  checkParams: ({ strokeMm, initialMm }) => (initialMm > strokeMm ? `initialMm (${initialMm}) is beyond strokeMm (${strokeMm})` : null),
  observations: OUTPUTS,
  create(io) {
    const { strokeMm, speedMmPerS, initialMm, potVref } = io.params;
    const meter = new EdgeMeter();
    let on = true; let position = initialMm; let at = io.nowUs(); let sign = 0; let lastSign = 0; let ticking = false;

    const drive = () => {
      const a = io.level('m1'); const b = io.level('m2');
      return a === null || b === null ? 0 : a - b;
    };
    const advance = (us) => {
      if (us <= at) return;
      if (on && sign !== 0) position = Math.min(strokeMm, Math.max(0, position + (sign * speedMmPerS * (us - at)) / 1e6));
      at = us;
    };
    const showPot = () => { if (io.has('pot')) io.analog('pot', on ? (position / strokeMm) * potVref : 0); };
    function tick() {
      if (ticking || !on || sign === 0) return;
      ticking = true;
      io.after(TICK_US, () => { ticking = false; advance(io.nowUs()); showPot(); io.mark(); tick(); });
    }
    const follow = (us) => {
      advance(us);
      const was = sign;
      sign = drive();
      if (sign !== 0) lastSign = sign;
      if ((sign !== 0) !== (was !== 0)) meter.edge(sign === 0 ? 0 : 1, us);
      if (sign === 0) showPot();
      io.mark();
      tick();
    };
    io.onPin('m1', (_, us) => follow(us));
    io.onPin('m2', (_, us) => follow(us));
    follow(io.nowUs());

    /* 到了端点还往外推时，限位开关已经断开电机 */
    const speed = (us) => {
      if (!on) return 0;
      const pwm = meter.active(us);
      const direction = pwm ? lastSign : sign;
      if (direction > 0 ? position >= strokeMm : position <= 0) return 0;
      return direction * speedMmPerS * (pwm ? meter.dutyPct(us) / 100 : 1);
    };
    const state = () => {
      const us = io.nowUs();
      advance(us);
      const v = speed(us) || 0;
      return {
        direction: v > 0 ? 'extending' : v < 0 ? 'retracting' : 'stopped',
        positionMm: +position.toFixed(3), positionPct: +((position / strokeMm) * 100).toFixed(2), speedMmPerS: +v.toFixed(2),
        atMinLimit: position <= 0, atMaxLimit: position >= strokeMm,
      };
    };
    return {
      state,
      publish: publisher(OUTPUTS, state),
      power(powered) {
        const us = io.nowUs();
        advance(us);
        on = powered; ticking = false; sign = 0;
        meter.reset();
        if (on) follow(us);
        showPot();
        io.mark();
      },
    };
  },
};
