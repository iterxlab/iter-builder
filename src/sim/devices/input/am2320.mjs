/**
 * [INPUT]: Device I/O, parameter metadata and CRC-16/Modbus.
 * [OUTPUT]: am2320 (named and default), an I2C temperature and humidity sensor.
 * [POS]: Aosong Digital Temperature and Humidity Sensor AM2320 Product Manual (2014 English edition,
 *        §§8.2.1–8.2.4, Table 8, Schedule 1) and AM2322 Product Manual V1.0 (§5.4, Schedule 1).
 *        https://www.kyohritsu.com/eclib/OTHER/DATASHEET/SENSOR/am2320.pdf
 *        https://robu.in/wp-content/uploads/2022/06/1290199_AM2322-Datasheet.pdf
 * [PROTOCOL]: Wake by write address. Snapshot register bytes per request. Reads and writes count
 *             successful 0x03 and 0x10 commands. Update this header on changes and check AGENTS.md.
 */
import { inputs, int, num, observe, observeInputs } from '../define.mjs';
import { crc16Modbus } from '../uart/modbus.mjs';

const ADDRESS = 0x5c;
const SLEEP_US = 3_000_000;
const environment = inputs({ temperature: num(-40, 80, 25), humidity: num(0, 100, 50) }, {
  temperature: ['°C', 'Ambient temperature'],
  humidity: ['%RH', 'Relative humidity'],
});

function withCrc(bytes) {
  const crc = crc16Modbus(bytes);
  return [...bytes, crc & 0xff, crc >> 8];
}

export const am2320 = {
  type: 'am2320',
  chips: ['AM2320', 'AM2320B', 'AM2321', 'AM2322'],
  needs: ['i2c'], pins: ['sda', 'scl'],
  params: { address: int(ADDRESS, ADDRESS, ADDRESS), ...environment },
  actions: ['set'], setParams: environment,
  observations: [...observeInputs(environment), ...observe({ boolean: 'awake', number: 'wakeups reads writes unmodeled' })],

  create(io) {
    let { temperature, humidity } = io.params;
    let awake = false, wakeups = 0, reads = 0, writes = 0, unmodeled = 0;
    let cancelSleep, reading = false, request = [], reply = [];
    const registers = new Uint8Array(0x20);
    registers.set([0x02, 0x32, 0x01, 0x01, 0x02, 0x03, 0x04], 0x08);

    function sleep() {
      awake = false;
      reading = false;
      request = [];
      reply = [];
      cancelSleep = undefined;
    }

    function activity() {
      cancelSleep?.();
      cancelSleep = io.after(SLEEP_US, sleep);
    }

    function unsupported(reason, data = {}) {
      unmodeled++;
      io.emit('unmodeled', { reason, ...data });
    }

    function execute(bytes) {
      const [fn, start, count] = bytes;
      if (fn === 0x03) {
        if (bytes.length !== 3 || !count || count > 10 || start + count > registers.length) return [0x81];
        const rh = Math.round(humidity * 10);
        const temp = Math.round(Math.abs(temperature) * 10) | (temperature < 0 ? 0x8000 : 0);
        registers.set([rh >> 8, rh & 0xff, temp >> 8, temp & 0xff]);
        reads++;
        return [fn, count, ...registers.subarray(start, start + count)];
      }
      if (fn === 0x10) {
        if (!count || count > 10 || bytes.length !== count + 5) return [0x82];
        if (crc16Modbus(bytes) !== 0) return [0x83];
        if (start < 0x0f || start + count > 0x14 || (start === 0x0f && count !== 1)) return [0x84];
        registers.set(bytes.slice(3, -2), start);
        writes++;
        return [fn, start, count];
      }
      unsupported('unknown function', { bytes });
      return [0x80];
    }

    // Both STOP and a repeated address phase terminate the preceding command.
    function finish() {
      if (reading) reply = [];
      reading = false;
      if (request.length) {
        // A single zero is also used as a wake pulse by the Adafruit driver.
        if (!(request.length === 1 && request[0] === 0)) reply = withCrc(execute(request));
        request = [];
      }
    }

    io.i2c(ADDRESS, {
      accept(write) {
        if (!awake) {
          if (write) { awake = true; wakeups++; activity(); }
          return false;
        }
        finish();
        activity();
        if (!write && !reply.length) {
          unsupported('read without a prepared response');
          return false;
        }
        reading = !write;
        return true;
      },
      write(byte) {
        if (!awake) return false;
        activity();
        request.push(byte);
        return true;
      },
      read() {
        if (!awake) return 0xff;
        activity();
        return reply.shift() ?? 0xff;
      },
      end() { if (awake) { finish(); activity(); } },
    });

    return {
      state: () => ({ temperature, humidity, awake, wakeups, reads, writes, unmodeled }),
      power() {
        cancelSleep?.();
        sleep();
        registers.fill(0, 0x0f, 0x14);
      },
      actions: {
        set(args) {
          temperature = args.temperature ?? temperature;
          humidity = args.humidity ?? humidity;
        },
      },
    };
  },
};

export default am2320;
