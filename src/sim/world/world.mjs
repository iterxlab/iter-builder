/**
 * [INPUT]: 依赖 core/errors、./port 的 PHASE、./wires 的 i2cFor/spiFor/uartFor、./wifi-air 的 wifiAir（Wi-Fi 空口）、./rf-air 的 rfAir（OOK/IR/nRF24/LoRa 零轮询闭环空口）、./checks 的 evaluateState/windowCheck/unverifiable/probeRecorder/unprobed、./circuit 的 normalizeStimulus、./pins 的 watchPins。
 * [OUTPUT]: 对外提供 capabilityGaps(devices, port) → unsupported 条目、
 *           createWorld({circuit, port, timing?: 'controlled'|'wall', onEvent, onStop?, unsupported?: 'fail'|'report', dropped?, reach?, text?}) → {pump, send, setPower, report, checks, probes, unsupported, warnings, text, finish}；warnings() 是运行中发现的 I2C 地址冲突（driver i2c-collision，按地址与应答者汇总），每个（地址, 应答者）组合第一次冲突时另发 device: null 的 i2c-address-collision 事件；circuit.stopOnFailure 请求确定失败时正常停止（保留同刻探针），onStop 通知会话取消后端。
 *           MAX_FOLLOW_UP_DEPTH：pump 同刻追加的代数上限（HOST_CONTRACT §5.2）。
 *        运行中注入：send 排队，pump 处理到收件箱空——应用一批时回调同步 send 的刺激是同刻追加，同一仿真时刻、按发出顺序紧接着生效，CPU 在其后才再执行；超过 MAX_FOLLOW_UP_DEPTH 代以 SIM_STIMULUS_LOOP 失败。
 * [POS]: sim/world 的装配层；把规范化电路实例化到 McuPort 上，负责刺激时间线、设备供电、事件合并发布（含引擎冷启动的 runtime-started，以及端口的固件生命周期事实 firmware-restart / deep-sleep / sleep-skip）、MCU 引脚观测（pin 事件）、
 *        断言（时刻 / 结束时 / 时间窗采样，目标是设备或 MCU 引脚）、探针（只记值）与最终状态；不含任何具体设备或芯片知识。
 *        公共整机供电由端口选择同步或等待引擎确认；设备供电、引脚释放与 power 事件一起生效。
 *        设备供电（HOST_CONTRACT §5.1）：有电 = 自己的开关（{device, power}）开着 且 供电来源有电（MCU 供电看整机电源，power:"external" 一直有电）；两种刺激各改一项、互不覆盖，实际供电由同一算式重新求出（regateDevicePower）。
 *        保持输入（§12）：机械触点走 io.contact，状态与供电无关地保存，断电释放引脚、再上电时由 applyDevicePower 按当时的触点重新接上（设备不各自重驱）；手的定时动作走不受供电门控的 io.handAfter。
 *        同一时刻的次序（port.mjs 的 PHASE）：at 断言 / 探针与时间窗的网格采样、窗末在该时刻排定的输入（刺激、设备定时器）之前读，窗首在之后读——时间窗是半开区间 [from, to)；结束时的断言 / 探针在一切都跑完之后读。
 *        发布：每个设备建好后的第一个发布窗口（33 ms）发布一次初始内容，之后由设备在输入变化时标记再发布（内容不变不发）。
 *        unsupported='report' 时引擎接不了的设备（能力缺口，以及调用方给的 dropped）不实例化，进 unsupported()，指向它们的刺激没有目标、断言 ok:null。
 *        能力：引擎声明的能力，加上电路里设备定义 provides 的能力（Wi-Fi 模组 provides wifi，没有射频的 MCU 也能接 wifi-ap）；Wi-Fi 帧经 ./wifi-air 在热点与站点（固件或模组）之间投递；OOK/IR/nRF24/LoRa 经 ./rf-air 挂到 port.rfAir 并在 io.rfAir 上按设备供电门控暴露。
 *        设备的 level/via：默认 'device' + 端口声明的到达路径（port.capVia[能力] ?? port.via），reach(type) 给出的接管路径覆盖它；设备定义的 level 是上限（总线监视器为 interface）。
 *        SPI 外设按 SCK 归属总线、片选决定事务，MOSI 可选（没接时收到 null）；可带 seen(mosi|null, miso|null, mode)：MISO 定下后看到这次传输的完整事实（监视器用），同样受供电门控；
 *        带 clock {cpha, cpol} 与 next() 的外设在位翻转 SPI 下逐位驱动自己的 miso 脚。
 *        屏上文字：端口带文字层（port.text，ESP 替身）且链接审计说固件走了被接管的绘制入口（text.observable）时，文字事件（device: null）照发，
 *        断言/探针的 text 目标（'*' 或设备 id）level 'library'；否则 text 目标 ok:null，code TEXT_UNOBSERVABLE。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../core/errors.mjs';
import { evaluateState, probeRecorder, statePathReader, unprobed, unverifiable, windowCheck } from './checks.mjs';
import { normalizeStimulus } from './circuit.mjs';
import { watchPins } from './pins.mjs';
import { PHASE } from './port.mjs';
import { rfAir } from './rf-air.mjs';
import { wifiAir } from './wifi-air.mjs';
import { i2cFor, spiFor, uartFor } from './wires.mjs';

const PUBLISH_US = 33_000;

/* 同一次 pump 里同刻追加的最大代数（第 0 代是进入 pump 时已排队的注入）。一代 = 宿主对上一代刺激的事件同步作出的一次反应，
 * 跟随固件进度的驱动器每次观察最多推进一步（test/sim/follow.mjs），合法脚本的代数等于同一时刻内接连完成、中间不需要仿真时间的步骤数；
 * 64 远多于任何这样的脚本，而反馈环（每个刺激的事件再发刺激）在任何界限下都不会自己停下：超过即 SIM_STIMULUS_LOOP。 */
export const MAX_FOLLOW_UP_DEPTH = 64;

function stimulusLoop(port, inbox) {
  const us = Math.round(port.nowUs());
  const pending = inbox.slice(0, 3).map(({ op, device, on, action }) => ({ op, ...(device !== undefined ? { device } : {}), ...(on !== undefined ? { on } : {}), ...(action !== undefined ? { action } : {}) }));
  return fail('SIM_STIMULUS_LOOP', `stimuli injected from event callbacks kept re-injecting at ${us} µs for more than ${MAX_FOLLOW_UP_DEPTH} generations without simulated time advancing`, {
    exit: EXIT.USAGE, details: { us, depth: MAX_FOLLOW_UP_DEPTH, pending },
    fix: 'an onDeviceEvent / onSerial callback answers the events of its own stimuli with new stimuli; react to each observed step once (test/sim/follow.mjs) or schedule the next input at a later time in circuit.stimuli',
  });
}

/* 能力由引擎给出，或由电路里的设备提供（定义里的 provides：Wi-Fi 模组让没有射频的 MCU 也能接 wifi-ap） */
const hostable = (devices, port) => { const provided = new Set(devices.flatMap((d) => d.def.provides ?? [])); return (cap) => port.has(cap) || provided.has(cap); };
const missingCaps = (devices, port) => { const has = hostable(devices, port); return devices.flatMap((d) => d.def.needs.filter((cap) => !has(cap)).map((cap) => ({ device: d.id, type: d.type, needs: cap }))); };

/** 能力缺口：每个接不了的设备一条 unsupported 条目（DEVICE_CAPABILITY_MISSING）。 */
export function capabilityGaps(devices, port) {
  const has = hostable(devices, port);
  return devices.map((d) => ({ d, needs: d.def.needs.filter((cap) => !has(cap)) })).filter((g) => g.needs.length).map(({ d, needs }) => ({
    device: d.id, type: d.type, code: 'DEVICE_CAPABILITY_MISSING', reason: `${port.engine} cannot host ${d.id} (${d.type}): it needs ${needs.join(', ')}`,
  }));
}

function assertCapabilities(devices, port) {
  const gaps = missingCaps(devices, port);
  if (!gaps.length) return;
  throw fail('SIM_DEVICE_UNSUPPORTED', `${port.engine} cannot host: ${gaps.map((g) => `${g.device} (${g.type}) needs ${g.needs}`).join('; ')}`, {
    exit: EXIT.ENV, details: { engine: port.engine, capabilities: [...port.caps], gaps },
  });
}

/* 'fail'：缺口整次失败（CLI 与测试默认）；'report'：缺口与调用方给的 dropped 一起进 unsupported，同一设备只记第一条 */
const UNHOSTED = {
  fail(devices, port) { assertCapabilities(devices, port); return []; },
  report(devices, port, dropped) {
    const seen = new Set();
    return [...capabilityGaps(devices, port), ...dropped].filter((u) => !seen.has(u.device) && seen.add(u.device));
  },
};

/* I2C 地址冲突汇总成一条 warnings（每个 地址 + 应答者组合一条） */
const hex2 = (n) => `0x${n.toString(16).padStart(2, '0')}`;
function collisionWarning({ address, devices, count, firstUs }) {
  const firstMs = Math.round(firstUs / 1000);
  return {
    driver: 'i2c-collision', symbols: [], code: 'SIM_I2C_ADDRESS_COLLISION', address, devices, count, firstMs,
    message: `SIM_I2C_ADDRESS_COLLISION: ${devices.join(', ')} answered I2C address ${hex2(address)} at the same time ${count} time(s), first at ${firstMs} ms; `
      + 'each write reached all of them and reads returned the wired-AND of their outputs. Hold all but one same-address part in shutdown (XSHUT / CE low) '
      + 'or move them to distinct addresses before addressing them',
  };
}

/* 设备看到的全部世界：引脚按接线名访问，所有回调受本设备供电门控；i2cWatch(bus) 让世界听这条 I2C 总线的地址冲突 */
function deviceIo(spec, port, timing, sink, onMark, i2cWatch, busGates, air) {
  const pins = Object.fromEntries(Object.entries(spec.pins).map(([key, name]) => [key, port.pinName(name)]));
  const recCache = Object.create(null);
  const recOf = (key) => {
    let r = recCache[key];
    if (r === undefined) { r = port.record(pins[key]); recCache[key] = r; }
    return r;
  };
  const owned = new Set();
  /* 机械触点（io.contact）此刻的状态：引脚 → 触点接到的电平。与供电无关地保存，有电时作用在引脚上，再有电时由 applyDevicePower 按它重新接上 */
  const contacts = new Map();
  /* switchOn：器件自己的电源开关（{device, power} 刺激），powered：此刻实际有没有电 = 开关开着且供电来源有电（world.supplied） */
  const live = { powered: true, switchOn: true, armed: false, inst: null };
  const gate = (fn) => (...args) => (live.powered ? fn(...args) : undefined);
  const gate0 = (fn) => () => (live.powered ? fn() : undefined);
  const gate1 = (fn) => (a) => (live.powered ? fn(a) : undefined);
  const gate2 = (fn) => (a, b) => (live.powered ? fn(a, b) : undefined);
  const gate3 = (fn) => (a, b, c) => (live.powered ? fn(a, b, c) : undefined);
  const isPowered = () => live.powered;
  const hasBusGates = busGates.length > 0;
  const linked = hasBusGates
    ? () => live.powered && busGates.every((item) => item.connected())
    : () => true;
  const transportPower = [];
  const io = {
    id: spec.id, params: spec.params, pins, timing,
    nowUs: () => port.nowUs(),
    after: (us, fn) => port.after(us, gate0(fn)),
    at: (us, fn) => port.at(us, gate0(fn)),
    onPin: (key, fn) => port.onPin(pins[key], gate2(fn)),
    level: (key) => recOf(key).level,
    mcu: (key) => { const r = recOf(key); return { out: r.out, pull: r.pull }; },
    onMcu: (key, fn) => port.onMcu(pins[key], gate1(fn)),
    has: (key) => pins[key] !== undefined,
    preciseEdges: port.has('edges'),
    answer: (kind, key, fn) => port.answerRead(kind, pins[key], gate(fn)),
    drive: (key, level, us) => { const pin = pins[key]; owned.add(pin); port.drive(pin, live.powered ? level : null, us, spec.id); },
    /* 机械触点（按键、键位开关、编码器的滑动触点）：level 是触点闭合时接到的电平，null = 断开。触点状态是手的事实，不随供电变化：
     * 没电时照样记下（引脚上不作用），设备再有电的那一刻世界层按记下的状态重新接上——设备不必在 power(true) 里自己重驱 */
    contact: (key, level, us) => {
      const pin = pins[key];
      owned.add(pin);
      if (level === null) contacts.delete(pin); else contacts.set(pin, level);
      port.drive(pin, live.powered ? level : null, us, spec.id);
    },
    /* 手的定时动作（hold 到点松开、最短按压后松开）：不受设备供电门控，没电时也在自己的时刻发生；回调里只应改触点与手的状态 */
    handAfter: (us, fn) => port.after(us, fn),
    wirePull: (key, level) => port.wirePull(pins[key], level, spec.id),
    analog: (key, volts) => port.analog(pins[key], volts),
    /* 地址头被应答、SPI 字节送达时记一次总线活动（文字归属用），设备自己的回调照旧。
     * 返回改址函数：器件写了自己的地址寄存器就调它（只改自己）；同址器件可以同时登记，冲突在事务时刻判（./bus 的 I2cBus） */
    i2c: (address, device) => {
      const bus = i2cFor(port, pins.sda, pins.scl);
      i2cWatch(bus);
      const alive = hasBusGates ? () => live.powered && linked() : isPowered;
      const endpoint = { ...device, id: spec.id, alive, begin: (write) => { port.touch(spec.id); device.begin?.(write); } };
      for (const item of busGates) item.listen((up) => { if (!up) bus.disconnect(endpoint); });
      if (hasBusGates) transportPower.push(() => { if (!live.powered) bus.disconnect(endpoint); });
      return bus.attach(address, endpoint);
    },
    i2cBus: () => i2cFor(port, pins.sda, pins.scl),
    spi: (peer) => attachSpi(port, pins, peer, live, spec.id, gate0, gate2, gate3, (level) => io.drive('miso', level), busGates, linked, transportPower),
    /* wire：收发共用的引脚键（单线总线舵机的 signal）；不给就用 tx / rx 两根 */
    uart: (baud, onByte, wire) => attachUart(port, wire ? { tx: pins[wire], rx: pins[wire] } : pins, baud, gate1(onByte)),
    /* Wi-Fi 空口（./wifi-air）：wifi-ap 是热点，站点是固件自己（端口的 wifiLink）或电路里的 Wi-Fi 模组（wifiStation） */
    wifi: (config, onFrame) => wifiAir(port).ap(config, gate1(onFrame)),
    wifiStation: (onFrame) => wifiAir(port).station(gate1(onFrame)),
    /* 无线/红外闭环空口（./rf-air）：OOK / IR / nRF24 / LoRa，按本设备供电门控 */
    rfAir: {
      ook: {
        tx: (freqMhz) => air.ook.attachTx({ id: spec.id, freqMhz, isPowered }),
        rx: (freqMhz, onCarrier) => air.ook.attachRx({ id: spec.id, freqMhz, isPowered, onCarrier: gate1(onCarrier) }),
      },
      ir: {
        tx: () => air.ir.attachTx({ id: spec.id, isPowered }),
        rx: ({ onMark, onFrame } = {}) => air.ir.attachRx({
          id: spec.id,
          isPowered,
          onMark: onMark ? gate2(onMark) : undefined,
          onFrame: onFrame ? gate1(onFrame) : undefined,
        }),
      },
      nrf24: {
        attach: (onPacket) => air.nrf24.attach({ id: spec.id, isPowered, onPacket: gate1(onPacket) }),
      },
      lora: {
        attach: (onPacket) => {
          const link = air.lora.attach(gate1(onPacket), { id: spec.id, isPowered });
          return {
            send: (packet, opts) => (live.powered ? link.send(packet, opts) : 0),
            detach: () => link.detach(),
            peers: () => link.peers(),
          };
        },
        broadcast: (packet, opts) => (live.powered ? air.lora.broadcast({ from: spec.id, ...packet }, { from: spec.id, ...opts }) : 0),
        peers: () => air.lora.peers(spec.id),
      },
    },
    /* 固件自己开的软 AP 上的虚拟手机（wifi-client，../esp/softap-peer）：帧只在设备有电时收；软 AP 的事实（关联、启动停止）不门控，设备自己按供电处理 */
    softApPeer: ({ config, onFrame, onChange }) => port.softAp.attach({ config, onFrame: gate1(onFrame), onChange }),
    i2sHub: () => port.i2sHub?.(pins.bclk, pins.ws) ?? null,
    ble: () => port.ble,
    emit: (kind, data) => sink(spec.id, kind, data),
    /* 设备在状态变化的那一刻标记；发布要等合并窗（33 ms），变化记录（changes 窗）在标记的这一刻就采样 */
    mark: () => { onMark(spec.id); armPublish(io, live, port, sink); },
  };
  return { io, live, owned, contacts, transportPower };
}

/* SPI 接线规则（总线按 SCK 归属，片选决定事务）：
 *   MOSI 可选：没接 MOSI 的器件（MAX6675 这类只读器件）照样挂在 SCK 的总线上，收到的 MOSI 字节是 null（它的脚上没有数据）；
 *   器件的 MOSI 接在 MCU 这次驱动的 MOSI 之外的线上时，听到的是那条线的静态电平（高 0xFF、低 0x00、悬空 null）。
 *   MISO 只在接了时驱动：没接 miso 的器件照样收到字节（写入、内部状态照常），但交回的字节不上总线，MCU 读到的是空闲电平；
 *   位翻转 SPI 下，声明了时钟相位与 next() 的器件在自己的 miso 脚上逐位驱动（wires.mjs）。 */
const lineByte = (level) => (level === 1 ? 0xff : level === 0 ? 0x00 : null);
function attachSpi(port, pins, peer, live, specId, gate0, gate2, gate3, driveMiso, busGates, linked, transportPower) {
  const bus = spiFor(port, pins.sck, pins.mosi);
  const csPin = pins.cs;
  const csRec = csPin !== undefined ? port.record(csPin) : null;
  const selected = busGates.length
    ? () => linked() && (csRec === null || csRec.level === 0)
    : (csRec === null ? () => true : () => csRec.level === 0);
  const wiredMiso = pins.miso !== undefined;
  const rawByte = peer.byte;
  const spiByte = wiredMiso
    ? (b, mode) => { if (!live.powered) return undefined; port.touch(specId); return rawByte(b, mode); }
    : (b, mode) => { if (!live.powered) return undefined; port.touch(specId); rawByte(b, mode); return undefined; };
  const mosiPin = pins.mosi;
  const mosiRec = mosiPin !== undefined ? port.record(mosiPin) : null;
  const misoRec = wiredMiso ? port.record(pins.miso) : null;
  const heard = (value, line) => (mosiPin === undefined ? null : line === undefined || line === mosiPin ? value : lineByte(mosiRec.level));
  const entry = {
    selected, heard, byte: spiByte, ...(peer.seen ? { seen: gate3(peer.seen) } : {}),
    bits: {
      clock: peer.clock ?? null,
      mosi: () => (mosiRec === null ? undefined : mosiRec.level),
      miso: () => (misoRec === null ? undefined : misoRec.level),
      next: wiredMiso && peer.next ? gate0(peer.next) : null,
      drive: (level) => driveMiso(level),
    },
  };
  bus.attach(entry);
  if (busGates.length) {
    let previous = false;
    const syncSelect = () => {
      const on = selected();
      if (on === previous) return;
      previous = on;
      if (on) { peer.select?.(true, port.nowUs()); bus.select(entry, true); }
      else { bus.select(entry, false); peer.select?.(false, port.nowUs()); }
    };
    for (const item of busGates) item.listen(syncSelect);
    transportPower.push(syncSelect);
    if (csPin !== undefined) port.onPin(csPin, gate0(syncSelect));
    syncSelect();
    return;
  }
  /* 片选有效：器件先进入事务，位流再对齐字节并移出第一位；片选释放：先放开 MISO，再通知器件 */
  if (csPin !== undefined) {
    port.onPin(csPin, gate2((level, us) => {
      if (level === 0) { peer.select?.(true, us); bus.select(entry, true); } else { bus.select(entry, false); peer.select?.(false, us); }
    }));
  }
}

function attachUart(port, pins, baud, onByte) {
  const link = uartFor(port, pins.tx, pins.rx);
  link.setBaud(baud);
  link.onByte(onByte);
  /* onByte(byte, startUs?)：startUs 是这个字节起始位上线的时刻（引擎给不出时为 undefined）。写字节的函数；setBaud 供设备在自身重启后改用新波特率（如 LD2410 的 0x00A1） */
  /* 外设的 TX 没接到 MCU（pins.rx 不给）时，写的字节到不了任何地方 */
  const write = pins.rx === undefined ? () => {} : (bytes) => link.write(bytes);
  write.setBaud = (rate) => link.setBaud(rate);
  /* MCU 此刻是否正在发一个外设还没收到的字节（起始位已上线） */
  write.hostSending = () => link.mcuSending();
  return write;
}

function armPublish(io, live, port, sink) {
  /* A power transition can itself change a reportable state; only device callbacks are power-gated. */
  if (live.armed) return;
  live.armed = true;
  port.after(PUBLISH_US, () => { live.armed = false; publish(io.id, live, sink); });
}

function publish(id, live, sink) {
  const out = live.inst?.publish?.();
  if (out) sink(id, out.kind, out.data);
}

/* 器件有电 = 自己的开关开着 且 供电来源有电（MCU 供电的器件看整机电源，power:"external" 的器件看自己的外部电源，在这个世界里一直有电）。
 * 两种 power 刺激各改各的输入（开关 / 整机电源），实际供电由这一个算式重新求出：整机再上电不会打开被单独关掉的器件，整机没电时单独打开的器件也没有电。
 * 先只改门控（live.powered）并返回状态真的变了的器件，引脚释放与 inst.power 由调用方在合适的次序里做 */
function regateDevicePower(units, supplied) {
  const changed = units.filter((unit) => unit.live.powered !== (unit.live.switchOn && supplied(unit)));
  for (const unit of changed) unit.live.powered = !unit.live.powered;
  return changed;
}

/* 断电：释放这个设备的全部驱动（触点状态留着）；上电：设备先做自己的上电（可能补上断电期间的触点变化，此时已有电、直接作用），
 * 再把每个闭合的触点按此刻的状态接到引脚上——断电期间按下、一直按着的键在上电这一刻接通，同一电平重复驱动不产生边沿 */
function applyDevicePower(unit, port) {
  const on = unit.live.powered;
  if (!on) for (const pin of unit.owned) port.drive(pin, null, undefined, unit.io.id);
  unit.inst.power?.(on);
  for (const sync of unit.transportPower) sync();
  if (on) for (const [pin, level] of unit.contacts) port.drive(pin, level, undefined, unit.io.id);
}

const STIMULUS_OPS = {
  power: (w, s) => w.setPower(s.on),
  console: (w, s) => w.port.console(Buffer.from(s.data, 'utf8')),
  'device-power': (w, s) => {
    const unit = w.unit(s.device);
    unit.live.switchOn = s.on;
    for (const changed of regateDevicePower([unit], w.supplied)) applyDevicePower(changed, w.port);
  },
  action: (w, s) => w.act(s),
};

/* 按时间网格采样：from 起每 every 一次直到 to（含两端），走到 to 记 reached。
 * 时间窗是半开区间 [from, to)：窗首在 from 时刻的输入及其同刻连锁生效之后采（PHASE.settled），
 * 窗内与窗末在同刻输入之前采（PHASE.observe），所以 to 时刻排定的输入（下一步的按键）不属于这个窗；
 * from === to 的窗只有窗末一次采样（与同一时刻的 at 观测相同）。open/close 让调用方知道窗口何时开始接受事件补采 */
function sampleGrid(port, { fromUs, toUs, everyUs }, sample, { open = () => {}, reached }) {
  const tick = (due) => port.at(due, () => {
    if (due === fromUs) open();
    sample();
    if (due < toUs) tick(Math.min(due + everyUs, toUs)); else reached();
  }, due === fromUs && fromUs < toUs ? PHASE.settled : PHASE.observe);
  tick(fromUs);
}

/* 断言三种时机：结束时、某一时刻、时间窗（按 every 采样并在目标变化时补采：设备发事件、引脚电平变化；只读目标的 state()，不建整份报告）。
 * 同一时刻的次序见 port.mjs 的 PHASE：at 断言看到的是该时刻排定的输入生效之前的状态，时间窗是 [from, to) */
function scheduleChecks(expects, targetOf, port, stopOnFailure, onStop) {
  const slots = expects.map((e) => ({ e, unit: targetOf(e), result: null }));
  const live = slots.filter((s) => s.unit);
  const windows = [];
  const decide = (slot, result) => {
    if (stopOnFailure && !port.stopped && slot.e.stopOnFailure !== false && result.ok === false && result.actual !== undefined) {
      port.stop('check-failed');
      onStop?.('check-failed');
    }
  };
  for (const slot of live.filter((s) => s.e.kind === 'at')) port.after(slot.e.us, () => {
    slot.result = evaluateState(slot.e, slot.unit.inst.state(), slot.unit.read);
    decide(slot, slot.result);
  }, PHASE.observe);
  for (const slot of live.filter((s) => s.e.kind === 'window')) {
    const w = { slot, acc: windowCheck(slot.e, slot.unit.read), open: false, reached: false };
    const sample = () => w.acc.sample(slot.unit.inst.state(), Math.round(port.nowUs()));
    sampleGrid(port, slot.e, sample, { open: () => { w.open = true; }, reached: () => {
      w.reached = true;
      decide(slot, w.acc.result(true));
    } });
    /* 事件补采只在窗口开着时：窗首采样之后、窗末采样之前（窗末之后同刻输入引起的变化属于下一个窗） */
    w.onEvent = () => { if (w.open && !w.reached) sample(); };
    windows.push(w);
  }
  /* changes 窗要的是每次变化的时刻：设备标记变化时立即补采（其余窗口仍按事件补采，判定不变） */
  const windowsByUnit = new Map();
  const tracingByUnit = new Map();
  for (let i = 0; i < windows.length; i++) {
    const w = windows[i];
    const u = w.slot.unit;
    let list = windowsByUnit.get(u);
    if (!list) { list = []; windowsByUnit.set(u, list); }
    list.push(w);
    if (w.slot.e.mode === 'changes') {
      let tlist = tracingByUnit.get(u);
      if (!tlist) { tlist = []; tracingByUnit.set(u, tlist); }
      tlist.push(w);
    }
  }
  return {
    hasWindows: windowsByUnit.size > 0,
    hasTracing: tracingByUnit.size > 0,
    /* 目标变化：落在窗口内就额外采一次，随事件发生的变化（按键、读取、事务、引脚边沿）不会漏在两次定时采样之间；合并发布的设备事件（33 ms）抓不住比 every 更短的电平脉冲 */
    event(unit) {
      const list = windowsByUnit.get(unit);
      if (list) for (let i = 0; i < list.length; i++) list[i].onEvent();
    },
    marked(unit) {
      const list = tracingByUnit.get(unit);
      if (list) for (let i = 0; i < list.length; i++) list[i].onEvent();
    },
    results(goneCode) {
      for (const w of windows) w.slot.result = w.acc.result(w.reached);
      return slots.map(({ e, unit, result }) => {
        if (!unit) return unverifiable(e, goneCode(e));
        if (e.kind === 'end') return withLevel(evaluateState(e, unit.inst.state(), unit.read), unit);
        return withLevel(result ?? unverifiable(e, 'CHECK_NOT_REACHED'), unit);
      });
    },
  };
}

/* 探针：同样三种时机，只按时间网格记值（不补采、不判定）；结束时的探针在取结果时读一次 */
function scheduleProbes(probes, targetOf, port) {
  const slots = probes.map((p) => { const unit = targetOf(p); return { p, unit, rec: probeRecorder(p, unit?.read), complete: false }; });
  for (const slot of slots.filter((s) => s.unit && s.p.kind !== 'end')) {
    const sample = () => slot.rec.sample(slot.unit.inst.state(), Math.round(port.nowUs()));
    const grid = slot.p.kind === 'at' ? { fromUs: slot.p.us, toUs: slot.p.us, everyUs: 1 } : slot.p;
    sampleGrid(port, grid, sample, { reached: () => { slot.complete = true; } });
  }
  return (goneCode) => slots.map(({ p, unit, rec, complete }) => {
    if (!unit) return unprobed(p, goneCode(p));
    if (p.kind !== 'end') return rec.result(complete);
    const atEnd = probeRecorder(p, unit.read);
    atEnd.sample(unit.inst.state(), Math.round(port.nowUs()));
    return atEnd.result(true);
  });
}

const LEVEL_RANK = { unverifiable: 0, interface: 1, library: 2, device: 3 };

/* 设备到达路径：默认真查（device），via 取设备所需能力的专用路径或端口的默认路径；接管表（reach）覆盖两者。
   设备定义的 level 是它自己的上限：总线监视器只看见接口上的收发，不论数据怎样到达，结论都不超过 interface */
function reachOf(spec, port, reach) {
  const via = spec.def.needs.map((cap) => port.capVia?.[cap]).find(Boolean) ?? port.via;
  const r = { level: 'device', ...(via ? { via } : {}), ...reach(spec.type) };
  const ceiling = spec.def.level;
  return ceiling && LEVEL_RANK[ceiling] < LEVEL_RANK[r.level] ? { ...r, level: ceiling } : r;
}

const withLevel = (r, unit) => (r.level ? r : { ...r, level: unit.reach.level });

/* 屏上文字（MCU 级事实）：端口有文字层且链接审计确认固件走了被接管的绘制入口才查得了，否则如实是 unverifiable */
function textReport(port, text) {
  if (port.text && text?.observable) return { level: 'library', via: 'text-takeover', libraries: text.libraries };
  const reason = port.text ? text?.reason : `${port.engine} does not observe library text drawing; text facts come from the ESP32-family and RP2040 firmware shims`;
  return { level: 'unverifiable', code: 'TEXT_UNOBSERVABLE', reason };
}

export function createWorld({ circuit, port, timing = 'controlled', onEvent, onStop, unsupported = 'fail', dropped = [], reach = () => null, text = null }) {
  const gone = UNHOSTED[unsupported](circuit.devices, port, dropped);
  const goneById = new Map(gone.map((u) => [u.device, u]));
  for (const spec of circuit.devices) {
    const missing = spec.gatedBy?.find((id) => goneById.has(id));
    if (!missing || goneById.has(spec.id)) continue;
    const issue = { device: spec.id, type: spec.type, code: 'DEVICE_CAPABILITY_MISSING', reason: `${spec.id} needs unavailable bus-gate ${missing}` };
    gone.push(issue);
    goneById.set(spec.id, issue);
  }
  const hosted = circuit.devices.filter((d) => !goneById.has(d.id));
  const counts = new Map();
  let checks = null;
  const sink = (device, kind, data) => {
    counts.set(device, (counts.get(device) ?? 0) + 1);
    onEvent?.({ us: Math.round(port.nowUs()), device, kind, data });
    if (checks?.hasWindows) checks.event(units.get(device));
  };
  /* I2C 地址冲突（同一地址头有多于一个器件应答，./bus 的 I2cBus）：每个（地址, 应答者）组合第一次出现时发 device: null 的 i2c-address-collision 事件
   * （固件轮询冲突地址时每次地址头都冲突，逐次发会淹没事件流），次数与首次时刻汇总进 warnings（driver 'i2c-collision'）。登记同址器件本身不是错误：XSHUT 逐颗改址之前它们就是同址的 */
  const collisions = new Map();
  const watchedBuses = new WeakSet();
  const i2cWatch = (bus) => {
    if (watchedBuses.has(bus)) return;
    watchedBuses.add(bus);
    bus.onCollision((fact) => {
      const us = Math.round(port.nowUs());
      const key = `${fact.address}|${fact.devices.join(',')}`;
      const seen = collisions.get(key);
      if (seen) { seen.count++; return; }
      collisions.set(key, { address: fact.address, devices: fact.devices, count: 1, firstUs: us });
      onEvent?.({ us, device: null, kind: 'i2c-address-collision', data: fact });
    });
  };
  const air = rfAir(port);
  const units = new Map();
  const ordered = [...hosted.filter((spec) => spec.type === 'bus-gate'), ...hosted.filter((spec) => spec.type !== 'bus-gate')];
  for (const spec of ordered) {
    const links = (spec.gatedBy ?? []).map((id) => units.get(id).inst);
    const unit = deviceIo(spec, port, timing, sink, (device) => { if (checks?.hasTracing) checks.marked(units.get(device)); }, i2cWatch, links, air);
    unit.spec = spec;
    unit.reach = reachOf(spec, port, reach);
    /* 状态路径读取：观测声明的 absent（按键取值的表里缺的键）在点值、时间窗与探针里同一口径 */
    unit.read = statePathReader(Array.isArray(spec.def.observations) ? spec.def.observations : []);
    unit.inst = spec.def.create(unit.io);
    unit.live.inst = unit.inst;
    units.set(spec.id, unit);
  }
  const sharedSupply = [...units.values()].filter((unit) => !unit.spec.external);
  /* 初始内容：设备一建好就有确定状态（如 H 桥输入全被下拉时是 coast），第一个发布窗口发布一次；
   * 只靠输入变化触发发布时，固件把引脚写成与上电同一电平的设备整次运行都不发事件，宿主直到结束才知道它的状态 */
  for (const unit of units.values()) unit.io.mark();
  /* MCU 引脚：断言与探针用到的脚只读观测，observe 里的脚（或 'all'）另发 pin 事件；未知引脚在这里（固件上电前）失败 */
  const pinTargets = [...circuit.expect, ...circuit.probes].filter((e) => e.pin !== undefined).map((e) => e.pin);
  port.onBoot(() => onEvent?.({ us: Math.round(port.nowUs()), device: null, kind: 'runtime-started', data: {} }));
  /* 固件生命周期（ESP 族）：firmware-restart（固件自己复位、深睡唤醒）、deep-sleep（入睡）、sleep-skip（睡眠被按事件快进到唤醒） */
  port.onLifecycle((kind, data) => onEvent?.({ us: Math.round(port.nowUs()), device: null, kind, data }));
  const pins = watchPins({ port, timing, observe: circuit.observe, targets: pinTargets, onEvent, onChange: (unit) => checks?.event(unit) });
  /* 文字目标：'*' 是 MCU 上的全部文字，设备 id 只看归属到它的绘图面；同一选择器共用一个只读单元 */
  const textInfo = textReport(port, text);
  const textUnits = new Map();
  const textUnit = (selector) => {
    if (textInfo.level !== 'library') return null;
    if (!textUnits.has(selector)) textUnits.set(selector, { inst: { state: () => port.text.view(selector === '*' ? null : selector) }, reach: { level: 'library' } });
    return textUnits.get(selector);
  };
  port.text?.listen((kind, data) => {
    onEvent?.({ us: Math.round(port.nowUs()), device: null, kind, data });
    for (const unit of textUnits.values()) checks?.event(unit);
  });
  const targetOf = (e) => (e.text !== undefined ? textUnit(e.text) : e.pin === undefined ? units.get(e.device) : pins.unit(e.pin));
  const goneCode = (e) => (e.text !== undefined ? textInfo.code : goneById.get(e.device).code);
  /* 指向不被支持设备的刺激没有目标：它们的结果已在 unsupported 里如实列出 */
  const hasTarget = (s) => s.device === undefined || units.has(s.device);
  const apply = (s) => { if (hasTarget(s)) STIMULUS_OPS[s.op](world, s); };
  const inbox = [];
  /* 整机电源（MCU 供电器件的供电来源）：只由 {power} 刺激改变，器件自己的开关不影响它 */
  let mcuSupply = true;
  const world = {
    port,
    unit: (id) => units.get(id),
    supplied: (unit) => unit.spec.external || mcuSupply,
    act(s) { units.get(s.device).inst.actions[s.action](s.args, s.files); },
    /* MCU 关电：MCU 供电的外设一起掉电（开关开着的才会再随整机上电）；声明 power:"external" 的外设继续运行 */
    setPower(on) {
      port.transitionPower(on, () => {
        if (on) port.powerOn();
        mcuSupply = on;
        // Close every shared-supply input gate before GPIO or any device drives are released.
        const changed = regateDevicePower(sharedSupply, world.supplied);
        if (!on) port.powerOff();
        for (const unit of changed) applyDevicePower(unit, port);
        onEvent?.({ us: Math.round(port.nowUs()), device: null, kind: 'power', data: { on } });
      });
    },
    /* 应用排队的运行中注入，直到收件箱空。应用一批刺激时宿主的回调（onDeviceEvent / onSerial）同步 send 的刺激是这一批的同刻追加：
     * 它们在同一仿真时刻、触发它们的那一批之后、按发出顺序紧接着生效（再下一代同理），CPU 在它们全部生效之前不再执行。
     * 只取进入时的快照会把追加留到运行循环的下一次迭代，而 CPU 不执行（关电、深睡）时那一次迭代之前循环已经一步走到下一个定时器或终点
     * （“断电回调里立即上电”因此从不生效）。追加的代数以 MAX_FOLLOW_UP_DEPTH 为界：每一代都只因宿主对上一代的事件作出同步反应而存在，
     * 其间仿真时间不动，超过界限说明回调构成反馈环，时间永远走不动，以 SIM_STIMULUS_LOOP 失败，不截断、不顺延。 */
    pump() {
      for (let depth = 0; inbox.length; depth++) {
        if (depth > MAX_FOLLOW_UP_DEPTH) throw stimulusLoop(port, inbox);
        for (const s of inbox.splice(0)) apply(s);
      }
    },
    /* 运行中注入：校验在调用方同步失败，生效点是下一个时间片边界；pump 途中由回调同步发出的是同刻追加（见 pump） */
    send(raw) { inbox.push(normalizeStimulus(raw, circuit.devices, circuit.media)); },
    report: () => Object.fromEntries([...units].map(([id, u]) => [id, reportUnit(u, counts.get(id) ?? 0)])),
    checks: () => checks.results(goneCode),
    probes: () => probes(goneCode),
    unsupported: () => gone,
    /* 运行中才发现的电路问题（会话层并进结果的 warnings）：I2C 地址冲突 */
    warnings: () => [...collisions.values()].map(collisionWarning),
    text: () => ({ ...textInfo, ...(textInfo.level === 'library' ? { surfaces: port.text.view(null).surfaces } : {}), ...(text?.blind?.length ? { blind: text.blind } : {}) }),
    finish() { port.text?.finish(); for (const u of units.values()) publish(u.spec.id, u.live, sink); pins.finish(); },
  };
  for (const s of circuit.stimuli.filter(hasTarget)) port.after(s.us, () => STIMULUS_OPS[s.op](world, s));
  checks = scheduleChecks(circuit.expect, targetOf, port, circuit.stopOnFailure, onStop);
  const probes = scheduleProbes(circuit.probes, targetOf, port);
  return world;
}

function reportUnit(unit, events) {
  return { type: unit.spec.type, powered: unit.live.powered, events, state: unit.inst.state(), ...unit.reach };
}
