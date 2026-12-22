/**
 * [INPUT]: 依赖 ../world/port 的 McuPort（引脚电平、驱动事实、定时器、onAnyPin、stop、lifecycle 出口）与 ./hostlink 的引脚保持（holds）。
 * [OUTPUT]: 对外提供 WAKE_KINDS（替身 z 帧里唤醒源种类的顺序）、ESPEMU_NATIVE_WAKE（esp-emu 自己按硅片语义睡眠、唤醒的芯片与唤醒源）、ESPEMU_NATIVE_LIGHT_WAKE（浅睡的）、LIGHT_SLEEP_GAP（不能浅睡的芯片与实测事实）、
 *           parseSleepFrame(payload)、parseLightSleepFrame(payload)、DeepSleep（port.sleep，深睡与浅睡）：
 *           upload(y 帧)、enter(z 帧) → 给固件的回复或 null、wakeReply(caps?)（b 帧的回复，末尾附宿主能力位图 u8）、chunk(j 帧) → RTC 段的一块、nativeRestart()（原生睡眠中模拟器请求复位）、asleep、native、
 *           lightEnter(l 帧) → [0] 或 null、lightExit(e 帧)、lightCoarseUntilUs（原生浅睡的快进窗口终点）、powerLost()、report()；deepSleepCaps(chip)、lightSleepCaps(chip)。
 * [POS]: sim/esp 的深度睡眠：固件替身接管 esp_deep_sleep_start（见 firmware/esp32_shim.cpp 的“生命周期”段），这里决定 CPU 什么时候醒、睡着时世界怎么继续。
 *        睡着时 CPU 一条指令也不执行（引擎停住，hw.halted() 为真），虚拟时钟只按事件推进：运行循环（world/port 的 runPort）不再按 3 ms 时间片切，
 *        直接走到下一个定时器（刺激、设备自己的定时器、断言与探针的采样点、定时唤醒），每一个都在它自己的时刻按 PHASE 次序处理，所以“跳过”的只是 CPU 的空转，
 *        世界里任何到期的事一件不少；设备的时间推进本来就只经端口定时器与 nowUs()，没有需要另外快进的状态。
 *        唤醒规则（按事实，不盲跳）：
 *          timer：进入时刻 + 固件给的微秒数，排成一个定时器；
 *          ext0 / ext1 / gpio（深睡 GPIO 唤醒，C3 的 0-5）：电平唤醒——进入时与之后每一次引脚电平变化都按固件配置判一次（ext1 any / ESP32 的 all），满足就在那一刻唤醒；
 *            浮空（电平 null）不满足任何条件；
 *          touch：这个世界里没有能改变触摸电容的设备，触摸唤醒不可能触发，记为 inert；
 *          ulp（ULP / LP 核）：协处理器程序在睡眠中运行，这里不执行它，醒来的时刻不可知——不快进、不猜，运行在入睡那一刻停下（stoppedBy 'deep-sleep-unmodelled-wake'）。
 *        睡眠中的引脚：保持的脚（sleepHeld）驱动不变；唤醒源的脚只保留上下拉；其余 MCU 驱动与上下拉全部释放（高阻）。LEDC/RMT 的波形在入睡时停下。
 *        唤醒 = 一次复位（引擎的 resume：软件复位固件，主 RAM 由启动过程重建，Flash 保留），替身在全局构造函数之前取回 RTC 段（RTC_DATA_ATTR 等）与唤醒原因；
 *        唤醒后仍保持的脚（wakeHeld）继续锁住，只在深睡中保持的数字脚复位成默认（释放）。关电丢掉 RTC 段与进行中的睡眠。
 *        原生睡眠（ESPEMU_NATIVE_WAKE）：这块芯片上固件配的唤醒源全都由 esp-emu 自己建模、入口又是不会返回的 esp_deep_sleep_start / esp_deep_sleep 时，z 帧回 [0]，
 *        固件走 IDF 原路径真的入睡；模拟器按 RTC 定时器唤醒并请求复位（rst:0x5 DSLEEP，RTC 内存与唤醒原因由模拟的硬件保留，复位原因 DEEPSLEEP），主机不搬 RTC 段、不包装唤醒事实，
 *        唤醒时刻由模拟器的 RTC 决定（engines/espemu 的运行循环按事件走，模拟器请求复位的那一刻就是唤醒）。引脚、睡眠记录与事件与主机接管时相同。其余情况仍由主机接管（替身的 FIXME）。
 *        每次睡眠在结果 sleep.deepSleeps 与事件 deep-sleep / sleep-skip 里如实记录起止时刻与唤醒源。
 *        浅睡（esp_light_sleep_start，2026-11-26）：不复位、不释放引脚，替身入口发 l 帧（定时与全部唤醒源）、返回后发 e 帧（返回值、唤醒原因）。能如实仿真（ESPEMU_NATIVE_LIGHT_WAKE：C3 只配定时、
 *        没有还在跑的主机波形）时回 [0]，模拟器自己睡、按 RTC 定时器叫醒；入睡 + 定时 − (定时/1000 + 10 ms) 之前引擎按 SLEEP_BATCH 请求、运行循环按事件推进，之后逐批推进到返回。
 *        不能时不回复、运行停在入睡时刻（stoppedBy 'light-sleep-unsupported'，记录的 unsupported.gap：light-sleep-chip / -wake-source / -waveform；唤醒落在快进窗口里另为 -early-wake）。
 *        记录在 sleep.lightSleeps，睡着的时间与深睡一起算进 sleptUs；事件 light-sleep 与 sleep-skip（light: true）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { PHASE } from '../world/port.mjs';

/* 与替身的 WAKE_* 同序；uart / wifi / bt / usb 只在浅睡里起作用（IDF esp_sleep.h：light sleep only），只出现在 l 帧 */
export const WAKE_KINDS = Object.freeze(['timer', 'ext0', 'ext1', 'gpio', 'touch', 'ulp', 'uart', 'wifi', 'bt', 'usb']);
const NO_TIMER = 0xffffffffffffffffn;
/* esp-emu 自己完成深睡的芯片与唤醒源（1.2.0 发布说明 “Deep sleep on ESP32-C3”；2026-11-25 实测 C3：RTC_DATA_ATTR 计数跨唤醒递增、esp_sleep_get_wakeup_cause() 为 TIMER、
 * esp_reset_reason() 为 DEEPSLEEP、ROM 打印 rst:0x5 (DSLEEP)）。1.3.0 加了 C3 的 GPIO 唤醒（发布说明 “GPIO wake-up from sleep on ESP32-C3”，espressif/esp-emulator#75）：
 * 2026-11-29 实测 esp_deep_sleep_enable_gpio_wakeup(GPIO2 高) + 20 s 定时，4 s 时 gpio_set_input(2, 1)，模拟器在同一批里请求复位，rst:0x5 (DSLEEP)、唤醒原因 GPIO、RTC 计数递增。
 * S3 入睡时仍中断看门狗超时（1.2.0 实测），C5/C6/H2/P4 的原生路径没有验证，都由主机接管 */
export const ESPEMU_NATIVE_WAKE = Object.freeze({ esp32c3: Object.freeze(['timer', 'gpio']) });
/* esp-emu 自己完成浅睡的芯片与唤醒源（1.2.0 发布说明：C3 “resumes for light sleep”；2026-11-26 实测，见 lightSleepCaps 上方的注释）。
 * 只有 C3 的定时唤醒：esp_light_sleep_start 返回 ESP_OK、唤醒原因 TIMER、RAM 与 GPIO 输出保持、esp_timer / millis() 跨睡眠连续，模拟器在睡眠里快进。
 * FIXME（上游缺口，esp-emu 1.3.0 的 WASM run_until）：1.3.0 给 C3 建模了浅睡的 GPIO 唤醒（#75），芯片在引脚到达唤醒电平时醒来、唤醒原因 GPIO（2026-11-29 实测），
 *   但醒来后的下一次 run_until(n) 一个周期也不走（cycles() 不变、needs_restart() 与 faulted() 都为假），再下一次才照常走——BROWSER.md 写的提前停只有复位、故障、断点、
 *   没应答的虚拟部件（https://github.com/espressif/esp-emulator/issues/90）。引擎按约定把零前进判为 SIM_ENGINE_BROKEN，不放宽。触发条件：C3 浅睡配了 GPIO 唤醒（gpio_wakeup_enable + esp_sleep_enable_gpio_wakeup）。
 *   在那之前 GPIO 唤醒仍是不建模的源，运行如实停在入睡时刻（light-sleep-wake-source）。正确修法：上游让唤醒之后的 run_until 照常前进（或在文档里给出这种停的判据），
 *   之后把 'gpio' 加进这里，并让替身包装 gpio_wakeup_enable / gpio_wakeup_disable、把逐脚的唤醒电平放进 l 帧，主机在电平满足的那一刻结束快进窗口
 *   （否则醒来之后的固件仍按睡眠的大批推进）。UART 唤醒没有建模。S3、C5、C6、H2 入睡后中断看门狗超时、P4 LP 看门狗复位，都不返回 */
export const ESPEMU_NATIVE_LIGHT_WAKE = Object.freeze({ esp32c3: Object.freeze(['timer']) });
/* 原生浅睡的快进窗口：到预计唤醒（入睡 + 定时）之前留出这么多再回到逐批推进。唤醒由模拟的 RTC 决定（C3 深睡实测约 +60 ppm；IDF 浅睡另按入睡 / 退出开销把定时提前几百微秒），
 * 余量 = 定时的 1/1000 + 10 ms，唤醒落在窗口里（违反这个前提）时运行如实停下（light-sleep-unsupported，code early-wake），不会把醒着的固件按睡眠的大批推进 */
const LIGHT_MARGIN_PPM = 1000;
const LIGHT_MARGIN_US = 10_000;
const UNMODELLED = new Set(['ulp']);
/* 电平唤醒的源（引脚电平满足即唤醒） */
const LEVEL_KINDS = new Set(['ext0', 'ext1', 'gpio']);
const INERT = new Set(['touch']);

function pinsOf(mask) {
  if (mask === 0n) return [];
  const out = [];
  let lo = Number(mask & 0xffffffffn) | 0;
  while (lo !== 0) {
    const lsb = lo & -lo;
    out.push(31 - Math.clz32(lsb));
    lo ^= lsb;
  }
  let hi = Number((mask >> 32n) & 0xffffffffn) | 0;
  while (hi !== 0) {
    const lsb = hi & -hi;
    out.push(63 - Math.clz32(lsb));
    hi ^= lsb;
  }
  return out;
}
const gpio = (n) => `GPIO${n}`;

/** z 帧：[定时 u64, 睡眠中保持 u64, 唤醒后仍保持 u64, 源个数 u8, 每个源 {kind u8, code u8, 高电平唤醒的脚 u64, 低电平唤醒的脚 u64, all u8}, 入口会不会返回 u8]
 *  最后一字节（mayReturn）：1 = esp_deep_sleep_try / _try_to_start（睡眠被拒绝时返回、固件接着执行），0 = esp_deep_sleep_start / esp_deep_sleep（不返回） */
export function parseSleepFrame(p) {
  const { sources, end } = parseSources(p, 24);
  return { timerUs: timerOf(p), sleepHeld: pinsOf(p.readBigUInt64LE(8)), wakeHeld: pinsOf(p.readBigUInt64LE(16)), sources, mayReturn: p[end] === 1 };
}

/** l 帧（浅睡请求）：[定时 u64, 源个数 u8, 每个源同 z 帧的 19 字节]；浅睡没有保持与复位，入口总会返回 */
export function parseLightSleepFrame(p) {
  return { timerUs: timerOf(p), sources: parseSources(p, 8).sources };
}

const timerOf = (p) => { const t = p.readBigUInt64LE(0); return t === NO_TIMER ? null : Number(t); };
function parseSources(p, countAt) {
  const sources = [];
  let at = countAt + 1;
  for (let i = 0; i < p[countAt]; i++, at += 19) {
    const kind = WAKE_KINDS[p[at]] ?? `kind-${p[at]}`;
    sources.push({ kind, code: p[at + 1], high: pinsOf(p.readBigUInt64LE(at + 2)), low: pinsOf(p.readBigUInt64LE(at + 10)), all: p[at + 18] === 1 });
  }
  return { sources, end: at };
}

/* 一个电平唤醒源此刻是否满足；返回满足条件的脚（ext1 / gpio 的唤醒状态位图就是它们） */
function levelMet(port, source) {
  const high = source.high;
  const low = source.low;
  if (high.length + low.length === 0) return null;
  const hits = [];
  for (let i = 0; i < high.length; i++) {
    const n = high[i];
    if (port.level(gpio(n)) === 1) hits.push(n);
    else if (source.all) return null;
  }
  for (let i = 0; i < low.length; i++) {
    const n = low[i];
    if (port.level(gpio(n)) === 0) hits.push(n);
    else if (source.all) return null;
  }
  return hits.length > 0 ? hits : null;
}

const pinsOfSource = (s) => ({ source: s.kind, ...(s.high.length || s.low.length ? { high: s.high.map(gpio), low: s.low.map(gpio), rule: s.all ? 'all' : 'any' } : {}) });
const describe = (s) => ({ ...pinsOfSource(s), ...(INERT.has(s.kind) ? { inert: true } : {}), ...(UNMODELLED.has(s.kind) ? { modelled: false } : {}) });

export class DeepSleep {
  /**
   * @param {{port, hostlink, halt: (native: boolean) => void, resume: () => void, nativeWake?: readonly string[], nativeLightWake?: readonly string[], lightGap?: string}} o
   *   halt：CPU 从此对世界不再执行（native 为 false：引擎停住模拟器，时钟按事件推进；true：固件自己入睡，模拟器在睡眠里照常走时、到点请求复位）；resume：引擎让固件复位重启（Flash 保留）；
   *   nativeWake：引擎在这块芯片上自己建模的深睡唤醒源（ESPEMU_NATIVE_WAKE[chip]），缺省没有；nativeLightWake：浅睡的（ESPEMU_NATIVE_LIGHT_WAKE[chip]），缺省没有；
   *   lightGap：这块芯片不能浅睡时的事实（LIGHT_SLEEP_GAP[chip]，写进 unsupported.reason）。
   */
  constructor({ port, hostlink, halt, resume, nativeWake = [], nativeLightWake = [], lightGap = null }) {
    Object.assign(this, { port, hostlink, halt, resume, nativeWake: new Set(nativeWake), nativeLightWake: new Set(nativeLightWake), lightGap });
    this.rtc = new Map(); this.upload_ = new Map(); this.entries = []; this.current = null; this.pendingWake = null; this.waking = null;
    this.lightEntries = []; this.light = null; this._pinHooked = false;
  }

  /** 原生浅睡的快进窗口终点（虚拟微秒）：引擎在它之前按 SLEEP_BATCH 网格请求、运行循环按事件推进（hw.halted），之后回到逐批推进；没有进行中的浅睡或没有定时为 null */
  get lightCoarseUntilUs() { return this.light?.coarseUntilUs ?? null; }

  /** l 帧（esp_light_sleep_start 入口）。返回给固件的回复：[0] = 交给模拟器（固件走 IDF 原实现真的浅睡，返回后发 e 帧）；
   *  null = 这次浅睡在这块芯片 / 这组唤醒源上不能如实仿真：不回复（CPU 停在等回复处），运行在这一刻停下（stoppedBy 'light-sleep-unsupported'，记录带 unsupported） */
  lightEnter(p) {
    const frame = parseLightSleepFrame(p);
    const { port } = this;
    const fromUs = port.nowUs();
    const wakeAtUs = frame.timerUs === null ? null : fromUs + frame.timerUs;
    const sources = frame.sources.map((s) => ({ ...pinsOfSource(s), modelled: this.nativeLightWake.has(s.kind) }));
    const entry = { fromUs: Math.round(fromUs), toUs: null, timerUs: frame.timerUs, wakeAtUs: wakeAtUs === null ? null : Math.round(wakeAtUs), sources, wake: null, result: null, fastForward: true, native: true };
    this.lightEntries.push(entry);
    const unsupported = this.lightUnsupported(frame);
    port.lifecycle('light-sleep', { wakeAtUs: entry.wakeAtUs, sources, native: !unsupported, ...(unsupported ? { unsupported } : {}) });
    if (unsupported) {
      Object.assign(entry, { native: false, fastForward: false, stoppedBy: 'light-sleep-unsupported', unsupported });
      port.stop('light-sleep-unsupported');
      return null;
    }
    const coarseUntilUs = wakeAtUs === null ? null : wakeAtUs - (frame.timerUs * LIGHT_MARGIN_PPM) / 1e6 - LIGHT_MARGIN_US;
    this.light = { entry, coarseUntilUs: coarseUntilUs !== null && coarseUntilUs > fromUs ? coarseUntilUs : null };
    return [0];
  }

  /* 这次浅睡为什么不能如实仿真（能则 null）：这块芯片上模拟器不从浅睡返回；配了模拟器不建模的唤醒源（真机会被它叫醒，模拟器只认定时器）；
   * 主机合成的 LEDC / RMT 波形还在跑（IDF ledc.h：缺省 LEDC_SLEEP_MODE_NO_ALIVE_NO_PD 在浅睡里没有输出；主机的波形没有浅睡状态，会照常翻转） */
  lightUnsupported(frame) {
    if (this.nativeLightWake.size === 0) {
      return { gap: 'light-sleep-chip', reason: this.lightGap ?? 'the simulator does not return from esp_light_sleep_start on this chip' };
    }
    const unmodelled = frame.sources.filter((s) => !this.nativeLightWake.has(s.kind)).map((s) => s.kind);
    if (unmodelled.length) {
      return { gap: 'light-sleep-wake-source', sources: unmodelled, reason: `the simulator wakes this chip from light sleep only on ${[...this.nativeLightWake].join(', ')}; the firmware also armed ${unmodelled.join(', ')}, which would wake it on silicon` };
    }
    const pins = this.hostlink.waveforms();
    if (pins.length) {
      return { gap: 'light-sleep-waveform', pins, reason: 'LEDC / RMT waveforms are still running; ESP-IDF stops LEDC output in light sleep by default and the waveform model has no light-sleep state' };
    }
    return null;
  }

  /** e 帧（esp_light_sleep_start 返回）：[IDF 返回值 i32, 唤醒原因的种类 u8（WAKE_KINDS 下标，0xff = 没有）] */
  lightExit(p) {
    const sleep = this.light;
    if (!sleep) return;
    this.light = null;
    const toUs = this.port.nowUs();
    const result = p.readInt32LE(0);
    const kind = WAKE_KINDS[p[4]] ?? null;
    const wake = result === 0 && kind ? { source: kind } : null;
    Object.assign(sleep.entry, { toUs: Math.round(toUs), result, wake });
    this.port.lifecycle('sleep-skip', { fromUs: sleep.entry.fromUs, toUs: sleep.entry.toUs, wake, light: true });
    /* 唤醒落在快进窗口里：唤醒之后的固件被按睡眠的大批推进过，主机的回复与输入不在它该在的批上——不当结果交出去，如实停下 */
    if (sleep.coarseUntilUs !== null && toUs <= sleep.coarseUntilUs) {
      const unsupported = { gap: 'light-sleep-early-wake', reason: `the simulator woke the chip ${Math.round(sleep.entry.wakeAtUs - toUs)} us before entry + timer, inside the fast-forward window` };
      Object.assign(sleep.entry, { stoppedBy: 'light-sleep-unsupported', unsupported });
      this.port.stop('light-sleep-unsupported');
    }
  }

  /* 进行中的浅睡在唤醒之外结束（关电、固件重启） */
  endLight(source) {
    if (!this.light) return;
    Object.assign(this.light.entry, { toUs: Math.round(this.port.nowUs()), wake: { source } });
    this.light = null;
  }

  get asleep() { return this.current !== null; }
  /** 这次睡眠由模拟器自己完成（唤醒由它请求复位） */
  get native() { return this.current?.native === true; }

  /* 固件配的唤醒源全由模拟器建模、入口不会返回（不会出现睡眠被拒绝、固件接着执行）：交给模拟器。一个唤醒源都没配也算（一直睡到运行结束，与真机一致） */
  nativeFor(frame) {
    return this.nativeWake.size > 0 && !frame.mayReturn && frame.sources.every((s) => this.nativeWake.has(s.kind));
  }

  /** y 帧：[地址 u32, 内容]，入睡前 RTC 段逐块上传 */
  upload(p) { this.upload_.set(p.readUInt32LE(0), Buffer.from(p.subarray(4))); }

  /** z 帧。返回给固件的回复：原生睡眠回 [0]（固件接着走 IDF 原路径入睡）；主机接管时 null（不回复：CPU 停在等回复处，唤醒是一次复位） */
  enter(p) {
    const frame = parseSleepFrame(p);
    const { port } = this;
    const native = this.nativeFor(frame);
    /* 原生睡眠的 RTC 内存在模拟的硬件里，上传的那份用不着 */
    this.rtc = native ? new Map() : this.upload_; this.upload_ = new Map();
    const fromUs = port.nowUs();
    const wakeAtUs = frame.timerUs === null ? null : fromUs + frame.timerUs;
    const entry = { fromUs: Math.round(fromUs), toUs: null, timerUs: frame.timerUs, wakeAtUs: wakeAtUs === null ? null : Math.round(wakeAtUs), sources: frame.sources.map(describe), held: frame.sleepHeld.map(gpio), wake: null, fastForward: true, native };
    this.entries.push(entry);
    this.current = { entry, frame, native, cancelTimer: null, entering: true };
    this.halt(native);
    this.hostlink.sleep();
    this.releasePins(frame);
    this.current.entering = false;
    port.lifecycle('deep-sleep', { wakeAtUs: entry.wakeAtUs, sources: entry.sources, held: entry.held, native });
    if (native) return [0];
    const unmodelled = frame.sources.filter((s) => UNMODELLED.has(s.kind)).map((s) => s.kind);
    if (unmodelled.length) {
      entry.fastForward = false;
      entry.stoppedBy = 'deep-sleep-unmodelled-wake';
      port.stop('deep-sleep-unmodelled-wake');
      return null;
    }
    if (!this._pinHooked) {
      this._pinHooked = true;
      port.onAnyPin(() => { if (this.current !== null) this.checkLevels(); });
    }
    if (wakeAtUs !== null) this.current.cancelTimer = port.at(wakeAtUs, () => this.wake(frame.sources.find((s) => s.kind === 'timer'), []));
    this.checkLevels();
    return null;
  }

  /**
   * 原生睡眠中模拟器请求复位（needs_restart）。没有 panic：这就是唤醒——模拟器只有 RTC 定时器能叫醒芯片（ESPEMU_NATIVE_WAKE），复位原因、唤醒原因、RTC 内存都已在模拟的硬件里；
   * 返回 true，唤醒与主机接管时同样记录（引擎的 resume 做软件复位）。入睡路径上 panic 了（IDF 的 esp_deep_sleep_start 进不了睡眠时 abort）：不是唤醒，这次睡眠以 wake {source: 'panic'} 结束，
   * 返回 false，由引擎按固件自己的重启处理（boot.restarts 里是一次 panic）。
   */
  nativeRestart() {
    const sleep = this.current;
    if (!sleep?.native) return false;
    if (this.port.boot.pendingPanic) {
      Object.assign(sleep.entry, { toUs: Math.round(this.port.nowUs()), wake: { source: 'panic' } });
      this.current = null;
      return false;
    }
    /* 哪个源叫醒的：模拟器在输入生效的那一批里复位，下一次输入在它自己的截止上才改变引脚，所以此刻满足的电平就是唤醒时的电平；没有满足的电平就是 RTC 定时器 */
    for (const source of sleep.frame.sources) {
      if (!LEVEL_KINDS.has(source.kind)) continue;
      const hits = levelMet(this.port, source);
      if (hits) { this.wake(source, hits); return true; }
    }
    this.wake(sleep.frame.sources.find((s) => s.kind === 'timer') ?? { kind: 'timer' }, []);
    return true;
  }

  /* 睡眠中的引脚：保持的脚不动；唤醒源的脚只留上下拉；其余释放 */
  releasePins(frame) {
    const held = new Set(frame.sleepHeld.map(gpio));
    const wakePins = new Set(frame.sources.flatMap((s) => [...s.high, ...s.low]).map(gpio));
    const list = [];
    for (const [pin, r] of this.port.pins) {
      if (r.virtual || held.has(pin)) continue;
      list.push([pin, null, wakePins.has(pin) ? r.pull : null]);
    }
    this.port.drivers(list);
  }

  /* 电平唤醒：任何引脚变化之后判一次；满足时在这一刻排唤醒（同刻的其余输入照常先处理完） */
  checkLevels() {
    const sleep = this.current;
    /* 原生睡眠的电平唤醒由模拟器自己判、自己复位（nativeRestart），主机不另排唤醒 */
    if (!sleep || sleep.native || sleep.entering || this.pendingWake || this.port.stopped) return;
    for (const source of sleep.frame.sources) {
      if (!LEVEL_KINDS.has(source.kind)) continue;
      const hits = levelMet(this.port, source);
      if (hits) { this.pendingWake = this.port.at(this.port.nowUs(), () => this.wake(source, hits), PHASE.input); return; }
    }
  }

  wake(source, hits) {
    const sleep = this.current;
    if (!sleep) return;
    sleep.cancelTimer?.(); this.pendingWake?.(); this.pendingWake = null;
    const toUs = this.port.nowUs();
    const wake = { source: source.kind, ...(hits.length ? { pins: hits.map(gpio) } : {}) };
    Object.assign(sleep.entry, { toUs: Math.round(toUs), wake });
    this.current = null;
    /* 原生睡眠的唤醒原因在模拟的硬件里：下一次启动的 b 帧照常回“不是主机唤醒”，替身不包装 */
    this.waking = sleep.native ? null : { code: source.code, mask: hits.reduce((m, n) => m | (1n << BigInt(n)), 0n), kind: source.kind };
    this.resume();
    /* 唤醒复位之后：仍保持的脚继续锁住；只在深睡中保持的数字脚复位成默认（释放） */
    const keep = new Set(sleep.frame.wakeHeld);
    this.hostlink.keepHolds(keep);
    this.port.drivers(sleep.frame.sleepHeld.filter((n) => !keep.has(n)).map((n) => [gpio(n), null, null]));
    this.port.lifecycle('sleep-skip', { fromUs: sleep.entry.fromUs, toUs: sleep.entry.toUs, wake });
    this.port.boot.restart('deep-sleep', wake);
  }

  /** b 帧的回复：冷启动 [0, caps]；深睡唤醒 [1, 唤醒原因 u8, ext1 唤醒状态 u64, gpio 唤醒状态 u64, caps u8]；唤醒事实只交给唤醒后的那一次启动 */
  wakeReply(caps = 0) {
    const w = this.waking; this.waking = null;
    if (!w) return Buffer.from([0, caps & 0xff]);
    const out = Buffer.alloc(19);
    out[0] = 1; out[1] = w.code;
    out.writeBigUInt64LE(w.kind === 'ext1' ? w.mask : 0n, 2);
    out.writeBigUInt64LE(w.kind === 'gpio' ? w.mask : 0n, 10);
    out[18] = caps & 0xff;
    return out;
  }

  /** j 帧：[地址 u32, 长度 u16] → 入睡前上传的那一块（没有就是空回复，替身不改那段内存） */
  chunk(p) {
    const block = this.rtc.get(p.readUInt32LE(0));
    return block ? block.subarray(0, p.readUInt16LE(4)) : Buffer.alloc(0);
  }

  /** 固件自己复位（不是唤醒）：唤醒事实只属于唤醒后的那一次启动，之后的启动不再拿到；进行中的浅睡以这次复位结束（入睡后 panic 为 panic，否则 restart） */
  forgetWake() { this.waking = null; this.endLight(this.port.boot.pendingPanic ? 'panic' : 'restart'); }

  /** 关电：RTC 域一起掉电，进行中的睡眠结束（没有唤醒源） */
  powerLost() {
    const sleep = this.current;
    if (sleep) {
      sleep.cancelTimer?.(); this.pendingWake?.();
      Object.assign(sleep.entry, { toUs: Math.round(this.port.nowUs()), wake: { source: 'power-off' } });
    }
    this.endLight('power-off');
    this.current = null; this.pendingWake = null; this.waking = null; this.rtc = new Map(); this.upload_ = new Map();
  }

  /** deepSleeps：每次深睡 {fromUs, toUs（运行结束时还在睡为 null）, timerUs, wakeAtUs, sources, held, wake, fastForward, native}；
   *  lightSleeps：每次浅睡 {fromUs, toUs, timerUs, wakeAtUs, sources（modelled：模拟器建模了它）, wake, result（IDF 返回值）, fastForward, native, stoppedBy?, unsupported?}；
   *  sleptUs：CPU 睡着的总时长（深睡与浅睡）；awakeUs：CPU 执行的总时长 */
  report() {
    const now = Math.round(this.port.nowUs());
    const sleptUs = [...this.entries, ...this.lightEntries].reduce((sum, e) => sum + ((e.toUs ?? now) - e.fromUs), 0);
    return { level: 'library', via: 'hal-shim', deepSleeps: this.entries, lightSleeps: this.lightEntries, sleptUs, awakeUs: now - sleptUs };
  }
}

/* 各芯片深睡能用的唤醒源（ESP-IDF 3.3.12 随库 soc_caps.h：SOC_PM_SUPPORT_EXT0_WAKEUP / EXT1_WAKEUP / TOUCH_SENSOR_WAKEUP、SOC_GPIO_SUPPORT_DEEPSLEEP_WAKEUP、SOC_ULP_SUPPORTED） */
const CHIP_WAKE = {
  esp32: ['timer', 'ext0', 'ext1', 'touch', 'ulp'],
  esp32c3: ['timer', 'gpio'], esp32c5: ['timer', 'ext1', 'gpio', 'ulp'], esp32c6: ['timer', 'ext1', 'gpio', 'ulp'],
  esp32h2: ['timer', 'ext1'], esp32p4: ['timer', 'ext1', 'gpio', 'touch', 'ulp'], esp32s3: ['timer', 'ext0', 'ext1', 'touch', 'ulp'],
};

/** simCapabilities 的 lifecycle.deepSleep（esp-emu 接电路时）：哪些唤醒源按事实快进、哪些不可能触发、哪些让运行停在入睡时刻；nativeSources 是模拟器自己睡眠、唤醒的那些 */
export function deepSleepCaps(chip) {
  const sources = CHIP_WAKE[chip] ?? ['timer'];
  const native = ESPEMU_NATIVE_WAKE[chip] ?? [];
  const hostHeld = sources.filter((s) => !native.includes(s) && !UNMODELLED.has(s) && !INERT.has(s));
  return {
    supported: true, requires: 'circuit', level: 'library', via: 'hal-shim', fastForward: true,
    timerWakeup: true, gpioWakeup: sources.some((s) => ['ext0', 'ext1', 'gpio'].includes(s)),
    wakeSources: sources.filter((s) => !UNMODELLED.has(s) && !INERT.has(s)),
    nativeSources: [...native],
    inertSources: sources.filter((s) => INERT.has(s)),
    unmodelledSources: sources.filter((s) => UNMODELLED.has(s)),
    rtcMemoryPreserved: true, wakeCause: true, pinHold: true,
    mitigation: native.length
      ? `esp-emu sleeps and wakes this chip itself when every configured wake source is one it models (${native.join(', ')}) and the entry cannot return (esp_deep_sleep_start, esp_deep_sleep): `
        + 'rst:0x5 (DSLEEP), RTC memory and the wake cause come from the emulated hardware and the wake time from its RTC timer or the pin level that met the wake. '
        + `With ${hostHeld.length ? `${hostHeld.join(' / ')} wake-up or ` : ''}esp_deep_sleep_try*, the firmware shim carries RTC memory (RTC_DATA_ATTR, RTC_NOINIT_ATTR) across the wake and reports the wake cause; the ROM then prints a software reset and gettimeofday() is not continuous across the sleep`
      : 'esp-emu has no working deep-sleep reset on this chip (probed on 1.2.0): the firmware shim carries RTC memory (RTC_DATA_ATTR, RTC_NOINIT_ATTR) across the wake and reports the wake cause; the ROM prints a software reset and gettimeofday() is not continuous across the sleep',
  };
}

/* 浅睡能用的唤醒源（ESP-IDF 3.3.12 随库 esp_sleep.h 与 soc_caps.h：定时、GPIO（esp_sleep_enable_gpio_wakeup）、UART 各芯片都有；Wi-Fi / BT 随射频；ext0 / ext1 / touch / ulp 同深睡） */
const CHIP_LIGHT_WAKE = {
  esp32: ['timer', 'ext0', 'ext1', 'gpio', 'uart', 'touch', 'ulp', 'wifi', 'bt'],
  esp32c3: ['timer', 'gpio', 'uart', 'wifi', 'bt'], esp32c5: ['timer', 'ext1', 'gpio', 'uart', 'wifi', 'bt', 'ulp'], esp32c6: ['timer', 'ext1', 'gpio', 'uart', 'wifi', 'bt', 'ulp'],
  esp32h2: ['timer', 'ext1', 'gpio', 'uart', 'bt'], esp32p4: ['timer', 'ext1', 'gpio', 'uart', 'touch', 'ulp'], esp32s3: ['timer', 'ext0', 'ext1', 'gpio', 'uart', 'touch', 'ulp', 'wifi', 'bt'],
};
/* 浅睡在 esp-emu 1.2.0 上不返回的芯片：2026-11-26 用同一份小固件实测（esp_sleep_enable_timer_wakeup(2 s) + esp_light_sleep_start()，不接电路，Arduino-ESP32 3.3.12）。
 * 上游发布说明称 C6 的浅睡可由 RTC 定时器与 LP 核唤醒，Arduino 固件实测仍中断看门狗超时 */
export const LIGHT_SLEEP_GAP = Object.freeze({
  esp32: 'esp-emu 1.3.0 light sleep is not modeled on classic ESP32; only ESP32-C3 timer light sleep is natively supported',
  esp32s3: 'esp-emu 1.2.0 does not return from esp_light_sleep_start on ESP32-S3: Interrupt wdt timeout on CPU1, then the panic reset loops (probed 2026-11-26)',
  esp32c5: 'esp-emu 1.2.0 does not return from esp_light_sleep_start on ESP32-C5: Interrupt wdt timeout on CPU0, then the panic reset loops (probed 2026-11-26)',
  esp32c6: 'esp-emu 1.2.0 does not return from esp_light_sleep_start on ESP32-C6: Interrupt wdt timeout on CPU0, then the panic reset loops (probed 2026-11-26)',
  esp32h2: 'esp-emu 1.2.0 does not return from esp_light_sleep_start on ESP32-H2: Interrupt wdt timeout on CPU0, then the panic reset loops (probed 2026-11-26)',
  esp32p4: 'esp-emu 1.2.0 does not return from esp_light_sleep_start on ESP32-P4: the LP watchdog resets the chip (rst:0x10 CHIP_LP_WDT_RESET) and it loops (probed 2026-11-26)',
});

/** simCapabilities 的 lifecycle.lightSleep（esp-emu 接电路时）：模拟器自己浅睡、替身记下每次入睡与返回；不能如实仿真的情况运行停在入睡时刻（stoppedBy 'light-sleep-unsupported'） */
export function lightSleepCaps(chip) {
  const native = ESPEMU_NATIVE_LIGHT_WAKE[chip] ?? [];
  const sources = CHIP_LIGHT_WAKE[chip] ?? ['timer'];
  const stops = { stoppedBy: 'light-sleep-unsupported' };
  if (!native.length) {
    return { supported: false, fastForward: false, requires: 'circuit', ...stops, reason: LIGHT_SLEEP_GAP[chip] ?? 'the simulator does not return from esp_light_sleep_start on this chip' };
  }
  return {
    supported: true, requires: 'circuit', level: 'library', via: 'hal-shim', native: true, fastForward: true,
    wakeSources: [...native], unmodelledSources: sources.filter((s) => !native.includes(s)), waveformsInSleep: false,
    ramPreserved: true, timeContinuous: true, ...stops,
    reason: `esp-emu sleeps this chip itself and resumes it on ${native.join(' / ')}; an armed ${sources.filter((s) => !native.includes(s)).join(' / ')} wake-up or a running LEDC / RMT waveform stops the run at the sleep`,
  };
}
