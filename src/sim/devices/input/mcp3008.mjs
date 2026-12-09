/**
 * [INPUT]: 依赖 ../define 的 chipsByParam、input、num、observe、observeInputs、oneOf、publisher、publishes；协议依据公开数据手册：
 *          Microchip《MCP3004/3008 2.7V 4-Channel/8-Channel 10-Bit A/D Converters with SPI Serial Interface》DS21295D（2008）§§4.1, 5.0, 6.1（Tables 5-1/5-2, Figs. 4-2, 5-1, 6-1）
 *          与 Microchip《MCP3204/3208 2.7V 4-Channel/8-Channel 12-Bit A/D Converters with SPI Serial Interface》DS21298E（2008）§§4.1, 5.0, 6.1（Tables 5-1/5-2, Figs. 4-2, 5-1, 6-1）。
 * [OUTPUT]: 对外提供 mcp3008（MCP3008 / MCP3004 / MCP3208 / MCP3204 SPI 10/12 位多通道 ADC）设备定义。
 * [POS]: sim/devices/input 的逐位 SPI SAR ADC 模型；chip 枚举通过 chipsBy 覆盖 4 款型号：
 *        - 忽略 CS 拉低后的前导 0，捕获第一个 1 作为起始位，随后 4 个上升沿依次锁存 SGL/DIFF 与 D2/D1/D0（4 通道型号按手册 Table 5-1 忽略 D2），再经 1 个采样时钟后在下降沿输出 1 位 Null=0 + 10/12 位 MSB-first 转换码 + LSB-first 镜像重复位 + 连续 0；
 *        - 同一套位状态机同时服务硬件 SPI（Mode 0/3，任意起始位对齐，如 3008 的 0x01+(0x80|ch<<4)+0x00 与 3208 的 (0x06|ch>>2)+(ch<<6)+0x00）与软件位翻转 SPI；Mode 1/2 计 unmodeled；
 *        - 支持单端（SGL=1）与伪差分（SGL=0，IN+ = ch, IN- = ch^1，负差钳 0），量化按理想传递函数 round(V_in / V_ref * 2^bits) 钳在 0..(2^bits-1)；
 *        - vref 与 ch0..ch7 均可通过电路参数与 set 动作动态调整，并导出 published 转换遥测。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { chipsByParam, input, num, observe, observeInputs, oneOf, publisher, publishes } from '../define.mjs';

const CHIPS = {
  mcp3008: { chips: ['MCP3008'], bits: 10, channels: 8 },
  mcp3004: { chips: ['MCP3004'], bits: 10, channels: 4 },
  mcp3208: { chips: ['MCP3208'], bits: 12, channels: 8 },
  mcp3204: { chips: ['MCP3204'], bits: 12, channels: 4 },
};

const CHANNEL_NAMES = Array.from({ length: 8 }, (_, i) => `ch${i}`);

const SET_PARAMS = {
  vref: input(num(0.25, 5.5, 3.3), 'V', 'Analog reference voltage VREF applied to the MCP300x/MCP320x ADC.'),
  ...Object.fromEntries(
    CHANNEL_NAMES.map((name, i) => [name, input(num(0, 5.5, 0), 'V', `Analog input voltage on channel CH${i}.`)]),
  ),
};

const OUTPUTS = publishes('adc', {
  lastChannel: ['number', 'Most recently sampled channel index (0..7, or -1 before the first conversion).'],
  lastDifferential: ['boolean', 'True when the most recent conversion used pseudo-differential mode (SGL/DIFF = 0).'],
  lastRaw: ['number', 'Quantized 10-bit or 12-bit digital output code from the most recent conversion.'],
  lastVolts: ['number', 'Sampled effective analog input voltage for the most recent conversion.', 'V'],
  conversions: ['number', 'Total number of SPI ADC conversions completed since power-up.'],
});

export const mcp3008 = {
  type: 'mcp3008',
  ...chipsByParam('chip', CHIPS),
  needs: ['spi'],
  pins: ['mosi', 'sck', 'cs'],
  optionalPins: ['miso'],
  actions: ['set'],
  params: {
    chip: oneOf(Object.keys(CHIPS), 'mcp3008'),
    ...SET_PARAMS,
  },
  setParams: SET_PARAMS,
  observations: [
    ...OUTPUTS,
    ...observeInputs(SET_PARAMS),
    ...observe({ string: 'chip', number: 'bits channels unmodeled' }),
  ],
  create(io) {
    const chipKey = io.params.chip;
    const spec = CHIPS[chipKey];
    const maxCode = (1 << spec.bits) - 1;
    const scale = 1 << spec.bits;
    const hasMiso = io.has('miso');
    const q = {
      vref: io.params.vref,
      ...Object.fromEntries(CHANNEL_NAMES.map((name) => [name, io.params[name]])),
    };
    const chVolts = new Float64Array(8);
    for (let i = 0; i < 8; i++) chVolts[i] = io.params[CHANNEL_NAMES[i]];
    const outBits = new Uint8Array(spec.bits * 2);

    let lastChannel = -1;
    let lastDifferential = false;
    let lastRaw = 0;
    let lastVolts = 0;
    let conversions = 0;
    let unmodeled = 0;

    let selected = io.level('cs') === 0;
    let phase = 'wait-start';
    let cmd = 0;
    let cmdCount = 0;
    let outIdx = 0;
    let dout = null;
    let bitBangActive = false;
    let modeWarned = false;
    let prevSck = io.level('sck');

    const releaseMiso = () => {
      if (hasMiso) io.drive('miso', null);
    };

    const resetFrame = () => {
      phase = 'wait-start';
      cmd = 0;
      cmdCount = 0;
      outIdx = 0;
      dout = null;
      bitBangActive = false;
      modeWarned = false;
      releaseMiso();
    };

    const sampleAndConvert = (sgl, d2d0) => {
      const chIdx = spec.channels === 4 ? (d2d0 & 3) : (d2d0 & 7);
      const pos = chVolts[chIdx];
      const neg = sgl ? 0 : chVolts[chIdx ^ 1];
      const vin = pos - neg;
      const raw = Math.max(0, Math.min(maxCode, Math.round((vin / q.vref) * scale)));

      /* DS21295D / DS21298E §5.0: Null(0) + MSB-first B[bits-1..0] + LSB-first repeat B[1..bits-1] */
      let idx = 0;
      outBits[idx++] = 0;
      for (let b = spec.bits - 1; b >= 0; b--) outBits[idx++] = (raw >> b) & 1;
      for (let b = 1; b < spec.bits; b++) outBits[idx++] = (raw >> b) & 1;
      outIdx = 0;

      lastChannel = chIdx;
      lastDifferential = !sgl;
      lastRaw = raw;
      lastVolts = +vin.toFixed(6);
      conversions++;
      io.mark();
    };

    const onRisingEdge = (mosiBit) => {
      switch (phase) {
        case 'wait-start':
          if (mosiBit === 1) {
            phase = 'cmd';
            cmd = 0;
            cmdCount = 0;
          }
          break;
        case 'cmd':
          cmd = (cmd << 1) | (mosiBit & 1);
          if (++cmdCount === 4) {
            sampleAndConvert((cmd >> 3) & 1, cmd & 7);
            phase = 'sample';
          }
          break;
        case 'sample':
          phase = 'shift';
          outIdx = 0;
          break;
        case 'shift':
          outIdx++;
          break;
      }
    };

    const onFallingEdge = () => {
      if (phase === 'shift') dout = outIdx < outBits.length ? outBits[outIdx] : 0;
      else dout = null;
    };

    io.spi({
      select(on) {
        selected = on;
        resetFrame();
        prevSck = io.level('sck');
      },
      byte(mosi, mode) {
        if (bitBangActive) return undefined;
        if ((mode === 1 || mode === 2) && !modeWarned) {
          modeWarned = true;
          unmodeled++;
          io.emit('unmodeled', { reason: 'MCP300x/MCP320x only supports SPI mode 0 and mode 3', mode });
          io.mark();
        }
        const tx = mosi ?? 0;
        let rx = 0;
        for (let i = 7; i >= 0; i--) {
          const misoBit = dout === 1 ? 1 : 0;
          rx = (rx << 1) | misoBit;
          onRisingEdge((tx >> i) & 1);
          onFallingEdge();
        }
        return rx;
      },
    });

    /* 软件位翻转 SPI（如 Adafruit_MCP3008 bit-bang）：逐沿采样 MOSI 并在下降沿驱动 MISO */
    io.onPin('sck', (level) => {
      if (level !== 0 && level !== 1) return;
      const was = prevSck;
      prevSck = level;
      if (!selected || level === was) return;
      if (level === 1) {
        bitBangActive = true;
        onRisingEdge(io.level('mosi') === 1 ? 1 : 0);
      } else {
        onFallingEdge();
        if (hasMiso) io.drive('miso', dout);
      }
    });

    const pubState = () => ({ lastChannel, lastDifferential, lastRaw, lastVolts, conversions });
    const state = () => ({
      lastChannel,
      lastDifferential,
      lastRaw,
      lastVolts,
      conversions,
      ...q,
      chip: chipKey,
      bits: spec.bits,
      channels: spec.channels,
      unmodeled,
    });

    return {
      state,
      publish: publisher(OUTPUTS, pubState),
      power(on) {
        selected = on && io.level('cs') === 0;
        resetFrame();
        prevSck = io.level('sck');
        if (on) {
          lastChannel = -1;
          lastDifferential = false;
          lastRaw = 0;
          lastVolts = 0;
        }
        io.mark();
      },
      actions: {
        set(args) {
          let changed = false;
          if (args.vref !== undefined) { q.vref = args.vref; changed = true; }
          for (let i = 0; i < 8; i++) {
            const name = CHANNEL_NAMES[i];
            if (args[name] !== undefined) { q[name] = chVolts[i] = args[name]; changed = true; }
          }
          if (changed) io.mark();
        },
      },
    };
  },
};

export default mcp3008;
