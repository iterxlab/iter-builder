/**
 * [INPUT]: Analog Devices, “ADXL362: Micropower, 3-Axis, ±2 g/±4 g/±8 g Digital Output MEMS Accelerometer,” Rev. F.
 *          Specifications (Table 1), Serial Communications (Figures 36–40), Register Map (Table 11),
 *          Register Details, FIFO Modes and Interrupts. https://www.mouser.com/pdfDocs/ADXL362-1503898.pdf
 * [OUTPUT]: adxl362 device definition, SPI register and FIFO data, sampled acceleration and temperature.
 * [POS]: Hand-written SPI peripheral for the simulator device registry.
 * [PROTOCOL]: Mode 0, MSB first. Register commands take an address, FIFO reads start immediately after 0x0D.
 */
import { inputs, num, observe, observeInputs } from '../define.mjs';

const params = { x: num(-8, 8, 0), y: num(-8, 8, 0), z: num(-8, 8, 1), temperature: num(-40, 85, 25) };
const setParams = inputs(params, {
  x: ['g', 'Acceleration along the X axis'], y: ['g', 'Acceleration along the Y axis'],
  z: ['g', 'Acceleration along the Z axis'], temperature: ['°C', 'Die temperature'],
});
const FIFO_CONTROL = 0x28, FIFO_SAMPLES = 0x29, FILTER_CTL = 0x2c, POWER_CTL = 0x2d;
const WRITE = 0x0a, READ = 0x0b, READ_FIFO = 0x0d;
const ranges = [2, 4, 8, 8];
const rates = [12.5, 25, 50, 100, 200, 400, 400, 400];
const raw12 = (v) => Math.max(-2048, Math.min(2047, Math.round(v))) || 0;
const isData = (reg) => (reg >= 8 && reg <= 10) || (reg >= 0x0e && reg <= 0x15);
const reserved = (reg) => (reg >= 4 && reg <= 7) || (reg >= 0x16 && reg < 0x1f) || reg > 0x2e;

export const adxl362 = {
  type: 'adxl362', chips: ['ADXL362'], needs: ['spi'],
  pins: ['mosi', 'sck', 'cs'], optionalPins: ['miso', 'int1', 'int2'],
  params, actions: ['set'], setParams,
  observations: [...observeInputs(setParams), ...observe({
    boolean: 'measuring', number: 'rangeG odrHz status dataX dataY dataZ dataTemp measurements reads writes unmodeled',
  }, { rangeG: 'g', odrHz: 'Hz' })],
  create(io) {
    const environment = { ...io.params };
    const regs = new Uint8Array(0x2f);
    const fifo = [];
    let sample, ready, overrun, cancelTimer;
    let measurements = 0, reads = 0, writes = 0, unmodeled = 0;
    let command, address, fifoHigh, sampleAtRead, readGeneration;
    let activityReference, activeSamples, triggered;

    const rangeG = () => ranges[regs[FILTER_CTL] >> 6];
    const odrHz = () => rates[regs[FILTER_CTL] & 7];
    const measuring = () => (regs[POWER_CTL] & 3) === 2;
    const fifoMode = () => regs[FIFO_CONTROL] & 3;
    const watermark = () => regs[FIFO_SAMPLES] + ((regs[FIFO_CONTROL] & 8) << 5);
    function status() {
      const aboveWatermark = fifoMode() !== 0 && fifo.length >= watermark();
      return 0x40 | (overrun ? 8 : 0) | (aboveWatermark ? 4 : 0) | (fifo.length ? 2 : 0) | Number(ready);
    }
    function interrupts() {
      for (const [pin, map] of [['int1', regs[0x2a]], ['int2', regs[0x2b]]]) {
        if (io.has(pin)) io.drive(pin, map & 0x7f ? Number(Boolean(map & status()) !== Boolean(map & 0x80)) : null);
      }
    }

    // Before an activity trigger keep the programmed history. After it, retain the oldest data.
    function activityTrigger() {
      const ctl = regs[0x27];
      if (!(ctl & 1)) return false;
      activityReference ??= sample;
      const threshold = regs[0x20] | ((regs[0x21] & 7) << 8);
      const above = sample.slice(0, 3).some((v, i) => Math.abs(v - (ctl & 2 ? activityReference[i] : 0)) > threshold);
      activeSamples = above ? activeSamples + 1 : 0;
      return activeSamples >= Math.max(1, regs[0x22]);
    }
    function fillFifo() {
      const mode = fifoMode();
      if (!mode) return;
      if (mode === 3 && !triggered) triggered = activityTrigger();
      const channels = regs[FIFO_CONTROL] & 4 ? 4 : 3;
      for (let i = 0; i < channels; i++) {
        if (fifo.length === 512) {
          overrun = true;
          if (mode !== 2) break;
          fifo.shift();
        }
        fifo.push((i << 14) | (sample[i] & 0x3fff));
      }
      if (mode === 3 && !triggered && fifo.length > watermark()) fifo.splice(0, fifo.length - watermark());
    }
    function schedule() {
      cancelTimer = io.after(1e6 / odrHz(), () => {
        const { x, y, z, temperature } = environment;
        const scale = 2000 / rangeG();
        sample = [raw12(x * scale), raw12(y * scale), raw12(z * scale), raw12(temperature / 0.065)];
        measurements++;
        ready = true;
        fillFifo();
        interrupts();
        schedule();
      });
    }
    function clearFrame() {
      command = null;
      address = null;
      fifoHigh = null;
      sampleAtRead = null;
    }
    function clearFifo() {
      fifo.length = 0;
      overrun = false;
      triggered = false;
      activeSamples = 0;
      activityReference = null;
    }
    function reset() {
      cancelTimer?.();
      regs.fill(0); // The simulator contract specifies a zero FIFO_SAMPLES reset value.
      regs.set([0xad, 0x1d, 0xf2, 1]);
      regs[FILTER_CTL] = 0x13;
      sample = [0, 0, 0, 0];
      ready = false;
      clearFifo();
      clearFrame();
      interrupts();
    }
    function writeRegister(reg, value) {
      if (reg === 0x1f && value === 0x52) {
        reset();
        return;
      }
      if (reg < 0x20 || reg > 0x2e) return;
      const wasMeasuring = measuring(), oldRate = odrHz(), oldMode = fifoMode();
      regs[reg] = value;
      if (fifoMode() !== oldMode) clearFifo();
      if (measuring() !== wasMeasuring || odrHz() !== oldRate) {
        cancelTimer?.();
        if (measuring()) schedule();
        else ready = false;
      }
      interrupts();
    }
    function readRegister(reg) {
      if (reg === 0x0b) return status();
      if (reg === 0x0c) return fifo.length & 0xff;
      if (reg === 0x0d) return fifo.length >> 8;
      if (!isData(reg)) return regs[reg] ?? 0;
      // Pin the sample for the entire burst, including both bytes of each signed word.
      if (!sampleAtRead) {
        sampleAtRead = sample;
        readGeneration = measurements;
      }
      if (reg <= 10) return (sampleAtRead[reg - 8] >> 4) & 0xff;
      const word = sampleAtRead[(reg - 0x0e) >> 1];
      return (reg & 1 ? word >> 8 : word) & 0xff;
    }
    function next() {
      if (command === READ && address !== null) return readRegister(address);
      if (command === READ_FIFO) return fifoHigh ?? ((fifo[0] ?? 0) & 0xff);
    }
    function unsupported(data) {
      unmodeled++;
      io.emit('unmodeled', data);
    }
    io.spi({
      clock: { cpol: 0, cpha: 0 }, select: clearFrame, next,
      byte(value, mode) {
        if (command === -1) return;
        if (mode != null && mode !== 0) {
          unsupported({ reason: 'ADXL362 requires SPI mode 0', mode });
          command = -1;
          return;
        }
        if (command === null) {
          if ([WRITE, READ, READ_FIFO].includes(value)) command = value;
          else {
            unsupported({ reason: 'unknown ADXL362 instruction', command: value });
            command = -1;
          }
          return;
        }
        if (command === READ_FIFO) {
          const out = next();
          if (fifoHigh === null) {
            fifoHigh = (fifo.shift() ?? 0) >> 8;
            overrun = false;
            interrupts();
          } else fifoHigh = null;
          reads++;
          return out;
        }
        if (address === null) {
          address = Math.min(value, 0x3f);
          return;
        }
        const reg = address;
        const out = next();
        address = Math.min(reg + 1, 0x3f);
        if (reserved(reg)) unsupported({ reason: 'reserved ADXL362 register', register: reg });
        if (command === WRITE) {
          writes++;
          writeRegister(reg, value);
        } else {
          reads++;
          if (isData(reg) && measurements === readGeneration) {
            ready = false;
            interrupts();
          }
        }
        return out;
      },
    });
    reset();
    return {
      state: () => ({
        ...environment, measuring: measuring(), rangeG: rangeG(), odrHz: odrHz(), status: status(),
        dataX: sample[0], dataY: sample[1], dataZ: sample[2], dataTemp: sample[3], measurements, reads, writes, unmodeled,
      }),
      power: reset,
      actions: { set: (values) => Object.assign(environment, values) },
    };
  },
};
export default adxl362;
