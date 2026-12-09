/**
 * [INPUT]: 依赖 core/errors 的 fail/EXIT，../define 的 chipsByParam、flag、int、oneOf、observe、publishes、publisher、tiedAndWired、tiedParam、tiedProblem；../input/uart-peer 的 uartPeer、peerBytes、serialEvent；./modbus 的从站。
 * [OUTPUT]: 对外提供 rs485（半双工 RS-485 收发器：MAX485/MAX485ESA、MAX3485/MAX3485E、SP3485/SP3485E、SP485E、TP8485E，支持手动 DE/RE 与 autoDirection 自动流控模式）与 rs232（RS-232 电平转换：MAX232、MAX3232/MAX3232E、SP3232E/SP3232/SP3232EEN）设备定义、TRANSCEIVERS。
 * [POS]: sim/devices/uart 的线路收发器：MCU 的 UART 经它到场景可见的总线 / 线路一侧。逻辑层建模，不建模差分电压、终端电阻与线长。
 *        RS-485（MAX481/483/485/487–491 与 MAX3483/3485/3486/3488/3490/3491 数据手册的功能表，SP3485/SP3485E/SP485E 数据手册，TP8485E 数据手册）：
 *        - 手动方向（autoDirection = false，默认）：DE 高 = 驱动器使能，DI 上的电平驱动总线（DI 空闲高也是在驱动“1”）；DE 低 = 驱动器高阻。RE 低 = 接收器使能，RO 输出总线状态；RE 高 = RO 高阻。
 *          所以 MCU 发出的字节只有在 DE 高时上总线（低时计 dropped）；一个字节发送期间 DE 变化（典型错误：Serial.write 后不等 flush 就放开 DE）计 truncated，
 *          总线上那一帧是残缺的，不当成完整字节交给对端。DE / RE 悬空（没接 MCU 也没 tied）时手册没有确定电平：依赖它的判定计 unmodeled。
 *          接收器监听总线：DE 高且 RE 低时 MCU 收到自己发出的字节（回显，在字节发完时交给 RO，比线上晚一个字符时间）。
 *        - 自动流控（autoDirection = true，板上自动收发切换电路）：不可再接 de/re 引脚或声明 tied.de/tied.re（SIM_CIRCUIT_INVALID）；
 *          MCU 发字节时自动打开驱动器送上总线（不产生 DE 悬空 unmodeled，接收器关闭不产生回显），空闲时自动切回接收态监听总线；发送期间对端同时发字节照常记 collision。
 *        - 总线上另一方（场景的 send 动作、modbus 从站）发字节时驱动器使能：两个驱动器争用总线，手册只说限流与热关断，接收到的内容不确定——记 collision、计 unmodeled，这个字节不交给 RO。
 *        - 数据率上限：MAX485/MAX485ESA 2.5 Mbps、MAX3485/MAX3485E 10 Mbps（Maxim）、SP3485/SP3485E/SP485E 10 Mbps（MaxLinear）、TP8485E 250 kbps（3PEAK）；baud 超出时信号完整性不建模，计 unmodeled。
 *        - modbus 参数声明场景里的一台 Modbus RTU 从站（./modbus），它听总线上 MCU 与场景发的字节、经同一条总线应答。
 *        RS-232（MAX232：TI 数据手册 operates up to 120 kbit/s；MAX3232/MAX3232E：Maxim/TI 保证 120 kbps；SP3232E/SP3232/SP3232EEN：MaxLinear 最低 120 kbps 满载）：
 *        电平转换不改逻辑内容（两次反相），与 uart-peer 同一套收发与 send 编码；baud 高于手册保证的速率时计 unmodeled。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { EXIT, fail } from '../../../core/errors.mjs';
import { chipsByParam, flag, int, oneOf, observe, publishes, publisher, tiedAndWired, tiedParam, tiedProblem } from '../define.mjs';
import { peerBytes, serialEvent, uartPeer } from '../input/uart-peer.mjs';
import { createModbusSlave, modbusParam } from './modbus.mjs';

export const TRANSCEIVERS = {
  rs485: {
    max485: { chips: ['MAX485', 'MAX485ESA'], maxBaud: 2_500_000 },
    max3485: { chips: ['MAX3485', 'MAX3485E'], maxBaud: 10_000_000 },
    sp3485: { chips: ['SP3485', 'SP3485E'], maxBaud: 10_000_000 },
    sp485e: { chips: ['SP485E'], maxBaud: 10_000_000 },
    tp8485e: { chips: ['TP8485E'], maxBaud: 250_000 },
  },
  rs232: {
    max232: { chips: ['MAX232'], maxBaud: 120_000 },
    max3232: { chips: ['MAX3232', 'MAX3232E'], maxBaud: 120_000 },
    sp3232: { chips: ['SP3232E', 'SP3232', 'SP3232EEN'], maxBaud: 120_000 },
  },
};
const BITS_PER_CHAR = 10;
const KEEP = 200;

const OUTPUTS = publishes('rs485', {
  driver: ['boolean', 'Driver enabled (DE high) right now; null when DE is floating.'],
  receiver: ['boolean', 'Receiver enabled (RE low) right now; null when RE is floating.'],
  busBytes: ['number', 'Bytes that went onto the bus from any side (MCU, scene, Modbus slave).'],
  collisions: ['number', 'Bytes another side sent while this driver was enabled (bus contention).'],
});

const sendProblem = (args) => (Buffer.isBuffer(peerBytes(args)) ? null : peerBytes(args));

export const rs485 = {
  type: 'rs485', ...chipsByParam('chip', TRANSCEIVERS.rs485), needs: ['uart'], pins: ['tx', 'rx'], optionalPins: ['de', 're'], actions: ['send'],
  params: {
    chip: oneOf(Object.keys(TRANSCEIVERS.rs485), 'max485'),
    baud: int(300, 10_000_000, 9600),
    autoDirection: flag(false),
    tied: tiedParam('{de?: 0 | 1, re?: 0 | 1}: DE / RE strapped to a supply rail on the module instead of wired to the MCU'),
    modbus: modbusParam,
  },
  checkParams: ({ tied, chip, autoDirection }) => {
    const issue = tiedProblem(tied, ['de', 're'], chip.toUpperCase());
    if (issue) return issue;
    if (autoDirection && Object.keys(tied).length) {
      return `autoDirection cannot be combined with tied (${Object.keys(tied).join(', ')}); automatic direction control manages DE/RE internally`;
    }
    return null;
  },
  validate: { send: sendProblem },
  observations: [
    ...observe({ string: 'chip', boolean: 'autoDirection', number: 'baud sent dropped truncated blocked delivered echoed unmodeled', array: 'bus collisionsAt', object: 'modbus' }),
    ...OUTPUTS,
  ],
  create(io) {
    const { chip, baud, tied, autoDirection } = io.params;
    const doubled = tiedAndWired(io);
    if (doubled.length) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (rs485 ${chip}): ${doubled.join(', ')} is both wired and tied to a rail`, { exit: EXIT.USAGE });
    if (autoDirection) {
      const wired = ['de', 're'].filter((pin) => io.has(pin));
      const strapped = Object.keys(tied);
      if (wired.length || strapped.length) {
        const parts = [...wired.map((p) => `wired "${p}"`), ...strapped.map((p) => `tied.${p}`)];
        throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (rs485 ${chip}): autoDirection cannot be combined with ${parts.join(', ')}`, { exit: EXIT.USAGE });
      }
    }
    const charUs = (BITS_PER_CHAR * 1e6) / baud;
    const hasDe = io.has('de');
    const hasRe = io.has('re');
    const level = (pin) => (pin === 'de' ? (hasDe ? io.level('de') : tied.de ?? null) : (hasRe ? io.level('re') : tied.re ?? null));
    let sent = 0; let dropped = 0; let truncated = 0; let blocked = 0; let delivered = 0; let echoed = 0; let collisions = 0; let unmodeled = 0; let busBytes = 0;
    const bus = []; const collisionsAt = [];
    const gap = (reason, extra = {}) => { unmodeled++; io.emit('unmodeled', { reason, ...extra }); io.mark(); };
    if (baud > TRANSCEIVERS.rs485[chip].maxBaud) gap(`baud ${baud} is above the ${chip.toUpperCase()} data-rate rating; signal integrity is not modeled`);
    /* DE 最近一次变化的时刻：判断一个字节发送期间 DE 是否变过 */
    let deChangedUs = -Infinity;
    if (!autoDirection && io.has('de')) io.onPin('de', (_, us) => { deChangedUs = us ?? io.nowUs(); });
    const timers = new Set();
    const later = (us, fn) => { const cancel = () => { stop(); timers.delete(cancel); }; const stop = io.after(Math.max(0, us), () => { timers.delete(cancel); fn(); }); timers.add(cancel); return cancel; };

    /* 总线记录：按来源与间隔（超过两个字符时间算新的一段）合并 */
    const onBus = (from, b) => {
      busBytes++;
      const now = io.nowUs(); const last = bus.at(-1);
      if (last && last.from === from && now - last.endUs <= 2 * charUs) { last.bytes.push(b); last.endUs = now; } else { bus.push({ from, atUs: Math.round(now), endUs: now, bytes: [b] }); if (bus.length > KEEP) bus.shift(); }
      io.mark();
    };
    const ro = io.uart(baud, (b, startUs) => fromMcu(b, startUs));
    const recordCollision = (from, b, now) => {
      collisions++;
      collisionsAt.push(Math.round(now));
      if (collisionsAt.length > KEEP) collisionsAt.shift();
      io.emit('collision', { from, byte: b });
    };
    /* 场景或从站发的一个字节：开始的时刻按 DE / RE（或自动流控驱动态）决定它的去向 */
    let otherBusyUntil = -Infinity; let queueEnd = -Infinity;
    const otherByte = (from, b) => {
      const now = io.nowUs();
      otherBusyUntil = now + charUs;
      if (autoDirection) {
        onBus(from, b);
        if (from !== 'modbus') slave?.byte(b);
        if (ro.hostSending?.()) {
          recordCollision(from, b, now);
          gap('bus contention: another side sent while the auto-direction driver was enabled; the received byte is undefined', { from });
          return;
        }
        delivered++; ro([b]); io.mark();
        return;
      }
      const de = level('de'); const re = level('re');
      if (de === null) { gap('DE is floating: whether the driver contends with the bus is unknown', { from }); return; }
      onBus(from, b);
      if (from !== 'modbus') slave?.byte(b);
      if (de === 1) { recordCollision(from, b, now); gap('bus contention: another side sent while the driver was enabled; the received byte is undefined', { from }); return; }
      if (re === null) { gap('RE is floating: whether RO drives the MCU RX is unknown', { from }); return; }
      if (re === 1) { blocked++; io.mark(); return; }
      delivered++; ro([b]); io.mark();
    };
    const sendSequence = (from, bytes) => {
      const start = Math.max(io.nowUs(), queueEnd);
      queueEnd = start + bytes.length * charUs;
      bytes.forEach((b, i) => later(start + i * charUs - io.nowUs(), () => otherByte(from, b)));
    };
    const slave = io.params.modbus ? createModbusSlave({ config: io.params.modbus, send: (bytes) => sendSequence('modbus', bytes), after: later, charUs: () => charUs, baud: () => baud, emit: io.emit }) : null;

    /* MCU 发来的一个字节：它在线上从起始位（世界层给出的 startUs；给不出的引擎按到达 = 停止位结束倒推一个字符时间）开始 */
    function fromMcu(b, given) {
      const now = io.nowUs(); const startUs = given ?? now - charUs;
      if (autoDirection) {
        sent++;
        onBus('mcu', b);
        if (otherBusyUntil > startUs) recordCollision('mcu', b, now);
        slave?.byte(b);
        io.emit('bus', { from: 'mcu', byte: b });
        return;
      }
      const de = level('de');
      if (de === null) { gap('DE is floating: whether the MCU byte reaches the bus is unknown'); return; }
      if (deChangedUs > startUs) { truncated++; io.emit('truncated', { byte: b, deChangedUs: Math.round(deChangedUs) }); io.mark(); return; }
      if (de === 0) { dropped++; io.mark(); return; }
      sent++;
      onBus('mcu', b);
      if (otherBusyUntil > startUs) recordCollision('mcu', b, now);
      slave?.byte(b);
      /* 接收器监听总线：RE 低时收到自己的字节 */
      if (level('re') === 0) { echoed++; ro([b]); }
      io.emit('bus', { from: 'mcu', byte: b });
    }

    const pubState = () => {
      const autoDriving = autoDirection ? Boolean(ro.hostSending?.()) : false;
      const de = autoDirection ? null : level('de');
      const re = autoDirection ? null : level('re');
      return {
        driver: autoDirection ? autoDriving : (de === null ? null : de === 1),
        receiver: autoDirection ? !autoDriving : (re === null ? null : re === 0),
        busBytes,
        collisions,
      };
    };
    const state = () => {
      const pub = pubState();
      return {
        chip, baud, autoDirection,
        driver: pub.driver,
        receiver: pub.receiver,
        busBytes, sent, dropped, truncated, blocked, delivered, echoed, collisions, collisionsAt: [...collisionsAt], unmodeled,
        bus: bus.map(({ from, atUs, bytes }) => ({ from, atUs, hex: Buffer.from(bytes).toString('hex'), bytes: bytes.length })),
        modbus: slave ? slave.state() : null,
      };
    };
    return {
      state,
      publish: publisher(OUTPUTS, pubState),
      power: (on) => { if (!on) { for (const cancel of [...timers]) cancel(); slave?.cancel(); otherBusyUntil = -Infinity; queueEnd = -Infinity; } },
      actions: {
        send(args) { const bytes = peerBytes(args); io.emit('serial', serialEvent('tx', bytes)); sendSequence('scene', [...bytes]); },
      },
    };
  },
};

export const rs232 = {
  ...uartPeer, type: 'rs232', ...chipsByParam('chip', TRANSCEIVERS.rs232),
  params: { chip: oneOf(Object.keys(TRANSCEIVERS.rs232), 'max3232'), baud: int(300, 2_000_000, 9600) },
  observations: [...uartPeer.observations, ...observe({ string: 'chip', number: 'unmodeled' })],
  create(io) {
    const inner = uartPeer.create(io);
    let unmodeled = 0;
    if (io.params.baud > TRANSCEIVERS.rs232[io.params.chip].maxBaud) {
      unmodeled++;
      io.emit('unmodeled', { reason: `baud ${io.params.baud} is above the ${io.params.chip.toUpperCase()} guaranteed data rate; signal integrity is not modeled` });
    }
    return { ...inner, state: () => ({ ...inner.state(), chip: io.params.chip, unmodeled }) };
  },
};
