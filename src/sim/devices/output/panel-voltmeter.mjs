/**
 * [INPUT]: 已核接地的理想直流源电压或虚拟主控的输出针和逻辑参考满幅。零配置不产生读数。
 * [OUTPUT]: 发布测量电压、读数是否定义和有明确量程时的超界信号。
 * [POS]: 两线或三线直流表的瞬时读数。无内部自供、电流、低通、采样精度或显示舍入模拟。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { num, publisher, publishes } from '../define.mjs';

const outputs = publishes('panel-voltmeter', {
  defined: ['boolean', 'A powered meter has one known source and a valid reading.'],
  volts: ['number', 'Ideal terminal voltage, null if floating, out of range or unpowered.', 'V'],
  outOfRange: ['boolean', 'The specified measurement limits exclude the present DC input.'],
});
export const panelVoltmeter = {
  type: 'panel-voltmeter',
  needs: ['gpio-out'],
  pins: [],
  optionalPins: ['sense'],
  params: {
    railVolts: num(0, 150, 0),
    highVolts: num(0, 6, 0),
    minV: num(0, 150, 0),
    maxV: num(0, 150, 0),
  },
  observations: outputs,
  create(io) {
    const { railVolts, highVolts, minV, maxV } = io.params;
    const digital = io.has('sense');
    const validSource = digital ? highVolts > 0 && !railVolts : railVolts > 0 && !highVolts;
    let powered = true;
    if (digital) io.onPin('sense', () => io.mark());
    function state() {
      const level = digital ? io.level('sense') : null;
      const raw = !powered || !validSource ? null :
        !digital ? railVolts : level === 1 ? highVolts : level === 0 ? 0 : null;
      const outOfRange = raw !== null && (raw < minV || (maxV > 0 && raw > maxV));
      const defined = raw !== null && !outOfRange;
      return { defined, volts: defined ? raw : null, outOfRange };
    }
    return {
      state,
      publish: publisher(outputs, state),
      power(on) {
        powered = on;
        io.mark();
      },
    };
  },
};
