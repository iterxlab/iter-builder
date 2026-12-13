/**
 * [INPUT]: 板载调速给定或互斥方向指令，复用设备世界虚拟网和定时器。
 * [OUTPUT]: manualDcDriver、manualDcReverser 向直流负载发送差分驱动脉冲，提供单通道给定值。
 * [POS]: 手动驱动的理想化控制级。转速、惯性、圈数由独立 dc-motor 计算。未模拟开关管和真实车轮。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { inputs, int, num, observe } from '../define.mjs';

// 1 ms 是机械一阶模型的数值积分载波。它不是器件频率，不对外报告频率测量值。
// 高电平区给负载一个单位差分，低区为零差分；撤销给定按无驱动滑行近似，不推断真实刹车策略。
const PERIOD_US = 1000;

function manual(type, field, spec, unit, meaning) {
  const params = { [field]: spec };
  const reversing = field === 'command';
  return {
    type, pins: [], optionalPins: ['out1', 'out2'], needs: ['gpio-out'], params,
    actions: ['set'], setParams: inputs(params, { [field]: [unit, meaning, { required: true }] }),
    observations: observe({ object: 'a', number: 'a.dutyPct', string: 'a.direction' }, { 'a.dutyPct': '%' }),
    create(io) {
      const connected = io.has('out1');
      if (connected !== io.has('out2')) {
        throw fail('SIM_CIRCUIT_INVALID', 'manual DC driver requires both outputs or neither', { exit: EXIT.USAGE });
      }
      let powered = true;
      let requested = io.params[field];
      let cancel;
      let published;
      const duty = () => reversing ? Math.abs(requested) * 100 : requested;
      const interval = (high) => {
        const us = io.nowUs();
        io.drive('out1', Number(high && requested > 0), us);
        io.drive('out2', Number(high && requested < 0), us);
        if (duty() < 100) {
          const width = PERIOD_US * duty() / 100;
          cancel = io.after(high ? width : PERIOD_US - width, () => interval(!high));
        }
      };
      function apply(value) {
        cancel?.();
        cancel = undefined;
        requested = powered ? value : 0;
        if (connected) {
          if (requested !== 0) interval(true);
          else {
            io.drive('out1', null);
            io.drive('out2', null);
          }
        }
        io.mark();
      }
      const state = () => ({
        a: { direction: requested > 0 ? 'forward' : requested < 0 ? 'reverse' : 'coast', dutyPct: duty() },
      });
      apply(requested);
      return {
        state,
        publish() {
          if (published === requested) return null;
          published = requested;
          return { kind: 'motor', data: state() };
        },
        power(on) { powered = on; apply(0); },
        actions: { set: (args) => apply(args[field]) },
      };
    },
  };
}

export const manualDcDriver = manual('manual-dc-driver', 'dutyPct', num(0, 100, 0), '%',
  'Manual one-way speed command. Equivalent duty for motor dynamics, not calibrated RPM or a measured PWM waveform.');
export const manualDcReverser = manual('manual-dc-reverser', 'command', int(-1, 1, 0), null,
  'Direction command: +1 forward, -1 reverse, 0 no drive. No assumption about button latching or simultaneous presses.');
