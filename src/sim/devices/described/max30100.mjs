/**
 * [INPUT] I²C transactions at 0x57, simulation time, IR/red ADC counts and die temperature.
 * [OUTPUT] Named and default max30100 device definition, FIFO samples and optional open-drain INT.
 * [POS] Hand-written MAX30100 peripheral in sim/devices/described.
 * [PROTOCOL] Maxim Integrated, "MAX30100 Pulse Oximeter and Heart-Rate Sensor IC for Wearable Health",
 * 19-7065 Rev 0 (9/14), Register Map, Interrupt Status/Enable, FIFO, Mode Configuration,
 * SpO2 Configuration, LED Configuration and Temperature Data (pp. 10–18), Hardware Interrupt (p. 20).
 * https://www.analog.com/media/en/technical-documentation/data-sheets/MAX30100.pdf
 */
import { actionArgs, inputs, int, listOf, num, observe, observeInputs } from '../define.mjs';

const STATUS = 0x00, ENABLE = 0x01, WR = 0x02, OVF = 0x03, RD = 0x04, DATA = 0x05;
const MODE = 0x06, SPO2 = 0x07, LED = 0x09, TINT = 0x16, TFRAC = 0x17, REV = 0xfe, PART = 0xff;
const A_FULL = 0x80, TEMP_RDY = 0x40, HR_RDY = 0x20, SPO2_RDY = 0x10, PWR_RDY = 0x01;
const SHDN = 0x80, RESET = 0x40, TEMP_EN = 0x08, HR_MODE = 2, SPO2_MODE = 3;
const DEPTH = 16;
const RATES = [50, 100, 167, 200, 400, 600, 800, 1000];
const CURRENT_MA = [0, 4.4, 7.6, 11, 14.2, 17.4, 20.8, 24, 27.1, 30.6, 33.8, 37, 40.2, 43.6, 46.8, 50];
const WRITABLE = { [ENABLE]: 0xf0, [WR]: 15, [OVF]: 15, [RD]: 15, [MODE]: 0xcf, [SPO2]: 0x5f, [LED]: 0xff };
const READ_ONLY = new Set([STATUS, DATA, TINT, TFRAC, REV, PART]);

const params = { ir: int(0, 65535, 32000), red: int(0, 65535, 28000), temperature: num(-40, 85, 31.5) };
const setParams = inputs(params, {
  ir: ['counts', 'Infrared PPG ADC sample value (16-bit).'],
  red: ['counts', 'Red PPG ADC sample value (16-bit).'],
  temperature: ['°C', 'Die temperature input.'],
});
const counts = { type: 'integer', minimum: 0, maximum: 65535 };
const sample = {
  hint: 'an {ir, red} pair of unsigned 16-bit integers',
  check: (s) => s !== null && typeof s === 'object' && !Array.isArray(s) &&
    Object.keys(s).length === 2 && params.ir.check(s.ir) && params.red.check(s.red),
  argumentSchema: { type: 'object', required: ['ir', 'red'], properties: { ir: counts, red: counts }, additionalProperties: false },
};

export const max30100 = {
  type: 'max30100', chips: ['MAX30100'], needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: ['int'],
  params, setParams, actions: ['set', 'push'],
  validate: { push: actionArgs({ samples: listOf(sample) }, { describe: true }) },
  observations: [
    ...observeInputs(setParams),
    ...observe({ number: 'partId mode sampleRate produced popped unmodeled', boolean: 'shutdown', object: 'ledCurrentMa fifo interrupts' },
      { sampleRate: 'samples/s' }),
  ],
  create(io) {
    const signal = { ...io.params };
    const regs = new Uint8Array(256);
    const fifo = new Uint32Array(DEPTH); // Each entry is one IR word followed by one red word.
    const queued = [];
    let pointer = STATUS, expectPointer = true, count = 0, byteIndex = 0, readingSample = false, word = 0;
    let produced = 0, popped = 0, unmodeled = 0;
    let cancelSampling = null, cancelTemperature = null;

    const mode = () => regs[MODE] & 7;
    const shutdown = () => Boolean(regs[MODE] & SHDN);
    const sampleRate = () => RATES[(regs[SPO2] >> 2) & 7];
    function updateInt() {
      const asserted = regs[STATUS] & (regs[ENABLE] | PWR_RDY);
      if (io.has('int')) io.drive('int', asserted ? 0 : null);
    }

    // Reading the register that triggered an interrupt clears the latched status (p. 11).
    function acknowledge(sources) {
      if (regs[STATUS] & sources) {
        regs[STATUS] = 0;
        updateInt();
      }
    }

    function collect() {
      const injected = queued.shift();
      const mask = injected || (regs[SPO2] & 0x40) ? 0xffff : 0xffff << (3 - (regs[SPO2] & 3));
      const { ir, red } = injected ?? signal;
      produced++;
      regs[STATUS] |= HR_RDY;
      if (mode() === SPO2_MODE) regs[STATUS] |= SPO2_RDY;
      if (count === DEPTH) {
        regs[OVF] = Math.min(15, regs[OVF] + 1);
      } else {
        fifo[regs[WR]] = ((ir & mask) << 16) | (mode() === SPO2_MODE ? red & mask : 0);
        regs[WR] = (regs[WR] + 1) & 15;
        if (++count === DEPTH - 1) regs[STATUS] |= A_FULL;
      }
      updateInt();
    }

    function restartSampling() {
      cancelSampling?.();
      cancelSampling = null;
      if (shutdown() || (mode() !== HR_MODE && mode() !== SPO2_MODE)) return;
      const start = io.nowUs(), rate = sampleRate();
      let n = 1;
      function tick() {
        collect();
        cancelSampling = io.at(start + ++n * 1e6 / rate, tick);
      }
      cancelSampling = io.at(start + 1e6 / rate, tick);
    }

    function updateTemperature() {
      if (!(regs[MODE] & TEMP_EN) || shutdown()) {
        cancelTemperature?.();
        cancelTemperature = null;
      } else if (!cancelTemperature) {
        cancelTemperature = io.after(29_000, () => {
          cancelTemperature = null;
          const q = Math.round(signal.temperature * 16);
          regs[TINT] = q >> 4;
          regs[TFRAC] = q & 15;
          regs[MODE] &= ~TEMP_EN;
          regs[STATUS] |= TEMP_RDY;
          updateInt();
        });
      }
    }

    function reset(powerUp) {
      cancelSampling?.();
      cancelTemperature?.();
      cancelSampling = cancelTemperature = null;
      regs.fill(0);
      regs[PART] = 0x11;
      regs[REV] = 0x05;
      regs[STATUS] = powerUp ? PWR_RDY : 0;
      fifo.fill(0);
      count = byteIndex = 0;
      pointer = STATUS;
      updateInt();
    }

    // Latch all four bytes together. An empty read cannot pop a sample that arrives mid-transfer.
    function readFifo() {
      if (byteIndex === 0) {
        readingSample = count > 0;
        word = readingSample ? fifo[regs[RD]] : 0;
      }
      const value = (word >>> (24 - byteIndex * 8)) & 0xff;
      byteIndex = (byteIndex + 1) & 3;
      if (byteIndex === 0 && readingSample) {
        regs[RD] = (regs[RD] + 1) & 15;
        regs[OVF] = 0;
        count--;
        popped++;
      }
      acknowledge(A_FULL | HR_RDY | SPO2_RDY);
      return value;
    }

    function unsupported(register, reason) {
      unmodeled++;
      io.emit('unmodeled', { register, reason });
    }

    function writeRegister(reg, value) {
      if (READ_ONLY.has(reg)) return;
      if (!Object.hasOwn(WRITABLE, reg)) {
        unsupported(reg, 'write to an unmapped register');
        return;
      }
      if (reg === MODE && (value & RESET)) {
        reset(false);
        return;
      }
      const previous = regs[reg];
      regs[reg] = value & WRITABLE[reg];
      if (reg === WR || reg === RD) count = (regs[WR] - regs[RD]) & 15;
      if (reg === MODE) {
        if (mode() !== 0 && mode() !== HR_MODE && mode() !== SPO2_MODE) unsupported(reg, 'unused operating mode');
        if (shutdown()) regs[STATUS] = 0;
        if ((previous ^ regs[MODE]) & (SHDN | 7)) restartSampling();
        updateTemperature();
      }
      if (reg === SPO2 && ((previous ^ regs[SPO2]) & 0x1c)) restartSampling();
      if (reg === MODE || reg === ENABLE) updateInt();
    }

    if (io.has('int')) io.wirePull('int', 1);
    reset(true);
    io.i2c(0x57, {
      begin(write) { expectPointer = write; },
      write(byte) {
        if (expectPointer) {
          expectPointer = false;
          pointer = byte;
          byteIndex = 0;
        } else {
          const reg = pointer;
          pointer = (pointer + 1) & 0xff;
          writeRegister(reg, byte);
        }
        return true;
      },
      read() {
        const reg = pointer;
        if (reg === DATA) return readFifo();
        // After PART_ID the bus returns unspecified data until a new pointer is written (p. 13).
        if (reg > PART) {
          unsupported(PART, 'burst read beyond PART_ID');
          return 0;
        }
        pointer = reg + 1;
        if (!READ_ONLY.has(reg) && !Object.hasOwn(WRITABLE, reg)) {
          unsupported(reg, 'read from an unmapped register');
          return 0;
        }
        const value = regs[reg];
        if (reg === STATUS) acknowledge(0xff);
        if (reg === TFRAC) acknowledge(TEMP_RDY);
        return value;
      },
    });

    return {
      state: () => ({
        ...signal, partId: regs[PART], mode: mode(), shutdown: shutdown(), sampleRate: sampleRate(),
        ledCurrentMa: { ir: CURRENT_MA[regs[LED] & 15], red: CURRENT_MA[regs[LED] >> 4] },
        fifo: { writePointer: regs[WR], readPointer: regs[RD], overflow: regs[OVF], count },
        interrupts: { status: regs[STATUS], enable: regs[ENABLE] }, produced, popped, unmodeled,
      }),
      power(on) { reset(on); },
      actions: {
        set(args) { for (const key of Object.keys(params)) if (args[key] !== undefined) signal[key] = args[key]; },
        push({ samples }) { for (const { ir, red } of samples) queued.push({ ir, red }); },
      },
    };
  },
};

export default max30100;
