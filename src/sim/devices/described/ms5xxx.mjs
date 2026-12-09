/**
 * [INPUT]: 依赖 ../define 的 inputs、num、observe（ms5611Spi / ms5803_01baSpi / ms5803_14baSpi 共享同一套 PROM 与反解系数；五份 I2C 描述文件仍为可 JSON 序列化的纯数据）。
 * [OUTPUT]: 对外提供 ms5611、ms580301ba、ms580314ba、ms583730ba、ms583702ba 五份描述文件（TE / MEAS 一字节命令型气压传感器，I2C）、ms5611Spi / ms5803_01baSpi / ms5803_14baSpi（MS5xxx 四线 SPI 模式 0/3 设备定义）与 crc4(words, layout)，
 *           由 ./engine 的 describedDevice 变成设备定义（type ms5611、ms5803-01ba、ms5803-14ba、ms5837-30ba、ms5837-02ba），SPI 变体对应 type ms5611-spi / ms5803-01ba-spi / ms5803-14ba-spi。
 * [POS]: sim/devices/described 的命令/应答型气压传感器族；五颗芯片接口相同（只有命令表里 OSR 的档数、PROM 字数与 CRC 位置不同），换算公式的系数不同，同一个 family() 产出五份纯数据。依据：
 *        MS5611-01BA03 数据手册（06/2017）、MS5803-01BA 数据手册（08/2017）、MS5803-14BA 数据手册 DA5803-14BA_005（2012-09-07，ECN1703）、
 *        MS5837-30BA 数据手册 REV C6（02/2025）、MS5837-02BA 数据手册（07/2017）、AN520 C-code example（AN520_004，2011-08-09，CRC-4 例题）。
 *        地址（I2C 节）：MS5611 / MS5803 为 111011C·，C 是 CSB 脚的反 → CSB 高 0x76、CSB 低 0x77；MS5837 固定 1110110 = 0x76。
 *        命令（Command structure 图）：0x1E 复位；0x40 + 2i 转换 D1、0x50 + 2i 转换 D2（i = OSR 256/512/1024/2048/4096，MS5837 另有 i = 5 即 OSR 8192）；0x00 读 ADC（24 位，MSB 先）；
 *        0xA0 + 2k 读 PROM 第 k 字（16 位，MSB 先；MS5611/MS5803 k = 0..7，MS5837 只有 0..6，0xAE 不在其命令表里）。表外命令码计 unmodeled。
 *        转换序列节：转换完成前不读、或重复读 ADC 得 0；转换中读 ADC 得 0 且“转换不停、最终结果会错”，转换中再发转换命令“结果不正确”——这两种情况手册没给出错的值，计 unmodeled。
 *        转换时间（ADC 表）：MS5611、MS5803 与 MS5837-30BA 用典型值 0.54/1.06/2.08/4.13/8.22（/16.44）ms；MS5837-02BA 只给最大值 0.56/1.10/2.17/4.32/8.61/17.2 ms，按最大值。
 *        复位（Reset sequence 图）：MS5611 / MS5803 标 2.8 ms RELOAD，期间命令丢弃（计 ignored）；MS5837 没给时间，按立即完成。手册要求上电后先复位才装入 PROM：复位前读 PROM 计 unmodeled（仍给出该字）。
 *        PROM（Memory PROM mapping 图）：MS5611/MS5803 第 0 字厂家保留、1..6 是 C1..C6、第 7 字是序列码与低 4 位 CRC（AN520：第 7 字低字节置 0 后对 8 个字做 CRC-4，多项式 0x3000）；
 *        MS5837 第 0 字 bit15..12 是 CRC、bit11..5 是型号（-30BA01 与 -02BA01 都是 0000000，Version PROM Word 0 节）、其余厂家设置，1..6 是 C1..C6（手册 C 代码：第 0 字高 4 位置 0、补第 7 字 0 后同样的 CRC-4）。
 *        C1..C6 取各手册换算流程图里的 Example / Typical 列；手册没给值的第 0 字厂家位与第 7 字序列码按最少假设取 0（真片逐颗不同，库只用它们算 CRC）。
 *        换算（流程图与二阶补偿图，整数位宽按手册）：dT = D2 − C5·2^8；TEMP = 2000 + dT·C6 / 2^23（0.01 °C）；OFF = C2·2^a + C4·dT / 2^b；SENS = C1·2^c + C3·dT / 2^d；
 *        P = (D1·SENS / 2^21 − OFF) / 2^e；二阶：TEMP < 20 °C 时 T2 = tl·dT²、OFF2 = ol·(TEMP − 2000)²、SENS2 = sl·(TEMP − 2000)²，TEMP < −15 °C 再加 ovl·(TEMP + 1500)²、svl·(TEMP + 1500)²，
 *        TEMP ≥ 20 °C 时 T2 = th·dT²、OFF2 = oh·(TEMP − 2000)²（MS5803-01BA TEMP ≥ 45 °C 时 SENS2 −= (TEMP − 4500)² / 8）；最后 TEMP −= T2、OFF −= OFF2、SENS −= SENS2。
 *        反解（物理量 → 原始码，闭式）：目标 F = 温度 × 100 + x（手册整数换算向下取整，MS5837-30BA 例题 dT = −5962 → TEMP 1981 即 floor；无二阶项时 x = 0.5 瞄准 LSB 中点，有 T2 时 x = k，使 floor(k·dT) − floor(T2) 落回 F），F − 2000 = k·dT − t·dT²（k = C6 / 2^23，t 按 F 与 2000 比较选低/高温支，t = 0 时线性），取靠近线性解的根，round 成整数后 D2 = dT + C5·2^8；
 *        再用这个 dT 算 TEMP、OFF、SENS 与二阶修正，D1 = round(((P × 单位 + 0.5)·2^e + OFF) · 2^21 / SENS)，单位 0.01 mbar（MS5611、MS5803-01BA、MS5837-02BA）或 0.1 mbar（MS5803-14BA、MS5837-30BA）；
 *        D1、D2 钳进 24 位。整数运算的库读回与注入值差不超过一个 LSB（0.01 °C、0.01 / 0.1 mbar）。物理量范围取各流程图的 PMIN..PMAX、TMIN..TMAX。
 *        MS5611 SPI（ms5611-spi）：模式 0/3，同一笔 CS 内先发 1 字节命令字（0x1E 复位 2.8 ms、0x40+2i 转换 D1、0x50+2i 转换 D2、0x00 随后读 3 字节大端 ADC、0xA0+2k 随后读 2 字节大端 PROM），与 I2C 共用同一份 PROM 与一阶/二阶反解算法。
 *        不建模：转换期间读 ADC 或再发转换之后的错误结果（计 unmodeled）；电源与噪声。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

import { inputs, num, observe } from '../define.mjs';

/** CRC-4（AN520 crc4() 与 MS5837 手册 C 代码）：words 是 PROM 字；layout 'word7' = CRC 在第 7 字低 4 位，'word0' = CRC 在第 0 字高 4 位（7 个字，补第 7 字 0）。 */
export function crc4(words, layout) {
  const w = Array.from({ length: 8 }, (_, i) => words[i] ?? 0);
  if (layout === 'word7') w[7] &= 0xff00; else { w[0] &= 0x0fff; w[7] = 0; }
  let rem = 0;
  for (let cnt = 0; cnt < 16; cnt++) {
    rem ^= cnt % 2 === 1 ? w[cnt >> 1] & 0xff : w[cnt >> 1] >> 8;
    for (let bit = 8; bit > 0; bit--) rem = rem & 0x8000 ? ((rem << 1) ^ 0x3000) & 0xffff : (rem << 1) & 0xffff;
  }
  return (rem >> 12) & 0x0f;
}

/* PROM：C1..C6 放进各自的字，按版式写进 CRC */
function promWords(c, layout) {
  const words = layout === 'word7' ? [0, ...c, 0] : [0, ...c];
  const crc = crc4(words, layout);
  if (layout === 'word7') words[7] = (words[7] & 0xfff0) | crc; else words[0] = (crc << 12) | (words[0] & 0x0fff);
  return words;
}

const lit = (v) => ({ lit: v });
const D2 = 'l.kind';

function family({ type, title, chips, datasheet, address, prom, layout, osrTimesUs, resetUs, temperature, pressure, unit, k: [a, b, c, d, e], second }) {
  const [C1, C2, C3, C4, C5, C6] = prom;
  const words = promWords(prom, layout);
  const kT = C6 / 2 ** 23;
  /* 温度反解：X = F − 2000；t = 0 → X / k；否则 (k − √(k² − 4tX)) / (2t) */
  /* 手册的整数换算向下取整（MS5837-30BA 例题 dT = −5962 → TEMP 1981）：结果 = floor(k·dT) − floor(T2)。
   * 没有二阶项（t = 0）时瞄准 LSB 中点（+0.5），floor 正好落回注入值；有 T2 时连续解满足 k·dT − T2 = 目标 + x，floor 之差 = 目标 + floor(x + frac(T2))，
   * x 取一个 dT 步长 k（盖住 dT 取整带来的 ±k/2 误差），frac(T2) 落在 [0, 1 − k) 时正好是目标。 */
  const X = (t) => ['q.temperature', ['mul', 100], ['add', t === 0 ? 0.5 : kT], ['sub', 2000]];
  const root = (t) => (t === 0 ? [X(t), ['div', kT]] : [X(t), ['mul', -4 * t], ['add', kT * kT], ['sqrt'], ['mul', -1], ['add', kT], ['div', 2 * t]]);
  const DT = ['q.temperature', ['lt', 20], ['if', root(second.tl), root(second.th)], ['round']];
  const sq = ['f.temp', ['sub', 2000], ['pow', 2]];
  const vl = ['f.temp', ['add', 1500], ['pow', 2]];
  const vh = ['f.temp', ['sub', 4500], ['pow', 2]];
  const low = ['f.temp', ['lt', 2000]];
  const veryLow = ['f.temp', ['lt', -1500]];
  const veryHigh = ['f.temp', ['ge', 4500]];
  const fields = {
    dt: DT,
    /* 手册的整数变量：除以 2^n 向下取整，二阶补偿用的是这个整数 TEMP */
    temp: ['f.dt', ['mul', C6], ['div', 2 ** 23], ['floor'], ['add', 2000]],
    off: ['f.dt', ['mul', C4], ['div', 2 ** b], ['floor'], ['add', C2 * 2 ** a]],
    sens: ['f.dt', ['mul', C3], ['div', 2 ** d], ['floor'], ['add', C1 * 2 ** c]],
    off2: [low, ['if', [sq, ['mul', second.ol], ['add', [veryLow, ['if', [vl, ['mul', second.ovl]], 0]]]], [sq, ['mul', second.oh]]]],
    sens2: [low, ['if', [sq, ['mul', second.sl], ['add', [veryLow, ['if', [vl, ['mul', second.svl]], 0]]]], [veryHigh, ['if', [vh, ['mul', second.svh]], 0]]]],
    d1: ['q.pressure', ['mul', unit], ['add', 0.5], ['mul', 2 ** e], ['add', ['f.off', ['sub', 'f.off2']]], ['mul', 2 ** 21], ['div', ['f.sens', ['sub', 'f.sens2']]], ['round'], ['clamp', 0, 0xffffff]],
    d2: ['f.dt', ['add', C5 * 256], ['clamp', 0, 0xffffff]],
    code: [D2, ['eq', lit('d2')], ['if', 'f.d2', 'f.d1']],
  };
  const convert = (kind, i) => ({
    code: (kind === 'd1' ? 0x40 : 0x50) + 2 * i,
    do: [{
      if: 'run.adc',
      then: [{ unmodeled: 'conversion command during a conversion (datasheet: result is incorrect)' }],
      else: [{ label: { kind, osr: i } }, { reg: 'ready', set: 0 },
        { start: 'adc', measure: 'conversion', repeat: 'once', done: [{ reg: 'adc', set: 'f.code' }, { reg: kind, set: 'f.code' }, { reg: 'ready', set: 1 }] }],
    }],
  });
  const promRead = (k) => ({
    code: 0xa0 + 2 * k,
    do: [{ if: ['l.loaded', ['not']], then: [{ unmodeled: 'PROM read before the reset that loads it' }] }, { slot: 'answer', frame: `prom${k}` }],
  });
  return {
    type, title, chips, datasheet, address,
    quantities: {
      temperature: { ...temperature, unit: '°C', description: 'Temperature at the sensor.' },
      pressure: { ...pressure, unit: 'mbar', description: 'Absolute pressure at the sensor port.' },
    },
    registers: { adc: { reset: 0 }, ready: { reset: 0 }, d1: { reset: 0 }, d2: { reset: 0 } },
    labels: { kind: null, osr: 0, loaded: false },
    measurements: {
      conversion: { timeUs: ['l.osr', ['table', lit(osrTimesUs)]], sample: 'end', fields },
    },
    frames: {
      ...Object.fromEntries(words.map((w, k) => [`prom${k}`, { fields: [{ value: w, bytes: 2 }] }])),
      adc: { fields: [{ value: 'r.adc', bytes: 3 }] },
      zero: { fields: [{ value: 0, bytes: 3 }] },
    },
    protocol: 'command',
    command: { bytes: 1 },
    read: { idle: null },
    commands: [
      { code: 0x1e, do: [{ reset: true }, { label: { loaded: true } }, { busy: resetUs }] },
      ...['d1', 'd2'].flatMap((kind) => osrTimesUs.map((_, i) => convert(kind, i))),
      {
        code: 0x00,
        do: [{
          if: 'run.adc',
          then: [{ unmodeled: 'ADC read during a conversion (datasheet: reads 0 and the running result will be wrong)' }, { slot: 'answer', frame: 'zero' }],
          else: [{ if: 'r.ready', then: [{ slot: 'answer', frame: 'adc' }, { reg: 'ready', set: 0 }], else: [{ slot: 'answer', frame: 'zero' }] }],
        }],
      },
      ...words.map((_, k) => promRead(k)),
    ],
    state: {
      temperature: 'q.temperature', pressure: 'q.pressure', d1: 'r.d1', d2: 'r.d2', ready: ['r.ready', ['bool']], converting: 'run.adc',
      measurements: 'c.measurements', ignored: 'c.ignored', unmodeled: 'c.unmodeled',
    },
  };
}

const TE = (name, version, url, sections) => [{ name, version, url, sections }];
const SECTIONS = ['I2C interface (address 111011Cx)', 'Commands / Figure: command structure', 'Conversion sequence (ADC read 0 before / after / during a conversion)', 'Reset sequence',
  'PROM read sequence and Memory PROM mapping', 'Pressure and temperature calculation (flow chart, example values)', 'Second order temperature compensation', 'ADC conversion time table'];
const CSB = { default: 0x77, allowed: [0x77, 0x76], hint: '0x77 (CSB low) | 0x76 (CSB high)' };
const OSR5 = [540, 1060, 2080, 4130, 8220];

const MS5611_PROM = [40127, 36924, 23317, 23282, 33464, 28312];
const MS5611_SECOND = { tl: 2 ** -31, ol: 5 / 2, sl: 5 / 4, ovl: 7, svl: 11 / 2, th: 0, oh: 0, svh: 0 };

export const ms5611 = family({
  type: 'ms5611', title: 'TE MS5611-01BA03 barometric pressure sensor (I2C)', chips: ['MS5611-01BA03', 'MS5611-01BA'],
  datasheet: TE('TE Connectivity MS5611-01BA03 Barometric Pressure Sensor data sheet', '06/2017 (AMSYS distribution copy)', 'https://www.amsys-sensor.com/downloads/data/MS5611-01BA03-AMSYS-datasheet.pdf', SECTIONS)
    .concat(TE('MEAS AN520 C-code example for MS56xx, MS57xx and MS58xx', 'AN520_004 (2011-08-09)', 'https://www.amsys-sensor.com/downloads/notes/MS5XXX-C-code-example-for-MS56xx-MS57xx-MS58xx-AMSYS-an520e.pdf', ['crc4()', 'CRC example 0x3132..0x4500 → 0xB'])),
  address: CSB, prom: MS5611_PROM, layout: 'word7', osrTimesUs: OSR5, resetUs: 2800,
  temperature: { min: -40, max: 85, default: 25 }, pressure: { min: 10, max: 1200, default: 1013.25 }, unit: 100, k: [16, 7, 15, 8, 15],
  second: MS5611_SECOND,
});

/* MS5xxx 四线 SPI（模式 0/3）：与 I2C 共用同一份 PROM、CRC-4、OSR 时序与一阶/二阶闭式反解 */
function ms5xxxInverse({ prom, unit, k, second: s }, temperature, pressure) {
  const [C1, C2, C3, C4, C5, C6] = prom;
  const kT = C6 / 2 ** 23;
  const t = temperature < 20 ? s.tl : s.th;
  const x = temperature * 100 + (t === 0 ? 0.5 : kT) - 2000;
  const dt = Math.round(t === 0 ? x / kT : (kT - Math.sqrt(kT * kT - 4 * t * x)) / (2 * t));
  const temp = Math.floor((dt * C6) / 2 ** 23) + 2000;
  const off = Math.floor((dt * C4) / 2 ** k[1]) + C2 * 2 ** k[0];
  const sens = Math.floor((dt * C3) / 2 ** k[3]) + C1 * 2 ** k[2];
  const sq = (temp - 2000) ** 2;
  const vl = (temp + 1500) ** 2;
  const off2 = temp < 2000 ? sq * s.ol + (temp < -1500 ? vl * s.ovl : 0) : sq * s.oh;
  const sens2 = temp < 2000 ? sq * s.sl + (temp < -1500 ? vl * s.svl : 0) : sq * s.svh;
  const clamp24 = (v) => Math.min(0xffffff, Math.max(0, v));
  const d1 = clamp24(Math.round((((pressure * unit + 0.5) * 2 ** k[4]) + (off - off2)) * 2 ** 21 / (sens - sens2)));
  const d2 = clamp24(dt + C5 * 256);
  return { d1, d2 };
}

const ZERO_3 = [0, 0, 0];

function createMs5xxxSpi(cfg) {
  const sceneParams = {
    temperature: num(cfg.temperature.min, cfg.temperature.max, cfg.temperature.default),
    pressure: num(cfg.pressure.min, cfg.pressure.max, cfg.pressure.default),
  };
  const words = promWords(cfg.prom, cfg.layout ?? 'word7');
  const promBytes = words.map((w) => [(w >> 8) & 0xff, w & 0xff]);
  return {
    type: cfg.type,
    chips: cfg.chips,
    needs: ['spi'],
    pins: ['mosi', 'sck', 'cs'],
    optionalPins: ['miso'],
    actions: ['set'],
    params: { ...sceneParams },
    setParams: inputs(sceneParams, {
      temperature: ['°C', 'Temperature at the sensor.'],
      pressure: ['mbar', 'Absolute pressure at the sensor port.'],
    }),
    observations: observe({
      number: 'temperature pressure d1 d2 measurements ignored unmodeled',
      boolean: 'ready converting',
    }, { temperature: '°C', pressure: 'mbar' }),
    create(io) {
      const scene = { temperature: io.params.temperature, pressure: io.params.pressure };
      let adc = 0; let d1 = 0; let d2 = 0; let ready = false; let loaded = false;
      let readyAt = 0; let timer = null;
      let measurements = 0; let ignored = 0; let unmodeled = 0;
      let selected = false; let gotCmd = false; let reply = null; let offset = 0; let lost = false;
      const adcReply = [0, 0, 0];
      let memoT = NaN; let memoP = NaN; let memoCodes = null;

      const report = (reason, detail = {}) => { unmodeled++; io.emit('unmodeled', { reason, ...detail }); };
      const stopConv = () => { timer?.(); timer = null; };
      const resetState = () => { stopConv(); adc = 0; d1 = 0; d2 = 0; ready = false; loaded = false; readyAt = 0; };

      const startConv = (kind, osr) => {
        if (timer) { report('conversion command during a conversion (datasheet: result is incorrect)'); return; }
        ready = false;
        timer = io.after(OSR5[osr], () => {
          timer = null;
          if (scene.temperature !== memoT || scene.pressure !== memoP) {
            memoT = scene.temperature;
            memoP = scene.pressure;
            memoCodes = ms5xxxInverse(cfg, memoT, memoP);
          }
          const code = kind === 'd2' ? memoCodes.d2 : memoCodes.d1;
          adc = code;
          if (kind === 'd2') d2 = code; else d1 = code;
          ready = true;
          measurements++;
          io.mark();
        });
      };

      const runCommand = (cmd) => {
        if (io.nowUs() < readyAt) { ignored++; return; }
        if (cmd === 0x1e) { resetState(); loaded = true; readyAt = io.nowUs() + 2800; io.mark(); return; }
        if (cmd >= 0x40 && cmd <= 0x48 && (cmd & 1) === 0) { startConv('d1', (cmd - 0x40) >> 1); return; }
        if (cmd >= 0x50 && cmd <= 0x58 && (cmd & 1) === 0) { startConv('d2', (cmd - 0x50) >> 1); return; }
        if (cmd === 0x00) {
          if (timer) { report('ADC read during a conversion (datasheet: reads 0 and the running result will be wrong)'); reply = ZERO_3; return; }
          if (ready) { adcReply[0] = (adc >> 16) & 0xff; adcReply[1] = (adc >> 8) & 0xff; adcReply[2] = adc & 0xff; reply = adcReply; ready = false; return; }
          reply = ZERO_3;
          return;
        }
        if (cmd >= 0xa0 && cmd <= 0xae && (cmd & 1) === 0) {
          if (!loaded) report('PROM read before the reset that loads it');
          reply = promBytes[(cmd - 0xa0) >> 1];
          return;
        }
        report('command not in the datasheet command table', { command: cmd });
        lost = true;
      };

      io.spi({
        clock: { cpol: 'auto', cpha: 'cpol' },
        select(on) { selected = on; gotCmd = false; reply = null; offset = 0; lost = false; },
        next() { return selected && !lost && gotCmd && reply !== null ? (reply[offset] ?? 0x00) : undefined; },
        byte(b, mode) {
          if (!selected || lost) return undefined;
          if (mode !== null && mode !== 0 && mode !== 3) { lost = true; report(`SPI mode ${mode}; MS5xxx requires mode 0 or 3`, { mode }); return undefined; }
          if (!gotCmd) {
            if (b === null) { lost = true; report('no data on MOSI for MS5xxx SPI command'); return undefined; }
            gotCmd = true;
            runCommand(b);
            return undefined;
          }
          if (reply === null) return undefined;
          return reply[offset++] ?? 0x00;
        },
      });
      resetState();

      return {
        state: () => ({
          temperature: scene.temperature, pressure: scene.pressure,
          d1, d2, ready, converting: timer !== null,
          measurements, ignored, unmodeled,
        }),
        power(on) {
          selected = false; gotCmd = false; reply = null; offset = 0; lost = false;
          if (on) resetState(); else stopConv();
        },
        actions: {
          set(a) {
            if (a.temperature !== undefined) scene.temperature = Number(a.temperature);
            if (a.pressure !== undefined) scene.pressure = Number(a.pressure);
          },
        },
      };
    },
  };
}

export const ms5611Spi = createMs5xxxSpi({
  type: 'ms5611-spi',
  chips: ['MS5611-01BA03', 'MS5611-01BA', 'MS5611'],
  prom: MS5611_PROM,
  temperature: { min: -40, max: 85, default: 25 },
  pressure: { min: 10, max: 1200, default: 1013.25 },
  unit: 100,
  k: [16, 7, 15, 8, 15],
  second: MS5611_SECOND,
});

export const ms5803_01baSpi = createMs5xxxSpi({
  type: 'ms5803-01ba-spi',
  chips: ['MS5803-01BA', 'MS5803'],
  prom: [40127, 36924, 23317, 23282, 33464, 28312],
  temperature: { min: -40, max: 85, default: 25 },
  pressure: { min: 10, max: 1300, default: 1013.25 },
  unit: 100,
  k: [16, 7, 15, 8, 15],
  second: { tl: 2 ** -31, ol: 3, sl: 7 / 8, ovl: 0, svl: 2, th: 0, oh: 0, svh: -1 / 8 },
});

export const ms5803_14baSpi = createMs5xxxSpi({
  type: 'ms5803-14ba-spi',
  chips: ['MS5803-14BA'],
  prom: [46546, 42845, 29751, 29457, 32745, 29059],
  temperature: { min: -40, max: 85, default: 25 },
  pressure: { min: 0, max: 14000, default: 1013.25 },
  unit: 10,
  k: [16, 7, 15, 8, 15],
  second: { tl: 3 / 2 ** 33, ol: 3 / 2, sl: 5 / 8, ovl: 7, svl: 4, th: 7 / 2 ** 37, oh: 1 / 16, svh: 0 },
});

export const ms580301ba = family({
  type: 'ms5803-01ba', title: 'TE MS5803-01BA variometer pressure sensor (I2C)', chips: ['MS5803-01BA'],
  datasheet: TE('TE Connectivity MS5803-01BA Miniature Variometer Module data sheet', '08/2017 (AMSYS distribution copy)', 'https://www.amsys.de/downloads/data/MS5803-01BA-AMSYS-datasheet.pdf', SECTIONS)
    .concat(TE('MEAS AN520 C-code example for MS56xx, MS57xx and MS58xx', 'AN520_004 (2011-08-09)', 'https://www.amsys-sensor.com/downloads/notes/MS5XXX-C-code-example-for-MS56xx-MS57xx-MS58xx-AMSYS-an520e.pdf', ['crc4()'])),
  address: CSB, prom: [40127, 36924, 23317, 23282, 33464, 28312], layout: 'word7', osrTimesUs: OSR5, resetUs: 2800,
  temperature: { min: -40, max: 85, default: 25 }, pressure: { min: 10, max: 1300, default: 1013.25 }, unit: 100, k: [16, 7, 15, 8, 15],
  second: { tl: 2 ** -31, ol: 3, sl: 7 / 8, ovl: 0, svl: 2, th: 0, oh: 0, svh: -1 / 8 },
});

export const ms580314ba = family({
  type: 'ms5803-14ba', title: 'TE MS5803-14BA 14 bar pressure sensor (I2C)', chips: ['MS5803-14BA'],
  datasheet: TE('MEAS MS5803-14BA Miniature 14 bar Module data sheet', 'DA5803-14BA_005 (2012-09-07, ECN1703)', 'https://cdn.sparkfun.com/datasheets/Sensors/Weather/ms5803_14ba.pdf', SECTIONS)
    .concat(TE('MEAS AN520 C-code example for MS56xx, MS57xx and MS58xx', 'AN520_004 (2011-08-09)', 'https://www.amsys-sensor.com/downloads/notes/MS5XXX-C-code-example-for-MS56xx-MS57xx-MS58xx-AMSYS-an520e.pdf', ['crc4()'])),
  address: { default: 0x76, allowed: [0x76, 0x77], hint: '0x76 (CSB high) | 0x77 (CSB low)' },
  prom: [46546, 42845, 29751, 29457, 32745, 29059], layout: 'word7', osrTimesUs: OSR5, resetUs: 2800,
  temperature: { min: -40, max: 85, default: 25 }, pressure: { min: 0, max: 14000, default: 1013.25 }, unit: 10, k: [16, 7, 15, 8, 15],
  second: { tl: 3 / 2 ** 33, ol: 3 / 2, sl: 5 / 8, ovl: 7, svl: 4, th: 7 / 2 ** 37, oh: 1 / 16, svh: 0 },
});

export const ms583730ba = family({
  type: 'ms5837-30ba', title: 'TE MS5837-30BA 30 bar pressure sensor (I2C)', chips: ['MS5837-30BA', 'MS5837-30BA01'],
  datasheet: TE('TE Connectivity MS5837-30BA data sheet', 'REV C6 (02/2025, AMSYS distribution copy)', 'https://www.amsys.de/downloads/data/MS5837-30BA-AMSYS-datasheet.pdf',
    ['I2C interface (address 0x76)', 'Commands (Figure 1: OSR 256..8192, PROM 0xA0..0xAC)', 'Conversion sequence', 'Reset sequence', 'PROM read sequence', 'Version PROM Word 0 programming',
      'Cyclic redundancy check (Figure 8, C code)', 'Pressure and temperature calculation (Figure 9)', 'Second order temperature compensation (Figure 10)', 'ADC conversion time table']),
  address: { default: 0x76, allowed: [0x76], hint: '0x76 (fixed)' },
  prom: [34982, 36352, 20328, 22354, 26646, 26146], layout: 'word0', osrTimesUs: [...OSR5, 16440], resetUs: 0,
  temperature: { min: -20, max: 85, default: 25 }, pressure: { min: 0, max: 30000, default: 1013.25 }, unit: 10, k: [16, 7, 15, 8, 13],
  second: { tl: 3 / 2 ** 33, ol: 3 / 2, sl: 5 / 8, ovl: 7, svl: 4, th: 2 / 2 ** 37, oh: 1 / 16, svh: 0 },
});

export const ms583702ba = family({
  type: 'ms5837-02ba', title: 'TE MS5837-02BA01 2 bar pressure sensor (I2C)', chips: ['MS5837-02BA', 'MS5837-02BA01'],
  datasheet: TE('TE Connectivity MS5837-02BA data sheet', 'Version 07/2017', 'https://datasheet.octopart.com/MS583702BA01-50-TE-Connectivity-datasheet-137227666.pdf',
    ['I2C interface (address 1110110x)', 'Commands (OSR 256..8192)', 'Conversion sequence', 'Reset sequence', 'PROM read sequence', 'Version PROM Word 0 programming (-02BA01: 0000000)',
      'Cyclic redundancy check (C code)', 'Pressure and temperature calculation', 'Second order temperature compensation (page 9)', 'ADC conversion time table (maximum values only)']),
  address: { default: 0x76, allowed: [0x76], hint: '0x76 (fixed)' },
  prom: [46372, 43981, 29059, 27842, 31553, 28165], layout: 'word0', osrTimesUs: [560, 1100, 2170, 4320, 8610, 17200], resetUs: 0,
  temperature: { min: -40, max: 85, default: 25 }, pressure: { min: 10, max: 2000, default: 1013.25 }, unit: 100, k: [17, 6, 16, 7, 15],
  second: { tl: 11 / 2 ** 35, ol: 31 / 8, sl: 63 / 32, ovl: 0, svl: 0, th: 0, oh: 0, svh: 0 },
});
