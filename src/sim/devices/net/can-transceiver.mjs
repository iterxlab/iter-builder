/**
 * [INPUT]: 依赖 core/errors 的 fail/EXIT；../define 的 chipsByParam、inputs、int、observe、oneOf、publisher、publishes、text、tiedAndWired、tiedParam、tiedProblem；
 *          ./mcp2515 的 canFrameProblem；./can-bus 的 createCanBus、createCanBitDecoder、encodeCanBitStream、formatCanFrameView。
 *          芯片数据手册依据：
 *          - NXP TJA1050 High speed CAN transceiver (Rev. 4, 2011, §§7.1–7.3, Table 4：1 Mbps、S 引脚高电平进入 Silent 静音模式，发送禁能、接收活跃)；
 *          - Texas Instruments SN65HVD230/231/232 3.3-V CAN Transceivers (SLOS346P, §8.3, Table 8-1：1 Mbps、Rs 高电平进入 Standby 低功耗监听模式)；
 *          - Microchip MCP2551 High-Speed CAN Transceiver (DS21667F, §1.5, Table 1-1：1 Mbps、RS 高电平进入 Standby 待机唤醒模式)；
 *          - 芯力特 SIT1050T 高速 CAN 收发器手册（1 Mbps、兼容 TJA1050，S 引脚高电平静音模式）；
 *          - 芯力特 SIT1051T/3 高速 CAN FD 收发器手册（5 Mbps、S 引脚高电平静音模式）；
 *          - Maxim/ADI MAX3051 3.3V 1Mbps CAN Transceiver (19-3043 Rev. 4, Table 1：1 Mbps、SHDN 高电平进入 Shutdown 关断模式高阻 RXD，RS 高电平进入 Standby 模式)。
 * [OUTPUT]: 对外提供 canTransceiver（type: 'can-transceiver'，chipsBy 按 chip 覆盖 6 颗主流 CAN 物理层收发器）与 CAN_TRANSCEIVERS 规格表。
 * [POS]: sim/devices/net 的原生 CAN 物理层收发器模型；连接 MCU CAN 控制器引脚（txd/rxd 及可选 stby/rs/shdn）与共享 CAN 2.0B 虚拟总线（./can-bus），
 *        实现真实 CAN 2.0B TXD 位流边沿采样解码、RXD 位流回放、ACK 显性回显、模式控制、1.7% 位速率容差校验、frame 注入与 published 遥测。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { EXIT, fail } from '../../../core/errors.mjs';
import {
  chipsByParam, inputs, int, observe, oneOf, publisher, publishes, text, tiedAndWired, tiedParam, tiedProblem,
} from '../define.mjs';
import {
  createCanBitDecoder, createCanBus, encodeCanBitStream, formatCanFrameView, normalizeCanFrame,
} from './can-bus.mjs';
import { canFrameProblem } from './mcp2515.mjs';

export const CAN_TRANSCEIVERS = Object.freeze({
  tja1050: { chips: ['TJA1050', 'TJA1050T'], maxBitrate: 1_000_000, highPinMode: 'silent', hasShdn: false },
  sn65hvd230: { chips: ['SN65HVD230', 'SN65HVD230D', 'SN65HVD230DR'], maxBitrate: 1_000_000, highPinMode: 'standby', hasShdn: false },
  mcp2551: { chips: ['MCP2551', 'MCP2551I'], maxBitrate: 1_000_000, highPinMode: 'standby', hasShdn: false },
  sit1050: { chips: ['SIT1050', 'SIT1050T'], maxBitrate: 1_000_000, highPinMode: 'silent', hasShdn: false },
  sit1051: { chips: ['SIT1051', 'SIT1051T', 'SIT1051T/3'], maxBitrate: 5_000_000, highPinMode: 'silent', hasShdn: false },
  max3051: { chips: ['MAX3051', 'MAX3051ESA'], maxBitrate: 1_000_000, highPinMode: 'standby', hasShdn: true },
});

const CONTROL_PINS = ['stby', 'rs', 'shdn'];

const PARAMS = {
  chip: oneOf(Object.keys(CAN_TRANSCEIVERS), 'tja1050'),
  bitrate: int(10_000, 5_000_000, 500_000),
  mode: oneOf(['normal', 'silent', 'standby', 'loopback'], 'normal'),
  bus: text('^[A-Za-z0-9_.-]{0,64}$', '', 'optional shared CAN bus identifier (empty = local standalone bus)'),
  keep: int(1, 4096, 64),
  tied: tiedParam('{stby?: 0 | 1, rs?: 0 | 1, shdn?: 0 | 1}: control pins strapped to VCC/GND instead of wired to MCU'),
};

const CAN_OUTPUTS = publishes('can', {
  effectiveMode: ['string', 'Active transceiver operating mode resolved from mode setting and STBY/RS/SHDN control pins.'],
  bitrate: ['number', 'Configured CAN 2.0B bit rate used by this transceiver channel.', 'bit/s'],
  txEnabled: ['boolean', 'Whether the CAN bus transmitter driver is currently enabled to drive the bus.'],
  rxEnabled: ['boolean', 'Whether the CAN bus receiver is currently enabled to decode and forward bus frames to RXD.'],
  sentCount: ['number', 'Total CAN 2.0B frames transmitted by this transceiver node.'],
  receivedCount: ['number', 'Total CAN 2.0B frames received from the CAN bus by this transceiver node.'],
  dropped: ['number', 'Total frames dropped due to mode isolation, bitrate mismatch, or malformed bit stream.'],
  lastTx: ['object', 'Summary of the most recently transmitted CAN 2.0B frame, or null before the first transmission.'],
  lastRx: ['object', 'Summary of the most recently received CAN 2.0B frame, or null before the first reception.'],
});

export const canTransceiver = {
  type: 'can-transceiver',
  ...chipsByParam('chip', CAN_TRANSCEIVERS),
  needs: ['gpio-in', 'gpio-out'],
  pins: ['txd', 'rxd'],
  optionalPins: CONTROL_PINS,
  params: PARAMS,
  checkParams: ({ chip, tied }) => tiedProblem(tied, CONTROL_PINS, chip.toUpperCase()),
  actions: ['set', 'frame'],
  setParams: inputs(PARAMS, {
    bitrate: ['bit/s', 'Configured CAN 2.0B bit rate of the transceiver channel.'],
    mode: [null, 'Configured transceiver operating mode (normal, silent, standby, loopback) when control pins are low.'],
  }),
  validate: { frame: (args) => canFrameProblem(args) },
  observations: [
    ...observe({
      string: 'chip mode bus',
      boolean: 'powered busActive',
      number: 'txBlocked wakeEvents arbitrationLosses bitrateMismatches crcErrors stuffErrors unmodeled',
      array: 'sent received',
    }),
    ...CAN_OUTPUTS,
  ],
  create(io) {
    const { chip, bus: busName, keep, tied } = io.params;
    const spec = CAN_TRANSCEIVERS[chip];
    const doubled = tiedAndWired(io);
    if (doubled.length) {
      throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (can-transceiver ${chip}): ${doubled.join(', ')} is both wired and tied to a rail`, { exit: EXIT.USAGE });
    }

    let bitrate = io.params.bitrate;
    let configMode = io.params.mode;
    let powered = true;

    const sent = [];
    const received = [];
    let sentCount = 0;
    let receivedCount = 0;
    let dropped = 0;
    let txBlocked = 0;
    let wakeEvents = 0;
    let arbitrationLosses = 0;
    let bitrateMismatches = 0;
    let crcErrors = 0;
    let stuffErrors = 0;
    let unmodeled = 0;
    let busActive = false;

    let rxCancel = null;
    let txSampler = null;
    let wakePulseTimer = null;
    let shdnWarned = false;

    const remember = (list, item) => {
      list.push(item);
      if (list.length > keep) list.shift();
    };
    const report = (reason, detail = {}) => {
      unmodeled++;
      io.emit('unmodeled', { reason, ...detail });
      io.mark();
    };

    if (bitrate > spec.maxBitrate) {
      report(`bitrate ${bitrate} bit/s exceeds ${chip.toUpperCase()} rating (${spec.maxBitrate} bit/s); signal integrity is not modeled`, { bitrate });
    }

    const pinLevel = (key) => (io.has(key) ? io.level(key) : (tied[key] ?? null));

    function effectiveMode() {
      if (pinLevel('shdn') === 1) {
        if (!spec.hasShdn && !shdnWarned) {
          shdnWarned = true;
          report(`${chip.toUpperCase()} does not have a hardware SHDN pin; treating SHDN=1 as shutdown`);
        }
        return 'shutdown';
      }
      if (pinLevel('stby') === 1 || pinLevel('rs') === 1) return spec.highPinMode;
      return configMode;
    }

    const txEnabled = () => {
      const m = effectiveMode();
      return powered && (m === 'normal' || m === 'loopback');
    };
    const rxEnabled = () => {
      const m = effectiveMode();
      return powered && (m === 'normal' || m === 'silent' || m === 'loopback');
    };

    function clearRxTimers() {
      if (rxCancel) { rxCancel(); rxCancel = null; }
      wakePulseTimer?.();
      wakePulseTimer = null;
      busActive = false;
    }

    function cancelTxSampler() {
      if (!txSampler) return;
      for (const cancel of txSampler.timers) cancel();
      txSampler = null;
    }

    function driveIdleRxd(us) {
      if (!powered) return;
      const m = effectiveMode();
      io.drive('rxd', m === 'shutdown' ? null : 1, us);
    }

    function playRxBitStream(frame, info) {
      if (!powered || effectiveMode() === 'shutdown') return;
      clearRxTimers();
      busActive = true;
      const { bits } = encodeCanBitStream(frame, { ack: 0 });
      const onEnd = () => {
        rxCancel = null;
        busActive = false;
        driveIdleRxd(info.endUs);
      };
      if (!bits.length) { rxCancel = io.at(info.endUs, onEnd); return; }
      let idx = 1;
      let curBit = bits[0];
      let curAtUs = info.startUs;
      const step = () => {
        if (powered && effectiveMode() !== 'shutdown') io.drive('rxd', curBit, curAtUs);
        while (idx < bits.length && bits[idx] === curBit) idx++;
        if (idx < bits.length) {
          curBit = bits[idx];
          curAtUs = info.startUs + idx * info.bitUs;
          idx++;
          rxCancel = io.at(curAtUs, step);
        } else {
          rxCancel = io.at(info.endUs, onEnd);
        }
      };
      rxCancel = io.at(curAtUs, step);
    }

    function pulseStandbyWake(startUs, bitUs) {
      if (!powered || effectiveMode() !== 'standby') return;
      wakePulseTimer?.();
      io.drive('rxd', 0, startUs);
      wakePulseTimer = io.at(startUs + bitUs, () => {
        wakePulseTimer = null;
        driveIdleRxd(startUs + bitUs);
      });
    }

    /* ---- 共享 CAN 总线挂载 ---- */
    let activeBus = null;
    let busHandle = null;

    function buildNodeConfig() {
      return {
        id: io.id,
        getBitrate: () => bitrate,
        getMode: effectiveMode,
        isPowered: () => powered,
        onTxStart(entry, info) {
          busActive = true;
          io.emit('can-tx-start', { ...formatCanFrameView(entry.frame), bitrate: info.bitrate, loopback: info.loopback });
        },
        onTxComplete(entry, info) {
          busActive = false;
          sentCount++;
          const view = {
            ...formatCanFrameView(entry.frame),
            bitrate: info.bitrate,
            bits: info.bits,
            loopback: info.loopback,
            acked: info.acked,
            at: info.endUs / 1000,
          };
          remember(sent, view);
          io.emit('can-frame', { direction: 'tx', ...view });
          io.mark();
        },
        onTxLostArbitration(entry, winnerInfo) {
          arbitrationLosses++;
          io.emit('can-arbitration-lost', {
            id: entry.frame.id,
            winnerId: winnerInfo.winnerId,
            winnerFrame: winnerInfo.winnerFrame,
          });
          io.mark();
        },
        onTxCollision(entry, info) {
          report('CAN arbitration field collision with another transmitter on the bus', { id: entry.frame.id, contenders: info.contenders });
        },
        onRxStart(frame, info) {
          playRxBitStream(frame, info);
        },
        onRxFrame(frame, info) {
          busActive = false;
          receivedCount++;
          const view = {
            ...formatCanFrameView(frame),
            from: info.senderId,
            bitrate: info.bitrate,
            bits: info.bits,
            loopback: info.loopback,
            at: info.endUs / 1000,
          };
          remember(received, view);
          io.emit('can-frame', { direction: 'rx', accepted: true, ...view });
          io.mark();
        },
        onRxDrop(reason, frame, info) {
          dropped++;
          if (reason === 'bitrate-mismatch') {
            bitrateMismatches++;
            report('received CAN frame outside 1.7% bit-rate tolerance', { id: frame.id, txBitrate: info.bitrate, rxBitrate: bitrate });
          } else if (reason === 'loopback') {
            report('bus frame arrived while transceiver is in loopback mode', { id: frame.id });
          }
          io.emit('can-frame', { direction: 'rx', accepted: false, reason, ...formatCanFrameView(frame) });
          io.mark();
        },
        onWake(frame, info) {
          wakeEvents++;
          pulseStandbyWake(info.startUs, info.bitUs);
          io.emit('can-wake', { from: info.senderId, id: frame.id, at: info.startUs / 1000 });
          io.mark();
        },
        onRawBit(level, us) {
          if (rxCancel || txSampler) return;
          if (!powered || effectiveMode() === 'shutdown') return;
          io.drive('rxd', level, us);
        },
        onRawWake(us) {
          wakeEvents++;
          pulseStandbyWake(us, 1e6 / bitrate);
          io.emit('can-wake', { at: us / 1000 });
          io.mark();
        },
      };
    }

    function connectBus(nextBus) {
      busHandle?.detach();
      activeBus = nextBus;
      busHandle = activeBus.attach(buildNodeConfig());
      return busHandle;
    }

    const initialBus = (busName && io.canBus?.(busName)) || createCanBus({
      nowUs: io.nowUs,
      at: io.at,
      bitrate: () => bitrate,
      keep,
      id: busName || io.id,
    });
    connectBus(initialBus);

    /* ---- TXD 引脚 CAN 2.0B 实时位流采样与解码 ---- */
    function startTxBitStream(startUs) {
      const txBitrate = bitrate;
      const bitUs = 1e6 / txBitrate;
      const decoder = createCanBitDecoder();
      const sampler = {
        startUs,
        txBitrate,
        bitUs,
        bitIndex: 0,
        muted: !txEnabled(),
        loopback: effectiveMode() === 'loopback',
        ackDriving: false,
        timers: new Set(),
      };
      txSampler = sampler;

      if (!sampler.muted && !rxCancel) {
        io.drive('rxd', 0, startUs);
        if (!sampler.loopback) busHandle.driveRawBit(0, startUs);
      }

      const scheduleSample = (k) => {
        const sampleUs = startUs + (k + 0.5) * bitUs;
        const cancel = io.at(sampleUs, () => {
          sampler.timers.delete(cancel);
          if (txSampler !== sampler || !powered) return;
          if (!txEnabled()) sampler.muted = true;
          const level = io.level('txd') === 0 ? 0 : 1;
          const res = decoder.feed(level);

          /* 进入 ACK 槽前安排显性 ACK 回显（总线/本地应答） */
          if (!res && decoder.inTail() && decoder.tailIndex() === 1 && !sampler.muted) {
            const ackStartUs = startUs + (k + 1) * bitUs;
            const ackEndUs = startUs + (k + 2) * bitUs;
            const c1 = io.at(ackStartUs, () => {
              sampler.timers.delete(c1);
              if (txSampler !== sampler || !powered || sampler.muted) return;
              sampler.ackDriving = true;
              io.drive('rxd', 0, ackStartUs);
            });
            const c2 = io.at(ackEndUs, () => {
              sampler.timers.delete(c2);
              if (txSampler !== sampler || !powered) return;
              sampler.ackDriving = false;
              driveIdleRxd(ackEndUs);
            });
            sampler.timers.add(c1);
            sampler.timers.add(c2);
          }

          if (!res) {
            sampler.bitIndex = k + 1;
            scheduleSample(k + 1);
            return;
          }

          const endUs = startUs + (k + 1) * bitUs;
          if (!res.ok) {
            txSampler = null;
            if (sampler.muted) {
              txBlocked++;
              dropped++;
              io.emit('can-frame', { direction: 'tx', accepted: false, reason: effectiveMode() });
            } else {
              if (res.error === 'stuff') stuffErrors++;
              else if (res.error === 'crc') crcErrors++;
              dropped++;
              io.emit('can-error', { error: res.error, at: sampleUs / 1000 });
            }
            driveIdleRxd(sampleUs);
            io.mark();
            return;
          }

          const completeCancel = io.at(endUs, () => {
            sampler.timers.delete(completeCancel);
            if (txSampler === sampler) txSampler = null;
            if (!powered) return;
            driveIdleRxd(endUs);
            if (sampler.muted || !txEnabled()) {
              txBlocked++;
              dropped++;
              io.emit('can-frame', { direction: 'tx', accepted: false, reason: effectiveMode(), ...formatCanFrameView(res.frame) });
              io.mark();
              return;
            }
            const frame = res.frame;
            if (sampler.loopback || effectiveMode() === 'loopback') {
              sentCount++;
              receivedCount++;
              const txView = {
                ...formatCanFrameView(frame),
                bitrate: txBitrate,
                bits: res.totalBits,
                loopback: true,
                acked: true,
                at: endUs / 1000,
              };
              const rxView = { ...txView, from: io.id };
              remember(sent, txView);
              remember(received, rxView);
              io.emit('can-frame', { direction: 'tx', ...txView });
              io.emit('can-frame', { direction: 'rx', accepted: true, ...rxView });
              io.mark();
              return;
            }
            const delivered = busHandle.deliverBitStreamTx(frame, { startUs, endUs, bitrate: txBitrate });
            sentCount++;
            const txView = {
              ...formatCanFrameView(frame),
              bitrate: txBitrate,
              bits: res.totalBits,
              loopback: false,
              acked: delivered.acked,
              at: endUs / 1000,
            };
            remember(sent, txView);
            io.emit('can-frame', { direction: 'tx', ...txView });
            io.mark();
          });
          sampler.timers.add(completeCancel);
        });
        sampler.timers.add(cancel);
      };
      scheduleSample(0);
    }

    io.onPin('txd', (level, us) => {
      const t = us ?? io.nowUs();
      if (!txSampler) {
        if (level === 0) startTxBitStream(t);
        return;
      }
      if (!txSampler.muted && !txSampler.ackDriving && !rxCancel && (level === 0 || level === 1)) {
        io.drive('rxd', level, t);
        if (!txSampler.loopback) busHandle.driveRawBit(level, t);
      }
    });

    for (const pin of CONTROL_PINS) {
      if (!io.has(pin)) continue;
      io.onPin(pin, (_, us) => {
        if (effectiveMode() === 'shutdown') clearRxTimers();
        if (!rxCancel && !txSampler) driveIdleRxd(us ?? io.nowUs());
        busHandle.kick();
        io.mark();
      });
    }

    driveIdleRxd(io.nowUs());

    const state = () => ({
      chip,
      mode: configMode,
      bus: busName,
      powered,
      busActive,
      txBlocked,
      wakeEvents,
      arbitrationLosses,
      bitrateMismatches,
      crcErrors,
      stuffErrors,
      unmodeled,
      sent: sent.slice(),
      received: received.slice(),
      effectiveMode: effectiveMode(),
      bitrate,
      txEnabled: txEnabled(),
      rxEnabled: rxEnabled(),
      sentCount,
      receivedCount,
      dropped,
      lastTx: sent.at(-1) ?? null,
      lastRx: received.at(-1) ?? null,
    });

    const pubState = () => ({
      effectiveMode: effectiveMode(),
      bitrate,
      txEnabled: txEnabled(),
      rxEnabled: rxEnabled(),
      sentCount,
      receivedCount,
      dropped,
      lastTx: sent.length ? sent[sent.length - 1] : null,
      lastRx: received.length ? received[received.length - 1] : null,
    });

    return {
      state,
      publish: publisher(CAN_OUTPUTS, pubState),
      connectBus,
      transmit(frame, opts) {
        const res = busHandle.transmit(frame, opts);
        if (!res.accepted) {
          txBlocked++;
          dropped++;
          io.emit('can-frame', { direction: 'tx', accepted: false, reason: res.reason, ...formatCanFrameView(normalizeCanFrame(frame)) });
          io.mark();
        }
        return res;
      },
      power(on) {
        powered = on;
        if (!on) {
          clearRxTimers();
          cancelTxSampler();
          busHandle.flush();
        } else {
          driveIdleRxd(io.nowUs());
          busHandle.kick();
        }
        io.mark();
      },
      actions: {
        set(args) {
          if (args.bitrate !== undefined) {
            bitrate = args.bitrate;
            if (bitrate > spec.maxBitrate) {
              report(`bitrate ${bitrate} bit/s exceeds ${chip.toUpperCase()} rating (${spec.maxBitrate} bit/s); signal integrity is not modeled`, { bitrate });
            }
          }
          if (args.mode !== undefined) {
            configMode = args.mode;
          }
          if (effectiveMode() === 'shutdown') clearRxTimers();
          if (!rxCancel && !txSampler) driveIdleRxd(io.nowUs());
          busHandle.kick();
          io.mark();
        },
        frame(args) {
          activeBus.inject(args);
        },
      },
    };
  },
};

export default canTransceiver;
