/**
 * [INPUT]: 依赖 ../define 的 flag、oneOf、text、inputs；读卡芯片模型传进来的 io（emit、mark）。
 * [OUTPUT]: 对外提供 ISO/IEC 14443 A 的共用件：PICC（命令字节）、CARDS（卡型的 ATQA/SAK 基值）、UID_PATTERN、CARD_INPUTS（present/uid/card 场景输入）、
 *           RFID_OUTPUTS（两颗芯片 rfid 发布事件带的输出：antenna、cardState、selects、halts，带给宿主的说明）、
 *           crcA、cascadeLevels、uidBytes、bcc、位时间与帧形状（BIT_US、frameShape、fdtUs、answerBits、answerBitCount、rxFrameBits、rxFrameBitCount）、MIFARE（命令码与 ACK/NAK）、classicMemory、authUid、sectorOf、trailerOf，
 *           以及 iso14443aCard（场内一张卡的 14443-3 状态机与 MIFARE Classic 存储、认证、块读写）。
 * [POS]: sim/devices/input 里两颗读卡芯片（mfrc522 的寄存器级 SPI、pn532 的命令级 I2C）共用的射频侧：卡只有一份实现，芯片模型只管自己的主机接口与 PCD 时序。
 *        依据 ISO/IEC 14443-3（6.1 位时间、6.2.1.1 帧延迟、6.3 帧、6.4 状态机、6.5 防冲突与 SELECT、附录 B CRC_A）与 NXP AN10833（表 4/5 的 ATQA/SAK）：
 *        - 位时间 128/fc（9.44 µs）；帧 = 起始位 + 每整字节 9 位（含奇校验）+ 尾部残余位 + 结束位；卡的帧延迟 FDT = (9 × 128 + 84 或 20)/fc（PCD 最后一位为 1 / 0）。
 *        - 卡状态 off / idle / ready / active / halt：场开且卡在场即上电进 IDLE，任一条件消失掉电；REQA 只唤醒 IDLE，WUPA 唤醒 IDLE 与 HALT，回 ATQA（UID 长度位 + 卡型基值）；
 *          READY 按级联级接受防冲突（按已知位回剩余 UID 位与 BCC）与 SELECT（UID + BCC 与 CRC_A 都对才回 SAK + CRC_A，未完的级联 SAK = 0x04）；
 *          READY / ACTIVE 收到不合本状态的帧回到 IDLE（从 HALT 唤醒的回 HALT），所以不 HLTA 的轮询每隔一次才看到卡；ACTIVE 收 HLTA 进 HALT 不应答。
 *        - MIFARE Classic 1K / 4K 的存储、认证与块读写按 NXP MF1S50yyX/V1 Rev. 3.2（MF1S70yyX/V1 Rev. 3.2 的 4K 分区）建模：
 *          存储 16 扇区 × 4 块（4K 另有 8 扇区 × 16 块，8.6）；0 块厂商块只读（UID、4 字节 UID 时第 4 字节 BCC，其余厂商数据手册没给内容，取 0）；
 *          扇区尾块 = 密钥 A（0..5）、访问位（6..8）、用户字节 9、密钥 B（10..15），出厂全部密钥 FF…FF、字节 6..8 = FF 07 80（8.6.3；字节 9 手册没给出厂值，取 0），数据块出厂取 0（手册没给）。
 *          访问位按图 10 解码（C1/C2/C3 与反码，格式不符整个扇区不可逆地锁死，8.7.1），表 7（尾块）/ 表 8（数据块）判定读写；读尾块时密钥 A 读回 0，密钥 B 不可读时也读回 0；
 *          “密钥 B 可读时不能用来认证”：用密钥 B 认证成功后本扇区的一切访问都拒绝（表 8 脚注）。认证（AUTH 60h/61h）、READ 30h（16 字节 + CRC_A）、
 *          WRITE A0h 两步（地址帧 → 4 位 ACK，16 字节 + CRC_A → 4 位 ACK，12.3）按表 9/表 10 应答，ACK = Ah，拒绝回 NAK 4h（无效操作；表 10 没把各种拒绝情形对应到码，统一取 4h）。
 *          认证后的帧在空中是 Crypto1 加密的（8.2.4），读卡芯片（MFRC522 的 MFCrypto1On、PN532 内部）与卡两端都在模型里，固件看不到密文，所以只建模“两端都开着加密”这个事实：
 *          芯片发帧时告诉卡自己的加密开关，两端不一致（如卡已认证而芯片关了 Crypto1 发明文 HLTA）卡不能解出，不应答并计 unmodeled。
 *          认证用的 UID 是 4 字节 NUID 或最后一级级联的 4 字节（10.1.3）；密钥或 UID 不对时卡不回第二步应答（芯片那边超时），卡离开 ACTIVE 回 IDLE / HALT——
 *          失败与 NAK 之后卡处于什么状态 NXP 手册都没写：失败按 14443-3 对不合本状态帧的处理回 IDLE / HALT，NAK 之后保持原认证状态。存储随卡（换 UID 或卡型即换一张出厂卡），掉场不丢。
 *          不建模（卡不应答，交给芯片模型的 onUnmodeled 计数并发事件）：未认证时的 MIFARE 读写、值块命令（C0h/C1h/C2h/B0h）、Ultralight 命令、锁死扇区的认证、越界块号。
 *          场里只有一张卡（多卡防冲突不建模，CollErr 永不出现）。
 *        - 卡型：mifare-classic-1k ATQA 0x0004 / SAK 0x08，mifare-classic-4k 0x0002 / 0x18，mifare-ultralight 0x0004 / 0x00；ATQA 位 7..6 按 UID 4/7/10 字节取 0/1/2。
 *          三种卡的 SAK 位 5 都是 0（不声明 14443-4），所以读卡芯片不会对它们发 RATS。UID 首字节 0x88 是级联标记，不允许（6.5.4）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { flag, oneOf, text, inputs, publishes } from '../define.mjs';

export const FC_MHZ = 13.56;
export const BIT_US = 128 / FC_MHZ;
const FDT_CLOCKS = { one: 9 * 128 + 84, zero: 9 * 128 + 20 };

export const PICC = Object.freeze({ reqa: 0x26, wupa: 0x52, ct: 0x88, sel: Object.freeze([0x93, 0x95, 0x97]), hlta: 0x50 });

function crcA16(bytes, preset = 0x6363, len = bytes.length) {
  let crc = preset;
  for (let i = 0; i < len; i++) {
    let b = (bytes[i] ^ crc) & 0xff;
    b = (b ^ (b << 4)) & 0xff;
    crc = ((crc >> 8) ^ (b << 8) ^ (b << 3) ^ (b >> 4)) & 0xffff;
  }
  return crc;
}

/** ISO/IEC 14443-3 附录 B 的 CRC_A（多项式 x^16 + x^12 + x^5 + 1，LSB 先行）；返回 [低字节, 高字节]，即线上顺序。 */
export function crcA(bytes, preset = 0x6363, len = bytes.length) {
  const crc = crcA16(bytes, preset, len);
  return [crc & 0xff, crc >> 8];
}
const crcOk = (bytes) => {
  const n = bytes.length;
  const crc = crcA16(bytes, 0x6363, n - 2);
  return bytes[n - 2] === (crc & 0xff) && bytes[n - 1] === (crc >> 8);
};

export const CARDS = Object.freeze({
  'mifare-classic-1k': { atqa: 0x04, sak: 0x08 },
  'mifare-classic-4k': { atqa: 0x02, sak: 0x18 },
  'mifare-ultralight': { atqa: 0x04, sak: 0x00 },
});
/* 4、7、10 字节 UID 的十六进制写法；首字节不能是级联标记 0x88（14443-3 6.5.4）。宿主从设备描述的 pattern 拿到同一条规则 */
export const UID_PATTERN = '^(?!88)(?:[0-9A-Fa-f]{8}|[0-9A-Fa-f]{14}|[0-9A-Fa-f]{20})$';
export const uidBytes = (hex) => {
  const n = hex.length >> 1;
  const out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = parseInt(hex.slice(i << 1, (i << 1) + 2), 16);
  return out;
};

export const CARD_INPUTS = inputs({
  present: flag(false),
  uid: text(UID_PATTERN, '01020304', '4, 7 or 10 UID bytes as hex digits (e.g. "04A1B2C3"); the first byte cannot be the cascade tag 0x88'),
  card: oneOf(Object.keys(CARDS), 'mifare-classic-1k'),
}, {
  present: [null, 'A card is held in the reader field.'],
  uid: [null, 'Card UID as hex digits: 4 bytes (single size), 7 (double) or 10 (triple).'],
  card: [null, 'Card type: decides ATQA and SAK (NXP AN10833).'],
});

/* 两颗读卡芯片的 rfid 发布事件：宿主据此公布可断言的输出（画布与验收同一事实） */
export const RFID_OUTPUTS = publishes('rfid', {
  antenna: ['boolean', 'Whether the reader drives its 13.56 MHz field (MFRC522: TxControlReg TX1/TX2; PN532: an activation or RFConfiguration switched it on).'],
  cardState: ['string', 'ISO/IEC 14443-3 state of the card in the field: off / idle / ready / active / halt (active = selected).'],
  selects: ['number', 'Times the card was fully selected (SELECT answered with the final SAK).'],
  halts: ['number', 'Times the card was put to HALT by HLTA.'],
});

/* 每级级联的 4 个 UID 字节（含级联标记）：4 字节 1 级，7 字节 2 级，10 字节 3 级 */
export function cascadeLevels(uid) {
  if (uid.length === 4) return [uid];
  if (uid.length === 7) return [[PICC.ct, ...uid.slice(0, 3)], uid.slice(3)];
  return [[PICC.ct, ...uid.slice(0, 3)], [PICC.ct, ...uid.slice(3, 6)], uid.slice(6)];
}
const ODD_PARITY = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let ones = 0;
  for (let v = i; v; v >>= 1) ones += v & 1;
  ODD_PARITY[i] = (ones & 1) === 0 ? 1 : 0;
}
export const bcc = (bytes) => {
  let x = 0;
  for (let i = 0; i < bytes.length; i++) x ^= bytes[i];
  return x;
};
const oddParity = (b) => ODD_PARITY[b & 0xff];

/* PCD 帧的位数（起始 + 整字节各 9 位 + 残余位 + 结束）与最后一个线上位，供帧时长与 FDT */
export function frameShape(bytes, lastBits) {
  const whole = lastBits ? bytes.length - 1 : bytes.length;
  const bits = 1 + 9 * whole + (lastBits || 0) + 1;
  const tail = lastBits ? (bytes[bytes.length - 1] >> (lastBits - 1)) & 1 : ODD_PARITY[bytes[bytes.length - 1] & 0xff];
  return { bits, tail };
}
/** 卡在 PCD 帧尾之后开始应答的时延（14443-3 6.2.1.1）。 */
export const fdtUs = (shape) => (shape.tail ? FDT_CLOCKS.one : FDT_CLOCKS.zero) / FC_MHZ;
/** 卡应答的数据位（LSB 先行；第一字节从 answer.from 位开始在线上；给了 answer.bits 时只发这么多位，如 MIFARE 的 4 位 ACK/NAK）。 */
export const answerBits = (answer) => {
  const bytes = answer.bytes;
  const start = answer.from || 0;
  const total = bytes.length * 8 - start;
  const limit = answer.bits === undefined || answer.bits > total ? total : answer.bits;
  if (limit <= 0) return [];
  const out = new Array(limit);
  let k = 0;
  for (let i = 0; i < bytes.length && k < limit; i++) {
    const b = bytes[i];
    for (let bit = i === 0 ? start : 0; bit < 8 && k < limit; bit++) {
      out[k++] = (b >> bit) & 1;
    }
  }
  return out;
};
/** 卡应答的数据位数（与 answerBits(answer).length 相同，但零分配）。 */
export const answerBitCount = (answer) => {
  const total = answer.bytes.length * 8 - (answer.from || 0);
  const limit = answer.bits === undefined || answer.bits > total ? total : answer.bits;
  return limit > 0 ? limit : 0;
};
/** 卡应答帧的线上位数：起始位 + 数据位（每满 8 位一个校验位）+ 结束位。 */
export const rxFrameBitCount = (bitCount) => 1 + bitCount + (bitCount >> 3) + 1;
export const rxFrameBits = (stream) => 1 + stream.length + (stream.length >> 3) + 1;

/* ---------------- MIFARE Classic 存储与访问条件（MF1S50yyX/V1 Rev. 3.2 第 8.6、8.7 节） ---------------- */
export const MIFARE = Object.freeze({ authA: 0x60, authB: 0x61, read: 0x30, write: 0xa0, ack: 0x0a, nak: 0x04 });
const CLASSIC_BLOCKS = { 'mifare-classic-1k': 64, 'mifare-classic-4k': 256 };
const TRANSPORT_ACCESS = [0xff, 0x07, 0x80, 0x00];
/* 块 → 扇区、扇区内的访问组（0..2 数据块组，3 尾块）与扇区尾块号：前 32 扇区每扇区 4 块，之后每扇区 16 块（数据块 5 块一组） */
export const sectorOf = (block) => (block < 128 ? block >> 2 : 32 + ((block - 128) >> 4));
export const trailerOf = (sector) => (sector < 32 ? sector * 4 + 3 : 128 + (sector - 32) * 16 + 15);
const groupOf = (block) => {
  if (block < 128) return block & 3;
  const index = (block - 128) & 15;
  return index === 15 ? 3 : Math.floor(index / 5);
};
const keyMask = (who) => (who === 'AB' ? 3 : who === 'A' ? 1 : who === 'B' ? 2 : 0);
/* 表 8：数据块的读、写，按 C1C2C3 三位数（000 → 0 … 111 → 7） */
const DATA_READ_MASK = Uint8Array.from(['AB', 'AB', 'AB', 'B', 'AB', 'B', 'AB', '-'], keyMask);
const DATA_WRITE_MASK = Uint8Array.from(['AB', '-', '-', 'B', 'B', '-', 'B', '-'], keyMask);
/* 表 7：尾块的密钥 A 写、访问位读、访问位写、密钥 B 读、密钥 B 写，按 C1C2C3；KEY_B_READABLE_MASK 是表 7 脚注 1 的三行 */
const TRAILER_KEY_A_WRITE = Uint8Array.from(['A', 'A', '-', 'B', 'B', '-', '-', '-'], keyMask);
const TRAILER_ACC_READ = Uint8Array.from(['A', 'A', 'A', 'AB', 'AB', 'AB', 'AB', 'AB'], keyMask);
const TRAILER_ACC_WRITE = Uint8Array.from(['-', 'A', '-', 'B', '-', 'B', '-', '-'], keyMask);
const TRAILER_KEY_B_READ = Uint8Array.from(['A', 'A', 'A', '-', '-', '-', '-', '-'], keyMask);
const TRAILER_KEY_B_WRITE = Uint8Array.from(['A', 'A', '-', 'B', 'B', '-', '-', '-'], keyMask);
const KEY_B_READABLE_MASK = (1 << 0b000) | (1 << 0b010) | (1 << 0b001);
/* 图 10：字节 6 = ¬C2 | ¬C1（高、低半字节），字节 7 = C1 | ¬C3，字节 8 = C3 | C2；返回打包的 4×3 位 C1C2C3，反码不符为 -1 */
function accessConditionsPacked(b6, b7, b8) {
  const c1 = b7 >> 4; const c2 = b8 & 0x0f; const c3 = b8 >> 4;
  if ((~b6 & 0x0f) !== c1 || ((~b6 >> 4) & 0x0f) !== c2 || (~b7 & 0x0f) !== c3) return -1;
  const g0 = ((c1 & 1) << 2) | ((c2 & 1) << 1) | (c3 & 1);
  const g1 = (((c1 >> 1) & 1) << 2) | (((c2 >> 1) & 1) << 1) | ((c3 >> 1) & 1);
  const g2 = (((c1 >> 2) & 1) << 2) | (((c2 >> 2) & 1) << 1) | ((c3 >> 2) & 1);
  const g3 = (((c1 >> 3) & 1) << 2) | (((c2 >> 3) & 1) << 1) | ((c3 >> 3) & 1);
  return g0 | (g1 << 3) | (g2 << 6) | (g3 << 9);
}
/** 出厂（运输配置）的 MIFARE Classic 存储；不是 Classic 的卡返回 null。 */
export function classicMemory(cardType, uid) {
  const blocks = CLASSIC_BLOCKS[cardType];
  if (!blocks) return null;
  const memory = new Uint8Array(blocks * 16);
  memory.set(uid, 0);
  if (uid.length === 4) memory[4] = bcc(uid);
  for (let sector = 0; sector <= sectorOf(blocks - 1); sector++) {
    const at = trailerOf(sector) * 16;
    memory.fill(0xff, at, at + 6); memory.set(TRANSPORT_ACCESS, at + 6); memory.fill(0xff, at + 10, at + 16);
  }
  return memory;
}
/** 认证用的 4 字节 UID：单倍 UID 本身，双倍 / 三倍 UID 取最后一级级联的 4 字节（MF1S50 10.1.3） */
export const authUid = (uid) => uid.slice(-4);

/**
 * 场内一张卡。params 给初值 {present, uid, card}；onUnmodeled(detail) 由读卡芯片计数并发事件。
 * 返回 card（当前输入）、state()、counts()、power(fieldOn)、answer(bytes, lastBits) → {bytes, from} | null、set(args) → 改动的键。
 */
export function iso14443aCard(io, params, onUnmodeled) {
  const card = { present: params.present, uid: params.uid, card: params.card };
  let piccState = 'off'; let fromHalt = false; let level = 0;
  let requests = 0; let selects = 0; let halts = 0; let auths = 0; let blockReads = 0; let blockWrites = 0;
  /* MIFARE Classic：存储（随卡）、认证状态 {sector, keyBit, refused}、等第二步数据的 WRITE 块号、锁死的扇区 */
  let cachedUid = uidBytes(card.uid);
  let cachedLevels = cascadeLevels(cachedUid);
  let cachedLevelBcc = cachedLevels.map((lv) => [...lv, bcc(lv)]);
  let cachedAuthUid = authUid(cachedUid);
  let memory = classicMemory(card.card, cachedUid);
  let auth = null; let writeBlock = null; const blocked = new Set();

  const refreshUidCache = () => {
    cachedUid = uidBytes(card.uid);
    cachedLevels = cascadeLevels(cachedUid);
    cachedLevelBcc = cachedLevels.map((lv) => [...lv, bcc(lv)]);
    cachedAuthUid = authUid(cachedUid);
  };
  const sleepBack = () => { piccState = fromHalt ? 'halt' : 'idle'; level = 0; auth = null; writeBlock = null; };

  /* 场与卡：场开 + 卡在场 = 卡上电进入 IDLE；任一条件消失卡掉电 */
  function power(fieldOn) {
    const powered = fieldOn && card.present;
    if (powered && piccState === 'off') { piccState = 'idle'; fromHalt = false; level = 0; auth = null; writeBlock = null; io.mark(); }
    if (!powered && piccState !== 'off') { piccState = 'off'; auth = null; writeBlock = null; io.mark(); }
  }

  /* ---------- MIFARE Classic：访问判定、读、写 ---------- */
  const blockCount = () => (memory ? memory.length >> 4 : 0);
  const conditions = (sector) => { const at = trailerOf(sector) * 16; return accessConditionsPacked(memory[at + 6], memory[at + 7], memory[at + 8]); };
  const ack = (code) => ({ bytes: [code], from: 0, bits: 4 });
  /* 认证过的扇区内、该密钥没被拒绝时返回打包的访问条件（>=0），否则 -1 */
  function permitted(block) {
    if (!auth || auth.refused || block >= blockCount() || sectorOf(block) !== auth.sector || blocked.has(auth.sector)) return -1;
    return conditions(auth.sector);
  }
  function readBlock(block) {
    const packed = permitted(block);
    if (packed < 0) return ack(MIFARE.nak);
    const g = groupOf(block);
    const keyBit = auth.keyBit;
    const at = block * 16;
    if (g === 3) {
      const c3 = (packed >> 9) & 7;
      if (!(TRAILER_ACC_READ[c3] & keyBit)) return ack(MIFARE.nak);
      const out = new Array(18);
      out[0] = 0; out[1] = 0; out[2] = 0; out[3] = 0; out[4] = 0; out[5] = 0; // 密钥 A 永远读回 0
      out[6] = memory[at + 6]; out[7] = memory[at + 7]; out[8] = memory[at + 8]; out[9] = memory[at + 9];
      if (TRAILER_KEY_B_READ[c3] & keyBit) {
        for (let i = 10; i < 16; i++) out[i] = memory[at + i];
      } else {
        out[10] = 0; out[11] = 0; out[12] = 0; out[13] = 0; out[14] = 0; out[15] = 0;
      }
      const crc = crcA16(out, 0x6363, 16);
      out[16] = crc & 0xff; out[17] = crc >> 8;
      blockReads++;
      return { bytes: out, from: 0 };
    }
    if (!(DATA_READ_MASK[(packed >> (g * 3)) & 7] & keyBit)) return ack(MIFARE.nak);
    const out = new Array(18);
    for (let i = 0; i < 16; i++) out[i] = memory[at + i];
    const crc = crcA16(out, 0x6363, 16);
    out[16] = crc & 0xff; out[17] = crc >> 8;
    blockReads++;
    return { bytes: out, from: 0 };
  }
  /* WRITE 第一步：块可写（厂商块永远只读；尾块只要有一部分可写）回 ACK 并等 16 字节 */
  function writeRequest(block) {
    const packed = permitted(block);
    if (packed < 0 || block === 0) return ack(MIFARE.nak);
    const g = groupOf(block);
    const keyBit = auth.keyBit;
    if (g === 3) {
      const c3 = (packed >> 9) & 7;
      if (!((TRAILER_KEY_A_WRITE[c3] | TRAILER_ACC_WRITE[c3] | TRAILER_KEY_B_WRITE[c3]) & keyBit)) return ack(MIFARE.nak);
    } else if (!(DATA_WRITE_MASK[(packed >> (g * 3)) & 7] & keyBit)) return ack(MIFARE.nak);
    writeBlock = block;
    return ack(MIFARE.ack);
  }
  /* WRITE 第二步：尾块只写本密钥有权写的部分（密钥 A、访问位与字节 9、密钥 B）；写进格式不符的访问位锁死整个扇区（8.7.1） */
  function writeData(data) {
    const block = writeBlock; writeBlock = null;
    const at = block * 16;
    if (groupOf(block) === 3) {
      const c3 = (conditions(auth.sector) >> 9) & 7;
      const keyBit = auth.keyBit;
      if (TRAILER_KEY_A_WRITE[c3] & keyBit) { for (let i = 0; i < 6; i++) memory[at + i] = data[i]; }
      if (TRAILER_ACC_WRITE[c3] & keyBit) { for (let i = 6; i < 10; i++) memory[at + i] = data[i]; }
      if (TRAILER_KEY_B_WRITE[c3] & keyBit) { for (let i = 10; i < 16; i++) memory[at + i] = data[i]; }
      if (conditions(auth.sector) < 0) { blocked.add(auth.sector); io.emit('sector-blocked', { sector: auth.sector }); }
    } else memory.set(data, at);
    blockWrites++;
    io.emit('block-write', { block, data: [...data] }); io.mark();
    return ack(MIFARE.ack);
  }

  /**
   * MIFARE 认证第一步：卡收到 AUTH（60h/61h + 块号 + CRC_A），能处理就回随机数 nT（返回 true）。
   * 卡不是选中的 Classic 卡时不应答；块号越界或扇区已锁死也不应答并计 unmodeled。
   */
  function authRequest(keyType, block, { crypto = false } = {}) {
    if (piccState !== 'active') return false;
    if (!memory) { onUnmodeled({ command: keyType, reason: 'authentication on a card without MIFARE Classic memory' }); return false; }
    if (crypto !== Boolean(auth)) { onUnmodeled({ command: keyType, reason: auth ? 'plain authentication to an authenticated card' : 'encrypted authentication to a card that is not authenticated' }); return false; }
    if (block >= blockCount() || blocked.has(sectorOf(block))) { onUnmodeled({ command: keyType, block, reason: block >= blockCount() ? 'block out of range' : 'sector blocked by an invalid access-bit write' }); return false; }
    return true;
  }
  /** 认证第二步：读卡芯片用 key 与 uid 算出 {nR}{aR}；对上了卡回 {aT} 并进入认证状态（返回 true），否则不应答、回 IDLE / HALT。 */
  function authResponse(keyType, block, key, uid) {
    const sector = sectorOf(block);
    const isA = keyType === MIFARE.authA;
    const at = trailerOf(sector) * 16 + (isA ? 0 : 10);
    const keyName = isA ? 'A' : 'B';
    let ok = key.length === 6 && uid.length === 4;
    if (ok) {
      for (let i = 0; i < 6; i++) if (key[i] !== memory[at + i]) { ok = false; break; }
    }
    if (ok) {
      for (let i = 0; i < 4; i++) if (uid[i] !== cachedAuthUid[i]) { ok = false; break; }
    }
    io.emit('auth', { block, key: keyName, ok });
    if (!ok) { sleepBack(); io.mark(); return false; }
    const packed = conditions(sector);
    const refused = !isA && packed >= 0 && ((KEY_B_READABLE_MASK >> ((packed >> 9) & 7)) & 1) !== 0;
    auth = { sector, key: keyName, keyBit: isA ? 1 : 2, refused };
    writeBlock = null; auths++; io.mark();
    return true;
  }

  /* 认证后的应用命令（两端都开着 Crypto1） */
  function classicCommand(bytes) {
    if (writeBlock !== null) {
      if (bytes.length !== 18 || !crcOk(bytes)) { writeBlock = null; return ack(MIFARE.nak); }
      return writeData(bytes.slice(0, 16));
    }
    const framed = bytes.length === 4 && crcOk(bytes);
    if (framed && bytes[0] === MIFARE.read) return readBlock(bytes[1]);
    if (framed && bytes[0] === MIFARE.write) return writeRequest(bytes[1]);
    onUnmodeled({ command: bytes[0], length: bytes.length, reason: 'MIFARE command not modelled (value block operations)' });
    return null;
  }

  function answer(bytes, lastBits, { crypto = false } = {}) {
    const shortFrame = bytes.length === 1 && lastBits === 7;
    if (shortFrame && (bytes[0] === PICC.reqa || bytes[0] === PICC.wupa)) {
      const wakes = bytes[0] === PICC.wupa ? (piccState === 'idle' || piccState === 'halt') : piccState === 'idle';
      requests++;
      if (!wakes) { if (piccState === 'ready' || piccState === 'active') sleepBack(); return null; }
      fromHalt = piccState === 'halt'; piccState = 'ready'; level = 0;
      const uidSize = cachedLevels.length - 1;
      return { bytes: [CARDS[card.card].atqa | (uidSize << 6), 0x00], from: 0 };
    }
    if (piccState === 'idle' || piccState === 'halt' || piccState === 'off') return null;
    if (piccState === 'active') {
      /* 认证后空中是密文：两端加密开关不一致时卡解不出这一帧 */
      if (crypto !== Boolean(auth)) {
        onUnmodeled({ command: bytes[0], length: bytes.length, reason: auth ? 'plain frame to an authenticated card (reader Crypto1 off)' : 'encrypted frame to a card that is not authenticated' });
        return null;
      }
      if (!lastBits && bytes.length === 4 && bytes[0] === PICC.hlta && bytes[1] === 0x00 && crcOk(bytes)) {
        piccState = 'halt'; fromHalt = true; halts++; auth = null; writeBlock = null; io.emit('halt', { uid: card.uid }); io.mark(); return null;
      }
      if (auth && !lastBits) return classicCommand(bytes);
      onUnmodeled({ command: bytes[0], length: bytes.length });
      return null;
    }
    // READY：本级的防冲突或 SELECT
    if (bytes[0] !== PICC.sel[level] || bytes.length < 2) { sleepBack(); return null; }
    const nvb = bytes[1];
    const knownBits = ((nvb >> 4) - 2) * 8 + (nvb & 0x07);
    const cl = cachedLevelBcc[level];
    if (nvb === 0x70) {
      if (lastBits || bytes.length !== 9 || !crcOk(bytes)) { sleepBack(); return null; }
      for (let i = 0; i < 5; i++) if (cl[i] !== bytes[2 + i]) { sleepBack(); return null; }
      const last = level === cachedLevels.length - 1;
      const sak = last ? CARDS[card.card].sak : 0x04;
      if (last) { piccState = 'active'; selects++; io.emit('select', { uid: card.uid, sak }); io.mark(); } else level++;
      const sakBuf = [sak, 0, 0];
      const crc = crcA16(sakBuf, 0x6363, 1);
      sakBuf[1] = crc & 0xff; sakBuf[2] = crc >> 8;
      return { bytes: sakBuf, from: 0 };
    }
    if (knownBits < 0 || knownBits >= 40 || (nvb & 0x07) !== lastBits || bytes.length !== 2 + Math.ceil(knownBits / 8)) { sleepBack(); return null; }
    // 已知位逐位比对；不符的卡保持 READY 不应答（14443-3 6.5.3.2）
    for (let bit = 0; bit < knownBits; bit++) {
      const sent = (bytes[2 + (bit >> 3)] >> (bit & 7)) & 1;
      if (sent !== ((cl[bit >> 3] >> (bit & 7)) & 1)) return null;
    }
    // 卡从第 knownBits 位接着发：bytes 的第一字节只有 from..7 位在线上
    return { bytes: cl.slice(knownBits >> 3), from: knownBits & 7 };
  }

  /* 换卡（UID 或卡型变化）= 旧卡离场、新卡进场；调用方随后按场的状态 power() */
  function set(args) {
    const changed = Object.keys(card).filter((key) => args[key] !== undefined && args[key] !== card[key]);
    for (const key of changed) card[key] = args[key];
    if (changed.some((key) => key !== 'present')) {
      if (piccState !== 'off') piccState = 'off';
      refreshUidCache();
      memory = classicMemory(card.card, cachedUid); blocked.clear(); auth = null; writeBlock = null;
    }
    return changed;
  }

  return {
    card,
    state: () => piccState,
    counts: () => ({ requests, selects, halts }),
    /* MIFARE Classic 的认证状态与计数（芯片模型放进 state 的 mifare） */
    classic: () => ({ authenticated: auth ? { sector: auth.sector, key: auth.key } : null, auths, blockReads, blockWrites }),
    /** 块的当前内容（不是 Classic 卡或越界返回 null），供测试与宿主核对 */
    block: (n) => (memory && n < blockCount() ? [...memory.slice(n * 16, n * 16 + 16)] : null),
    /* 读卡芯片掉电：卡跟着掉电，不经过 mark（芯片自己 mark） */
    off: () => { piccState = 'off'; auth = null; writeBlock = null; },
    power, answer, set, authRequest, authResponse,
  };
}
