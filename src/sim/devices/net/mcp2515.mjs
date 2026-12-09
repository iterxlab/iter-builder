/**
 * [INPUT]: 依赖 ../define 的 int、num、observe、SET_ENVELOPE。
 * [OUTPUT]: 对外提供 mcp2515 设备定义（SPI CAN 控制器 + 场景一侧的理想 CAN 总线），以及纯函数 canFrameBits（CAN 2.0B 帧的位数与仲裁位）、canFrameProblem（frame 动作参数校验）、MCP2515（寄存器地址与指令码，测试用）。
 * [POS]: sim/devices/net 的 CAN 总线控制器；依据 Microchip《MCP2515 Stand-Alone CAN Controller with SPI Interface》DS20001801J（2019）实现：
 *        SPI（第 12 节、表 12-1）：模式 0,0 / 1,1；CS 拉低后第一个字节是指令。RESET C0h（与 RESET 脚等效，回配置模式）、READ 03h（地址后连续读、指针自增）、
 *        READ RX BUFFER 1001 0nm0（指针 61h/66h/71h/76h，CS 拉高时清对应 RXnIF）、WRITE 02h、LOAD TX BUFFER 0100 0abc（指针 31h/36h/41h/46h/51h/56h）、
 *        RTS 1000 0nnn（nnn = 000 忽略）、READ STATUS A0h（位 0..7：RX0IF、RX1IF、TXB0 TXREQ、TX0IF、TXB1 TXREQ、TX1IF、TXB2 TXREQ、TX2IF，持续时钟重复输出）、
 *        RX STATUS B0h（图 12-9：7:6 哪个缓冲有报文、4 扩展、3 远程、2:0 命中滤波器，滚存为 110/111，两缓冲都满时 4:0 反映 RXB0）、
 *        BIT MODIFY 05h（只对表 11-1 阴影寄存器有效：BFPCTRL、TXRTSCTRL、CANCTRL、CNF1..3、CANINTE、CANINTF、EFLG、TXBnCTRL、RXBnCTRL；其余寄存器掩码强制为 FFh，即整字节写）。
 *        寄存器（表 11-1、11-2 与各寄存器图）：CANSTAT/CANCTRL 在每行 xEh/xFh 都可访问；复位值 CANSTAT 80h、CANCTRL 87h，其余控制寄存器 0；
 *        R/W 位按寄存器图（只读位与未实现位写不进去）；RXB0CTRL 的 BUKT1 是 BUKT 的只读副本；BFPCTRL 的 BnBFS 在中断脚模式读 0；TXRTSCTRL 的 BnRTS 在 RTS 模式读 0、
 *        数字输入模式读引脚（片内 100 kΩ 上拉，没接或悬空读 1）。CNF1..3、TXRTSCTRL、滤波器与掩码只能在配置模式写（10.1 节、4.5.5 节），其他模式下的写计 ignored；
 *        滤波器与掩码在配置模式以外读全 0（寄存器 4-10 注 1）。
 *        模式（第 10 节）：REQOP 写入后，正在发送或排队的报文发完才切换（“until all pending message transmissions are complete”），OPMOD 读回；
 *        101..111 是无效值（计 unmodeled，不切换）；睡眠只能由总线活动或 MCU 置 WAKIF（都要 WAKIE = 1）唤醒，经 OST（128 TOSC，8.1 节）进入只听模式，
 *        引起唤醒的报文与唤醒期间的报文都丢弃（10.2.1 节）；只听模式不发送、不论滤波器/掩码/RXM 都接收（10.3 节）；环回模式把发送缓冲内部送到接收缓冲、不上总线（10.4 节）；
 *        正常模式是唯一上总线发送的模式（10.5 节）；进入配置模式清错误计数器。
 *        发送（第 3 节、图 3-1）：TXREQ 由写寄存器、RTS 指令或 TXnRTS 脚下降沿（TXRTSCTRL 的 BnRTSM = 1 时）置位，同时清 ABTF/MLOA/TXERR；
 *        总线空闲时按 TXP 选最高优先级，同级时缓冲号大的先发；发送成功清 TXREQ、置 TXnIF；MCU 清 TXREQ（未开始的）中止且不置 ABTF；
 *        ABAT 中止全部未开始的报文并置 ABTF，正在发的继续发完，ABAT 为 1 期间新的请求同样被中止（必须清 ABAT 才能继续发送，3.6 节）；
 *        仲裁输给场景注入的帧时置 MLOA，下一次总线空闲时重发；单发模式（OSM）不重发，清 TXREQ 并置 ABTF（3.6 节注 2）。DLC 大于 8 时只发 8 个数据字节（寄存器 3-7 注 1）。
 *        接收（第 4 节、图 4-3）：先按 RXB0 的掩码 RXM0 与滤波器 RXF0/1 判定，再按 RXB1 的 RXM1 与 RXF2..5；同一缓冲内命中多个时取编号最小的（4.5.4 节）；
 *        掩码位 0 不比较（表 4-2）；滤波器 EXIDE 决定只比标准帧还是只比扩展帧；标准帧时 EID15..0 的掩码/滤波器比对数据字节 0、1（4.5.1 节，EID17/16 不用）；
 *        RXM = 11 关闭滤波器接收任何报文；RXB0 已满（RX0IF = 1）时 BUKT = 1 滚存到 RXB1，否则置 RX0OVR；RXB1 已满时置 RX1OVR；溢出同时置 ERRIF（7.6.1 节）；
 *        装入缓冲置 RXnIF、FILHIT、RXRTR，RXB0 滚存时 RXB0CTRL 的 FILHIT0 也记那个滤波器（寄存器 4-1 注 1）。
 *        中断（第 7 节）：CANINTF 与 CANINTE 同时为 1 的位使 INT 脚输出低，ICOD 按表 7-1 的优先级（ERR > WAK > TX0 > TX1 > TX2 > RX0 > RX1）；MCU 可直接置标志位产生中断。
 *        RX0BF/RX1BF（4.4 节、表 4-1）：BnBFE = 0 高阻；BnBFM = 1 时随 RXnIF 低有效；BnBFM = 0 时输出 BnBFS。
 *        位时序（第 5 节、寄存器 5-1..5-3）：TQ = 2 × (BRP + 1) / FOSC；位时间 = SyncSeg 1 + (PRSEG + 1) + (PHSEG1 + 1) + PS2 TQ，PS2 = BTLMODE ? PHSEG2 + 1 : max(PS1, IPT 2)；
 *        采样点在 PS1 末尾；5.5 节的约束（PropSeg + PS1 ≥ PS2、PS2 > SJW、PS2 至少 2 TQ）不满足时位时序无效，此时的收发计 unmodeled、不执行。
 *        帧在总线上的时长：数据手册第 2 节的帧结构由 CAN 2.0B 规范定义（手册原话“as defined in the CAN 2.0B specification”）；这里按 Bosch CAN Specification 2.0 Part B
 *        逐位构造 SOF 到 CRC 的位串（CRC-15 多项式 x^15 + x^14 + x^10 + x^8 + x^7 + x^4 + x^3 + 1，初值 0），按“连续 5 个同值插 1 个反值”数出填充位，
 *        再加 CRC 界定符、ACK 槽与界定符、7 位 EOF；发送成功与接收装入都在 EOF 结束时（7.3 节“immediately after receiving the EOF field”），之后 3 位间歇（2.6 节）总线才空闲。
 *        总线一侧是理想总线：场景注入的帧（frame 动作）与固件发出的帧共用一条时间线，同时就绪时按仲裁位逐位比较（显性 0 胜）；固件发出的帧总有一个场景节点应答（ACK 显性），
 *        所以正常模式下不出现应答错误。注入帧可带 bitrate：与配置的位速率相差超过 1.7%（5.6 节节点间振荡器容差上限）时收不到，计 unmodeled。
 *        振荡器频率 oscillatorHz 必填：手册不规定（表 13-2 只给 1..40 MHz 的范围，表 8-2 列 4/8/20 MHz 晶振的电容选择），由模块上的晶振决定（常见模块 8 MHz 或 16 MHz）。
 *        取舍（手册没写、写在这里的模型选择）：上电/复位后 OST（128 TOSC）内的 SPI 操作手册要求“不应尝试”，这里照常执行但计 unmodeled；
 *        RXM = 11 或只听模式（滤波器关闭）收到的报文，FILHIT 记编号最小的命中滤波器、没有命中记 0（手册没定义此时的 FILHIT）；
 *        扩展帧装入时 SIDL 的 SRR 位记收到的 SRR（隐性 1），标准帧 DLC 的 RTR 位、RB1/RB0 与扩展帧的 RB1/RB0 记 0，标准帧的 EID8/EID0 与 DLC 之外的数据字节记 0（手册说整缓冲被 MAB 覆盖、内容视为已改）。
 *        计 unmodeled 并发事件（HOST_CONTRACT §9.1）：表 12-1 之外的指令码、表 11-1 之外的地址（80h 及以上）、读复位值为 x 且尚未写过的寄存器（滤波器、TX/RX 缓冲）、
 *        TXREQ = 1 时写发送缓冲（3.1 节注：必须先清 TXREQ）、RXM = 01/10（本版手册标为保留）、无效 REQOP、位时序无效时收发、SPI 模式不是 0,0/1,1、OST 与 RESET 脚为低时的 SPI、
 *        标准帧数据字节过滤时报文不足 2 个数据字节（掩码要比的字节不存在）、环回模式下的总线注入、注入帧与固件帧的仲裁场完全相同（总线冲突）、位速率不符的注入帧。
 *        不建模：错误帧、错误计数器的增减、错误被动与离线（TEC/REC/EFLG 的错误位保持 0，理想总线上不出现错误）、CLKOUT/SOF 脚、唤醒低通滤波器 WAKFIL、三次采样 SAM 的效果（只读回）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { SET_ENVELOPE, int, num, observe } from '../define.mjs';

const REG = {
  BFPCTRL: 0x0c, TXRTSCTRL: 0x0d, CANSTAT: 0x0e, CANCTRL: 0x0f, TEC: 0x1c, REC: 0x1d,
  CNF3: 0x28, CNF2: 0x29, CNF1: 0x2a, CANINTE: 0x2b, CANINTF: 0x2c, EFLG: 0x2d,
  TXB: [0x30, 0x40, 0x50], RXB: [0x60, 0x70],
  RXF: [0x00, 0x04, 0x08, 0x10, 0x14, 0x18], RXM: [0x20, 0x24],
};
const INSTR = { RESET: 0xc0, READ: 0x03, WRITE: 0x02, READ_STATUS: 0xa0, RX_STATUS: 0xb0, BIT_MODIFY: 0x05 };
export const MCP2515 = { reg: REG, instr: INSTR };

const MODES = ['normal', 'sleep', 'loopback', 'listen-only', 'config'];
const MODE = Object.fromEntries(MODES.map((m, i) => [m, i]));
/* CANINTF 位 */
const F = { RX0: 0x01, RX1: 0x02, TX0: 0x04, TX1: 0x08, TX2: 0x10, ERR: 0x20, WAK: 0x40, MERR: 0x80 };
const TXIF = [F.TX0, F.TX1, F.TX2];
const RXIF = [F.RX0, F.RX1];
/* TXBnCTRL 位 */
const ABTF = 0x40; const MLOA = 0x20; const TXERR = 0x10; const TXREQ = 0x08;
const ABAT = 0x10; const OSM = 0x08;
const OST_CYCLES = 128;
/* 5.6 节：节点间振荡器偏差上限 1.7% */
const RATE_TOLERANCE = 0.017;
const IPT_TQ = 2;
/* 表 7-1 优先级：ICOD 码 → CANINTF 位 */
const ICOD = [[1, F.ERR], [2, F.WAK], [3, F.TX0], [4, F.TX1], [5, F.TX2], [6, F.RX0], [7, F.RX1]];

/* 表 11-1 静态地址属性位图（零 Set/findIndex 热路径查找） */
const FLAG_CONFIG_ONLY = 1;
const FLAG_FILTER_MASK = 2;
const FLAG_BIT_MOD = 4;
const ADDR_FLAGS = new Uint8Array(128);
for (const a of [REG.BFPCTRL, REG.TXRTSCTRL, REG.CANCTRL, REG.CNF3, REG.CNF2, REG.CNF1, REG.CANINTE, REG.CANINTF, REG.EFLG, ...REG.TXB, ...REG.RXB]) {
  ADDR_FLAGS[a] |= FLAG_BIT_MOD;
}

/* 各地址可写位（寄存器图的 R/W 位）；CANSTAT/CANCTRL 在 xEh/xFh 别名，单独处理 */
const WRITABLE = new Uint8Array(128);
const TX_BUF_DATA = new Int8Array(128).fill(-1);
for (const a of [REG.CNF1, REG.CNF2, REG.CNF3, REG.TXRTSCTRL]) ADDR_FLAGS[a] |= FLAG_CONFIG_ONLY;
for (const base of REG.RXF) {
  WRITABLE.set([0xff, 0xeb, 0xff, 0xff], base);
  for (let i = 0; i < 4; i++) ADDR_FLAGS[base + i] |= FLAG_CONFIG_ONLY | FLAG_FILTER_MASK;
}
for (const base of REG.RXM) {
  WRITABLE.set([0xff, 0xe3, 0xff, 0xff], base);
  for (let i = 0; i < 4; i++) ADDR_FLAGS[base + i] |= FLAG_CONFIG_ONLY | FLAG_FILTER_MASK;
}
WRITABLE[REG.BFPCTRL] = 0x3f; WRITABLE[REG.TXRTSCTRL] = 0x07;
WRITABLE[REG.CNF3] = 0xc7; WRITABLE[REG.CNF2] = 0xff; WRITABLE[REG.CNF1] = 0xff;
WRITABLE[REG.CANINTE] = 0xff; WRITABLE[REG.CANINTF] = 0xff; WRITABLE[REG.EFLG] = 0xc0;
for (let n = 0; n < REG.TXB.length; n++) {
  const base = REG.TXB[n];
  WRITABLE[base] = TXREQ | 0x03;
  WRITABLE.set([0xff, 0xeb, 0xff, 0xff, 0x4f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], base + 1);
  for (let i = 1; i <= 13; i++) TX_BUF_DATA[base + i] = n;
}
WRITABLE[REG.RXB[0]] = 0x64; WRITABLE[REG.RXB[1]] = 0x60;

/* 复位值为 x 的寄存器：滤波器、发送缓冲与接收缓冲的 ID/DLC/数据 */
const UNKNOWN_RESET_MASK = new Uint8Array(128);
let UNKNOWN_RESET_COUNT = 0;
for (const b of REG.RXF) {
  for (let i = 0; i < 4; i++) { UNKNOWN_RESET_MASK[b + i] = 1; UNKNOWN_RESET_COUNT++; }
}
for (const b of [...REG.TXB, ...REG.RXB]) {
  for (let i = 1; i <= 13; i++) { UNKNOWN_RESET_MASK[b + i] = 1; UNKNOWN_RESET_COUNT++; }
}

/* ---------------- CAN 2.0B 帧位串（Bosch CAN Specification 2.0 Part B） ---------------- */
const CAN_RAW = new Uint8Array(128);
function writeBits(out, pos, value, n) {
  for (let i = n - 1; i >= 0; i--) out[pos++] = (value >>> i) & 1;
  return pos;
}
function crc15(bits, len) {
  let crc = 0;
  for (let i = 0; i < len; i++) {
    const next = bits[i] ^ ((crc >> 14) & 1);
    crc = (crc << 1) & 0x7fff;
    if (next) crc ^= 0x4599;
  }
  return crc;
}

function encodeFrameBits(frame, needArb) {
  const raw = CAN_RAW;
  let pos = 0;
  raw[pos++] = 0;
  if (frame.ext) {
    pos = writeBits(raw, pos, frame.id >>> 18, 11);
    raw[pos++] = 1; raw[pos++] = 1;
    pos = writeBits(raw, pos, frame.id & 0x3ffff, 18);
    raw[pos++] = frame.rtr ? 1 : 0; raw[pos++] = 0; raw[pos++] = 0;
  } else {
    pos = writeBits(raw, pos, frame.id, 11);
    raw[pos++] = frame.rtr ? 1 : 0; raw[pos++] = 0; raw[pos++] = 0;
  }
  let arbitration = null;
  if (needArb) {
    const arbLen = frame.ext ? 32 : 13;
    arbitration = new Array(arbLen);
    for (let i = 0; i < arbLen; i++) arbitration[i] = raw[i + 1];
  }
  pos = writeBits(raw, pos, frame.dlc, 4);
  if (!frame.rtr) {
    const data = frame.data;
    for (let i = 0; i < data.length; i++) pos = writeBits(raw, pos, data[i], 8);
  }
  pos = writeBits(raw, pos, crc15(raw, pos), 15);
  let stuffBits = 0; let run = 0; let last = -1;
  for (let i = 0; i < pos; i++) {
    const bit = raw[i];
    if (bit === last) run++; else { run = 1; last = bit; }
    if (run === 5) { stuffBits++; last = 1 - bit; run = 1; }
  }
  /* + CRC 界定符 1、ACK 槽 1、ACK 界定符 1、EOF 7 */
  return { bits: pos + stuffBits + 10, arbitration, stuffBits };
}

/** 帧 {id, ext, rtr, dlc, data} → {bits: SOF 到 EOF 的总位数（含填充位）, arbitration: 仲裁比较用的未填充位（SOF 之后、到 IDE/RTR）, stuffBits}。 */
export function canFrameBits(frame) {
  return encodeFrameBits(frame, true);
}

function makeRing(cap) {
  const buf = new Array(cap);
  let head = 0; let len = 0;
  return {
    push(item) {
      if (len < cap) buf[(head + len++) % cap] = item;
      else { buf[head] = item; head = (head + 1) % cap; }
    },
    last() { return len > 0 ? buf[(head + len - 1) % cap] : null; },
    slice() {
      const out = new Array(len);
      for (let i = 0; i < len; i++) out[i] = buf[(head + i) % cap];
      return out;
    },
  };
}

/* 仲裁：逐位比较，先出现显性（0）的一方胜；返回 <0 a 胜，>0 b 胜，0 仲裁场完全相同 */
function arbitrate(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

const HEX_TABLE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const hex = (bytes) => {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += HEX_TABLE[bytes[i] & 0xff];
  return out;
};

/* ---------------- frame 动作参数 ---------------- */
const FRAME_KEYS = new Set(['id', 'ext', 'rtr', 'dlc', 'data', 'bitrate']);
function frameBytes(data) {
  if (data === undefined) return [];
  if (typeof data === 'string') {
    const digits = data.replace(/\s+/g, '');
    return /^([0-9a-fA-F]{2})*$/.test(digits) ? Array.from(Buffer.from(digits, 'hex')) : null;
  }
  return Array.isArray(data) && data.every((b) => Number.isInteger(b) && b >= 0 && b <= 255) ? data.slice() : null;
}

/** frame 动作的参数问题（null = 合法）：id 按 ext 限 11/29 位，data 为十六进制串或 0..255 数组且不超过 8 字节，远程帧不带数据，dlc 0..15，bitrate 为正数。 */
export function canFrameProblem(args) {
  for (const key of Object.keys(args)) if (!FRAME_KEYS.has(key) && !SET_ENVELOPE.has(key)) return `unknown frame field "${key}" (fields: ${[...FRAME_KEYS].join(', ')})`;
  const ext = args.ext ?? false; const rtr = args.rtr ?? false;
  if (typeof ext !== 'boolean' || typeof rtr !== 'boolean') return 'ext and rtr must be booleans';
  const top = ext ? 0x1fffffff : 0x7ff;
  if (!Number.isInteger(args.id) || args.id < 0 || args.id > top) return `id must be an integer 0..0x${top.toString(16)} for ${ext ? 'an extended' : 'a standard'} frame`;
  const data = frameBytes(args.data);
  if (data === null) return 'data must be a hex string of whole bytes or an array of integers 0..255';
  if (data.length > 8) return 'data carries at most 8 bytes';
  if (rtr && data.length) return 'a remote frame (rtr) carries no data';
  if (args.dlc !== undefined && (!Number.isInteger(args.dlc) || args.dlc < 0 || args.dlc > 15)) return 'dlc must be an integer 0..15';
  if (args.dlc !== undefined && !rtr && Math.min(args.dlc, 8) !== data.length) return `dlc ${args.dlc} needs ${Math.min(args.dlc, 8)} data bytes, got ${data.length}`;
  if (args.bitrate !== undefined && !(typeof args.bitrate === 'number' && args.bitrate > 0 && Number.isFinite(args.bitrate))) return 'bitrate must be a positive number (bit/s)';
  return null;
}

const toFrame = (args) => {
  const data = frameBytes(args.data);
  return { id: args.id, ext: args.ext ?? false, rtr: args.rtr ?? false, dlc: args.dlc ?? data.length, data, bitrate: args.bitrate ?? null };
};
const frameView = (f) => ({ id: f.id, ext: f.ext, rtr: f.rtr, dlc: f.dlc, data: hex(f.data) });

/* ---------------- 设备 ---------------- */
export const mcp2515 = {
  type: 'mcp2515', chips: ['MCP2515'], needs: ['spi'],
  pins: ['mosi', 'sck', 'cs'], optionalPins: ['miso', 'int', 'rx0bf', 'rx1bf', 'tx0rts', 'tx1rts', 'tx2rts', 'reset'],
  params: {
    oscillatorHz: { ...num(1e6, 40e6), unit: 'Hz', hint: 'number 1e6..40e6 Hz: the crystal or clock on OSC1 (datasheet Table 13-2 range; no default, common modules carry 8 MHz or 16 MHz)' },
    keep: int(1, 4096, 64),
  },
  actions: ['frame'],
  validate: { frame: (args) => canFrameProblem(args) },
  observations: observe({
    string: 'mode requestedMode',
    number: 'bitrate samplePointPct sentCount receivedCount dropped overflows queued tec rec eflg canintf caninte ignored unmodeled',
    boolean: 'intAsserted oneShot abortAll',
    object: 'bitTiming lastSent lastReceived',
    array: 'sent received txBuffers rxBuffers filters masks',
  }, { bitrate: 'bit/s', samplePointPct: '%' }),
  create(io) {
    const { oscillatorHz, keep } = io.params;
    const tosc = 1e6 / oscillatorHz;
    const image = new Uint8Array(128);
    const unknownMask = new Uint8Array(128);
    let unknownCount = 0;
    const clearUnknown = (a) => { if (unknownMask[a]) { unknownMask[a] = 0; unknownCount--; } };
    const hasInt = io.has('int');
    const hasRx0bf = io.has('rx0bf');
    const hasRx1bf = io.has('rx1bf');
    const hasTxRts = [io.has('tx0rts'), io.has('tx1rts'), io.has('tx2rts')];
    const hasReset = io.has('reset');
    let canctrl = 0x87; let opmod = MODE.config;
    let readyAt = 0; let inReset = false; let badTiming = false; let waking = null; let deferred = false;
    let current = null; let busFreeAt = 0; let busWait = null;
    let injected = []; let injectedHead = 0;
    const sent = makeRing(keep); const received = makeRing(keep); let sentCount = 0; let receivedCount = 0; let dropped = 0; let overflows = 0; let ignored = 0; let unmodeled = 0;
    const rxInfo = [null, null];
    /* 每个 SPI 事务的状态（标量存储，避免每次 CS 翻转分配对象） */
    let txnActive = false; let txnPhase = 'cmd'; let txnChecked = false;
    let txnPointer = 0; let txnNext = 'done'; let txnMask = 0xff; let txnRxBuffer = -1;
    let cachedTiming = null;

    const report = (reason, detail = {}) => { unmodeled++; io.emit('unmodeled', { reason, ...detail }); };

    /* ---- 位时序（第 5 节） ---- */
    function bitTiming() {
      if (cachedTiming) return cachedTiming;
      const cnf1 = image[REG.CNF1]; const cnf2 = image[REG.CNF2]; const cnf3 = image[REG.CNF3];
      const brp = cnf1 & 0x3f; const sjw = (cnf1 >> 6) + 1;
      const prop = (cnf2 & 7) + 1; const ps1 = ((cnf2 >> 3) & 7) + 1;
      const btlmode = (cnf2 & 0x80) !== 0;
      const ps2 = btlmode ? (cnf3 & 7) + 1 : Math.max(ps1, IPT_TQ);
      const tq = 1 + prop + ps1 + ps2;
      const tqUs = 2 * (brp + 1) * tosc;
      const problems = [];
      if (prop + ps1 < ps2) problems.push('PropSeg + PS1 < PS2');
      if (ps2 <= sjw) problems.push('PS2 <= SJW');
      if (ps2 < IPT_TQ) problems.push('PS2 < 2 TQ');
      cachedTiming = {
        brp, tqNs: tqUs * 1000, sjw, propSeg: prop, ps1, ps2, btlmode, sam: (cnf2 & 0x40) !== 0, tqPerBit: tq,
        bitUs: tq * tqUs, bitrate: 1e6 / (tq * tqUs), samplePointPct: ((1 + prop + ps1) / tq) * 100, valid: problems.length === 0, problems,
      };
      return cachedTiming;
    }

    /* ---- 引脚 ---- */
    const pending = () => image[REG.CANINTF] & image[REG.CANINTE];
    function updatePins() {
      if (hasInt) io.drive('int', pending() ? 0 : 1);
      if (hasRx0bf) {
        const bf = image[REG.BFPCTRL];
        if (!(bf & 0x04)) io.drive('rx0bf', null);
        else if (bf & 0x01) io.drive('rx0bf', image[REG.CANINTF] & F.RX0 ? 0 : 1);
        else io.drive('rx0bf', bf & 0x10 ? 1 : 0);
      }
      if (hasRx1bf) {
        const bf = image[REG.BFPCTRL];
        if (!(bf & 0x08)) io.drive('rx1bf', null);
        else if (bf & 0x02) io.drive('rx1bf', image[REG.CANINTF] & F.RX1 ? 0 : 1);
        else io.drive('rx1bf', bf & 0x20 ? 1 : 0);
      }
    }
    const setFlags = (bits) => { image[REG.CANINTF] |= bits; updatePins(); };

    /* ---- 复位（第 9 节）：RESET 指令与 RESET 脚等效，回配置模式，OST 后才可操作 ---- */
    function reset() {
      busWait?.(); busWait = null; current?.cancel(); current = null; waking?.cancel(); waking = null;
      image.fill(0);
      cachedTiming = null;
      unknownMask.set(UNKNOWN_RESET_MASK);
      unknownCount = UNKNOWN_RESET_COUNT;
      canctrl = 0x87; opmod = MODE.config; deferred = false;
      injected.length = 0; injectedHead = 0; rxInfo[0] = null; rxInfo[1] = null;
      busFreeAt = io.nowUs();
      readyAt = io.nowUs() + OST_CYCLES * tosc;
      updatePins();
    }

    /* ---- 模式（第 10 节） ---- */
    const busy = () => (current?.kind === 'tx') || Boolean((image[0x30] | image[0x40] | image[0x50]) & TXREQ);
    const transmitting = () => opmod === MODE.normal || opmod === MODE.loopback;
    function applyMode() {
      const req = canctrl >> 5;
      if (req === opmod || opmod === MODE.sleep) { deferred = false; return; }
      if (transmitting() && busy()) { deferred = true; return; }
      deferred = false;
      opmod = req;
      if (opmod === MODE.config) { image[REG.TEC] = 0; image[REG.REC] = 0; }
      io.mark?.();
      kick();
    }
    /* 唤醒（10.2.1 节）：总线活动或 MCU 置 WAKIF，都要 WAKIE = 1；总线活动同时置 WAKIF */
    function requestWake(fromBus) {
      if (opmod !== MODE.sleep || waking || !(image[REG.CANINTE] & F.WAK)) return;
      if (fromBus) setFlags(F.WAK);
      const at = io.nowUs() + OST_CYCLES * tosc;
      const cancel = io.at(at, () => { waking = null; opmod = MODE['listen-only']; kick(); });
      waking = { cancel };
    }

    /* ---- 发送（第 3 节） ---- */
    function txFrame(n) {
      const b = REG.TXB[n];
      const sidl = image[b + 2]; const ext = (sidl & 0x08) !== 0;
      const dlcReg = image[b + 5]; const rtr = (dlcReg & 0x40) !== 0; const dlc = dlcReg & 0x0f;
      const count = rtr ? 0 : dlc < 8 ? dlc : 8;
      if (unknownCount > 0) {
        let missing = unknownMask[b + 1] || unknownMask[b + 2] || unknownMask[b + 5]
          || (ext && (unknownMask[b + 3] || unknownMask[b + 4]));
        if (!missing) {
          for (let i = 0; i < count; i++) {
            if (unknownMask[b + 6 + i]) { missing = true; break; }
          }
        }
        if (missing) report('transmit buffer holds registers never written since reset (x values)', { buffer: n });
      }
      const sid = (image[b + 1] << 3) | (sidl >> 5);
      const id = ext ? sid * 2 ** 18 + (sidl & 3) * 65536 + image[b + 3] * 256 + image[b + 4] : sid;
      const data = new Array(count);
      for (let i = 0; i < count; i++) data[i] = image[b + 6 + i];
      return { id, ext, rtr, dlc, data, bitrate: null };
    }
    /* 优先级最高的待发缓冲：TXP 大者优先，同级缓冲号大的优先（3.2 节） */
    function nextTx() {
      let best = null;
      for (let n = 2; n >= 0; n--) {
        const ctrl = image[REG.TXB[n]];
        if (!(ctrl & TXREQ) || current?.buffer === n) continue;
        if (best === null || (ctrl & 3) > (image[REG.TXB[best]] & 3)) best = n;
      }
      return best;
    }
    function requestTx(n) {
      const b = REG.TXB[n];
      image[b] = (image[b] & ~(ABTF | MLOA | TXERR)) | TXREQ;
      if (canctrl & ABAT) { image[b] = (image[b] & ~TXREQ) | ABTF; return; }
      kick();
    }
    function abortPending() {
      for (let n = 0; n < 3; n++) {
        const b = REG.TXB[n];
        if ((image[b] & TXREQ) && current?.buffer !== n) image[b] = (image[b] & ~TXREQ) | ABTF;
      }
      if (deferred) applyMode();
    }

    /* ---- 总线时间线 ---- */
    function kick() {
      if (current) return;
      const now = io.nowUs();
      if (now < busFreeAt) {
        if (!busWait) busWait = io.at(busFreeAt, () => { busWait = null; kick(); });
        return;
      }
      const timing = bitTiming();
      const own = transmitting() ? nextTx() : null;
      if (own !== null && !timing.valid) {
        if (!badTiming) { badTiming = true; report('bit timing violates the datasheet section 5.5 rules; nothing is transmitted', { problems: timing.problems }); }
        return;
      }
      const ext = injectedHead < injected.length ? injected[injectedHead] : null;
      if (own === null && !ext) return;
      let frame; let kind; let buffer = null;
      if (own !== null) {
        const mine = txFrame(own);
        const order = ext && opmod === MODE.normal ? arbitrate(canFrameBits(mine).arbitration, canFrameBits(ext).arbitration) : -1;
        if (order === 0) report('injected frame and firmware frame carry identical arbitration fields (bus collision)', { id: mine.id });
        if (order > 0) {
          const b = REG.TXB[own];
          image[b] |= MLOA;
          if (canctrl & OSM) image[b] = (image[b] & ~TXREQ) | ABTF;
        } else { frame = mine; kind = 'tx'; buffer = own; }
      }
      if (!frame) {
        frame = injected[injectedHead];
        injected[injectedHead++] = undefined;
        if (injectedHead === injected.length) { injected.length = 0; injectedHead = 0; }
        else if (injectedHead >= 64 && injectedHead * 2 >= injected.length) { injected = injected.slice(injectedHead); injectedHead = 0; }
        kind = 'rx';
      }
      const bitUs = kind === 'rx' && frame.bitrate ? 1e6 / frame.bitrate : timing.bitUs;
      const { bits } = encodeFrameBits(frame, false);
      const endUs = now + bits * bitUs;
      const sleeping = opmod === MODE.sleep;
      if (kind === 'rx' && sleeping) requestWake(true);
      const cancel = io.at(endUs, () => finish());
      current = { kind, frame, buffer, endUs, bitUs, startUs: now, sleeping, cancel };
    }
    function finish() {
      const done = current; current = null;
      busFreeAt = done.endUs + 3 * done.bitUs;
      if (done.kind === 'tx') {
        const b = REG.TXB[done.buffer];
        image[b] &= ~TXREQ;
        sentCount++;
        const view = { ...frameView(done.frame), buffer: done.buffer, at: done.endUs / 1000 };
        sent.push(view);
        io.emit('can', { direction: 'tx', ...view, loopback: opmod === MODE.loopback });
        setFlags(TXIF[done.buffer]);
        if (opmod === MODE.loopback) receive(done.frame);
      } else deliver(done);
      if (deferred) applyMode();
      io.mark?.();
      kick();
    }
    function deliver(done) {
      const f = done.frame;
      const why = (() => {
        if (done.sleeping || opmod === MODE.sleep || waking) return 'asleep';
        if (opmod === MODE.config) return 'config mode';
        if (opmod === MODE.loopback) { report('bus frame injected in loopback mode (the datasheet does not say whether RXCAN is listened to)', { id: f.id }); return 'loopback'; }
        const timing = bitTiming();
        if (!timing.valid) { report('bit timing violates the datasheet section 5.5 rules; the frame is not received', { problems: timing.problems }); return 'bit timing'; }
        if (f.bitrate && Math.abs(f.bitrate - timing.bitrate) > RATE_TOLERANCE * timing.bitrate) {
          report('injected frame at a different bit rate than CNF1..3 select', { id: f.id, bitrate: f.bitrate, configured: timing.bitrate });
          return 'bit rate';
        }
        return null;
      })();
      if (why) { dropped++; io.emit('can', { direction: 'rx', ...frameView(f), accepted: false, reason: why }); return; }
      receive(f);
    }

    /* ---- 接收（第 4 节、图 4-3） ---- */
    const word = (base) => ({ sid: (image[base] << 3) | (image[base + 1] >> 5), eid: (image[base + 1] & 3) * 65536 + image[base + 2] * 256 + image[base + 3], exide: (image[base + 1] & 0x08) !== 0 });
    function matches(f, filter, mask) {
      if (filter.exide !== f.ext) return false;
      if (f.ext) {
        const fid = (filter.sid << 18) | filter.eid;
        const mid = (mask.sid << 18) | mask.eid;
        return (((f.id ^ fid) & mid) >>> 0) === 0;
      }
      if (((f.id ^ filter.sid) & mask.sid) !== 0) return false;
      const dataMask = mask.eid & 0xffff;
      if (!dataMask) return true;
      const bytes = f.rtr ? [] : f.data;
      if (bytes.length < 2 && (dataMask & (bytes.length ? 0x00ff : 0xffff))) report('standard-frame data filtering needs data bytes 0 and 1 the frame does not carry', { id: f.id });
      const data = ((bytes[0] ?? 0) << 8) | (bytes[1] ?? 0);
      return ((data ^ filter.eid) & dataMask) === 0;
    }
    const FILTERS = [[0, 1], [2, 3, 4, 5]];
    /* 缓冲 n 的判定：命中的滤波器号；滤波器关闭（RXM = 11 或只听模式）时总接收，没有命中记 0（文件头的取舍）；不接收为 null */
    function accepts(f, n, listenOnly) {
      const mask = word(REG.RXM[n]);
      const list = FILTERS[n];
      for (let i = 0; i < list.length; i++) {
        const k = list[i];
        if (matches(f, word(REG.RXF[k]), mask)) return k;
      }
      return listenOnly || ((image[REG.RXB[n]] >> 5) & 3) === 3 ? 0 : null;
    }
    function receive(f) {
      const listenOnly = opmod === MODE['listen-only'];
      const b0 = accepts(f, 0, listenOnly);
      if (b0 !== null) {
        if (!(image[REG.CANINTF] & F.RX0)) load(0, f, b0, false);
        else if (!(image[REG.RXB[0]] & 0x04)) overflow(0, f);
        else if (!(image[REG.CANINTF] & F.RX1)) load(1, f, b0, true);
        else overflow(1, f);
        return;
      }
      const b1 = accepts(f, 1, listenOnly);
      if (b1 === null) { dropped++; io.emit('can', { direction: 'rx', ...frameView(f), accepted: false, reason: 'filters' }); return; }
      if (!(image[REG.CANINTF] & F.RX1)) load(1, f, b1, false); else overflow(1, f);
    }
    function overflow(n, f) {
      overflows++; dropped++;
      image[REG.EFLG] |= n ? 0x80 : 0x40;
      io.emit('can', { direction: 'rx', ...frameView(f), accepted: false, reason: `RX${n}OVR` });
      setFlags(F.ERR);
    }
    function load(n, f, filter, rolled) {
      const b = REG.RXB[n];
      const sid = f.ext ? (f.id >>> 18) : f.id;
      const eid = f.ext ? (f.id & 0x3ffff) : 0;
      const srr = f.ext ? 1 : (f.rtr ? 1 : 0);
      image[b + 1] = sid >> 3;
      image[b + 2] = ((sid & 7) << 5) | (srr << 4) | (f.ext ? 0x08 : 0) | (eid >> 16);
      image[b + 3] = (eid >> 8) & 0xff; image[b + 4] = eid & 0xff;
      image[b + 5] = ((f.ext && f.rtr) ? 0x40 : 0) | (f.dlc & 0x0f);
      for (let i = 0; i < 8; i++) image[b + 6 + i] = f.rtr ? 0 : (f.data[i] ?? 0);
      if (unknownCount > 0) for (let i = 1; i <= 13; i++) clearUnknown(b + i);
      if (n === 0) image[b] = (image[b] & 0x64) | (f.rtr ? 0x08 : 0) | (filter & 1);
      else {
        image[b] = (image[b] & 0x60) | (f.rtr ? 0x08 : 0) | (filter & 7);
        if (rolled) image[REG.RXB[0]] = (image[REG.RXB[0]] & ~1) | (filter & 1);
      }
      rxInfo[n] = { filter, rolled };
      receivedCount++;
      const view = { ...frameView(f), buffer: n, filter, rolledOver: rolled, at: io.nowUs() / 1000 };
      received.push(view);
      io.emit('can', { direction: 'rx', ...view, accepted: true });
      setFlags(RXIF[n]);
    }

    /* ---- 寄存器读写 ---- */
    const RTS_PINS = ['tx0rts', 'tx1rts', 'tx2rts'];
    function rtsLevel(n) {
      if (!hasTxRts[n]) return 1;
      return io.level(RTS_PINS[n]) === 0 ? 0 : 1;
    }
    function read(addr) {
      if (addr >= 0x80) { report('read outside the Table 11-1 register map', { register: addr }); return undefined; }
      const lo = addr & 0x0f;
      if (lo === 0x0e) {
        const p = pending();
        const code = (p & F.ERR) ? 1 : (p & F.WAK) ? 2 : (p & F.TX0) ? 3 : (p & F.TX1) ? 4 : (p & F.TX2) ? 5 : (p & F.RX0) ? 6 : (p & F.RX1) ? 7 : 0;
        return (opmod << 5) | (code << 1);
      }
      if (lo === 0x0f) return canctrl;
      if ((ADDR_FLAGS[addr] & FLAG_FILTER_MASK) && opmod !== MODE.config) return 0;
      if (unknownMask[addr]) report('read of a register whose reset value is unknown (x) and that was not written since', { register: addr });
      if (addr === REG.TXRTSCTRL) {
        const m = image[addr] & 7;
        let v = m;
        for (let n = 0; n < 3; n++) if (!(m & (1 << n)) && rtsLevel(n)) v |= 0x08 << n;
        return v;
      }
      if (addr === REG.BFPCTRL) {
        let v = image[addr];
        for (let n = 0; n < 2; n++) if ((v & (0x04 << n)) && (v & (0x01 << n))) v &= ~(0x10 << n);
        return v;
      }
      if (addr === 0x60) return (image[0x60] & ~0x02) | (image[0x60] & 0x04 ? 0x02 : 0);
      return image[addr];
    }
    function write(addr, value, bitMask = 0xff) {
      if (addr >= 0x80) { report('write outside the Table 11-1 register map', { register: addr }); return; }
      const lo = addr & 0x0f;
      if (lo === 0x0e) return;
      if (lo === 0x0f) {
        const before = canctrl;
        canctrl = (canctrl & ~bitMask) | (value & bitMask);
        const req = canctrl >> 5;
        if (req > MODE.config) report('REQOP value 101..111 is invalid (Register 10-1)', { reqop: req });
        else if ((before ^ canctrl) & 0xe0 || req !== opmod) applyMode();
        if (canctrl & ABAT && !(before & ABAT)) abortPending();
        if (!(canctrl & ABAT) && before & ABAT) kick();
        io.mark?.();
        return;
      }
      if ((ADDR_FLAGS[addr] & FLAG_CONFIG_ONLY) && opmod !== MODE.config) { ignored++; return; }
      const txBuffer = TX_BUF_DATA[addr];
      if (txBuffer >= 0 && (image[REG.TXB[txBuffer]] & TXREQ)) report('transmit buffer written while TXREQ = 1 (section 3.1 note)', { register: addr, buffer: txBuffer });
      const m = WRITABLE[addr] & bitMask;
      const old = image[addr];
      const next = (old & ~m) | (value & m);
      clearUnknown(addr);
      const tx = addr === 0x30 ? 0 : addr === 0x40 ? 1 : addr === 0x50 ? 2 : -1;
      if (tx >= 0) {
        image[addr] = next & ~TXREQ | (old & TXREQ);
        if ((next & TXREQ) && !(old & TXREQ)) requestTx(tx);
        else if (!(next & TXREQ) && (old & TXREQ)) { image[addr] &= ~TXREQ; if (deferred) applyMode(); }
        return;
      }
      image[addr] = next;
      if (addr === REG.CNF1 || addr === REG.CNF2 || addr === REG.CNF3) { badTiming = false; cachedTiming = null; }
      if ((addr === 0x60 || addr === 0x70) && (m & 0x60)) {
        const rxm = (next >> 5) & 3;
        if (rxm === 1 || rxm === 2) report('RXM = 01/10 is reserved in this datasheet revision (Registers 4-1, 4-2); the filters are applied as for 00', { register: addr, rxm });
      }
      if (addr === REG.CANINTF && (next & F.WAK) && !(old & F.WAK)) requestWake();
      if (addr === REG.CANINTF || addr === REG.CANINTE || addr === REG.BFPCTRL) updatePins();
    }
    const readStatus = () => {
      const f = image[REG.CANINTF];
      return (f & 3)
        | ((image[0x30] & TXREQ) ? 0x04 : 0) | ((f & F.TX0) ? 0x08 : 0)
        | ((image[0x40] & TXREQ) ? 0x10 : 0) | ((f & F.TX1) ? 0x20 : 0)
        | ((image[0x50] & TXREQ) ? 0x40 : 0) | ((f & F.TX2) ? 0x80 : 0);
    };
    const rxStatus = () => {
      const f = image[REG.CANINTF];
      const which = ((f & F.RX1) ? 0x80 : 0) | ((f & F.RX0) ? 0x40 : 0);
      const n = f & F.RX0 ? 0 : f & F.RX1 ? 1 : null;
      if (n === null) return 0;
      const b = REG.RXB[n];
      const type = (image[b + 2] & 0x08 ? 0x10 : 0) | (image[b] & 0x08 ? 0x08 : 0);
      const info = rxInfo[n];
      const code = n === 1 && info?.rolled ? 6 + (info.filter & 1) : (info?.filter ?? 0);
      return which | type | code;
    };

    /* ---- SPI（第 12 节） ---- */
    io.spi({
      select(on) {
        if (on) { txnActive = true; txnPhase = 'cmd'; txnChecked = false; txnRxBuffer = -1; return; }
        if (txnActive && txnRxBuffer >= 0) { image[REG.CANINTF] &= ~RXIF[txnRxBuffer]; updatePins(); }
        txnActive = false; txnRxBuffer = -1;
        io.mark?.();
      },
      byte(b, mode) {
        if (!txnActive) { txnActive = true; txnPhase = 'cmd'; txnChecked = false; txnRxBuffer = -1; }
        if (!txnChecked) {
          txnChecked = true;
          if (mode !== null && mode !== undefined && mode !== 0 && mode !== 3) report('SPI mode is not 0,0 or 1,1 (section 12.1)', { mode });
          if (inReset) report('SPI while the RESET pin is low');
          else if (io.nowUs() < readyAt) report('SPI during the oscillator start-up timer (128 TOSC after reset, section 8.1)');
        }
        if (b === null) return undefined;
        switch (txnPhase) {
          case 'cmd': return command(b);
          case 'addr': txnPointer = b; txnPhase = txnNext; return undefined;
          case 'read': { const v = read(txnPointer); txnPointer = (txnPointer + 1) & 0xff; return v; }
          case 'write': write(txnPointer, b); txnPointer = (txnPointer + 1) & 0xff; return undefined;
          case 'status': return readStatus();
          case 'rxstatus': return rxStatus();
          case 'bmAddr': txnPointer = b; txnPhase = 'bmMask'; return undefined;
          case 'bmMask': txnMask = (txnPointer < 128 && (ADDR_FLAGS[txnPointer] & FLAG_BIT_MOD)) ? b : 0xff; txnPhase = 'bmData'; return undefined;
          case 'bmData': write(txnPointer, b, txnMask); txnPhase = 'done'; return undefined;
          default: return undefined;
        }
      },
    });
    function command(b) {
      txnPhase = 'done';
      if (b === INSTR.RESET) reset();
      else if (b === INSTR.READ) { txnPhase = 'addr'; txnNext = 'read'; }
      else if (b === INSTR.WRITE) { txnPhase = 'addr'; txnNext = 'write'; }
      else if ((b & 0xf9) === 0x90) {
        const n = (b >> 2) & 1; const m = (b >> 1) & 1;
        txnPointer = REG.RXB[n] + (m ? 6 : 1); txnPhase = 'read'; txnRxBuffer = n;
      } else if ((b & 0xf8) === 0x40 && (b & 7) <= 5) {
        txnPointer = REG.TXB[(b >> 1) & 3] + (b & 1 ? 6 : 1); txnPhase = 'write';
      } else if ((b & 0xf8) === 0x80) {
        for (let n = 0; n < 3; n++) if (b & (1 << n)) requestTx(n);
      } else if (b === INSTR.READ_STATUS) txnPhase = 'status';
      else if (b === INSTR.RX_STATUS) txnPhase = 'rxstatus';
      else if (b === INSTR.BIT_MODIFY) txnPhase = 'bmAddr';
      else report('instruction not in Table 12-1', { command: b });
      return undefined;
    }

    for (let n = 0; n < 3; n++) {
      if (hasTxRts[n]) io.onPin(RTS_PINS[n], (level) => { if (level === 0 && (image[REG.TXRTSCTRL] & (1 << n))) requestTx(n); });
    }
    if (hasReset) {
      io.onPin('reset', (level) => {
        if (level === 0) { inReset = true; reset(); } else if (inReset) { inReset = false; reset(); }
      });
    }

    reset();
    if (hasReset && io.level('reset') === 0) inReset = true;

    const filterView = (k) => { const w = word(REG.RXF[k]); return { filter: k, buffer: k < 2 ? 0 : 1, exide: w.exide, sid: w.sid, eid: w.eid }; };
    return {
      state() {
        const t = bitTiming();
        return {
          mode: MODES[opmod], requestedMode: MODES[canctrl >> 5] ?? 'invalid',
          bitTiming: t, bitrate: t.bitrate, samplePointPct: t.samplePointPct,
          oneShot: (canctrl & OSM) !== 0, abortAll: (canctrl & ABAT) !== 0,
          txBuffers: REG.TXB.map((b, n) => ({
            buffer: n, pending: (image[b] & TXREQ) !== 0, transmitting: current?.buffer === n, priority: image[b] & 3,
            aborted: (image[b] & ABTF) !== 0, lostArbitration: (image[b] & MLOA) !== 0,
          })),
          rxBuffers: REG.RXB.map((b, n) => ({ buffer: n, full: (image[REG.CANINTF] & RXIF[n]) !== 0, rxm: (image[b] >> 5) & 3, rollover: n === 0 ? (image[b] & 0x04) !== 0 : null, filter: rxInfo[n]?.filter ?? null })),
          filters: [0, 1, 2, 3, 4, 5].map(filterView),
          masks: [0, 1].map((n) => { const w = word(REG.RXM[n]); return { mask: n, sid: w.sid, eid: w.eid }; }),
          sent: sent.slice(), sentCount, lastSent: sent.last(),
          received: received.slice(), receivedCount, lastReceived: received.last(),
          dropped, overflows, queued: injected.length - injectedHead,
          canintf: image[REG.CANINTF], caninte: image[REG.CANINTE], intAsserted: pending() !== 0,
          eflg: image[REG.EFLG], tec: image[REG.TEC], rec: image[REG.REC],
          ignored, unmodeled,
        };
      },
      power(on) {
        if (on) { inReset = false; reset(); if (hasReset && io.level('reset') === 0) inReset = true; return; }
        busWait?.(); busWait = null; current?.cancel(); current = null; waking?.cancel(); waking = null; injected.length = 0; injectedHead = 0; txnActive = false; txnRxBuffer = -1;
      },
      actions: {
        frame(args) {
          injected.push(toFrame(args));
          kick();
        },
      },
    };
  },
};
