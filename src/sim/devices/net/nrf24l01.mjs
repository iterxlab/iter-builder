/**
 * [INPUT]: Nordic Semiconductor, nRF24L01+ Product Specification v1.0, §§6–7
 * (radio control and Enhanced ShockBurst), §§8.3–8.5 (SPI, FIFOs, IRQ), §9 (register map); 可选 io.rfAir.nrf24（同电路双芯片闭环空口）。
 * https://docs-be.nordicsemi.com/bundle/nRF24L01P_PS_v1.0/raw/resource/enus/nRF24L01P_PS_v1.0.pdf
 * [OUTPUT]: nrf24l01 SPI device, virtual RF peer stimuli & closed-loop peer-to-peer RF_CH/address/auto-ACK delivery, tx/rx events and frame history.
 * [POS]: sim/devices/net transceiver between MCU SPI/GPIO and a scenario-driven peer or paired nrf24l01 on port.rfAir.nrf24.
 * [PROTOCOL]: Mode 0, STATUS during the command byte, LSByte-first address registers.
 * TX completion and the peer's ACK decision are modeled together at 250 µs.
 */
import { actionArgs, actionValues, flag, inputs, int, observe, text } from '../define.mjs';

const CONFIG = 0x00, EN_AA = 0x01, EN_RXADDR = 0x02, SETUP_AW = 0x03, RF_CH = 0x05;
const STATUS = 0x07, OBSERVE_TX = 0x08, RPD = 0x09, TX_ADDR = 0x10, FIFO_STATUS = 0x17;
const RX_DR = 0x40, TX_DS = 0x20, MAX_RT = 0x10, IRQ_FLAGS = RX_DR | TX_DS | MAX_RT;
const ACTIVATE = 0x50, R_RX_PL_WID = 0x60, R_RX_PAYLOAD = 0x61;
const W_TX_PAYLOAD = 0xa0, W_ACK_PAYLOAD = 0xa8, W_TX_PAYLOAD_NOACK = 0xb0;
const FLUSH_TX = 0xe1, FLUSH_RX = 0xe2, REUSE_TX_PL = 0xe3, NOP = 0xff;
const writesPayload = (cmd) => cmd === W_TX_PAYLOAD || cmd === W_TX_PAYLOAD_NOACK;
const writesAck = (cmd) => cmd >= W_ACK_PAYLOAD && cmd <= W_ACK_PAYLOAD + 5;
const HEX_LOWER = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const hexSlice = (bytes, start, end) => {
  let out = '';
  for (let i = start; i < end; i++) out += HEX_LOWER[bytes[i] & 0xff];
  return out;
};
const hex = (bytes) => hexSlice(bytes, 0, bytes.length);

// Table 28 in register address order. Dynamic and read-only registers have zero write masks.
const masks = [
  0x7f, 0x3f, 0x3f, 0x03, 0xff, 0x7f, 0xbe, 0, 0, 0,
  0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
  0x3f, 0x3f, 0x3f, 0x3f, 0x3f, 0x3f, 0, 0, 0, 0, 0, 0x3f, 7,
];
const validRegister = (reg) => reg <= FIFO_STATUS || reg === 0x1c || reg === 0x1d;
const params = { ack: flag(true), rpd: flag(false) };
const receiveSpec = {
  payload: text('^[0-9a-fA-F]{2}(?: *[0-9a-fA-F]{2}){0,31}$', undefined, '1..32 hex byte pairs, optionally separated by spaces'),
  pipe: int(0, 5, 1),
};

export const nrf24l01 = {
  type: 'nrf24l01', chips: ['nRF24L01', 'nRF24L01+', 'Si24R1', 'Ci24R1'],
  needs: ['spi', 'gpio-in', 'gpio-out'], pins: ['mosi', 'sck', 'cs', 'ce'], optionalPins: ['miso', 'irq'],
  params, actions: ['set', 'receive'],
  setParams: inputs(params, {
    ack: [null, 'Whether virtual RF peer acknowledges transmitted packets.'],
    rpd: [null, 'Received power detector carrier state.'],
  }),
  validate: { receive: actionArgs(receiveSpec) },
  observations: observe({
    boolean: 'ack rpd powered primRx ce irqLow',
    number: 'channel config status fifoStatus txQueue rxQueue txCount txFailed rxCount unmodeled',
    string: 'lastTxHex lastRxHex', array: 'txFrames',
  }),
  create(io) {
    let { ack, rpd } = io.params;
    const reg = new Uint8Array(0x1e);
    const addr0 = new Uint8Array(5);
    const addr1 = new Uint8Array(5);
    const txAddr = new Uint8Array(5);
    const tx = [], rx = [];
    const TX_FRAMES_CAP = 32;
    const txFrameRing = new Array(TX_FRAMES_CAP); let txFrameHead = 0; let txFrameLen = 0;
    const pushTxFrame = (frame) => {
      if (txFrameLen < TX_FRAMES_CAP) txFrameRing[(txFrameHead + txFrameLen++) % TX_FRAMES_CAP] = frame;
      else { txFrameRing[txFrameHead] = frame; txFrameHead = (txFrameHead + 1) % TX_FRAMES_CAP; }
    };
    const readTxFrames = () => {
      const out = new Array(txFrameLen);
      for (let i = 0; i < txFrameLen; i++) out[i] = txFrameRing[(txFrameHead + i) % TX_FRAMES_CAP];
      return out;
    };
    let txCount = 0, txFailed = 0, rxCount = 0, unmodeled = 0, lastRxHex = '';
    let flags = 0, reuse = false, previousTx = null, cancelTx = null;
    let cmd = null, offset = 0;
    const payloadScratch = new Array(32); let payloadLen = 0;
    let readFrame;
    const hasIrq = io.has('irq');
    const ceHigh = () => io.level('ce') === 1;
    const status = () => flags | ((rx[0]?.pipe ?? 7) << 1) | (tx.length === 3 ? 1 : 0);
    const fifoStatus = () => (reuse ? 0x40 : 0) | (tx.length === 3 ? 0x20 : 0) | (tx.length ? 0 : 0x10)
      | (rx.length === 3 ? 2 : 0) | (rx.length ? 0 : 1);
    const irqLow = () => Boolean(flags & ~reg[CONFIG] & IRQ_FLAGS);
    function updateIrq() {
      if (hasIrq) io.drive('irq', irqLow() ? 0 : 1);
    }
    function stopTx() {
      cancelTx?.();
      cancelTx = null;
    }
    function reset() {
      stopTx();
      reg.fill(0);
      reg.set([8, 0x3f, 3, 3, 3, 2, 0x0e]);
      reg.set([0xc3, 0xc4, 0xc5, 0xc6], 0x0c);
      addr0.fill(0xe7);
      addr1.fill(0xc2);
      txAddr.fill(0xe7);
      tx.length = rx.length = 0;
      previousTx = null;
      reuse = false;
      flags = 0;
      readFrame = undefined;
      cmd = null;
      offset = 0;
      payloadLen = 0;
      updateIrq();
    }

    function pipeAddress(pipe, aw) {
      if (pipe === 0) return hexSlice(addr0, 0, aw);
      if (pipe === 1) return hexSlice(addr1, 0, aw);
      return HEX_LOWER[reg[0x0a + pipe]] + hexSlice(addr1, 1, aw);
    }
    function deliverRx(pipe, bytes, { withAck = true } = {}) {
      if (rx.length === 3) return null;
      rx.push({ pipe, bytes });
      flags |= RX_DR;
      rxCount++;
      lastRxHex = hex(bytes);
      const event = { pipe, payload: lastRxHex, length: bytes.length };
      let ackPayloadBytes = null;
      if (withAck && (reg[EN_AA] & (1 << pipe))) {
        let index = -1;
        for (let i = 0; i < tx.length; i++) if (tx[i].pipe === pipe) { index = i; break; }
        if (index >= 0) {
          ackPayloadBytes = tx.splice(index, 1)[0].bytes;
          event.ackPayload = hex(ackPayloadBytes);
          flags |= TX_DS;
        }
      }
      updateIrq();
      io.emit('rx', event);
      io.mark();
      return ackPayloadBytes;
    }
    const airLink = io.rfAir?.nrf24?.attach((packet) => {
      if ((reg[CONFIG] & 3) !== 3 || !ceHigh()) return { received: false, acked: false };
      if (reg[RF_CH] !== packet.channel) return { received: false, acked: false };
      const aw = 2 + reg[SETUP_AW];
      if (aw !== packet.aw) return { received: false, acked: false };
      let matchedPipe = -1;
      for (let p = 0; p < 6; p++) {
        if (!(reg[EN_RXADDR] & (1 << p))) continue;
        if (pipeAddress(p, aw) === packet.address) {
          matchedPipe = p;
          break;
        }
      }
      if (matchedPipe < 0 || rx.length === 3) return { received: false, acked: false };
      const wantAck = Boolean(packet.autoAck) && Boolean(reg[EN_AA] & (1 << matchedPipe)) && ack;
      const ackPayload = deliverRx(matchedPipe, Buffer.from(packet.bytes), { withAck: wantAck });
      return { received: true, acked: wantAck, ...(ackPayload ? { ackPayload } : {}) };
    });

    function startTx() {
      const pkt = reuse ? previousTx : tx[0];
      if (cancelTx || !pkt || pkt.pipe !== undefined || !ceHigh() || (reg[CONFIG] & 3) !== 2 || (flags & MAX_RT)) return;
      const autoAck = !pkt.noAck && Boolean(reg[EN_AA] & 1);
      const aw = 2 + reg[SETUP_AW];
      const address = hexSlice(txAddr, 0, aw);
      const channel = reg[RF_CH];
      if (pkt !== previousTx) reg[OBSERVE_TX] &= 0xf0;
      previousTx = pkt;
      cancelTx = io.after(250, () => {
        cancelTx = null;
        const airResult = airLink?.transmit({ channel, address, aw, bytes: pkt.bytes, autoAck });
        const acked = autoAck && (airResult?.hasPeers ? airResult.acked : ack);
        const frame = { payload: hex(pkt.bytes), length: pkt.bytes.length, address, channel, autoAck, acked };
        if (autoAck && !acked) {
          const losses = Math.min(15, (reg[OBSERVE_TX] >> 4) + 1);
          const retries = Math.min(15, (reg[OBSERVE_TX] & 15) + 1);
          reg[OBSERVE_TX] = (losses << 4) | retries;
          flags |= MAX_RT;
          txFailed++;
        } else {
          if (tx[0] === pkt) tx.shift();
          flags |= TX_DS;
          txCount++;
          if (acked && airResult?.ackPayload && rx.length < 3) {
            deliverRx(0, Buffer.from(airResult.ackPayload), { withAck: false });
          }
        }
        pushTxFrame(frame);
        updateIrq();
        io.emit('tx', frame);
        io.mark();
        if (!reuse) startTx();
      });
    }
    function readRegister(addr) {
      if (addr === 0x0a) return addr0[offset];
      if (addr === 0x0b) return addr1[offset];
      if (addr === TX_ADDR) return txAddr[offset];
      if (offset > 0) return undefined;
      if (addr === STATUS) return status();
      if (addr === FIFO_STATUS) return fifoStatus();
      if (addr === RPD) return rpd ? 1 : 0;
      return reg[addr];
    }
    function writeRegister(addr, value) {
      if (addr === 0x0a) { if (offset < 5) addr0[offset] = value; return; }
      if (addr === 0x0b) { if (offset < 5) addr1[offset] = value; return; }
      if (addr === TX_ADDR) { if (offset < 5) txAddr[offset] = value; return; }
      if (offset > 0) return;
      if (addr === STATUS) flags &= ~(value & IRQ_FLAGS);
      else if (masks[addr]) reg[addr] = value & masks[addr];
      if (addr === RF_CH) reg[OBSERVE_TX] &= 0x0f;
      if (addr === CONFIG && (reg[CONFIG] & 3) !== 2) stopTx();
      if (addr === CONFIG || addr === STATUS) {
        updateIrq();
        if (!reuse) startTx();
      }
    }

    // Preview has no side effects. The bit-banged and byte-oriented SPI paths share it.
    function next() {
      if (cmd === null) return status();
      if (cmd >= 0 && cmd < 0x20) return readRegister(cmd);
      if (cmd === R_RX_PAYLOAD) return readFrame?.bytes[offset] ?? 0;
      if (cmd === R_RX_PL_WID && offset === 0) return rx[0]?.bytes.length ?? 0;
      return undefined;
    }
    function command(value) {
      if (value < 0x40 && validRegister(value & 31)) return value;
      if (writesPayload(value) || writesAck(value)) return value;
      switch (value) {
        case FLUSH_TX:
          stopTx();
          tx.length = 0;
          reuse = false;
          previousTx = null;
          break;
        case FLUSH_RX: rx.length = 0; break;
        case REUSE_TX_PL: reuse = Boolean(previousTx); break;
        case R_RX_PAYLOAD: readFrame = rx[0]; break;
        case NOP: case ACTIVATE: case R_RX_PL_WID: break;
        default: unmodeled++; return -1;
      }
      return value;
    }
    io.spi({
      clock: { cpol: 0, cpha: 0 }, next,
      select(on) {
        if (!on) {
          if (readFrame) rx.shift();
          if ((writesPayload(cmd) || writesAck(cmd)) && tx.length < 3 && payloadLen > 0) {
            const bytes = payloadScratch.slice(0, payloadLen);
            if (writesAck(cmd)) tx.push({ bytes, pipe: cmd & 7 });
            else {
              reuse = false;
              tx.push({ bytes, noAck: cmd === W_TX_PAYLOAD_NOACK });
              startTx();
            }
          }
        }
        cmd = null;
        readFrame = undefined;
        offset = 0;
        payloadLen = 0;
        if (!on) io.mark();
      },
      byte(value, mode) {
        const out = next();
        if (value === null) return out;
        if (cmd === null) {
          if (mode != null && mode !== 0) { unmodeled++; cmd = -1; }
          else cmd = command(value);
        } else {
          if (cmd >= 0x20 && cmd < 0x40) writeRegister(cmd & 31, value);
          else if ((writesPayload(cmd) || writesAck(cmd)) && offset < 32) payloadScratch[payloadLen++] = value;
          else if (cmd === ACTIVATE && offset === 0 && value !== 0x73) unmodeled++;
          offset++;
        }
        return out;
      },
    });
    io.onPin('ce', () => { startTx(); io.mark(); });
    reset();
    return {
      power: reset,
      actions: {
        set(args) {
          ack = args.ack ?? ack;
          rpd = args.rpd ?? rpd;
        },
        receive(args) {
          const { payload, pipe } = actionValues(receiveSpec, args);
          if (!(reg[EN_RXADDR] & (1 << pipe)) || rx.length === 3) return;
          const bytes = Buffer.from(payload.replaceAll(' ', ''), 'hex');
          deliverRx(pipe, bytes, { withAck: true });
        },
      },
      state() {
        return {
          ack, rpd, powered: Boolean(reg[CONFIG] & 2), primRx: Boolean(reg[CONFIG] & 1), ce: ceHigh(),
          channel: reg[RF_CH], config: reg[CONFIG], status: status(), fifoStatus: fifoStatus(), irqLow: irqLow(),
          txQueue: tx.length, rxQueue: rx.length, txCount, txFailed, rxCount,
          lastTxHex: txFrameLen > 0 ? txFrameRing[(txFrameHead + txFrameLen - 1) % TX_FRAMES_CAP].payload : '', lastRxHex, txFrames: readTxFrames(), unmodeled,
        };
      },
    };
  },
};
export default nrf24l01;
