/**
 * [INPUT] SPI mode 0/3 frames, optional active-low WP/HOLD, virtual clock and byte stimuli.
 * [OUTPUT] w25qxx, W25QXX_MODELS and the default SPI NOR device definition.
 * [POS] Standard SPI interface of the Winbond W25Q16/32/64/128 family.
 * [PROTOCOL] Winbond "W25Q64JV: 3V 64M-BIT SERIAL FLASH MEMORY WITH DUAL/QUAD SPI",
 * Revision K (March 10, 2021), §§6–8 (SPI modes, status registers, ID and instructions).
 * Models the single-lane instruction subset. SFDP reads return erased bytes.
 */
import { any, chipsByParam, flag, inputs, int, observe, oneOf } from '../define.mjs';

export const W25QXX_MODELS = {
  w25q80: { size: 2 ** 20, jedec: [0xef, 0x40, 0x14], devId: 0x13, chips: ['W25Q80', 'W25Q80DV', 'W25Q80BV'] },
  w25q16: { size: 2 ** 21, jedec: [0xef, 0x40, 0x15], devId: 0x14, chips: ['W25Q16', 'W25Q16JV', 'W25Q16BV'] },
  w25q32: { size: 2 ** 22, jedec: [0xef, 0x40, 0x16], devId: 0x15, chips: ['W25Q32', 'W25Q32JV', 'W25Q32FV'] },
  w25q64: { size: 2 ** 23, jedec: [0xef, 0x40, 0x17], devId: 0x16, chips: ['W25Q64', 'W25Q64JV', 'W25Q64FV'] },
  w25q128: { size: 2 ** 24, jedec: [0xef, 0x40, 0x18], devId: 0x17, chips: ['W25Q128', 'W25Q128JV', 'W25Q128FV'] },
};
const maxAddress = Object.fromEntries(Object.entries(W25QXX_MODELS).map(([k, v]) => [k, v.size - 1]));
const eraseSize = new Map([[0x20, 4096], [0x52, 32768], [0xd8, 65536]]);
const addressed = new Set([0x03, 0x0b, 0x02, 0x90, 0x5a, ...eraseSize.keys()]);
const statusWrite = new Map([[0x01, 0], [0x31, 1], [0x11, 2]]);
const commands = new Set([0x06, 0x04, 0x50, 0x05, 0x35, 0x15, ...statusWrite.keys(),
  0x9f, 0x90, 0xab, 0xb9, 0x4b, 0x5a, 0x03, 0x0b, 0x02, ...eraseSize.keys(), 0xc7, 0x60, 0x66, 0x99]);
const literal = (v) => typeof v === 'string' && /^(?:0x[0-9a-f]+|\d+)$/i.test(v.trim()) ? Number(v) : v;

export const w25qxx = {
  type: 'w25qxx',
  ...chipsByParam('model', W25QXX_MODELS),
  needs: ['spi'], pins: ['mosi', 'sck', 'cs'], optionalPins: ['miso', 'wp', 'hold'],
  params: {
    model: oneOf(Object.keys(W25QXX_MODELS), 'w25q64'), persist: flag(true), data: any({}),
    programUs: int(0, 100000, 500), eraseUs: int(0, 500000, 1000),
  },
  checkParams({ data, model }) {
    if (!data || typeof data !== 'object') return 'data must contain address/byte pairs';
    for (const [k, v] of Object.entries(data)) {
      const addr = literal(k), byte = literal(v);
      if (!Number.isInteger(addr) || addr < 0 || addr > maxAddress[model]) return 'data address outside selected flash';
      if (!Number.isInteger(byte) || byte < 0 || byte > 255) return 'data value must be a byte';
    }
    return null;
  },
  actions: ['set'],
  setParams: inputs({ address: int(0, 0xffffff), value: int(0, 255) }, {
    address: [null, 'Flash byte address.', { encoding: 'hex', maxBy: { param: 'model', values: maxAddress } }],
    value: [null, 'Replacement byte at the selected address.', { encoding: 'hex' }],
  }),
  observations: observe({ string: 'model', array: 'jedecId', boolean: 'busy wel powerDown',
    number: 'sizeBytes pageSize sr1 sr2 sr3 reads writes erases allocatedPages ignored unmodeled' },
  { sizeBytes: 'B', pageSize: 'B' }),
  create(io) {
    const { model, data, persist, programUs, eraseUs } = io.params;
    const { size, jedec, devId } = W25QXX_MODELS[model];
    const uid = [0x57, 0x32, 0x35, 0x51, ...jedec, devId];
    const pages = new Map();
    let lastPageIdx = -1; let lastPage = null;
    const read = (addr) => {
      const idx = addr >>> 8;
      if (idx !== lastPageIdx) { lastPageIdx = idx; lastPage = pages.get(idx) ?? null; }
      return lastPage ? lastPage[addr & 255] : 255;
    };
    function put(addr, value) {
      const index = addr >>> 8;
      let page = index === lastPageIdx ? lastPage : pages.get(index);
      if (!page) {
        if (value === 255) return;
        page = new Uint8Array(256).fill(255);
        pages.set(index, page);
        if (index === lastPageIdx) lastPage = page;
      }
      page[addr & 255] = value;
      if (value === 255 && page.every(b => b === 255)) {
        pages.delete(index);
        if (index === lastPageIdx) lastPage = null;
      }
    }
    function initialize() {
      pages.clear();
      lastPageIdx = -1; lastPage = null;
      for (const [k, v] of Object.entries(data)) put(literal(k), literal(v));
    }
    initialize();

    const saved = [0, 0, 0x60]; // Power-on profile: standard SPI, 25% drive strength.
    let sr = [...saved], wel = false, volatileEnable = false, resetEnable = false, powerDown = false;
    let reads = 0, writes = 0, erases = 0, ignored = 0, unmodeled = 0;
    let cancel = null;
    let op, count, addr, staged;
    function clearFrame() {
      op = null;
      count = addr = 0;
      staged = null;
    }
    clearFrame();
    function reset() {
      cancel?.();
      cancel = null;
      sr = [...saved];
      wel = volatileEnable = resetEnable = powerDown = false;
      clearFrame();
    }
    const hasWp = io.has('wp');
    const hasHold = io.has('hold');
    const SR_MASKS = [0xfc, 0x7b, 0x64];
    const sr1 = () => sr[0] | (wel ? 2 : 0) | (cancel ? 1 : 0);
    const wpLocked = () => (sr[0] & 0x80) && hasWp && io.level('wp') === 0;
    function protectedRange(start, length) {
      if (sr[2] & 4) return true; // Individual locks power up locked.
      const bp = (sr[0] >> 2) & 7;
      let n = 0;
      if (bp === 7 || (model === 'w25q16' && bp === 6)) n = size;
      else if (bp && (sr[0] & 0x40)) n = 4096 << Math.min(bp - 1, 3);
      else if (bp) n = Math.min(size, Math.max(65536, size / 64) * 2 ** (bp - 1));
      const lo = sr[0] & 0x20 ? 0 : size - n;
      if (sr[1] & 0x40) return start < lo || start + length > lo + n;
      return n > 0 && start < lo + n && start + length > lo;
    }
    function cycle(us, commit) {
      wel = false;
      if (!us) commit();
      else cancel = io.after(us, () => { cancel = null; commit(); });
    }
    function writeMemory() {
      const program = op === 0x02;
      const length = program ? 256 : eraseSize.get(op) ?? size;
      const start = addr & ~(length - 1);
      if (program ? !staged?.size : count !== (eraseSize.has(op) ? 3 : 0)) return;
      if (!wel || wpLocked() || protectedRange(start, length)) { ignored++; return; }
      if (program) {
        const bytes = staged;
        cycle(programUs, () => {
          for (const [offset, byte] of bytes) put(start + offset, read(start + offset) & byte);
          writes += bytes.size;
        });
      } else {
        cycle(eraseUs, () => {
          if (length === size) { pages.clear(); lastPageIdx = -1; lastPage = null; }
          else {
            const pStart = start >>> 8; const pEnd = (start + length) >>> 8;
            for (let p = pStart; p < pEnd; p++) pages.delete(p);
            if (lastPageIdx >= pStart && lastPageIdx < pEnd) { lastPageIdx = -1; lastPage = null; }
          }
          erases++;
        });
      }
    }
    function finish() {
      if (statusWrite.has(op)) {
        if (!count || count > (op === 1 ? 2 : 1)) return;
        if (!(wel || volatileEnable) || wpLocked() || (sr[1] & 1)) { ignored++; return; }
        for (const [i, byte] of staged) {
          const reg = statusWrite.get(op) + i;
          const otp = reg === 1 ? (saved[1] | (volatileEnable ? 0 : byte)) & 0x38 : 0;
          sr[reg] = (byte & SR_MASKS[reg] & (reg === 1 ? ~0x38 : 255)) | otp;
          if (!volatileEnable) saved[reg] = sr[reg] & (reg === 1 ? 0xfe : 0xff);
        }
        wel = volatileEnable = false;
      } else if (op === 2 || eraseSize.has(op) || op === 0xc7 || op === 0x60) {
        writeMemory();
      } else if (!count) {
        switch (op) {
          case 0x06: wel = true; volatileEnable = false; break;
          case 0x04: wel = volatileEnable = false; break;
          case 0x50: volatileEnable = true; break;
          case 0x66: resetEnable = true; break;
          case 0x99: if (resetEnable) reset(); break;
          case 0xb9: powerDown = true; break;
        }
      }
    }
    const held = () => hasHold && !(sr[1] & 2) && io.level('hold') === 0;
    const dataStart = () => op === 0x0b ? 4 : 3;
    function next() {
      if (held()) return;
      switch (op) {
        case 0x05: return sr1();
        case 0x35: return sr[1];
        case 0x15: return sr[2];
        case 0x9f: return jedec[count];
        case 0x90: if (count >= 3) return (addr + count - 3) & 1 ? devId : 0xef; break;
        case 0xab: if (count >= 3) return devId; break;
        case 0x4b: if (count >= 4) return uid[(count - 4) % 8]; break;
        case 0x5a: if (count >= 4) return 255; break;
        case 0x03: case 0x0b: if (count >= dataStart()) return read(addr); break;
      }
    }
    function reject(detail) {
      unmodeled++;
      io.emit('unmodeled', detail);
      op = -1; // Ignore the rest of this CS frame.
    }
    io.spi({
      clock: { cpha: 'cpol', cpol: 'auto' }, next,
      select(on) { if (!on) finish(); clearFrame(); },
      byte(byte, mode) {
        if (op === -1 || held()) return;
        if (mode != null && mode !== 0 && mode !== 3) { reject({ mode }); return; }
        if (op === null) {
          if (byte !== 0x99) resetEnable = false;
          if ((powerDown && byte !== 0xab) || (cancel && byte !== 5 && byte !== 0x35 && byte !== 0x15 && byte !== 0x66 && byte !== 0x99)) {
            ignored++; op = -1; return;
          }
          if (!commands.has(byte)) { reject({ opcode: byte }); return; }
          op = byte;
          if (op === 0xab) powerDown = false;
          if (op === 2 || statusWrite.has(op)) staged = new Map();
          return;
        }
        const out = next();
        if ((op === 3 || op === 0x0b) && count >= dataStart()) {
          addr = (addr + 1) & (size - 1);
          reads++;
        } else if (statusWrite.has(op)) {
          if (count < 2) staged.set(count, byte);
        } else if (count < 3 && addressed.has(op)) {
          addr = ((addr << 8) | byte) & (size - 1);
        } else if (op === 2) staged.set((addr + count - 3) & 255, byte);
        count++;
        return out;
      },
    });
    return {
      state: () => ({ model, sizeBytes: size, pageSize: 256, jedecId: [...jedec], sr1: sr1(), sr2: sr[1], sr3: sr[2],
        busy: !!cancel, wel, powerDown, reads, writes, erases, allocatedPages: pages.size, ignored, unmodeled }),
      actions: { set: ({ address, value }) => put(address, value) },
      power(on) { reset(); if (on && !persist) initialize(); },
    };
  },
};
export default w25qxx;
