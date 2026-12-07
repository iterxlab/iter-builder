/**
 * [INPUT]: 依赖 ../define 的 num、oneOf、playLevels。
 * [OUTPUT]: 对外提供 dht（DHT11/DHT22 单总线）与 hcsr04（超声测距）设备定义。
 * [POS]: sim/devices/input 的引脚时序传感器；依据 AOSONG DHT11（旧版 0–50 °C 无符号整数帧）、DHT22 与 HC-SR04 公开数据手册实现。有 edges 的引擎走真实引脚边沿；没有的引擎（ESP 替身）经 answer 登记的逻辑读取拿同一份数据，由链接审计确认固件确实走这条路径。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { num, oneOf, playLevels, inputs, observe } from '../define.mjs';

/* 40 位：DHT22 为 16 位湿度×10 + 16 位温度×10（最高位符号）；DHT11 为整数湿度、0、整数温度、0；末字节校验和 */
function dhtBytes(model, humidity, temperature) {
  if (model === 'dht11') return [Math.round(humidity), 0, Math.round(temperature), 0];
  const rh = Math.round(humidity * 10); const t = Math.round(Math.abs(temperature) * 10) | (temperature < 0 ? 0x8000 : 0);
  return [rh >> 8, rh & 0xff, t >> 8, t & 0xff];
}

const withChecksum = (bytes) => [bytes[0], bytes[1], bytes[2], bytes[3], (bytes[0] + bytes[1] + bytes[2] + bytes[3]) & 0xff];

const DHT_START_US = 30; const DHT_SYNC_US = 80; const DHT_LOW_US = 50; const DHT_HIGH_US = [26, 70];
const DHT_FRAME_BITS = (4 + 1) * 8; // Four payload bytes plus the checksum.
const DHT_SYNC_LOW = [0, DHT_SYNC_US];
const DHT_SYNC_HIGH = [1, DHT_SYNC_US];
const DHT_BIT_LOW = [0, DHT_LOW_US];
const DHT_BIT_HIGH_0 = [1, DHT_HIGH_US[0]];
const DHT_BIT_HIGH_1 = [1, DHT_HIGH_US[1]];
function dhtFrame(bytes) {
  const b0 = bytes[0]; const b1 = bytes[1]; const b2 = bytes[2]; const b3 = bytes[3];
  const b4 = (b0 + b1 + b2 + b3) & 0xff;
  const out = new Array(83);
  out[0] = DHT_SYNC_LOW;
  out[1] = DHT_SYNC_HIGH;
  let k = 2;
  for (let i = 0; i < 5; i++) {
    const byte = i === 0 ? b0 : i === 1 ? b1 : i === 2 ? b2 : i === 3 ? b3 : b4;
    for (let bit = 7; bit >= 0; bit--) {
      out[k++] = DHT_BIT_LOW;
      out[k++] = (byte >> bit) & 1 ? DHT_BIT_HIGH_1 : DHT_BIT_HIGH_0;
    }
  }
  out[82] = DHT_BIT_LOW;
  return out;
}

const DHT_RANGES = {
  dht11: { temperature: { min: 0, max: 50 }, humidity: { min: 20, max: 90 } },
  dht22: { temperature: { min: -40, max: 80 }, humidity: { min: 0, max: 100 } },
};
function dhtQuantity(name, initial) {
  const values = Object.fromEntries(Object.entries(DHT_RANGES).map(([model, ranges]) => [model, ranges[name]]));
  const ranges = Object.values(values);
  return { ...num(Math.min(...ranges.map((r) => r.min)), Math.max(...ranges.map((r) => r.max)), initial), rangeBy: { param: 'model', values } };
}
const DHT_SCENE = { temperature: dhtQuantity('temperature', 25), humidity: dhtQuantity('humidity', 50) };
const DHT_TIMING = {
  settleMs: (DHT_START_US + 2 * DHT_SYNC_US + DHT_FRAME_BITS * (DHT_LOW_US + Math.max(...DHT_HIGH_US)) + DHT_LOW_US) / 1000,
  settleDescription: 'Maximum bit-level response time after a host request. This model answers with current inputs; firmware polling and caching are separate.',
};

export const dht = {
  type: 'dht', needs: ['gpio-in', 'timed-read'], pins: ['data'], actions: ['set'],
  events: [{ kind: 'read', requiresControlledClock: true, description: 'The device starts serving a firmware read. Cached library getter calls do not emit another event.' }],
  observations: observe({number: 'temperature humidity reads'}, {temperature: '°C', humidity: '%RH'}),
  params: { model: oneOf(Object.keys(DHT_RANGES), 'dht22'), ...DHT_SCENE },
  setParams: inputs(DHT_SCENE, { temperature: ['°C', 'Ambient air temperature.', DHT_TIMING], humidity: ['%RH', 'Ambient relative humidity.', DHT_TIMING] }),
  create(io) {
    let { temperature, humidity } = io.params; let lowAt = null; let busy = false; let reads = 0;
    io.wirePull('data', 1);
    const noteRead = () => { reads++; io.emit('read', { temperature, humidity, reads }); };
    const respond = () => {
      busy = true; noteRead();
      io.after(DHT_START_US, () => playLevels(io, 'data', dhtFrame(dhtBytes(io.params.model, humidity, temperature)), () => { busy = false; }));
    };
    io.answer('dht', 'data', () => { noteRead(); return withChecksum(dhtBytes(io.params.model, humidity, temperature)); });
    io.onPin('data', (level, us) => {
      if (busy) return;
      if (level === 0) { lowAt = us; return; }
      if (lowAt !== null && us - lowAt >= 800) respond();
      lowAt = null;
    });
    return {
      state: () => ({ temperature, humidity, reads }),
      actions: { set: (a) => { temperature = a.temperature ?? temperature; humidity = a.humidity ?? humidity; } },
    };
  },
};

const ECHO_DELAY_US = 450;
const ECHO_US_PER_CM = 58;

const SONAR_SCENE = { cm: num(2, 400, 100) };

export const hcsr04 = {
  type: 'hcsr04', needs: ['gpio-in', 'timed-read'], pins: ['trig', 'echo'], actions: ['set'], params: SONAR_SCENE,
  observations: observe({number: 'cm pings'}, {cm: 'cm'}),
  setParams: inputs(SONAR_SCENE, { cm: ['cm', 'Distance to the reflecting target.', {
    required: true, settleMs: (ECHO_DELAY_US + SONAR_SCENE.cm.max * ECHO_US_PER_CM) / 1000,
    settleDescription: 'Maximum echo duration including startup delay after the host sends a trigger; firmware polling is separate.',
  }] }),
  create(io) {
    let { cm } = io.params; let riseAt = null; let pings = 0; let unread = false;
    io.drive('echo', 0);
    const ping = () => {
      pings++; unread = true;
      io.after(ECHO_DELAY_US, () => { io.drive('echo', 1); io.after(cm * ECHO_US_PER_CM, () => io.drive('echo', 0)); });
    };
    io.onPin('trig', (level, us) => {
      if (level === 1) { riseAt = us; return; }
      /* 没有精确边沿的引擎量不出 10 µs 触发脉宽（同一批到达），只认一次高到低 */
      if (riseAt !== null && (!io.preciseEdges || us - riseAt >= 8)) ping();
      riseAt = null;
    });
    /* 逻辑读取 pulseIn：每次触发只有一个回波，等待时间不够覆盖它就和真实 pulseIn 一样超时返回 0；量低电平没有模型 */
    io.answer('pulse', 'echo', (level, timeoutUs) => {
      if (level !== 1) return null;
      const armed = unread; unread = false;
      return armed && ECHO_DELAY_US + cm * ECHO_US_PER_CM <= timeoutUs ? Math.round(cm * ECHO_US_PER_CM) : 0;
    });
    return {
      state: () => ({ cm, pings }),
      power: (on) => io.drive('echo', on ? 0 : null),
      actions: { set: ({ cm: value }) => { cm = Number(value); } },
    };
  },
};
