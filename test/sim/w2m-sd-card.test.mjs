/**
 * [INPUT]: sd-card, circuit/world SPI and GPIO, UNO acceptance sketch using SD@1.3.0.
 * [OUTPUT]: Offline checks of SPI packets, media geometry and lifecycle, plus gated firmware tests.
 * [POS]: Wave 2 SD card acceptance with test-local device registration.
 * [PROTOCOL]: SD Physical Layer Simplified Specification v3.01 §§4.5, 5.1–5.3, 7.2–7.3;
 * Microsoft FAT Specification (August 30, 2005) §§3–6.
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';
import { DEVICE_TYPES } from '../../src/sim/devices/index.mjs';
import defaultCard, { sdCard } from '../../src/sim/devices/input/sd-card.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const temporarilyRegistered = [];
before(() => {
  if (!DEVICE_TYPES.has(sdCard.type)) {
    DEVICE_TYPES.set(sdCard.type, sdCard);
    temporarilyRegistered.push(sdCard.type);
  }
});
after(() => {
  for (const type of temporarilyRegistered) DEVICE_TYPES.delete(type);
  temporarilyRegistered.length = 0;
});

const pins = { mosi: 'D11', miso: 'D12', sck: 'D13', cs: 'D10', cd: 'D8' };
const device = (params) => ({ id: 'sd', type: 'sd-card', pins, ...params });
const circuit = (params) => loadCircuit({ devices: [device(params)] });
async function card(params, mode = 0) {
  const port = new McuPort({ engine: 'fixture', caps: ['spi', 'edges', 'gpio-in', 'gpio-out'],
    resolve: (pin) => pin, buses: { spi: 1 }, hw: { nowUs: () => 0, input() {}, spiIndex: () => 0 } });
  port.powered = true;
  const world = createWorld({ port, circuit: await circuit(params) });
  const select = (on) => port.driver(pins.cs, on ? 0 : 1, null);
  select(false);
  port.driver(pins.sck, 0, null);
  select(true);
  const spi = port.spiBus(pins.sck, pins.mosi);
  const byte = (value = 0xff) => spi.transfer(value, { mode, duplex: true });
  return {
    port, select, byte, read: (n) => Buffer.from(Array.from({ length: n }, () => byte())),
    send(args) { world.send({ device: 'sd', ...args }); world.pump(); },
    state: () => world.report().sd.state,
  };
}

// Polynomial long division, shared by the independent wire checks for CRC7 and CRC16.
function remainder(bytes, width, polynomial) {
  let r = 0;
  for (const byte of bytes) {
    for (let mask = 128; mask; mask >>= 1) {
      r = r * 2 + Number((byte & mask) !== 0);
      if (r >= 2 ** width) r ^= polynomial;
    }
  }
  for (let i = 0; i < width; i++) {
    r *= 2;
    if (r >= 2 ** width) r ^= polynomial;
  }
  return r;
}
const crc7End = (bytes) => 2 * remainder(bytes, 7, 0x89) + 1;
const crc16 = (bytes) => remainder(bytes, 16, 0x11021);
function frame(cmd, arg = 0) {
  const head = Buffer.alloc(5);
  head[0] = 0x40 | cmd;
  head.writeUInt32BE(arg, 1);
  return [...head, crc7End(head)];
}
function command(c, cmd, arg, length = 1) {
  for (const b of frame(cmd, arg)) c.byte(b);
  return [...c.read(length)];
}
function init(c, hcs = true) {
  assert.deepEqual(command(c, 0), [1]);
  assert.deepEqual(command(c, 55), [1]);
  c.select(false); c.select(true);
  assert.deepEqual(command(c, 41, hcs ? 0x40000000 : 0), [0]);
}
function packet(c, size) {
  assert.equal(c.byte(), 0xfe, 'data start');
  const data = c.read(size);
  assert.equal(c.read(2).readUInt16BE(), crc16(data), 'wire CRC16');
  return data;
}
function sector(c, arg) {
  assert.deepEqual(command(c, 17, arg), [0]);
  return packet(c, 512);
}
function writeData(c, token, data, checksum = crc16(data)) {
  c.byte(token);
  for (const b of data) c.byte(b);
  c.byte(checksum >>> 8); c.byte(checksum & 255);
  return [...c.read(3)];
}
const zeros = Buffer.alloc(512);
const pattern = Buffer.from(Array.from({ length: 512 }, (_, i) => i & 255));

test('catalog, JSON state, required pins and inserted stimulus contract', async () => {
  assert.equal(defaultCard, sdCard);
  const def = DEVICE_TYPES.get('sd-card');
  assert.deepEqual(def.chips, ['SD', 'SDHC', 'MicroSD', 'TF-CARD']);
  assert.equal(def.chipsBy, undefined); // one shared card protocol
  assert.deepEqual(def.needs, ['spi']);
  assert.deepEqual(def.pins, ['mosi', 'sck', 'cs']);
  assert.deepEqual(def.optionalPins, ['miso', 'cd']);
  assert.deepEqual(def.actions, ['set']);
  for (const action of def.actions.filter((a) => a !== 'set')) assert.equal(typeof def.validate[action], 'function');
  assert.deepEqual(Object.keys(def.setParams), ['inserted']);
  assert.equal(def.setParams.inserted.type, 'boolean');
  assert.equal(def.setParams.inserted.unit, null);
  assert.ok(def.setParams.inserted.description);
  const state = (await card()).state();
  assert.deepEqual(state, { inserted: true, format: 'fat32', capacityBytes: 67108864,
    initialized: false, sdhc: false, sectorsRead: 0, sectorsWritten: 0, dirtySectors: 0, lastCmd: -1, unmodeled: 0 });
  assert.deepEqual(JSON.parse(JSON.stringify(state)), state);
  assert.deepEqual(def.observations.map((o) => o.path).sort(), Object.keys(state).sort());
  for (const { path, type } of def.observations) assert.equal(typeof state[path], type);
  await circuit({ pins: { mosi: 'D11', cs: 'D10', sck: 'D13' } });
  await assert.rejects(loadCircuit({ devices: [device({})], stimuli: [{ device: 'sd', action: 'set', inserted: 1 }] }),
    { code: 'SIM_CIRCUIT_INVALID' });
});

test('initialization, OCR, APP_CMD scope, illegal commands and incomplete CS frames', async () => {
  const c = await card();
  for (const b of [0xff, 0, 0x80, 0x40, 0x01]) assert.equal(c.byte(b), 0xff);
  c.select(false);
  for (const b of frame(41)) assert.equal(c.byte(b), 0xff);
  c.select(true);
  assert.deepEqual(command(c, 58, 0, 5), [1, 0, 0xff, 0x80, 0]);
  assert.deepEqual(command(c, 8, 0x1aa, 5), [1, 0, 0, 1, 0xaa]);
  assert.deepEqual(command(c, 8, 0x294, 5), [1, 0, 0, 2, 0x94]);
  init(c);
  assert.deepEqual(command(c, 58, 0, 5), [0, 0xc0, 0xff, 0x80, 0]);
  assert.deepEqual(command(c, 16, 512), [0]);
  assert.deepEqual(command(c, 16, 256), [0x40]);
  assert.deepEqual(command(c, 13, 0, 2), [0, 0]);
  assert.deepEqual(command(c, 55), [0]);
  assert.deepEqual(command(c, 23, 10), [0]);
  assert.deepEqual(command(c, 55), [0]);
  assert.deepEqual(command(c, 42, 0), [0]);
  for (const cmd of [23, 41, 63]) assert.deepEqual(command(c, cmd), [4]);
  assert.deepEqual(command(c, 55), [0]);
  assert.deepEqual(command(c, 13), [4], 'unknown ACMD13 cannot execute CMD13');
  assert.equal(c.state().unmodeled, 4);
  assert.equal(c.state().lastCmd, 13);
  assert.deepEqual(command(c, 0), [1]);
  assert.equal(c.state().sdhc, false);
  assert.deepEqual(command(c, 17, 0), [1]);
  assert.deepEqual(command(c, 1), [0]);
  assert.deepEqual(command(c, 58, 0, 5), [0, 0x80, 0xff, 0x80, 0]);
});

test('ESP32 sd_diskio SPI init: CMD59 returns R1 idle=1 before init and ACMD42 clears card-detect pullup', async () => {
  const c = await card({ format: 'fat32', files: { 'TRACKS.CSV': '04A1B2C3,01,MILES BLUE,24,110,235\n' } });
  // Step 1-2: GO_IDLE_STATE enters idle state (R1 = 0x01)
  assert.deepEqual(command(c, 0), [1]);
  // Step 3: Arduino-ESP32 sd_diskio sends CMD59(1) while still in idle state; SD Spec §7.3.1.3 requires R1 = 0x01
  assert.deepEqual(command(c, 59, 1), [1]);
  // Step 4: SEND_IF_COND + READ_OCR + ACMD41(HCS) + READ_OCR with CRC7 enabled
  assert.deepEqual(command(c, 8, 0x1aa, 5), [1, 0, 0, 1, 0xaa]);
  assert.deepEqual(command(c, 58, 0, 5), [1, 0, 0xff, 0x80, 0]);
  assert.deepEqual(command(c, 55), [1]);
  c.select(false); c.select(true);
  assert.deepEqual(command(c, 41, 0x40000000), [0]);
  assert.deepEqual(command(c, 58, 0, 5), [0, 0xc0, 0xff, 0x80, 0]);
  // Step 5: Arduino-ESP32 sd_diskio sends ACMD42(0) (SET_CLR_CARD_DETECT) and expects R1 = 0x00
  assert.deepEqual(command(c, 55), [0]);
  c.select(false); c.select(true);
  assert.deepEqual(command(c, 42, 0), [0]);
  // Once initialized, CMD59 returns R1 = 0x00
  assert.deepEqual(command(c, 59, 1), [0]);
  // Step 7: SEND_CSD + MBR read succeed with zero unmodeled commands
  assert.deepEqual(command(c, 9), [0]);
  packet(c, 16);
  const mbr = sector(c, 0);
  assert.equal(mbr.readUInt16LE(510), 0xaa55);
  assert.equal(c.state().initialized, true);
  assert.equal(c.state().sdhc, true);
  assert.equal(c.state().unmodeled, 0);
});

test('CSD capacity, CID identity, register CRC7 and data CRC16', async () => {
  assert.equal(frame(0)[5], 0x95);
  assert.equal(frame(8, 0x1aa)[5], 0x87);
  assert.equal(crc16(Buffer.alloc(512, 0xff)), 0x7fa1);
  for (const [sizeMb, hcs, isSdhc] of [[64, true, true], [17, false, true], [1025, true, false], [4095, true, true]]) {
    const c = await card({ format: 'raw', sizeMb, isSdhc });
    init(c, hcs);
    assert.deepEqual(command(c, 9), [0]);
    const csd = packet(c, 16);
    assert.equal(csd[15], crc7End(csd.subarray(0, 15)));
    let bytes;
    if (hcs && isSdhc) {
      assert.equal(csd[0], 0x40);
      assert.equal(csd[5] & 15, 9);
      bytes = (csd.readUIntBE(7, 3) + 1) * 512 * 1024;
    } else {
      assert.equal(csd[0], 0);
      const size = ((csd[6] & 3) << 10) | (csd[7] << 2) | (csd[8] >>> 6);
      const mult = ((csd[9] & 3) << 1) | (csd[10] >>> 7);
      bytes = (size + 1) * 2 ** (mult + 2 + (csd[5] & 15));
    }
    assert.equal(bytes, sizeMb * 2 ** 20);
    assert.equal(c.state().sdhc, hcs && isSdhc);
    assert.deepEqual(command(c, 10), [0]);
    const cid = packet(c, 16);
    assert.equal(cid[0], 3);
    assert.equal(cid.toString('ascii', 1, 8), 'SDITERX');
    assert.equal(cid[8], 0x10);
    assert.equal(cid[15], crc7End(cid.subarray(0, 15)));
    assert.equal(c.state().unmodeled, 0);
  }
});

test('single writes, optional CRC checking, byte addressing, range and write accounting', async () => {
  const c = await card({ format: 'raw' }, 3);
  init(c, false);
  assert.deepEqual(command(c, 59, 1), [0]);
  const bad = frame(17, 512); bad[5] ^= 2;
  bad.forEach((b) => c.byte(b));
  assert.equal(c.byte(), 8);
  assert.deepEqual(command(c, 24, 512), [0]);
  assert.deepEqual(writeData(c, 0xfe, pattern, 0), [0x0b, 0, 0xff]);
  assert.deepEqual(sector(c, 512), zeros);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(command(c, 24, 512), [0]);
    assert.equal(c.byte(), 0xff);
    assert.deepEqual(writeData(c, 0xfe, pattern), [5, 0, 0xff]);
  }
  assert.deepEqual(command(c, 59, 0), [0]);
  init(c, true);
  assert.deepEqual(sector(c, 1), pattern);
  assert.deepEqual(sector(c, 512), zeros);
  for (const cmd of [17, 18, 24, 25]) assert.deepEqual(command(c, cmd, 0xffffffff), [0x40]);
  assert.equal(c.state().sectorsRead, 3);
  assert.equal(c.state().sectorsWritten, 2);
  assert.equal(c.state().dirtySectors, 1);
  assert.equal(c.state().unmodeled, 0);
});

test('multiple blocks, deselect between blocks, stop tokens, in-flight CMD12 and end of media', async () => {
  const c = await card({ format: 'raw', sizeMb: 16 });
  init(c);
  const last = 32767;
  const tail = Buffer.alloc(512, 0x4c);
  assert.deepEqual(command(c, 25, last - 1), [0]);
  assert.deepEqual(writeData(c, 0xfc, pattern), [5, 0, 0xff]);
  c.select(false); c.select(true);
  assert.deepEqual(writeData(c, 0xfc, tail), [5, 0, 0xff]);
  assert.deepEqual(writeData(c, 0xfc, zeros), [0x0d, 0, 0xff]);
  c.byte(0xfd);
  assert.deepEqual(command(c, 18, last - 1), [0]);
  assert.deepEqual(packet(c, 512), pattern);
  c.select(false); c.select(true);
  assert.deepEqual(packet(c, 512), tail);
  assert.equal(c.byte(), 8, 'out-of-range data error token');
  assert.deepEqual(command(c, 18, last - 1), [0]);
  assert.deepEqual(packet(c, 512), pattern);
  assert.deepEqual(command(c, 12, 0, 2), [0xff, 0]);
  assert.equal(c.byte(), 0xff);
  assert.equal(c.state().sectorsRead, 3);
  assert.deepEqual(command(c, 18, last), [0]);
  assert.deepEqual([...c.read(2)], [0xfe, 0x4c]);
  assert.deepEqual(command(c, 12, 0, 2), [0xff, 0]);
  assert.deepEqual([...c.read(3)], [255, 255, 255]);
  assert.equal(c.state().sectorsWritten, 2);
  assert.equal(c.state().unmodeled, 0);
});

test('removal, power cycles and CS aborts retain committed sectors and discard partial writes', async () => {
  const c = await card({ format: 'raw', inserted: false });
  assert.equal(c.port.level(pins.cd), 1);
  assert.deepEqual(command(c, 0), [255]);
  assert.equal(c.state().lastCmd, -1);
  c.send({ action: 'set', inserted: true });
  assert.equal(c.port.level(pins.cd), 0);
  init(c);
  assert.deepEqual(command(c, 24, 42), [0]);
  assert.deepEqual(writeData(c, 0xfe, pattern), [5, 0, 255]);
  for (const kind of ['select', 'remove', 'power']) {
    assert.deepEqual(command(c, 24, 42), [0]);
    c.byte(0xfe);
    for (let i = 0; i < 513; i++) c.byte(0xaa);
    if (kind === 'select') { c.select(false); c.select(true); }
    else {
      if (kind === 'remove') {
        c.send({ action: 'set', inserted: false });
        assert.equal(c.port.level(pins.cd), 1);
        c.send({ action: 'set', inserted: true });
      } else {
        c.send({ power: false });
        assert.deepEqual(command(c, 0), [255]);
        c.send({ power: true });
      }
      assert.equal(c.port.level(pins.cd), 0);
      assert.equal(c.state().initialized, false);
      init(c);
    }
    assert.deepEqual(sector(c, 42), pattern);
  }
  assert.equal(c.state().sectorsWritten, 1);
  assert.equal(c.state().unmodeled, 0);
});

test('wrong SPI modes count unmodeled, GPIO bit-banging returns consecutive R7 bytes', async () => {
  for (const mode of [1, 2]) {
    const c = await card({}, mode);
    assert.equal(c.byte(0x40), 255);
    assert.equal(c.state().unmodeled, 1);
    assert.equal(c.state().lastCmd, -1);
  }
  const c = await card();
  const xfer = (b) => {
    let out = 0;
    for (let mask = 128; mask; mask >>= 1) {
      c.port.driver(pins.mosi, Number((b & mask) !== 0), null);
      c.port.driver(pins.sck, 1, null);
      out = out * 2 + c.port.level(pins.miso);
      c.port.driver(pins.sck, 0, null);
    }
    return out;
  };
  assert.deepEqual(frame(8, 0x1aa).map(xfer), Array(6).fill(255));
  assert.deepEqual(Array.from({ length: 6 }, () => xfer(255)), [1, 0, 0, 1, 0xaa, 255]);
  assert.equal(c.state().unmodeled, 0);
});

for (const format of ['fat32', 'fat16']) {
  test(`${format} BPB, mirrored FATs and seeded files across root and data clusters`, async () => {
    const fat32 = format === 'fat32';
    const seed = 'hello 世界\n'.repeat(450);
    const files = { 'SEED.TXT': seed, EMPTY: '' };
    for (let i = 2; i < 17; i++) files[`F${i}.TXT`] = `line ${i}`;
    const c = await card({ format, files });
    init(c);
    const mbr = sector(c, 0);
    assert.equal(mbr.readUInt16LE(510), 0xaa55);
    assert.equal(mbr[446], 0);
    assert.equal(mbr[450], fat32 ? 0x0c : 6);
    const start = mbr.readUInt32LE(454);
    const partSize = mbr.readUInt32LE(458);
    assert.equal(start, 2048);
    assert.equal(partSize, 131072 - start);
    const boot = sector(c, start);
    assert.equal(boot[0], 0xeb);
    assert.equal(boot[2], 0x90);
    assert.equal(boot.toString('ascii', 3, 11), 'MSDOS5.0');
    assert.equal(boot.readUInt16LE(510), 0xaa55);
    assert.equal(boot.readUInt16LE(11), 512);
    assert.equal(boot.readUInt32LE(28), start);
    assert.equal(boot.readUInt32LE(32), partSize);
    const spc = boot[13];
    const reserved = boot.readUInt16LE(14);
    const rootEntries = boot.readUInt16LE(17);
    const fat16Size = boot.readUInt16LE(22);
    assert.equal(spc, fat32 ? 1 : 4);
    assert.equal(reserved, fat32 ? 32 : 4);
    assert.equal(boot[16], 2);
    assert.equal(rootEntries, fat32 ? 0 : 512);
    if (fat32) assert.equal(fat16Size, 0);
    const fatSize = fat16Size || boot.readUInt32LE(36);
    if (fat32) assert.equal(fatSize, Math.ceil((partSize + 2) * 4 / 512));
    const fat = start + reserved;
    const root = fat + 2 * fatSize;
    const data = root + rootEntries / 16;
    const clusters = Math.floor((partSize + start - data) / spc);
    assert.ok(fat32 ? clusters >= 65525 : clusters >= 4085 && clusters < 65525);
    const label = fat32 ? 71 : 43;
    assert.equal(boot.toString('ascii', label, label + 19), 'ITERX_SD   ' + (fat32 ? 'FAT32   ' : 'FAT16   '));
    const firstFat = sector(c, fat);
    assert.deepEqual(sector(c, fat + fatSize), firstFat);
    const width = fat32 ? 4 : 2;
    const entry = (cluster) => firstFat.readUIntLE(cluster * width, width);
    const end = fat32 ? 0x0fffffff : 0xffff;
    assert.equal(entry(0), end - 7);
    assert.equal(entry(1), end);
    let nextDirSector = root + 1;
    if (fat32) {
      assert.equal(boot.readUInt32LE(44), 2);
      const continuation = entry(2);
      assert.ok(continuation > 3 && continuation < clusters + 2);
      assert.equal(entry(continuation), end);
      nextDirSector = data + (continuation - 2) * spc;
      assert.deepEqual(sector(c, start + boot.readUInt16LE(50)), boot);
      const info = sector(c, start + boot.readUInt16LE(48));
      const allocated = 2 + 15 + Math.ceil(Buffer.byteLength(seed) / 512);
      assert.equal(info.readUInt32LE(0), 0x41615252);
      assert.equal(info.readUInt32LE(484), 0x61417272);
      assert.equal(info.readUInt32LE(488), clusters - allocated);
      assert.equal(info.readUInt32LE(492), 2 + allocated);
      assert.equal(info.readUInt32LE(508), 0xaa550000);
      assert.deepEqual(sector(c, start + 7), info);
    }
    const dir = Buffer.concat([sector(c, root), sector(c, nextDirSector)]);
    for (const [i, [name, content]] of Object.entries(files).entries()) {
      const offset = i * 32;
      const [base, ext = ''] = name.split('.');
      assert.equal(dir.toString('ascii', offset, offset + 11), base.padEnd(8) + ext.padEnd(3));
      assert.equal(dir[offset + 11], 0x20);
      const size = dir.readUInt32LE(offset + 28);
      assert.equal(size, Buffer.byteLength(content));
      let cluster = dir.readUInt16LE(offset + 26) + dir.readUInt16LE(offset + 20) * 65536;
      if (i === 0) assert.equal(cluster, fat32 ? 3 : 2);
      if (!size) { assert.equal(cluster, 0); continue; }
      const contents = [];
      for (let pos = 0; pos < size; pos += spc * 512) {
        assert.ok(cluster >= 2 && cluster < end);
        for (let s = 0; s < spc; s++) contents.push(sector(c, data + (cluster - 2) * spc + s));
        cluster = entry(cluster);
      }
      assert.equal(cluster, end);
      assert.deepEqual(Buffer.concat(contents).subarray(0, size), Buffer.from(content));
    }
    assert.equal(dir[17 * 32], 0, 'directory terminator');
    assert.equal(c.state().dirtySectors, 0, 'formatting and seeding are the initial media');
    assert.equal(c.state().unmodeled, 0);
  });
}

test('FAT32 minimum, FAT16 capacity extremes, invalid seeds and full FAT16 root', async () => {
  await assert.rejects(circuit({ format: 'fat32', sizeMb: 33 }), /65525/);
  await circuit({ format: 'fat32', sizeMb: 34 });
  for (const sizeMb of [16, 256, 4096]) {
    const c = await card({ format: 'fat16', sizeMb });
    init(c);
    const boot = sector(c, 2048);
    const size = boot.readUInt16LE(19) || boot.readUInt32LE(32);
    assert.equal(size, sizeMb * 2048 - 2048);
    const clusters = Math.floor((size - 4 - 32 - 2 * boot.readUInt16LE(22)) / boot[13]);
    assert.ok(clusters >= 4085 && clusters < 65525);
    assert.deepEqual(sector(c, sizeMb * 2048 - 1), zeros);
  }
  for (const files of [null, [], { 'TOO.LONG': '' }, { 'bad.txt': '' }, { A: 7 }, { 'A/B.TXT': '' }])
    await assert.rejects(circuit({ files }), { code: 'SIM_CIRCUIT_INVALID' });
  await assert.rejects(circuit({ format: 'raw', files: { A: 'abc' } }), /formatted disk/);
  const files = Object.fromEntries(Array.from({ length: 512 }, (_, i) => [`F${i}`, '']));
  await circuit({ format: 'fat16', files });
  await assert.rejects(circuit({ format: 'fat16', files: { ...files, EXTRA: '' } }), /512 entries/);
  await assert.rejects(circuit({ format: 'fat16', sizeMb: 16, files: { FULL: 'x'.repeat(16 * 2 ** 20) } }), /capacity/);
});

for (const format of ['fat32', 'fat16']) {
  test(`UNO SD@1.3.0 mounts ${format}, reads SEED.TXT and writes and reopens LOG.TXT`,
    { skip: process.env.ITERB_E2E !== '1' }, async () => {
      const ctx = await createContext({ quiet: true });
      const r = await simulate(ctx, {
        sketch: fileURLToPath(new URL('./sketches/w2m_sd_card/', import.meta.url)),
        fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', lockedLibraries: ['SD@1.3.0'],
        circuit: { devices: [device({ format, files: { 'SEED.TXT': 'ITERX_SEED_42' } })] },
        duration: '8s', until: 'W2M done',
      });
      assert.equal(r.stoppedBy, 'until', r.serial);
      assert.deepEqual(r.serial.trim().split(/\r?\n/), ['seed ITERX_SEED_42', 'log WAVE2_OK_99', 'W2M done']);
      const { state, level } = r.devices.sd;
      assert.equal(level, 'device');
      assert.equal(state.initialized, true);
      assert.ok(state.sectorsRead > 0);
      assert.ok(state.sectorsWritten > 0);
      assert.equal(state.unmodeled, 0);
    });
}
