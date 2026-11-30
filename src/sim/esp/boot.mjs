/**
 * [INPUT]: 无依赖；时钟由端口给出（nowUs），运行事件经 emit(kind, data) 交给端口的生命周期出口。
 * [OUTPUT]: 对外提供 RESET_REASONS（ESP-IDF esp_reset_reason_t 的取值顺序 → 名字）与 BootFacts（port.boot）：
 *           start() 记一次上电启动；restart(cause, wake?) 记一次不是上电的启动（cause 'firmware'：固件自己复位——panic、看门狗、esp_restart；'deep-sleep'：深睡唤醒），
 *           panic(payload) 收下替身的 ! 帧（Arduino 核心 panic 钩子里的核、异常帧的 PC、FreeRTOS 调度器是否已启动、原因文字），setup(payload) 收下替身的 Z 帧（setup() 入口，带这次启动的 esp_reset_reason()），
 *           report() → {level, via, setup, setupAt, starts, setupEntries, restarts, panics}，warnings() → 最后一次启动没进 setup() 时一条 driver 'boot'、有意外重启时一条 driver 'restart'。
 * [POS]: sim/esp 的启动事实；固件卡在启动阶段（引导、IDF 初始化、C++ 全局构造函数）时，设备一个也不会动、屏一直不亮，
 *        结果必须明说“固件没进 setup()”，而不是让宿主把它读成“屏没点亮”。事实来自固件自己的 setup() 调用（经 --wrap 接管），不靠串口文本推测。
 *        重启：引擎看到固件请求复位（esp-emu 的 needs_restart）或深睡唤醒时记一条 restarts 条目；原因取 panic 钩子的事实（有 panic 就是 'panic'），
 *        否则取下一次启动在 setup() 入口报的 esp_reset_reason()（'sw' = 固件调了 esp_restart）；新启动没走到 setup() 时原因是 'unknown'。
 *        除了深睡唤醒与 'sw' 之外都是意外重启（unexpected: true）：重启之后读到的状态不是一次连续运行的结果，宿主不应拿它当通过证据。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* ESP-IDF esp_system.h 的 esp_reset_reason_t（取值即下标） */
export const RESET_REASONS = Object.freeze(['unknown', 'power-on', 'external', 'sw', 'panic', 'int-wdt', 'task-wdt', 'wdt', 'deep-sleep', 'brownout', 'sdio', 'usb', 'jtag', 'efuse', 'power-glitch', 'cpu-lockup']);
const EXPECTED = new Set(['sw', 'deep-sleep']);
const ms = (us) => (us === null ? null : Math.round(us / 100) / 10);

export class BootFacts {
  constructor({ nowUs, emit = () => {} }) {
    this.nowUs = nowUs; this.emit = emit;
    this.starts = 0; this.startedUs = null; this.setupUs = null; this.entries = 0;
    this.restarts = []; this.panics = []; this.pendingPanic = null; this.current = null;
  }

  /** 一次上电启动：之后要重新看到 setup() 才算进了 setup */
  start() { this.begin(null); }

  /** 不是上电的启动：固件自己复位，或深睡唤醒（wake：唤醒源与引脚） */
  restart(cause, wake = null) {
    const panic = this.pendingPanic; this.pendingPanic = null;
    const entry = { at: ms(this.nowUs()), start: this.starts + 1, cause, reason: cause === 'deep-sleep' ? 'deep-sleep' : panic ? 'panic' : 'unknown', idfReason: null, panic, ...(wake ? { wake } : {}) };
    entry.unexpected = !EXPECTED.has(entry.reason);
    this.restarts.push(entry);
    this.begin(entry);
    this.emit('firmware-restart', { start: entry.start, cause, reason: entry.reason, unexpected: entry.unexpected, ...(panic ? { panic } : {}), ...(wake ? { wake } : {}) });
  }

  begin(entry) { this.starts++; this.startedUs = this.nowUs(); this.setupUs = null; this.current = entry; }

  /** 替身的 ! 帧：[核 u8, PC u32（异常帧里出错指令的地址）, 调度器已启动 u8, 原因文字]；它属于正在运行的这次启动，紧接着的重启以它为原因 */
  panic(p) {
    const fact = {
      at: ms(this.nowUs()), start: this.starts, core: p[0], pc: `0x${p.readUInt32LE(1).toString(16).padStart(8, '0')}`,
      schedulerStarted: p[5] !== 0, reason: p.subarray(6).toString('latin1'),
    };
    this.panics.push(fact);
    this.pendingPanic = fact;
  }

  /** 替身的 Z 帧：[esp_reset_reason u8]（旧替身没有载荷）；给这次启动所属的重启补上 IDF 记下的原因 */
  setup(p = Buffer.alloc(0)) {
    this.entries++; this.setupUs = this.nowUs();
    const idf = p.length ? RESET_REASONS[p[0]] ?? `code-${p[0]}` : null;
    const entry = this.current;
    if (!entry || entry.idfReason !== null || idf === null) return;
    entry.idfReason = idf;
    if (entry.reason === 'unknown') { entry.reason = idf; entry.unexpected = !EXPECTED.has(idf); }
  }

  /** setup：最后一次启动之后固件是否进了 setup()；setupAt：那一刻（仿真毫秒）；setupEntries：整次运行进 setup() 的次数（每次启动一次）；
   *  restarts：每次不是上电的启动；panics：每次 panic（QEMU 上进程内的重启看不到，panic 之后可能没有对应的 restarts 条目） */
  report() {
    return { level: 'library', via: 'hal-shim', setup: this.setupUs !== null, setupAt: ms(this.setupUs), starts: this.starts, setupEntries: this.entries, restarts: this.restarts, panics: this.panics };
  }

  warnings() {
    const out = [];
    if (this.starts && this.setupUs === null) {
      const since = Math.round(this.startedUs / 1000); const end = Math.round(this.nowUs() / 1000);
      out.push({
        driver: 'boot', symbols: [],
        message: `the firmware never reached setup(): it started at ${since} ms and was still in boot (bootloader, IDF start-up or C++ global constructors) when the run ended at ${end} ms; `
          + 'nothing in setup() or loop() ran, so devices that stay off or blank say nothing about the sketch logic',
      });
    }
    const unexpected = this.restarts.filter((r) => r.unexpected);
    if (unexpected.length) {
      const first = unexpected[0];
      out.push({
        driver: 'restart', symbols: [],
        message: `the firmware restarted unexpectedly ${unexpected.length} time(s); the first at ${first.at} ms (reason ${first.reason}${first.panic ? `: ${first.panic.reason}` : ''}); `
          + 'state read after such a restart comes from a fresh boot, not from one continuous run',
      });
    }
    return out;
  }
}
