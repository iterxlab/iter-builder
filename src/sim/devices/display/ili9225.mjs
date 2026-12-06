/**
 * [INPUT]: 依赖 ../define 的 dcSpi、int、oneOf、observe，../../world/frame 的 encodeFrame/framePublisher；
 *          寄存器集依据 ILITEK ILI9225（V0.22）176x220 a-Si TFT LCD 单芯片驱动数据手册 §§7–8。
 * [OUTPUT]: 对外提供 ili9225（默认导出与命名导出），176x220 四线 SPI 彩屏模型，输出 rgb565be 帧事件。
 * [POS]: sim/devices/display 的寄存器索引型 TFT 彩屏；RS/DC=0 写寄存器索引（兼容单字节与 0x00+reg 两字节移入），
 *        RS/DC=1 写 16 位大端寄存器值或 GRAM（索引 0x22）RGB565 像素；窗口（0x36..0x39）与地址计数器（0x20/0x21）按
 *        Entry Mode（0x03）的 I/D[1:0] 与 AM 递增/递减并回绕；0x07 Display Control 1 的 D[1:0]=11 且非休眠（0x10 STB=0）为亮屏；
 *        0x28 写 0x00CE 软复位。帧像素编码按显存变更缓存，返回独立帧对象。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { encodeFrame, framePublisher } from '../../world/frame.mjs';
import { dcSpi, int, observe, oneOf } from '../define.mjs';

const RAM_W = 176;
const RAM_H = 220;

const REG = {
  DRIVER_OUTPUT: 0x01,
  ENTRY_MODE: 0x03,
  DISP_CTRL1: 0x07,
  POWER_CTRL1: 0x10,
  GRAM_ADDR_X: 0x20,
  GRAM_ADDR_Y: 0x21,
  GRAM_WRITE: 0x22,
  SW_RESET: 0x28,
  WIN_H_END: 0x36,
  WIN_H_START: 0x37,
  WIN_V_END: 0x38,
  WIN_V_START: 0x39,
};

const freshRegs = () => ({
  driverOutput: 0x011c,
  entryMode: 0x1030, // BGR=1, I/D=11 (inc H, inc V), AM=0 (horizontal)
  displayControl: 0x0000,
  sleep: false,
  hsa: 0,
  hea: RAM_W - 1,
  vsa: 0,
  vea: RAM_H - 1,
  acX: 0,
  acY: 0,
});

function advanceCursor(r) {
  const hMin = r.hsa < r.hea ? r.hsa : r.hea;
  const hMax = r.hsa > r.hea ? r.hsa : r.hea;
  const vMin = r.vsa < r.vea ? r.vsa : r.vea;
  const vMax = r.vsa > r.vea ? r.vsa : r.vea;
  const hUp = (r.entryMode & 0x10) !== 0;
  const vUp = (r.entryMode & 0x20) !== 0;
  if (r.entryMode & 0x08) {
    r.acY += vUp ? 1 : -1;
    if (r.acY < vMin || r.acY > vMax) {
      r.acY = vUp ? vMin : vMax;
      r.acX += hUp ? 1 : -1;
      if (r.acX < hMin || r.acX > hMax) r.acX = hUp ? hMin : hMax;
    }
  } else {
    r.acX += hUp ? 1 : -1;
    if (r.acX < hMin || r.acX > hMax) {
      r.acX = hUp ? hMin : hMax;
      r.acY += vUp ? 1 : -1;
      if (r.acY < vMin || r.acY > vMax) r.acY = vUp ? vMin : vMax;
    }
  }
}

export const ili9225 = {
  type: 'ili9225',
  chips: ['ILI9225', 'ILI9225B', 'ILI9225G'],
  needs: ['spi'],
  pins: ['mosi', 'sck', 'dc'],
  optionalPins: ['cs', 'rst'],
  observations: observe({
    boolean: 'on sleep bgr',
    number: 'entryMode displayControl pixelBytes frames frame.width frame.height',
    object: 'frame',
    string: 'frame.format frame.sha256 frame.data',
  }, { pixelBytes: 'bytes' }),
  params: {
    width: int(1, RAM_W, RAM_W),
    height: int(1, RAM_H, RAM_H),
    xOffset: int(0, RAM_W - 1, 0),
    yOffset: int(0, RAM_H - 1, 0),
    mount: oneOf(['normal', 'flip-x', 'flip-y', 'flip-xy'], 'normal'),
  },
  checkParams({ width, height, xOffset, yOffset }) {
    if (width + xOffset > RAM_W || height + yOffset > RAM_H) {
      return `panel ${width}x${height} at offset ${xOffset},${yOffset} does not fit the ${RAM_W}x${RAM_H} GRAM`;
    }
    return null;
  },
  create(io) {
    const { width, height, xOffset, yOffset, mount } = io.params;
    const ram = new Uint8Array(RAM_W * RAM_H * 2);
    let r = freshRegs();
    let index = 0;
    let hiByte = null;
    let pixelBytes = 0;
    let cachedFrame = null;

    const resetRegs = () => {
      r = freshRegs();
      index = 0;
      hiByte = null;
      io.mark();
    };

    const writeReg = (reg, word) => {
      switch (reg) {
        case REG.DRIVER_OUTPUT: r.driverOutput = word; break;
        case REG.ENTRY_MODE: r.entryMode = word; break;
        case REG.DISP_CTRL1: r.displayControl = word; break;
        case REG.POWER_CTRL1: r.sleep = Boolean(word & 1); break;
        case REG.GRAM_ADDR_X: r.acX = word & 0xff; break;
        case REG.GRAM_ADDR_Y: r.acY = word & 0xff; break;
        case REG.SW_RESET: if (word === 0x00ce) resetRegs(); return;
        case REG.WIN_H_END: r.hea = word & 0xff; break;
        case REG.WIN_H_START: r.hsa = word & 0xff; break;
        case REG.WIN_V_END: r.vea = word & 0xff; break;
        case REG.WIN_V_START: r.vsa = word & 0xff; break;
        default: break;
      }
      io.mark();
    };

    const writePixel = (word) => {
      if (r.acX >= 0 && r.acX < RAM_W && r.acY >= 0 && r.acY < RAM_H) {
        const at = (r.acY * RAM_W + r.acX) * 2;
        const hi = word >> 8;
        const lo = word & 0xff;
        if (ram[at] !== hi || ram[at + 1] !== lo) {
          ram[at] = hi;
          ram[at + 1] = lo;
          cachedFrame = null;
        }
      }
      advanceCursor(r);
      pixelBytes += 2;
      io.mark();
    };

    const command = (b) => {
      index = b & 0xff;
      hiByte = null;
    };

    const data = (b) => {
      if (hiByte === null) {
        hiByte = b;
        return;
      }
      const word = (hiByte << 8) | b;
      hiByte = null;
      if (index === REG.GRAM_WRITE) writePixel(word);
      else writeReg(index, word);
    };

    dcSpi(io, { command, data, reset: resetRegs });

    const flipX = mount === 'flip-x' || mount === 'flip-xy';
    const flipY = mount === 'flip-y' || mount === 'flip-xy';
    const buildFrame = () => {
      if (cachedFrame === null) {
        let bytes = ram;
        if (width !== RAM_W || height !== RAM_H || xOffset !== 0 || yOffset !== 0 || flipX || flipY) {
          bytes = new Uint8Array(width * height * 2);
          for (let y = 0; y < height; y++) {
            const srcY = flipY ? RAM_H - 1 - (y + yOffset) : y + yOffset;
            const toRow = y * width * 2;
            if (!flipX) {
              const fromRow = (srcY * RAM_W + xOffset) * 2;
              bytes.set(ram.subarray(fromRow, fromRow + width * 2), toRow);
            } else {
              for (let x = 0; x < width; x++) {
                const srcX = RAM_W - 1 - (x + xOffset);
                const from = (srcY * RAM_W + srcX) * 2;
                const to = toRow + x * 2;
                bytes[to] = ram[from];
                bytes[to + 1] = ram[from + 1];
              }
            }
          }
        }
        cachedFrame = encodeFrame({ format: 'rgb565be', width, height, bytes });
      }
      return { ...cachedFrame };
    };

    const isOn = () => (r.displayControl & 0x03) === 0x03;
    const frames = framePublisher(buildFrame, () => ({ on: isOn() && !r.sleep, sleep: r.sleep }));

    return {
      state: () => ({
        on: isOn(),
        sleep: r.sleep,
        bgr: Boolean(r.entryMode & 0x1000),
        entryMode: r.entryMode,
        displayControl: r.displayControl,
        pixelBytes,
        frames: frames.count(),
        frame: frames.current(),
      }),
      publish: frames.publish,
      power: (on) => {
        if (!on) {
          ram.fill(0);
          cachedFrame = null;
          resetRegs();
        }
      },
    };
  },
};

export default ili9225;
