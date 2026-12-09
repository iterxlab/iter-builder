/**
 * [INPUT]: 依赖 ../define 的 num、flag、inputs、observe、observeInputs；world 的 io.spi（片选、字节、位翻转时的时钟相位与 next）与 io.after。
 * [OUTPUT]: 对外提供 max6675（Maxim MAX6675 K 型热电偶数字转换器，只读 SPI）设备定义。
 * [POS]: sim/devices/input 的只读 SPI 温度器件；没有 MOSI 脚（SCK、CS、SO），总线按 SCK 归属、片选决定事务。
 *        依据 Maxim《MAX6675 Cold-Junction-Compensated K-Thermocouple-to-Digital Converter (0°C to +1024°C)》19-2235 Rev 3（6/21）：
 *        - Serial Interface 节、图 1a/1b/2：CS 拉低即在 SO 上输出第一位 D15，读完一次要 16 个时钟；SO 在 SCK 下降沿后更新（tDO），CS 释放后高阻（tTR）。
 *          D15 恒 0（dummy sign bit），D14..D3 是 12 位温度（MSB 在前，0.25 °C/LSB；General Description、Digitization 节：全 0 = 0 °C、全 1 = +1023.75 °C），
 *          D2 正常为 0、热电偶开路时为 1（Open Thermocouple 节），D1 恒 0（器件 ID），D0 高阻（three-state）。
 *        - Serial Interface 节：CS 拉低立即停止转换，CS 拉高开始新的转换；电气特性表 Conversion Time 典型 0.17 s、最大 0.22 s，取最大 220 ms。
 *        物理量：热端温度 temperature（°C，器件量程 0..1023.75，越界按用法错误失败）与开路 open（D2）；码 = round(温度 / 0.25)，转换结束时刻取值。
 *        建模选择（手册只写了“CS 高开始转换”）：CS 保持高电平期间转换背靠背进行，每次 220 ms，读到的是最近一次完成的转换；上电时 CS 不为低即开始第一次转换。
 *        位翻转 SPI：首位在 CS 下降时出，之后每个时钟周期（上升沿 + 随后的下降沿；图 1b 中 CS 下降后先是 tCSS 到 SCK 上升）的下降沿移出下一位，
 *        即 CPHA 0、SCK 空闲低；D0 不驱动。
 *        硬件 SPI（字节层）：D0 高阻在字节里按总线空闲电平 1 给出（与没人驱动 MISO 时读到 0xFF 同一约定）；手册不规定 MCU 的 SPI 模式，字节层不比对模式。
 *        不编造、计 unmodeled 并发事件的：上电后第一次转换完成前就读（手册没说此时 SO 是什么，MISO 不驱动）、16 个时钟之后继续时钟（不驱动）、
 *        开路时 D14..D3 的内容（手册未定义；这里照常给出注入温度的转换值，每读到一帧这样的数据计一次）。
 *        不建模：冷端补偿误差、热电偶非线性与 ±温度误差、冷端温度（MAX6675 不输出）、电源噪声、SCK 速率上限（4.3 MHz，时序不在事务层）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { flag, inputs, num, observe, observeInputs } from '../define.mjs';

const CONVERSION_US = 220_000;
const LSB_C = 0.25;

const INPUTS = inputs({ temperature: num(0, 1023.75, 25), open: flag(false) }, {
  temperature: ['°C', 'Hot-junction temperature of the type-K thermocouple (the converter range is 0..+1023.75 °C).'],
  open: [null, 'Thermocouple input open (not connected): bit D2 of the reading goes high.'],
});

/* 一次转换的 16 位结果：D15 = 0、D14..D3 温度码、D2 开路、D1 = 0；D0 高阻另算 */
const frameOf = (temperature, open) => ((Math.min(0xfff, Math.max(0, Math.round(temperature * 4))) << 3) | (open ? 0x4 : 0)) & 0x7ffe;

export const max6675 = {
  type: 'max6675', needs: ['spi'], pins: ['sck', 'cs'], optionalPins: ['miso'], actions: ['set'],
  params: INPUTS, setParams: INPUTS,
  observations: [
    ...observeInputs(INPUTS),
    ...observe({ number: 'raw conversions reads unmodeled', boolean: 'converting selected', object: 'reading' }),
  ],
  create(io) {
    const q = { temperature: io.params.temperature, open: io.params.open };
    let hasResult = false; let resultFrame = 0; let resultOpen = false;
    let converting = null; let conversions = 0; let reads = 0; let unmodeled = 0;
    let selected = false; let sent = 0; let hasFrame = false; let frameVal = 0;
    const report = (reason) => { unmodeled++; io.emit('unmodeled', { reason }); };

    const stopConversion = () => { if (converting) { converting(); converting = null; } };
    const onConverted = () => {
      converting = null;
      hasResult = true; resultFrame = frameOf(q.temperature, q.open); resultOpen = q.open;
      conversions++;
      io.mark();
      converting = io.after(CONVERSION_US, onConverted);
    };
    const startConversion = () => {
      stopConversion();
      converting = io.after(CONVERSION_US, onConverted);
    };

    io.spi({
      clock: { cpha: 0, cpol: 0 },
      select(on) {
        if (on) {
          selected = true; sent = 0; stopConversion();
          hasFrame = hasResult;
          if (!hasFrame) report('read before the first conversion after power-up completed');
          else { frameVal = resultFrame; reads++; if (resultOpen) report('D14..D3 while the thermocouple is open are not defined by the datasheet'); }
        } else {
          selected = false; hasFrame = false;
          startConversion();
        }
        io.mark();
      },
      next() {
        if (!hasFrame || sent >= 2) return undefined;
        return sent === 0 ? { value: frameVal >> 8, hiz: 0 } : { value: frameVal & 0xff, hiz: 0x01 };
      },
      byte() {
        if (!hasFrame) return undefined;
        if (sent >= 2) { if (sent++ === 2) report('clocks beyond the 16-bit reading'); return undefined; }
        return sent++ === 0 ? frameVal >> 8 : (frameVal & 0xff) | 0x01;
      },
    });

    if (io.level('cs') !== 0) startConversion();

    const state = () => ({
      temperature: q.temperature, open: q.open,
      raw: hasResult ? resultFrame : null,
      reading: !hasResult ? null : { celsius: (resultFrame >> 3) * LSB_C, open: resultOpen },
      converting: converting !== null, selected, conversions, reads, unmodeled,
    });
    return {
      state,
      power(on) {
        stopConversion(); hasResult = false; hasFrame = false; selected = false;
        if (on && io.level('cs') !== 0) startConversion();
        io.mark();
      },
      actions: {
        set(args) {
          if (args.temperature !== undefined) q.temperature = Number(args.temperature);
          if (args.open !== undefined) q.open = Boolean(args.open);
          io.mark();
        },
      },
    };
  },
};
