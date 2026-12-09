/**
 * [INPUT]: 一个 esp-emu WASM 模拟器实例（1.2.0 起）（cosim_attach / cosim_push_inbound / cosim_service / cosim_take_outbound）。
 * [OUTPUT]: 对外提供 createPadAnalog({chip, version}) → {bind(emu), drive(gpio, volts), drain()}：
 *           电路给模拟输入脚的电压经模拟器的联合仿真边界写到焊盘上，固件的 IDF ADC 驱动（adc_oneshot_read、adc_continuous、Arduino analogRead）读到的就是它。
 * [POS]: sim/esp 的 ADC 焊盘电压；只给 esp-emu 引擎用（经典 ESP32 在 QEMU 上仍由固件替身的 analogRead 接管，见 firmware/esp32_shim.cpp）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../core/errors.mjs';

/* 联合仿真协议（esp-emu 发布包 www/vendor/esp_cosim_pb.js 的 esp_cosim.v1，www/cosim.js 是浏览器侧的参考实现）：
 *   帧 = [topic 长度 u16 LE][topic][EmulatorMessage]；发往某个部件的应答 topic 是 '@' + 部件名，其余是广播（时钟心跳 ClockSync）。
 *   部件以 Register{protoVersion 1, name 2, claims 3: Claim{analog 5: AnalogClaim{pin 1}}}（EmulatorMessage 字段 4）声明占用一只模拟脚，
 *   模拟器在同一次 cosim_service 里回 RegisterAck（字段 5：accepted 5、rejectReason 6；脚没有 ADC 通道时拒绝，例如 S3 的 GPIO21 “GPIO 21 has no ADC channel on this chip”）；
 *   之后 AnalogDrive{pin 1, millivolts 2}（字段 13）把焊盘电压设成给定毫伏，直到下一次 AnalogDrive。
 * 2026-11-25 实测（esp-emu 1.2.0）：S3 上 adc_oneshot_read 与 Arduino analogRead 读到 1500 mV（raw 1796，IDF 曲线校准），改成 600 mV 跟着变；
 *   电压挂在焊盘上，固件自己复位（esp_restart、看门狗、深睡唤醒）之后仍在，模拟器实例释放（整机断电）时随之消失；
 *   挂不挂联合仿真、心跳周期 1 ms 还是 1 s，同一固件每一批的输出与 cycles() 逐批相同（心跳只是给部件的时间通知，模拟器不等部件授时）。 */
const PROTO_VERSION = 1;
/* 毫伏的校准：esp-emu 1.3.0 起 C3/C5/C6/H2/P4/S3 的模拟 eFuse 都带 ADC 校准位，IDF 曲线校准与 Arduino analogReadMilliVolts 读到焊盘电压。
 * 2026-11-29 实测 1.3.0（只用 IDF 接口的扫描固件，12 dB）：C3 100–2600 mV 每 100 mV 一点误差 0..+1 mV（1.2.0 在 2475 mV 读 2428，espressif/esp-emulator#76）；
 * H2 块版本 v0.02、cali_ver 1，500–2500 mV 误差 0..-5 mV（1.2.0 块版本 v0.01、校准失败读 0，#77）。两者都在规格书误差内（test/sim/esp-adc-spec.mjs）。 */
/* 心跳周期（模拟时间，µs）：这里没有需要时间通知的部件，取 1 s，每秒一条，网格点上取走 */
const QUANTUM_US = 1_000_000;

const varintLen = (value) => {
  const v = value >>> 0;
  if (v < 0x80) return 1;
  if (v < 0x4000) return 2;
  if (v < 0x200000) return 3;
  if (v < 0x10000000) return 4;
  return 5;
};
const writeVarint = (buf, pos, value) => {
  let v = value >>> 0;
  do { let b = v & 0x7f; v >>>= 7; if (v) b |= 0x80; buf[pos++] = b; } while (v);
  return pos;
};

/* Register{protoVersion 1, name 2, claims 3: Claim{analog 5: AnalogClaim{pin 1}}} 装进 EmulatorMessage 字段 4 */
function encodeRegister(name, gpio) {
  const nameBytes = Buffer.from(name, 'utf8');
  const analogClaimLen = 1 + varintLen(gpio);
  const claimLen = 1 + varintLen(analogClaimLen) + analogClaimLen;
  const regLen = 2 /* field 1: PROTO_VERSION=1 */
    + 1 + varintLen(nameBytes.length) + nameBytes.length
    + 1 + varintLen(claimLen) + claimLen;
  const out = new Uint8Array(1 + varintLen(regLen) + regLen);
  let pos = 0;
  out[pos++] = (4 << 3) | 2;
  pos = writeVarint(out, pos, regLen);
  out[pos++] = (1 << 3) | 0;
  out[pos++] = PROTO_VERSION;
  out[pos++] = (2 << 3) | 2;
  pos = writeVarint(out, pos, nameBytes.length);
  out.set(nameBytes, pos);
  pos += nameBytes.length;
  out[pos++] = (3 << 3) | 2;
  pos = writeVarint(out, pos, claimLen);
  out[pos++] = (5 << 3) | 2;
  pos = writeVarint(out, pos, analogClaimLen);
  out[pos++] = (1 << 3) | 0;
  writeVarint(out, pos, gpio);
  return out;
}

/* AnalogDrive{pin 1, millivolts 2} 装进 EmulatorMessage 字段 13 */
function encodeAnalogDrive(gpio, millivolts) {
  const innerLen = 1 + varintLen(gpio) + 1 + varintLen(millivolts);
  const out = new Uint8Array(1 + varintLen(innerLen) + innerLen);
  let pos = 0;
  out[pos++] = (13 << 3) | 2;
  pos = writeVarint(out, pos, innerLen);
  out[pos++] = (1 << 3) | 0;
  pos = writeVarint(out, pos, gpio);
  out[pos++] = (2 << 3) | 0;
  writeVarint(out, pos, millivolts);
  return out;
}

/* 只解码需要的一层：字段号 → 值（varint 为数，长度前缀为字节），其余线型跳过 */
function fields(buf) {
  const out = new Map(); let i = 0;
  const readVarint = () => { let v = 0; let mult = 1; let b; do { b = buf[i++]; v += (b & 0x7f) * mult; mult *= 128; } while (b & 0x80); return v; };
  while (i < buf.length) {
    const key = readVarint(); const no = key >>> 3; const wire = key & 7;
    if (wire === 0) out.set(no, readVarint());
    else if (wire === 2) { const n = readVarint(); out.set(no, buf.subarray(i, i + n)); i += n; }
    else if (wire === 1) i += 8;
    else if (wire === 5) i += 4;
    else throw new Error(`esp-emu co-sim frame with unknown wire type ${wire}`);
  }
  return out;
}

export function createPadAnalog({ chip, version }) {
  let emu = null; let attached = false;
  /* 已登记的脚（GPIO 号 → 部件名）；每只脚一个部件，按 claim 路由 */
  const parts = new Map();
  const acks = new Map();
  const take = () => {
    for (;;) {
      const frame = emu.cosim_take_outbound();
      if (!frame || !frame.length) return;
      const n = frame[0] | (frame[1] << 8);
      if (n === 0 || frame[2] !== 64 /* '@' */) continue; // 广播：时钟心跳，没有部件需要它
      const ack = fields(frame.subarray(2 + n)).get(5);
      if (ack) {
        const f = fields(ack);
        const target = Buffer.from(frame.subarray(3, 2 + n)).toString('utf8');
        acks.set(target, { accepted: f.get(5) === 1, reason: f.has(6) ? Buffer.from(f.get(6)).toString('utf8') : '' });
      }
    }
  };
  const send = (name, message) => { emu.cosim_push_inbound(name, message); emu.cosim_service(); take(); };
  const claim = (gpio) => {
    const name = `iterb-adc-${gpio}`;
    if (!attached) { emu.cosim_attach(QUANTUM_US); attached = true; }
    acks.delete(name);
    send(name, encodeRegister(name, gpio));
    const ack = acks.get(name);
    if (!ack) {
      throw fail('SIM_ENGINE_BROKEN', `esp-emu ${version} did not answer the analog claim on GPIO${gpio} (${chip})`, { exit: EXIT.ENV, details: { engine: 'esp-emu', engineVersion: version, chip, pin: `GPIO${gpio}` } });
    }
    if (!ack.accepted) {
      throw fail('SIM_UNSUPPORTED', `esp-emu ${version} cannot hold a voltage on GPIO${gpio} of ${chip}: ${ack.reason}`, {
        exit: EXIT.ENV, details: { engine: 'esp-emu', engineVersion: version, chip, pin: `GPIO${gpio}`, gap: 'analog-claim-refused', reason: ack.reason },
      });
    }
    parts.set(gpio, name);
    return name;
  };
  return {
    /* 新的模拟器实例（上电）：联合仿真与登记都属于实例，从头来；null = 实例已释放 */
    bind(next) { emu = next; attached = false; parts.clear(); acks.clear(); },
    drive(gpio, volts) {
      if (!(volts >= 0)) throw new Error(`invalid pad voltage ${volts} V on GPIO${gpio}`);
      if (!emu) return;
      const name = parts.get(gpio) ?? claim(gpio);
      send(name, encodeAnalogDrive(gpio, Math.round(volts * 1000)));
    },
    /* 网格点：取走心跳等广播（不取会在模拟器里堆着） */
    drain() { if (emu && attached) take(); },
  };
}
