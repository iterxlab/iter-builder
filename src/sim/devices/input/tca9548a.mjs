/**
 * [INPUT]: 依赖 ../define 的 address、observe、publishes；协议依据公开数据手册：
 *          Texas Instruments《TCA9548A Low-Voltage 8-Channel I2C Switch with Reset》SCPS207G（May 2012, Rev. Nov 2019）§§8.3–8.5, 9.5
 *          与 NXP《PCA9548A Low-voltage 8-channel I2C-bus switch with reset》Rev. 6（19 June 2014）§§6–7。
 * [OUTPUT]: 对外提供 tca9548a（TCA9548A / PCA9548A 8 通道 I2C 多路复用开关）设备定义。
 * [POS]: sim/devices/input 的 I2C 多路复用器；7 位地址 0x70..0x77（1110 A2 A1 A0），无寄存器指针：
 *        - 写事务直接更新 8 位控制寄存器（bit 0..7 对应通道 SD0/SC0..SD7/SC7；多字节写入按 SCPS207G §9.5.3 保留最后一个字节）；
 *        - 读事务回读当前 8 位控制寄存器字节；
 *        - 上电复位与可选低有效 rst 引脚（/RESET）异步清零控制寄存器至 0x00 并在拉低期间不应答 I2C；
 *        - 导出 mask、channels（8 布尔数组）、reset 发布状态及地址/计数观测。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { address, observe, publishes } from '../define.mjs';

const POPCOUNT8 = new Uint8Array(256);
for (let i = 1; i < 256; i++) POPCOUNT8[i] = POPCOUNT8[i >> 1] + (i & 1);

const channelFlags = (mask) => [
  Boolean(mask & 1), Boolean(mask & 2), Boolean(mask & 4), Boolean(mask & 8),
  Boolean(mask & 16), Boolean(mask & 32), Boolean(mask & 64), Boolean(mask & 128),
];

const OUTPUTS = publishes('mux', {
  mask: ['number', 'Raw 8-bit TCA9548A/PCA9548A control register mask (bit n enables downstream I2C channel n).'],
  channels: ['array', 'Eight-element boolean array indicating which downstream I2C channels 0 through 7 are enabled.'],
  reset: ['boolean', 'Hardware reset state: true while the active-low RST input pin is held low.'],
});

export const tca9548a = {
  type: 'tca9548a',
  chips: ['TCA9548A', 'PCA9548A'],
  needs: ['i2c'],
  pins: ['sda', 'scl'],
  optionalPins: ['rst'],
  params: {
    address: {
      ...address(0x70),
      check: (v) => Number.isInteger(v) && v >= 0x70 && v <= 0x77,
      hint: '7-bit address 0x70..0x77 (A2..A0 hardware pins)',
    },
  },
  observations: [
    ...OUTPUTS,
    ...observe({ number: 'address enabledCount writes reads resets' }),
  ],
  create(io) {
    const addr = io.params.address;
    const hasRst = io.has('rst');
    let mask = 0;
    let writes = 0;
    let reads = 0;
    let resets = 0;
    const inReset = () => hasRst && io.level('rst') === 0;
    let wasReset = inReset();

    io.i2c(addr, {
      accept: () => !inReset(),
      write(byte) {
        mask = byte & 0xff;
        writes++;
        io.mark();
        return true;
      },
      read() {
        reads++;
        io.mark();
        return mask;
      },
    });

    if (hasRst) {
      io.onPin('rst', (level) => {
        const asserted = level === 0;
        if (asserted) {
          if (!wasReset) resets++;
          mask = 0;
        }
        wasReset = asserted;
        io.mark();
      });
    }

    const state = () => ({
      mask,
      channels: channelFlags(mask),
      reset: inReset(),
      address: addr,
      enabledCount: POPCOUNT8[mask],
      writes,
      reads,
      resets,
    });
    let hasPublished = false; let pubMask = -1; let pubReset = false;

    return {
      state,
      publish() {
        const reset = inReset();
        if (hasPublished && mask === pubMask && reset === pubReset) return null;
        hasPublished = true; pubMask = mask; pubReset = reset;
        return { kind: 'mux', data: { mask, channels: channelFlags(mask), reset } };
      },
      power() {
        mask = 0;
        wasReset = inReset();
        io.mark();
      },
    };
  },
};

export default tca9548a;
