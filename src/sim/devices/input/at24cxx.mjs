/**
 * [INPUT]: 依赖 node:crypto 的 createHash，../define 的 address、any、chipsByParam、flag、inputs、int、observe、oneOf。
 * [OUTPUT]: 对外提供 at24cxx 设备定义与 AT24CXX_MODELS（AT24C02 / AT24C04 / AT24C08 / AT24C16 / AT24C32 / AT24C64 / AT24C128 / AT24C256 型号数据表）。
 * [POS]: sim/devices/input 的 I2C 串行 EEPROM 族；依据 Atmel/Microchip 公开数据手册实现：
 *        - AT24C02/04/08/16（Doc 0180 / DS20006120）：1 字节字地址，容量 256 / 512 / 1024 / 2048 B，页写 8 / 16 / 16 / 16 B；
 *          AT24C04/08/16 将高 1/2/3 位页块地址编进 7 位 I2C 从机地址低位（分别占用连续 2 / 4 / 8 个 I2C 地址），基地址必须按块数对齐。
 *        - AT24C32/64（Doc 0336 / DS20006273）：2 字节大端字地址，容量 4096 / 8192 B，页写 32 B，地址 0x50..0x57。
 *        - AT24C128/256（Doc 0670 / Doc 8568）：2 字节大端字地址，容量 16384 / 32768 B，页写 64 B，地址 0x50..0x57。
 *        - 页写回绕（Page Write Rollover）：同一写事务内写入超过页边界时，低位页内偏移回绕到本页起点覆盖同页早期字节，不跨页。
 *        - 顺序读（Current Address / Random / Sequential Read）：每次读出一字节后内部地址指针加 1，跨页跨块顺序递增并在容量末尾回绕到 0。
 *        - 自定时写周期与应答轮询（Acknowledge Polling）：写事务收到 STOP 后进入 tWR（缺省 5000 µs，可由 writeCycleUs 配置），期间对全部 I2C 地址头 NACK；
 *          WP（可选引脚）高电平时抑制写入（总线仍照常 ACK，数据不落盘，计 ignored）。
 *        - 断电重启持久化（persist，缺省 true）：persist = true 时已提交数据跨掉电/再上电保留（进行中未写完的写周期丢弃、地址指针复位为 0）；
 *          persist = false 时再上电恢复为初始内容（fill + data）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { createHash } from 'node:crypto';
import { address, any, chipsByParam, flag, inputs, int, observe, oneOf } from '../define.mjs';

export const AT24CXX_MODELS = {
  at24c02: { chips: ['AT24C02'], size: 256, pageSize: 8, addrBytes: 1, blockBits: 0 },
  at24c04: { chips: ['AT24C04'], size: 512, pageSize: 16, addrBytes: 1, blockBits: 1 },
  at24c08: { chips: ['AT24C08'], size: 1024, pageSize: 16, addrBytes: 1, blockBits: 2 },
  at24c16: { chips: ['AT24C16'], size: 2048, pageSize: 16, addrBytes: 1, blockBits: 3 },
  at24c32: { chips: ['AT24C32'], size: 4096, pageSize: 32, addrBytes: 2, blockBits: 0 },
  at24c64: { chips: ['AT24C64'], size: 8192, pageSize: 32, addrBytes: 2, blockBits: 0 },
  at24c128: { chips: ['AT24C128'], size: 16384, pageSize: 64, addrBytes: 2, blockBits: 0 },
  at24c256: { chips: ['AT24C256'], size: 32768, pageSize: 64, addrBytes: 2, blockBits: 0 },
};

const MODEL_NAMES = Object.keys(AT24CXX_MODELS);
const MAX_ADDR = Object.fromEntries(Object.entries(AT24CXX_MODELS).map(([k, v]) => [k, v.size - 1]));
const SET_FIELDS = { address: int(0, MAX_ADDR.at24c256), value: int(0, 255) };
const BYTES_PREVIEW_LIMIT = 256;

const parseIntLit = (v) => {
  if (typeof v === 'number') return Number.isInteger(v) ? v : NaN;
  if (typeof v !== 'string') return NaN;
  const s = v.trim();
  if (!/^(?:0x[0-9a-f]+|\d+)$/i.test(s)) return NaN;
  return /^0x/i.test(s) ? parseInt(s, 16) : Number(s);
};

function validateData(data, size) {
  if (Array.isArray(data)) {
    if (data.length > size) return `data array length ${data.length} exceeds EEPROM size ${size}`;
    for (let i = 0; i < data.length; i++) {
      const b = parseIntLit(data[i]);
      if (!Number.isInteger(b) || b < 0 || b > 255) return `data[${i}] = ${JSON.stringify(data[i])} must be a byte 0..255`;
    }
    return null;
  }
  if (data === null || typeof data !== 'object') return 'data must be an object {address: byte} or an array of bytes';
  for (const [k, raw] of Object.entries(data)) {
    const a = parseIntLit(k);
    if (!Number.isInteger(a) || a < 0 || a >= size) return `data address ${JSON.stringify(k)} is outside 0..${size - 1}`;
    const b = parseIntLit(raw);
    if (!Number.isInteger(b) || b < 0 || b > 255) return `data[${JSON.stringify(k)}] = ${JSON.stringify(raw)} must be a byte 0..255`;
  }
  return null;
}

function loadInitial(mem, fill, data) {
  mem.fill(fill);
  if (Array.isArray(data)) {
    for (let i = 0; i < data.length; i++) mem[i] = parseIntLit(data[i]);
    return;
  }
  for (const [k, raw] of Object.entries(data)) mem[parseIntLit(k)] = parseIntLit(raw);
}

const hexAddr = (a, addrBytes) => `0x${a.toString(16).padStart(addrBytes * 2, '0')}`;

export const at24cxx = {
  type: 'at24cxx',
  ...chipsByParam('model', AT24CXX_MODELS),
  needs: ['i2c'],
  pins: ['sda', 'scl'],
  optionalPins: ['wp'],
  actions: ['set'],
  params: {
    model: oneOf(MODEL_NAMES, 'at24c256'),
    address: { ...address(0x50), check: (v) => v >= 0x50 && v <= 0x57, hint: '0x50..0x57 (1010 A2 A1 A0; aligned to block count on AT24C04/08/16)' },
    persist: flag(true),
    writeCycleUs: int(0, 20_000, 5000),
    fill: int(0, 255, 0xff),
    data: any({}),
  },
  setParams: inputs(SET_FIELDS, {
    address: [null, 'EEPROM byte address to write; bounded by configured AT24Cxx model capacity.', { maxBy: { param: 'model', values: MAX_ADDR }, encoding: 'hex' }],
    value: [null, 'Byte written to the specified EEPROM address.', { encoding: 'hex' }],
  }),
  observations: observe({
    string: 'model sha256',
    number: 'size pageSize addrBytes pointer writes pageWrites reads nonEmpty ignored unmodeled',
    boolean: 'persist busy writeProtected',
    object: 'bytes',
  }, { size: 'B', pageSize: 'B' }),
  checkParams(params) {
    const spec = AT24CXX_MODELS[params.model];
    const blockMask = (1 << spec.blockBits) - 1;
    if ((params.address & blockMask) !== 0) {
      const blocks = 1 << spec.blockBits;
      return `address 0x${params.address.toString(16)} is not aligned for ${params.model} (uses ${blocks} consecutive I2C addresses)`;
    }
    return validateData(params.data, spec.size);
  },
  create(io) {
    const { model, address: baseAddr, persist, writeCycleUs, fill, data } = io.params;
    const spec = AT24CXX_MODELS[model];
    const sizeMask = spec.size - 1;
    const pageMask = spec.pageSize - 1;
    const mem = new Uint8Array(spec.size);
    loadInitial(mem, fill, data);
    const initial = new Uint8Array(mem);

    let pointer = 0;
    let busyUntil = 0;
    let pendingCommit = null;
    let writes = 0; let pageWrites = 0; let reads = 0; let ignored = 0; let unmodeled = 0;
    let dirty = true; let cachedSha = ''; let cachedNonEmpty = 0; let cachedBytes = {};

    let activeBlock = 0; let writing = false; let addrGot = 0; let addrAccum = 0;
    let pageBase = 0; let pageOffset = 0; let staged = null;

    const hasWp = io.has('wp');
    const isWriteProtected = () => hasWp && io.level('wp') === 1;
    const isBusy = () => io.nowUs() < busyUntil;

    const refreshSummary = () => {
      if (!dirty) return;
      cachedSha = createHash('sha256').update(mem).digest('hex');
      let count = 0;
      const preview = {};
      for (let i = 0; i < mem.length; i++) {
        if (mem[i] === fill) continue;
        count++;
        if (count <= BYTES_PREVIEW_LIMIT) preview[hexAddr(i, spec.addrBytes)] = mem[i];
      }
      cachedNonEmpty = count;
      cachedBytes = preview;
      dirty = false;
    };

    const blocks = 1 << spec.blockBits;
    for (let block = 0; block < blocks; block++) {
      io.i2c(baseAddr + block, {
        accept: () => !isBusy(),
        begin(write) {
          activeBlock = block;
          writing = write;
          addrGot = 0;
          addrAccum = 0;
          staged = null;
        },
        write(byte) {
          if (addrGot < spec.addrBytes) {
            addrAccum = addrGot === 0 ? byte : ((addrAccum << 8) | byte);
            addrGot++;
            if (addrGot === spec.addrBytes) {
              pointer = (spec.addrBytes === 1 ? ((activeBlock << 8) | addrAccum) : addrAccum) & sizeMask;
              pageBase = pointer & ~pageMask;
              pageOffset = pointer & pageMask;
            }
            return true;
          }
          if (staged === null) staged = new Map();
          staged.set(pageOffset, byte & 0xff);
          pageOffset = (pageOffset + 1) & pageMask;
          pointer = pageBase | pageOffset;
          return true;
        },
        read() {
          const val = mem[pointer];
          pointer = (pointer + 1) & sizeMask;
          reads++;
          return val;
        },
        end() {
          if (writing && staged !== null && staged.size > 0) {
            const updates = [...staged.entries()];
            const base = pageBase;
            staged = null;
            writing = false;
            if (isWriteProtected()) {
              ignored += updates.length;
              return;
            }
            pageWrites++;
            const commit = () => {
              pendingCommit = null;
              for (const [off, val] of updates) mem[base | off] = val;
              writes += updates.length;
              dirty = true;
              io.emit('write', { address: base, bytes: updates.length });
            };
            if (writeCycleUs === 0) commit();
            else {
              busyUntil = io.nowUs() + writeCycleUs;
              pendingCommit = io.after(writeCycleUs, commit);
            }
            return;
          }
          staged = null;
          writing = false;
        },
      });
    }

    return {
      state() {
        refreshSummary();
        return {
          model, size: spec.size, pageSize: spec.pageSize, addrBytes: spec.addrBytes,
          persist, busy: isBusy(), writeProtected: isWriteProtected(),
          pointer, writes, pageWrites, reads, nonEmpty: cachedNonEmpty, ignored, unmodeled,
          sha256: cachedSha, bytes: cachedBytes,
        };
      },
      power(on) {
        if (!on) {
          pendingCommit?.();
          pendingCommit = null;
          busyUntil = 0;
          staged = null;
          writing = false;
          return;
        }
        pointer = 0;
        busyUntil = 0;
        staged = null;
        writing = false;
        if (!persist) {
          mem.set(initial);
          dirty = true;
        }
      },
      actions: {
        set({ address: addr, value }) {
          mem[addr] = value & 0xff;
          dirty = true;
        },
      },
    };
  },
};
