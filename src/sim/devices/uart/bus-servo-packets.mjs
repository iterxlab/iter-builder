/**
 * [INPUT]: 无依赖。依据：飞特《Serial Bus Smart Control servo Communication Protocol Manual》V1.01（2019-02-19）p.2 报文与校验（Dynamixel 1.0 同形）；
 *          ROBOTIS e-Manual《DYNAMIXEL Protocol 1.0》《DYNAMIXEL Protocol 2.0》（网页，没有页码，2026-12-25 读取）：Instruction / Status Packet、Byte Stuffing、Byte to Byte Time 1.5 ms。
 *          CRC-16 的多项式 0x8005、初值 0 由 2.0 页面上打印的报文逐条核对得出（test/sim/bus-servo.test.mjs）。
 * [OUTPUT]: 对外提供 packet1、packet2：{receiver(emit) → feed(byte, gapUs)，status(id, error, data) → 字节, broadcast}；emit({id, instruction, params, valid})。
 * [POS]: sim/devices/uart/bus-servo 的报文层，只管字节与校验，不懂寄存器。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
const checksum = (bytes) => ~bytes.reduce((sum, v) => sum + v, 0) & 0xff;

/* FF FF ID LEN INST P… ~SUM，LEN = 参数数 + 2；多出来的 FF 仍算报文头 */
export const packet1 = {
  status(id, error, data) {
    const body = [id, data.length + 2, error, ...data];
    return [0xff, 0xff, ...body, checksum(body)];
  },
  receiver(emit) {
    let heads = 0; let body = [];
    return (byte) => {
      if (heads < 2) { heads = byte === 0xff ? heads + 1 : 0; return; }
      if (!body.length && byte === 0xff) return;
      body.push(byte);
      if (body.length < 2 || (body[1] >= 2 && body.length < body[1] + 2)) return;
      const [id, length, instruction, ...params] = body;
      heads = 0; body = [];
      if (length < 2) return;
      const sum = params.pop();
      emit({ id, instruction, params, valid: sum === checksum([id, length, instruction, ...params]) });
    };
  },
};

export function crc16(bytes) {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x8005) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

const HEADER = [0xff, 0xff, 0xfd];
const MAX_GAP_US = 1500;
const STATUS = 0x55;
const endsWithHeader = (bytes) => bytes.length >= 3 && HEADER.every((v, i) => bytes[bytes.length - 3 + i] === v);
/* 字节填充：FF FF FD 后面补一个 FD；收到时去掉 */
const stuff = (bytes) => bytes.reduce((out, byte) => { out.push(byte); if (endsWithHeader(out)) out.push(0xfd); return out; }, []);
function unstuff(bytes) {
  const out = [];
  for (let i = 0; i < bytes.length; i++) { out.push(bytes[i]); if (endsWithHeader(out) && bytes[i + 1] === 0xfd) i++; }
  return out;
}

/* FF FF FD 00 ID LENL LENH INST P… CRCL CRCH，LEN = 参数数 + 3，CRC 从报文头算起、含填充 */
export const packet2 = {
  status(id, error, data) {
    const content = stuff([STATUS, error, ...data]);
    const length = content.length + 2;
    const packet = [...HEADER, 0, id, length & 0xff, length >> 8, ...content];
    const crc = crc16(packet);
    return [...packet, crc & 0xff, crc >> 8];
  },
  receiver(emit) {
    let frame = [];
    const total = () => 7 + frame[5] + (frame[6] << 8);
    return (byte, gapUs) => {
      if (gapUs > MAX_GAP_US) frame = [];
      frame.push(byte);
      if (frame.length <= 4) {
        const expected = [...HEADER, 0];
        while (frame.length && !frame.every((v, i) => v === expected[i])) frame.shift();
        return;
      }
      if (frame.length < 7 || frame.length < total()) return;
      const packet = frame;
      frame = [];
      if (packet.length < 10) return;
      const crc = packet[packet.length - 2] | (packet[packet.length - 1] << 8);
      const [instruction, ...params] = unstuff(packet.slice(7, -2));
      emit({ id: packet[4], instruction, params, valid: crc === crc16(packet.slice(0, -2)) });
    };
  },
};
