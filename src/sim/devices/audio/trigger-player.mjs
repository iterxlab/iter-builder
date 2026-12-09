/**
 * [INPUT]: 依赖 ../define 的 int、oneOf、inputs、observe、observeInputs、publishes、publisher，./playback 的 trackClock、busyLevels。
 * [OUTPUT]: 对外提供 triggerPlayer（trigger-player：IO 触发的语音播放模块，一脚一曲或组合选曲）设备定义。
 * [POS]: sim/devices/audio 的 GPIO 输入模型：固件拉低 IO 脚触发播放，观测正在播第几首与 BUSY；声音不建模，进度按曲目时长推进。依据 DY-SV5W 英文说明书（深圳登野，
 *        CON3..CON1 选的四种 I/O 模式）：IO0..IO7（接线键 io0..io7）全部低有效，文件按 5 位数字命名。
 *        - select 'independent'（独立模式）：IOk 触发播放 0000(k+1)；select 'combination'（组合模式）：IO7..IO0 的电平按二进制取反即曲目号
 *          （1111 1110 → 00001、1111 1100 → 00003，全低 → 00255），只接了的脚参与，没接的脚按高（未触发）。
 *        - trigger 'key'（模式 0，按键 / 脉冲）：触发开始播放所选曲目；松开后当前曲目播完即停；曲中换成别的曲目（另一只脚或另一个组合）从头播新曲；一直按住则循环播放。
 *          trigger 'level'（模式 1，电平保持）：保持有效时循环播放，释放立即停止。组合模式下组合变化（仍有脚有效）即换成新组合对应的曲目。
 *          独立模式下几只脚同时有效时以最近一次变为有效的脚为准（说明书没写，模型取舍）。
 *        - 说明书没给最短触发脉宽与消抖：debounceMs（缺省 20 ms，模型取舍，不是说明书数值）是电平要保持多久才算数，组合模式下固件逐只写脚的中间组合因此不触发；
 *          短于它的脉冲不触发，相关断言没有依据。
 *        IO 脚按说明书“接地触发”视为模块内部上拉（悬空 = 未触发，固件 pinMode(INPUT) 释放即回到高）。
 *        曲目号大于 tracks（卡上没有这个文件）：说明书没写，不播放，计 unmodeled。
 *        BUSY：DY-SV5W 说明书引脚表写播放时低、同一份文档的模式说明与 DY-HV20T 写播放时高，互相矛盾；busyActive 必填，由宿主按实物给出。
 *        不建模：DY-HL50T 等一键一曲板的“不可打断 / 可打断 / 播放暂停切换 / 插播”拨码模式（拨码到模式的对照表在图片里，没有可靠依据）、高电平光耦触发版的电平门限。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { int, oneOf, inputs, observe, observeInputs, publishes, publisher } from '../define.mjs';
import { busyLevels, trackClock } from './playback.mjs';

const IO = ['io0', 'io1', 'io2', 'io3', 'io4', 'io5', 'io6', 'io7'];

const CARD = { tracks: int(0, 255, 8), trackMs: int(1, 3_600_000, 3000) };
const CARD_INPUTS = inputs(CARD, {
  tracks: [null, 'Number of 5-digit numbered files on the card (00001..tracks).'],
  trackMs: ['ms', 'Playing time of every track on the card.'],
});

const OUTPUTS = publishes('player', {
  status: ['string', 'Playback status: stopped / playing.'],
  track: ['number', 'Track selected by the last trigger (0 before any trigger).'],
  triggers: ['number', 'Trigger edges that started or changed a track.'],
  finished: ['number', 'Tracks played to their end.'],
});

export const triggerPlayer = {
  type: 'trigger-player', chips: ['DY-SV5W'], needs: ['gpio-out'], pins: ['io0'], optionalPins: [...IO.slice(1), 'busy'], actions: ['set'],
  params: {
    ...CARD, select: oneOf(['independent', 'combination'], 'independent'), trigger: oneOf(['key', 'level'], 'key'),
    busyActive: oneOf(['high', 'low']), debounceMs: { ...int(0, 1000, 20), unit: 'ms' },
  },
  setParams: CARD_INPUTS,
  observations: [...observeInputs(CARD_INPUTS), ...observe({ string: 'inputs', number: 'unmodeled' }), ...OUTPUTS],
  create(io) {
    const card = { tracks: io.params.tracks, trackMs: io.params.trackMs };
    const { select, trigger } = io.params; const debounceUs = io.params.debounceMs * 1000;
    const wired = IO.filter((key) => io.has(key));
    let selected = 0; let triggers = 0; let finished = 0; let unmodeled = 0;
    for (const key of wired) io.wirePull(key, 1);

    const low = (key) => io.level(key) === 0;
    /* 当前电平选中的曲目：组合模式按 IO7..IO0 取反成二进制；独立模式取最近一次变为有效、仍然有效的脚 */
    let pressed = [];
    const chosen = () => {
      if (select === 'combination') return IO.reduce((n, key, bit) => n | ((io.has(key) && low(key) ? 1 : 0) << bit), 0);
      const key = pressed.at(-1);
      return key ? IO.indexOf(key) + 1 : 0;
    };
    const clock = trackClock(io, { trackMs: () => card.trackMs, busy: busyLevels(io.params.busyActive), onEnd: ended });
    function ended(track) {
      finished++; io.emit('finished', { track });
      /* 按住期间循环（两种模式都是），否则播完即停 */
      if (chosen() === track) clock.play(track); else clock.stop();
    }
    const start = (n) => {
      if (n > card.tracks) { unmodeled++; io.emit('unmodeled', { reason: 'no such file on the card', track: n }); return; }
      selected = n; triggers++; clock.play(n);
    };
    /* 电平定下（保持满 debounceMs）后才算数：组合模式下几只脚逐只写的中间组合不触发 */
    let held = 0;
    const settled = () => {
      pending = null;
      const n = chosen();
      if (n === held) return;
      held = n;
      if (n === 0) { if (trigger === 'level') clock.stop(); }
      else start(n);
      io.mark();
    };
    let pending = null;
    const changed = (key) => {
      if (select === 'independent') { pressed = pressed.filter((k) => k !== key); if (low(key)) pressed.push(key); }
      pending?.(); pending = io.after(debounceUs, settled);
    };
    for (const key of wired) io.onPin(key, () => changed(key));

    const state = () => ({ ...card, inputs: wired.map((key) => (low(key) ? '0' : '1')).join(''), status: clock.status, track: selected, triggers, finished, unmodeled });
    const pubState = () => ({ status: clock.status, track: selected, triggers, finished });
    return {
      state,
      publish: publisher(OUTPUTS, pubState),
      power(on) { pending?.(); pending = null; clock.off(); selected = 0; held = 0; pressed = wired.filter(low); if (on) { clock.idle(); pending = io.after(debounceUs, settled); } io.mark(); },
      actions: { set(args) { for (const key of Object.keys(CARD)) if (args[key] !== undefined) card[key] = args[key]; io.mark(); } },
    };
  },
};
