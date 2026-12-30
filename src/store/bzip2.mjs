/**
 * [INPUT]: node:fs/promises 的文件句柄、core/abort 的取消信号。按 BZip2 公开位流格式独立实现：
 *          https://en.wikipedia.org/wiki/Bzip2#File_format
 * [OUTPUT]: readBzip2 按块解码现代 BZh 流，检查每块与整流 CRC，向 untar 提供有界字节块。
 * [POS]: store 的 Windows 兼容叶子。只解压字节，不解释归档路径，不查找外部程序。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { open } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { throwIfAborted } from '../core/abort.mjs';
import { EXIT, fail } from '../core/errors.mjs';

const CHUNK = 64 * 1024;
const GROUP = 50;
const MAX_BITS = 20;
const invalid = (reason) => fail('ARCHIVE_INVALID', `invalid bzip2 archive: ${reason}`, { exit: EXIT.VERIFY });

/* ---- 最高位在前。每次读不超过 24 位，移位前最多保留 23 位。 ---- */
class Bits {
  bytes = Buffer.allocUnsafe(CHUNK);
  pos = 0;
  end = 0;
  word = 0;
  left = 0;
  eof = false;

  constructor(file) { this.file = file; }

  async refill() {
    this.bytes.copyWithin(0, this.pos, this.end);
    this.end -= this.pos;
    this.pos = 0;
    while (this.end < CHUNK && !this.eof) {
      const { bytesRead } = await this.file.read(this.bytes, this.end, CHUNK - this.end);
      if (!bytesRead) this.eof = true;
      this.end += bytesRead;
    }
  }

  take(n) {
    while (this.left < n) {
      if (this.pos === this.end) throw invalid('truncated stream');
      this.word = (this.word << 8) | this.bytes[this.pos++];
      this.left += 8;
    }
    this.left -= n;
    return (this.word >>> this.left) & ((1 << n) - 1);
  }

  crc() { return this.take(16) * 65536 + this.take(16); }
}

/* ---- 按码长和原始顺序构造规范 Huffman 表。传入的位数、码字和游程都先核对上界。 ---- */
function huffman(bits, size) {
  let length = bits.take(5);
  const levels = Array.from({ length: MAX_BITS + 1 }, () => []);
  for (let i = 0; i < size; i++) {
    if (length < 1 || length > MAX_BITS) throw invalid('code length');
    while (bits.take(1)) {
      length += bits.take(1) ? -1 : 1;
      if (length < 1 || length > MAX_BITS) throw invalid('code length');
    }
    levels[length].push(i);
  }
  const first = new Uint32Array(MAX_BITS + 1);
  for (let n = 1; n <= MAX_BITS; n++) {
    first[n] = 2 * (first[n - 1] + levels[n - 1].length);
    if (first[n] + levels[n].length > 1 << n) throw invalid('oversubscribed code');
  }
  return () => {
    let code = 0;
    for (let n = 1; n <= MAX_BITS; n++) {
      code = (code << 1) | bits.take(1);
      const offset = code - first[n];
      if (offset >= 0 && offset < levels[n].length) return levels[n][offset];
    }
    throw invalid('unknown code');
  };
}

function moveToFront(values, index) {
  const value = values[index];
  values.copyWithin(1, 0, index);
  values[0] = value;
  return value;
}

async function readColumn(bits, limit) {
  const chars = [];
  const groups = bits.take(16);
  for (let i = 0; i < 16; i++) {
    if (!(groups & (0x8000 >>> i))) continue;
    for (let j = 0; j < 16; j++) if (bits.take(1)) chars.push(i * 16 + j);
  }
  const count = bits.take(3);
  const selectors = bits.take(15);
  if (!chars.length || count < 2 || count > 6 || !selectors || selectors > 18002) throw invalid('table count');
  const order = Uint8Array.from({ length: count }, (_, i) => i);
  const selection = new Uint8Array(selectors);
  for (let i = 0; i < selectors; i++) {
    let index = 0;
    while (bits.take(1)) if (++index === count) throw invalid('table index');
    selection[i] = moveToFront(order, index);
  }
  const tables = Array.from({ length: count }, () => huffman(bits, chars.length + 2));

  const column = new Uint8Array(limit);
  const alphabet = Uint8Array.from(chars);
  let written = 0;
  let weight = 1;
  for (const selected of selection) {
    // 一组至多 50 个 20 位码字，只在组间补充输入，不为每个位创建 Promise。
    if (!bits.eof && bits.end - bits.pos < GROUP * MAX_BITS / 8) await bits.refill();
    const next = tables[selected];
    for (let i = 0; i < GROUP; i++) {
      const symbol = next();
      if (symbol === chars.length + 1) return column.subarray(0, written);
      if (symbol < 2) {
        const end = written + (symbol + 1) * weight;
        if (end > limit) throw invalid('run exceeds block size');
        column.fill(alphabet[0], written, end);
        written = end;
        weight *= 2;
      } else {
        if (written === limit) throw invalid('block size');
        column[written++] = moveToFront(alphabet, symbol - 1);
        weight = 1;
      }
    }
  }
  throw invalid('missing end of block');
}

const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  let word = i << 24;
  for (let n = 0; n < 8; n++) word = (word << 1) ^ (word < 0 ? 0x04c11db7 : 0);
  return word;
});

/* ---- 逆 Burrows-Wheeler 后展开字节游程。单块可展开数十 MB，输出不按展开长度分配。 ---- */
async function* expand(column, row, expected, signal) {
  if (row >= column.length) throw invalid('start row');
  const starts = new Uint32Array(257);
  for (const byte of column) starts[byte + 1]++;
  for (let i = 1; i < 256; i++) starts[i] += starts[i - 1];
  const next = new Uint32Array(column.length);
  for (let i = 0; i < column.length; i++) next[starts[column[i]]++] = i;
  let crc = -1, last = -1, run = 0;
  let out = Buffer.allocUnsafe(CHUNK), used = 0;
  for (let i = 0; i < column.length; i++) {
    row = next[row];
    const symbol = column[row];
    let copies = 1;
    if (run === 4) {
      copies = symbol;
      run = 0;
    } else {
      run = symbol === last ? run + 1 : 1;
      last = symbol;
    }
    for (let j = 0; j < copies; j++) {
      crc = (crc << 8) ^ crcTable[(crc >>> 24) ^ last];
      out[used++] = last;
      if (used === CHUNK) {
        yield out;
        await setImmediate();
        throwIfAborted(signal, 'extract');
        out = Buffer.allocUnsafe(CHUNK);
        used = 0;
      }
    }
  }
  if (run === 4 || (~crc >>> 0) !== expected) throw invalid('block CRC');
  if (used) yield out.subarray(0, used);
}

export async function* readBzip2(archive, signal) {
  throwIfAborted(signal, 'extract');
  const file = await open(archive, 'r');
  try {
    const bits = new Bits(file);
    await bits.refill();
    do {
      if (bits.take(24) !== 0x425a68) throw invalid('missing BZh header');
      const level = bits.take(8) - 48;
      if (level < 1 || level > 9) throw invalid('block size digit');
      let combined = 0;
      for (;;) {
        throwIfAborted(signal, 'extract');
        if (!bits.eof) await bits.refill();
        const high = bits.take(24), low = bits.take(24);
        const expected = bits.crc();
        if (high === 0x177245 && low === 0x385090) {
          if (combined !== expected) throw invalid('stream CRC');
          if (bits.take(bits.left) !== 0) throw invalid('padding');
          break;
        }
        if (high !== 0x314159 || low !== 0x265359) throw invalid('block marker');
        if (bits.take(1)) throw invalid('obsolete randomized block');
        const row = bits.take(24);
        const column = await readColumn(bits, level * 100000);
        yield* expand(column, row, expected, signal);
        combined = (((combined << 1) | (combined >>> 31)) ^ expected) >>> 0;
      }
    } while (bits.pos < bits.end);
  } finally { await file.close(); }
}
