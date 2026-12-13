/**
 * [INPUT]: 虚拟音源的电平与时间戳、同版端口的参考线或第二路音源、可选的外部使能。
 * [OUTPUT]: audioLine 按完整 20 ms 窗口发布去直流后的归一化有效值与活动状态。
 * [POS]: 音频线路的信号域行为。没有扬声器时不发声，不推断功率、滤波、偏置或芯片内部 SD。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { EXIT, fail } from '../../../core/errors.mjs';
import { oneOf, publisher, publishes } from '../define.mjs';

const FRAME_US = 20_000;
const OUTPUTS = publishes('audio-line', {
  defined: ['boolean', 'All required line inputs and external logic controls have a defined drive.'],
  passing: ['boolean', 'The modeled external signal path is open. This does not verify internal amplifier enable or output power.'],
  signalRms: ['number', 'DC-removed RMS of the normalized signal over the last complete 20 ms window. No voltage gain or load is assumed.'],
  active: ['boolean', 'An AC signal traversed the modeled input path during the last complete window.'],
});

export const audioLine = {
  type: 'audio-line',
  needs: ['pulses'],
  pins: ['pin'],
  optionalPins: ['second', 'enable'],
  params: {
    mode: oneOf(['single', 'difference', 'mix'], 'single'),
    gate: oneOf(['always', 'blocked', 'high', 'low'], 'always'),
  },
  observations: OUTPUTS,
  create(io) {
    const { mode, gate } = io.params;
    const control = gate === 'high' || gate === 'low';
    const inputs = Object.values(io.pins);
    if (io.has('second') !== (mode !== 'single') || io.has('enable') !== control || new Set(inputs).size !== inputs.length) {
      throw fail('SIM_CIRCUIT_INVALID', 'audio-line requires one distinct wire per configured input and gate', {
        exit: EXIT.USAGE, fix: 'Use second for difference or mix only and enable for a high or low gate only.',
      });
    }

    // ---- 边沿之间保持分段常值。直流与两根差分线的相同信号都应抵消。 ----
    let power = true, defined = false, passing = false;
    let from = io.nowUs(), start = from, level = 0, area = 0, energy = 0, rms = 0;
    let cancel = null;
    const add = (until) => {
      const dt = until - from;
      area += level * dt;
      energy += level * level * dt;
      from = until;
    };
    const advance = (us) => {
      if (us < from) return;
      const end = start + FRAME_US;
      if (us >= end) {
        add(end);
        const elapsed = Math.floor((us - start) / FRAME_US);
        // 跨过多个窗口，最后一个完整窗口的信号必为常值。
        rms = elapsed > 1 ? 0 : Math.sqrt(Math.max(0, energy / FRAME_US - (area / FRAME_US) ** 2));
        area = energy = 0;
        start += elapsed * FRAME_US;
        from = start;
      }
      add(us);
    };
    // ---- 静止时不让定时器无限保活。最后一帧交流信号后再更新一次静音。 ----
    function arm() {
      if (cancel || !passing) return;
      const due = start + FRAME_US;
      cancel = io.at(due, () => {
        cancel = null;
        advance(due);
        io.mark();
        if (rms > 0) arm();
      });
    }
    const update = (us) => {
      advance(us);
      const a = io.level('pin');
      const b = mode === 'single' ? 0 : io.level('second');
      const gateLevel = control ? io.level('enable') : 0;
      const wasPassing = passing;
      defined = power && a != null && b != null && gateLevel != null;
      passing = defined && (control ? gateLevel === (gate === 'high' ? 1 : 0) : gate === 'always');
      if (!passing || !wasPassing) {
        cancel?.();
        cancel = null;
        level = area = energy = rms = 0;
        start = from = us;
      }
      if (passing) {
        level = mode === 'mix' ? (a + b) / 2 : a - b;
        arm();
      }
      if (passing !== wasPassing || !passing) io.mark();
    };
    const state = () => {
      advance(io.nowUs());
      return { defined, passing, signalRms: rms, active: rms > 0 };
    };
    for (const key of Object.keys(io.pins)) io.onPin(key, (_, us) => update(us));
    update(io.nowUs());
    return {
      state,
      publish: publisher(OUTPUTS, state),
      power(on) { power = on; update(io.nowUs()); },
    };
  },
};
