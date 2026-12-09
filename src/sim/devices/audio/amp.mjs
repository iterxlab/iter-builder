/**
 * [INPUT]: 依赖 core/errors 的 fail、EXIT，../define 的 chipsByParam、oneOf、observe、publishes、publisher、tiedParam、tiedProblem、tiedAndWired，
 *          ../../world/duration 的 DurationMeter、ACTIVE_TIME_OBSERVATIONS。
 * [OUTPUT]: 对外提供 audioAmp（audio-amp：模拟输入功放的逻辑控制脚）与 AMP_CHIPS（芯片数据表）。
 * [POS]: sim/devices/audio 的 A 层功放：固件只驱动关断 / 静音（/ 模式）脚，音频是模拟输入、不经过 MCU，所以模型只给控制状态与“能出声”的时长，不产生 PCM。
 *        与 switch-actuator 的区别：控制脚的极性、片内上拉、悬空是否有定义、启动时间都是芯片规格书的事实（数据表），不由电路作者声明有效电平；
 *        一颗芯片可有两三只控制脚（PAM8403 的 SHDN 与 MUTE 同时决定能否出声）。
 *        芯片数据（引脚功能表与“Shutdown / Mute Operation”各节）：
 *          PAM8403（Diodes DS36439 Rev. 2-3）：SHDN 低电平关断、MUTE 低电平静音，两脚都有片内上拉、可以悬空（悬空 = 工作、不静音）。
 *          PAM8406（Diodes DS43342 Rev. 2-2）：SHDN、MUTE 同上；MODE 高 = D 类、低 = AB 类，“Mode pin can't be floating”。
 *          TPA2005D1（TI SLOS369G）：SHUTDOWN 低电平关断（9.4.2 节），手册没写片内上下拉，悬空无定义；Start-up time from shutdown 典型 9 ms（VDD = 3.6 V）。
 *          LM4871（TI SNAS002F）：SHUTDOWN 高电平关断（“turns the amplifier off when a logic high is placed on the shutdown pin”），手册要求接确定电平，悬空无定义。
 *        state：shutdown / muted（引脚无定义时为 null）、classMode（PAM8406）、on = 有电、不关断、不静音且已过启动时间（与 switch-actuator 同一套时长名字）。
 *        启动时间只用手册给了数字的芯片（TPA2005D1 典型 9 ms）；没给的（PAM8403/8406、LM4871）出关断即算工作，文件里不编数。
 *        不接也不 tied 的控制脚：有片内上拉的按上拉；没有的（TPA2005D1、LM4871 的关断脚）建电路时报 SIM_CIRCUIT_INVALID（接线或 tied 二选一）；
 *        接了但悬空（MCU 没驱动）的无定义脚：该量为 null、on 为 false；固件驱动过又放开时计 unmodeled 并发事件（HOST_CONTRACT §9.1），上电后固件配置引脚之前的悬空不计。
 *        不建模：模拟输入与增益、输出功率、开关机爆音、热关断与短路保护、MUTE 与 SHDN 的电流差异。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { ACTIVE_TIME_OBSERVATIONS, DurationMeter } from '../../world/duration.mjs';
import { chipsByParam, observe, oneOf, publishes, publisher, tiedAndWired, tiedParam, tiedProblem } from '../define.mjs';

/*
 * 每只控制脚：active = 生效电平（sd 关断、mute 静音）；pull = 片内上下拉电平（悬空时读到它；没有为 null，悬空无定义）。
 * mode（PAM8406）：电平 → 工作类别，没有上下拉。startupMs：手册给出的出关断启动时间（典型值），没给为 0。
 */
export const AMP_CHIPS = {
  pam8403: { chips: ['PAM8403'], controls: { sd: { active: 0, pull: 1 }, mute: { active: 0, pull: 1 } }, startupMs: 0 },
  pam8406: { chips: ['PAM8406'], controls: { sd: { active: 0, pull: 1 }, mute: { active: 0, pull: 1 } }, mode: { 1: 'class-d', 0: 'class-ab' }, startupMs: 0 },
  tpa2005d1: { chips: ['TPA2005D1'], controls: { sd: { active: 0, pull: null } }, startupMs: 9 },
  lm4871: { chips: ['LM4871'], controls: { sd: { active: 1, pull: null } }, startupMs: 0 },
  tpa3116d2: { chips: ['TPA3116D2', 'TPA3116', 'TPA3118', 'TPA3118D2'], controls: { sd: { active: 0, pull: null }, mute: { active: 1, pull: 0 } }, startupMs: 10 },
  amp8002d: { chips: ['8002D', 'NS8002', 'HT8002', 'MIX8002'], controls: { sd: { active: 1, pull: null } }, startupMs: 0 },
};

const chipPins = (chip) => [...Object.keys(chip.controls), ...(chip.mode ? ['mode'] : [])];
const ALL_PINS = [...new Set(Object.values(AMP_CHIPS).flatMap(chipPins))];
const VARIANTS = Object.fromEntries(Object.entries(AMP_CHIPS).map(([name, chip]) => [name, {
  controls: chipPins(chip),
  /* 不接时的接法：片内上拉的脚可以不接；没有上下拉的必须接线或 tied */
  optional: Object.fromEntries(Object.entries(chip.controls).filter(([, c]) => c.pull !== null).map(([pin, c]) => [pin, c.pull])),
}]));

const invalid = (message, fix) => fail('SIM_CIRCUIT_INVALID', message, { exit: EXIT.USAGE, fix });

const OUTPUTS = publishes('amp', {
  on: ['boolean', 'Powered, out of shutdown, not muted and past the datasheet start-up time: the amplifier can drive the speaker.'],
  shutdown: ['boolean', 'Shutdown pin at its active level (null while an undefined pin floats).'],
  muted: ['boolean', 'Mute pin at its active level (chips with a mute pin; null while it floats undefined).'],
});

export const audioAmp = {
  type: 'audio-amp', ...chipsByParam('chip', AMP_CHIPS),
  needs: ['gpio-out'], pins: [], optionalPins: ALL_PINS, variants: { by: 'chip', pins: VARIANTS },
  params: {
    chip: oneOf(Object.keys(AMP_CHIPS)),
    tied: tiedParam('control pins strapped to a rail instead of an MCU pin, {pin: 0 | 1}'),
  },
  checkParams: ({ chip, tied }) => tiedProblem(tied, chipPins(AMP_CHIPS[chip]), chip),
  observations: [
    ...OUTPUTS,
    ...observe({ string: 'chip classMode', boolean: 'starting', number: 'unmodeled' }),
    ...ACTIVE_TIME_OBSERVATIONS.filter((o) => o.path !== 'on'),
  ],
  create(io) {
    const { chip: name, tied } = io.params;
    const chip = AMP_CHIPS[name];
    const doubled = tiedAndWired(io);
    if (doubled.length) throw invalid(`device "${io.id}" (audio-amp ${name}): ${doubled.join(', ')} is both wired and tied to a rail`);
    const allowed = new Set(chipPins(chip));
    const stray = Object.keys(io.pins).filter((k) => !allowed.has(k));
    if (stray.length) throw invalid(`device "${io.id}" (audio-amp ${name}): pin ${stray.join(', ')} does not exist on this chip`, `pins: ${[...allowed].join(', ')}`);
    const loose = chipPins(chip).filter((pin) => !io.has(pin) && tied[pin] === undefined && (pin === 'mode' || chip.controls[pin].pull === null));
    if (loose.length) throw invalid(`device "${io.id}" (audio-amp ${name}): ${loose.join(', ')} has no internal pull and must be wired or tied`, `wire ${loose.join(', ')} or give tied: {${loose[0]}: 0 | 1}`);

    const meter = new DurationMeter();
    const hasMute = Boolean(chip.controls.mute);
    const hasPin = { sd: io.has('sd'), mute: io.has('mute'), mode: io.has('mode') };
    let powered = true; let startTimer = null; let starting = false; let unmodeled = 0;
    const floating = new Set(); const driven = new Set();
    const level = (pin) => (hasPin[pin] ? io.level(pin) : tied[pin] ?? chip.controls[pin]?.pull ?? null);
    /* 一只脚此刻的含义：生效 true / 不生效 false / 无定义 null；无定义的悬空每次进入时记一次 unmodeled */
    const asserted = (pin) => {
      if (!chip.controls[pin] && pin !== 'mode') return false;
      const v = level(pin);
      if (v === null) {
        /* 上电后固件还没配置引脚的那段悬空不算固件用到的东西，只有驱动过又放开才计 */
        if (driven.has(pin) && !floating.has(pin)) { floating.add(pin); unmodeled++; io.emit('unmodeled', { reason: `${pin} pin floats; the ${name} datasheet does not define an open input`, pin }); }
        return null;
      }
      floating.delete(pin); driven.add(pin);
      return pin === 'mode' ? v : v === chip.controls[pin].active ? true : false;
    };
    const facts = () => {
      const shutdown = asserted('sd');
      const muted = chip.controls.mute ? asserted('mute') : false;
      const mode = chip.mode ? asserted('mode') : null;
      return { shutdown, muted, classMode: chip.mode ? (mode === null ? null : chip.mode[mode]) : null };
    };
    let now = { shutdown: null, muted: null, classMode: null };

    /* 出关断后过启动时间才能出声；启动中再关断取消计时，静音不影响启动（手册的启动时间只按关断脚计） */
    const setOn = (us) => {
      const on = powered && now.shutdown === false && now.muted === false && !starting;
      if (meter.set(on, us)) io.mark();
    };
    const evaluate = (us) => {
      const was = now.shutdown;
      now = facts();
      if (!powered) return;
      if (now.shutdown === false && was !== false && chip.startupMs > 0) {
        starting = true; startTimer?.();
        const due = us + chip.startupMs * 1000;
        startTimer = io.at(due, () => { startTimer = null; starting = false; setOn(due); });
      } else if (now.shutdown !== false && starting) {
        startTimer?.(); startTimer = null; starting = false;
      }
      setOn(us);
      io.mark();
    };

    const pullList = Object.entries(chip.controls).filter(([pin, c]) => c.pull !== null && hasPin[pin]).map(([pin, c]) => [pin, c.pull]);
    for (const [pin, pull] of pullList) io.wirePull(pin, pull);
    for (const pin of Object.keys(io.pins)) io.onPin(pin, (_, us) => evaluate(us));
    /* 上电即生效：出关断的启动时间从上电算起（上电与出关断对芯片是同一件事：偏置电路开始建立） */
    now = { shutdown: true, muted: null, classMode: null };
    evaluate(io.nowUs());

    const state = () => ({
      chip: name, shutdown: now.shutdown, muted: hasMute ? now.muted : false, classMode: now.classMode, starting, unmodeled,
      ...meter.state(io.nowUs(), io.timing),
    });
    const pubState = () => ({ on: meter.on, shutdown: now.shutdown, muted: hasMute ? now.muted : false });
    return {
      state,
      publish: publisher(OUTPUTS, pubState),
      power(on) {
        powered = on;
        for (const [pin, pull] of pullList) io.wirePull(pin, on ? pull : null);
        if (!on) { startTimer?.(); startTimer = null; starting = false; meter.set(false, io.nowUs()); io.mark(); return; }
        now = { shutdown: true, muted: null, classMode: null };
        evaluate(io.nowUs());
      },
    };
  },
};
