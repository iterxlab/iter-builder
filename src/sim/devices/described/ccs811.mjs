/**
 * [INPUT]: Device I/O, I2C address and gas stimuli declared with ../define.mjs.
 * [OUTPUT]: Named and default ccs811 device definition for CCS811 and CCS811B.
 * [POS]: Hand-written I2C mailbox model. ams “CCS811 Ultra-Low Power Digital Gas Sensor
 * for Monitoring Indoor Air Quality”, DS000459 v1-06 (2019-Feb-07), “Pin Assignment”,
 * “Modes of Operation”, “I²C Interface”, “Application Register Overview” and
 * “Bootloader Register Overview” (APP_START). Legacy NTC and five-byte THRESHOLDS
 * follow the corresponding register sections of DS000459 v1-02 (2017-Mar-15).
 * [PROTOCOL]: This simulation supplies scenario gas results in all four active modes,
 * including 250 ms. Raw ADC and NTC counts are deterministic. INT_DATARDY signals
 * every unread sample. Threshold settings are retained for firmware configuration.
 */
import { address, inputs, num, observe, observeInputs } from '../define.mjs';

const scene = { eco2: num(400, 8192, 400), tvoc: num(0, 1187, 0) };
const setParams = inputs(scene, {
  eco2: ['ppm', 'Equivalent carbon dioxide concentration.'],
  tvoc: ['ppb', 'Total volatile organic compound concentration.'],
});
const REG = {
  status: 0x00, measMode: 0x01, result: 0x02, rawData: 0x03, envData: 0x05, ntc: 0x06,
  thresholds: 0x10, baseline: 0x11, hwId: 0x20, hwVersion: 0x21, bootVersion: 0x23,
  appVersion: 0x24, errorId: 0xe0, appStart: 0xf4, swReset: 0xff,
};
const mailboxes = new Set(Object.values(REG));
const periodUs = [0, 1_000_000, 10_000_000, 60_000_000, 250_000];
const resetKey = [0x11, 0xe5, 0x72, 0x8a];
const raw = [0x06, 0x00]; // 1 µA drive, ADC code 512
const word = (bytes, i) => (bytes[i] << 8) | bytes[i + 1];
const bytesOf = (word) => [word >> 8, word & 0xff];

export const ccs811 = {
  type: 'ccs811', chips: ['CCS811', 'CCS811B'], needs: ['i2c'], pins: ['sda', 'scl'],
  optionalPins: ['wake', 'rst', 'int'], actions: ['set'], setParams,
  params: {
    ...scene,
    address: { ...address(0x5a), min: 0x5a, max: 0x5b, check: (v) => v === 0x5a || v === 0x5b, hint: '0x5A (ADDR low) | 0x5B (ADDR high)' },
  },
  observations: [...observeInputs(setParams), ...observe({
    boolean: 'appMode dataReady',
    number: 'driveMode status errorId envHumidity envTemperature baseline measurements reads writes unmodeled',
  }, { envHumidity: '%RH', envTemperature: '°C' })],
  create(io) {
    let { eco2, tvoc } = io.params;
    let appMode, mode, dataReady, errorId, baseline, envHumidity, envTemperature;
    let sample, pointer, request, reply, offset, timer;
    const thresholds = new Uint8Array(5);
    let measurements = 0, reads = 0, writes = 0, unmodeled = 0;
    const status = () => 0x10 | (appMode ? 0x80 : 0) | (dataReady ? 8 : 0) | (errorId ? 1 : 0);
    const interrupt = () => {
      if (io.has('int')) io.drive('int', (mode & 8) && dataReady ? 0 : null);
    };
    const reset = () => {
      timer?.();
      timer = null;
      appMode = false;
      mode = errorId = baseline = pointer = 0;
      dataReady = false;
      envHumidity = 50;
      envTemperature = 25;
      thresholds.set([0x05, 0xdc, 0x09, 0xc4, 50]);
      sample = [0, 0, 0, 0];
      request = reply = null;
      offset = 0;
      interrupt();
    };
    const invalid = (flag, reason) => {
      errorId |= flag;
      unmodeled++;
      io.emit('unmodeled', { reason, register: pointer });
    };
    const measure = () => {
      sample = [...bytesOf(Math.round(eco2)), ...bytesOf(Math.round(tvoc))];
      measurements++;
      dataReady = true;
      interrupt();
      io.mark();
      timer = io.after(periodUs[mode >> 4], measure);
    };
    const setMode = (value) => {
      const drive = (value >> 4) & 7;
      if (drive >= periodUs.length) return invalid(4, 'Reserved DRIVE_MODE');
      if (drive !== (mode >> 4)) {
        timer?.();
        timer = drive ? io.after(periodUs[drive], measure) : null;
      }
      mode = value & 0x7c;
      interrupt();
    };
    const readMailbox = () => {
      switch (pointer) {
        case REG.status: return [status()];
        case REG.hwId: return [0x81];
        case REG.hwVersion: return [0x12];
        case REG.bootVersion: return [0x10, 0];
        case REG.appVersion: return [0x20, 0];
        case REG.errorId: {
          const flags = errorId;
          errorId = 0;
          return [flags];
        }
      }
      if (appMode) {
        switch (pointer) {
          case REG.measMode: return [mode];
          case REG.result: {
            const result = [...sample, status(), errorId, ...raw];
            dataReady = false;
            interrupt();
            return result;
          }
          case REG.rawData: return raw;
          case REG.ntc: return [0x04, 0, 0x04, 0]; // Equal, nonzero reference and NTC counts
          case REG.baseline: return bytesOf(baseline);
        }
      }
      invalid(2, 'Mailbox unavailable for reading');
      return [];
    };
    const writeMailbox = (data) => {
      if (pointer === REG.appStart && !appMode && data.length === 0) {
        appMode = true;
        return;
      }
      if (pointer === REG.swReset && data.length === 4 && resetKey.every((b, i) => data[i] === b)) {
        reset();
        return;
      }
      if (appMode) {
        switch (pointer) {
          case REG.measMode:
            if (data.length === 1) return setMode(data[0]);
            break;
          case REG.envData:
            if (data.length !== 4) break;
            envHumidity = word(data, 0) / 512;
            envTemperature = word(data, 2) / 512 - 25;
            return;
          case REG.thresholds:
            if (data.length !== 4 && data.length !== 5) break;
            thresholds.set(data);
            return;
          case REG.baseline:
            if (data.length !== 2) break;
            baseline = word(data, 0);
            return;
        }
      }
      invalid(1, 'Invalid mailbox write for current firmware mode or payload');
    };
    // A selector survives STOP. Commit writes at STOP or the next addressed START.
    const finish = (selectingForRead = false) => {
      if (request?.length) {
        pointer = request[0];
        if (request.length > 1 || pointer === REG.appStart || (!selectingForRead && !mailboxes.has(pointer))) {
          writes++;
          writeMailbox(request.slice(1));
          io.mark();
        }
      }
      request = null;
    };
    reset();
    if (io.has('rst')) io.onPin('rst', (level) => {
      if (level === 0) { reset(); io.mark(); }
    });
    io.i2c(io.params.address, {
      accept: () => (!io.has('wake') || io.level('wake') === 0) && (!io.has('rst') || io.level('rst') !== 0),
      begin(write) {
        finish(!write);
        request = write ? [] : null;
        reply = null;
        offset = 0;
      },
      write(byte) { request?.push(byte); return true; },
      read() {
        if (reply === null) {
          reads++;
          reply = readMailbox();
          io.mark();
        }
        return reply[offset++] ?? 0;
      },
      end: finish,
    });
    return {
      state: () => ({ eco2, tvoc, appMode, driveMode: mode >> 4, status: status(), errorId,
        dataReady, envHumidity, envTemperature, baseline, measurements, reads, writes, unmodeled }),
      power: reset,
      actions: {
        set(values) {
          eco2 = values.eco2 ?? eco2;
          tvoc = values.tvoc ?? tvoc;
          io.mark();
        },
      },
    };
  },
};

export default ccs811;
