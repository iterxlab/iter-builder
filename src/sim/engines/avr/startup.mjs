/**
 * [INPUT]: 无依赖；熔丝值来自板卡 boards.txt 的 bootloader.low_fuses / high_fuses / extended_fuses，芯片差异来自 ./profiles 的 clock 档案。
 * [OUTPUT]: 对外提供 avrStartup({fuses, fCpu, clock}) → {us, level, ...事实}：复位释放之前 MCU 不执行的时长（复位时间 tTOUT + 振荡器起振时间）与它的出处；
 *           STARTUP_VCC：选表所用的供电电压列。
 * [POS]: sim/engines/avr 的复位延时数据；引擎在上电（冷启动）时把 CPU 按住这么久，外设与世界照常走。
 *        依据 ATmega48A/PA/88A/PA/168A/PA/328/P 数据手册（DS40002061B，旧版 Atmel 8025/8271 同表）§9 System Clock and Clock Options，
 *        ATmega640/1280/1281/2560/2561（Atmel 2549）§10、ATmega16U4/32U4（Atmel 7766）§6，三份手册的条文与表值相同：
 *        - “Clock Startup Sequence”：任何复位源释放后，芯片再保持内部复位 tTOUT（由看门狗振荡器计时，周期数由 SUT/CKSEL 选，表“Number of Watchdog Oscillator Cycles”），
 *          然后由纹波计数器数满所选时钟源的起振周期才释放；“The start-up sequence for the clock includes both the time-out delay and the start-up time when the device starts up from reset”，
 *          从掉电/省电睡眠醒来才只有起振时间。所以上电、外部复位、掉电检测复位与看门狗复位（§8 Reset：每种复位都“starts counting the Time-out period tTOUT”）是同一个延时；
 *        - 起振表（“Start-up Times for the … Clock Selection”）的“Additional Delay from Reset”列是 14CK + tTOUT，另一列是起振时间（258 CK / 1K CK / 16K CK / 6 CK）；
 *          CK 是时钟源的周期（纹波计数器数的是振荡器输出），CKDIV8 编程时系统时钟是它的 1/8；
 *        - tTOUT 的典型值按 VCC 给两列：5.0 V 为 0 / 4.1 / 65 ms，3.0 V 为 0 / 4.3 / 69 ms（看门狗振荡器频率随电压变）；128 kHz 内部振荡器那张表直接给 4 ms / 64 ms。
 *          AVR 引擎的供电按 5 V 建模（avr8js 的 ADC 参考 AVCC = 5 V），取 5.0 V 列；
 *        - 内部 RC 与 128 kHz 表的注：RSTDISBL 编程时 SUT=00 的 14CK 增加为 14CK + 4.1 ms（RSTDISBL 只在有它的芯片上看，./profiles 的 clock.rstdisbl）。
 *        低频晶振（32 kHz 表另有 1K/32K CK 两档与芯片相关的条件）与保留的 CKSEL / SUT 组合没有建模：返回 level 'unverifiable' 与原因，不编造延时。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

export const STARTUP_VCC = 5;

/* tTOUT（5.0 V 列）：Number of Watchdog Oscillator Cycles 表的 0 / 512 / 8K 周期 */
const TOUT_5V = { none: 0, short: 4.1, long: 65 };
/* 128 kHz 内部振荡器的起振表直接给出 4 ms / 64 ms */
const TOUT_128K = { none: 0, short: 4, long: 64 };

/* 低功耗晶振与满摆幅晶振的起振表（两张表的行相同）：[CKSEL0][SUT1..0] → [起振 CK, tTOUT 档, 行名] */
const CRYSTAL = [
  [[258, 'short', 'ceramic resonator, fast rising power'], [258, 'long', 'ceramic resonator, slowly rising power'],
    [1024, 'none', 'ceramic resonator, BOD enabled'], [1024, 'short', 'ceramic resonator, fast rising power']],
  [[1024, 'long', 'ceramic resonator, slowly rising power'], [16384, 'none', 'crystal oscillator, BOD enabled'],
    [16384, 'short', 'crystal oscillator, fast rising power'], [16384, 'long', 'crystal oscillator, slowly rising power']],
];
/* 内部 RC、128 kHz 与外部时钟的起振表：SUT1..0 → [起振 CK, tTOUT 档, 行名]；11 保留 */
const SIX_CK = [[6, 'none', 'BOD enabled'], [6, 'short', 'fast rising power'], [6, 'long', 'slowly rising power'], null];

/* CKSEL3..0 → 时钟源（“Device Clocking Options Select”表）；芯片没有的源由 ./profiles 的 clock.sources 排除（32U4 的 0111–0110 与 0011 保留） */
function sourceOf(cksel) {
  if (cksel >= 0b1000) return 'low-power-crystal';
  if (cksel >= 0b0110) return 'full-swing-crystal';
  if (cksel >= 0b0100) return 'low-frequency-crystal';
  return { 0b0011: 'internal-128khz', 0b0010: 'internal-rc', 0b0001: null, 0b0000: 'external-clock' }[cksel];
}

const byte = (v) => {
  if (typeof v === 'number') return Number.isInteger(v) && v >= 0 && v <= 0xff ? v : null;
  if (typeof v !== 'string' || !/^\s*(0x[0-9a-f]{1,2}|\d{1,3})\s*$/i.test(v)) return null;
  const n = Number(v.trim());
  return n <= 0xff ? n : null;
};
const hex = (v) => `0x${v.toString(16).padStart(2, '0').toUpperCase()}`;

/**
 * @param {{fuses: {low?: string|number, high?: string|number, extended?: string|number}|null, fCpu: number, clock: {sources: string[], rstdisbl?: {fuse: 'high', bit: number}}}} o
 *   fCpu：build.f_cpu（系统时钟，CKDIV8 编程时是时钟源的 1/8）
 * @returns {{level: 'device'|'unverifiable', us: number, reason?: string, fuses?: object, source?: string, condition?: string, startupCk?: number, resetCk?: number, ckHz?: number, timeoutMs?: number, vcc?: number}}
 */
export function avrStartup({ fuses, fCpu, clock }) {
  const unverifiable = (reason, extra = {}) => ({ level: 'unverifiable', us: 0, reason, ...extra });
  const low = byte(fuses?.low);
  if (low === null) return unverifiable('the board definition has no bootloader.low_fuses, so the clock source and start-up time are unknown; the CPU starts at power-on');
  const high = byte(fuses?.high); const extended = byte(fuses?.extended);
  const shown = { low: hex(low), ...(high !== null ? { high: hex(high) } : {}), ...(extended !== null ? { extended: hex(extended) } : {}) };
  const cksel = low & 0x0f; const sut = (low >> 4) & 0x03; const ckdiv8 = !((low >> 7) & 1);
  const source = sourceOf(cksel);
  if (!source || !clock.sources.includes(source)) return unverifiable(`low fuse ${hex(low)} selects CKSEL ${cksel.toString(2).padStart(4, '0')}, which is reserved on this chip`, { fuses: shown });
  if (source === 'low-frequency-crystal') return unverifiable(`low fuse ${hex(low)} selects the low-frequency crystal oscillator, whose start-up time is not modelled; the CPU starts at power-on`, { fuses: shown, source });
  const crystal = source.endsWith('crystal');
  const row = crystal ? CRYSTAL[cksel & 1][sut] : SIX_CK[sut];
  if (!row) return unverifiable(`low fuse ${hex(low)} selects SUT 11, which is reserved for the ${source} clock source`, { fuses: shown, source });
  const [startupCk, tier, condition] = row;
  let timeoutMs = (source === 'internal-128khz' ? TOUT_128K : TOUT_5V)[tier];
  /* 内部 RC / 128 kHz 表的注 1：RSTDISBL 编程时 BOD 那一行（SUT=00）的 14CK 变成 14CK + 4.1 ms */
  const rst = clock.rstdisbl;
  if (!crystal && source !== 'external-clock' && sut === 0 && rst && high !== null && !((high >> rst.bit) & 1)) timeoutMs = TOUT_5V.short;
  const ckHz = fCpu * (ckdiv8 ? 8 : 1);
  const resetCk = 14;
  const us = ((startupCk + resetCk) / ckHz) * 1e6 + timeoutMs * 1000;
  return { level: 'device', us, fuses: shown, source, condition, startupCk, resetCk, ckHz, timeoutMs, vcc: STARTUP_VCC };
}
