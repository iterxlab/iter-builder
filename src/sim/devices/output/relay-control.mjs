/**
 * [INPUT]: 供方给出的四字节 A0 控制帧和 YL-21、FC-32、94726 的上电延时时序。
 * [OUTPUT]: serialContactBank 逐路锁存触点。powerTimerRelay 按跳帽及延时切换触点。
 * [POS]: 独立继电器板。场景提供解码后的命令或实测延时，不虚构 MCU 引脚、网络和电位器初值。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { flag, inputs, int, num, oneOf, publisher, publishes, text } from '../define.mjs';

const commandOutputs = publishes('serial-contact-bank', {
  on: ['boolean', 'At least one relay coil is active.'],
  mask: ['number', 'Energized contact bank. Bit 0 represents channel 1.'],
  accepted: ['boolean', 'The injected frame matches a documented command for this bank.'],
  reply: ['string', 'Hex status bytes for the eight-channel LCUS8 FF query only.'],
});

const frame = text('^(?:[a-fA-F0-9]{2})(?: ?[a-fA-F0-9]{2}){0,3}$', undefined, 'hex byte sequence');
export const serialContactBank = {
  type: 'serial-contact-bank',
  needs: [],
  pins: [],
  actions: ['set'],
  params: { channels: int(1, 8), query: flag(false) },
  setParams: inputs(
    { frame },
    { frame: [null, 'Decoded A0 channel 00/01 checksum as hex bytes, or FF on LCUS8.', { required: true }] },
  ),
  observations: commandOutputs,
  create(io) {
    const { channels, query } = io.params;
    let powered = true,
      mask = 0,
      accepted = false,
      reply = '';
    const state = () => ({ on: mask !== 0, mask, accepted, reply });
    function apply(bytes) {
      if (!powered) return false;
      if (bytes.length === 1 && bytes[0] === 0xff && query && channels === 8) {
        reply = Array.from({ length: channels }, (_, i) => (mask & (1 << i) ? '01' : '00')).join(' ');
        return true;
      }
      const [prefix, channel, value, sum] = bytes;
      if (
        bytes.length !== 4 ||
        prefix !== 0xa0 ||
        channel < 1 ||
        channel > channels ||
        value > 1 ||
        sum !== prefix + channel + value
      )
        return false;
      const bit = 1 << (channel - 1);
      mask = value ? mask | bit : mask & ~bit;
      return true;
    }
    return {
      state,
      publish: publisher(commandOutputs, state),
      power(next) {
        powered = next;
        if (!powered) {
          mask = 0;
          accepted = false;
          reply = '';
        }
        io.mark();
      },
      actions: {
        set({ frame }) {
          reply = '';
          accepted = apply((frame.replaceAll(' ', '').match(/../g) ?? []).map((pair) => Number.parseInt(pair, 16)));
          io.mark();
        },
      },
    };
  },
};

const timerOutputs = publishes('power-timer-relay', {
  on: ['boolean', 'The power timer currently energizes its relay coil.'],
  delayPending: ['boolean', 'Power-on delay is running.'],
  configured: ['boolean', 'The selected board has an explicit supported delay and jumper configuration.'],
});
const settings = { delayMs: { ...num(0, 3700000), required: false }, jumper: oneOf(['unset', 'S6', 'S7'], 'unset') };
export const powerTimerRelay = {
  type: 'power-timer-relay',
  needs: [],
  pins: [],
  actions: ['set'],
  params: { model: oneOf(['yl21', 'fc32', 'delayOn']) },
  setParams: inputs(settings, {
    delayMs: [
      'ms',
      'Measured delay. YL-21 0..10000 ms, FC-32 130..3700000 ms, 94726 1000..10000 ms. Changing settings restarts the timing cycle.',
    ],
    jumper: [null, 'FC-32 only. S6 starts energized and releases, S7 delays energizing.'],
  }),
  observations: timerOutputs,
  create(io) {
    let powered = true,
      on = false,
      configured = false,
      delayMs,
      jumper = 'unset',
      cancel = null;
    const state = () => ({ on, delayPending: cancel !== null, configured });
    function start() {
      cancel?.();
      cancel = null;
      const minDelay = io.params.model === 'delayOn' ? 1000 : 0;
      configured =
        io.params.model === 'fc32'
          ? (jumper === 'S6' || jumper === 'S7') && delayMs >= 130 && delayMs <= 3700000
          : jumper === 'unset' && delayMs >= minDelay && delayMs <= 10000;
      on = false;
      if (powered && configured) {
        on = jumper === 'S6';
        if (delayMs === 0) on = true;
        else
          cancel = io.at(io.nowUs() + delayMs * 1000, () => {
            cancel = null;
            on = jumper !== 'S6';
            io.mark();
          });
      }
      io.mark();
    }
    return {
      state,
      publish: publisher(timerOutputs, state),
      power(next) {
        powered = next;
        start();
      },
      actions: {
        set(input) {
          delayMs = input.delayMs ?? delayMs;
          jumper = input.jumper ?? jumper;
          start();
        },
      },
    };
  },
};
