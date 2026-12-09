/**
 * [INPUT]: 依赖调用时传入的 avr8js 模块（MIT，版本钉死 0.21.1：本文件读写 AVRTimer 的内部字段 ocrA/ocrB/ocrC、compA..C、OCFA..C、TOP、timerMode、updateCompPin）。
 * [OUTPUT]: 对外提供 avrTimerClass(avr) → AVRTimer 的子类，只改比较匹配发生的时刻，其余（计数、TOP、OCR 双缓冲、TOV、相位修正 PWM）全部沿用 avr8js。
 * [POS]: sim/engines/avr 的定时器行为修正，avr.mjs 用它代替 avr.AVRTimer。依据 ATmega328P 数据手册（DS40002061）Timer/Counter0、1、2 三章的
 *        Output Compare Unit 与 Timing Diagrams 节：TCNT 等于 OCR 时比较器发出匹配，“在下一个定时器时钟”置 OCF 并驱动波形发生器——即计数器离开 OCR 的那个边沿；
 *        快速 PWM 的极值：OCR=BOTTOM 每 TOP+1 个时钟一个窄脉冲，OCR=TOP 输出恒定；因此非反相高电平是 OCR+1 个计数；
 *        对 TCNT 的 CPU 写入会屏蔽紧接着那一个定时器时钟里的比较匹配（定时器停着也一样）。
 *        avr8js 0.21.1 的 timerUpdated 在计数器“到达” OCR 时就匹配，早一个计数：快速 PWM 高电平少一个计数（OCR+1 → OCR），
 *        OCR=0 变成常高、OCR=TOP 少一个计数，CTC 下 OCR=0 永不匹配（上游 issue wokwi/avr8js#122），OCR 大于 TOP 时每圈误匹配。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* avr8js 内部 TimerMode 枚举里 FastPWM 的值（timer.ts：Normal 0, PWMPhaseCorrect 1, CTC 2, FastPWM 3） */
const FAST_PWM = 3;
const TIMER_CLASSES = new WeakMap();

export function avrTimerClass(avr) {
  let cached = TIMER_CLASSES.get(avr);
  if (cached) return cached;
  cached = class DatasheetTimer extends avr.AVRTimer {
    constructor(cpu, config) {
      super(cpu, config);
      /* 刚被 CPU 写入的 TCNT 值；从这个值迈出的第一步不产生比较匹配。-1 = 无屏蔽 */
      this.blockedTcnt = -1;
      this.writingTcnt = false;
      const write = cpu.writeHooks[config.TCNT];
      cpu.writeHooks[config.TCNT] = (value, old, addr, mask) => {
        this.writingTcnt = true;
        const handled = write(value, old, addr, mask);
        this.writingTcnt = false;
        this.blockedTcnt = this.tcntNext;
        return handled;
      };
    }

    /*
     * avr8js 在每次计数后调用 timerUpdated(新值, 旧值)（循环计数模式：Normal、CTC、快速 PWM；相位修正 PWM 不走这里）。
     * 这一次计数走了 steps 步，离开的值依次是 prev, prev+1, …, prev+steps-1（模 TOP+1）；比较值在其中就匹配一次。
     * 新值等于旧值说明走了整整一圈（TOP=0 的 CTC 每个时钟都是这种情况）。avr8js 写 TCNT 时也会以 (新值, 新值) 调用，那不是计数，跳过。
     */
    timerUpdated(value, prev) {
      if (this.writingTcnt) return;
      const blocked = this.blockedTcnt === prev;
      this.blockedTcnt = -1;
      const top = this.TOP;
      /* TOP 被改到当前计数值之下（CTC 立即更新 OCRA / ICR）时 avr8js 直接跳到 (prev+n) mod (TOP+1)，离开的只有 prev，它大于 TOP，不可能等于有效的比较值 */
      if (prev > top) return;
      const span = top + 1;
      const diff = value - prev;
      const steps = diff > 0 ? diff : diff + span;
      let ocr = this.ocrA;
      if (ocr <= top) {
        const d = ocr - prev;
        const ahead = d >= 0 ? d : d + span;
        if (ahead < steps && !(blocked && ahead === 0)) this.fireMatch('A', ocr, this.OCFA, this.compA, top);
      }
      ocr = this.ocrB;
      if (ocr <= top) {
        const d = ocr - prev;
        const ahead = d >= 0 ? d : d + span;
        if (ahead < steps && !(blocked && ahead === 0)) this.fireMatch('B', ocr, this.OCFB, this.compB, top);
      }
      if (this.hasOCRC) {
        ocr = this.ocrC;
        if (ocr <= top) {
          const d = ocr - prev;
          const ahead = d >= 0 ? d : d + span;
          if (ahead < steps && !(blocked && ahead === 0)) this.fireMatch('C', ocr, this.OCFC, this.compC, top);
        }
      }
    }

    fireMatch(unit, ocr, flag, comp, top) {
      this.cpu.setInterruptFlag(flag);
      if (!comp) return;
      /*
       * 快速 PWM 下 OCR=TOP 的匹配发生在离开 TOP、回到 BOTTOM 的同一个边沿，avr8js 紧接着施加 BOTTOM 动作（非反相置高、反相清零）。
       * 手册：OCR=TOP 时输出恒定，所以由 BOTTOM 动作决定电平，这里不再先翻一次（否则同一周期里出现零宽毛刺）。切换模式（COM=1）没有 BOTTOM 动作，照常翻转。
       */
      if (this.timerMode === FAST_PWM && ocr === top && comp !== 1) return;
      this.updateCompPin(comp, unit);
    }
  };
  TIMER_CLASSES.set(avr, cached);
  return cached;
}
