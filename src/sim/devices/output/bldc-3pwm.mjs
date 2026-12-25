/**
 * [INPUT]: 依赖 core/errors 的 fail/EXIT，../../world/frame 的 EdgeMeter，../define 的 chipsByParam/int/oneOf/publishes/publisher 与 tied 参数工具。
 * [OUTPUT]: 对外提供 bldc3pwm（bldc-3pwm 设备定义）：三个半桥直接驱动一台无刷电机，换相由固件做。
 * [POS]: sim/devices/output 的三相驱动。芯片只差每相的真值表、使能脚和悬空电平：
 *        ms8313——瑞盟 MS8313 v1.0（2017.09.19）第 4 页（输入 80 kΩ 下拉）、第 7 页（EN = 0 高阻，EN = 1 时 OUT 随 IN；nRESET、nSLEEP 低关断）；
 *                 同脚位的 TI DRV8313 SLVSBA5D 第 3–4 页引脚表、第 11 页 Table 1、第 14 页。两份手册每相各有一个 EN，成品板并成一个，这里也是一个。
 *        ir2104——PD60046-O 第 1 页：HO 与 IN 同相，SD 低关断两路。手册没写 SD 悬空时的电平，所以必须接线或 tied。
 *        drv8302——TI SLES267C 第 3 页（M_PWM 低 = 六路、高 = 三路）、第 13 页 Table 1 / Table 2，EN_GATE、INH、INL 各有 100 kΩ 下拉。M_PWM 没有接口：接了 INL 按六路，一只都不接按已跳到三路。
 *        drv8301——TI SLOS719F 第 15 页同两张表；第 22 页 PWM_MODE 默认六路，三路要经 SPI 写寄存器，SPI 不建模：不接 INL 时低边一直不开，计 unmodeled。
 *        相电压按占空比平均，不驱动的相不参与；没有同时存在高边与低边导通的相就没有电流通路，磁场为 0。Clarke 变换取 A 相 0°、B 相 120°、C 相 240°。
 *        周期短于 2.5 ms 的输入按 PWM 平均，更慢的按电平看（整电平六步换相）；整电平换相快过每秒 400 电周期时两者分不清，计 unmodeled、不给转速。
 *        转速按磁场的转速算（转子跟得上、不失步），取 100 ms 平均；角度增大记为 forward，是约定。死区、欠压、过流、过温与 nSLEEP 唤醒的 1 ms 不建模，nfault 一直释放。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { EXIT, fail } from '../../../core/errors.mjs';
import { EdgeMeter } from '../../world/frame.mjs';
import { chipsByParam, int, oneOf, publisher, publishes, tiedAndWired, tiedParam, tiedProblem } from '../define.mjs';

const HIGH_SIDE = ['in1', 'in2', 'in3'];
const LOW_SIDE = ['in1l', 'in2l', 'in3l'];
/* enables：全为高才输出；strapped：INL 一只都不接时代表已经跳线到三路模式 */
const CHIPS = {
  ms8313: { chips: ['MS8313', 'DRV8313'], enables: ['en', 'nsleep', 'nreset'], low: false, nfault: true },
  ir2104: { chips: ['IR2104'], enables: ['en'], low: false, mustWire: true },
  drv8302: { chips: ['DRV8302'], enables: ['en'], low: true, strapped: true, nfault: true },
  drv8301: { chips: ['DRV8301'], enables: ['en'], low: true, nfault: true },
};
const inputsOf = (chip) => [...chip.enables, ...(chip.low ? LOW_SIDE : [])];
const pinsOf = (chip) => [...HIGH_SIDE, ...inputsOf(chip), ...(chip.nfault ? ['nfault'] : [])];

const SAMPLE_US = 200;
/* 转速的平均窗口；最后一次输入变化后再看这么久就停下采样 */
const WINDOW_US = 100_000;
const STEP_US = 1_000;
/* 周期不短于它的波形是换相，不是 PWM，按电平看；UNO 的 analogWrite 最慢 490 Hz（2.04 ms） */
const COMMUTATION_US = 2_500;
/* 小于它的磁场没有方向可言（占空比的量测误差） */
const MIN_MAGNITUDE = 0.01;
const SQRT3 = Math.sqrt(3);
const DEG = 180 / Math.PI;

const OUTPUTS = publishes('bldc-3pwm', {
  enabled: ['boolean', 'Whether the 3-phase bridge output stage is enabled.'],
  dutyA: ['number', 'Share of the PWM period the high side of phase A is on (0..1).'],
  dutyB: ['number', 'Share of the PWM period the high side of phase B is on (0..1).'],
  dutyC: ['number', 'Share of the PWM period the high side of phase C is on (0..1).'],
  electricalDeg: ['number', 'Clarke-transform stator electrical angle (0..360); null without a field.', '°'],
  magnitude: ['number', 'Stator vector magnitude (0..1); 1 is a full six-step vector.'],
  rpm: ['number', 'Mechanical speed of the rotating field over the last 100 ms, divided by polePairs; negative in reverse.', 'rpm'],
  direction: ['string', 'Rotation direction: stopped, forward (A, B, C order), or reverse.'],
});

/* 一相的输出：1 高边通，0 低边通，null 都不通。各边各量一次占空比 */
function phase() {
  const high = new EdgeMeter(); const low = new EdgeMeter();
  let out = null;
  const modulated = (meter, us) => meter.active(us) && meter.highUs !== null && meter.periodUs < COMMUTATION_US;
  const share = (meter, level, us) => (modulated(meter, us) ? meter.highUs / meter.periodUs : Number(out === level));
  return {
    put(next, us) {
      if (next === out) return;
      if ((next === 1) !== (out === 1)) high.edge(next === 1 ? 1 : 0, us);
      if ((next === 0) !== (out === 0)) low.edge(next === 0 ? 1 : 0, us);
      out = next;
    },
    high: (us) => share(high, 1, us),
    low: (us) => share(low, 0, us),
    /* PWM 周期里高边打开的时刻：[时刻, 周期] */
    rise: (us) => (modulated(high, us) ? [high.rise, high.periodUs] : null),
    reset() { high.reset(); low.reset(); out = null; },
  };
}

/* 三相的高、低边占空比 → {deg, magnitude}；不导通的相悬空，取中点电压 */
function field(high, low) {
  const driven = high.map((h, i) => h > 0 || low[i] > 0);
  const path = high.some((h, i) => h > 0 && low.some((l, k) => k !== i && l > 0));
  const count = driven.filter(Boolean).length;
  if (!path || count < 2) return { deg: null, magnitude: 0 };
  const mean = high.reduce((sum, h) => sum + h, 0) / count;
  const [a, b, c] = high.map((h, i) => (driven[i] ? h - mean : 0));
  const alpha = (2 / 3) * (a - b / 2 - c / 2);
  const beta = (b - c) / SQRT3;
  const magnitude = Math.hypot(alpha, beta) * 1.5;
  if (magnitude < MIN_MAGNITUDE) return { deg: null, magnitude: 0 };
  return { deg: (Math.atan2(beta, alpha) * DEG + 360) % 360, magnitude };
}

/* 三相各错开约三分之一个周期：这是换相，被按 PWM 平均后磁场正好抵消 */
function staggered(rises) {
  if (rises.includes(null)) return false;
  const [[start, period]] = rises;
  const [b, c] = rises.slice(1).map(([at]) => ((((at - start) % period) + period) % period) / period).sort((x, y) => x - y);
  return [b, c - b, 1 - c].every((gap) => Math.abs(gap - 1 / 3) < 0.08);
}

/* 磁场转过的总角度与最近 WINDOW_US 的平均转速。只记角度变了的时刻：整电平换相一步 60°，按首尾两次变化算才不受步子的零头影响 */
function rotation(polePairs) {
  let total = 0; let last = null; let turns = [];
  return {
    sample(deg, us) {
      const step = deg !== null && last !== null ? ((deg - last + 540) % 360) - 180 : 0;
      total += step;
      last = deg ?? last;
      if (step !== 0 && (!turns.length || us - turns.at(-1)[0] >= STEP_US)) turns.push([us, total]);
      while (turns.length && turns[0][0] < us - WINDOW_US) turns.shift();
    },
    rpm(us) {
      if (turns.length < 3) return 0;
      const [[from, start], [to, end]] = [turns[0], turns.at(-1)];
      /* 该来的下一步迟迟不来：正在停下，算到此刻 */
      const until = us - to > (2 * (to - from)) / (turns.length - 1) ? us : to;
      return ((end - start) / 360 / polePairs) * (60e6 / (until - from));
    },
    reset() { total = 0; last = null; turns = []; },
  };
}

function checkWiring(io, chip) {
  const invalid = (message, fix) => fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (bldc-3pwm ${io.params.chip}): ${message}`, { exit: EXIT.USAGE, ...(fix ? { fix } : {}) });
  const { tied } = io.params;
  const foreign = bldc3pwm.optionalPins.filter((pin) => io.has(pin) && !pinsOf(chip).includes(pin));
  if (foreign.length) throw invalid(`the chip has no ${foreign.join(', ')} pin`, `pins: ${pinsOf(chip).join(', ')}`);
  const doubled = tiedAndWired(io);
  if (doubled.length) throw invalid(`${doubled.join(', ')} is both wired and tied to a rail`);
  const open = (pins) => pins.filter((pin) => !io.has(pin) && tied[pin] === undefined);
  if (chip.mustWire && open(chip.enables).length) {
    throw invalid(`${open(chip.enables).join(', ')} is not connected and its open level is undocumented`, 'wire it to an MCU pin, or declare the strap: tied: {"en": 1}');
  }
  const missing = open(LOW_SIDE);
  if (chip.strapped && missing.length % 3 !== 0) throw invalid(`${missing.join(', ')} is not connected`, 'wire all three INL pins (6-PWM) or none (3-PWM)');
}

export const bldc3pwm = {
  type: 'bldc-3pwm', ...chipsByParam('chip', CHIPS), needs: ['gpio-out'],
  pins: HIGH_SIDE, optionalPins: [...LOW_SIDE, 'en', 'nsleep', 'nreset', 'nfault'],
  params: {
    chip: oneOf(Object.keys(CHIPS), 'ms8313'), polePairs: int(1, 32, 7),
    tied: tiedParam('enable or INL inputs strapped to a rail instead of an MCU pin, {pin: 0 | 1}; an open input reads low'),
  },
  checkParams: ({ chip, tied }) => tiedProblem(tied, inputsOf(CHIPS[chip]), chip),
  observations: [...OUTPUTS,
    { path: 'disabledBy', type: 'mixed', unit: null }, { path: 'pwmInputs', type: 'number', unit: null }, { path: 'unmodeled', type: 'number', unit: null }],
  create(io) {
    const chip = CHIPS[io.params.chip];
    checkWiring(io, chip);
    const { tied, polePairs } = io.params;
    const connected = (pin) => io.has(pin) || tied[pin] !== undefined;
    const level = (pin) => (io.has(pin) ? io.level(pin) : tied[pin]) ?? 0;
    const six = chip.low && (!chip.strapped || connected('in1l'));
    const spiOnly = six && !LOW_SIDE.some(connected);
    const phases = HIGH_SIDE.map(phase);
    const spinning = rotation(polePairs);
    let on = true; let unmodeled = 0; let ticking = false; let changedAt = io.nowUs();

    const reported = new Set();
    const report = (reason) => {
      if (reported.has(reason)) return;
      reported.add(reason); unmodeled++;
      io.emit('unmodeled', { reason });
    };
    const blocked = () => chip.enables.filter((pin) => level(pin) === 0);
    const enabled = () => on && blocked().length === 0;
    const output = (i) => {
      const high = level(HIGH_SIDE[i]);
      if (!six) return high;
      const low = level(LOW_SIDE[i]);
      return high === low ? null : high;
    };
    const measure = (us) => {
      const high = phases.map((p) => p.high(us));
      return { high, ...field(high, phases.map((p) => p.low(us))) };
    };
    const tick = () => {
      if (ticking || !on) return;
      ticking = true;
      io.after(SAMPLE_US, () => {
        const us = io.nowUs();
        ticking = false;
        const { deg } = measure(us);
        if (deg === null && staggered(phases.map((p) => p.rise(us)))) {
          report('commutation faster than 400 electrical turns per second without PWM cannot be told from PWM; the speed is not modeled');
        }
        spinning.sample(deg, us);
        io.mark();
        if (us - changedAt <= 2 * WINDOW_US) tick();
      });
    };
    const update = (us) => {
      const live = enabled();
      phases.forEach((p, i) => p.put(live ? output(i) : null, us));
      changedAt = us;
      io.mark();
      tick();
    };
    const onInput = (_, us) => {
      if (spiOnly) report('3-PWM mode is selected over SPI (register 0x02), which is not modeled; in the default 6-PWM mode the low sides stay off without the INL inputs');
      update(us);
    };
    for (const pin of [...HIGH_SIDE, ...inputsOf(chip)]) if (io.has(pin)) io.onPin(pin, onInput);
    if (io.has('nfault')) io.drive('nfault', null);
    update(io.nowUs());

    const state = () => {
      const us = io.nowUs();
      const { high, deg, magnitude } = measure(us);
      const [dutyA, dutyB, dutyC] = high.map((h) => +h.toFixed(3));
      const rpm = +spinning.rpm(us).toFixed(1) || 0;
      return {
        enabled: enabled(), dutyA, dutyB, dutyC, electricalDeg: deg === null ? null : +deg.toFixed(1) % 360, magnitude: +magnitude.toFixed(3),
        rpm, direction: rpm > 0 ? 'forward' : rpm < 0 ? 'reverse' : 'stopped',
        disabledBy: on ? blocked().join(', ') || null : 'power', pwmInputs: six ? 6 : 3, unmodeled,
      };
    };
    return {
      state,
      publish: publisher(OUTPUTS, state),
      power(powered) {
        on = powered;
        for (const p of phases) p.reset();
        spinning.reset(); ticking = false;
        if (on) { reported.clear(); update(io.nowUs()); }
        io.mark();
      },
    };
  },
};
