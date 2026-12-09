/**
 * [INPUT]: 依赖 ../define 的 num、orModel、observe，./i2s 的 listenI2s（DACDAT 的引脚解码与固件替身枢纽）。
 * [OUTPUT]: 对外提供 wm8960（Wolfson/Cirrus WM8960 立体声编解码器，I2C 0x1A，可选 I2S 播放口 bclk/ws/din）设备定义。
 * [POS]: sim/devices/audio 的编解码器；依据 Wolfson《WM8960》Production Data, August 2013, Rev 4.2 实现：
 *        控制口（Control Interface 节、Figure 37）：器件地址 0011010（7 位 0x1A，“0x34h”是带写位的 8 位形式），只能写：R/W = 1 的读头不应答
 *        （“If the address is not recognised or the R/W bit is '1', the WM8960 returns to the idle condition”）；控制字 16 位 =
 *        7 位寄存器地址（B15..B9）+ 9 位数据（B8..B0），两个字节各应答一次，收完一组即回空闲——同一事务里的第三个字节不应答、只写了一个字节就 STOP 的不生效（两者计 ignored）。
 *        寄存器（Register Map 与 Register Bits by Address，第 67–82 页）：R0..R55 的复位值取寄存器表 default 列；R15 写任何值复位全部寄存器；
 *        保留寄存器 R12–R14、R30、R31、R35、R36、R50 与 R55 之后的地址不在手册定义里，写入计 unmodeled、不改状态；字段的保留取值
 *        （ADCDIV/DACDIV 111、SYSCLKDIV 01/11、DACCOMP/ADCCOMP 01、VSEL 00、GPIOSEL 001、ADC_ALC_SR 11x、DCGAIN/ACGAIN 11x）计 unmodeled，解码给 null；
 *        PLLN 手册写“Use values greater than 5 and less than 13”，之外的值计 unmodeled（照公式给频率）。
 *        音量更新位（IPVU R0/R1、OUT1VU R2/R3、DACVU R10/R11、ADCVU R21/R22、SPKVU R40/R41）：写 1 时左右两路同时更新为各自最近写入的值，
 *        写 0 只存不生效（“Writing a 1 to this bit will cause left and right … volumes to be updated”；LINMUTE 的说明“IPVU must be set to un-mute”，静音位随同锁存）。
 *        零交叉（xZC）只照存：没有模拟信号可判过零，新增益在更新位写入时生效。
 *        音量换算：输入 PGA −17.25 + 0.75·code dB；耳机/喇叭 code − 121 dB（0x30 = −73 dB，≤ 0x2F 模拟静音 → null）；DAC 数字 (code − 255)/2 dB（0 = 数字静音 → null）；
 *        ADC 数字 (code − 195)/2 dB（0 → null）；麦克风升压 0/13/20/29 dB；LIN2/LIN3BOOST 0 = 静音、(code − 5)·3 dB；输出混音器支路 −3·code dB；喇叭 DC/AC 升压表 51。
 *        时钟（Clocking and Sample Rates 节、表 39/44/45）：SYSCLK = (CLKSEL ? PLL 输出 : MCLK) / SYSCLKDIV；PLL 输出 = f2 / 4（固定四分频），
 *        f2 = MCLK / PLLPRESCALE × R，R = PLLN + PLLK / 2^24（SDM = 0“Integer mode”时只取 PLLN）；PLL 未开（PLLEN = 0）时选 PLL 没有 SYSCLK；
 *        DIGENB = 1 关掉主时钟，SYSCLK 报 null。DAC/ADC 采样率 = SYSCLK / (DACDIV/ADCDIV 系数 × 256)；主模式 BCLK = SYSCLK / BCLKDIV；D 类开关时钟 = SYSCLK / DCLKDIV。
 *        MCLK 由板上晶振决定，手册没有缺省值：参数 mclkHz 不给时为 null，所有频率报 null（只给配置，不编频率）。
 *        播放口（Digital Audio Interface）：bclk/ws（DACLRC）/din（DACDAT）可选接线，样本经 listenI2s 收下（引脚解码按 WL 字长，枢纽是固件替身送来的样本）；
 *        只建 I2S 格式（FORMAT = 10，复位值）下的从模式接收：其他格式（右对齐、左对齐、DSP）或主模式（MS = 1，时钟由本片产生）下收到音频计 unmodeled、不计入。
 *        I2S 是 MSB 对齐，字长不一致只影响低位分辨率，电平不变，所以不另比对固件字长。DLRSWAP 交换左右；单声道配置（声道数 1）的样本给左右两路。
 *        audio 统计：received 是总线上收到的样本数；left/right 只在该路 DAC 可出声时计入（VREF、DAC 上电、DACMU = 0、该路 DAC 音量不是数字静音），
 *        peak 是送进 DAC 的数字样本电平（音量之前，16 位满量程 32767），signal = 任一路 peak > 0；rateHz 是总线上实际的帧率（枢纽为固件配置的采样率）。
 *        不建模：ADC 录音一侧（ADCDAT/ADCLRC 不驱动）、ALC/噪声门/3D/去加重等数字处理、DMONOMIX 混音、模拟输出电平、耳机检测、GPIO1、上电时序与防爆音。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { num, observe, orModel } from '../define.mjs';
import { listenI2s } from './i2s.mjs';

const ADDRESS = 0x1a;
const LAST_REGISTER = 0x37;
const RESET_REGISTER = 0x0f;
/* 寄存器表 default 列（R15 是复位命令，没有存储值） */
const DEFAULTS = [
  0x097, 0x097, 0x000, 0x000, 0x000, 0x008, 0x000, 0x00a, 0x1c0, 0x000, 0x0ff, 0x0ff, 0x000, 0x000, 0x000, 0x000,
  0x000, 0x07b, 0x100, 0x032, 0x000, 0x0c3, 0x0c3, 0x1c0, 0x000, 0x000, 0x000, 0x000, 0x000, 0x000, 0x000, 0x000,
  0x100, 0x100, 0x050, 0x050, 0x050, 0x050, 0x000, 0x000, 0x000, 0x000, 0x040, 0x000, 0x000, 0x050, 0x050, 0x000,
  0x002, 0x037, 0x04d, 0x080, 0x008, 0x031, 0x026, 0x0e9,
];
const RESERVED = new Set([0x0c, 0x0d, 0x0e, 0x1e, 0x1f, 0x23, 0x24, 0x32]);
/* 音量更新位所在的左右成对寄存器 */
const VU_PAIRS = [[0x00, 0x01], [0x02, 0x03], [0x0a, 0x0b], [0x15, 0x16], [0x28, 0x29]];
const PAIR_OF = new Map(VU_PAIRS.flatMap((pair) => pair.map((reg) => [reg, pair])));
const VU = 0x100;
/* 字段的保留取值：[寄存器, 位移, 掩码, 保留值, 字段名] */
const RESERVED_FIELDS = [
  [0x04, 6, 7, [7], 'ADCDIV'], [0x04, 3, 7, [7], 'DACDIV'], [0x04, 1, 3, [1, 3], 'SYSCLKDIV'],
  [0x09, 3, 3, [1], 'DACCOMP'], [0x09, 1, 3, [1], 'ADCCOMP'], [0x17, 6, 3, [0], 'VSEL'], [0x30, 4, 7, [1], 'GPIOSEL'],
  [0x1b, 0, 7, [6, 7], 'ADC_ALC_SR'], [0x33, 3, 7, [6, 7], 'DCGAIN'], [0x33, 0, 7, [6, 7], 'ACGAIN'],
];
const RESERVED_FIELDS_BY_REG = new Array(LAST_REGISTER + 1).fill(null);
for (const entry of RESERVED_FIELDS) {
  const reg = entry[0];
  (RESERVED_FIELDS_BY_REG[reg] ??= []).push(entry);
}

const RATE_DIV = [1, 1.5, 2, 3, 4, 5.5, 6, null];
const BCLK_DIV = [1, 1.5, 2, 3, 4, 5.5, 6, 8, 11, 12, 16, 22, 24, 32, 32, 32];
const DCLK_DIV = [1.5, 2, 3, 4, 6, 8, 12, 16];
const SPEAKER_BOOST_DB = [0, 2.1, 2.9, 3.6, 4.5, 5.1, null, null];
const MIC_BOOST_DB = [0, 13, 20, 29];
const WORD_LENGTH = [16, 20, 24, 32];
const FORMATS = ['right-justified', 'left-justified', 'i2s', 'dsp'];
const COMPANDING = ['off', null, 'u-law', 'a-law'];
const VMID = ['off', '2x50k', '2x250k', '2x5k'];
const SPEAKERS = ['off', 'left', 'right', 'both'];
const FORMAT_I2S = 2;

const bit = (v, n) => ((v >> n) & 1) === 1;
const field = (v, shift, mask) => (v >> shift) & mask;
const round3 = (hz) => (hz === null ? null : Math.round(hz * 1000) / 1000);
const outDb = (code) => (code >= 0x30 ? code - 121 : null);
const dacDb = (code) => (code ? (code - 255) / 2 : null);
const adcDb = (code) => (code ? (code - 195) / 2 : null);
const boostDb = (code) => (code ? (code - 5) * 3 : null);

/* 时钟树：mclkHz 不知道、主时钟关掉、选了没开的 PLL、预分频取保留值时，下游频率都是 null */
function clocking(r, mclkHz) {
  const prescale = bit(r[0x34], 4) ? 2 : 1; const n = field(r[0x34], 0, 15); const fractional = bit(r[0x34], 5);
  const k = (field(r[0x35], 0, 0xff) << 16) | (field(r[0x36], 0, 0xff) << 8) | field(r[0x37], 0, 0xff);
  const pllOn = bit(r[0x1a], 0);
  const ratio = n + (fractional ? k / 2 ** 24 : 0);
  const f2Hz = mclkHz !== null && pllOn ? (mclkHz / prescale) * ratio : null;
  const pllOutHz = f2Hz === null ? null : f2Hz / 4;
  const source = bit(r[0x04], 0) ? 'pll' : 'mclk';
  const sysDiv = [1, null, 2, null][field(r[0x04], 1, 3)];
  const root = source === 'pll' ? pllOutHz : mclkHz;
  const sysclkHz = root === null || sysDiv === null || bit(r[0x19], 0) ? null : root / sysDiv;
  const over = (div) => (sysclkHz === null || div === null ? null : sysclkHz / div);
  const dacDiv = RATE_DIV[field(r[0x04], 3, 7)]; const adcDiv = RATE_DIV[field(r[0x04], 6, 7)];
  return {
    mclkHz, source, sysclkDivider: sysDiv, masterClockEnabled: !bit(r[0x19], 0),
    pll: { enabled: pllOn, prescale, n, k, fractional, f2Hz: round3(f2Hz), outHz: round3(pllOutHz) },
    sysclkHz: round3(sysclkHz),
    dacRateHz: round3(over(dacDiv === null ? null : dacDiv * 256)), adcRateHz: round3(over(adcDiv === null ? null : adcDiv * 256)),
    bclkHz: bit(r[0x07], 6) ? round3(over(BCLK_DIV[field(r[0x08], 0, 15)])) : null,
    classDHz: round3(over(DCLK_DIV[field(r[0x08], 6, 7)])),
  };
}

function power(r) {
  const p1 = r[0x19]; const p2 = r[0x1a]; const p3 = r[0x2f];
  return {
    vmid: VMID[field(p1, 7, 3)], vref: bit(p1, 6), ainL: bit(p1, 5), ainR: bit(p1, 4), adcL: bit(p1, 3), adcR: bit(p1, 2), micBias: bit(p1, 1),
    dacL: bit(p2, 8), dacR: bit(p2, 7), lout1: bit(p2, 6), rout1: bit(p2, 5), spkL: bit(p2, 4), spkR: bit(p2, 3), out3: bit(p2, 1), pll: bit(p2, 0),
    lmic: bit(p3, 5), rmic: bit(p3, 4), lomix: bit(p3, 3), romix: bit(p3, 2),
  };
}

const inputPath = (path, boost) => ({
  n1: bit(path, 8), p3: bit(path, 7), p2: bit(path, 6), micBoostDb: MIC_BOOST_DB[field(path, 4, 3)], pgaToBoost: bit(path, 3),
  input3BoostDb: boostDb(field(boost, 4, 7)), input2BoostDb: boostDb(field(boost, 1, 7)),
});
const outputMixer = (mix, bypass) => ({
  dac: bit(mix, 8), input3: bit(mix, 7), input3Db: -3 * field(mix, 4, 7), boost: bit(bypass, 7), boostDb: -3 * field(bypass, 4, 7),
});

function routing(r) {
  return {
    leftInput: inputPath(r[0x20], r[0x2b]), rightInput: inputPath(r[0x21], r[0x2c]),
    leftOutputMixer: outputMixer(r[0x22], r[0x2d]), rightOutputMixer: outputMixer(r[0x25], r[0x2e]),
    monoMixer: { left: bit(r[0x26], 7), right: bit(r[0x27], 7), db: bit(r[0x2a], 6) ? -6 : 0 },
    speakers: SPEAKERS[field(r[0x31], 6, 3)], loopback: bit(r[0x09], 0), dacMonoMix: bit(r[0x17], 4), adcDataSelect: field(r[0x17], 2, 3),
  };
}

/* 生效的音量取自更新位锁存后的值（applied），零交叉位与其余控制位取当前寄存器 */
function volume(r, a) {
  return {
    inputPga: { left: -17.25 + 0.75 * field(a[0x00], 0, 0x3f), right: -17.25 + 0.75 * field(a[0x01], 0, 0x3f) },
    inputMute: { left: bit(a[0x00], 7), right: bit(a[0x01], 7) },
    headphone: { left: outDb(field(a[0x02], 0, 0x7f)), right: outDb(field(a[0x03], 0, 0x7f)) },
    speaker: { left: outDb(field(a[0x28], 0, 0x7f)), right: outDb(field(a[0x29], 0, 0x7f)) },
    dac: { left: dacDb(field(a[0x0a], 0, 0xff)), right: dacDb(field(a[0x0b], 0, 0xff)) },
    adc: { left: adcDb(field(a[0x15], 0, 0xff)), right: adcDb(field(a[0x16], 0, 0xff)) },
    dacSoftMute: bit(r[0x05], 3), dacAttenuate6dB: bit(r[0x05], 7),
    speakerBoost: { dcDb: SPEAKER_BOOST_DB[field(r[0x33], 3, 7)], acDb: SPEAKER_BOOST_DB[field(r[0x33], 0, 7)] },
  };
}

function audioInterface(r) {
  return {
    format: FORMATS[field(r[0x07], 0, 3)], wordLength: WORD_LENGTH[field(r[0x07], 2, 3)], master: bit(r[0x07], 6),
    bclkInverted: bit(r[0x07], 7), lrPolarity: bit(r[0x07], 4), dacSwap: bit(r[0x07], 5), adcSwap: bit(r[0x07], 8),
    wordLength8: bit(r[0x09], 5), dacCompanding: COMPANDING[field(r[0x09], 3, 3)], adcCompanding: COMPANDING[field(r[0x09], 1, 3)],
    adclrcGpio: bit(r[0x09], 6), tristate: bit(r[0x18], 3),
  };
}

const PARAMS = {
  mclkHz: { ...orModel(num(1, 30e6), 'MCLK frequency in Hz from the board oscillator (the datasheet has no default; MCLK cycle time ≥ 33.33 ns); null = unknown, all clock rates report null'), unit: 'Hz' },
};

export const wm8960 = {
  type: 'wm8960', chips: ['WM8960'], needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: ['bclk', 'ws', 'din'], params: PARAMS,
  observations: observe({
    array: 'registers', object: 'power routing volume interface clocking audio', number: 'writes readAttempts ignored unmodeled',
  }),
  create(io) {
    const regs = DEFAULTS.slice(); const applied = DEFAULTS.slice();
    let writes = 0; let readAttempts = 0; let ignored = 0; let unmodeled = 0;
    let index = 0; let first = 0;
    const reportedCapture = new Set();
    const audio = { received: 0, rateHz: null, left: { samples: 0, peak: 0 }, right: { samples: 0, peak: 0 } };
    let cachedCaptureProblem = null;
    let cachedSwap = false;
    let cachedDacLive0 = false;
    let cachedDacLive1 = false;
    let cachedBits = WORD_LENGTH[field(regs[0x07], 2, 3)];
    const syncAudioCache = () => {
      cachedCaptureProblem = bit(regs[0x07], 6)
        ? 'master mode (WM8960 generating BCLK/LRCLK) is not modeled for audio capture'
        : field(regs[0x07], 0, 3) !== FORMAT_I2S
          ? `audio interface format ${FORMATS[field(regs[0x07], 0, 3)]} is not modeled for audio capture`
          : null;
      cachedSwap = bit(regs[0x07], 5);
      const commonLive = bit(regs[0x19], 6) && !bit(regs[0x05], 3);
      cachedDacLive0 = commonLive && bit(regs[0x1a], 8) && (applied[0x0a] & 0xff) !== 0;
      cachedDacLive1 = commonLive && bit(regs[0x1a], 7) && (applied[0x0b] & 0xff) !== 0;
      cachedBits = WORD_LENGTH[field(regs[0x07], 2, 3)];
    };
    syncAudioCache();
    const report = (reason, detail = {}) => { unmodeled++; io.emit('unmodeled', { reason, ...detail }); };
    const reset = () => { for (let i = 0; i < DEFAULTS.length; i++) { regs[i] = DEFAULTS[i]; applied[i] = DEFAULTS[i]; } reportedCapture.clear(); syncAudioCache(); };

    const write = (reg, value) => {
      if (reg === RESET_REGISTER) { reset(); return; }
      if (reg > LAST_REGISTER || RESERVED.has(reg)) {
        report(reg > LAST_REGISTER ? 'register is not in the datasheet register map' : 'reserved register', { register: reg, value });
        return;
      }
      regs[reg] = value;
      const pair = PAIR_OF.get(reg);
      if (pair && value & VU) for (const r of pair) applied[r] = regs[r];
      const checks = RESERVED_FIELDS_BY_REG[reg];
      if (checks) {
        for (let i = 0; i < checks.length; i++) {
          const [, shift, mask, values, name] = checks[i];
          const v = field(value, shift, mask);
          if (values.includes(v)) report('reserved field value', { register: reg, field: name, value: v });
        }
      }
      if (reg === 0x34 && (field(value, 0, 15) <= 5 || field(value, 0, 15) >= 13)) report('PLLN outside the datasheet range 6..12', { register: reg, field: 'PLLN', value: field(value, 0, 15) });
      reportedCapture.clear();
      syncAudioCache();
    };

    io.i2c(ADDRESS, {
      /* 只能写：读头不应答（手册：R/W = 1 时回到空闲） */
      accept: (isWrite) => { if (!isWrite) readAttempts++; return isWrite; },
      begin: () => { index = 0; },
      write(byte) {
        index++;
        if (index === 1) { first = byte; return true; }
        if (index === 2) { writes++; write(first >> 1, ((first & 1) << 8) | byte); return true; }
        if (index === 3) ignored++;
        return false;
      },
      end: () => { if (index === 1) ignored++; },
    });

    /* DAC 一路能出声：VREF、该路 DAC 上电、没有软静音、数字音量不是静音（由 syncAudioCache 在寄存器写入时刷新） */
    const rx = listenI2s(io, {
      bits: () => cachedBits,
      onRate: (hz) => { audio.rateHz = hz; },
      onSample: (value, slot, channels) => {
        audio.received++;
        if (cachedCaptureProblem !== null) {
          if (!reportedCapture.has(cachedCaptureProblem)) { reportedCapture.add(cachedCaptureProblem); report(cachedCaptureProblem); }
          return;
        }
        const abs = value < 0 ? -value : value;
        if (channels === 1) {
          if (cachedDacLive0) { audio.left.samples++; if (abs > audio.left.peak) audio.left.peak = abs; }
          if (cachedDacLive1) { audio.right.samples++; if (abs > audio.right.peak) audio.right.peak = abs; }
          return;
        }
        const swapped = cachedSwap ? 1 - slot : slot;
        if (swapped === 0) {
          if (cachedDacLive0) { audio.left.samples++; if (abs > audio.left.peak) audio.left.peak = abs; }
        } else if (swapped === 1) {
          if (cachedDacLive1) { audio.right.samples++; if (abs > audio.right.peak) audio.right.peak = abs; }
        }
      },
    });

    return {
      state: () => ({
        registers: regs.slice(), power: power(regs), routing: routing(regs), volume: volume(regs, applied), interface: audioInterface(regs),
        clocking: clocking(regs, io.params.mclkHz),
        audio: { ...audio, left: { ...audio.left }, right: { ...audio.right }, signal: audio.left.peak > 0 || audio.right.peak > 0 },
        writes, readAttempts, ignored, unmodeled,
      }),
      power: (on) => { rx.reset(); index = 0; if (on) reset(); },
    };
  },
};
