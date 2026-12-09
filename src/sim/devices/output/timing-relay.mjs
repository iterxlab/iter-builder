/**
 * [INPUT]: 依赖 world/duration 的 DurationMeter 与 ACTIVE_TIME_OBSERVATIONS，../define 的 num/oneOf。
 * [OUTPUT]: timing-relay 设备定义：NE555 单稳态触发延时继电器板（触发后继电器吸合 delayMs，触点状态与工作时长可断言）。
 * [POS]: sim/devices/output 的定时继电器；只建有 MCU 触发针的单稳态板。依据 TI NE555 数据手册 SLFS022K §6.3.1 与 Figure 6-1：
 *        TRIG 低于触发阈值置位触发器、OUT 高并开始给 C 充电；定时（tw ≈ 1.1·RA·C，这里直接给 delayMs）结束时若 TRIG 已回高则 OUT 回低，
 *        TRIG 仍低则 OUT 保持高、TRIG 回高的那一刻复位（RESET 优先于 TRIG、TRIG 优先于 THRES）；定时期间再触发不影响本次定时（不可重复触发）。
 *        板上 OUT 经三极管驱动继电器线圈：OUT 高 = 吸合（on）。triggerLevel 是板子输入端的有效电平（555 的 TRIG 低有效；高电平触发的板子前端多一级反相）。
 *        悬空的触发脚不算触发。上电延时/上电断开板没有 MCU 引脚，固件看不到它们的行为，不在这里建模。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { ACTIVE_TIME_OBSERVATIONS, DurationMeter } from '../../world/duration.mjs';
import { num, oneOf } from '../define.mjs';

const MAX_DELAY_MS = 24 * 3600 * 1000;

export const timingRelay = {
  type: 'timing-relay', chips: ['NE555', 'NA555', 'SA555', 'SE555'], needs: ['gpio-out'], pins: ['trigger'],
  params: {
    delayMs: { ...num(0.01, MAX_DELAY_MS), unit: 'ms', hint: 'monostable time tw = 1.1 x RA x C, as set by the board potentiometer' },
    triggerLevel: { ...oneOf(['low', 'high'], 'low'), hint: 'board input level that triggers (NE555 TRIG is active low)' },
  },
  observations: [{ path: 'on', type: 'boolean', unit: null }, { path: 'triggered', type: 'boolean', unit: null }, ...ACTIVE_TIME_OBSERVATIONS],
  create(io) {
    const { delayMs, triggerLevel } = io.params;
    const active = triggerLevel === 'high' ? 1 : 0;
    const meter = new DurationMeter();
    /* timing：C 正在充电（定时未到）；timer 取消函数 */
    let timing = false; let timer = null; let reported = false;
    const triggerActive = () => io.level('trigger') === active;
    const state = () => ({ triggered: triggerActive(), ...meter.state(io.nowUs(), io.timing) });
    const summary = () => ({ triggered: triggerActive(), ...meter.summary(io.nowUs(), io.timing) });
    const report = () => { reported = true; io.emit('timing-relay', summary()); };
    const setOutput = (on, us) => { if (meter.set(on, us)) report(); };

    const start = (us) => {
      if (meter.on) return;
      setOutput(true, us);
      timing = true;
      timer = io.at(us + delayMs * 1000, () => {
        timer = null; timing = false;
        if (!triggerActive()) setOutput(false, io.nowUs());
      });
    };
    const onTrigger = (level, us) => {
      if (level === active) start(us);
      else if (meter.on && !timing) setOutput(false, us);
    };
    if (triggerActive()) start(io.nowUs());
    io.onPin('trigger', onTrigger);
    return {
      state,
      publish() {
        if (reported) return null;
        reported = true;
        return { kind: 'timing-relay', data: summary() };
      },
      power(on) {
        timer?.(); timer = null; timing = false;
        if (!on) setOutput(false, io.nowUs());
        else if (triggerActive()) start(io.nowUs());
      },
    };
  },
};
