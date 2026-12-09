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
    let cancelSleep = null, sleepAt = 0, reading = false;
    const reqBuf = [];
    const replyBuf = new Uint8Array(16);
    let replyLen = 0, replyPos = 0;
    const registers = new Uint8Array(0x20);
    registers.set([0x02, 0x32, 0x01, 0x01, 0x02, 0x03, 0x04], 0x08);

    function sleep() {
      awake = false;
      reading = false;
      reqBuf.length = 0;
      replyLen = 0; replyPos = 0;
      cancelSleep = null;
    }

    const onSleepTimer = () => {
      cancelSleep = null;
      const rem = sleepAt - io.nowUs();
      if (rem > 0) { cancelSleep = io.after(rem, onSleepTimer); return; }
      sleep();
    };

    function activity() {
      sleepAt = io.nowUs() + SLEEP_US;
      if (!cancelSleep) cancelSleep = io.after(SLEEP_US, onSleepTimer);
    }

    function unsupported(reason, data = {}) {
      unmodeled++;
      io.emit('unmodeled', { reason, ...data });
    }

    function setReplyByte(b) {
      replyBuf[0] = b;
      const crc = crc16Modbus(replyBuf, 0, 1);
      replyBuf[1] = crc & 0xff; replyBuf[2] = crc >> 8;
      replyLen = 3; replyPos = 0;
    }

    function execute() {
      const len = reqBuf.length;
      const fn = reqBuf[0]; const start = reqBuf[1]; const count = reqBuf[2];
      if (fn === 0x03) {
        if (len !== 3 || !count || count > 10 || start + count > registers.length) { setReplyByte(0x81); return; }
        const rh = Math.round(humidity * 10);
        const temp = Math.round(Math.abs(temperature) * 10) | (temperature < 0 ? 0x8000 : 0);
        registers[0] = rh >> 8; registers[1] = rh & 0xff;
        registers[2] = temp >> 8; registers[3] = temp & 0xff;
        reads++;
        replyBuf[0] = fn; replyBuf[1] = count;
        for (let i = 0; i < count; i++) replyBuf[2 + i] = registers[start + i];
        const bodyLen = 2 + count;
        const crc = crc16Modbus(replyBuf, 0, bodyLen);
        replyBuf[bodyLen] = crc & 0xff; replyBuf[bodyLen + 1] = crc >> 8;
        replyLen = bodyLen + 2; replyPos = 0;
        return;
      }
      if (fn === 0x10) {
        if (!count || count > 10 || len !== count + 5) { setReplyByte(0x82); return; }
        if (crc16Modbus(reqBuf, 0, len) !== 0) { setReplyByte(0x83); return; }
        if (start < 0x0f || start + count > 0x14 || (start === 0x0f && count !== 1)) { setReplyByte(0x84); return; }
        for (let i = 0; i < count; i++) registers[start + i] = reqBuf[3 + i];
        writes++;
        replyBuf[0] = fn; replyBuf[1] = start; replyBuf[2] = count;
        const crc = crc16Modbus(replyBuf, 0, 3);
        replyBuf[3] = crc & 0xff; replyBuf[4] = crc >> 8;
        replyLen = 5; replyPos = 0;
        return;
      }
      unsupported('unknown function', { bytes: reqBuf.slice() });
      setReplyByte(0x80);
    }

    // Both STOP and a repeated address phase terminate the preceding command.
    function finish() {
      if (reading) { replyLen = 0; replyPos = 0; }
      reading = false;
      if (reqBuf.length) {
        // A single zero is also used as a wake pulse by the Adafruit driver.
        if (!(reqBuf.length === 1 && reqBuf[0] === 0)) execute();
        reqBuf.length = 0;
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
        if (!write && replyPos >= replyLen) {
          unsupported('read without a prepared response');
          return false;
        }
        reading = !write;
        return true;
      },
      write(byte) {
        if (!awake) return false;
        activity();
        reqBuf.push(byte);
        return true;
      },
      read() {
        if (!awake) return 0xff;
        activity();
        return replyPos < replyLen ? replyBuf[replyPos++] : 0xff;
      },
      end() { if (awake) { finish(); activity(); } },
    });

    return {
      state: () => ({ temperature, humidity, awake, wakeups, reads, writes, unmodeled }),
      power() {
        if (cancelSleep) { cancelSleep(); cancelSleep = null; }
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
