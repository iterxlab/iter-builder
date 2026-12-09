/**
 * [INPUT]: 依赖 ../define 的 address、observe、publishes，../../world/frame 的 encodeFrame；协议依据公开数据手册：
 *          Holtek《HT16K33 RAM Mapping 16*8 LED Controller Driver with keyscan》Rev. 1.20（May 16, 2017）
 *          Command Summary、Power-on Reset Status、Display Data RAM、Read/Write Operations。
 * [OUTPUT]: 对外提供 ht16k33（Holtek HT16K33 16×8 I2C LED 点阵/数码管驱动）设备定义。
 * [POS]: sim/devices/display 的 I2C LED 矩阵/数码管驱动；7 位地址 0x70..0x77（1110 A2 A1 A0）：
 *        - 系统设置 0x20..0x2F（bit0=S：0x20 待机振荡器关 / 0x21 正常振荡器开）；
 *        - 显示设置 0x80..0x8F（bit0=D 显示开关，bits2:1 闪烁频率 00=常亮 / 01=2 Hz / 10=1 Hz / 11=0.5 Hz）；
 *        - 亮度调光 0xE0..0xEF（低 4 位 0..15 对应 1/16..16/16 脉宽，上电默认 15）；
 *        - ROW/INT 设置 0xA0..0xAF、键扫 RAM 指针 0x40..0x45、INT 标志指针 0x60；
 *        - 显示 RAM 指针 0x00..0x0F 支持连续自动递增读写（0x0F 后回绕 0x00）；
 *        - 16 字节显示 RAM 映射为 16×8 mono1-msb-rows 帧（COM0..7 为行 y，每行两字节小端位序 ROW0..15 为列 x），按脏缓存编码并隔离返回副本；
 *        - 导出帧摘要 frameSha256、frame 观测对象与 published 显示状态。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { encodeFrame } from '../../world/frame.mjs';
import { address, observe, publishes } from '../define.mjs';

const RAM_BYTES = 16;
const WIDTH = 16;
const HEIGHT = 8;
const BLINK_HZ = [0, 2, 1, 0.5];

const POPCOUNT8 = new Uint8Array(256);
const REV8 = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let n = 0; let r = 0;
  for (let b = 0; b < 8; b++) {
    const bit = (i >> b) & 1;
    n += bit;
    r = (r << 1) | bit;
  }
  POPCOUNT8[i] = n;
  REV8[i] = r;
}
const popcountByte = (b) => POPCOUNT8[b & 0xff];

const OUTPUTS = publishes('display', {
  oscillatorOn: ['boolean', 'Internal system oscillator enabled by command 0x21 (false in 0x20 standby mode).'],
  displayOn: ['boolean', 'Display enable bit D of display setup command 0x80..0x87.'],
  on: ['boolean', 'LED outputs are actively driven (both system oscillator and display output enabled).'],
  blinkHz: ['number', 'Configured hardware blink frequency in Hz (0 = steady, 2, 1 or 0.5 Hz).', 'Hz'],
  brightness: ['number', '16-step PWM dimming level set by commands 0xE0..0xEF (0 = 1/16 duty .. 15 = 16/16 duty).'],
  litPixels: ['number', 'Count of illuminated LED bits currently set across the 16x8 display RAM.'],
  frameSha256: ['string', 'SHA-256 hex digest of the current 16x8 mono1-msb-rows LED display frame.'],
});

/* 16 字节显示 RAM（8 行 COM × 每行 2 字节 ROW0..ROW15）编码为 mono1-msb-rows 16×8 帧 */
function encodeRamFrame(ram) {
  const bytes = new Uint8Array(RAM_BYTES);
  for (let i = 0; i < RAM_BYTES; i++) bytes[i] = REV8[ram[i]];
  return encodeFrame({ format: 'mono1-msb-rows', width: WIDTH, height: HEIGHT, bytes });
}

export const ht16k33 = {
  type: 'ht16k33',
  chips: ['HT16K33', 'HT16K33A', 'VK16K33'],
  needs: ['i2c'],
  pins: ['sda', 'scl'],
  params: {
    address: {
      ...address(0x70),
      check: (v) => Number.isInteger(v) && v >= 0x70 && v <= 0x77,
      hint: '7-bit address 0x70..0x77 (A2..A0 pins)',
    },
  },
  observations: [
    ...OUTPUTS,
    ...observe({
      number: 'address pointer rowInt writes reads unmodeled frame.width frame.height',
      array: 'ram',
      object: 'frame',
      string: 'frame.format frame.sha256 frame.data',
    }),
  ],
  create(io) {
    const addr = io.params.address;
    const ram = new Uint8Array(RAM_BYTES);
    let oscillatorOn = false;
    let displayOn = false;
    let blinkHz = 0;
    let brightness = 15; // Rev. 1.20 Power-on Reset Status: 16/16 duty
    let rowInt = 0;
    let pointer = 0;
    let readArea = 'ram'; // 'ram' | 'key' | 'int'
    let keyPointer = 0;
    let writes = 0;
    let reads = 0;
    let unmodeled = 0;
    let expectCommand = true;
    let writingRam = false;
    let cachedFrame = null;
    let ramRev = 0;
    let litCache = 0;
    let litRev = -1;

    const resetChip = () => {
      ram.fill(0);
      oscillatorOn = false;
      displayOn = false;
      blinkHz = 0;
      brightness = 15;
      rowInt = 0;
      pointer = 0;
      readArea = 'ram';
      keyPointer = 0;
      expectCommand = true;
      writingRam = false;
      cachedFrame = null;
      ramRev++;
    };

    const currentFrame = () => {
      cachedFrame ??= encodeRamFrame(ram);
      return { ...cachedFrame };
    };

    const litPixels = () => {
      if (litRev !== ramRev) {
        let count = 0;
        for (let i = 0; i < RAM_BYTES; i++) count += popcountByte(ram[i]);
        litCache = count;
        litRev = ramRev;
      }
      return litCache;
    };

    const handleCommand = (byte) => {
      const hi = byte & 0xf0;
      writingRam = false;
      if (hi === 0x00) {
        pointer = byte & 0x0f;
        readArea = 'ram';
        writingRam = true;
      } else if (hi === 0x20) {
        oscillatorOn = Boolean(byte & 0x01);
      } else if (byte >= 0x40 && byte <= 0x45) {
        keyPointer = byte - 0x40;
        readArea = 'key';
      } else if (byte === 0x60) {
        readArea = 'int';
      } else if (hi === 0x80) {
        displayOn = Boolean(byte & 0x01);
        blinkHz = BLINK_HZ[(byte >> 1) & 0x03];
      } else if (hi === 0xa0) {
        rowInt = byte & 0x03;
      } else if (hi === 0xe0) {
        brightness = byte & 0x0f;
      } else {
        unmodeled++;
        io.emit('unmodeled', { command: byte, reason: 'HT16K33 command is reserved or not modeled' });
      }
      io.mark();
    };

    io.i2c(addr, {
      begin(write) {
        if (write) {
          expectCommand = true;
          writingRam = false;
        }
      },
      write(byte) {
        const val = byte & 0xff;
        if (expectCommand) {
          expectCommand = false;
          handleCommand(val);
          return true;
        }
        if (writingRam) {
          if (ram[pointer] !== val) {
            ram[pointer] = val;
            cachedFrame = null;
            ramRev++;
          }
          pointer = (pointer + 1) & 0x0f;
          writes++;
          io.mark();
        } else {
          unmodeled++;
          io.emit('unmodeled', { byte: val, reason: 'extra data byte after non-RAM HT16K33 command' });
          io.mark();
        }
        return true;
      },
      read() {
        reads++;
        io.mark();
        if (readArea === 'ram') {
          const val = ram[pointer];
          pointer = (pointer + 1) & 0x0f;
          return val;
        }
        if (readArea === 'key') {
          keyPointer = (keyPointer + 1) % 6;
          return 0x00;
        }
        return 0x00;
      },
    });

    const state = () => {
      const frame = currentFrame();
      return {
        oscillatorOn,
        displayOn,
        on: oscillatorOn && displayOn,
        blinkHz,
        brightness,
        litPixels: litPixels(),
        frameSha256: frame.sha256,
        address: addr,
        pointer,
        rowInt,
        writes,
        reads,
        unmodeled,
        ram: Array.from(ram),
        frame,
      };
    };

    let hasPublished = false; let pubOsc = false; let pubDisp = false; let pubBlink = -1; let pubBright = -1; let pubRamRev = -1; let pubSha = '';

    return {
      state,
      publish() {
        if (hasPublished && oscillatorOn === pubOsc && displayOn === pubDisp && blinkHz === pubBlink && brightness === pubBright && ramRev === pubRamRev) return null;
        cachedFrame ??= encodeRamFrame(ram);
        const sha = cachedFrame.sha256;
        if (hasPublished && oscillatorOn === pubOsc && displayOn === pubDisp && blinkHz === pubBlink && brightness === pubBright && sha === pubSha) {
          pubRamRev = ramRev;
          return null;
        }
        hasPublished = true; pubOsc = oscillatorOn; pubDisp = displayOn; pubBlink = blinkHz; pubBright = brightness; pubRamRev = ramRev; pubSha = sha;
        return {
          kind: 'display',
          data: { oscillatorOn, displayOn, on: oscillatorOn && displayOn, blinkHz, brightness, litPixels: litPixels(), frameSha256: sha },
        };
      },
      power() {
        resetChip();
        io.mark();
      },
    };
  },
};

export default ht16k33;
