/**
 * [INPUT]: 依赖 ../define 的 oneOf、num、observe、actionArgs、actionValues、noArgs。
 * [OUTPUT]: button 的 press、release、hold（ms 0..3600000，缺省 50）；release.minimumMs 按本次按下后的固件时间补足最短脉冲，默认 0 保留精确场景。
 * [POS]: sim/devices/input 的按键；按下把引脚接到 GND 或 VCC，松开释放。模块板载的上拉/下拉电阻（pull）是接在引脚上的弱驱动（io.wirePull），
 *        松开时读回电平由它决定，没有板载电阻时由固件自己的上下拉决定，都没有就是浮空。
 *        长按直到释放；新按下撤销旧释放，宿主墙钟不参与设备计时。
 *        供电（HOST_CONTRACT §12）：按键是机械触点，按住与否、按下次数、hold / minimumMs 到点松开都是手的事实，与供电无关（到点松开走 io.handAfter，没电也照时发生）；
 *        触点走 io.contact：没电时引脚上不作用，设备再有电的那一刻由世界层按此刻的 pressed 重新接上，pressed 与引脚电平因此在有电时总是一致。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { actionArgs, actionValues, noArgs, num, oneOf, observe } from '../define.mjs';

/* 模块板载电阻：上拉到 VCC、下拉到 GND、没有 */
const PULL_LEVEL = { none: null, up: 1, down: 0 };
/* hold 按住的毫秒数，与 rotary-encoder 的 hold 同一量程 */
const HOLD_ARGS = { ms: num(0, 3_600_000, 50) };

export const button = {
  type: 'button', needs: ['gpio-in'], pins: ['pin'], params: { to: oneOf(['gnd', 'vcc'], 'gnd'), pull: oneOf(Object.keys(PULL_LEVEL), 'none') }, actions: ['press', 'release', 'hold'],
  observations: observe({boolean: 'pressed', number: 'presses'}),
  validate: {
    press: noArgs,
    hold: actionArgs(HOLD_ARGS),
    release: ({ minimumMs = 0 }) => Number.isFinite(minimumMs) && minimumMs >= 0 ? null : 'minimumMs must be a non-negative number',
  },
  create(io) {
    const closed = io.params.to === 'gnd' ? 0 : 1;
    /* 电阻是无源件：一直在线，与按键是否上电无关 */
    if (PULL_LEVEL[io.params.pull] !== null) io.wirePull('pin', PULL_LEVEL[io.params.pull]);
    let pressed = false; let presses = 0; let since = 0; let timer = null;
    const cancelRelease = () => { timer?.(); timer = null; };
    const set = (down) => {
      if (down === pressed) return;
      pressed = down;
      if (down) { presses++; since = io.nowUs(); }
      io.contact('pin', down ? closed : null);
      io.emit(down ? 'press' : 'release', { presses });
    };
    const press = () => { cancelRelease(); set(true); };
    const release = ({ minimumMs = 0 } = {}) => {
      cancelRelease();
      if (!pressed) return;
      const remaining = minimumMs * 1000 - (io.nowUs() - since);
      if (remaining > 0) timer = io.handAfter(remaining, () => { timer = null; set(false); });
      else set(false);
    };
    return {
      state: () => ({ pressed, presses }),
      actions: {
        press,
        release,
        hold: (a) => { const { ms } = actionValues(HOLD_ARGS, a); press(); timer = io.handAfter(ms * 1000, () => { timer = null; set(false); }); },
      },
    };
  },
};
