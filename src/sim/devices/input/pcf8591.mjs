/**
 * [INPUT]: 依赖 ../define 的 address、input、num、observe、observeInputs、publisher、publishes；协议依据公开数据手册：
 *          NXP Semiconductors《PCF8591 8-bit A/D and D/A converter》Product data sheet Rev. 7（27 June 2013）§§7–8（Figs. 3–5, 8–13）。
 * [OUTPUT]: 对外提供 pcf8591（PCF8591 8 位 4 路 ADC + 1 路 DAC，I2C 0x48..0x4F）设备定义。
 * [POS]: sim/devices/input 的 I2C 混合信号 ADC/DAC 芯片；严格实现 Rev. 7 手册协议：
 *        - 7 位地址 0x48..0x4F（1001 A2 A1 A0）；
 *        - 写事务首字节写入控制字节（bit6=模拟输出使能、bits5:4=输入模式 00 四单端 / 01 三差分 / 10 混合 / 11 两差分、bit2=自动递增、bits1:0=通道号），后续字节写入 8 位 DAC 寄存器；
 *        - 读事务严格实现 §8.4 / Fig. 10 流水线滞后一字节行为：上电复位首字节固定返回 0x80；每次读出的字节是上一轮转换结果，同时在传输期间对当前通道执行新一轮 A/D 转换装入缓冲，自动递增按当前输入模式的通道总数（4/3/3/2）回绕；
 *        - 单端按无符号 8 位（0..255，LSB = VREF/256）、差分按 8 位二进制补码（-128..+127，Fig. 13）量化；DAC 理想输出 V_AOUT = VREF * dacCode / 256（关闭时高阻、观测值记 0 并由 dacEnabled 标示）；
 *        - 导出 control、inputMode、autoIncrement、channel、dacEnabled、dacCode、aout、lastAdc 发布状态及 ain0..ain3 / vref 可调物理量。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { address, input, num, observe, observeInputs, publisher, publishes } from '../define.mjs';

const AIN_NAMES = ['ain0', 'ain1', 'ain2', 'ain3'];
const MODE_CHANNELS = [4, 3, 3, 2];

const SET_PARAMS = {
  vref: input(num(0.5, 6.0, 3.3), 'V', 'Analog reference voltage VREF (relative to AGND = 0 V).'),
  ain0: input(num(0, 6.0, 0), 'V', 'Analog input voltage on pin AIN0.'),
  ain1: input(num(0, 6.0, 0), 'V', 'Analog input voltage on pin AIN1.'),
  ain2: input(num(0, 6.0, 0), 'V', 'Analog input voltage on pin AIN2.'),
  ain3: input(num(0, 6.0, 0), 'V', 'Analog input voltage on pin AIN3.'),
};

const OUTPUTS = publishes('converter', {
  control: ['number', 'Current 8-bit PCF8591 control register byte (DAC enable, input mode, auto-increment and channel).'],
  inputMode: ['number', 'Analog input programming mode (0 = four single-ended, 1 = three diff, 2 = mixed, 3 = two diff).'],
  autoIncrement: ['boolean', 'Auto-increment flag (control bit 2) advancing the active channel after each conversion.'],
  channel: ['number', 'Currently selected ADC channel number (0..3) in the PCF8591 control register.'],
  dacEnabled: ['boolean', 'Analog output enable flag (control bit 6); false leaves AOUT in high-impedance three-state.'],
  dacCode: ['number', '8-bit digital code currently stored in the PCF8591 DAC data register (0..255).'],
  aout: ['number', 'Ideal DAC output voltage on AOUT (VREF * dacCode / 256 when enabled, 0 when three-state).', 'V'],
  lastAdc: ['number', 'Most recent 8-bit ADC conversion result held in the output pipeline register (0x80 at POR).'],
});

const quantizeUnsigned = (v, vref) => Math.max(0, Math.min(255, Math.round((v / vref) * 256)));
const quantizeSigned = (v, vref) => Math.max(-128, Math.min(127, Math.round((v / vref) * 256))) & 0xff;

function sampleChannel(mode, channel, q) {
  const { vref, ain0, ain1, ain2, ain3 } = q;
  switch (mode) {
    case 0: { // Four single-ended inputs: AIN0..AIN3
      const ch = channel & 3;
      return quantizeUnsigned(ch === 0 ? ain0 : ch === 1 ? ain1 : ch === 2 ? ain2 : ain3, vref);
    }
    case 1: // Three differential inputs: AIN0-AIN3, AIN1-AIN3, AIN2-AIN3
      if (channel === 0) return quantizeSigned(ain0 - ain3, vref);
      if (channel === 1) return quantizeSigned(ain1 - ain3, vref);
      if (channel === 2) return quantizeSigned(ain2 - ain3, vref);
      return 0;
    case 2: // Mixed: AIN0, AIN1 single-ended; AIN2-AIN3 differential
      if (channel === 0) return quantizeUnsigned(ain0, vref);
      if (channel === 1) return quantizeUnsigned(ain1, vref);
      if (channel === 2) return quantizeSigned(ain2 - ain3, vref);
      return 0;
    case 3: // Two differential inputs: AIN0-AIN1, AIN2-AIN3
      if (channel === 0) return quantizeSigned(ain0 - ain1, vref);
      if (channel === 1) return quantizeSigned(ain2 - ain3, vref);
      return 0;
    default:
      return 0;
  }
}

export const pcf8591 = {
  type: 'pcf8591',
  chips: ['PCF8591', 'PCF8591T', 'PCF8591P'],
  needs: ['i2c'],
  pins: ['sda', 'scl'],
  optionalPins: ['aout'],
  actions: ['set'],
  params: {
    address: {
      ...address(0x48),
      check: (v) => Number.isInteger(v) && v >= 0x48 && v <= 0x4f,
      hint: '7-bit address 0x48..0x4F (A2..A0 pins)',
    },
    ...SET_PARAMS,
  },
  setParams: SET_PARAMS,
  observations: [
    ...OUTPUTS,
    ...observeInputs(SET_PARAMS),
    ...observe({ number: 'address writes reads conversions' }),
  ],
  create(io) {
    const addr = io.params.address;
    const hasAout = io.has('aout');
    const q = {
      vref: io.params.vref,
      ...Object.fromEntries(AIN_NAMES.map((name) => [name, io.params[name]])),
    };

    let control = 0x00;
    let dacCode = 0x00;
    let adcBuffer = 0x80; // Rev. 7 §8.4: first byte read after POR is 0x80
    let aoutVal = 0;
    let writes = 0;
    let reads = 0;
    let conversions = 0;
    let writeIndex = 0;

    const dacEnabled = () => Boolean(control & 0x40);
    const inputMode = () => (control >> 4) & 3;
    const autoIncrement = () => Boolean(control & 0x04);
    const activeChannel = () => control & 3;

    const syncAout = () => {
      aoutVal = (control & 0x40) ? +((q.vref * dacCode) / 256).toFixed(6) : 0;
      if (hasAout) io.analog('aout', aoutVal);
    };

    const resetChip = () => {
      control = 0x00;
      dacCode = 0x00;
      adcBuffer = 0x80;
      writeIndex = 0;
      syncAout();
    };
    resetChip();

    io.i2c(addr, {
      begin(write) {
        if (write) writeIndex = 0;
      },
      write(byte) {
        const val = byte & 0xff;
        if (writeIndex === 0) {
          control = val;
        } else {
          dacCode = val;
        }
        writeIndex++;
        writes++;
        syncAout();
        io.mark();
        return true;
      },
      read() {
        const out = adcBuffer;
        const mode = inputMode();
        const ch = activeChannel();
        adcBuffer = sampleChannel(mode, ch, q);
        if (autoIncrement()) {
          const nextCh = (ch + 1) % MODE_CHANNELS[mode];
          control = (control & 0xfc) | nextCh;
        }
        reads++;
        conversions++;
        io.mark();
        return out;
      },
    });

    const pubState = () => ({
      control,
      inputMode: inputMode(),
      autoIncrement: autoIncrement(),
      channel: activeChannel(),
      dacEnabled: dacEnabled(),
      dacCode,
      aout: aoutVal,
      lastAdc: adcBuffer,
    });
    const state = () => ({
      ...pubState(),
      ...q,
      address: addr,
      writes,
      reads,
      conversions,
    });

    return {
      state,
      publish: publisher(OUTPUTS, pubState),
      power(on) {
        resetChip();
        if (!on && hasAout) io.analog('aout', 0);
        io.mark();
      },
      actions: {
        set(args) {
          let changed = false;
          if (args.vref !== undefined) { q.vref = args.vref; changed = true; syncAout(); }
          for (const name of AIN_NAMES) {
            if (args[name] !== undefined) { q[name] = args[name]; changed = true; }
          }
          if (changed) io.mark();
        },
      },
    };
  },
};

export default pcf8591;
