/**
 * [INPUT]: 依赖 ../define 的 num、inputs、observe、actionArgs、listOf。
 * [OUTPUT]: 对外提供 analog 设备定义（set、play {rate: Hz, samples: 伏特数组}）：电位器、模拟传感器、模拟麦克风共用。
 * [POS]: sim/devices/input 的模拟输入；把电压写进引擎 ADC，play 按采样率在仿真时间线上回放波形。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { actionArgs, listOf, num, inputs, observe } from '../define.mjs';

const ANALOG_INPUTS = { volts: num(0, 5, 0) };
/* play 的每个样本与 set 的 volts 同一量程；采样率 > 0（回放间隔 1e6 / rate 微秒，最快 1 µs 一个样本） */
const PLAY_ARGS = {
  rate: { ...num(Number.MIN_VALUE, 1_000_000), hint: 'sample rate in Hz, > 0 and <= 1000000' },
  samples: listOf(ANALOG_INPUTS.volts, `array of volts ${ANALOG_INPUTS.volts.hint}`),
};

export const analog = {
  type: 'analog', needs: ['adc'], pins: ['pin'], params: ANALOG_INPUTS, actions: ['set', 'play'],
  observations: observe({number: 'volts played'}, {volts: 'V'}),
  validate: { play: actionArgs(PLAY_ARGS) },
  setParams: inputs(ANALOG_INPUTS, { volts: ['V', 'Voltage applied to the MCU analog input.', { required: true }] }),
  create(io) {
    let volts = io.params.volts; let played = 0; let cancel = null;
    const set = (v) => { volts = v; io.analog('pin', v); };
    const stop = () => { cancel?.(); cancel = null; };
    const play = (samples, periodUs, i = 0) => {
      if (i >= samples.length) { cancel = null; return; }
      set(samples[i]); played++;
      cancel = io.after(periodUs, () => play(samples, periodUs, i + 1));
    };
    io.analog('pin', volts);
    return {
      state: () => ({ volts, played }),
      power: (on) => { if (!on) stop(); else io.analog('pin', volts); },
      actions: {
        set: ({ volts: v }) => { stop(); set(Number(v)); },
        play: ({ rate, samples }) => { stop(); play(samples, 1e6 / rate); },
      },
    };
  },
};
