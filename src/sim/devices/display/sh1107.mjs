/**
 * [INPUT]: Sino Wealth SH1107 V2.1，图 9、10、13、14 和第 23～42 页命令表。依赖总线、帧发布器及参数合同。
 * [OUTPUT]: sh1107 与 sh1107Spi，以 16 页显存产生 128×128 单色帧。I2C 支持读 ID 和显存。
 * [POS]: OLED 控制器模型。按原生列与段输出，不假定玻璃装配方向、库存地址或模拟电源时序。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { encodeFrame, framePublisher } from '../../world/frame.mjs';
import { address, dcSpi, int, observe } from '../define.mjs';

const SIDE = 128;
const PAGE_COUNT = 16;
const HAS_ARG = new Set([0x81, 0xa8, 0xad, 0xd3, 0xd5, 0xd9, 0xdb, 0xdc]);

const initial = () => ({
  col: 0, page: 0, vertical: false, segReverse: false, comReverse: false,
  on: false, inverted: false, allOn: false, contrast: 0x80, offset: 0, line: 0, mux: SIDE,
});

function controller(io) {
  const ram = new Uint8Array(SIDE * PAGE_COUNT);
  let r = initial();
  let pending = null;
  let saved = null;
  let dummy = true;
  let cached = null;
  let unmodeled = 0;

  // --- SH1107 的页寻址和垂直寻址只推进一个计数器。 ---
  function advance() {
    if (r.vertical) r.page = (r.page + 1) % PAGE_COUNT;
    else r.col = (r.col + 1) % SIDE;
  }

  function read() {
    if (dummy) {
      dummy = false;
      return 0;
    }
    const byte = ram[r.page * SIDE + r.col];
    if (!saved) advance();
    return byte;
  }

  function data(byte) {
    const i = r.page * SIDE + r.col;
    if (ram[i] !== byte) {
      ram[i] = byte;
      cached = null;
    }
    advance();
    io.mark();
  }

  function command(op) {
    if (pending !== null) {
      switch (pending) {
        case 0x81: r.contrast = op; break;
        case 0xa8: r.mux = (op & 127) + 1; cached = null; break;
        case 0xd3: r.offset = op & 127; cached = null; break;
        case 0xdc: r.line = op & 127; cached = null; break;
        // DC-DC、时钟、预充电、VCOM 的参数不作用于数字显存。
      }
      pending = null;
    } else if (HAS_ARG.has(op)) {
      pending = op;
    } else if (op <= 0x0f) {
      r.col = (r.col & 0x70) | op;
      dummy = true;
    } else if (op <= 0x17) {
      r.col = (r.col & 15) | ((op & 7) << 4);
      dummy = true;
    } else if ((op & 0xf0) === 0xb0) {
      r.page = op & 15;
      dummy = true;
    } else {
      switch (op) {
        case 0x20: case 0x21: r.vertical = op === 0x21; break;
        case 0xa0: case 0xa1: r.segReverse = op === 0xa1; cached = null; break;
        case 0xc0: case 0xc8: r.comReverse = op === 0xc8; cached = null; break;
        case 0xa4: case 0xa5: r.allOn = op === 0xa5; break;
        case 0xa6: case 0xa7: r.inverted = op === 0xa7; break;
        case 0xae: case 0xaf: r.on = op === 0xaf; break;
        case 0xe0:
          saved = r.vertical ? { page: r.page } : { col: r.col };
          break;
        case 0xee:
          if (saved) Object.assign(r, saved);
          saved = null;
          dummy = true;
          break;
        case 0xe3: break;
        default:
          unmodeled++;
          io.emit('unmodeled', { command: op, reason: 'SH1107 command outside the supported set' });
      }
    }
    io.mark();
  }

  // --- 图 10 中横向为 COM，纵向为 SEG。A1 反转页和位，C8 反转扫描列。 ---
  function render() {
    if (cached) return { ...cached };
    const bytes = new Uint8Array(ram.length);
    for (let x = 0; x < SIDE; x++) {
      const com = (x - r.offset + SIDE) % SIDE;
      if (com >= r.mux) continue;
      const col = (r.line + (r.comReverse ? r.mux - 1 - com : com)) % SIDE;
      for (let y = 0; y < SIDE; y++) {
        const seg = r.segReverse ? SIDE - 1 - y : y;
        if (ram[(seg >> 3) * SIDE + col] & (1 << (seg & 7))) {
          bytes[y * 16 + (x >> 3)] |= 0x80 >> (x & 7);
        }
      }
    }
    cached = encodeFrame({ format: 'mono1-msb-rows', width: SIDE, height: SIDE, bytes });
    return { ...cached };
  }

  const flags = () => ({ on: r.on, inverted: r.inverted, allOn: r.allOn });
  const frames = framePublisher(render, flags);
  function reset() {
    ram.fill(0);
    r = initial();
    pending = null;
    saved = null;
    cached = null;
    dummy = true;
    io.mark();
  }
  return {
    command, data, read, reset,
    status: () => (r.on ? 0x07 : 0x47),
    device: {
      state: () => ({ ...flags(), contrast: r.contrast, unmodeled, frames: frames.count(), frame: frames.current() }),
      publish: frames.publish,
      power: (on) => { if (!on) reset(); },
    },
  };
}

const observations = observe({
  boolean: 'on inverted allOn',
  number: 'contrast unmodeled frames frame.width frame.height',
  object: 'frame',
  string: 'frame.format frame.sha256 frame.data',
});
const panel = { width: int(SIDE, SIDE, SIDE), height: int(SIDE, SIDE, SIDE) };

export const sh1107 = {
  type: 'sh1107', chips: ['SH1107'], needs: ['i2c'], pins: ['sda', 'scl'], observations,
  params: { ...panel, address: address() },
  checkParams: (p) => [0x3c, 0x3d].includes(p.address) ? null : 'SH1107 SA0 selects 0x3C or 0x3D',
  create(io) {
    const core = controller(io);
    let control = null;
    let ramRead = false;
    io.i2c(io.params.address, {
      begin() { control = null; },
      write(byte) {
        if (control === null) {
          control = byte;
          ramRead = Boolean(control & 0x40);
        } else {
          if (control & 0x40) core.data(byte);
          else core.command(byte);
          if (control & 0x80) control = null;
        }
        return true;
      },
      read: () => ramRead ? core.read() : core.status(),
    });
    return core.device;
  },
};

export const sh1107Spi = {
  type: 'sh1107-spi', chips: ['SH1107'], needs: ['spi'], pins: ['mosi', 'sck', 'dc'],
  optionalPins: ['cs', 'rst'], observations, params: panel,
  create(io) {
    const core = controller(io);
    dcSpi(io, core);
    return core.device;
  },
};
