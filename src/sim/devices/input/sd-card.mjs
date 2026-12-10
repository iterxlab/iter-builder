/**
 * [INPUT]: SD Specifications Part 1, Physical Layer Simplified Specification Version 3.01,
 * §§4.5 (CRC), 5.1–5.3 (OCR, CID, CSD), 7.2–7.3 (SPI protocol and packets).
 * Microsoft FAT Specification, August 30, 2005, §§3–6 (BPB, FAT, FSInfo and directories).
 * [OUTPUT]: sdCard, a removable SPI memory card backed by a sparse raw, FAT16 or FAT32 disk.
 * [POS]: sim/devices/input storage endpoint for hardware and GPIO-clocked SPI.
 * [PROTOCOL]: Keep the wire protocol, on-disk fields and corresponding tests in sync.
 */
import { any, flag, inputs, int, observe, oneOf } from '../define.mjs';

const SECTOR = 512;
const PARTITION = 2048;
const blank = Buffer.alloc(SECTOR);
const shortName = /^[A-Z0-9!#$%&'()@^_`{}~\-]{1,8}(?:\.[A-Z0-9!#$%&'()@^_`{}~\-]{1,3})?$/;

function geometry({ format, sizeMb }) {
  const fat32 = format === 'fat32';
  const partSize = sizeMb * 2048 - PARTITION;
  const reserved = fat32 ? 32 : 4;
  const rootSectors = fat32 ? 0 : 32;
  const width = fat32 ? 4 : 2;
  let perCluster = fat32 ? 1 : 4;
  for (;;) {
    const fatSize = Math.ceil((Math.ceil(partSize / perCluster) + 2) * width / SECTOR);
    const fatStart = PARTITION + reserved;
    const rootStart = fatStart + 2 * fatSize;
    const dataStart = rootStart + rootSectors;
    const clusters = Math.floor((partSize + PARTITION - dataStart) / perCluster);
    if (fat32 || clusters < 65525)
      return { fat32, partSize, reserved, perCluster, width, fatSize, fatStart, rootStart, dataStart, clusters };
    perCluster *= 2;
  }
}

function checkParams(params) {
  const { files, format } = params;
  if (!files || typeof files !== 'object' || Array.isArray(files)) return 'files must be a map of uppercase 8.3 names to strings';
  const entries = Object.entries(files);
  if (format === 'raw') return entries.length ? 'seeding files requires a formatted disk' : null;
  const { fat32, clusters, perCluster } = geometry(params);
  if (fat32 && clusters < 65525) return 'FAT32 requires at least 65525 data clusters (sizeMb >= 34)';
  if (!fat32 && entries.length > 512) return 'FAT16 root directory holds at most 512 entries';
  let allocated = fat32 ? Math.max(1, Math.ceil(entries.length / 16)) : 0;
  for (const [name, content] of entries) {
    if (!shortName.test(name) || typeof content !== 'string') return 'files must map uppercase 8.3 names to strings';
    allocated += Math.ceil(Buffer.byteLength(content) / (perCluster * SECTOR));
  }
  return allocated > clusters ? 'seed files exceed disk capacity' : null;
}

function makeDisk(params) {
  const disk = new Map();
  if (params.format === 'raw') return disk;
  const { fat32, partSize, reserved, perCluster, width, fatSize, fatStart, rootStart, dataStart, clusters } = geometry(params);
  function sector(lba) {
    if (!disk.has(lba)) disk.set(lba, Buffer.alloc(SECTOR));
    return disk.get(lba);
  }
  const mbr = sector(0);
  mbr[0x1be + 4] = fat32 ? 0x0c : 0x06;
  mbr.writeUInt32LE(PARTITION, 0x1be + 8);
  mbr.writeUInt32LE(partSize, 0x1be + 12);
  mbr.writeUInt16LE(0xaa55, 510);

  const boot = sector(PARTITION);
  boot.set([0xeb, fat32 ? 0x58 : 0x3c, 0x90]);
  boot.write('MSDOS5.0', 3);
  boot.writeUInt16LE(SECTOR, 11);
  boot[13] = perCluster;
  boot.writeUInt16LE(reserved, 14);
  boot[16] = 2;
  boot.writeUInt16LE(fat32 ? 0 : 512, 17);
  if (!fat32 && partSize <= 0xffff) boot.writeUInt16LE(partSize, 19);
  else boot.writeUInt32LE(partSize, 32);
  boot[21] = 0xf8;
  boot.writeUInt16LE(63, 24);
  boot.writeUInt16LE(255, 26);
  boot.writeUInt32LE(PARTITION, 28);
  if (fat32) {
    boot.writeUInt32LE(fatSize, 36);
    boot.writeUInt32LE(2, 44);
    boot.writeUInt16LE(1, 48);
    boot.writeUInt16LE(6, 50);
  } else boot.writeUInt16LE(fatSize, 22);
  const ext = fat32 ? 64 : 36;
  boot[ext] = 0x80;
  boot[ext + 2] = 0x29;
  boot.writeUInt32LE(0x12345678, ext + 3);
  boot.write('ITERX_SD   ', ext + 7);
  boot.write(fat32 ? 'FAT32   ' : 'FAT16   ', ext + 18);
  boot.writeUInt16LE(0xaa55, 510);

  const end = fat32 ? 0x0fffffff : 0xffff;
  function fatEntry(cluster, value) {
    const offset = cluster * width;
    const lba = fatStart + Math.floor(offset / SECTOR);
    for (const copy of [lba, lba + fatSize]) sector(copy).writeUIntLE(value, offset % SECTOR, width);
  }
  fatEntry(0, end - 7);
  fatEntry(1, end);
  let nextCluster = 2;
  function allocate(count) {
    if (!count) return 0;
    const first = nextCluster;
    nextCluster += count;
    for (let c = first; c < nextCluster; c++) fatEntry(c, c + 1 === nextCluster ? end : c + 1);
    return first;
  }

  let rootCluster = fat32 ? allocate(1) : 0;
  let dirLba = rootStart;
  for (const [i, [name, content]] of Object.entries(params.files).entries()) {
    if (i > 0 && i % 16 === 0) {
      if (fat32) {
        const continuation = allocate(1);
        fatEntry(rootCluster, continuation);
        rootCluster = continuation;
        dirLba = dataStart + (rootCluster - 2) * perCluster;
      } else dirLba++;
    }
    const bytes = Buffer.from(content);
    const first = allocate(Math.ceil(bytes.length / (perCluster * SECTOR)));
    const lba = dataStart + (first - 2) * perCluster;
    for (let pos = 0; pos < bytes.length; pos += SECTOR) bytes.copy(sector(lba + pos / SECTOR), 0, pos, pos + SECTOR);
    const dir = sector(dirLba);
    const offset = i % 16 * 32;
    const [base, extension = ''] = name.split('.');
    dir.write(base.padEnd(8) + extension.padEnd(3), offset);
    dir[offset + 11] = 0x20;
    dir.writeUInt16LE(first >>> 16, offset + 20);
    dir.writeUInt16LE(first & 0xffff, offset + 26);
    dir.writeUInt32LE(bytes.length, offset + 28);
  }
  if (fat32) {
    const info = sector(PARTITION + 1);
    info.writeUInt32LE(0x41615252, 0);
    info.writeUInt32LE(0x61417272, 484);
    info.writeUInt32LE(clusters - (nextCluster - 2), 488);
    info.writeUInt32LE(nextCluster <= clusters + 1 ? nextCluster : 0xffffffff, 492);
    info.writeUInt32LE(0xaa550000, 508);
    disk.set(PARTITION + 6, Buffer.from(boot));
    disk.set(PARTITION + 7, Buffer.from(info));
  }
  return disk;
}

const CRC7_TABLE = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let bit = 0; bit < 8; bit++) c = ((c << 1) ^ (c & 0x80 ? 0x12 : 0)) & 0xff;
  CRC7_TABLE[i] = c;
}
function crc7End(bytes, len = bytes.length) {
  let crc = 0;
  for (let i = 0; i < len; i++) crc = CRC7_TABLE[crc ^ bytes[i]];
  return crc | 1;
}
const EMPTY_REPLY = [];
const R1_0 = [0];
const R1_1 = [1];
const R1_ILLEGAL = [0x04];

const CRC16_TABLE = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  let c = i << 8;
  for (let bit = 0; bit < 8; bit++) c = ((c << 1) ^ (c & 0x8000 ? 0x1021 : 0)) & 0xffff;
  CRC16_TABLE[i] = c;
}

function crc16(bytes) {
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) {
    crc = ((crc << 8) ^ CRC16_TABLE[((crc >>> 8) ^ bytes[i]) & 0xff]) & 0xffff;
  }
  return crc;
}

function register(cmd, sdhc, totalSectors) {
  const bytes = Buffer.alloc(16);
  if (cmd === 10) {
    bytes[0] = 0x03;
    bytes.write('SDITERX', 1);
    bytes[8] = 0x10;
    bytes.writeUInt32BE(0x12345678, 9);
    bytes[14] = 0xa1; // January 2010
  } else {
    bytes.set([sdhc ? 0x40 : 0, 0x0e, 0, 0x32, 0x5b, 0x59]);
    let blockLen = 9;
    if (sdhc) bytes.writeUIntBE(totalSectors / 1024 - 1, 7, 3);
    else {
      // v1 capacity = (C_SIZE + 1) * 2^(C_SIZE_MULT + 2) * 2^READ_BL_LEN.
      let units = totalSectors / 4;
      let mult = 0;
      while (units > 4096) {
        units /= 2;
        if (mult < 7) mult++; else blockLen++;
      }
      const size = units - 1;
      bytes[5] = 0x50 | blockLen;
      bytes[6] = size >>> 10;
      bytes[7] = size >>> 2;
      bytes[8] = (size & 3) << 6;
      bytes[9] = mult >>> 1;
      bytes[10] = (mult & 1) << 7;
    }
    bytes[10] |= 0x7f; // single-block erase, SECTOR_SIZE = 127
    bytes[11] = 0x80;
    bytes[12] = 0x08 | (blockLen >>> 2); // R2W_FACTOR = 2
    bytes[13] = (blockLen & 3) << 6;
  }
  bytes[15] = crc7End(bytes.subarray(0, 15));
  return bytes;
}

const insertedParam = { inserted: flag(true) };
export const sdCard = {
  type: 'sd-card', chips: ['SD', 'SDHC', 'MicroSD', 'TF-CARD'],
  needs: ['spi'], pins: ['mosi', 'sck', 'cs'], optionalPins: ['miso', 'cd'],
  params: { format: oneOf(['fat32', 'fat16', 'raw'], 'fat32'), sizeMb: int(16, 4096, 64),
    files: any({}), isSdhc: flag(true), ...insertedParam },
  checkParams,
  actions: ['set'],
  setParams: inputs(insertedParam, { inserted: [null, 'Whether an SD card is inserted in the slot.'] }),
  observations: observe({
    boolean: 'inserted initialized sdhc', string: 'format',
    number: 'capacityBytes sectorsRead sectorsWritten dirtySectors lastCmd unmodeled',
  }, { capacityBytes: 'B' }),
  create(io) {
    const { format, sizeMb, isSdhc } = io.params;
    const total = sizeMb * 2048;
    const disk = makeDisk(io.params);
    const dirty = new Set();
    let { inserted } = io.params;
    let initialized = false, sdhc = false, appCmd = false, checkCrc = false;
    let sectorsRead = 0, sectorsWritten = 0, lastCmd = -1, unmodeled = 0;
    const frame = [];
    let reply = EMPTY_REPLY, pos = 0;
    let readLba = null, write = null;

    function queue(bytes) { reply = bytes; pos = 0; }
    function reset() {
      frame.length = 0;
      queue(EMPTY_REPLY);
      readLba = null;
      write = null;
      initialized = sdhc = appCmd = checkCrc = false;
    }
    const sectorPkt = new Uint8Array(SECTOR + 4);
    function dataPacket(data, prefix = null) {
      const crc = crc16(data);
      const len = data.length;
      if (len === SECTOR) {
        let off = 0;
        if (prefix !== null) sectorPkt[off++] = prefix;
        sectorPkt[off++] = 0xfe;
        sectorPkt.set(data, off);
        off += len;
        sectorPkt[off++] = crc >>> 8;
        sectorPkt[off++] = crc & 0xff;
        return sectorPkt.subarray(0, off);
      }
      const out = new Uint8Array(len + 3 + (prefix !== null ? 1 : 0));
      let off = 0;
      if (prefix !== null) out[off++] = prefix;
      out[off++] = 0xfe;
      out.set(data, off);
      off += len;
      out[off++] = crc >>> 8;
      out[off++] = crc & 0xff;
      return out;
    }
    function illegal() { unmodeled++; queue(R1_ILLEGAL); }
    function command() {
      const cmd = frame[0] & 63;
      const arg = ((frame[1] << 24) | (frame[2] << 16) | (frame[3] << 8) | frame[4]) >>> 0;
      const r1 = initialized ? 0 : 1;
      lastCmd = cmd;
      if (checkCrc && frame[5] !== crc7End(frame, 5)) { queue([r1 | 8]); return; }
      const app = appCmd;
      appCmd = false;
      if (cmd === 0) { reset(); queue(R1_1); return; }
      if (app) {
        if (cmd === 41) {
          initialized = true;
          sdhc = Boolean(arg & 0x40000000) && isSdhc;
          queue(R1_0);
        } else if (cmd === 23 || cmd === 42) queue([r1]);
        else illegal();
        return;
      }
      switch (cmd) {
        case 1: initialized = true; sdhc = false; queue(R1_0); break;
        case 8: queue([1, 0, 0, (arg >>> 8) & 15, arg & 255]); break;
        case 55: appCmd = true; queue([r1]); break;
        case 58: queue([r1, (initialized ? 0x80 : 0) | (sdhc ? 0x40 : 0), 0xff, 0x80, 0]); break;
        case 59: checkCrc = Boolean(arg & 1); queue([r1]); break;
        case 12: readLba = null; queue([0xff, 0]); break;
        case 13: queue([0, 0]); break;
        case 16: queue([arg === SECTOR ? 0 : 0x40]); break;
        case 9: case 10: queue(dataPacket(register(cmd, sdhc, total), 0)); break;
        case 17: case 18: case 24: case 25: {
          const lba = sdhc ? arg : arg >>> 9;
          if (!initialized) { queue([1]); break; }
          if (lba >= total) { queue([0x40]); break; }
          if (cmd === 17) {
            queue(dataPacket(disk.get(lba) ?? blank, 0));
            sectorsRead++;
          } else {
            queue([0]);
            if (cmd === 18) readLba = lba;
            else write = { lba, multi: cmd === 25, block: null, used: 0 };
          }
          break;
        }
        default: illegal();
      }
    }
    function writeByte(b) {
      if (!write.block) {
        if (write.multi && b === 0xfd) write = null;
        else if (b === (write.multi ? 0xfc : 0xfe)) {
          write.block = Buffer.alloc(SECTOR + 2);
          write.used = 0;
        }
        return;
      }
      write.block[write.used++] = b;
      if (write.used < SECTOR + 2) return;
      const data = write.block.subarray(0, SECTOR);
      let token = 0x05;
      if (write.lba >= total) token = 0x0d;
      else if (checkCrc && write.block.readUInt16BE(SECTOR) !== crc16(data)) token = 0x0b;
      else {
        disk.set(write.lba, Buffer.from(data));
        dirty.add(write.lba);
        write.lba++;
        sectorsWritten++;
        io.mark();
      }
      queue([token, 0x00]); // idle 0xff follows the busy byte
      write.block = null;
      if (!write.multi) write = null;
    }
    function next() {
      if (!inserted) return 0xff;
      if (pos < reply.length) return reply[pos];
      if (readLba !== null && !frame.length) return readLba < total ? 0xfe : 0x08;
      return 0xff;
    }
    io.spi({
      clock: { cpol: 'auto', cpha: 'cpol' }, next,
      select(on) {
        if (on) return;
        frame.length = 0;
        queue([]);
        if (write?.multi) write.block = null;
        else write = null;
      },
      byte(b, mode) {
        if (!inserted) return undefined; // floating MISO reads 0xff on an idle bus
        if (mode != null && mode !== 0 && mode !== 3) {
          unmodeled++;
          io.mark();
          return 0xff;
        }
        const out = next();
        // CMD12 can arrive on MOSI while the card is still shifting data out.
        if (frame.length || (readLba !== null && b === 0x4c)) {
          if (pos < reply.length) pos++;
          frame.push(b);
          if (frame.length === 6) {
            command();
            frame.length = 0;
            io.mark();
          }
        } else if (pos < reply.length) pos++;
        else if (readLba !== null) {
          if (readLba >= total) readLba = null;
          else {
            queue(dataPacket(disk.get(readLba) ?? blank));
            readLba++;
            pos = 1; // token was just clocked
            sectorsRead++;
            io.mark();
          }
        } else if (write) writeByte(b);
        else if ((b & 0xc0) === 0x40) frame.push(b);
        return out;
      },
    });
    const detect = () => { if (io.has('cd')) io.drive('cd', inserted ? 0 : 1); };
    detect();
    return {
      state: () => ({ inserted, format, capacityBytes: total * SECTOR, initialized, sdhc,
        sectorsRead, sectorsWritten, dirtySectors: dirty.size, lastCmd, unmodeled }),
      power(on) { reset(); lastCmd = -1; if (on) detect(); io.mark(); },
      actions: { set(args) {
        if (args.inserted === undefined || inserted === args.inserted) return;
        inserted = args.inserted;
        reset(); lastCmd = -1;
        detect(); io.mark();
      } },
    };
  },
};

export default sdCard;
