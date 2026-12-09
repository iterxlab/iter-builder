/**
 * [INPUT]: 依赖 core/errors 的 fail、EXIT，../define 的 actionArgs、chipsByParam、int、listOf、oneOf、observe；MAX98357A 依据 19-6779 Rev 16；时序依据 NXP I2S 总线规范（WS 变化后一个 BCLK 才是 MSB，MSB 在前，发送方下降沿改数、接收方上升沿采样）。
 * [OUTPUT]: 对外提供 i2sAmp（功放，收数；chip max98357a 加 SD_MODE 关断 / 声道选择与 tON）、i2sMic（数字麦克风，发数；动作 samples {data: 16 位有符号整数数组}，排进发送队列）设备定义，以及接收方共用的 listenI2s（引脚解码与枢纽两路汇入，wm8960 的 DACDAT 也用它）。
 * [POS]: sim/devices/audio 的 I2S；PIO、位翻转产生的时钟走引脚解码；固件替身送来的硬件 I2S 样本走枢纽，两路汇入同一份数据。样本来源只能是外部注入，队列空时输出 0，不生成假信号。
 *        麦克风注入队列用读取游标消费，耗尽即释放，追加时按需压缩已读前缀，避免逐样本移动剩余队列。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { actionArgs, chipsByParam, int, listOf, oneOf, observe } from '../define.mjs';

const CHANNELS = { left: 0, right: 1 };

/* I2S（Philips 格式）接收：PIO、位翻转的时钟走 bclk/ws/din 引脚解码，固件替身的硬件 I2S 样本走枢纽，两路都交给 onSample(16 位样本, 声道槽, 声道数)；
 * 引脚解码的槽是 WS 电平（0 左、1 右，声道数 2），枢纽按交错顺序给槽（单声道配置声道数为 1，槽恒为 0）；onRate 收 WS 周期或固件配置的采样率。
 * bits() 是接收方此刻的字长（每次时钟沿读取，寄存器可改）。只接了部分 I2S 引脚的设备不监听（没有 bclk/ws 就不知道该归哪条总线）。 */
export function listenI2s(io, { bits, onSample, onRate }) {
  if (!io.has('bclk') || !io.has('ws')) return { reset() {} };
  let shift = 0; let count = 0; let ws = null; let word = null; let wsRiseUs = null;
  io.i2sHub()?.onWrite(({ rate, channels, samples }) => {
    onRate(rate);
    const len = samples.length;
    if (channels === 1) {
      for (let i = 0; i < len; i++) onSample(samples[i], 0, 1);
    } else if (channels === 2) {
      for (let i = 0; i < len; i++) onSample(samples[i], i & 1, 2);
    } else {
      for (let i = 0; i < len; i++) onSample(samples[i], i % channels, channels);
    }
  });
  if (io.has('din')) {
    let dinVal = io.level('din') === 1 ? 1 : 0;
    let wsVal = io.level('ws') === 1 ? 1 : 0;
    io.onPin('din', (level) => { dinVal = level === 1 ? 1 : 0; });
    io.onPin('ws', (level) => { wsVal = level === 1 ? 1 : 0; });
    io.onPin('bclk', (level, us) => {
      if (level !== 1) return;
      const n = bits();
      if (count < n) shift = (shift << 1) | dinVal;
      count++;
      if (wsVal === ws) return;
      /* WS 变化：这一拍是上一字的最低位，下一拍开始新字的最高位 */
      if (word !== null && count >= 8) {
        const aligned = n >= 16 ? shift >> ((count < n ? count : n) - 16) : shift << (16 - n);
        onSample((aligned << 16) >> 16, word, 2);
      }
      if (wsVal === 1 && ws === 0) { if (wsRiseUs !== null) onRate(Math.round(1e6 / (us - wsRiseUs))); wsRiseUs = us; }
      ws = wsVal; word = wsVal; shift = 0; count = 0;
    });
  }
  return { reset() { count = 0; ws = null; word = null; } };
}

/* 功放型号：generic 不带控制脚（原有行为：收到的样本都出声）；max98357a 按 MAX98357A/MAX98357B 数据手册（19-6779 Rev 16）的 SD_MODE：
 * 片内 100 kΩ 下拉（RPD），低于 B0 关断，直接驱动高（高于 B2）选左声道，经 RSMALL / RLARGE 上拉选右声道 / (左 + 右)/2（表 5、表 6）——
 * GPIO 只有高低，经电阻的那两档由参数 channel 声明（SD_MODE 为高时板上电阻选出的声道）；sd 不接 = 板上把 SD_MODE 拉在 channel 那一档。
 * 左声道 = LRCLK 低（表 3，MAX98357A），I2S 格式（表 2）；tON 典型 7 ms（电气特性表 Turn-On Time）；采样率 8–96 kHz（LRCLK 范围）。
 * MAX98357B（LRCLK 高为左、左对齐格式）不在此列。 */
const AMP_CHIPS = {
  generic: { chips: [] },
  max98357a: { chips: ['MAX98357A'], sd: { pull: 0 }, turnOnMs: 7, rateHz: [8000, 96000] },
};

export const i2sAmp = {
  type: 'i2s-amp', needs: ['i2s'], pins: ['bclk', 'ws', 'din'], optionalPins: ['sd'], ...chipsByParam('chip', AMP_CHIPS),
  params: {
    bits: int(8, 32, 16), channel: oneOf(['left', 'right', 'mix'], 'left'), blockSamples: int(16, 4096, 480), chip: oneOf(Object.keys(AMP_CHIPS), 'generic'),
  },
  checkParams: ({ chip, channel }) => (chip === 'generic' && channel === 'mix' ? 'channel "mix" ((left + right) / 2) is the MAX98357A SD_MODE option; give chip: "max98357a"' : null),
  observations: [
    ...observe({ number: 'samples peak rateHz played playedPeak unmodeled', boolean: 'enabled starting receiving', string: 'mode' }, { rateHz: 'Hz' }),
  ],
  create(io) {
    const { bits, blockSamples, channel } = io.params; const chip = AMP_CHIPS[io.params.chip];
    if (!chip.sd && io.has('sd')) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (i2s-amp generic): pin sd needs chip: "max98357a"`, { exit: EXIT.USAGE });
    const wanted = CHANNELS[channel];
    let samples = 0; let peak = 0; let rateHz = null;
    const block = new Int16Array(blockSamples); let fill = 0;
    let left = null; let enabled = true; let starting = false; let startTimer = null; let played = 0; let playedPeak = 0; let receiving = false; let unmodeled = 0; let rateReported = null;
    const flush = () => {
      if (!fill) return;
      const count = fill; fill = 0;
      io.emit('audio', { rate: rateHz, samples: count, pcm16le: Buffer.from(block.buffer, 0, count * 2).toString('base64') });
    };
    /* 采样率超出芯片的 LRCLK 范围：手册没有定义输出，计 unmodeled（每个新率一次） */
    const checkRate = () => {
      if (!chip.rateHz || rateHz === null || rateHz === rateReported) return;
      rateReported = rateHz;
      if (rateHz < chip.rateHz[0] || rateHz > chip.rateHz[1]) { unmodeled++; io.emit('unmodeled', { reason: `LRCLK ${rateHz} Hz is outside the ${chip.chips[0]} range ${chip.rateHz[0]}..${chip.rateHz[1]} Hz`, rateHz }); }
    };
    /* 总线上到达的样本都计入 samples / peak；只有开着（不关断、过了开机时间）时才出声：played、audio 事件 */
    const take = (value) => {
      samples++;
      const abs = value < 0 ? -value : value;
      if (abs > peak) peak = abs;
      if (!enabled || starting) return;
      played++;
      if (abs > playedPeak) playedPeak = abs;
      block[fill++] = value;
      if (!receiving) { receiving = true; io.mark?.(); }
      if (fill >= blockSamples) flush();
    };
    /* 声道选择（单声道配置的样本给哪一声道都是它）；(左 + 右)/2：右字到达时与同一帧的左字合成 */
    const isMix = channel === 'mix';
    const onSample = (value, slot, channels) => {
      if (!isMix) { if (slot === (channels === 1 ? 0 : wanted)) take(value); return; }
      if (channels === 1) { take(value); return; }
      if (slot === 0) left = value; else if (left !== null) { take((left + value) >> 1); left = null; }
    };
    /* SD_MODE：低（含悬空时片内下拉）关断，高选 channel；出关断后过 tON 才出声 */
    const sdLevel = () => (chip.sd && io.has('sd') ? io.level('sd') ?? chip.sd.pull : 1);
    const evaluate = (us) => {
      const on = sdLevel() === 1;
      if (on === enabled) return;
      enabled = on; receiving = false; left = null;
      startTimer?.(); startTimer = null; starting = false;
      if (on && chip.turnOnMs) { starting = true; const due = us + chip.turnOnMs * 1000; startTimer = io.at(due, () => { startTimer = null; starting = false; io.mark(); }); }
      if (!on) flush();
      io.mark();
    };
    /* 引脚解码与固件替身的硬件 I2S 样本两路汇入同一块统计与发布 */
    const rx = listenI2s(io, { bits: () => bits, onSample, onRate: (hz) => { rateHz = hz; checkRate(); } });
    const powerUp = (us) => {
      enabled = !chip.sd; starting = false;
      if (chip.sd) { if (io.has('sd')) io.wirePull('sd', chip.sd.pull); evaluate(us); }
    };
    if (chip.sd && io.has('sd')) io.onPin('sd', (_, us) => evaluate(us));
    powerUp(io.nowUs());
    return {
      state: () => ({
        samples, peak, rateHz, played, playedPeak, enabled, starting, receiving, unmodeled,
        mode: enabled ? channel : 'shutdown',
      }),
      publish: () => { flush(); return null; },
      power: (on) => {
        if (!on) { fill = 0; rx.reset(); left = null; startTimer?.(); startTimer = null; starting = false; receiving = false; if (chip.sd && io.has('sd')) io.wirePull('sd', null); return; }
        powerUp(io.nowUs());
      },
    };
  },
};

export const i2sMic = {
  type: 'i2s-mic', needs: ['i2s'], pins: ['bclk', 'ws', 'dout'], params: { channel: oneOf(['left', 'right'], 'left'), bits: int(8, 32, 24) }, actions: ['samples'],
  /* 样本是 16 位有符号 PCM（发送时按 bits 移位） */
  validate: { samples: actionArgs({ data: listOf(int(-32768, 32767), 'array of 16-bit signed PCM integers -32768..32767') }, { describe: true }) },
  observations: observe({number: 'queued sent'}),
  create(io) {
    const { bits } = io.params; const mine = CHANNELS[io.params.channel];
    const queue = []; let head = 0; let ws = null; let pending = false; let word = 0; let index = bits; let sent = 0;
    let wsVal = io.level('ws') === 1 ? 1 : 0;
    let lastDout;
    const driveDout = (v) => { if (v !== lastDout) { lastDout = v; io.drive('dout', v); } };
    const take = () => {
      if (head === queue.length) return 0;
      const sample = queue[head++] ?? 0;
      if (head === queue.length) { queue.length = 0; head = 0; }
      return sample;
    };
    const nextWord = () => { const s = take(); if (queue.length - head || s) sent++; return bits >= 16 ? s << (bits - 16) : s >> (16 - bits); };
    io.onPin('ws', (level) => { wsVal = level === 1 ? 1 : 0; });
    io.onPin('bclk', (level) => {
      if (level === 1) { if (wsVal !== ws) { ws = wsVal; pending = true; } return; }
      if (pending) { pending = false; index = 0; word = ws === mine ? nextWord() : 0; }
      if (ws !== mine || index >= bits) { driveDout(null); return; }
      driveDout((word >> (bits - 1 - index)) & 1);
      index++;
    });
    io.i2sHub()?.onRead((n) => { const out = new Array(n); for (let i = 0; i < n; i++) out[i] = take(); sent += n; return out; }, mine);
    return {
      state: () => ({ queued: queue.length - head, sent }),
      power: (on) => { if (!on) { queue.length = 0; head = 0; ws = null; lastDout = undefined; } },
      actions: { samples: ({ data }) => {
        if (head >= 4096 && head * 2 >= queue.length) { queue.splice(0, head); head = 0; }
        for (const s of data) queue.push(s);
      } },
    };
  },
};
