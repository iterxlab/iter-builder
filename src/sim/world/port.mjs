/**
 * [INPUT]: 依赖 core/errors，./bus 的 I2cBus/SpiBus/UartLink。
 * [OUTPUT]: 对外提供 PHASE（同一时刻内的定时器次序：observe → input → settled）、McuPort（含 stop 正常停止请求与 stopped 事实、onLifecycle/lifecycle 固件生命周期事实出口、clock/clockOf/onClock 外设时钟（引擎不逐沿回放的方波）、replayInputs 把外部输入交给刚启动的固件）、
 *           nextInputDueUs()（下一个输入阶段定时器）与 observeBefore(us)（按各自时刻补读早于 us 的观测阶段定时器，触发期间 nowUs() 是那个定时器的时刻），
 *           runPort 运行循环（返回停止原因/微秒时刻；port.executing() 为假——MCU 关电或 ESP 族深睡，CPU 不执行——且不按墙钟配速时不按时间片切，直接走到下一个定时器或终点；
 *           上电且 hw.observeAcross 的端口（esp-emu）只按输入阶段定时器、时间片边界与终点切步，观测由引擎在批后补读）、TIME_EPSILON_US。
 *        虚拟网：net:<名字> 是器件之间不经 MCU 的连线（缓冲器输出接灯带输入），任何引擎都认，电平同一算式，但不作为 MCU 输入回灌引擎；设备 drive 可带理想时刻，边沿穿过器件时不丢波形时间。
 *        外设驱动与上下拉按 owner 分开记录，释放只撤回自身，冲突电平以 SIM_PIN_CONTENTION 拒绝。
 * [POS]: sim/world 的合同根；引擎只上报驱动事实（一次寄存器写入改动的几只脚可用 drivers() 整批上报）并实现 hw 钩子，设备只读电平和驱动电平（无源器件另可读 MCU 侧驱动事实 mcu() 并用 onMcu() 关注其变化）。引脚电平只有一个算式：out ?? ext ?? wire ?? pull ?? null。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../core/errors.mjs';
import { I2cBus, SpiBus, UartLink } from './bus.mjs';

const TIMELINE_CAP = 50_000;
/* 器件之间不经 MCU 的连线：net:<名字> */
export const VIRTUAL_NET = /^net:[A-Za-z0-9_.-]{1,64}$/;
/* 周期↔微秒来回换算有浮点误差：比任何引擎的一个时钟周期都小的差距都算“已到” */
export const TIME_EPSILON_US = 0.0005;

/* 同一时刻内的定时器次序（数值小的先跑）：
 *   observe：观测（at 断言、探针、时间窗的网格采样与窗末）——看到的是本时刻之前的一切加上固件跑到本时刻的结果，本时刻排定的任何输入都还没生效；
 *   input：其余一切（刺激、设备自己的定时器、发布、总线节拍），缺省阶段；
 *   settled：本时刻的输入及其同刻连锁都生效之后（时间窗的窗首采样）。
 * 于是时间窗是半开区间 [from, to)：窗首看到 from 时刻的输入生效之后，窗末看到 to 时刻的输入生效之前。 */
export const PHASE = Object.freeze({ observe: 0, input: 1, settled: 2 });

/* 最小二叉堆：按 (due, phase, seq) 升序，保证同 (due, phase) 严格 FIFO；取消与触发均以 timer.done 懒跳过，O(1) 取消、O(log N) 入/出堆。 */
function timerBefore(a, b) {
  return a.due < b.due || (a.due === b.due && (a.phase < b.phase || (a.phase === b.phase && a.seq < b.seq)));
}

function heapPush(heap, item) {
  let i = heap.length;
  heap.push(item);
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (!timerBefore(item, heap[parent])) break;
    heap[i] = heap[parent];
    i = parent;
  }
  heap[i] = item;
}

function heapPop(heap) {
  const len = heap.length;
  if (len === 0) return undefined;
  const top = heap[0];
  const last = heap.pop();
  const n = len - 1;
  if (n > 0) {
    let i = 0;
    for (;;) {
      const left = (i << 1) + 1;
      if (left >= n) break;
      const right = left + 1;
      const smallest = right < n && timerBefore(heap[right], heap[left]) ? right : left;
      if (!timerBefore(heap[smallest], last)) break;
      heap[i] = heap[smallest];
      i = smallest;
    }
    heap[i] = last;
  }
  return top;
}

function heapPeek(heap) {
  while (heap.length && heap[0].done) heapPop(heap);
  return heap.length ? heap[0] : undefined;
}

export class McuPort {
  /**
   * @param {{engine: string, caps: string[], resolve: (name: string) => string|null, hw: object, buses?: {i2c?: number, spi?: number, uart?: number}, via?: string}} o
   *   via：外设经什么到达固件（例如 'hal-shim'：Arduino HAL 被固件替身接管）；省略 = 芯片外设模型直连。
   *   capVia：按能力覆盖 via（例如 esp-emu 的 wifi 由模拟器自己的射频模型承载），引擎在建好端口后填写
   *   hw：nowUs()、input(pin, level)、digitalPin?(pin)、adcPin?(pin)、analog?(pin, volts)、boot()、halt()、idleTo(us)、step(targetUs)、retarget?(us)、
   *       i2cIndex?(sda, scl)、spiIndex?(sck, mosi?)、uartIndex?(tx?, rx?)（只接一个方向时另一根是 undefined）、console?(bytes)、transitionPower?(on, apply)
   */
  constructor({ engine, caps, resolve, hw, buses = {}, via }) {
    Object.assign(this, { engine, resolve, hw, via, capVia: {}, caps: new Set(caps) });
    this.pins = new Map();
    this.anyPin = [];
    this.timers = [];
    this.inputTimers = [];
    this.hasInputHeap = Boolean(hw.observeAcross);
    this.timerSeq = 0;
    this.timeline = [];
    this.timelineTruncated = false;
    this.analogs = new Map();
    this.readers = new Map();
    this.powered = false;
    this.bootListeners = [];
    this.lifecycleListeners = [];
    this.clocks = new Map();
    this.clockListeners = [];
    this.i2c = Array.from({ length: buses.i2c ?? 0 }, () => new I2cBus());
    this.spi = Array.from({ length: buses.spi ?? 0 }, () => new SpiBus());
    this.uart = Array.from({ length: buses.uart ?? 0 }, () => new UartLink((us, fn) => this.after(us, fn), this));
    this.activity = new Map();
    this._retarget = hw.retarget ? (due, phase) => hw.retarget(due, phase) : null;
  }

  /* ---------------- 总线活动：哪些设备在一段时间里收到了总线事务（I2C 地址头被应答、SPI 片选中的字节）；
   *  固件替身在图形库调用前后打括号，括号里收到流量的设备就是这块绘图面的屏（文字归属） ---------------- */
  watchActivity(key) { this.activity.set(key, new Set()); }

  endActivity(key) {
    const seen = this.activity.get(key);
    this.activity.delete(key);
    return seen ? [...seen] : [];
  }

  touch(id) {
    if (this.activity.size === 0) return;
    for (const seen of this.activity.values()) seen.add(id);
  }

  /* 补读观测时（observeBefore）当前时刻是那个观测自己的时刻，CPU 已经走到更后面 */
  nowUs() { return this.observingAt ?? this.hw.nowUs(); }

  has(cap) { return this.caps.has(cap); }

  pinName(name) {
    if (VIRTUAL_NET.test(String(name))) return String(name);
    const pin = this.resolve(String(name));
    if (!pin) throw fail('SIM_PIN_UNKNOWN', `pin ${name} does not exist on this ${this.engine} target`, { exit: EXIT.USAGE });
    return pin;
  }

  record(pin) {
    let r = this.pins.get(pin);
    if (!r) {
      const virtual = VIRTUAL_NET.test(pin);
      if (!virtual && this.hw.digitalPin?.(pin) === false)
        throw fail('SIM_PIN_NOT_DIGITAL', `${pin} has no digital GPIO on this ${this.engine} target`, { exit: EXIT.USAGE });
      r = { out: null, ext: null, pull: null, wire: null, level: null, input: 0, virtual, listeners: [], watchers: [], drivers: new Map(), pulls: new Map() };
      this.pins.set(pin, r);
    }
    return r;
  }

  level(pin) { return this.record(pin).level; }

  onPin(pin, listener) { this.record(pin).listeners.push(listener); }

  /* 任意引脚的电平变化（pin, level, us）：观测“全部引脚”时用，在该脚自己的监听之后调用 */
  onAnyPin(listener) { this.anyPin.push(listener); }
  /* 引擎每次冷启动固件（首次上电与关电后再开电）之后通知；宿主就绪不等于固件已开跑，静默固件也有这个事实 */
  onBoot(listener) { this.bootListeners.push(listener); }

  /* 固件生命周期事实（kind, data）：意外重启、深度睡眠的进入与快进（ESP 族，见 esp/boot.mjs、esp/sleep.mjs）；世界把它们发成 device: null 的事件 */
  onLifecycle(listener) { this.lifecycleListeners.push(listener); }

  lifecycle(kind, data) { for (const listener of this.lifecycleListeners) listener(kind, data); }

  /* MCU 自己是否在输出驱动这只脚（区分推挽输出与上拉输入） */
  driven(pin) { return this.record(pin).out !== null; }

  /* MCU 自己在这个脚上的驱动事实（不含任何外部驱动）及其变化：无源器件据此分辨谁在驱动；外部驱动遮住电平时 onPin 不触发，onMcu 照样触发 */
  mcu(pin) { const { out, pull } = this.record(pin); return { out, pull }; }

  onMcu(pin, watcher) { this.record(pin).watchers.push(watcher); }

  /* 引擎上报：MCU 侧输出驱动 out（0/1/null=不输出）与内部上下拉 pull */
  driver(pin, out, pull) { this.driverAt(pin, out, pull, this.nowUs()); }

  /* 同上，但边沿时刻由引擎给出：波形是确定的、只是到达主机的批次有延迟时用理想时刻 */
  driverAt(pin, out, pull, us) {
    const r = this.record(pin);
    if (r.out === out && r.pull === pull) return;
    r.out = out; r.pull = pull;
    this.settle(pin, r, us);
    if (r.watchers.length) {
      for (let i = 0; i < r.watchers.length; i++) r.watchers[i](us);
    }
  }

  /* 同一时刻的一组驱动事实 [pin, out, pull]（一次端口寄存器写入改了几只脚）：按顺序逐只落定电平，全部落定后才通知 onMcu，
     关注者（无源器件）只看到写完后的状态，不会按逐位上报的中间态去驱动别的脚 */
  drivers(list, us = this.nowUs()) {
    const len = list.length;
    if (len === 0) return;
    if (len === 1) {
      const f = list[0];
      this.driverAt(f[0], f[1], f[2], us);
      return;
    }
    let moved = null;
    for (let i = 0; i < len; i++) {
      const f = list[i];
      const pin = f[0]; const out = f[1]; const pull = f[2];
      const r = this.record(pin);
      if (r.watchers.length && (r.out !== out || r.pull !== pull)) {
        if (!moved) moved = [r];
        else moved.push(r);
      }
      r.out = out; r.pull = pull;
      this.settle(pin, r, us);
    }
    if (moved) {
      for (let i = 0; i < moved.length; i++) {
        const watchers = moved[i].watchers;
        for (let j = 0; j < watchers.length; j++) watchers[j](us);
      }
    }
  }

  /* 外设时钟：硬件外设（ESP 替身里的 I2S BCLK/WS）在这只脚上输出由配置决定的方波，引擎不逐沿回放（几百 kHz 的边沿逐个排定时器太贵，
     接收方的数据也不经引脚而走总线枢纽）。这里登记 {hz, dutyPct, source}，startUs 为方波起点；引脚观测按它报频率、占空比与此刻的理想电平。
     null 撤销（disable、整机掉电）。设备按电平读这只脚（port.level）看到的仍是登记前的静态电平：方波不进电平算式。 */
  clock(pin, spec, us = this.nowUs()) {
    if (spec) this.clocks.set(pin, { ...spec, startUs: us }); else if (!this.clocks.delete(pin)) return;
    for (const listener of this.clockListeners) listener(pin, us);
  }

  clockOf(pin) { return this.clocks.get(pin) ?? null; }

  onClock(listener) { this.clockListeners.push(listener); }

  /* 设备侧：外部强驱动，null = 释放；us 是边沿的理想时刻（器件转发上游波形时用），省略为当前时刻 */
  drive(pin, level, us = this.nowUs(), owner = null) {
    const r = this.record(pin);
    if (level === null) {
      r.drivers.delete(owner);
      r.ext = r.drivers.size === 0 ? null : r.drivers.size === 1 ? r.drivers.values().next().value : this.resolveDrives(pin, r.drivers);
    } else {
      r.drivers.set(owner, level);
      r.ext = r.drivers.size === 1 ? level : this.resolveDrives(pin, r.drivers);
    }
    this.settle(pin, r, us);
  }

  resolveDrives(pin, owners) {
    if (owners.size === 0) return null;
    let first;
    let seen = false;
    for (const v of owners.values()) {
      if (!seen) { first = v; seen = true; }
      else if (v !== first) throw fail('SIM_PIN_CONTENTION', `${pin} has conflicting peripheral drive levels`, { exit: EXIT.USAGE });
    }
    return first;
  }

  /* 设备侧：外部上拉/下拉（如模块自带的上拉电阻），优先级低于任何强驱动 */
  wirePull(pin, level, owner = null) {
    const r = this.record(pin);
    if (level === null) {
      r.pulls.delete(owner);
      r.wire = r.pulls.size === 0 ? null : r.pulls.size === 1 ? r.pulls.values().next().value : this.resolveDrives(pin, r.pulls);
    } else {
      r.pulls.set(owner, level);
      r.wire = r.pulls.size === 1 ? level : this.resolveDrives(pin, r.pulls);
    }
    this.settle(pin, r);
  }

  settle(pin, r, us = this.nowUs()) {
    const input = r.ext ?? r.wire ?? r.pull ?? 0;
    if (input !== r.input) { r.input = input; if (this.powered && !r.virtual) this.hw.input(pin, input); }
    const level = r.out ?? r.ext ?? r.wire ?? r.pull ?? null;
    if (level === r.level) return;
    r.level = level;
    if (r.out !== null) this.logEdge(pin, level, us);
    const listeners = r.listeners;
    for (let i = 0; i < listeners.length; i++) listeners[i](level, us);
    const anyPin = this.anyPin;
    for (let i = 0; i < anyPin.length; i++) anyPin[i](pin, level, us);
  }

  logEdge(pin, level, us) {
    if (this.timeline.length >= TIMELINE_CAP) { this.timelineTruncated = true; return; }
    this.timeline.push({ ms: Math.round(us) / 1000, pin, level });
  }

  analog(pin, volts) {
    if (!this.hw.adcPin?.(pin)) throw fail('SIM_PIN_NOT_ANALOG', `${pin} has no ADC channel on this ${this.engine} target`, { exit: EXIT.USAGE });
    this.analogs.set(pin, volts);
    if (this.powered) this.hw.analog(pin, volts);
  }

  /* ---------------- 定时器：仿真时间线上的唯一调度点；引擎只跑到 nextDueUs ---------------- */
  after(us, fn, phase = PHASE.input) {
    if (!Number.isFinite(us) || us < 0) throw new Error(`invalid simulation delay: ${us}`);
    return this.at(this.nowUs() + us, fn, phase);
  }

  /* 绝对时刻定时：已过去的时刻在下一次 fireDue 立即补上，确定性波形因此不会累积漂移。
   * 队列按 (时刻, 阶段, 序号) 排序，同键先排先跑；到点回调里新排的同刻同阶段定时器（如 after(0)）仍在更晚阶段之前跑完 */
  at(dueUs, fn, phase = PHASE.input) {
    if (phase !== 0 && phase !== 1 && phase !== 2) throw new Error(`invalid timer phase: ${phase}`);
    const timer = { due: dueUs, phase, seq: ++this.timerSeq, fn, done: false };
    heapPush(this.timers, timer);
    if (phase === PHASE.input && this.hasInputHeap) heapPush(this.inputTimers, timer);
    /* 固件运行途中排进来的定时器：立刻收紧引擎这一步的终点，否则会迟到一整个时间片（带阶段：observeAcross 的引擎只让输入阶段收紧） */
    if (this._retarget) this._retarget(timer.due, timer.phase);
    return () => { timer.done = true; timer.fn = null; };
  }

  nextDueUs() { return this.stopped ? Infinity : heapPeek(this.timers)?.due ?? Infinity; }

  /* 下一个输入阶段的定时器（刺激、设备定时器、发布、总线节拍——可能改变固件看到的东西）；观测阶段（observe、settled）不算 */
  nextInputDueUs() {
    if (this.stopped) return Infinity;
    if (!this.hasInputHeap) {
      this.hasInputHeap = true;
      for (let i = 0; i < this.timers.length; i++) {
        const t = this.timers[i];
        if (!t.done && t.phase === PHASE.input) heapPush(this.inputTimers, t);
      }
    }
    return heapPeek(this.inputTimers)?.due ?? Infinity;
  }

  /* 补读观测（hw.observeAcross 的引擎在每批指令之后调用，us 是 CPU 此刻的时刻）：队首早于 us 的观测阶段定时器按各自的时刻依次触发，
   * 触发期间 nowUs() 是那个定时器自己的时刻。这些引擎上世界状态只在网格点与输入时刻变化（esp-emu：主机只在批网格点处理固件输出），
   * 所以补读到的正是那一刻的世界。碰到输入阶段的定时器就停：它本该截住 CPU，越过它是引擎的错，由引擎报告。
   * 停止之后与 fireDue 同一规则：只补完停止那一刻的 observe。 */
  observeBefore(us) {
    const timers = this.timers;
    if (timers.length === 0) return;
    const head = timers[0];
    if (!head.done && (head.phase === PHASE.input || head.due >= us - TIME_EPSILON_US)) return;
    for (;;) {
      const top = heapPeek(timers);
      if (!top || top.phase === PHASE.input || top.due >= us - TIME_EPSILON_US) break;
      if (this.stopped && (top.phase !== PHASE.observe || top.due > this.stopped.stoppedAtUs + TIME_EPSILON_US)) break;
      heapPop(timers);
      top.done = true;
      const fn = top.fn;
      top.fn = null;
      this.observingAt = top.due;
      try { fn(); } finally { this.observingAt = undefined; }
    }
  }

  stop(stoppedBy) {
    if (!this.stopped) this.stopped = { stoppedBy, stoppedAtUs: this.nowUs() };
  }

  fireDue() {
    const timers = this.timers;
    if (timers.length === 0) return;
    let nowLimit = this.nowUs() + TIME_EPSILON_US;
    const head = timers[0];
    if (!head.done && head.due > nowLimit) return;
    for (;;) {
      const top = heapPeek(timers);
      if (!top || top.due > nowLimit) break;
      // 失败后同刻观测仍完成；本时刻下一步输入以及更晚的刺激都不执行。
      if (this.stopped && (top.phase !== PHASE.observe || top.due > this.stopped.stoppedAtUs + TIME_EPSILON_US)) break;
      heapPop(timers);
      top.done = true;
      const fn = top.fn;
      top.fn = null;
      fn();
      if (timers.length === 0) break;
      nowLimit = this.nowUs() + TIME_EPSILON_US;
    }
  }

  /* ---------------- 电源：关电所有 MCU 侧驱动释放，开电冷启动并重放外部输入 ---------------- */
  // QEMU defers the shared world transition until the process is paused or ready to boot.
  transitionPower(on, apply) {
    if (this.hw.transitionPower) this.hw.transitionPower(on, apply);
    else apply();
  }

  powerOn() {
    if (this.powered) return;
    this.powered = true;
    this.hw.boot();
    this.replayInputs();
    for (const listener of this.bootListeners) listener();
  }

  /* 外部输入交给刚启动的固件：冷启动，以及引擎让固件复位重启（深睡唤醒）之后 */
  replayInputs() {
    for (const [pin, r] of this.pins) if (!r.virtual) this.hw.input(pin, r.input);
    for (const [pin, volts] of this.analogs) this.hw.analog(pin, volts);
  }

  powerOff() {
    if (!this.powered) return;
    this.hw.halt();
    this.powered = false;
    for (const link of this.uart) link.reset();
    for (const pin of [...this.clocks.keys()]) this.clock(pin, null);
    this.drivers([...this.pins.keys()].map((pin) => [pin, null, null]));
  }

  idleTo(us) { this.hw.idleTo(us); }

  /* CPU 此刻是否在执行指令：关电（没有固件在跑）与深度睡眠（hw.halted?.()，ESP 族）都不执行，其间只有定时器能改变世界 */
  executing() { return this.powered && !this.hw.halted?.(); }

  /* 逻辑读取：没有周期精确 GPIO 的引擎（ESP 替身）把时序读取交给主机，设备在这里登记答案；有 edges 的引擎走真实边沿，永远问不到这里 */
  answerRead(kind, pin, fn) { this.readers.set(`${kind}|${pin}`, fn); }

  askRead(kind, pin, ...args) { return this.readers.get(`${kind}|${pin}`)?.(...args); }

  /* 硬件总线归属：只有引擎声明这组引脚属于某个外设实例才返回总线 */
  i2cBus(sda, scl) { return this.i2c[this.hw.i2cIndex?.(sda, scl) ?? -1] ?? null; }

  /* SPI 按时钟线归属：sck 属于哪个外设实例；给了 mosi 时它还必须是该实例的 MOSI 脚（没接 MOSI 的只读器件不给） */
  spiBus(sck, mosi) { return this.spi[this.hw.spiIndex?.(sck, mosi) ?? -1] ?? null; }

  uartLink(tx, rx) { return this.uart[this.hw.uartIndex?.(tx, rx) ?? -1] ?? null; }

  console(bytes) {
    if (!this.hw.console) throw fail('SIM_INPUT_UNSUPPORTED', `${this.engine} has no serial console input`, { exit: EXIT.ENV });
    this.hw.console(bytes);
  }
}

/* ------------------------------------------------------------------ *
 *  运行循环：所有进程内引擎共用；跑到下一个定时器或时间片边界，触发定时器，按需让出事件循环或按墙钟配速。
 *  CPU 不执行时（port.executing() 为假：MCU 关电，或 hw.halted?.() 的深度睡眠）没有时间片：直接走到下一个定时器（刺激、设备定时器、断言与探针的采样点、唤醒、再上电）或运行终点，
 *  其间没有任何东西会改变（设备的时间都按虚拟时钟计算，关电时各引擎的 idleTo 只把时钟推到目标），按片空转只是浪费；每个定时器仍在它自己的时刻、按 PHASE 次序触发。
 *  没有终点也没有定时器时只走一片并让出（信号才能停下它）。按墙钟配速（realtime）时照旧切片：虚拟时间跟着墙钟走，快进省不下墙钟，
 *  而运行中注入（world.send，例如宿主重新上电）要在下一片边界生效，一步跳到终点会把注入推迟到那时。
 * ------------------------------------------------------------------ */
const SLICE_US = 3000;
const YIELD_MS = 8;
const tickOver = () => new Promise(setImmediate);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function runPort({ port, durationUs, signal, realtime = false, before, step }) {
  const wallStart = performance.now();
  let yieldedAt = wallStart;
  const hasBefore = typeof before === 'function';
  const observeAcross = Boolean(port.hw.observeAcross);
  let clockPoll = 0;
  while (!signal?.aborted && !port.stopped) {
    let now = port.nowUs();
    if (durationUs - now <= TIME_EPSILON_US) break;
    if (hasBefore) {
      before();
      if (signal?.aborted || port.stopped) break;
      now = port.nowUs();
    }
    /* 只有 CPU 在执行、或按墙钟配速（运行中注入在下一片边界生效，片长就是注入的时间分辨率）时才切片 */
    const sliced = realtime || port.executing();
    /* 上电且引擎自己补读观测（hw.observeAcross：step 在醒着与深睡时都按各自时刻补读越过的观测）时观测不截断这一步：只有输入阶段的定时器、时间片边界与终点决定一步跑到哪 */
    const due = port.powered && observeAcross ? port.nextInputDueUs() : port.nextDueUs();
    const reach = Math.min(durationUs, due, sliced ? now + SLICE_US : Infinity);
    const target = Number.isFinite(reach) ? reach : now + SLICE_US;
    const span = target - now;
    if (span > TIME_EPSILON_US) {
      if (port.powered) step(target); else port.idleTo(target);
    }
    port.fireDue();
    if (realtime) {
      const nowWall = performance.now();
      const lead = port.nowUs() / 1000 - (nowWall - wallStart);
      if (lead > YIELD_MS) { await sleep(lead); yieldedAt = performance.now(); continue; }
      if (nowWall - yieldedAt > YIELD_MS) { await tickOver(); yieldedAt = performance.now(); }
    } else if (span >= SLICE_US - 1 || (++clockPoll & 15) === 0) {
      const nowWall = performance.now();
      if (nowWall - yieldedAt > YIELD_MS) { await tickOver(); yieldedAt = performance.now(); }
    }
  }
  port.fireDue();
  return port.stopped;
}
