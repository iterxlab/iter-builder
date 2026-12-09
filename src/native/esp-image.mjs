/**
 * [INPUT]: 依赖 ./esp-chips 的 CHIPS/FLASH_MODES/FLASH_SIZES，node:crypto 的 hash/createHash。
 * [OUTPUT]: 对外提供 elf2image(elf, chip, opts) → Buffer、mergeBin(parts, padToSize) → Buffer，并转出 CHIPS、FLASH_MODES。
 * [POS]: native 的 ESP 镜像生成器（净室实现）：ELF32 节 → 段 → 按 64 KB 页布局 → 头部 + 校验和 + SHA256；
 *        被 esptool-shim 调用，格式依据 ESP-IDF 的 esp_app_format.h，行为细节来自真 esptool 的黑盒实验（PROVENANCE.md）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { createHash, hash as cryptoHash } from 'node:crypto';
import { CHIPS, FLASH_MODES, FLASH_SIZES } from './esp-chips.mjs';

const HAS_ONE_SHOT_HASH = typeof cryptoHash === 'function';
const sha256Bytes = (data) => (HAS_ONE_SHOT_HASH ? cryptoHash('sha256', data, 'buffer') : createHash('sha256').update(data).digest());

export { CHIPS, FLASH_MODES };

const PAGE = 0x10000;                       // flash MMU 页：映射段的数据在镜像内偏移 ≡ 地址 (mod 64 KB)
const LOADABLE = new Set([1, 14, 15, 16]);  // PROGBITS / INIT_ARRAY / FINI_ARRAY / PREINIT_ARRAY
const APP_DESC = '.flash.appdesc';          // esp_app_desc_t（256 字节）所在节
const BOOT_DESC = '.dram0.bootdesc';        // bootloader 描述结构所在节
const APP_DESC_SHA_OFFSET = 0xb0;           // 0x18 头 + 0x08 段头 + esp_app_desc_t.app_elf_sha256(0x90)

/** 超出已验证语义时抛出：调用方据此交还真工具，不猜。 */
const unsupported = (why) => Object.assign(new Error(`esp-image: ${why}`), { code: 'ESP_IMAGE_UNSUPPORTED' });
const pad4 = (n) => (4 - (n % 4)) % 4;

/* ------------------------------------------------------------------ *
 *  ELF32 小端：只读节头表，取可装载节 {name, addr, data}
 * ------------------------------------------------------------------ */
function sectionHeaders(elf) {
  const isElf32LE = elf.length >= 52 && elf.readUInt32BE(0) === 0x7f454c46 && elf[4] === 1 && elf[5] === 1;
  if (!isElf32LE) throw unsupported('not a little-endian ELF32 file');
  const [off, size, count] = [elf.readUInt32LE(32), elf.readUInt16LE(46), elf.readUInt16LE(48)];
  return Array.from({ length: count }, (_, i) => {
    const o = off + i * size;
    return { nameAt: elf.readUInt32LE(o), type: elf.readUInt32LE(o + 4), addr: elf.readUInt32LE(o + 12), offset: elf.readUInt32LE(o + 16), size: elf.readUInt32LE(o + 20) };
  });
}

function loadableSections(elf) {
  const headers = sectionHeaders(elf);
  const names = headers[elf.readUInt16LE(50)];   // e_shstrndx：节名字符串表
  if (!names) throw unsupported('ELF has no section name table');
  const nameOf = (h) => { const s = names.offset + h.nameAt; return elf.toString('latin1', s, elf.indexOf(0, s)); };
  return headers
    .filter((h) => LOADABLE.has(h.type) && h.addr !== 0 && h.size > 0)
    .map((h) => ({ name: nameOf(h), addr: h.addr, data: elf.subarray(h.offset, h.offset + h.size) }));
}

const ZERO_PAD = [Buffer.alloc(0), Buffer.alloc(1), Buffer.alloc(2), Buffer.alloc(3)];

/* ------------------------------------------------------------------ *
 *  节 → 段：按地址排序，每节补零到 4 字节，补齐后首尾相接即合并（段名取首节）
 * ------------------------------------------------------------------ */
function mergeSections(sections) {
  const groups = [];
  for (const s of [...sections].sort((a, b) => a.addr - b.addr)) {
    const pad = pad4(s.data.length);
    const alignedLen = s.data.length + pad;
    const last = groups.at(-1);
    if (last && last.addr + last.len === s.addr) {
      last.chunks.push(s.data);
      if (pad) last.chunks.push(ZERO_PAD[pad]);
      last.len += alignedLen;
    } else {
      const chunks = pad ? [s.data, ZERO_PAD[pad]] : [s.data];
      groups.push({ name: s.name, addr: s.addr, chunks, len: alignedLen });
    }
  }
  return groups.map((g) => ({
    name: g.name,
    addr: g.addr,
    data: g.chunks.length === 1 ? g.chunks[0] : Buffer.concat(g.chunks, g.len),
  }));
}

/* 描述结构所在的段排在同类最前，其余保持地址序 */
function leading(segs, name) {
  return [...segs.filter((s) => s.name === name), ...segs.filter((s) => s.name !== name)];
}

function classify(segs, chip) {
  const mapped = (s) => CHIPS[chip].flash.some(([lo, hi]) => s.addr >= lo && s.addr < hi);
  return { flash: leading(segs.filter(mapped), APP_DESC), ram: leading(segs.filter((s) => !mapped(s)), BOOT_DESC) };
}

/* ------------------------------------------------------------------ *
 *  布局：映射段之前的空隙 = 到“下一个”页内目标偏移为止的全部字节；
 *  先用 RAM 段整段填，装不下就切开，RAM 用完再补地址为 0 的零段
 * ------------------------------------------------------------------ */
function takeFiller(ram, room) {
  const head = ram[0];
  if (head && 8 + head.data.length <= room) return ram.shift();
  const len = room - 8;
  if (len <= 0 || len % 4) throw unsupported(`cannot fill a ${room}-byte alignment gap`);
  if (!head) return { name: '', addr: 0, data: Buffer.alloc(len) };
  ram[0] = { name: head.name, addr: head.addr + len, data: head.data.subarray(len) };
  return { name: head.name, addr: head.addr, data: head.data.subarray(0, len) };
}

function layout({ flash, ram }) {
  const placed = []; const queue = [...ram]; let pos = 24;
  const place = (seg) => { placed.push({ ...seg, at: pos + 8 }); pos += 8 + seg.data.length; };
  for (const seg of flash) {
    while ((pos + 8) % PAGE !== seg.addr % PAGE) {
      place(takeFiller(queue, PAGE - ((pos + 8) % PAGE) + (seg.addr % PAGE)));
    }
    place(seg);
  }
  queue.forEach(place);
  if (placed.length > 16) throw unsupported('more than 16 segments');
  return placed;
}

/* ------------------------------------------------------------------ *
 *  ELF 自身的 sha256 写入镜像指定偏移（必须整段落在某段数据里且原值全 0）
 * ------------------------------------------------------------------ */
function insertElfSha(placed, offset, elf) {
  const seg = placed.find((s) => offset >= s.at && offset + 32 <= s.at + s.data.length);
  if (!seg) throw unsupported(`sha256 offset 0x${offset.toString(16)} is not inside segment data`);
  const at = offset - seg.at;
  if (seg.data.subarray(at, at + 32).some((b) => b !== 0)) throw unsupported('sha256 target bytes are not zero');
  seg.data = Buffer.from(seg.data);
  sha256Bytes(elf).copy(seg.data, at);
}

/* ------------------------------------------------------------------ *
 *  序列化：24 字节头（esp_image_header_t）+ 段 + 校验和（16 对齐末字节）+ SHA256
 * ------------------------------------------------------------------ */
function header(chip, entry, count, { flashMode, flashFreq, flashSize }) {
  const h = Buffer.alloc(24);
  h[0] = 0xe9; h[1] = count; h[2] = FLASH_MODES[flashMode];
  h[3] = (FLASH_SIZES[flashSize] << 4) | CHIPS[chip].freq[flashFreq];
  h.writeUInt32LE(entry, 4);
  h[8] = 0xee;                              // wp_pin：0xEE = 不使用
  h.writeUInt16LE(CHIPS[chip].chipId, 12);
  h.writeUInt16LE(0xffff, 17);              // max_chip_rev_full；min 两字段保持 0
  h[23] = 1;                                // hash_appended
  return h;
}

function xorBuffer(buf, seed) {
  const len = buf.length;
  let i = 0;
  let xor32 = 0;
  const aligned = len & ~3;
  for (; i < aligned; i += 4) {
    xor32 ^= buf[i] | (buf[i + 1] << 8) | (buf[i + 2] << 16) | (buf[i + 3] << 24);
  }
  let sum = seed ^ (xor32 & 0xff) ^ ((xor32 >>> 8) & 0xff) ^ ((xor32 >>> 16) & 0xff) ^ ((xor32 >>> 24) & 0xff);
  for (; i < len; i++) sum ^= buf[i];
  return sum;
}

function serialize(head, placed) {
  let bodyLen = head.length;
  for (let i = 0; i < placed.length; i++) bodyLen += 8 + placed[i].data.length;
  const tailLen = 16 - (bodyLen % 16);
  const imageLen = bodyLen + tailLen;
  const out = Buffer.allocUnsafe(imageLen + 32);
  head.copy(out, 0);
  let pos = head.length;
  let sum = 0xef;
  for (let i = 0; i < placed.length; i++) {
    const s = placed[i];
    out.writeUInt32LE(s.addr, pos);
    out.writeUInt32LE(s.data.length, pos + 4);
    pos += 8;
    s.data.copy(out, pos);
    pos += s.data.length;
    sum = xorBuffer(s.data, sum);
  }
  out.fill(0, pos, imageLen - 1);
  out[imageLen - 1] = sum;
  sha256Bytes(out.subarray(0, imageLen)).copy(out, imageLen);
  return out;
}

function checkOptions(chip, { flashMode, flashFreq, flashSize }) {
  if (!CHIPS[chip]) throw unsupported(`chip ${chip}`);
  if (!(flashMode in FLASH_MODES)) throw unsupported(`flash mode ${flashMode}`);
  if (!(flashFreq in CHIPS[chip].freq)) throw unsupported(`flash freq ${flashFreq} on ${chip}`);
  if (!(flashSize in FLASH_SIZES)) throw unsupported(`flash size ${flashSize}`);
}

/** ELF → 可烧录应用/bootloader 镜像；sha256Offset 为 0 时，含 .flash.appdesc 的 ELF 仍按 0xb0 写入。 */
export function elf2image(elf, chip, opts) {
  checkOptions(chip, opts);
  const sections = loadableSections(elf);
  const desc = sections.find((s) => s.name === APP_DESC);
  if (desc && desc.data.length < 256) throw unsupported(`${APP_DESC} shorter than esp_app_desc_t`);
  const placed = layout(classify(mergeSections(sections), chip));
  const shaOffset = opts.sha256Offset || (desc ? APP_DESC_SHA_OFFSET : 0);
  if (shaOffset) insertElfSha(placed, shaOffset, elf);
  return serialize(header(chip, elf.readUInt32LE(24), placed.length, opts), placed);
}

/* ------------------------------------------------------------------ *
 *  merge-bin（raw，flash 参数全部 keep）：从 0 起，按地址铺开，空隙与尾部填 0xFF
 * ------------------------------------------------------------------ */
export function mergeBin(parts, padToSize) {
  const sorted = [...parts].sort((a, b) => a.addr - b.addr);
  sorted.forEach((p, i) => {
    const next = sorted[i + 1];
    if (next && p.addr + p.data.length > next.addr) throw unsupported(`overlap at 0x${next.addr.toString(16)}`);
  });
  const end = Math.max(padToSize, ...sorted.map((p) => p.addr + p.data.length));
  const out = Buffer.alloc(end, 0xff);
  for (const p of sorted) p.data.copy(out, p.addr);
  return out;
}
