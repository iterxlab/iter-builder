/**
 * [INPUT]: 总线接收字节、应答与静默时钟，以及 relay-modbus 的独立线圈协议。
 * [OUTPUT]: 对外提供 crc16Modbus(bytes)、modbusParam（rs485 的 modbus 参数规格）、createModbusSlave({config, send, after, charUs, baud, emit}) → {byte(b), state(), cancel()}。
 * [POS]: sim/devices/uart 的 Modbus RTU 从站。常规寄存器模式只做 03、04、06、16，显式选择 relay 后由线圈模式接管。
 *        依据 MODBUS Application Protocol Specification V1.1b3（下称 AP）与 MODBUS over Serial Line Specification V1.02（下称 SL）：
 *        - 帧：地址 1 字节 + 功能码 + 数据 + CRC-16（多项式 0xA001 反射、初值 0xFFFF、低字节在前，SL §2.5.1.2 / 附录 B）；
 *          帧以至少 3.5 个字符时间的静默分隔，波特率高于 19200 时取固定 1.750 ms（SL §2.5.1.1）——从站在静默满 t3.5 时认定请求结束。
 *        - 地址 0 是广播：执行写、不应答（SL §2.1）；地址不是自己、CRC 错的帧丢掉、不应答（SL §2.1、§2.5.1.2）。
 *        - 03/04（AP §6.3/§6.4）：数量 1–125，否则异常 03；起始地址 + 数量超出声明的寄存器，异常 02。06（AP §6.6）：地址没声明，异常 02。
 *          16（AP §6.12）：数量 1–123 且字节数 = 2 × 数量，否则异常 03；地址超出，异常 02。其余功能码异常 01（非法功能）。异常应答 = 功能码 | 0x80 + 异常码（AP §7）。
 *        - 应答在认定请求结束后立即开始（规范没有给从站的处理时间，不取常数）。
 *        寄存器表是电路数据：holding / input 是 {地址: 0..65535}，只有声明了的地址存在。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

import { createRelay, validRelay } from './relay-modbus.mjs';

const CRC16_MODBUS_TABLE = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let bit = 0; bit < 8; bit++) c = (c & 1) ? (c >>> 1) ^ 0xa001 : (c >>> 1);
  CRC16_MODBUS_TABLE[i] = c;
}

/** CRC-16/MODBUS：返回 16 位值（发送时低字节在前） */
export function crc16Modbus(bytes, start = 0, end = bytes.length) {
  let crc = 0xffff;
  for (let i = start; i < end; i++) {
    crc = (crc >>> 8) ^ CRC16_MODBUS_TABLE[(crc ^ bytes[i]) & 0xff];
  }
  return crc;
}

const regTable = (v) => v === undefined || (v && typeof v === 'object' && !Array.isArray(v) && Object.entries(v).every(([k, x]) => /^\d+$/.test(k) && Number(k) <= 0xffff && Number.isInteger(x) && x >= 0 && x <= 0xffff));
export const modbusParam = {
  default: null, required: false, parse: (v) => v,
  check: (v) => v === null || (v && (v.relay !== undefined ? validRelay(v) :
    Number.isInteger(v.address) && v.address >= 1 && v.address <= 247 && regTable(v.holding) && regTable(v.input))),
  hint: 'null, {address: 1..247, holding?: {register: 0..65535}, input?: {register: 0..65535}}, or {address: 1..255, relay: {profile: dam (1/2 channels) or rtu (4/8 channels), channels}}',
};

const FN = { READ_HOLDING: 0x03, READ_INPUT: 0x04, WRITE_SINGLE: 0x06, WRITE_MULTIPLE: 0x10 };

export function createModbusSlave({ config, send, after, charUs, baud, emit, mark = () => {} }) {
  const relay = config.relay && createRelay(config.relay, after, mark);
  const holding = new Map(Object.entries(config.holding ?? {}).map(([k, v]) => [Number(k), v]));
  const input = new Map(Object.entries(config.input ?? {}).map(([k, v]) => [Number(k), v]));
  const holdingKeys = [...holding.keys()].sort((a, b) => a - b);
  const inputKeys = [...input.keys()].sort((a, b) => a - b);
  const requests = []; const writes = [];
  let frame = []; let cancelGap = null;
  /* SL §2.5.1.1：t3.5 = 3.5 个字符时间（线上实际的字符帧，charUs），波特率 > 19200 时固定 1750 µs */
  const t35 = () => (baud() > 19200 ? 1750 : 3.5 * charUs());
  const reply = (pdu) => {
    const out = new Array(pdu.length + 3);
    out[0] = config.address;
    for (let i = 0; i < pdu.length; i++) out[i + 1] = pdu[i];
    const crc = crc16Modbus(out, 0, pdu.length + 1);
    out[pdu.length + 1] = crc & 0xff;
    out[pdu.length + 2] = crc >> 8;
    send(out);
  };
  const exception = (fn, code) => reply([fn | 0x80, code]);
  const span = (table, start, n) => { for (let a = start; a < start + n; a++) if (!table.has(a)) return false; return true; };

  const handle = (f) => {
    if (f.length < 4) return;
    const crc = crc16Modbus(f, 0, f.length - 2);
    if ((crc & 0xff) !== f[f.length - 2] || (crc >> 8) !== f[f.length - 1]) { emit('modbus', { ignored: 'crc', hex: Buffer.from(f).toString('hex') }); return; }
    const [addr, fn] = f;
    if (addr !== 0 && addr !== config.address) return;
    const broadcast = addr === 0;
    const u16 = (i) => (f[i] << 8) | f[i + 1];
    const record = { address: addr, function: fn };
    requests.push(record); emit('modbus', { ...record });
    if (relay) return relay.handle(f, reply, exception);
    if (fn === FN.READ_HOLDING || fn === FN.READ_INPUT) {
      if (broadcast) return;
      const start = u16(2); const n = u16(4); const table = fn === FN.READ_HOLDING ? holding : input;
      Object.assign(record, { start, quantity: n });
      if (n < 1 || n > 125) { exception(fn, 3); return; }
      if (!span(table, start, n)) { exception(fn, 2); return; }
      const pdu = new Array(2 + n * 2);
      pdu[0] = fn;
      pdu[1] = n * 2;
      for (let i = 0; i < n; i++) {
        const v = table.get(start + i);
        pdu[2 + i * 2] = v >> 8;
        pdu[3 + i * 2] = v & 0xff;
      }
      reply(pdu);
      return;
    }
    if (fn === FN.WRITE_SINGLE) {
      const reg = u16(2); const value = u16(4);
      Object.assign(record, { start: reg, values: [value] });
      if (!holding.has(reg)) { if (!broadcast) exception(fn, 2); return; }
      holding.set(reg, value); writes.push({ register: reg, value });
      if (!broadcast) reply(f.slice(1, 6));
      return;
    }
    if (fn === FN.WRITE_MULTIPLE) {
      const start = u16(2); const n = u16(4); const count = f[6];
      if (n < 1 || n > 123 || count !== 2 * n || f.length !== 9 + count) { if (!broadcast) exception(fn, 3); return; }
      if (!span(holding, start, n)) { if (!broadcast) exception(fn, 2); return; }
      const values = [];
      for (let i = 0; i < n; i++) { const v = u16(7 + 2 * i); holding.set(start + i, v); writes.push({ register: start + i, value: v }); values.push(v); }
      Object.assign(record, { start, values });
      if (!broadcast) reply([fn, f[2], f[3], f[4], f[5]]);
      return;
    }
    if (!broadcast) exception(fn, 1);
  };

  const onGap = () => { cancelGap = null; const f = frame; frame = []; handle(f); };

  return {
    /** 总线上的一个字节（任何一方发的）：静默满 t3.5 认定一帧结束 */
    byte(b) {
      frame.push(b);
      cancelGap?.();
      cancelGap = after(t35(), onGap);
    },
    cancel() { cancelGap?.(); cancelGap = null; frame = []; relay?.cancel(); },
    get relayMask() { return relay?.mask ?? null; },
    state() {
      const hObj = {};
      for (let i = 0; i < holdingKeys.length; i++) { const k = holdingKeys[i]; hObj[k] = holding.get(k); }
      const iObj = {};
      for (let i = 0; i < inputKeys.length; i++) { const k = inputKeys[i]; iObj[k] = input.get(k); }
      return {
        address: config.address,
        holding: hObj,
        input: iObj,
        requests: requests.map((r) => ({ ...r })), writes: writes.map((w) => ({ ...w })),
      };
    },
  };
}
