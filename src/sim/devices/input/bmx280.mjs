/**
 * [INPUT]: 依赖 ../define 的 address、num。
 * [OUTPUT]: 对外提供 bmp280、bme280（I2C）与 bmp280Spi、bme280Spi（四线 SPI）设备定义。
 * [POS]: sim/devices/input 的 Bosch 气压/温湿度传感器；依据 Bosch Sensortec 公开数据手册 BMP280（BST-BMP280-DS001 rev 1.26）与 BME280（BST-BME280-DS001 rev 1.23）实现：
 *        芯片 ID 0xD0（0x58 / 0x60），0xE0 写 0xB6 走完整上电复位、读回 0；校准参数 0x88..0x9F（BME280 另有 0xA1、0xE1..0xE7，dig_H4/H5 是 12 位、共用 0xE5 的两个半字节）；
 *        ctrl_hum 只在写 ctrl_meas 后生效；ctrl_meas 的 osrs_t/osrs_p/mode（01、10 强制，11 正常），config 的 t_sb/filter，status 第 3 位 measuring。
 *        强制模式测一次后回睡眠，正常模式按“测量 + t_sb”循环；测量时间取手册典型值 1 + 2·T + (2·P + 0.5) + (2·H + 0.5) ms，跳过的通道不计。
 *        模式切换（BMP280 §3.6.4、BME280 §3.3.1）：测量进行中写 ctrl_meas 不打断，本次测量照常完成、落数据，结束时按 ctrl_meas 当时的值执行并锁存 ctrl_hum。
 *        手册又说待执行期间再来的模式命令（BME280 还有 ctrl_hum 写入）被忽略；这里寄存器照收，结束时只按最后写入的值执行一次。理由：手册没说“忽略”是寄存器不写还是命令不另执行，
 *        而字面忽略会让“先写睡眠、再写 ctrl_hum/config、最后写目标模式”的常见配置序列落在测量中时永远停在睡眠。
 *        不在测量时写 ctrl_meas 立即执行；正常模式下再写正常模式不算模式切换，周期照走，新的过采样从下一次测量起生效。
 *        温度、气压 20 位（MSB/LSB/XLSB[7:4]），湿度 16 位，跳过的通道读 0x80000 / 0x8000；分辨率 16 + (osrs − 1) 位，开 IIR 后 20 位；
 *        IIR 只作用于温度、气压：data = (old·(c − 1) + adc) / c；写 filter 复位滤波器，下一个样本原样通过并成为初值，跳过的通道保留滤波记忆。
 *        突发读取期间数据寄存器被影子锁定，I2C 的 STOP 或 SPI 的 CSB 上升沿结束突发后才落新数据。正常模式下写 config 手册说“可能被忽略”，这里总是接受。
 *        I2C 写是“寄存器地址、数据”成对，读从指针起自动递增；SPI 控制字节第 7 位是读写位（1 读），地址用低 7 位、最高位补 1；
 *        SPI 读数据经硬件 SPI 传输的返回字节回到 MCU；miso 可选，不接时读回的字节到不了 MCU（世界层只让接了 miso 的器件驱动 MISO；软件 SPI 读不到数据）。
 *        原始码按手册推荐的定点补偿式（BMP280 §3.11.3、BME280 §4.2.3：32 位温度/湿度、64 位气压）在当前分辨率的码格上反解，取主机补偿结果离 set 设定值最近的码；
 *        温度先定，它的 t_fine 交给气压、湿度反解。手册浮点式（§8.1，只推荐给 PC）与定点式差 1–2 个 LSB；定点湿度式丢掉 adc_H 最低位，自身步长约 0.011 %RH。
 *        测量通道的码避开跳过标记 0x80000 / 0x8000：真片带噪声不会停在这个码上，无噪声模型停在这里会被固件当成“跳过”读成 NaN，改取更近的相邻格点（误差不到一格）。
 *        校准默认值：温度、气压取 BMP280 手册补偿算例那一组；湿度手册没有算例，取典型量级的示例值；trim 可逐项覆盖（极端值可能让 32 位定点式溢出，反解不再保证）。
 *        每次转换只登记一次合并发布：measure 事件最多每 33 ms 一条，读数和设定都没变就不发。
 *        未建模：上电 2 ms 启动时间与 im_update 位（NVM 复制视为瞬时）、三线 SPI；保留寄存器读 0；IIR 的整数舍入手册未定义，内部按实数计算、输出取整。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { address, num, inputs, observe, observeInputs } from '../define.mjs';

const REG = { ID: 0xd0, RESET: 0xe0, CTRL_HUM: 0xf2, STATUS: 0xf3, CTRL_MEAS: 0xf4, CONFIG: 0xf5 };
const RESET_WORD = 0xb6;
const MEASURING = 0x08;
const OVERSAMPLING = [0, 1, 2, 4, 8, 16, 16, 16];
const FILTER = [1, 2, 4, 8, 16, 16, 16, 16];
const MODES = ['sleep', 'forced', 'forced', 'normal'];
const RUN = [0, 1, 1, 3];
const withUnit = (spec, unit) => ({ ...spec, hint: `${spec.hint} ${unit}` });

/* 手册定点补偿式；Math.imul 与 | 0 复现 32 位有符号运算，气压用 BigInt 做 64 位 */
function tFineOf(c, x) {
  const d = (x >> 4) - c.dig_T1;
  return ((Math.imul((x >> 3) - (c.dig_T1 << 1), c.dig_T2) >> 11) + (Math.imul(Math.imul(d, d) >> 12, c.dig_T3) >> 14)) | 0;
}

/* 返回 Pa 的 Q24.8；先按 tFine 预算出 BigInt 中间量，二分反解时复用，避免每次迭代重复 20 次 BigInt 运算 */
function pressureEvaluator(c, tFine) {
  const B = BigInt;
  let v1 = B(tFine) - 128000n;
  const v2 = v1 * v1 * B(c.dig_P6) + ((v1 * B(c.dig_P5)) << 17n) + (B(c.dig_P4) << 35n);
  v1 = ((v1 * v1 * B(c.dig_P3)) >> 8n) + ((v1 * B(c.dig_P2)) << 12n);
  v1 = (((1n << 47n) + v1) * B(c.dig_P1)) >> 33n;
  if (v1 === 0n) return () => 0;
  const p7Shift = B(c.dig_P7) << 4n;
  const p8 = B(c.dig_P8);
  const p9 = B(c.dig_P9);
  return (x) => {
    const p = (((B(1048576 - x) << 31n) - v2) * 3125n) / v1;
    const ps = p >> 13n;
    return Number(((p + ((p9 * ps * ps) >> 25n) + ((p8 * p) >> 19n)) >> 8n) + p7Shift) / 25600;
  };
}
function pressureQ8(c, x, tFine) {
  return pressureEvaluator(c, tFine)(x) * 25600;
}

/* 返回 %RH 的 Q22.10；主机最后钳到 0..100，钳位前单调，反解用钳位前的值 */
function humidityQ10(c, x, tFine) {
  const v = (tFine - 76800) | 0;
  const a = (((x << 14) - (c.dig_H4 << 20) - Math.imul(c.dig_H5, v)) + 16384) >> 15;
  const b = (Math.imul(((Math.imul(Math.imul(v, c.dig_H6) >> 10, (Math.imul(v, c.dig_H3) >> 11) + 32768) >> 10) + 2097152) | 0, c.dig_H2) + 8192) >> 14;
  const h = Math.imul(a, b);
  return (h - (Math.imul(Math.imul(h >> 15, h >> 15) >> 7, c.dig_H1) >> 4)) >> 12;
}

/* 通道：校准名字母、数据寄存器、字宽、过采样所在位、是否过 IIR、测量时间附加项、主机补偿结果（°C、hPa、%RH）、参数、自带的控制寄存器 */
const CHANNELS = {
  temperature: {
    letter: 'T', reg: 0xfa, width: 20, osrs: (meas) => meas >> 5, filtered: true, extraMs: 0,
    value: (c, x) => tFineOf(c, x) / 5120, param: withUnit(num(-40, 85, 25), '°C'),
  },
  pressure: {
    letter: 'P', reg: 0xf7, width: 20, osrs: (meas) => (meas >> 2) & 7, filtered: true, extraMs: 0.5,
    value: (c, x, tFine) => pressureQ8(c, x, tFine) / 25600, param: withUnit(num(300, 1100, 1013.25), 'hPa'),
  },
  humidity: {
    letter: 'H', reg: 0xfd, width: 16, osrs: (meas, hum) => hum & 7, filtered: false, extraMs: 0.5,
    value: (c, x, tFine) => humidityQ10(c, x, tFine) / 1024, param: withUnit(num(0, 100, 50), '%RH'), control: [[REG.CTRL_HUM, 0x07]],
  },
};

/* 芯片差异全是数据：ID、通道、t_sb 表（BME280 把 110/111 改成 10/20 ms） */
const CHIPS = {
  bmp280: { id: 0x58, channels: ['temperature', 'pressure'], standbyMs: [0.5, 62.5, 125, 250, 500, 1000, 2000, 4000] },
  bme280: { id: 0x60, channels: ['temperature', 'pressure', 'humidity'], standbyMs: [0.5, 62.5, 125, 250, 500, 1000, 10, 20] },
};

/* 校准字段编码：小端 16 位；dig_H4 = 0xE4[7:0] 接 0xE5[3:0]，dig_H5 = 0xE6[7:0] 接 0xE5[7:4] */
const KINDS = {
  u16: { min: 0, max: 0xffff, bytes: (v) => [v & 0xff, (v >> 8) & 0xff] },
  s16: { min: -0x8000, max: 0x7fff, bytes: (v) => [v & 0xff, (v >> 8) & 0xff] },
  u8: { min: 0, max: 0xff, bytes: (v) => [v & 0xff] },
  s8: { min: -0x80, max: 0x7f, bytes: (v) => [v & 0xff] },
  h4: { min: -0x800, max: 0x7ff, bytes: (v) => [(v >> 4) & 0xff, v & 0x0f] },
  h5: { min: -0x800, max: 0x7ff, bytes: (v) => [(v & 0x0f) << 4, (v >> 4) & 0xff] },
};

/* [名字, 首地址, 编码, 默认值]；T/P 为 BMP280 手册 §3.12 补偿算例（adc_T 519888 → 25.08 °C、t_fine 128422；adc_P 415148 → 约 100653 Pa） */
const TRIM = [
  ['dig_T1', 0x88, 'u16', 27504], ['dig_T2', 0x8a, 's16', 26435], ['dig_T3', 0x8c, 's16', -1000],
  ['dig_P1', 0x8e, 'u16', 36477], ['dig_P2', 0x90, 's16', -10685], ['dig_P3', 0x92, 's16', 3024],
  ['dig_P4', 0x94, 's16', 2855], ['dig_P5', 0x96, 's16', 140], ['dig_P6', 0x98, 's16', -7],
  ['dig_P7', 0x9a, 's16', 15500], ['dig_P8', 0x9c, 's16', -14600], ['dig_P9', 0x9e, 's16', 6000],
  ['dig_H1', 0xa1, 'u8', 75], ['dig_H2', 0xe1, 's16', 362], ['dig_H3', 0xe3, 'u8', 0],
  ['dig_H4', 0xe4, 'h4', 313], ['dig_H5', 0xe5, 'h5', 50], ['dig_H6', 0xe7, 's8', 30],
];

const trimFields = (chip) => TRIM.filter(([name]) => chip.channels.some((n) => CHANNELS[n].letter === name[4]));

const trimSpec = (chip) => {
  const fields = new Map(trimFields(chip).map(([name, , kind]) => [name, KINDS[kind]]));
  return {
    default: {}, required: false, hint: `object of ${[...fields.keys()].join(', ')} overrides`,
    check: (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
      && Object.entries(v).every(([k, n]) => fields.has(k) && Number.isInteger(n) && n >= fields.get(k).min && n <= fields.get(k).max),
  };
};

/* SDO 接地 0x76，接 VDDIO 0x77 */
const sdoAddress = { ...address(0x76), check: (v) => v === 0x76 || v === 0x77, hint: '0x76 (SDO to GND) | 0x77 (SDO to VDDIO)' };

/* 补偿式在码域单调：在量化格点上二分，取主机结果离目标最近的码（够不着就停在端点） */
function nearestCode(f, target, top, step) {
  let lo = 0; let hi = top / step - 1; const rising = f(hi * step) > f(0);
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if ((f(mid * step) < target) === rising) lo = mid; else hi = mid; }
  return Math.abs(f(lo * step) - target) <= Math.abs(f(hi * step) - target) ? lo * step : hi * step;
}

function createBmx(io, chip) {
  const cal = Object.fromEntries(TRIM.map(([name, , , def]) => [name, io.params.trim[name] ?? def]));
  const writable = new Map([[REG.CTRL_MEAS, 0xff], [REG.CONFIG, 0xfd], ...chip.channels.flatMap((n) => CHANNELS[n].control ?? [])]);
  const env = Object.fromEntries(chip.channels.map((n) => [n, io.params[n]]));
  const image = new Uint8Array(256);
  const shadowBuf = new Uint8Array(256);
  const memo = {};
  let words = {}; let filtered = {}; let humLatched = 0; let measuring = false; let conversions = 0; let timer = null; let locked = false;
  let active = 0; let pending = false; let dirty = true;

  const putWord = (reg, width, v) => {
    const n = Math.ceil(width / 8); const aligned = v * 2 ** (n * 8 - width);
    for (let i = 0; i < n; i++) image[reg + i] = (aligned >> (8 * (n - 1 - i))) & 0xff;
  };
  const setWord = (name, v) => {
    if (words[name] !== v) { words[name] = v; dirty = true; }
    putWord(CHANNELS[name].reg, CHANNELS[name].width, v);
  };
  const setMeasuring = (on) => { measuring = on; image[REG.STATUS] = on ? MEASURING : 0; };
  const plan = () => {
    const ctrl = image[REG.CTRL_MEAS];
    const out = {};
    for (let i = 0; i < chip.channels.length; i++) {
      const n = chip.channels[i];
      out[n] = CHANNELS[n].osrs(ctrl, humLatched);
    }
    return out;
  };
  const stop = () => { timer?.(); timer = null; setMeasuring(false); };

  const por = () => {
    stop();
    image.fill(0); image[REG.ID] = chip.id;
    for (const [name, reg, kind] of trimFields(chip)) KINDS[kind].bytes(cal[name]).forEach((b, i) => { image[reg + i] |= b; });
    words = {}; filtered = {}; humLatched = 0; locked = false; active = 0; pending = false; dirty = true;
    for (const n of chip.channels) setWord(n, 2 ** (CHANNELS[n].width - 1));
  };

  /* 设定值在当前码格上的最佳原始码；落在跳过标记上就取更近的相邻格点；设定、码格、t_fine 不变就直接复用 */
  const ideal = (n, step, tFine = 0) => {
    const val = env[n];
    const cached = memo[n];
    if (cached && cached.val === val && cached.step === step && cached.tFine === tFine) return cached.code;
    const ch = CHANNELS[n];
    const f = n === 'pressure' ? pressureEvaluator(cal, tFine) : (x) => ch.value(cal, x, tFine);
    const skip = 2 ** (ch.width - 1);
    let code = nearestCode(f, val, 2 * skip, step);
    if (code === skip) code = Math.abs(f(skip - step) - val) <= Math.abs(f(skip + step) - val) ? skip - step : skip + step;
    memo[n] = { val, step, tFine, code };
    return code;
  };

  /* 一次转换：设定值 → 当前分辨率下的最佳原始码 → IIR（系数 1 即直通）→ 数据寄存器；温度先定，主机由它算出的 t_fine 用于其余通道 */
  const convert = (osrs) => {
    const coef = FILTER[(image[REG.CONFIG] >> 2) & 7];
    const tCh = CHANNELS.temperature;
    const tCoef = tCh.filtered ? coef : 1;
    const tStep = 2 ** (tCh.width - (tCoef > 1 ? tCh.width : Math.min(tCh.width, 15 + (osrs.temperature || 5))));
    const tCode = ideal('temperature', tStep);
    const tFine = tFineOf(cal, tCode);
    for (let i = 0; i < chip.channels.length; i++) {
      const n = chip.channels[i];
      const ch = CHANNELS[n];
      const osr = osrs[n];
      if (!osr) { setWord(n, 2 ** (ch.width - 1)); continue; }
      const c = ch.filtered ? coef : 1;
      const sample = n === 'temperature' ? tCode : ideal(n, 2 ** (ch.width - (c > 1 ? ch.width : Math.min(ch.width, 15 + osr))), tFine);
      filtered[n] = filtered[n] === undefined || c === 1 ? sample : (filtered[n] * (c - 1) + sample) / c;
      setWord(n, Math.round(filtered[n]));
    }
  };

  const measure = () => {
    const osrs = plan();
    let ms = 1;
    for (let i = 0; i < chip.channels.length; i++) {
      const n = chip.channels[i];
      if (osrs[n]) ms += 2 * OVERSAMPLING[osrs[n]] + CHANNELS[n].extraMs;
    }
    setMeasuring(true);
    timer = io.after(ms * 1000, () => finish(osrs));
  };
  /* 执行 ctrl_meas 当前的模式并锁存 ctrl_hum；正常 → 正常不是模式切换，周期照走 */
  const execute = () => {
    humLatched = image[REG.CTRL_HUM];
    const next = RUN[image[REG.CTRL_MEAS] & 3];
    if (next === 3 && active === 3) return;
    stop(); active = next;
    if (active) measure();
  };
  /* 测量结束：先落数据；强制回睡眠；测量中收到的模式命令此刻执行；正常模式进入待机 */
  const finish = (osrs) => {
    convert(osrs); conversions++; setMeasuring(false); timer = null;
    io.mark();
    if (active === 1) { active = 0; if (!pending) image[REG.CTRL_MEAS] &= 0xfc; }
    if (pending) { pending = false; execute(); }
    if (active === 3 && !timer) timer = io.after(chip.standbyMs[image[REG.CONFIG] >> 5] * 1000, measure);
  };

  const write = (reg, value) => {
    if (reg === REG.RESET) { if (value === RESET_WORD) por(); return; }
    if (!writable.has(reg)) return;
    image[reg] = value & writable.get(reg);
    if (reg === REG.CTRL_MEAS) { if (measuring) pending = true; else execute(); }
    if (reg === REG.CONFIG) filtered = {};
  };

  por();
  return {
    read: (reg) => (locked ? shadowBuf : image)[reg & 0xff],
    write,
    lock: () => { if (!locked) { shadowBuf.set(image); locked = true; } },
    release: () => { locked = false; },
    device: {
      state: () => ({
        mode: MODES[image[REG.CTRL_MEAS] & 3], measuring, pending, conversions, ...env, raw: { ...words },
        oversampling: Object.fromEntries(Object.entries(plan()).map(([n, code]) => [n, OVERSAMPLING[code]])),
        filter: FILTER[(image[REG.CONFIG] >> 2) & 7], standbyMs: chip.standbyMs[image[REG.CONFIG] >> 5],
      }),
      /* 合并发布：读数或设定变了才出一条 measure */
      publish() {
        if (!dirty) return null;
        dirty = false;
        return { kind: 'measure', data: { ...env, raw: { ...words }, conversions } };
      },
      power: (on) => { if (on) por(); else { stop(); active = 0; pending = false; } },
      actions: { set: (a) => { for (const n of chip.channels) if (a[n] !== undefined) { const v = Number(a[n]); if (env[n] !== v) { env[n] = v; dirty = true; } } } },
    },
  };
}

const paramsFor = (chip) => ({ ...Object.fromEntries(chip.channels.map((n) => [n, CHANNELS[n].param])), trim: trimSpec(chip) });
const ENV_MEANING = { temperature: ['°C', 'Ambient air temperature.'], pressure: ['hPa', 'Ambient air pressure.'], humidity: ['%RH', 'Ambient relative humidity.'] };
const setParamsFor = (chip) => inputs(paramsFor(chip), Object.fromEntries(chip.channels.map((name) => [name, ENV_MEANING[name]])));
const observationsFor = (chip) => [
  ...observeInputs(setParamsFor(chip)),
  ...observe({ string: 'mode', boolean: 'measuring pending', object: 'raw oversampling', number: 'conversions filter standbyMs' }, { standbyMs: 'ms' }),
];

/* I2C：写事务是“寄存器地址、数据”成对；读事务从指针起自动递增，从读开始到 STOP 数据被影子锁定（重复起始不算结束） */
function bmxI2c(type) {
  const chip = CHIPS[type];
  return {
    type, needs: ['i2c'], pins: ['sda', 'scl'], actions: ['set'], params: { address: sdoAddress, ...paramsFor(chip) },
    setParams: setParamsFor(chip),
    observations: observationsFor(chip),
    create(io) {
      const m = createBmx(io, chip);
      let pointer = 0; let expectAddress = true;
      io.i2c(io.params.address, {
        begin: (write) => { expectAddress = true; if (!write) m.lock(); },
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
  };
}

/* SPI：CSB 拉低开始；控制字节 = 读写位 + 7 位地址，写是控制、数据成对，读在控制字节后连续移出；读数据走硬件 SPI 的返回字节，接了 miso 才回到 MCU */
function bmxSpi(type, kind) {
  const chip = CHIPS[kind];
  return {
    type, needs: ['spi'], pins: ['mosi', 'sck', 'cs'], optionalPins: ['miso'], actions: ['set'], params: paramsFor(chip),
    setParams: setParamsFor(chip),
    observations: observationsFor(chip),
    create(io) {
      const m = createBmx(io, chip);
      let pointer = 0; let control = true; let reading = false;
      io.spi({
        select: (on) => { control = true; reading = false; if (!on) m.release(); },
        byte(b) {
          if (control) {
            pointer = b | 0x80; reading = (b & 0x80) !== 0; control = false;
            if (reading) m.lock();
            return undefined;
          }
          if (reading) return m.read(pointer++);
          m.write(pointer, b); control = true;
          return undefined;
        },
      });
      return m.device;
    },
  };
}

export const bmp280 = bmxI2c('bmp280');
export const bme280 = bmxI2c('bme280');
export const bmp280Spi = bmxSpi('bmp280-spi', 'bmp280');
export const bme280Spi = bmxSpi('bme280-spi', 'bme280');
