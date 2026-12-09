/**
 * [INPUT]: 依赖 node:zlib 的原生 crc32；格式依据 ESP-IDF 文档 “NVS Partition Format / Internals”（页头、条目状态位图、32 字节条目、多页 blob 的 BLOB_IDX + BLOB_DATA，version 2），
 *          CRC32 与 IDF 的 crc32_le(0xffffffff, …) 一致（等于 zlib.crc32(data, 0xffffffff)）。
 * [OUTPUT]: 对外提供 nvsCrc32(data, prev)、nvsPartition(size, namespaces) → Buffer（整块分区：第 0 页 ACTIVE，其余保持擦除态）。
 * [POS]: sim/esp 的 NVS 分区生成；用来在固件启动前把“设备已经存过的东西”（Wi-Fi 凭据）放进 nvs 分区，等同于真机配网后再上电。只写，不读。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { crc32 } from 'node:zlib';

const PAGE = 4096;
const ENTRY = 32;
const ENTRIES_PER_PAGE = 126;
const FIRST_ENTRY = 64;          // 页头 32 + 状态位图 32
const PAGE_ACTIVE = 0xfffffffe;
const FORMAT_V2 = 0xfe;
const CHUNK_ANY = 0xff;
const KEY_BYTES = 16;            // 含结尾 NUL，键名最多 15 字节

export const NVS_TYPE = { U8: 0x01, I8: 0x11, U16: 0x02, I16: 0x12, U32: 0x04, I32: 0x14, STR: 0x21, BLOB_DATA: 0x42, BLOB_IDX: 0x48 };
const PRIMITIVE_BYTES = { [NVS_TYPE.U8]: 1, [NVS_TYPE.I8]: 1, [NVS_TYPE.U16]: 2, [NVS_TYPE.I16]: 2, [NVS_TYPE.U32]: 4, [NVS_TYPE.I32]: 4 };

/** zlib 语义的 CRC32：prev 是上一段的结果（IDF 传 0xffffffff）；空输入返回 prev >>> 0。 */
export function nvsCrc32(data, prev = 0xffffffff) {
  if (!data.length) return prev >>> 0;
  return crc32(ArrayBuffer.isView(data) ? data : Uint8Array.from(data), prev);
}

function writeEntryHeader(out, idx, ns, type, span, chunk, key, keyLen) {
  const off = FIRST_ENTRY + idx * ENTRY;
  out[off] = ns; out[off + 1] = type; out[off + 2] = span; out[off + 3] = chunk;
  out.fill(0, off + 8, off + 24);
  if (keyLen) out.write(key, off + 8, keyLen, 'utf8');
  return off;
}

function finishEntry(out, idx, off) {
  out.writeUInt32LE(nvsCrc32(out.subarray(off + 8, off + 32), nvsCrc32(out.subarray(off, off + 4))), off + 4);
  out[32 + (idx >> 2)] &= ~(1 << ((idx & 3) * 2));
}

function writePrimitive(out, idx, ns, key, type, value) {
  const keyLen = Buffer.byteLength(key);
  if (keyLen >= KEY_BYTES) throw new Error(`NVS key "${key}" is longer than ${KEY_BYTES - 1} bytes`);
  if (idx < ENTRIES_PER_PAGE) {
    const off = writeEntryHeader(out, idx, ns, type, 1, CHUNK_ANY, key, keyLen);
    const bytes = PRIMITIVE_BYTES[type];
    out.writeUIntLE(bytes === 4 ? value >>> 0 : value & ((1 << (bytes * 8)) - 1), off + 24, bytes);
    finishEntry(out, idx, off);
  }
  return idx + 1;
}

/* 变长数据：直接写入 out 的头条目 + ceil(n/32) 个原始数据条目（不足已为 0xFF） */
function writeSpannedBytes(out, idx, ns, key, type, chunk, bytes) {
  const keyLen = Buffer.byteLength(key);
  if (keyLen >= KEY_BYTES) throw new Error(`NVS key "${key}" is longer than ${KEY_BYTES - 1} bytes`);
  const dataEntries = Math.ceil(bytes.length / ENTRY);
  const span = 1 + dataEntries;
  if (idx + span <= ENTRIES_PER_PAGE) {
    const off = writeEntryHeader(out, idx, ns, type, span, chunk, key, keyLen);
    out.writeUInt16LE(bytes.length, off + 24);
    out.writeUInt32LE(nvsCrc32(bytes), off + 28);
    finishEntry(out, idx, off);
    if (bytes.length) bytes.copy(out, FIRST_ENTRY + (idx + 1) * ENTRY);
    for (let s = 1; s < span; s++) {
      const slot = idx + s;
      out[32 + (slot >> 2)] &= ~(1 << ((slot & 3) * 2));
    }
  }
  return idx + span;
}

function writeSpannedStr(out, idx, ns, key, value) {
  const keyLen = Buffer.byteLength(key);
  if (keyLen >= KEY_BYTES) throw new Error(`NVS key "${key}" is longer than ${KEY_BYTES - 1} bytes`);
  const byteLen = Buffer.byteLength(value, 'utf8');
  const totalLen = byteLen + 1;
  const span = 1 + Math.ceil(totalLen / ENTRY);
  if (idx + span <= ENTRIES_PER_PAGE) {
    const dataOff = FIRST_ENTRY + (idx + 1) * ENTRY;
    if (byteLen) out.write(value, dataOff, byteLen, 'utf8');
    out[dataOff + byteLen] = 0;
    const off = writeEntryHeader(out, idx, ns, NVS_TYPE.STR, span, CHUNK_ANY, key, keyLen);
    out.writeUInt16LE(totalLen, off + 24);
    out.writeUInt32LE(nvsCrc32(out.subarray(dataOff, dataOff + totalLen)), off + 28);
    finishEntry(out, idx, off);
    for (let s = 1; s < span; s++) {
      const slot = idx + s;
      out[32 + (slot >> 2)] &= ~(1 << ((slot & 3) * 2));
    }
  }
  return idx + span;
}

/* version 2 的 blob：一个数据块（chunk 0）+ 索引条目 */
function writeBlob(out, idx, ns, key, value) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  idx = writeSpannedBytes(out, idx, ns, key, NVS_TYPE.BLOB_DATA, 0, bytes);
  if (idx < ENTRIES_PER_PAGE) {
    const keyLen = Buffer.byteLength(key);
    const off = writeEntryHeader(out, idx, ns, NVS_TYPE.BLOB_IDX, 1, CHUNK_ANY, key, keyLen);
    out.writeUInt32LE(bytes.length, off + 24);
    out[off + 28] = 1;
    out[off + 29] = 0;
    finishEntry(out, idx, off);
  }
  return idx + 1;
}

function writeItem(out, idx, ns, key, { type, value }) {
  if (type === 'blob') return writeBlob(out, idx, ns, key, value);
  if (type === 'str') return writeSpannedStr(out, idx, ns, key, value);
  const code = NVS_TYPE[type.toUpperCase()];
  if (!PRIMITIVE_BYTES[code]) throw new Error(`NVS type ${type} is not supported`);
  return writePrimitive(out, idx, ns, key, code, value);
}

/**
 * 整块 NVS 分区：namespaces = {名字: {键: {type: 'u8'|'i8'|'u16'|'i16'|'u32'|'i32'|'str'|'blob', value}}}。
 * 命名空间按给出的顺序编号（从 1 开始）；全部条目写进第 0 页（放不下就报错，不跨页），其余页保持擦除态留给固件。
 */
export function nvsPartition(size, namespaces) {
  if (size < 2 * PAGE || size % PAGE) throw new Error(`NVS partition size ${size} is not a multiple of ${PAGE} with at least two pages`);
  const out = Buffer.alloc(size, 0xff);
  out.writeUInt32LE(PAGE_ACTIVE, 0); out.writeUInt32LE(0, 4); out[8] = FORMAT_V2;
  out.writeUInt32LE(nvsCrc32(out.subarray(4, 28)), 28);
  let idx = 0;
  let ns = 0;
  for (const name of Object.keys(namespaces)) {
    ns++;
    idx = writePrimitive(out, idx, 0, name, NVS_TYPE.U8, ns);
    const keys = namespaces[name];
    for (const key of Object.keys(keys)) idx = writeItem(out, idx, ns, key, keys[key]);
  }
  if (idx > ENTRIES_PER_PAGE) throw new Error(`NVS seed needs ${idx} entries, more than one page (${ENTRIES_PER_PAGE})`);
  return out;
}
