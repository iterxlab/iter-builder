/**
 * [INPUT]: 一个 esp-emu WASM 模拟器实例（1.2.0/1.3.0/1.6.0+，cosim_attach / cosim_push_inbound / cosim_service / cosim_take_outbound）与 McuPort（port.cameras / port.i2cBus）。
 * [OUTPUT]: 对外提供 createEspCosim({chip, version, port}) → {attached, isAttached(), bind(emu), driveAnalog(gpio, volts), drain(nowUs), tick(nowUs), hasCameras()}：
 *           统一路由 esp-emu 联合仿真边界（esp_cosim.v1）：
 *           1) AnalogClaim / AnalogDrive：将电路模拟电压写入 C3/C5/C6/H2/P4/S3 焊盘（供 IDF ADC 驱动与 analogRead 读取）；
 *           2) I2cClaim + BusRequest/BusReply：将 S3/P4 硬件 IDF I2C（如 esp32-camera sccb-ng）同步桥接到 McuPort 的 I2cBus（复用 ov-camera.mjs 等模型）；
 *           3) DvpClaim + DvpFormat/CamFrame：将 S3/P4 LCD_CAM DVP 采帧请求桥接到 ov-camera 模型，按传感器帧率推送注入帧或合成测试帧。
 * [POS]: sim/esp 的联合仿真路由器（替代原仅处理模拟焊盘的 pad-analog.mjs，后者保留薄兼容包装）；纯 JS 零依赖编解码 esp_cosim.v1 线协议。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../core/errors.mjs';

const PROTO_VERSION = 1;
const QUANTUM_US = 1_000_000;
const BUS_OP_I2C = 1;
/* S3/P4 具备 esp-emu 硬件 I2C 与 LCD_CAM DVP 联合仿真模型；经典 ESP32 摄像头走 esp_camera_* 替身 */
const COSIM_CAMERA_CHIPS = new Set(['esp32s3', 'esp32p4']);

/* ------------------------------------------------------------------ *
 *  轻量 Protobuf 编解码器（esp_cosim.v1，零外部依赖）
 * ------------------------------------------------------------------ */
class Writer {
  chunks = [];
  varint(v) {
    let n = typeof v === 'bigint' ? v : BigInt(v >>> 0);
    const bytes = [];
    do {
      let b = Number(n & 0x7fn);
      n >>= 7n;
      if (n !== 0n) b |= 0x80;
      bytes.push(b);
    } while (n !== 0n);
    this.chunks.push(Uint8Array.from(bytes));
    return this;
  }
  tag(field, wire) { return this.varint((field << 3) | wire); }
  uint32(field, v) { return this.tag(field, 0).varint(v >>> 0); }
  uint64(field, v) { return this.tag(field, 0).varint(typeof v === 'bigint' ? v : BigInt(v)); }
  bool(field, v) { return this.tag(field, 0).varint(v ? 1 : 0); }
  fixed32(field, v) {
    this.tag(field, 5);
    const b = new Uint8Array(4);
    b[0] = v & 0xff; b[1] = (v >>> 8) & 0xff; b[2] = (v >>> 16) & 0xff; b[3] = (v >>> 24) & 0xff;
    this.chunks.push(b);
    return this;
  }
  bytes(field, buf) {
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    return this.tag(field, 2).varint(u8.length).raw(u8);
  }
  string(field, str) { return this.bytes(field, Buffer.from(str, 'utf8')); }
  packedUint32s(field, arr) {
    const inner = new Writer();
    for (const v of arr) inner.varint(v >>> 0);
    return this.bytes(field, inner.finish());
  }
  message(field, fn) {
    const inner = new Writer();
    fn(inner);
    return this.bytes(field, inner.finish());
  }
  raw(u8) { if (u8.length) this.chunks.push(u8); return this; }
  finish() {
    let total = 0;
    for (const c of this.chunks) total += c.length;
    const out = new Uint8Array(total);
    let at = 0;
    for (const c of this.chunks) { out.set(c, at); at += c.length; }
    return out;
  }
}

/* 解码单层消息：varint 返回 BigInt（完整保留 64 位 correlationId），length-delimited 返回 Uint8Array */
function decodeFields(buf) {
  const out = new Map();
  let i = 0;
  const readVarint = () => {
    let v = 0n; let shift = 0n; let b;
    do { b = buf[i++]; v |= BigInt(b & 0x7f) << shift; shift += 7n; } while (b & 0x80);
    return v;
  };
  while (i < buf.length) {
    const key = Number(readVarint());
    const no = key >>> 3;
    const wire = key & 7;
    if (wire === 0) out.set(no, readVarint());
    else if (wire === 2) { const n = Number(readVarint()); out.set(no, buf.subarray(i, i + n)); i += n; }
    else if (wire === 1) i += 8;
    else if (wire === 5) i += 4;
    else throw new Error(`esp-emu co-sim frame with unknown wire type ${wire}`);
  }
  return out;
}

function encodeRegister(name, claims) {
  return new Writer().message(4, (reg) => {
    reg.uint32(1, PROTO_VERSION).string(2, name);
    for (const c of claims) {
      reg.message(3, (claim) => {
        if (c.analog !== undefined) {
          claim.message(5, (a) => a.uint32(1, c.analog));
        } else if (c.i2c) {
          claim.message(2, (i2c) => {
            i2c.uint32(1, c.i2c.addr);
            if (c.i2c.sclPin !== undefined) i2c.uint32(2, c.i2c.sclPin);
            if (c.i2c.sdaPin !== undefined) i2c.uint32(3, c.i2c.sdaPin);
          });
        } else if (c.dvp) {
          claim.message(18, (dvp) => {
            dvp.uint32(1, c.dvp.pclkPin);
            dvp.uint32(2, c.dvp.vsyncPin);
            if (c.dvp.dePin !== undefined) dvp.uint32(3, c.dvp.dePin);
            if (c.dvp.hsyncPin !== undefined) dvp.uint32(4, c.dvp.hsyncPin);
            if (c.dvp.xclkPin !== undefined) dvp.uint32(5, c.dvp.xclkPin);
            if (c.dvp.dataPins?.length) dvp.packedUint32s(6, c.dvp.dataPins);
          });
        }
      });
    }
  }).finish();
}

function encodeAnalogDrive(gpio, millivolts) {
  return new Writer().message(13, (m) => m.uint32(1, gpio).uint32(2, millivolts)).finish();
}

function encodeBusReply({ correlationId, ack, data, op = BUS_OP_I2C }) {
  return new Writer().message(8, (r) => {
    r.uint64(1, correlationId);
    if (ack) r.bool(2, true);
    if (data?.length) r.bytes(3, data);
    if (op) r.uint32(4, op);
  }).finish();
}

function encodeCamFrame({ data, endOfFrame = true, width, height, fourcc, session }) {
  return new Writer().message(33, (cf) => {
    if (data?.length) cf.bytes(1, data);
    if (endOfFrame) cf.bool(2, true);
    if (width) cf.uint32(3, width);
    if (height) cf.uint32(4, height);
    if (fourcc) cf.fixed32(5, fourcc);
    if (session) cf.uint32(6, session);
  }).finish();
}

const gpioNumber = (pinName) => {
  const m = /^GPIO(\d+)$/.exec(String(pinName ?? ''));
  return m ? Number(m[1]) : null;
};

/* 将 esp-emu BusRequest.i2c 转成 McuPort I2cBus 的同步事务 */
function runI2cTransaction(bus, req) {
  const addr = Number(req.get(2) ?? 0);
  const writeBytes = req.get(3) ?? new Uint8Array(0);
  const readLen = Number(req.get(4) ?? 0);
  const continues = req.get(5) === 1n;
  let ack = true;
  let data = new Uint8Array(0);

  if (writeBytes.length > 0 && readLen > 0) {
    bus.start();
    ack = bus.connect(addr, true);
    if (ack) {
      for (let i = 0; i < writeBytes.length; i++) {
        if (!bus.write(writeBytes[i])) { ack = false; break; }
      }
    }
    if (ack) {
      bus.start();
      ack = bus.connect(addr, false);
      if (ack) {
        data = new Uint8Array(readLen);
        for (let i = 0; i < readLen; i++) data[i] = bus.read(i < readLen - 1);
      }
    }
    if (!continues || !ack) bus.stop();
  } else if (writeBytes.length > 0) {
    bus.start();
    ack = bus.connect(addr, true);
    if (ack) {
      for (let i = 0; i < writeBytes.length; i++) {
        if (!bus.write(writeBytes[i])) { ack = false; break; }
      }
    }
    if (!continues || !ack) bus.stop();
  } else if (readLen > 0) {
    bus.start();
    ack = bus.connect(addr, false);
    if (ack) {
      data = new Uint8Array(readLen);
      for (let i = 0; i < readLen; i++) data[i] = bus.read(i < readLen - 1);
    }
    if (!continues || !ack) bus.stop();
  } else {
    bus.start();
    ack = bus.connect(addr, true);
    bus.stop();
  }
  return { ack, data };
}

export function createEspCosim({ chip, version, port = null }) {
  let emu = null;
  let attached = false;
  const analogParts = new Map(); // gpio -> partName
  const cameraParts = new Map(); // partName -> camera state
  const acks = new Map();

  const ensureAttached = () => {
    if (!attached) {
      emu.cosim_attach(QUANTUM_US);
      attached = true;
    }
  };

  const pushCamFrame = (cam, nowUs) => {
    if (!emu || !cam.capturing) return;
    const frame = cam.entry.call('grab', { dvp: true });
    if (!frame || !frame.data?.length) return;
    cam.lastFrameUs = nowUs;
    emu.cosim_push_inbound(cam.name, encodeCamFrame({
      data: frame.data,
      endOfFrame: true,
      width: frame.width,
      height: frame.height,
      fourcc: frame.fourcc,
      session: cam.session,
    }));
    emu.cosim_service();
  };

  const handleMessage = (target, msg, nowUs) => {
    const ack = msg.get(5);
    if (ack) {
      const f = decodeFields(ack);
      acks.set(target, { accepted: f.get(5) === 1n, reason: f.has(6) ? Buffer.from(f.get(6)).toString('utf8') : '' });
    }
    const busReq = msg.get(7);
    if (busReq) {
      const br = decodeFields(busReq);
      const correlationId = br.get(1) ?? 0n;
      const i2cRaw = br.get(2);
      const cam = cameraParts.get(target);
      if (i2cRaw && cam) {
        const bus = port.i2cBus(cam.sdaName, cam.sclName);
        const { ack: ok, data } = runI2cTransaction(bus, decodeFields(i2cRaw));
        emu.cosim_push_inbound(target, encodeBusReply({ correlationId, ack: ok, data, op: BUS_OP_I2C }));
        emu.cosim_service();
      } else {
        emu.cosim_push_inbound(target, encodeBusReply({ correlationId, ack: false, op: BUS_OP_I2C }));
        emu.cosim_service();
      }
    }
    const dvpFmt = msg.get(32);
    if (dvpFmt) {
      const df = decodeFields(dvpFmt);
      const capturing = df.get(1) === 1n;
      const session = Number(df.get(7) ?? 0n);
      const targets = target ? [cameraParts.get(target)].filter(Boolean) : [...cameraParts.values()];
      for (const cam of targets) {
        const started = capturing && (!cam.capturing || cam.session !== session);
        cam.capturing = capturing;
        cam.session = session;
        cam.entry.call('configure', { streaming: capturing });
        if (started) pushCamFrame(cam, nowUs);
      }
    }
  };

  const take = (nowUs = 0) => {
    if (!emu || !attached) return;
    for (;;) {
      const frame = emu.cosim_take_outbound();
      if (!frame || !frame.length) return;
      const n = frame[0] | (frame[1] << 8);
      const isAddressed = n > 0 && frame[2] === 64 /* '@' */;
      const target = isAddressed ? Buffer.from(frame.subarray(3, 2 + n)).toString('utf8') : null;
      const payload = frame.subarray(2 + n);
      if (!payload.length) continue;
      const msg = decodeFields(payload);
      /* 忽略纯时钟广播（仅含 ClockSync 字段 2），只分发定址消息与 DvpFormat 广播 */
      if (isAddressed || msg.has(32)) handleMessage(target, msg, nowUs);
    }
  };

  const sendAndService = (name, message, nowUs = 0) => {
    emu.cosim_push_inbound(name, message);
    emu.cosim_service();
    take(nowUs);
  };

  const registerCameras = () => {
    if (!emu || !port?.cameras?.length || !COSIM_CAMERA_CHIPS.has(chip)) return;
    for (let idx = 0; idx < port.cameras.length; idx++) {
      const entry = port.cameras[idx];
      const info = entry.info;
      const sda = gpioNumber(info.pins?.sda);
      const scl = gpioNumber(info.pins?.scl);
      if (sda === null || scl === null) continue;
      const claims = [{ i2c: { addr: info.address, sclPin: scl, sdaPin: sda } }];
      const pclk = gpioNumber(info.pins?.pclk);
      const vsync = gpioNumber(info.pins?.vsync);
      const dataPins = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => gpioNumber(info.pins?.[`d${i}`]));
      const hasDvp = pclk !== null && vsync !== null && dataPins.every((p) => p !== null);
      if (hasDvp) {
        const dePin = gpioNumber(info.pins?.href);
        const xclkPin = gpioNumber(info.pins?.xclk);
        claims.push({
          dvp: {
            pclkPin: pclk,
            vsyncPin: vsync,
            ...(dePin !== null ? { dePin } : {}),
            ...(xclkPin !== null ? { xclkPin } : {}),
            dataPins,
          },
        });
      }
      const name = `iterb-cam-${idx}`;
      ensureAttached();
      acks.delete(name);
      const cam = {
        name,
        entry,
        sdaName: info.pins.sda,
        sclName: info.pins.scl,
        hasDvp,
        periodUs: Math.max(10_000, Math.round(1_000_000 / Math.max(1, info.fps || 15))),
        capturing: false,
        session: 0,
        lastFrameUs: -Infinity,
      };
      cameraParts.set(name, cam);
      sendAndService(name, encodeRegister(name, claims), 0);
      const ack = acks.get(name);
      if (!ack?.accepted) {
        cameraParts.delete(name);
        throw fail('SIM_ENGINE_BROKEN', `esp-emu ${version} refused camera co-sim claim for ${info.id} (${info.type}) on ${chip}: ${ack?.reason || 'no reply'}`, {
          exit: EXIT.ENV,
          details: { engine: 'esp-emu', engineVersion: version, chip, device: info.id, reason: ack?.reason ?? '' },
        });
      }
    }
  };

  const claimAnalog = (gpio) => {
    const name = `iterb-adc-${gpio}`;
    ensureAttached();
    acks.delete(name);
    sendAndService(name, encodeRegister(name, [{ analog: gpio }]));
    const ack = acks.get(name);
    if (!ack) {
      throw fail('SIM_ENGINE_BROKEN', `esp-emu ${version} did not answer the analog claim on GPIO${gpio} (${chip})`, { exit: EXIT.ENV, details: { engine: 'esp-emu', engineVersion: version, chip, pin: `GPIO${gpio}` } });
    }
    if (!ack.accepted) {
      throw fail('SIM_UNSUPPORTED', `esp-emu ${version} cannot hold a voltage on GPIO${gpio} of ${chip}: ${ack.reason}`, {
        exit: EXIT.ENV, details: { engine: 'esp-emu', engineVersion: version, chip, pin: `GPIO${gpio}`, gap: 'analog-claim-refused', reason: ack.reason },
      });
    }
    analogParts.set(gpio, name);
    return name;
  };

  return {
    get attached() { return attached; },
    isAttached: () => attached,
    bind(next) {
      emu = next;
      attached = false;
      analogParts.clear();
      cameraParts.clear();
      acks.clear();
      if (emu) registerCameras();
    },
    driveAnalog(gpio, volts) {
      if (!(volts >= 0)) throw new Error(`invalid pad voltage ${volts} V on GPIO${gpio}`);
      if (!emu) return;
      const name = analogParts.get(gpio) ?? claimAnalog(gpio);
      sendAndService(name, encodeAnalogDrive(gpio, Math.round(volts * 1000)));
    },
    drain(nowUs = 0) {
      if (!emu || !attached) return;
      take(nowUs);
    },
    tick(nowUs = 0) {
      if (!emu || !cameraParts.size) return;
      for (const cam of cameraParts.values()) {
        if (cam.hasDvp && cam.capturing && nowUs - cam.lastFrameUs >= cam.periodUs) {
          pushCamFrame(cam, nowUs);
        }
      }
    },
    hasCameras: () => cameraParts.size > 0,
  };
}
