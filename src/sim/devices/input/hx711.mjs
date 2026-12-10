/**
 * [INPUT]: 依赖 ../define 的 int、num、oneOf。
 * [OUTPUT]: 对外提供 hx711（称重传感器 24 位 ADC）、hx710a / hx710b（单路差分 24 位 ADC，压力传感模块常用）设备定义。
 * [POS]: sim/devices/input 的时钟读出传感器族；三种芯片共用一个 PD_SCK/DOUT 读出引擎，型号差异全在 CHIPS 表与读数换算。
 *        依据 Avia Semiconductor（海芯科技）HX711 公开数据手册、HX710A/B 公开数据手册（中文版，LCSC C78447）与英文版 HX710 数据手册实现：
 *        DOUT 高 = 数据未就绪、低 = 就绪；PD_SCK 每个上升沿移出一位（MSB 先，二进制补码），第 25 个脉冲把 DOUT 拉高；
 *        第 25/26/27 个脉冲选下一次转换的输入：HX711 为 A/128、B/32、A/64，速率由 RATE 脚定 10 / 80 SPS；
 *        HX710 为差分 10 Hz、片内温度（A）或 DVDD−AVDD（B）40 Hz、差分 40 Hz，差分增益固定 128。
 *        PD_SCK 高电平超过 60 µs 掉电，回低后复位：HX711 回到 A/128；HX710 保留已进入下一转换周期的选择，
 *        选择当周期内就掉电时手册未说结果，本模型沿用上一次已生效的选择。拉高掉电的那个上升沿不算选择脉冲
 *        （读完 25 个脉冲后直接掉电不会变成第 26 个），所以“读一次、掉电、醒来”的省电循环保持原选择。上电一律回到第 25 个脉冲那一路。
 *        上电、复位后等 4 个转换周期建立（HX711 400 / 50 ms，HX710 400 / 100 ms）；换输入或速率后先等 4 个周期，
 *        再对齐到以复位时刻为原点的转换网格（手册没给转换相位），实际 4–5 个周期，如 HX710 从 40 Hz 回 10 Hz 为 400–500 ms。
 *        HX711 读数按电桥比例式：码 = 零点 + 灵敏度(V/V) × 载荷/量程 × 增益 × 2^24（激励即 AVDD，两者约掉）；
 *        HX710 差分读数：码 = 零点 + (V(inp)−V(inn)) / VREF × 128 × 2^24（满量程 ±0.5·VREF/128，VREF 5 V 时 ±20 mV）；
 *        第 26 个脉冲那一路手册没有给出码值换算（温度只有典型斜率且零点逐片不同），按原始码设定。超出满量程钳在 0x7FFFFF / 0x800000。
 *        没有精确边沿的引擎（ESP 替身）量不出高电平时长，不判掉电；移位只看边沿顺序，两种引擎相同。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { int, num, oneOf, inputs, observe } from '../define.mjs';

/* 建立时间是 4 个转换周期 */
const SETTLE_PERIODS = 4;
const POWER_DOWN_US = 60;
const MAX_CODE = 0x7fffff;
const MIN_CODE = -0x800000;
const BITS = 24;
const clamp = (code) => Math.min(MAX_CODE, Math.max(MIN_CODE, Math.round(code)));

/* 型号差异是数据。next：读完 24 位后的脉冲总数 → 下一次转换的输入；HX711 的输入不带 sps，速率由 RATE 脚定。
   wakeKeeps：掉电醒来是否保留已生效的选择（HX710 保留，HX711 复位到第 25 个脉冲那一路） */
const diff = (sps) => ({ channel: 'diff', gain: 128, sps });
const CHIPS = {
  hx711: { wakeKeeps: false, next: { 25: { channel: 'A', gain: 128 }, 26: { channel: 'B', gain: 32 }, 27: { channel: 'A', gain: 64 } } },
  hx710a: { wakeKeeps: true, next: { 25: diff(10), 26: { channel: 'temperature', sps: 40 }, 27: diff(40) } },
  hx710b: { wakeKeeps: true, next: { 25: diff(10), 26: { channel: 'dvdd-avdd', sps: 40 }, 27: diff(40) } },
};

/* PD_SCK / DOUT 读出引擎：就绪网格、逐位移出、选下一次输入、掉电与复位；convert(输入) 给码，onRead 收一次完整读数 */
function clockedAdc(io, { next, wakeKeeps }, { sps, convert, onRead }) {
  const n25 = next[25]; const n26 = next[26]; const n27 = next[27];
  const preciseEdges = io.preciseEdges;
  const periodOf = (input) => 1e6 / (input.sps ?? sps);
  let input = n25; let startInput = input; let prior = input; let heldInput = input;
  let gridAt = 0; let commitAt = 0; let word = 0; let pulses = 0;
  let ready = false; let down = false; let sckHigh = false; let doutLevel = -1;
  let raw = null; let reads = 0; let pending = null; let downTimer = null;

  const driveDout = (v) => { if (v !== doutLevel) { doutLevel = v; io.drive('dout', v); } };
  const cancel = () => { pending?.(); downTimer?.(); pending = null; downTimer = null; };
  const markReady = () => { pending = null; pulses = 0; ready = true; driveDout(0); };
  /* 转换落在以复位时刻为原点的周期网格上；tickAfter 是 t 之后的第一个周期边界 */
  const tickAfter = (t, periodUs) => gridAt + (Math.floor((t - gridAt) / periodUs) + 1) * periodUs;
  const scheduleReady = (settle) => {
    const now = io.nowUs(); const periodUs = periodOf(input);
    const at = tickAfter(settle ? now + SETTLE_PERIODS * periodUs : now, periodUs);
    pending?.();
    pending = io.after(at - now, markReady);
  };
  const reset = (from) => {
    cancel();
    input = from; prior = from; pulses = 0; ready = false; down = false; gridAt = io.nowUs(); commitAt = gridAt;
    driveDout(1);
    pending = io.after(SETTLE_PERIODS * periodOf(input), markReady);
  };
  /* 拉高掉电的那个上升沿只是被当成脉冲移过一位，不算选择：保留选择的型号退回这个沿之前的选择（held），
     新选择还在当前转换周期内（未到 commitAt）就掉电，退回上一次已生效的；HX711 醒来一律复位，不必退 */
  const onPowerDown = () => {
    cancel(); down = true; ready = false; driveDout(1);
    if (wakeKeeps) input = io.nowUs() >= commitAt ? heldInput : prior;
  };
  const wake = () => reset(wakeKeeps ? input : n25);

  const shiftOut = () => {
    const p = ++pulses;
    if (p <= BITS) {
      if (p === 1) { startInput = input; word = clamp(convert(input)) & 0xffffff; }
      driveDout((word >> (BITS - p)) & 1);
      return;
    }
    if (p === BITS + 1) {
      ready = false; driveDout(1);
      raw = word & 0x800000 ? word - 0x1000000 : word; reads++;
      onRead(raw, startInput, reads);
      input = n25;
    } else if (p === 26) input = n26;
    else if (p === 27) input = n27;
  };
  const rise = () => {
    if (preciseEdges) { heldInput = input; downTimer = io.after(POWER_DOWN_US, onPowerDown); }
    if (ready || pulses > 0) shiftOut();
  };
  const fall = () => {
    if (downTimer) { downTimer(); downTimer = null; }
    if (down) { wake(); return; }
    if (pulses <= BITS) return;
    const changed = input !== startInput;
    /* 新选择到当前转换周期结束才算生效；之前就掉电，醒来沿用上一次的 */
    if (changed) { prior = startInput; commitAt = tickAfter(io.nowUs(), periodOf(startInput)); }
    scheduleReady(changed);
  };
  io.onPin('sck', (level) => {
    const high = level === 1;
    if (high === sckHigh) return;
    sckHigh = high;
    if (high) rise(); else fall();
  });
  reset(n25);

  return {
    status: () => ({ raw, reads, input, poweredDown: down }),
    power: (on) => { sckHigh = false; if (on) reset(n25); else { doutLevel = -1; cancel(); } },
  };
}

const MASS = num(-1e6, 1e6, 0);
const HX710_INPUTS = { mv: num(-1000, 1000, 0), kPa: num(-1000, 1000, 0), aux: int(MIN_CODE, MAX_CODE, 0) };
const HX710_CHIPS = { hx710a: ['HX710A'], hx710b: ['HX710B'] };

export const hx711 = {
  type: 'hx711', chips: ['HX711'], needs: ['gpio-out', 'gpio-in'], pins: ['dout', 'sck'], actions: ['set'],
  observations: observe({number: 'grams raw reads gain', boolean: 'poweredDown', string: 'channel'}, {grams: 'g'}),
  setParams: inputs({ grams: MASS }, { grams: ['g', 'Applied load mass.'] }),
  params: {
    grams: MASS, capacity: num(1, 1e7, 1000), sensitivity: num(0.1, 10, 1),
    offset: int(MIN_CODE, MAX_CODE, 0), channel: oneOf(['A', 'B'], 'A'), rate: oneOf(['10', '80'], '10'),
  },
  create(io) {
    const { capacity, sensitivity, offset, channel: wired } = io.params;
    let grams = io.params.grams;
    const adc = clockedAdc(io, CHIPS.hx711, {
      sps: Number(io.params.rate),
      convert: (input) => (input.channel === wired ? offset + (sensitivity / 1000) * (grams / capacity) * input.gain * (1 << BITS) : 0),
      onRead: (raw, from, reads) => io.emit('read', { grams, raw, channel: from.channel, gain: from.gain, reads }),
    });
    return {
      state: () => { const { raw, reads, input, poweredDown } = adc.status(); return { grams, raw, reads, channel: input.channel, gain: input.gain, poweredDown }; },
      power: adc.power,
      actions: { set: (a) => { if (a.grams !== undefined) grams = Number(a.grams); } },
    };
  },
};

/* HX710A/B：mv 是 V(inp)−V(inn)，也支持物理气压 kPa（按桥式传感器灵敏度 mvPerKpa 换算，常见 0–40 kPa 模块 5 V 激励典型 0.5 mV/kPa）；aux 是第 26 个脉冲那一路（A 温度、B DVDD−AVDD）的原始码 */
const hx710 = (type) => ({
  type, chips: HX710_CHIPS[type], needs: ['gpio-out', 'gpio-in'], pins: ['dout', 'sck'], actions: ['set'],
  observations: observe({number: 'mv kPa aux raw reads sps', boolean: 'poweredDown', string: 'channel'}, {mv: 'mV', kPa: 'kPa', aux: 'counts', sps: 'samples/s'}),
  params: { ...HX710_INPUTS, vref: num(1.8, 5.5, 5), mvPerKpa: num(0, 100, 0.5), offset: int(MIN_CODE, MAX_CODE, 0) },
  setParams: inputs(HX710_INPUTS, {
    mv: ['mV', 'Differential voltage V(IN+) minus V(IN−).'],
    kPa: ['kPa', 'Gauge pressure applied to the bridge sensor (converted via mvPerKpa).'],
    aux: ['counts', 'Auxiliary conversion code (temperature on HX710A, DVDD minus AVDD on HX710B).'],
  }),
  create(io) {
    const { vref, mvPerKpa, offset } = io.params;
    let { mv, kPa, aux } = io.params;
    if (mv === 0 && kPa !== 0) mv = kPa * mvPerKpa;
    else if (kPa === 0 && mv !== 0 && mvPerKpa > 0) kPa = mv / mvPerKpa;
    const adc = clockedAdc(io, CHIPS[type], {
      convert: (input) => (input.channel === 'diff' ? offset + (mv / 1000 / vref) * input.gain * (1 << BITS) : aux),
      onRead: (raw, from, reads) => io.emit('read', { mv, kPa, raw, channel: from.channel, sps: from.sps, reads }),
    });
    return {
      state: () => { const { raw, reads, input, poweredDown } = adc.status(); return { mv, kPa, aux, raw, reads, channel: input.channel, sps: input.sps, poweredDown }; },
      power: adc.power,
      actions: {
        set: (a) => {
          if (a.mv !== undefined) {
            mv = Number(a.mv);
            if (a.kPa === undefined) kPa = mvPerKpa > 0 ? mv / mvPerKpa : 0;
          }
          if (a.kPa !== undefined) {
            kPa = Number(a.kPa);
            if (a.mv === undefined) mv = kPa * mvPerKpa;
          }
          if (a.aux !== undefined) aux = Number(a.aux);
        },
      },
    };
  },
});

export const hx710a = hx710('hx710a');
export const hx710b = hx710('hx710b');
