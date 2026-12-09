/**
 * [INPUT]: 依赖 ./frame 的 EdgeMeter、./duration 的 DurationMeter；McuPort 的 pinName/onPin/onAnyPin/level/driven/after、clockOf/onClock（外设时钟）。
 * [OUTPUT]: 对外提供 PIN_PUBLISH_US、PIN_OBSERVATIONS、watchPins({port, observe, targets, onEvent, onChange}) → {unit(name), finish()}。
 *           每只被观测的引脚是一个只读单元（与设备单元同形：inst.state()、reach）：state() 含电平、驱动、占空比、频率、边沿数、高低电平时长及时钟来源（timing），供断言与探针读取；
 *           外设时钟（port.clock：ESP 替身的 I2S BCLK/WS）不逐沿回放，这些读数按登记的方波参数算，peripheralClock 给出来源（如 'i2s-bclk'），没有时为 null；
 *           observe 里的引脚（或 'all' 时电平变化过的每只 MCU 脚；虚拟网 net: 只在显式列出时观测）合并发布 {device: null, kind: 'pin', data: {pin, level, driven, dutyPct, frequencyHz}}。
 * [POS]: sim/world 的 MCU 引脚观测层；不认识芯片也不认识设备，电平来自 McuPort 的唯一算式，周期/占空比复用 EdgeMeter，发布节奏与设备相同（33 ms，变化才发）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { DurationMeter } from './duration.mjs';
import { EdgeMeter } from './frame.mjs';
import { VIRTUAL_NET } from './port.mjs';

export const PIN_PUBLISH_US = 33_000;
const usToMs = (us) => us / 1000;

/* 以下路径相对于 pinUnit.state；精确时长仅可用受控时钟作证。 */
export const PIN_OBSERVATIONS = [
  { path: 'level', type: 'number', unit: null },
  { path: 'driven', type: 'boolean', unit: null },
  { path: 'dutyPct', type: 'number', unit: '%' },
  { path: 'frequencyHz', type: 'number', unit: 'Hz' },
  { path: 'transitions', type: 'number', unit: null },
  ...['totalHighMs', 'totalLowMs', 'lastHighMs', 'lastLowMs'].map((path) => ({
    path, type: 'number', unit: 'ms', requiresControlledClock: true,
  })),
  { path: 'timing', type: 'string', unit: null },
  { path: 'peripheralClock', type: 'string', unit: null, nullable: true },
];

/* 最近一段完整高/低电平：时钟段之后没有新的静态段时取时钟的半周期 */
function lastOf(meter, clockedUs, clockEndUs) {
  if (clockedUs === null || (meter.lastEndUs !== null && meter.lastEndUs > clockEndUs)) return meter.lastMs();
  return clockedUs / 1000;
}

function pinUnit(port, pin, timing, publishing, onEvent) {
  const rec = port.record?.(pin) ?? null;
  const readLevel = rec ? () => rec.level : () => port.level(pin);
  const readDriven = rec ? () => rec.out !== null : () => port.driven(pin);
  const meter = new EdgeMeter();
  const high = new DurationMeter(); const low = new DurationMeter();
  /* 引脚电平是固件真实输出（或真实输入）的结果：level 'device'，到达路径同端口 */
  const unit = { pin, publishing, transitions: 0, armed: false, published: null, reach: { level: 'device', ...(port.via ? { via: port.via } : {}) } };
  /* 外设时钟（port.clock）：方波不逐沿回放，读数按登记的参数算；结束的时钟段并进边沿数与高低电平时长 */
  const clocked = { edges: 0, highUs: 0, lowUs: 0, lastHighUs: null, lastLowUs: null, endUs: null };
  const clockSpan = (c, now) => {
    const us = Math.max(0, now - c.startUs); const periodUs = 1e6 / c.hz; const highUs = periodUs * (c.dutyPct / 100);
    const whole = Math.floor(us / periodUs); const rest = us - whole * periodUs;
    return { edges: Math.floor((us * c.hz * 2) / 1e6), highUs: whole * highUs + Math.min(rest, highUs), lowUs: whole * (periodUs - highUs) + Math.max(0, rest - highUs),
      level: rest < highUs ? 1 : 0, periodUs, pulseHighUs: highUs };
  };
  unit.clock = (c, us) => {
    if (c) { high.set(false, us); low.set(false, us); unit.clocking = c; return; }
    const done = unit.clocking; unit.clocking = null;
    if (!done) return;
    const span = clockSpan(done, us);
    clocked.edges += span.edges; clocked.highUs += span.highUs; clocked.lowUs += span.lowUs;
    clocked.lastHighUs = span.pulseHighUs; clocked.lastLowUs = span.periodUs - span.pulseHighUs; clocked.endUs = us;
    unit.measure(readLevel(), us);
  };
  unit.clocking = null;
  unit.state = () => {
    const now = port.nowUs(); const c = unit.clocking; const span = c ? clockSpan(c, now) : null;
    return {
      level: span ? span.level : readLevel(), driven: span ? true : readDriven(),
      dutyPct: c ? c.dutyPct : meter.dutyPct(now), frequencyHz: c ? c.hz : meter.frequencyHz(now),
      transitions: unit.transitions + clocked.edges + (span?.edges ?? 0),
      totalHighMs: high.totalMs(now) + usToMs(clocked.highUs + (span?.highUs ?? 0)), totalLowMs: low.totalMs(now) + usToMs(clocked.lowUs + (span?.lowUs ?? 0)),
      lastHighMs: span ? usToMs(span.pulseHighUs) : lastOf(high, clocked.lastHighUs, clocked.endUs), lastLowMs: span ? usToMs(span.periodUs - span.pulseHighUs) : lastOf(low, clocked.lastLowUs, clocked.endUs),
      timing, peripheralClock: c ? c.source : null,
    };
  };
  unit.inst = { state: unit.state };
  let pubKind = 0; let pubA = null; let pubB = null; let pubC = null;
  const onPublishTimer = () => { unit.armed = false; unit.publish(); };
  const arm = () => {
    if (!unit.publishing || unit.armed) return;
    unit.armed = true;
    port.after(PIN_PUBLISH_US, onPublishTimer);
  };
  unit.publish = () => {
    const now = port.nowUs();
    const active = meter.active(now);
    /* 周期信号还在跑：它停下来不会再有边沿，只能靠时间发现，所以继续按发布节奏回看，直到它静止 */
    if (active) arm();
    const c = unit.clocking;
    let kind; let a; let b; let d = 0;
    let level; let driven; let dutyPct; let frequencyHz;
    if (c) {
      kind = 1; a = c.source; b = c.dutyPct; d = c.hz;
      if (kind === pubKind && a === pubA && b === pubB && d === pubC) return;
      level = clockSpan(c, now).level; driven = true; dutyPct = c.dutyPct; frequencyHz = c.hz;
    } else if (active && meter.periodUs < PIN_PUBLISH_US) {
      dutyPct = meter.dutyPct(now); frequencyHz = meter.frequencyHz(now);
      kind = 2; a = Math.round(dutyPct ?? -1); b = Math.round(frequencyHz);
      if (kind === pubKind && a === pubA && b === pubB) return;
      level = readLevel(); driven = readDriven();
    } else {
      level = readLevel(); driven = readDriven();
      kind = 3; a = level; b = driven;
      if (kind === pubKind && a === pubA && b === pubB) return;
      dutyPct = meter.dutyPct(now); frequencyHz = meter.frequencyHz(now);
    }
    pubKind = kind; pubA = a; pubB = b; pubC = d;
    onEvent?.({ us: Math.round(now), device: null, kind: 'pin', data: { pin, level, driven, dutyPct, frequencyHz } });
  };
  unit.measure = (level, us) => { high.set(level === 1, us); low.set(level === 0, us); };
  unit.edge = (level, us) => { unit.measure(level, us); meter.edge(level, us); unit.transitions++; arm(); };
  return unit;
}

/**
 * @param {{port, timing: 'controlled'|'wall', observe: string[]|'all', targets: string[], onEvent?: (e) => void, onChange?: (unit) => void}} o
 *   targets：断言与探针用到的引脚（只读，不发事件，除非也在 observe 里）；onChange：每次电平变化后调用（时间窗按变化补采）。
 */
export function watchPins({ port, timing, observe, targets, onEvent, onChange }) {
  const units = new Map();
  const watch = (name, publishing, initialUs = port.nowUs()) => {
    const pin = port.pinName(name);
    let unit = units.get(pin);
    if (!unit) {
      unit = pinUnit(port, pin, timing, publishing, onEvent);
      unit.measure(port.level(pin), initialUs);
      units.set(pin, unit);
      port.onPin(pin, (level, us) => { unit.edge(level, us); onChange?.(unit); });
      const running = port.clockOf?.(pin);
      if (running) unit.clock(running, initialUs);
    }
    unit.publishing ||= publishing;
    return unit;
  };
  for (const name of targets) watch(name, false);
  if (Array.isArray(observe)) for (const name of observe) watch(name, true);
  /* 'all'：第一次变化时才认识这只脚；这次变化发生在它的监听登记之前，在这里补记 */
  if (observe === 'all') {
    for (const unit of units.values()) unit.publishing = true;
    port.onAnyPin((pin, level, us) => {
      if (units.has(pin) || VIRTUAL_NET.test(pin)) return;
      const unit = watch(pin, true, us);
      unit.edge(level, us);
      onChange?.(unit);
    });
  }
  /* 外设时钟开始或停下：电平算式不变（不触发 onPin），引脚单元按登记的方波改读数并发布 */
  port.onClock?.((pin, us) => {
    let unit = units.get(pin);
    if (!unit && observe === 'all' && !VIRTUAL_NET.test(pin)) unit = watch(pin, true, us);
    else if (unit) unit.clock(port.clockOf(pin), us);
    if (!unit) return;
    if (unit.publishing) unit.publish();
    onChange?.(unit);
  });
  return {
    unit: (name) => units.get(port.pinName(name)),
    finish() { for (const unit of units.values()) if (unit.publishing) unit.publish(); },
  };
}
