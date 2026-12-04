/**
 * [INPUT]: Texas Instruments, ADS1118 Ultrasmall, Low-Power, SPI-Compatible, 16-Bit Analog-to-Digital Converter with Internal Reference and Temperature Sensor,
 *          SBAS457F (September 2019), §§9.3–9.6 and 10.1.3. https://www.ti.com/lit/ds/symlink/ads1118.pdf
 * [OUTPUT]: ads1118 device definition for mode-1 SPI voltage and die temperature conversions.
 * [POS]: Hand-written SPI peer in sim/devices/described. Hardware and GPIO clocks share one shift register.
 * [PROTOCOL]: Update this header when behavior changes and check AGENTS.md.
 */
import { input, num, observe, observeInputs } from '../define.mjs';

const ranges = [6.144, 4.096, 2.048, 1.024, 0.512, 0.256, 0.256, 0.256];
const rates = [8, 16, 32, 64, 128, 250, 475, 860];
const channels = [
  ['ain0', 'ain1'], ['ain0', 'ain3'], ['ain1', 'ain3'], ['ain2', 'ain3'],
  ['ain0'], ['ain1'], ['ain2'], ['ain3'],
];
const resetConfig = 0x058b;
const mux = (cfg) => (cfg >> 12) & 7;
const fsr = (cfg) => ranges[(cfg >> 9) & 7];
const rate = (cfg) => rates[(cfg >> 5) & 7];
const singleShot = (cfg) => Boolean(cfg & 0x100);
const tsMode = (cfg) => Boolean(cfg & 0x10);
const params = Object.fromEntries(['ain0', 'ain1', 'ain2', 'ain3'].map((name) =>
  [name, input(num(-6.144, 6.144, 0), 'V', name.toUpperCase() + ' voltage relative to ground')]));
params.temperature = input(num(-40, 125, 25), '°C', 'Internal die temperature');

function conversionWord(cfg, signals) {
  if (tsMode(cfg)) {
    const code = Math.max(-8192, Math.min(8191, Math.round(signals.temperature / 0.03125)));
    return (code << 2) & 0xffff;
  }
  const [positive, negative] = channels[mux(cfg)];
  const volts = signals[positive] - (negative ? signals[negative] : 0);
  return Math.max(-32768, Math.min(32767, Math.round(volts / fsr(cfg) * 32768))) & 0xffff;
}

export const ads1118 = {
  type: 'ads1118', chips: ['ADS1118'], needs: ['spi'],
  pins: ['mosi', 'sck', 'cs'], optionalPins: ['miso'],
  params, setParams: params, actions: ['set'],
  observations: [...observeInputs(params), ...observe({
    number: 'config dataReg mux pgaFsr dataRate conversions unmodeled',
    boolean: 'tsMode singleShot converting',
  }, { pgaFsr: 'V', dataRate: 'SPS' })],

  create(io) {
    const signals = { ...io.params };
    let config = resetConfig, dataReg = 0, conversions = 0, unmodeled = 0;
    let cancelConversion = null, unread = false;
    let selected = false, offset = 0, shiftedData = null, cfgHi = 0, wrongMode = false;

    function driveReady() {
      if (io.has('miso') && selected && shiftedData === null) {
        io.drive('miso', cancelConversion && !unread ? 1 : 0);
      }
    }

    function startConversion() {
      // The current conversion finishes with its original mux, scale, mode and rate.
      const active = config;
      cancelConversion = io.after(Math.round(1e6 / rate(active)), () => {
        cancelConversion = null;
        dataReg = conversionWord(active, signals);
        conversions++;
        unread = true;
        if (!singleShot(config)) startConversion();
        driveReady();
        io.mark();
      });
    }

    function writeConfig(word) {
      if (((word >> 1) & 3) !== 1) return;
      config = (word & 0x7fff) | 1;
      if (!cancelConversion && (!singleShot(config) || (word & 0x8000))) startConversion();
      io.mark();
    }

    function select(on, powered = true) {
      selected = on;
      offset = 0;
      shiftedData = null;
      wrongMode = false;
      if (!io.has('miso')) return;
      io.wirePull('miso', powered && !on && (config & 8) ? 1 : null);
      if (on) driveReady();
      else io.drive('miso', null);
    }

    function next() {
      // Latch on the first clock, so polling DRDY under an asserted CS needs no reselect.
      if (shiftedData === null) {
        shiftedData = dataReg;
        unread = false;
      }
      const word = offset < 2 ? shiftedData : config;
      return offset & 1 ? word & 0xff : word >> 8;
    }

    io.spi({
      clock: { cpol: 0, cpha: 1 }, select: (on) => select(on), next,
      byte(mosi, mode) {
        if (mode != null && mode !== 1 && !wrongMode) {
          wrongMode = true;
          unmodeled++;
          io.mark();
        }
        if (wrongMode) return undefined;
        const out = next();
        if (offset === 0) cfgHi = mosi;
        if (offset === 1) writeConfig((cfgHi << 8) | mosi);
        // §9.5.7.1: the second word clocks out readback. A repeated SS must not retrigger.
        offset = (offset + 1) % 4;
        if (offset === 0) {
          shiftedData = null;
          // For GPIO SPI, keep the last bit stable through the falling sampling edge.
          if (mode == null) io.after(0, driveReady);
          else driveReady();
        }
        return out;
      },
    });
    select(io.level('cs') === 0);

    return {
      state: () => ({ ...signals, config, dataReg, mux: mux(config), pgaFsr: fsr(config),
        dataRate: rate(config), tsMode: tsMode(config), singleShot: singleShot(config),
        converting: cancelConversion !== null, conversions, unmodeled }),
      actions: {
        set(values) {
          for (const name of Object.keys(params)) {
            if (values[name] !== undefined) signals[name] = values[name];
          }
          io.mark();
        },
      },
      power(on) {
        cancelConversion?.();
        cancelConversion = null;
        config = resetConfig;
        dataReg = 0;
        unread = false;
        select(on && io.level('cs') === 0, on);
        io.mark();
      },
    };
  },
};

export default ads1118;
