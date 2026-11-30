/**
 * [INPUT]: 依赖 ../define 的 num、flag、inputs、observe、observeInputs；world 的 io.spi（片选、字节、位翻转时的时钟相位与 next）与 io.after。
 * [OUTPUT]: 对外提供 max31855（Maxim MAX31855 冷端补偿热电偶数字转换器，只读 SPI）设备定义。
 * [POS]: sim/devices/input 的只读 SPI 温度器件；没有 MOSI 脚（SCK、CS、SO），总线按 SCK 归属、片选决定事务。
 *        依据 Maxim《MAX31855 Cold-Junction Compensated Thermocouple-to-Digital Converter》19-5793 Rev 5（1/15）：
 *        - Serial Interface 节、图 1/2：CS 拉低即在 SO 上输出 D31（tDV），D[30:18] 在 SCK 下降沿后依次给出（tDO），读完热电偶温度要 14 个时钟、整帧 32 个；CS 可在任何时候拉高；CS 释放后高阻（tTR）。
 *        - 表 2/3（Memory Map）：D[31:18] 14 位有符号热电偶温度（0.25 °C/LSB，表 4），D17 保留恒 0，D16 故障（SCV、SCG、OC 任一有效即 1），
 *          D[15:4] 12 位有符号冷端（内部）温度（0.0625 °C/LSB，表 5），D3 保留恒 0，D2 SCV 短接 VCC、D1 SCG 短接 GND、D0 OC 开路。
 *        - Serial Interface 节：转换一直在后台进行，故障与温度数据只在 CS 为高时更新；T+、T- 都未接（开路）时 D31 = 0、D[30:18] 全 1。
 *        - Thermal Characteristics 表：tCONV 典型 70 ms、最大 100 ms，取最大；tCONV_PU（上电后保证有效转换结果）最大 200 ms（注 6：转换从 VPOR 开始，第一次结果可能不准）。
 *        物理量：热电偶温度 temperature（°C，器件给出的冷端补偿后热端温度，按 14 位码范围 −2048..+2047.75）、冷端温度 coldJunction（°C，工作温度 −55..+125）、
 *        故障 open（OC）、shortGnd（SCG）、shortVcc（SCV）；码 = round(温度 / LSB) 的补码，转换结束时刻取值。注入的 temperature 就是芯片报告的值：
 *        手册写明它按标称灵敏度线性换算（注 4），热电偶非线性与各型号（K/J/N/T/S/E/R）的灵敏度差别不在这里重现。
 *        建模选择：上电满 tCONV_PU 才有第一次结果，之后每 100 ms 一次；结束时 CS 为低的那次转换不更新输出（手册“只在 CS 为高时更新”）。
 *        位翻转 SPI：首位在 CS 下降时出，之后每个时钟周期（上升沿 + 随后的下降沿）的下降沿移出下一位，即 CPHA 0、SCK 空闲低。手册不规定 MCU 的 SPI 模式，字节层不比对模式。
 *        不编造、计 unmodeled 并发事件的：上电后 tCONV_PU 之前就读（手册只说结果不保证有效，MISO 不驱动）、32 个时钟之后继续时钟（不驱动）、
 *        SCG/SCV 时 D[31:18] 的内容（手册未定义；照常给出注入温度的码，每读到一帧这样的数据计一次）。
 *        不建模：温度增益/偏移误差、冷端误差、电源噪声、热电偶输入偏置电流、SCK 速率上限（5 MHz，时序不在事务层）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { flag, inputs, num, observe, observeInputs } from '../define.mjs';

const CONVERSION_US = 100_000;
const POWER_UP_US = 200_000;

const INPUTS = inputs({
  temperature: num(-2048, 2047.75, 25), coldJunction: num(-55, 125, 25),
  open: flag(false), shortGnd: flag(false), shortVcc: flag(false),
}, {
  temperature: ['°C', 'Cold-junction-compensated thermocouple temperature as the converter reports it (14-bit, 0.25 °C).'],
  coldJunction: ['°C', 'Internal (cold-junction) temperature of the chip (12-bit, 0.0625 °C).'],
  open: [null, 'Thermocouple open (T+ and T- unconnected): OC fault, D0.'],
  shortGnd: [null, 'Thermocouple shorted to GND: SCG fault, D1.'],
  shortVcc: [null, 'Thermocouple shorted to VCC: SCV fault, D2.'],
});

const code = (value, lsb, bits) => {
  const half = 2 ** (bits - 1);
  const n = Math.min(half - 1, Math.max(-half, Math.round(value / lsb)));
  return n < 0 ? n + 2 ** bits : n;
};
const signed = (n, bits) => (n & 2 ** (bits - 1) ? n - 2 ** bits : n);

/* 一次转换的 32 位结果（表 2）；开路时 D31 = 0、D[30:18] 全 1（Serial Interface 节） */
function frameOf(q) {
  const tc = q.open ? 0x1fff : code(q.temperature, 0.25, 14);
  const faults = (q.shortVcc ? 4 : 0) | (q.shortGnd ? 2 : 0) | (q.open ? 1 : 0);
  return ((tc * 2 ** 18) + (faults ? 2 ** 16 : 0) + (code(q.coldJunction, 0.0625, 12) << 4) + faults) >>> 0;
}

export const max31855 = {
  type: 'max31855', needs: ['spi'], pins: ['sck', 'cs'], optionalPins: ['miso'], actions: ['set'],
  params: INPUTS, setParams: INPUTS,
  observations: [
    ...observeInputs(INPUTS),
    ...observe({ number: 'raw conversions reads unmodeled', boolean: 'selected', object: 'reading' }),
  ],
  create(io) {
    const q = Object.fromEntries(Object.keys(INPUTS).map((k) => [k, io.params[k]]));
    let result = null; let timer = null; let conversions = 0; let reads = 0; let unmodeled = 0;
    let selected = false; let sent = 0; let frame = null;
    const report = (reason) => { unmodeled++; io.emit('unmodeled', { reason }); };

    /* 后台转换：上电满 tCONV_PU 出第一次结果，之后每 tCONV 一次；CS 为低时完成的那次不更新输出 */
    const convert = (delay) => {
      timer = io.after(delay, () => {
        conversions++;
        if (!selected) { result = { frame: frameOf(q), short: q.shortGnd || q.shortVcc }; io.mark(); }
        convert(CONVERSION_US);
      });
    };
    const byteAt = (n) => (frame.frame >>> (24 - 8 * n)) & 0xff;

    io.spi({
      clock: { cpha: 0, cpol: 0 },
      select(on) {
        selected = on; sent = 0;
        if (on) {
          frame = result;
          if (frame === null) report('read before tCONV_PU after power-up: the datasheet guarantees no valid result yet');
          else { reads++; if (frame.short) report('D[31:18] while the thermocouple is shorted to GND or VCC are not defined by the datasheet'); }
        } else frame = null;
        io.mark();
      },
      next() { return frame === null || sent >= 4 ? undefined : byteAt(sent); },
      byte() {
        if (frame === null) return undefined;
        if (sent >= 4) { if (sent++ === 4) report('clocks beyond the 32-bit reading'); return undefined; }
        return byteAt(sent++);
      },
    });
    convert(POWER_UP_US);

    const state = () => {
      const f = result?.frame;
      return {
        ...q,
        raw: f ?? null,
        reading: f === undefined ? null : {
          celsius: signed(f >>> 18, 14) * 0.25, fault: Boolean(f & 0x10000),
          internal: signed((f >>> 4) & 0xfff, 12) * 0.0625, oc: Boolean(f & 1), scg: Boolean(f & 2), scv: Boolean(f & 4),
        },
        selected, conversions, reads, unmodeled,
      };
    };
    return {
      state,
      power(on) {
        timer?.(); timer = null; result = null; frame = null; selected = false;
        if (on) convert(POWER_UP_US);
        io.mark();
      },
      actions: {
        set(args) {
          for (const k of Object.keys(INPUTS)) if (args[k] !== undefined) q[k] = typeof INPUTS[k].min === 'number' ? Number(args[k]) : Boolean(args[k]);
          io.mark();
        },
      },
    };
  },
};
