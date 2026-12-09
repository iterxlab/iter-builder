/**
 * [INPUT]: 依赖 ../define 的 address、num，core/errors 的 fail、EXIT。
 * [OUTPUT]: 对外提供 bme680、bme688（I2C）与 bme680Spi、bme688Spi（四线 SPI）设备定义；两颗芯片共用一个引擎，差异在 CHIPS 表。
 * [POS]: sim/devices/input 的 Bosch 气体/气压/温湿度传感器；依据 Bosch Sensortec BME680 数据手册（BST-BME680-DS001-09，rev 1.9）实现：
 *        芯片 ID 0xD0 = 0x61，0xE0 写 0xB6 等同上电复位；校准参数按表 11–16 的地址（par_t*、par_p*、par_h1/h2 共用 0xE2 的两个半字节、par_g*、
 *        res_heat_range 0x02<5:4>、res_heat_val 0x00、range_switching_error 0x04<7:4>）；只有睡眠（00）与强制（01）两种模式。
 *        强制模式按 T、P、H、加热、气体顺序做一次 TPHG 后自动回睡眠；ctrl_meas 在测量期间读回 01，测量中写 ctrl_meas 推迟到测量结束执行，
 *        推迟期间控制寄存器的写入一律忽略（3.1 节）；表 20 图例（白底 = 控制寄存器，读写）与 5.3.1 节“通用控制寄存器”把 0x73 的 spi_mem_page
 *        和 0xE0 的 reset 也列为控制寄存器，因此推迟期间换页与软复位同样被忽略，按 3.1 节字面执行，不另设例外；推迟的模式执行后写入照常生效。
 *        meas_status_0 的 new_data_0 / gas_measuring / measuring / gas_meas_index_0，
 *        gas_r_lsb 的 gas_valid_r / heat_stab_r / gas_range_r。温度、气压 20 位，湿度 16 位，气体 10 位；跳过的通道读 0x80000 / 0x8000。
 *        分辨率 16 + (osrs − 1) 位，开 IIR 后 20 位；IIR 只作用于温度、气压：data = (old·(c − 1) + adc) / c，表中“系数” 0..127 即 c − 1，写 config 复位滤波器。
 *        加热设定点 0..9（res_heat_x、gas_wait_x = 6 位计数 × 1/4/16/64 ms），nb_conv 选其一，run_gas 开气体转换，heat_off 关加热电流。
 *        原始码由手册浮点补偿式反解：温度、气压、湿度二分求根（t_fine 即温度 × 5120）；气体电阻式是闭式的，
 *        gas_adc = var1 · const_array2 / R − var1 + 512，量程取让码落在 0..1023 且最靠近中点的那一档。
 *        16 档 × 10 位码能表示的电阻随 range_switching_error 在约 178 Ω..12.75 MΩ（−8..7 都覆盖的区间），gas 参数因此限 180 Ω..12.7 MΩ。
 *        set 改温度、气压、湿度、气体电阻，取值与参数同一规格，先全部校验再生效，非法值按用法错误失败、不改任何量。
 *        SPI 只用 7 位地址：spi_mem_page = 0 时映射 0x80..0xFF，= 1 时映射 0x00..0x7F，status（0x73）两页都可达。
 *        SPI 读回经 MCU 硬件 SPI 的 MISO 返回（总线按 mosi/sck 认定）；miso（SDO）可选，不接时读回的字节到不了 MCU（世界层只让接了 miso 的器件驱动 MISO），固件读到 0xFF。
 *        校准默认值：手册不给符号也不给算例，默认值都取在有/无符号解释一致的范围（8 位 0..127，16 位 0..32767，par_h1/h2 0..4095），trim 覆盖也限在这个范围；
 *        res_heat_val（有符号 8 位）与 range_switching_error（有符号 4 位）手册写明了符号，可取负值；res_heat_range 0..3。trim 的参数提示逐项列出这些范围。
 *        建模假设（手册未给）：T/P/H 转换时间借 BME280 数据手册典型式 1 + 2·T + (2·P + 0.5) + (2·H + 0.5) ms；每次 TPHG 带一个 2 ms 气体转换槽
 *        （run_gas = 0 时是 dummy 槽，gas_valid = 0、气体数据不变）；加热时长 ≥ heatUpMs（默认 20 ms，手册“约 20–30 ms”）且加热开着才置 heat_stab；
 *        new_data_0 在下一次强制测量开始时清零。state 的 heaterC 按 res_heat 码和当前环境温度反推：码一步约 3 °C；
 *        主机按别的环境温度算码时（常见驱动固定按 25 °C），每差 1 °C 环境温度，heaterC 再偏约 0.14 °C（−12.75 °C 约 5 °C，−40 °C 约 9 °C）。
 *        state 的 heater 在 nb_conv 10..15（没有设定点）时 waitMs / resHeat / heaterC 报 null；res_heat 码为 0（复位值，未配置加热）时 heaterC 报 null。
 *        BME688（Bosch Sensortec BST-BME688-DS000-03 Rev 1.3）：校准地址、T/P/H 补偿式、加热式、寄存器布局与 BME680 相同；不同的是
 *        variant_id（0xF0，读 0x01）、run_gas 在 ctrl_gas_1<5>（BME680 的 <4> 在 BME688 上不开气体转换）、气体字段 0 在 0x2C/0x2D、
 *        气体电阻式（3.7 节：var1 = 262144 >> gas_range，R = 10^6 · var1 / (4096 + 3 · (gas_adc − 512))，与 range_switching_error 无关，
 *        可表示 1422 Ω..102.4 MΩ）、gas_wait_shared（0x6E，照存）；模式 10（并行模式：多步加热、三个数据字段）与 11 不测量、计 unmodeled。
 *        未建模：上电 2 ms 启动时间、三线 SPI、模式 10/11（BME680 未定义，按不测量处理）、nb_conv 10..15（无设定点，按 dummy 槽处理）、
 *        加热目标过高够不着（手册未给上限）、气体电阻随加热温度变化（电阻由 set 直接给定）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { address, num, inputs, observe, observeInputs } from '../define.mjs';

const REG = {
  MEAS_STATUS: 0x1d, IDAC: 0x50, RES_HEAT: 0x5a, GAS_WAIT: 0x64,
  GAS_WAIT_SHARED: 0x6e, CTRL_GAS_0: 0x70, CTRL_GAS_1: 0x71, CTRL_HUM: 0x72, STATUS: 0x73, CTRL_MEAS: 0x74, CONFIG: 0x75, ID: 0xd0, RESET: 0xe0, VARIANT: 0xf0,
};
const CHIP_ID = 0x61;
const RESET_WORD = 0xb6;
const FORCED = 1;
/* state.mode：BME680 只有 00 睡眠、01 强制（10/11 未定义，按不测量处理，报 sleep）；BME688 的 10 是并行模式（未建模） */
const MODES = ['sleep', 'forced', 'parallel', 'undefined'];
const STATUS_BITS = { newData: 0x80, gasMeasuring: 0x40, measuring: 0x20 };
const GAS_BITS = { valid: 0x20, stable: 0x10 };
const HEAT_OFF = 0x08;
const SPI_PAGE = 0x10;
const PROFILES = 10;
const OVERSAMPLING = [0, 1, 2, 4, 8, 16, 16, 16];
const WAIT_FACTOR = [1, 4, 16, 64];
const GAS_SLOT_MS = 2;
const GAS_TOP = 1023;
const withUnit = (spec, unit) => ({ ...spec, hint: `${spec.hint} ${unit}` });

/* 控制寄存器的可写位：设定点 0x50..0x6D 整字节；其余只留手册定义的位；run_gas 的位置与 BME688 的 gas_wait_shared 按型号 */
function buildWriteMask(chip) {
  const mask = new Uint8Array(256);
  for (let i = 0; i < 3 * PROFILES; i++) mask[REG.IDAC + i] = 0xff;
  if (chip.sharedWait) mask[REG.GAS_WAIT_SHARED] = 0xff;
  mask[REG.CTRL_GAS_0] = HEAT_OFF;
  mask[REG.CTRL_GAS_1] = chip.runGas | 0x0f;
  mask[REG.CTRL_HUM] = 0x47;
  mask[REG.STATUS] = SPI_PAGE;
  mask[REG.CTRL_MEAS] = 0xff;
  mask[REG.CONFIG] = 0x1d;
  return mask;
}

/* 手册 3.3 节浮点补偿式；温度给出 t_fine，气压用 t_fine，湿度用补偿后的温度 */
const tFine = (c, x) => (x / 16384 - c.par_t1 / 1024) * c.par_t2 + (x / 131072 - c.par_t1 / 8192) ** 2 * (c.par_t3 * 16);

function pressurePa(c, x, fine) {
  let var1 = fine / 2 - 64000;
  let var2 = var1 * var1 * (c.par_p6 / 131072) + var1 * c.par_p5 * 2;
  var2 = var2 / 4 + c.par_p4 * 65536;
  var1 = ((c.par_p3 * var1 * var1) / 16384 + c.par_p2 * var1) / 524288;
  var1 = (1 + var1 / 32768) * c.par_p1;
  const p = ((1048576 - x - var2 / 4096) * 6250) / var1;
  const v1 = (c.par_p9 * p * p) / 2147483648; const v2 = p * (c.par_p8 / 32768); const v3 = (p / 256) ** 3 * (c.par_p10 / 131072);
  return p + (v1 + v2 + v3 + c.par_p7 * 128) / 16;
}

/* 湿度式在 var1 = 0（humidityFloor）处为 0，往上单调；反解只在这一支上找 */
const humidityFloor = (c, t) => c.par_h1 * 16 + (c.par_h3 / 2) * t;
function humidity(c, x, t) {
  const v2 = (x - humidityFloor(c, t)) * ((c.par_h2 / 262144) * (1 + (c.par_h4 / 16384) * t + (c.par_h5 / 1048576) * t * t));
  return v2 + (c.par_h6 / 16384 + (c.par_h7 / 2097152) * t) * v2 * v2;
}

/* 通道：数据寄存器、字宽、过采样所在位、是否过 IIR、测量时间附加项、补偿式（温度 °C、气压 hPa、湿度 %RH）、反解下界 */
const CHANNELS = {
  temperature: {
    reg: 0x22, width: 20, osrs: (meas) => meas >> 5, filtered: true, extraMs: 0,
    value: (c, x) => tFine(c, x) / 5120, floor: () => 0, param: withUnit(num(-40, 85, 25), '°C'),
  },
  pressure: {
    reg: 0x1f, width: 20, osrs: (meas) => (meas >> 2) & 7, filtered: true, extraMs: 0.5,
    value: (c, x, t) => pressurePa(c, x, t * 5120) / 100, floor: () => 0, param: withUnit(num(300, 1100, 1013.25), 'hPa'),
  },
  humidity: {
    reg: 0x25, width: 16, osrs: (meas, hum) => hum & 7, filtered: false, extraMs: 0.5,
    value: humidity, floor: humidityFloor, param: withUnit(num(0, 100, 50), '%RH'),
  },
};
const NAMES = Object.keys(CHANNELS);

/* 表 16：gas_range_r → [const_array1, const_array2] */
const GAS_RANGES = [
  [1, 8000000], [1, 4000000], [1, 2000000], [1, 1000000], [1, 499500.4995], [0.99, 248262.1648], [1, 125000], [0.992, 63004.03226],
  [1, 31281.28128], [1, 15625], [0.998, 7812.5], [0.995, 3906.25], [1, 1953.125], [0.99, 976.5625], [1, 488.28125], [1, 244.140625],
];
const gasVar1 = (rse, range) => (1340 + 5 * rse) * GAS_RANGES[range][0];
const gasOhms = (rse, adc, range) => (gasVar1(rse, range) * GAS_RANGES[range][1]) / (adc - 512 + gasVar1(rse, range));

/* 闭式反解；每档覆盖约 0.72..1.6 × const_array2，相邻档重叠，取最靠近中点的码；gas 规格保证任何 range_switching_error 下都有档可用，端点钳位只是兜底 */
function gasCode(rse, ohms) {
  let bestAdc = -1; let bestRange = -1; let bestDist = Infinity;
  const base = 1340 + 5 * rse;
  for (let range = 0; range < GAS_RANGES.length; range++) {
    const row = GAS_RANGES[range];
    const v1 = base * row[0];
    const adc = Math.round((v1 * row[1]) / ohms - v1 + 512);
    if (adc >= 0 && adc <= GAS_TOP) {
      const dist = Math.abs(adc - 512);
      if (dist < bestDist) { bestAdc = adc; bestRange = range; bestDist = dist; }
    }
  }
  if (bestRange >= 0) return { adc: bestAdc, range: bestRange };
  return ohms > gasOhms(rse, 0, 0) ? { adc: 0, range: 0 } : { adc: GAS_TOP, range: GAS_RANGES.length - 1 };
}

/* BME688（BST-BME688-DS000-03 Rev 1.3，3.7 节“Gas resistance readout”）：var1 = 262144 >> gas_range，var2 = 4096 + 3 · (gas_adc − 512)，
   R = 10^6 · var1 / var2，与 range_switching_error 无关；每档码 0..1023 覆盖 var2 2560..5629，相邻档重叠，取最靠近中点的码 */
const gas688Ohms = (adc, range) => (1e6 * (262144 >> range)) / (4096 + 3 * (adc - 512));
function gas688Code(ohms) {
  let bestAdc = -1; let bestRange = -1; let bestDist = Infinity;
  for (let range = 0; range < 16; range++) {
    const adc = Math.round(((1e6 * (262144 >> range)) / ohms - 4096) / 3 + 512);
    if (adc >= 0 && adc <= GAS_TOP) {
      const dist = Math.abs(adc - 512);
      if (dist < bestDist) { bestAdc = adc; bestRange = range; bestDist = dist; }
    }
  }
  if (bestRange >= 0) return { adc: bestAdc, range: bestRange };
  return ohms > gas688Ohms(0, 0) ? { adc: 0, range: 0 } : { adc: GAS_TOP, range: 15 };
}

/* 型号差异是数据：芯片 ID 同为 0x61；variant_id（0xF0，BME688 为 0x01，BME680 手册没有这个寄存器）、run_gas 位（BME680 ctrl_gas_1<4>，BME688 <5>）、
   气体字段 0 的地址（BME680 0x2A/0x2B，BME688 0x2C/0x2D）、气体电阻式与可表示的电阻跨度、BME688 的并行模式（10）与 gas_wait_shared（0x6E） */
const CHIPS = {
  bme680: {
    variant: null, gasReg: 0x2a, runGas: 0x10, sharedWait: false, parallel: false,
    code: (cal, ohms) => gasCode(cal.range_switching_error, ohms),
    gas: withUnit(num(180, 12.7e6, 100000), 'Ω, the span 16 ranges × 10-bit ADC cover at every range_switching_error'),
  },
  bme688: {
    variant: 0x01, gasReg: 0x2c, runGas: 0x20, sharedWait: true, parallel: true,
    code: (cal, ohms) => gas688Code(ohms),
    /* gas688Ohms(1023, 15) = 8e6 / 5629 ≈ 1421.2 Ω .. gas688Ohms(0, 0) = 2.62144e11 / 2560 = 102.4 MΩ */
    gas: withUnit(num(1422, 102.4e6, 100000), 'Ω, the span the BME688 16 ranges × 10-bit ADC cover (3.7)'),
  },
};
CHIPS.bme680.writeMask = buildWriteMask(CHIPS.bme680);
CHIPS.bme688.writeMask = buildWriteMask(CHIPS.bme688);

/* 可由 set 改的物理量：电路参数与 set 共用同一份规格 */
const envFor = (chip) => ({
  ...Object.fromEntries(NAMES.map((n) => [n, CHANNELS[n].param])),
  gas: chip.gas,
});

/* 3.3.5 节加热式的逆：res_heat 码 → 目标加热温度 °C（环境温度取当前值） */
function heaterC(c, code, ambient) {
  const var1 = c.par_g1 / 16 + 49; const var2 = (c.par_g2 / 32768) * 0.0005 + 0.00235; const var3 = c.par_g3 / 1024;
  const var5 = (code / 3.4 + 25) * ((4 + c.res_heat_range) / 4) * (1 + c.res_heat_val * 0.002);
  return ((var5 - var3 * ambient) / var1 - 1) / var2;
}

const waitMs = (code) => (code & 0x3f) * WAIT_FACTOR[code >> 6];

/* 校准字段编码；默认值与 trim 覆盖都限在有/无符号解释一致的范围，手册写明有符号的两项除外 */
const KINDS = {
  w16: { min: 0, max: 0x7fff, bytes: (v) => [v & 0xff, v >> 8] },
  w8: { min: 0, max: 0x7f, bytes: (v) => [v] },
  h1: { min: 0, max: 0xfff, bytes: (v) => [v & 0x0f, v >> 4] },
  h2: { min: 0, max: 0xfff, bytes: (v) => [v >> 4, (v & 0x0f) << 4] },
  s8: { min: -0x80, max: 0x7f, bytes: (v) => [v & 0xff] },
  hi2: { min: 0, max: 3, bytes: (v) => [v << 4] },
  s4hi: { min: -8, max: 7, bytes: (v) => [(v & 0x0f) << 4] },
};

/* [名字, 首地址, 编码, 默认值]；par_h1 = 0xE3:0xE2<3:0>，par_h2 = 0xE1:0xE2<7:4>（表 13） */
const TRIM = [
  ['par_t1', 0xe9, 'w16', 26000], ['par_t2', 0x8a, 'w16', 26200], ['par_t3', 0x8c, 'w8', 3],
  ['par_p1', 0x8e, 'w16', 32000], ['par_p2', 0x90, 'w16', 1000], ['par_p3', 0x92, 'w8', 80], ['par_p4', 0x94, 'w16', 2000],
  ['par_p5', 0x96, 'w16', 100], ['par_p6', 0x99, 'w8', 30], ['par_p7', 0x98, 'w8', 30], ['par_p8', 0x9c, 'w16', 100],
  ['par_p9', 0x9e, 'w16', 2000], ['par_p10', 0xa0, 'w8', 30],
  ['par_h1', 0xe2, 'h1', 700], ['par_h2', 0xe1, 'h2', 1000], ['par_h3', 0xe4, 'w8', 10], ['par_h4', 0xe5, 'w8', 45],
  ['par_h5', 0xe6, 'w8', 20], ['par_h6', 0xe7, 'w8', 120], ['par_h7', 0xe8, 'w8', 100],
  ['par_g1', 0xed, 'w8', 20], ['par_g2', 0xeb, 'w16', 12000], ['par_g3', 0xee, 'w8', 18],
  ['res_heat_range', 0x02, 'hi2', 1], ['res_heat_val', 0x00, 's8', 40], ['range_switching_error', 0x04, 's4hi', 0],
];
const TRIM_KINDS = new Map(TRIM.map(([name, , kind]) => [name, KINDS[kind]]));

/* 提示按取值范围分组列出全部字段，越界的 trim 报错时一眼看到界限 */
const trimRanges = TRIM.reduce((groups, [name, , kind]) => {
  const range = `${KINDS[kind].min}..${KINDS[kind].max}`;
  return groups.set(range, [...(groups.get(range) ?? []), name]);
}, new Map());
const trimSpec = {
  default: {}, required: false,
  hint: `object of integer overrides: ${[...trimRanges].map(([range, names]) => `${names.join(', ')} ${range}`).join('; ')}`,
  check: (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
    && Object.entries(v).every(([k, n]) => TRIM_KINDS.has(k) && Number.isInteger(n) && n >= TRIM_KINDS.get(k).min && n <= TRIM_KINDS.get(k).max),
};

/* SDO 接地 0x76，接 VDDIO 0x77 */
const sdoAddress = { ...address(0x77), check: (v) => v === 0x76 || v === 0x77, hint: '0x76 (SDO to GND) | 0x77 (SDO to VDDIO)' };

/* 二分反解：补偿式在 lo..hi 内单调，返回让它等于目标值的实数原始码（够不着就停在端点） */
function invert(f, target, lo, hi) {
  const rising = f(hi) > f(lo);
  for (let i = 0; i < 52; i++) { const mid = (lo + hi) / 2; if ((f(mid) < target) === rising) lo = mid; else hi = mid; }
  return (lo + hi) / 2;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function createBme680(io, type, chip) {
  const ENV = envFor(chip); const writeMask = chip.writeMask;
  const cal = Object.fromEntries(TRIM.map(([name, , , def]) => [name, io.params.trim[name] ?? def]));
  const env = Object.fromEntries(Object.keys(ENV).map((n) => [n, io.params[n]]));
  let unmodeled = 0;
  const report = (reason, detail = {}) => { unmodeled++; io.emit('unmodeled', { reason, ...detail }); };
  const image = new Uint8Array(256);
  const shadowBuf = new Uint8Array(256);
  const tphMemo = {};
  let gasMemoOhms = NaN; let gasMemoCode = null;
  let words = {}; let gasRaw = null; let filtered = {}; let measuring = false; let pending = null;
  let conversions = 0; let timer = null; let shadow = null; let last = null;

  const putWord = (reg, width, v) => {
    if (width === 20) {
      image[reg] = (v >> 12) & 0xff;
      image[reg + 1] = (v >> 4) & 0xff;
      image[reg + 2] = (v & 0x0f) << 4;
    } else {
      image[reg] = (v >> 8) & 0xff;
      image[reg + 1] = v & 0xff;
    }
  };
  const setWord = (name, v) => { words[name] = v; putWord(CHANNELS[name].reg, CHANNELS[name].width, v); };
  const setStatus = (bits, on) => { image[REG.MEAS_STATUS] = on ? image[REG.MEAS_STATUS] | bits : image[REG.MEAS_STATUS] & ~bits; };

  /* 测量开始时锁存的配置；设定点只认 0..9，nb_conv 10..15 没有设定点，加热时长与码为 null */
  const plan = () => {
    const gas1 = image[REG.CTRL_GAS_1]; const profile = gas1 & 0x0f; const valid = profile < PROFILES;
    const ctrlMeas = image[REG.CTRL_MEAS]; const ctrlHum = image[REG.CTRL_HUM];
    return {
      osrs: {
        temperature: CHANNELS.temperature.osrs(ctrlMeas, ctrlHum),
        pressure: CHANNELS.pressure.osrs(ctrlMeas, ctrlHum),
        humidity: CHANNELS.humidity.osrs(ctrlMeas, ctrlHum),
      },
      coef: 2 ** ((image[REG.CONFIG] >> 2) & 7),
      run: (gas1 & chip.runGas) !== 0 && valid, heaterOn: (image[REG.CTRL_GAS_0] & HEAT_OFF) === 0, profile,
      waitMs: valid ? waitMs(image[REG.GAS_WAIT + profile]) : null, resHeat: valid ? image[REG.RES_HEAT + profile] : null,
    };
  };
  const stop = () => { timer?.(); timer = null; measuring = false; setStatus(STATUS_BITS.measuring | STATUS_BITS.gasMeasuring, false); };

  const por = () => {
    stop();
    image.fill(0); image[REG.ID] = CHIP_ID;
    if (chip.variant !== null) image[REG.VARIANT] = chip.variant;
    for (const [name, reg, kind] of TRIM) KINDS[kind].bytes(cal[name]).forEach((b, i) => { image[reg + i] |= b; });
    words = {}; gasRaw = null; filtered = {}; pending = null; shadow = null; last = null;
    for (const n of NAMES) setWord(n, 2 ** (CHANNELS[n].width - 1));
  };

  /* T/P/H：环境量 → 理想原始码 → 按过采样量化 → IIR（系数 1 即直通）→ 数据寄存器；跳过的通道写 0x80000 / 0x8000，滤波记忆保留 */
  const convertTph = (p) => {
    const temp = env.temperature;
    for (let i = 0; i < NAMES.length; i++) {
      const n = NAMES[i];
      const ch = CHANNELS[n]; const top = 2 ** ch.width;
      const osr = p.osrs[n];
      if (!osr) { setWord(n, top / 2); continue; }
      const c = ch.filtered ? p.coef : 1;
      const step = 2 ** (ch.width - (c > 1 ? ch.width : Math.min(ch.width, 15 + osr)));
      const val = env[n];
      const cached = tphMemo[n];
      let ideal;
      if (cached && cached.val === val && cached.temp === temp) {
        ideal = cached.ideal;
      } else {
        ideal = invert((x) => ch.value(cal, x, temp), val, Math.max(0, ch.floor(cal, temp)), top - 1);
        tphMemo[n] = { val, temp, ideal };
      }
      const sample = clamp(Math.round(ideal / step) * step, 0, top - step);
      filtered[n] = filtered[n] === undefined || c === 1 ? sample : (filtered[n] * (c - 1) + sample) / c;
      setWord(n, clamp(Math.round(filtered[n]), 0, top - 1));
    }
  };

  /* 气体槽：真转换写 10 位码与量程并置 gas_valid，dummy 槽只清两个状态位 */
  const convertGas = (p) => {
    const stable = p.run && p.heaterOn && p.waitMs >= io.params.heatUpMs;
    if (p.run) {
      if (gasMemoOhms !== env.gas) { gasMemoOhms = env.gas; gasMemoCode = chip.code(cal, env.gas); }
      gasRaw = gasMemoCode;
    }
    const adc = gasRaw ? gasRaw.adc : 0;
    const range = gasRaw ? gasRaw.range : 0;
    image[chip.gasReg] = adc >> 2;
    image[chip.gasReg + 1] = ((adc & 3) << 6) | (p.run ? GAS_BITS.valid : 0) | (stable ? GAS_BITS.stable : 0) | range;
    return { valid: p.run, stable };
  };

  /* TPHG：T/P/H 之后加热 gas_wait（只在 run_gas 时），再过一个气体转换槽；数据、状态位与设定点编号在结束时一起落盘 */
  const measure = () => {
    const p = plan();
    let tphMs = 1;
    for (let i = 0; i < NAMES.length; i++) {
      const n = NAMES[i];
      if (p.osrs[n]) tphMs += 2 * OVERSAMPLING[p.osrs[n]] + CHANNELS[n].extraMs;
    }
    measuring = true; setStatus(STATUS_BITS.newData, false); setStatus(STATUS_BITS.measuring, true);
    const heat = () => { setStatus(STATUS_BITS.gasMeasuring, p.run); timer = io.after(((p.run ? p.waitMs : 0) + GAS_SLOT_MS) * 1000, () => finish(p)); };
    timer = io.after(tphMs * 1000, heat);
  };
  const finish = (p) => {
    timer = null; measuring = false;
    convertTph(p); const gas = convertGas(p); conversions++;
    image[REG.MEAS_STATUS] = STATUS_BITS.newData | (p.profile & 0x0f);
    image[REG.CTRL_MEAS] &= 0xfc;
    last = { gasValid: gas.valid, heatStable: gas.stable, profile: p.profile };
    io.emit('measure', { ...env, raw: { ...words, gas: gasRaw }, ...last, conversions });
    if (pending !== null) { const value = pending; pending = null; apply(REG.CTRL_MEAS, value); }
  };

  const apply = (reg, value) => {
    image[reg] = value & writeMask[reg];
    if (reg === REG.CONFIG) filtered = {};
    if (reg !== REG.CTRL_MEAS) return;
    const mode = value & 3;
    if (mode === FORCED) measure();
    /* BME688 的模式 10 是并行模式（多步加热、三个数据字段），模式 11 手册未定义：不测量，计 unmodeled；BME680 的 10/11 未定义，照旧按不测量处理 */
    else if (chip.parallel && mode !== 0) report(mode === 2 ? 'parallel mode is not modeled' : 'mode 11 is not defined in the BME688 datasheet', { mode });
  };
  /* 测量中：ctrl_meas 推迟到结束；已有推迟的模式切换时，控制寄存器（含 status 的 spi_mem_page 与 reset）的写入一律忽略（3.1 节、表 20 图例） */
  const write = (reg, value) => {
    if (reg !== REG.RESET && !writeMask[reg]) return;
    if (measuring && reg === REG.CTRL_MEAS) { pending ??= value; return; }
    if (measuring && pending !== null) return;
    if (reg === REG.RESET) { if (value === RESET_WORD) por(); return; }
    apply(reg, value);
  };

  /* 当前选中的设定点；res_heat 码 0 是复位值（未配置加热），heaterC 报 null */
  const heaterState = (p) => ({
    profile: p.profile, runGas: (image[REG.CTRL_GAS_1] & chip.runGas) !== 0, off: !p.heaterOn, waitMs: p.waitMs, resHeat: p.resHeat,
    heaterC: p.resHeat ? Math.round(heaterC(cal, p.resHeat, env.temperature)) : null,
  });
  /* set 与参数同一规格：先全部校验再生效，非法值按用法错误失败 */
  const set = (a) => {
    const next = {};
    for (const [n, spec] of Object.entries(ENV)) {
      if (a[n] === undefined) continue;
      const value = spec.parse(a[n]);
      if (!spec.check(value)) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (${type}): set ${n} = ${JSON.stringify(a[n])} is invalid (${spec.hint})`, { exit: EXIT.USAGE });
      next[n] = value;
    }
    Object.assign(env, next);
  };

  por();
  return {
    read: (reg) => (shadow ?? image)[reg & 0xff],
    write,
    page: () => (image[REG.STATUS] & SPI_PAGE ? 1 : 0),
    lock: () => { shadowBuf.set(image); shadow = shadowBuf; },
    release: () => { shadow = null; },
    device: {
      state: () => {
        const p = plan();
        return {
          mode: chip.parallel ? MODES[image[REG.CTRL_MEAS] & 3] : (image[REG.CTRL_MEAS] & 3) === FORCED ? 'forced' : 'sleep', measuring, conversions, unmodeled, ...env,
          raw: { ...words, gas: gasRaw && { ...gasRaw } },
          oversampling: Object.fromEntries(NAMES.map((n) => [n, OVERSAMPLING[p.osrs[n]]])), filter: p.coef - 1,
          heater: heaterState(p),
          gasValid: last?.gasValid ?? false, heatStable: last?.heatStable ?? false, spiPage: image[REG.STATUS] & SPI_PAGE ? 1 : 0,
        };
      },
      power: (on) => { if (on) por(); else stop(); },
      actions: { set },
    },
  };
}

const paramsFor = (chip) => ({ ...envFor(chip), heatUpMs: withUnit(num(0, 4032, 20), 'ms'), trim: trimSpec });
const setFor = (chip) => inputs(envFor(chip), {
  temperature: ['°C', 'Ambient air temperature.'], pressure: ['hPa', 'Ambient air pressure.'], humidity: ['%RH', 'Ambient relative humidity.'],
  gas: ['Ω', 'Gas sensor resistance with the heater at its target temperature.'],
});

const observationsFor = (chip) => [
  ...observeInputs(setFor(chip)),
  ...observe({ string: 'mode', boolean: 'measuring gasValid heatStable', number: 'conversions filter spiPage unmodeled', object: 'raw oversampling heater' }),
];

/* I2C：写事务是“寄存器地址、数据”成对；读事务从指针起自动递增，整段读取期间数据被影子锁定 */
const i2cDevice = (type, chip, chips) => ({
  type, ...(chips ? { chips } : {}), needs: ['i2c'], pins: ['sda', 'scl'], actions: ['set'], params: { address: sdoAddress, ...paramsFor(chip) },
  setParams: setFor(chip),
  observations: observationsFor(chip),
  create(io) {
    const m = createBme680(io, type, chip);
    let pointer = 0; let expectAddress = true;
    io.i2c(io.params.address, {
      begin: (write) => { m.release(); expectAddress = true; if (!write) m.lock(); },
      write(byte) {
        if (expectAddress) pointer = byte; else m.write(pointer, byte);
        expectAddress = !expectAddress;
        return true;
      },
      read: () => m.read(pointer++),
      end: () => m.release(),
    });
    return m.device;
  },
});

/* SPI：7 位地址按 spi_mem_page 映射到 0x80..0xFF（页 0）或 0x00..0x7F（页 1），status 两页都在 0x73；
 * 控制字节第 7 位是读写位（1 读），写是控制、数据成对，读在控制字节后连续移出，地址在页内递增；
 * 读回字节经 MCU 硬件 SPI 的 MISO 返回；不接 miso（SDO）时固件读不到芯片 */
const spiRegister = (m, addr7) => (addr7 === REG.STATUS ? REG.STATUS : addr7 | (m.page() ? 0 : 0x80));

const spiDevice = (type, chip, chips) => ({
  type, ...(chips ? { chips } : {}), needs: ['spi'], pins: ['mosi', 'sck', 'cs'], optionalPins: ['miso'], actions: ['set'], params: paramsFor(chip),
  setParams: setFor(chip),
  observations: observationsFor(chip),
  create(io) {
    const m = createBme680(io, type, chip);
    let pointer = 0; let control = true; let reading = false;
    io.spi({
      select: (on) => { control = true; reading = false; if (!on) m.release(); },
      byte(b) {
        if (control) {
          pointer = b & 0x7f; reading = (b & 0x80) !== 0; control = false;
          if (reading) m.lock();
          return undefined;
        }
        if (reading) { const value = m.read(spiRegister(m, pointer)); pointer = (pointer + 1) & 0x7f; return value; }
        m.write(spiRegister(m, pointer), b); control = true;
        return undefined;
      },
    });
    return m.device;
  },
});

export const bme680 = i2cDevice('bme680', CHIPS.bme680);
export const bme680Spi = spiDevice('bme680-spi', CHIPS.bme680);
export const bme688 = i2cDevice('bme688', CHIPS.bme688, ['BME688']);
export const bme688Spi = spiDevice('bme688-spi', CHIPS.bme688, ['BME688']);
