/**
 * [INPUT]: 无依赖；格式依据 ESP-IDF 文档 “NVS Partition Format / Internals”（页头、条目状态位图、32 字节条目、多页 blob 的 BLOB_IDX + BLOB_DATA，version 2），
 *          CRC32 与 IDF 的 crc32_le(0xffffffff, …) 一致（等于 zlib.crc32(data, 0xffffffff)）。
 * [OUTPUT]: 对外提供 nvsCrc32(data, prev)、nvsPartition(size, namespaces) → Buffer（整块分区：第 0 页 ACTIVE，其余保持擦除态）。
 * [POS]: sim/esp 的 NVS 分区生成；用来在固件启动前把“设备已经存过的东西”（Wi-Fi 凭据）放进 nvs 分区，等同于真机配网后再上电。只写，不读。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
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

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

/** zlib 语义的 CRC32：prev 是上一段的结果（IDF 传 0xffffffff）。 */
export function nvsCrc32(data, prev = 0xffffffff) {
  let c = ~prev >>> 0;
  for (const b of data) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

function entry({ ns, type, span = 1, chunk = CHUNK_ANY, key, data }) {
  const e = Buffer.alloc(ENTRY, 0xff);
  e[0] = ns; e[1] = type; e[2] = span; e[3] = chunk;
  const k = Buffer.alloc(KEY_BYTES, 0);
  if (Buffer.byteLength(key) >= KEY_BYTES) throw new Error(`NVS key "${key}" is longer than ${KEY_BYTES - 1} bytes`);
  k.write(key, 'utf8'); k.copy(e, 8);
  data.copy(e, 24);
  e.writeUInt32LE(nvsCrc32(Buffer.concat([e.subarray(0, 4), e.subarray(8, 32)])), 4);
  return e;
}

function primitive(ns, key, type, value) {
  const data = Buffer.alloc(8, 0xff);
  const bytes = PRIMITIVE_BYTES[type];
  data.writeUIntLE(bytes === 4 ? value >>> 0 : value & ((1 << (bytes * 8)) - 1), 0, bytes);
  return [entry({ ns, type, key, data })];
}

/* 变长数据：头条目 + ceil(n/32) 个原始数据条目（不足补 0xFF） */
function spanned(ns, key, type, chunk, bytes) {
  const data = Buffer.alloc(8, 0xff);
  data.writeUInt16LE(bytes.length, 0); data.writeUInt32LE(nvsCrc32(bytes), 4);
  const raw = Buffer.alloc(Math.ceil(bytes.length / ENTRY) * ENTRY, 0xff); bytes.copy(raw);
  const span = 1 + raw.length / ENTRY;
  return [entry({ ns, type, span, chunk, key, data }), ...Array.from({ length: span - 1 }, (_, i) => raw.subarray(i * ENTRY, (i + 1) * ENTRY))];
}

/* version 2 的 blob：一个数据块（chunk 0）+ 索引条目 */
function blob(ns, key, bytes) {
  const index = Buffer.alloc(8, 0xff);
  index.writeUInt32LE(bytes.length, 0); index[4] = 1; index[5] = 0;
  return [...spanned(ns, key, NVS_TYPE.BLOB_DATA, 0, bytes), entry({ ns, type: NVS_TYPE.BLOB_IDX, key, data: index })];
}

function encode(ns, key, { type, value }) {
  if (type === 'blob') return blob(ns, key, Buffer.from(value));
  if (type === 'str') return spanned(ns, key, NVS_TYPE.STR, CHUNK_ANY, Buffer.concat([Buffer.from(value, 'utf8'), Buffer.from([0])]));
  const code = NVS_TYPE[type.toUpperCase()];
  if (!PRIMITIVE_BYTES[code]) throw new Error(`NVS type ${type} is not supported`);
  return primitive(ns, key, code, value);
}

/**
 * 整块 NVS 分区：namespaces = {名字: {键: {type: 'u8'|'i8'|'u16'|'i16'|'u32'|'i32'|'str'|'blob', value}}}。
 * 命名空间按给出的顺序编号（从 1 开始）；全部条目写进第 0 页（放不下就报错，不跨页），其余页保持擦除态留给固件。
 */
export function nvsPartition(size, namespaces) {
  if (size < 2 * PAGE || size % PAGE) throw new Error(`NVS partition size ${size} is not a multiple of ${PAGE} with at least two pages`);
  const entries = [];
  Object.entries(namespaces).forEach(([name, keys], i) => {
    const ns = i + 1;
    entries.push(...primitive(0, name, NVS_TYPE.U8, ns));
    for (const [key, item] of Object.entries(keys)) entries.push(...encode(ns, key, item));
  });
  if (entries.length > ENTRIES_PER_PAGE) throw new Error(`NVS seed needs ${entries.length} entries, more than one page (${ENTRIES_PER_PAGE})`);
  const out = Buffer.alloc(size, 0xff);
  out.writeUInt32LE(PAGE_ACTIVE, 0); out.writeUInt32LE(0, 4); out[8] = FORMAT_V2;
  out.writeUInt32LE(nvsCrc32(out.subarray(4, 28)), 28);
  /* 状态位图：每条目 2 位，11 = 空，10 = 已写 */
  entries.forEach((e, i) => {
    out[32 + (i >> 2)] &= ~(1 << ((i & 3) * 2)) & 0xff;
    e.copy(out, FIRST_ENTRY + i * ENTRY);
  });
  return out;
}
