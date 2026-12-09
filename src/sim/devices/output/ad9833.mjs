/**
 * [INPUT]: 依赖 ../define 的 num、observe、publishes、publisher。
 * [OUTPUT]: 对外提供 ad9833（Analog Devices AD9833 可编程波形发生器，三线 SPI 只写）设备定义。
 * [POS]: sim/devices/output 的 DDS；依据 Analog Devices《AD9833 Low Power, 12.65 mW, 2.3 V to 5.5 V, Programmable Waveform Generator》Data Sheet Rev. G 实现：
 *        串行接口（Serial Interface 节、图 4）：FSYNC 低有效（接线名 cs），SCLK 下降沿移入 16 位字、MSB 在前；FSYNC 保持低可连续写多字；
 *        SCLK 在 FSYNC 下降时必须为高（t11），下降沿采样 → SPI 模式 2（主流库 AD9833 / MD_AD9833 都用 SPI_MODE2）；只有 SDATA，没有读回。
 *        D15 D14 选寄存器（表 5、表 8、表 12）：00 控制字，01 FREQ0，10 FREQ1，11 相位（D13 选 PHASE0/PHASE1，D11..D0 为 12 位）。
 *        控制字（表 6、图 24）：D13 B28、D12 HLB、D11 FSELECT、D10 PSELECT、D8 RESET、D7 SLEEP1、D6 SLEEP12、D5 OPBITEN、D3 DIV2、D1 MODE；D9、D4、D2、D0 保留须为 0。
 *        频率寄存器 28 位：B28 = 1 时同一地址连续两次写入，先 14 位 LSB、后 14 位 MSB，两字到齐才写入寄存器（表 9，从不出现中间值）；
 *        B28 = 0 时按 HLB 单独改高 14 位或低 14 位（表 10、表 11）。
 *        输出（Frequency and Phase Registers 节、表 15）：f = fMCLK / 2^28 × FREQREG，相位偏移 2π / 4096 × PHASEREG；
 *        OPBITEN 0、MODE 0 正弦，OPBITEN 0、MODE 1 三角，OPBITEN 1、MODE 0、DIV2 1 为 DAC 数据 MSB（方波，频率 f），DIV2 0 为 MSB/2（方波，f / 2），
 *        OPBITEN 1、MODE 1 保留。RESET = 1 内部寄存器清零、输出中点（表 13），不清相位/频率/控制寄存器；SLEEP1 关内部时钟、DAC 输出停在当前值，
 *        SLEEP12 关 DAC（表 14；方波由 MSB 直出，不受 SLEEP12 影响）。
 *        上电（Powering Up 节）：寄存器内容无效、须由用户写入——没写过的频率/相位/控制在 state 里为 null，不编造上电值。
 *        MCLK 频率由板上振荡器决定，手册没有缺省值，参数 mclkHz 必填（规格表 fMCLK 最大 25 MHz）。
 *        计 unmodeled 并发事件（HOST_CONTRACT §9.1）：保留控制位置 1、OPBITEN 1 + MODE 1 的保留输出、B28 两字之间换了地址或插入别的字、
 *        FSYNC 在 16 位字中途拉高（手册只允许第 16 个下降沿之后）、MCU 外设不是模式 2（采样沿与 t11 不符）。这些字的处理：保留位照存、半字丢弃、模式不符照样译码。
 *        不建模：模拟输出电压与幅度（典型 0.6 V p-p）、7–8 个 MCLK 的写入延迟（25 MHz 下 < 0.4 µs）、SFDR/噪声、MCLK 引脚本身。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { num, observe, publishes, publisher } from '../define.mjs';

const BIT = { B28: 1 << 13, HLB: 1 << 12, FSELECT: 1 << 11, PSELECT: 1 << 10, RESET: 1 << 8, SLEEP1: 1 << 7, SLEEP12: 1 << 6, OPBITEN: 1 << 5, DIV2: 1 << 3, MODE: 1 << 1 };
const RESERVED = (1 << 9) | (1 << 4) | (1 << 2) | 1;
const LOW14 = 0x3fff;
const SPI_MODE = 2;
const TWO28 = 2 ** 28;

const OUTPUTS = publishes('output', {
  waveform: ['string', 'Output selected by OPBITEN / MODE / DIV2 (Table 15): sine, triangle, square (DAC MSB) or square-half (MSB/2); null before the control register is written.'],
  status: ['string', 'running, reset (RESET = 1: midscale), held (SLEEP1: clock off, output frozen) or dac-off (SLEEP12 with a DAC output); null before the control register is written.'],
  outputHz: ['number', 'Frequency at VOUT: fMCLK / 2^28 x the selected FREQ register (halved for square-half), 0 unless running, null while that register is not fully written.', 'Hz'],
  phaseDeg: ['number', 'Phase offset of the selected PHASE register, 360 / 4096 x PHASEREG; null while it is not written.', '°'],
});

export const ad9833 = {
  type: 'ad9833', chips: ['AD9833'], needs: ['spi'], pins: ['mosi', 'sck', 'cs'],
  params: { mclkHz: { ...num(1, 25e6), unit: 'Hz', hint: 'MCLK oscillator frequency on the board, Hz (datasheet: 25 MHz max, no default)' } },
  observations: [
    ...OUTPUTS,
    ...observe({
      number: 'control frequencyHz words unmodeled', array: 'freq phase', boolean: 'b28 fselect pselect reset sleep1 sleep12',
    }, { frequencyHz: 'Hz' }),
  ],
  create(io) {
    const { mclkHz } = io.params;
    /* 28 位频率寄存器按两半保存（null = 没写过）；相位 12 位 */
    const freq = [{ lo: null, hi: null }, { lo: null, hi: null }];
    const phase = [null, null];
    let control = null; let words = 0; let unmodeled = 0;
    let high = null; let pending = null; let modeChecked = false;
    const report = (reason, detail = {}) => { unmodeled++; io.emit('unmodeled', { reason, ...detail }); };
    const bit = (b) => (control === null ? null : (control & b) !== 0);
    const freqWord = (n) => (freq[n].lo === null || freq[n].hi === null ? null : freq[n].hi * 2 ** 14 + freq[n].lo);

    const writeControl = (w) => {
      if (w & RESERVED) report('reserved control bit set (D9, D4, D2, D0 must be 0)', { word: w });
      if ((w & BIT.OPBITEN) && (w & BIT.MODE)) report('OPBITEN = 1 with MODE = 1 is a reserved output (Table 15)', { word: w });
      control = w & 0x3fff;
    };
    const writeFreq = (n, w) => {
      const data = w & LOW14;
      if (!bit(BIT.B28)) {
        /* B28 = 0：按 HLB 写一半；控制字从没写过时 B28 / HLB 未知，不写、计 unmodeled */
        if (control === null) { report('frequency write before any control word: B28 / HLB unknown', { word: w }); return; }
        if (bit(BIT.HLB)) freq[n].hi = data; else freq[n].lo = data;
        return;
      }
      if (pending === null) { pending = { n, lo: data }; return; }
      if (pending.n !== n) { report('B28 pair split across FREQ0 and FREQ1', { word: w }); pending = { n, lo: data }; return; }
      freq[n].lo = pending.lo; freq[n].hi = data; pending = null;
    };
    const word = (w) => {
      words++;
      const addr = w >> 14;
      if (pending !== null && (addr === 0 || addr === 3)) { report('a control or phase word between the two halves of a B28 frequency write', { word: w }); pending = null; }
      if (addr === 0) writeControl(w);
      else if (addr === 3) phase[(w >> 13) & 1] = w & 0x0fff;
      else writeFreq(addr - 1, w);
      io.mark();
    };

    io.spi({
      select(on) {
        if (on) { modeChecked = false; return; }
        if (high !== null) { report('FSYNC raised in the middle of a 16-bit word', { byte: high }); high = null; }
      },
      byte(b, mode) {
        if (b === null) return undefined;
        if (!modeChecked && mode !== null && mode !== undefined) {
          modeChecked = true;
          if (mode !== SPI_MODE) report(`SPI mode ${mode}: the AD9833 samples SDATA on SCLK falling edges with SCLK high at FSYNC fall (mode 2)`, { mode });
        }
        if (high === null) { high = b; return undefined; }
        const w = (high << 8) | b; high = null;
        word(w);
        return undefined;
      },
    });

    /* 表 15 的输出与当前状态 */
    const output = () => {
      if (control === null) return { waveform: null, status: null, outputHz: null, phaseDeg: null, frequencyHz: null };
      const f = freqWord(bit(BIT.FSELECT) ? 1 : 0);
      const p = phase[bit(BIT.PSELECT) ? 1 : 0];
      const opbit = bit(BIT.OPBITEN); const mode = bit(BIT.MODE);
      const waveform = opbit ? (mode ? 'reserved' : bit(BIT.DIV2) ? 'square' : 'square-half') : mode ? 'triangle' : 'sine';
      const status = bit(BIT.RESET) ? 'reset' : bit(BIT.SLEEP1) ? 'held' : !opbit && bit(BIT.SLEEP12) ? 'dac-off' : 'running';
      const frequencyHz = f === null ? null : (mclkHz * f) / TWO28;
      const outputHz = frequencyHz === null || waveform === 'reserved' ? null : status !== 'running' ? 0 : waveform === 'square-half' ? frequencyHz / 2 : frequencyHz;
      return { waveform, status, outputHz, phaseDeg: p === null ? null : (p * 360) / 4096, frequencyHz };
    };
    const state = () => ({
      ...output(),
      control, words, unmodeled,
      freq: [freqWord(0), freqWord(1)], phase: [...phase],
      b28: bit(BIT.B28), fselect: bit(BIT.FSELECT), pselect: bit(BIT.PSELECT), reset: bit(BIT.RESET), sleep1: bit(BIT.SLEEP1), sleep12: bit(BIT.SLEEP12),
    });
    return {
      state,
      publish: publisher(OUTPUTS, output),
      /* 断电后寄存器内容回到无效（上电须重新写入） */
      power(on) {
        if (on) return;
        freq.forEach((f) => { f.lo = null; f.hi = null; });
        phase.fill(null); control = null; high = null; pending = null;
        io.mark();
      },
    };
  },
};
