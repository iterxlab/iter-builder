/**
 * [INPUT]: 依赖 ../define 的 address、num，core/errors 的 fail、EXIT。
 * [OUTPUT]: 对外提供 lm75（TI LM75B/LM75C）、lm75a（NXP LM75A）、lm75b（NXP LM75B）、tmp75（TI TMP75）、tmp275（TI TMP275）I2C 温度传感器设备定义。
 * [POS]: sim/devices/input 的 LM75 族温度传感器；五颗芯片共用一台“指针 + 寄存器 + 恒温器”机器，分辨率、转换时间与周期、比较位宽、故障队列表、
 *        越限判定、单次转换位、关断与模式切换的副作用、访问是否打断转换全部是芯片表数据。依据公开数据手册：
 *        NXP LM75A Rev.04（2007-07-10）第 7 章与表 17；NXP LM75B Rev.6.1（2015-02-06）第 7 章、表 15 与表 18；TI LM75B/LM75C SNIS153D（2015-10）第 6.5、7.4–7.6 节；
 *        TI TMP75 SBOS288M（2020-12）第 7.3–7.5 节与电气特性表；TI TMP275 SBOS363F（2018-05）第 7.3–7.5 节与电气特性表。
 *        I2C 地址 1001 A2 A1 A0（0x48–0x4F）。写事务第一个字节是指针（只看低两位：0 温度只读、1 配置、2 T_HYST/T_LOW、3 T_OS/T_HIGH），之后的字节写进所指寄存器：
 *        配置 1 字节，限值 2 字节高位在前、收满两字节才生效；温度寄存器与多出的字节不受理（照常应答，计入 ignored）。读事务从指针取字节，指针保持，读头时整字锁存，读过寄存器宽度后读 0xFF。
 *        温度寄存器 16 位左对齐补码：LM75 9 位、LM75A/B 11 位、TMP75/TMP275 按 R1/R0 选 9–12 位，未用低位读 0；码 = 转换结束时刻的温度 × 2^(位数−8) 就近取整，钳在该位宽补码范围内；
 *        上电到第一次转换结束前读 0（TI 手册写明 0 °C，NXP 写“不可用”，取同值）。限值上电 T_OS 80 °C、T_HYST 75 °C，LM75 族存 9 位（低 7 位读 0），TMP75/TMP275 存 12 位（低 4 位读 0）。
 *        转换：上电或退出关断立即开始；LM75A 100 ms、TI LM75 100 ms 背靠背，NXP LM75B 每 100 ms 周期里转换 10 ms 后空闲，TMP75/TMP275 9–12 位 27.5/55/110/220 ms 背靠背；
 *        分辨率在转换开始时取定。TI LM75 被访问时打断进行中的转换，通信结束（STOP）后从头重来（SNIS153D 注 5）；NXP 与 TMP 的总线访问不影响转换。
 *        恒温器在每次转换结束时比较：LM75 族用温度的高 9 位，TMP 用全部 12 位；未越限态下 NXP/TI LM75 “超过”T_OS（>）、TMP “等于或超过”T_HIGH（≥）记一次故障，
 *        已越限态下低于 T_HYST/T_LOW（<）记一次故障；连续故障数达到故障队列（F1F0 → 1/2/4/6，TMP75 为 1/2/3/4）即翻转越限态，中间任何一次不成立清零计数。
 *        比较器模式 OS = 越限态；中断模式下每次翻转都置位 OS，读任何寄存器（读事务地址头）清除，因此依次是“越 T_OS、清、低于 T_HYST、清……”。
 *        OS 开漏，POL 选低有效或高有效。关断（SD 0→1）：NXP LM75A 两种模式都不改 OS；NXP LM75B、TI LM75、TMP75/TMP275 清除中断模式的 OS，比较器模式保持；
 *        NXP 立即停止转换、温度寄存器保持最近结果（TI LM75 手册未写，按同样处理）；TMP 做完当前这次转换再停。TMP 关断时写 OS=1 启动一次转换，做完回到关断，配置读回时 OS 位恒为 0；
 *        不在关断态写 OS 不起作用，已有转换在做时一次转换请求由这次转换满足。TMP75 改写 TM 会清除现有告警（越限态与故障计数一并复位）。
 *        手册没写的按最少假设处理并记在这里：任何芯片改写 TM 都丢弃中断模式锁存的 OS（越限态保留，TMP75 除外如上）；关断不清故障计数；保留配置位照存照读。
 *        SMBus Alert 响应地址（0x0C）、广播呼叫复位（0x00）、总线超时与 Hs 模式不建模：前两者要在别的地址上应答，世界层的地址表一址一器件。
 *        set 改温度（°C，-55..125），取值与参数同一规格，非法值按用法错误失败；新温度在下一次转换结束时进入寄存器。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { address, num, inputs, observe } from '../define.mjs';

/* 配置寄存器的公共位：SD 关断、TM 中断模式、POL 高有效、F1F0 故障队列 */
const SD = 0x01;
const TM = 0x02;
const POL = 0x04;
const FAULT_SHIFT = 3;
const RESOLUTION_SHIFT = 5;
/* 上电值：温度 0、T_HYST 75 °C、T_OS 80 °C（16 位左对齐，1/256 °C 每码） */
const POR = { temperature: 0x0000, configuration: 0x00, thyst: 0x4b00, tos: 0x5000 };
/* 指针低两位 → 寄存器；bytes 是读写宽度，writable 为 false 的寄存器不受理写入 */
const REGISTERS = [
  { name: 'temperature', bytes: 2, writable: false },
  { name: 'configuration', bytes: 1, writable: true },
  { name: 'thyst', bytes: 2, writable: true },
  { name: 'tos', bytes: 2, writable: true },
];
const POINTER_MASK = 0x03;
const ADDRESSES = [0x48, 0x49, 0x4a, 0x4b, 0x4c, 0x4d, 0x4e, 0x4f];
const TEMPERATURE = num(-55, 125, 25);

/* 越限判定是数据：NXP/TI LM75 写“超过”，TMP75/TMP275 写“等于或超过” */
const ABOVE = (t, limit) => t > limit;
const AT_OR_ABOVE = (t, limit) => t >= limit;
/* TMP75/TMP275 表 7-10 / 表 6：R1R0 → 分辨率与典型转换时间 */
const TMP_RESOLUTIONS = [{ bits: 9, us: 27_500 }, { bits: 10, us: 55_000 }, { bits: 11, us: 110_000 }, { bits: 12, us: 220_000 }];

/* resolutionMask 为 0 的芯片分辨率固定；periodUs 为 0 表示转换背靠背；mask 都是 16 位寄存器字里有效的位 */
const CHIPS = {
  lm75: {
    resolutions: [{ bits: 9, us: 100_000 }], resolutionMask: 0, periodUs: 0, limitMask: 0xff80, compareMask: 0xff80,
    faultQueue: [1, 2, 4, 6], trips: ABOVE, oneShotBit: 0,
    shutdownClearsInterrupt: true, shutdownFinishesConversion: false, modeChangeResets: false, accessRestartsConversion: true,
  },
  lm75a: {
    resolutions: [{ bits: 11, us: 100_000 }], resolutionMask: 0, periodUs: 100_000, limitMask: 0xff80, compareMask: 0xff80,
    faultQueue: [1, 2, 4, 6], trips: ABOVE, oneShotBit: 0,
    shutdownClearsInterrupt: false, shutdownFinishesConversion: false, modeChangeResets: false, accessRestartsConversion: false,
  },
  lm75b: {
    resolutions: [{ bits: 11, us: 10_000 }], resolutionMask: 0, periodUs: 100_000, limitMask: 0xff80, compareMask: 0xff80,
    faultQueue: [1, 2, 4, 6], trips: ABOVE, oneShotBit: 0,
    shutdownClearsInterrupt: true, shutdownFinishesConversion: false, modeChangeResets: false, accessRestartsConversion: false,
  },
  tmp75: {
    resolutions: TMP_RESOLUTIONS, resolutionMask: 0x60, periodUs: 0, limitMask: 0xfff0, compareMask: 0xfff0,
    faultQueue: [1, 2, 3, 4], trips: AT_OR_ABOVE, oneShotBit: 0x80,
    shutdownClearsInterrupt: true, shutdownFinishesConversion: true, modeChangeResets: true, accessRestartsConversion: false,
  },
  tmp275: {
    resolutions: TMP_RESOLUTIONS, resolutionMask: 0x60, periodUs: 0, limitMask: 0xfff0, compareMask: 0xfff0,
    faultQueue: [1, 2, 4, 6], trips: AT_OR_ABOVE, oneShotBit: 0x80,
    shutdownClearsInterrupt: true, shutdownFinishesConversion: true, modeChangeResets: false, accessRestartsConversion: false,
  },
};

const s16 = (v) => (v & 0x8000 ? v - 0x10000 : v);

/* 就近量化到 bits 位补码并左对齐进 16 位字 */
function encode(celsius, bits) {
  const half = 2 ** (bits - 1);
  const code = Math.min(half - 1, Math.max(-half, Math.round(celsius * 2 ** (bits - 8))));
  return (code << (16 - bits)) & 0xffff;
}

function sensor(type, chip) {
  return {
    type, needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: ['os'], actions: ['set'],
    observations: observe({number: 'temperature celsius resolution tos thyst faults conversions reads ignored pointer', boolean: 'shutdown converting os overLimit', string: 'mode', object: 'registers'}, {temperature: '°C', celsius: '°C', tos: '°C', thyst: '°C', resolution: 'bits'}),
    setParams: inputs({ temperature: TEMPERATURE }, { temperature: ['°C', 'Ambient temperature.'] }),
    params: {
      address: { ...address(0x48), check: (v) => ADDRESSES.includes(v), hint: '0x48..0x4f (1001 A2 A1 A0)' },
      temperature: TEMPERATURE,
    },
    create(io) {
      let temperature = io.params.temperature;
      let r = null; let pointer = 0;
      let run = null; let next = null; let held = false;
      let got = 0; let buffer = []; let sent = 0; let latched = 0;
      let os = false; let conversions = 0; let reads = 0; let ignored = 0;

      const fresh = () => ({ ...POR, hot: false, faults: 0, pending: false });
      const resolution = () => chip.resolutions[(r.configuration & chip.resolutionMask) >> RESOLUTION_SHIFT];
      const shutdown = () => Boolean(r.configuration & SD);

      const hasOs = io.has('os');
      const stopRun = () => { run?.cancel(); run = null; };
      const stopNext = () => { next?.(); next = null; };

      /* 开漏：有效且低有效、或无效且高有效时拉低，其余释放给上拉 */
      const driveOs = () => {
        const active = r.configuration & TM ? r.pending : r.hot;
        if (active !== os) { os = active; io.emit('os', { active }); }
        if (hasOs) io.drive('os', active !== Boolean(r.configuration & POL) ? 0 : null);
      };

      /* 每次转换结束比较一次；连续故障数够了才翻转越限态，中断模式把翻转锁存到 OS */
      const thermostat = () => {
        const t = s16(r.temperature & chip.compareMask);
        const fault = r.hot ? t < s16(r.thyst) : chip.trips(t, s16(r.tos));
        if (!fault) { r.faults = 0; return; }
        r.faults++;
        if (r.faults < chip.faultQueue[(r.configuration >> FAULT_SHIFT) & 3]) return;
        r.faults = 0; r.hot = !r.hot;
        if (r.configuration & TM) r.pending = true;
      };

      /* 周期排在绝对时刻上（起点 + 周期），不随引擎步长漂移 */
      const finish = (res, startUs) => {
        run = null;
        r.temperature = encode(temperature, res.bits);
        conversions++;
        thermostat();
        driveOs();
        if (shutdown()) return;
        const nextUs = startUs + Math.max(chip.periodUs, res.us);
        const wait = nextUs - io.nowUs();
        if (wait <= 0) convert(nextUs); else next = io.after(wait, () => { next = null; convert(nextUs); });
      };

      /* TI LM75 在通信进行中不转换：等 STOP 再从头开始 */
      const convert = (startUs = io.nowUs()) => {
        if (held || run) return;
        const res = resolution();
        run = { bits: res.bits, cancel: io.after(Math.max(0, startUs + res.us - io.nowUs()), () => finish(res, startUs)) };
      };

      const writeConfiguration = (value) => {
        const was = r.configuration;
        r.configuration = value & ~chip.oneShotBit;
        if ((value ^ was) & TM) {
          r.pending = false;
          if (chip.modeChangeResets) { r.hot = false; r.faults = 0; }
        }
        if ((value & SD) && !(was & SD)) {
          if (chip.shutdownClearsInterrupt) r.pending = false;
          stopNext();
          if (!chip.shutdownFinishesConversion) stopRun();
        }
        const resumes = (was & SD) && !(value & SD);
        const oneShot = (value & SD) && (value & chip.oneShotBit);
        if (resumes || oneShot) convert();
        driveOs();
      };
      const WRITERS = {
        configuration: writeConfiguration,
        thyst: (v) => { r.thyst = v & chip.limitMask; },
        tos: (v) => { r.tos = v & chip.limitMask; },
      };

      const reset = () => {
        stopRun(); stopNext();
        r = fresh(); pointer = 0; held = false;
        convert();
        driveOs();
      };

      let bufLen = 0; let bufAccum = 0;
      io.i2c(io.params.address, {
        begin: (write) => {
          if (chip.accessRestartsConversion) { stopRun(); stopNext(); held = true; }
          if (write) { got = 0; bufLen = 0; bufAccum = 0; return; }
          sent = 0; latched = r[REGISTERS[pointer].name]; reads++;
          if (r.pending) { r.pending = false; driveOs(); }
        },
        write(byte) {
          if (got++ === 0) { pointer = byte & POINTER_MASK; return true; }
          const reg = REGISTERS[pointer];
          if (!reg.writable || bufLen >= reg.bytes) { ignored++; return true; }
          bufAccum = (bufAccum << 8) | byte;
          if (++bufLen === reg.bytes) WRITERS[reg.name](bufAccum);
          return true;
        },
        read() {
          const { bytes } = REGISTERS[pointer];
          const byte = sent < bytes ? (latched >> (8 * (bytes - 1 - sent))) & 0xff : 0xff;
          sent++;
          return byte;
        },
        end: () => { if (!held) return; held = false; if (!shutdown()) convert(); },
      });
      reset();

      return {
        state: () => ({
          temperature, celsius: s16(r.temperature) / 256, resolution: resolution().bits,
          tos: s16(r.tos) / 256, thyst: s16(r.thyst) / 256,
          mode: r.configuration & TM ? 'interrupt' : 'comparator', shutdown: shutdown(), converting: run !== null,
          os, overLimit: r.hot, faults: r.faults, conversions, reads, ignored, pointer,
          registers: { temperature: r.temperature, configuration: r.configuration, thyst: r.thyst, tos: r.tos },
        }),
        /* 掉电时世界层已释放 OS；有效的 OS 补发一次释放事件，事件流与 state 一致。上电即上电复位 */
        power: (on) => {
          if (on) { reset(); return; }
          stopRun(); stopNext(); held = false;
          if (os) { os = false; io.emit('os', { active: false }); }
        },
        actions: {
          set: (a) => {
            if (a.temperature === undefined) return;
            const value = TEMPERATURE.parse(a.temperature);
            if (!TEMPERATURE.check(value)) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (${type}): set temperature = ${JSON.stringify(a.temperature)} is invalid (${TEMPERATURE.hint})`, { exit: EXIT.USAGE });
            temperature = value;
          },
        },
      };
    },
  };
}

export const lm75 = sensor('lm75', CHIPS.lm75);
export const lm75a = sensor('lm75a', CHIPS.lm75a);
export const lm75b = sensor('lm75b', CHIPS.lm75b);
export const tmp75 = sensor('tmp75', CHIPS.tmp75);
export const tmp275 = sensor('tmp275', CHIPS.tmp275);
