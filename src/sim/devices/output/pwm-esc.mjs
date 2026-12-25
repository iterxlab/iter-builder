/**
 * [INPUT]: 依赖 ../../world/frame 的 EdgeMeter，../define 的 flag/int/num/publishes/publisher。
 * [OUTPUT]: 对外提供 pwmEsc（pwm-esc 设备定义：航模脉宽信号控制的无刷电调）。
 * [POS]: sim/devices/output 的电调。依据《BLHeli_S manual SiLabs》Rev 16.x：
 *        第 4 页——双向模式中位为零油门，以上正转、以下反转；油门端点在普通 1000–2000 µs 信号下设定；
 *        第 6 页——上电后检测到油门信号、油门为零才解锁；解锁过程中给满油门进入行程校准；最大与最小脉宽相差须大于 140 µs（双向 70 µs）；
 *        同页列出的 Oneshot125（普通脉宽的 1/8）、Oneshot42（再除以 3）、Multishot（5–25 µs）与 DShot 不建模，行程校准也不建模：用到时计 unmodeled 并说明，不解锁。
 *        手册没有给值、这里标为未核实的：解锁要保持多久（armingMs 默认 100）、零油门死区（deadbandUs 默认 30，两种模式都用）、信号丢失后停转并要重新解锁。
 *        rpm = 油门 × maxRpm，是估算；启动、刹车、电压与负载不建模。
 *        dir：手册没有方向脚，公开资料里也没找到它的电平含义，所以只接线、不改变转向，由 state.unverified 说明；脚上有变化时计一次 unmodeled。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { EdgeMeter } from '../../world/frame.mjs';
import { flag, int, num, publisher, publishes } from '../define.mjs';

/* Oneshot125 满油门 2000 / 8 */
const FAST_PULSE_US = 250;

const OUTPUTS = publishes('pwm-esc', {
  armed: ['boolean', 'Whether the ESC has completed its low/neutral throttle arming sequence.'],
  pulseUs: ['number', 'Last measured high-pulse duration on the throttle signal pin; 0 without a signal.', 'µs'],
  throttle: ['number', 'Normalized throttle output (0..1 unidirectional, -1..1 bidirectional).'],
  direction: ['string', 'Commanded rotation direction: stopped, forward, or reverse.'],
  rpm: ['number', 'Estimated rotor speed, throttle × maxRpm; negative in reverse.', 'rpm'],
});

const DIR_NOTE = 'dir: no public document describes a direction pin on a servo-pulse ESC; its level does not change the rotation';

function rangeProblem({ minUs, maxUs, neutralUs, deadbandUs, bidirectional }) {
  const span = bidirectional ? 70 : 140;
  if (maxUs - minUs <= span) return `maxUs - minUs must exceed ${span} µs, got ${maxUs - minUs}`;
  if (!bidirectional) return minUs + deadbandUs < maxUs ? null : `deadbandUs (${deadbandUs}) covers the whole throttle range`;
  return minUs < neutralUs - deadbandUs && neutralUs + deadbandUs < maxUs ? null
    : `neutralUs ± deadbandUs (${neutralUs - deadbandUs}..${neutralUs + deadbandUs}) must lie inside minUs..maxUs (${minUs}..${maxUs})`;
}

/* 脉宽 → 油门：零点两侧各自线性，死区内为 0 */
function throttleOf(pulse, { minUs, maxUs, neutralUs, deadbandUs, bidirectional }) {
  const zero = bidirectional ? neutralUs : minUs;
  const offset = pulse - zero;
  if (offset <= deadbandUs && (!bidirectional || offset >= -deadbandUs)) return 0;
  const span = offset > 0 ? maxUs - zero : zero - minUs;
  return +Math.max(-1, Math.min(1, offset / span)).toFixed(3);
}

export const pwmEsc = {
  type: 'pwm-esc', needs: ['gpio-out', 'pulses'], pins: ['signal'], optionalPins: ['dir'],
  params: {
    minUs: int(500, 1500, 1000), maxUs: int(1500, 2500, 2000), neutralUs: int(1000, 2000, 1500), deadbandUs: int(0, 200, 30),
    bidirectional: flag(false), requireArming: flag(true), armingMs: int(0, 5000, 100), maxRpm: num(100, 100_000, 10_000),
  },
  checkParams: rangeProblem,
  observations: [...OUTPUTS, { path: 'unmodeled', type: 'number', unit: null }, { path: 'unverified', type: 'mixed', unit: null }],
  create(io) {
    const { maxUs, deadbandUs, bidirectional, requireArming, armingMs, maxRpm } = io.params;
    const meter = new EdgeMeter();
    const reported = new Set();
    let armed = false; let zeroSince = null; let watching = false; let unmodeled = 0;

    const pulse = (us) => (meter.active(us) && meter.highUs !== null ? meter.highUs : null);
    const report = (reason, data = {}) => {
      if (reported.has(reason)) return;
      reported.add(reason); unmodeled++;
      io.emit('unmodeled', { reason, ...data });
    };
    const disarm = () => { armed = false; zeroSince = null; };
    /* 一个脉冲量完：还没解锁就看它是不是零油门、保持够久没有 */
    const arm = (width, us) => {
      if (!requireArming) { armed = true; return; }
      if (throttleOf(width, io.params) !== 0) {
        zeroSince = null;
        if (!bidirectional && width >= maxUs - deadbandUs) report('full throttle while arming starts throttle calibration, which is not modeled');
        return;
      }
      zeroSince ??= us;
      armed = us - zeroSince >= armingMs * 1000;
    };
    const watch = () => {
      if (watching || !meter.active(io.nowUs())) return;
      watching = true;
      io.at(meter.expiresUs, () => {
        watching = false;
        if (meter.active(io.nowUs())) { watch(); return; }
        disarm();
        io.mark();
      });
    };
    io.onPin('signal', (level, us) => {
      meter.edge(level ?? 0, us);
      watch();
      const width = pulse(us);
      if (level === 1 || width === null) return;
      if (width <= FAST_PULSE_US) {
        disarm();
        report('pulses of 250 µs or less: Oneshot125, Oneshot42, Multishot and DShot are not modeled, only 1000..2000 µs servo pulses', { pulseUs: +width.toFixed(2) });
      } else if (!armed) arm(width, us);
      io.mark();
    });
    if (io.has('dir')) io.onPin('dir', () => { report(DIR_NOTE); io.mark(); });

    const state = () => {
      const width = pulse(io.nowUs());
      const throttle = armed && width !== null ? throttleOf(width, io.params) : 0;
      return {
        armed, pulseUs: +(width ?? 0).toFixed(1), throttle, direction: throttle > 0 ? 'forward' : throttle < 0 ? 'reverse' : 'stopped',
        rpm: +(throttle * maxRpm).toFixed(1), unmodeled, unverified: io.has('dir') ? DIR_NOTE : null,
      };
    };
    return {
      state,
      publish: publisher(OUTPUTS, state),
      power(on) {
        if (on) return;
        disarm(); meter.reset(); reported.clear(); watching = false;
        io.mark();
      },
    };
  },
};
