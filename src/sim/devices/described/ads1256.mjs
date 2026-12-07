/**
 * [INPUT]: Mode 1 SPI, optional RESET and SYNC/PDWN pins, AIN0..7 voltages and VREF.
 * [OUTPUT]: ads1256 device definition, signed conversion samples, DRDY and register readback.
 * [POS]: Hand-written ADS1255/ADS1256 serial ADC in sim/devices/described.
 * [PROTOCOL]: Texas Instruments, "Very Low Noise, 24-Bit Analog-to-Digital Converter",
 * SBAS288K (September 2013), Data Format, Synchronization, Calibration, Register Map
 * (Table 23) and Command Definitions (Table 24). https://www.ti.com/lit/ds/sbas288k/sbas288k.pdf
 * The ideal converter stores calibration registers and models calibration as a 500 us busy interval.
 */
import { input, num, observe, observeInputs } from '../define.mjs';

const channels = Array.from({ length: 8 }, (_, i) => `ain${i}`);
const setParams = Object.fromEntries(channels.map((name, i) =>
  [name, input(num(-5, 5, 0), 'V', `AIN${i} voltage relative to AINCOM.`)]));
const defaults = [0x31, 0x01, 0x20, 0xf0, 0xe0, 0, 0, 0, 0x40, 0, 0];
const rates = {
  0xf0: 30000, 0xe0: 15000, 0xd0: 7500, 0xc0: 3750, 0xb0: 2000, 0xa1: 1000,
  0x92: 500, 0x82: 100, 0x72: 60, 0x63: 50, 0x53: 30, 0x43: 25,
  0x33: 15, 0x23: 10, 0x13: 5, 0x03: 2.5,
};
const calibrationUs = 500;

const REV8 = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let r = 0;
  for (let bit = 0; bit < 8; bit++) r = (r << 1) | ((i >> bit) & 1);
  REV8[i] = r;
}
const reverseBits = (byte) => REV8[byte & 0xff];

export const ads1256 = {
  type: 'ads1256', chips: ['ADS1256', 'ADS1255'],
  needs: ['spi', 'gpio-in', 'gpio-out'], pins: ['mosi', 'sck', 'cs'], optionalPins: ['miso', 'drdy', 'rst', 'sync'],
  params: { ...setParams, vref: num(0.5, 5, 2.5) }, actions: ['set'], setParams,
  observations: [...observeInputs(setParams), ...observe({
    number: 'vref pga mux drate lastRaw conversions unmodeled', boolean: 'drdy rdatac standby',
  }, { vref: 'V', drate: 'SPS' })],

  create(io) {
    const { vref } = io.params;
    const ain = Object.fromEntries(channels.map((key) => [key, io.params[key]]));
    const reg = Uint8Array.from(defaults);
    const gain = () => 1 << Math.min(reg[2] & 7, 6);
    const period = () => 1e6 / rates[reg[3]];
    const volts = (channel) => channel < 8 ? ain[channels[channel]] : 0;
    const hasDrdy = io.has('drdy');
    const hasPin = { rst: io.has('rst'), sync: io.has('sync') };
    const heldLow = (pin) => hasPin[pin] && io.level(pin) === 0;
    let drdyHigh = true, standby = false, synced = false, rdatac = false;
    let lastRaw = 0, conversions = 0, unmodeled = 0, cancelTimer;
    let phase, address, remaining, needsCalibration, badMode;
    let sample, sampleByte, preview;

    function setDrdy(high) {
      drdyHigh = high;
      if (hasDrdy) io.drive('drdy', Number(high));
    }
    function finishConversion() {
      const diff = volts(reg[1] >> 4) - volts(reg[1] & 15);
      const raw = Math.round(diff / (2 * vref / gain()) * 0x7fffff);
      lastRaw = Math.max(-0x800000, Math.min(0x7fffff, raw)) || 0;
      conversions++;
      setDrdy(false);
      io.mark();
      const cycle = period();
      // Leave a readable low interval even at 30 kSPS.
      const pulse = Math.min(20, cycle / 2);
      cancelTimer = io.after(cycle - pulse, () => {
        setDrdy(true);
        io.mark();
        cancelTimer = io.after(pulse, finishConversion);
      });
    }
    function restart(delay = Math.max(100, period())) {
      cancelTimer?.();
      cancelTimer = undefined;
      setDrdy(true);
      if (!standby && !synced && !heldLow('rst') && !heldLow('sync')) {
        cancelTimer = io.after(delay, finishConversion);
      }
    }
    function clearFrame() {
      phase = 'command';
      sampleByte = 0;
      preview = undefined;
      needsCalibration = false;
      badMode = false;
    }
    function reset() {
      reg.set(defaults);
      standby = synced = rdatac = false;
      lastRaw = 0;
      clearFrame();
      restart();
    }
    function unsupported(reason, details) {
      unmodeled++;
      io.emit('unmodeled', { reason, ...details });
    }
    function writeRegister(value) {
      const old = reg[address];
      switch (address) {
        case 0:
          reg[0] = 0x30 | (value & 0x0e);
          needsCalibration ||= Boolean((reg[0] ^ old) & 2);
          break;
        case 1:
          reg[1] = value;
          restart();
          break;
        case 2:
          reg[2] = value & 0x7f;
          needsCalibration ||= Boolean((reg[2] ^ old) & 7);
          restart();
          break;
        case 3:
          if (!rates[value]) {
            unsupported('Reserved DRATE code', { register: address, value });
            break;
          }
          reg[3] = value;
          needsCalibration ||= old !== value;
          restart();
          break;
        default:
          reg[address] = value;
      }
    }
    function command(b) {
      if ((b >= 0x10 && b <= 0x1a) || (b >= 0x50 && b <= 0x5a)) {
        address = b & 15;
        phase = b < 0x50 ? 'readCount' : 'writeCount';
        needsCalibration = false;
      } else if (b >= 0xf0 && b <= 0xf4) {
        restart(calibrationUs);
      } else {
        switch (b) {
          case 0x00: case 0xff: standby = synced = false; restart(); break;
          case 0x01: sample = lastRaw; phase = 'sample'; sampleByte = 0; setDrdy(true); break;
          case 0x03: rdatac = true; break;
          case 0x0f: rdatac = false; break;
          case 0xfc: synced = true; restart(); break;
          case 0xfd: standby = true; restart(); break;
          case 0xfe: reset(); break;
          default: unsupported('Unknown ADS1256 command', { command: b });
        }
      }
    }
    // A bit-banged byte is previewed at its first clock and consumed at its last.
    // Hold that byte and the underlying 24-bit sample across conversion boundaries.
    function next() {
      if (heldLow('rst')) return undefined;
      if (preview !== undefined) return preview;
      let value;
      if (phase === 'read') {
        value = address === 0 ? (reg[0] & 0xfe) | Number(drdyHigh) : reg[address];
      } else if (phase === 'sample' || rdatac) {
        if (rdatac && sampleByte === 0) sample = lastRaw;
        value = (sample >> (16 - 8 * sampleByte)) & 0xff;
      } else {
        return undefined;
      }
      preview = reg[0] & 8 ? reverseBits(value) : value;
      return preview;
    }
    function byte(b, mode) {
      if (heldLow('rst') || b === null) return undefined;
      if (mode != null && mode !== 1) {
        if (!badMode) unsupported('ADS1256 requires SPI mode 1', { mode });
        badMode = true;
        io.mark();
        return undefined;
      }
      const out = next();
      preview = undefined;
      if (rdatac && (b === 0x0f || b === 0xfe)) {
        sampleByte = 0;
        rdatac = false;
        command(b);
      } else if (rdatac || phase === 'sample') {
        if (++sampleByte === 3) {
          sampleByte = 0;
          phase = 'command';
          if (rdatac) setDrdy(true);
        }
      } else if (phase === 'readCount' || phase === 'writeCount') {
        remaining = b + 1;
        if (address + remaining > reg.length) {
          unsupported('Register burst exceeds register map', { register: address, count: remaining });
          phase = 'command';
        } else {
          phase = phase === 'readCount' ? 'read' : 'write';
        }
      } else if (phase === 'read' || phase === 'write') {
        if (phase === 'write') writeRegister(b);
        address++;
        if (--remaining === 0) {
          if (phase === 'write' && needsCalibration && (reg[0] & 4)) restart(calibrationUs);
          phase = 'command';
        }
      } else {
        command(b);
      }
      io.mark();
      return out;
    }

    io.spi({ clock: { cpol: 0, cpha: 1 }, select: clearFrame, next, byte });
    if (io.has('rst')) io.onPin('rst', (level) => {
      if (level === 0) reset();
      else restart();
      io.mark();
    });
    if (io.has('sync')) io.onPin('sync', (level) => {
      if (level !== 0) synced = standby = false;
      restart();
      io.mark();
    });
    reset();
    return {
      state: () => ({ ...ain, vref, pga: gain(), mux: reg[1], drate: rates[reg[3]], drdy: drdyHigh,
        rdatac, standby, lastRaw, conversions, unmodeled }),
      actions: {
        set(args) {
          for (const key of channels) if (args[key] !== undefined) ain[key] = args[key];
          io.mark();
        },
      },
      power(on) { if (on) reset(); else cancelTimer?.(); },
    };
  },
};

export default ads1256;
