/**
 * [INPUT]: 依赖 ../define 的 int、num，core/errors 的 fail、EXIT。
 * [OUTPUT]: 对外提供 scd40、scd41（Sensirion SCD4x 光声 NDIR CO2 + 温湿度 I2C 传感器）设备定义。
 * [POS]: sim/devices/input 的命令式 I2C 传感器；依据 Sensirion《Datasheet SCD4x》Version 1.7（2025-04）实现，两个型号共用一台命令机，差异（单次测量命令组、get_sensor_variant 的字）是芯片表数据：
 *        地址 0x62（表 8）；命令 16 位、MSB 先，数据字后跟 CRC，写方向必须带 CRC（3.3 节）；四种序列 send command / read / write / send command and fetch result（3.4 节）。
 *        命令码、执行时间与“测量中可否执行”取表 9；表 9 只有一列“Execution time [ms]”，各命令的分表（表 10 起）把同一个数标为“Max. command duration [ms]”，
 *        手册没有典型值（Version 1.7 与 1.3 一致，reinit / wake_up 1.7 为 30 ms）。这个数是上限：3.4 节只要求主机等满它再发读头、期间不发新命令，没写芯片被提前访问时怎么回应，
 *        真片也不慢于上限（官方驱动 SensirionI2cScd4x 1.1.0 发命令后只 delay(1)，ESP32 上那是 1 个 FreeRTOS 节拍、常常不足 1 ms，实物照样读到数）。
 *        所以没人访问时命令在上限完成；上限之内来的读头或新命令按“此刻已完成”处理（应答可读、单次测量当场出结果、新命令照常执行），计 unmodeled 并发 unmodeled 事件
 *        {reason, command, executing?, atUs（距上一条命令多少 µs）, maxUs（表 9 上限）}：结果对，但依据的是“真片比上限快”，不是手册（HOST_CONTRACT §9.1）。
 *        例外：stop_periodic_measurement 的分表说明写明“only respond to other commands 500 ms after”（3.6.3 节），这 500 ms 内的新命令命令字第二字节回 NACK、不执行，发 rejected（busy）。
 *        周期测量（含低功耗）运行时只接受 read_measurement、get_data_ready_status、stop_periodic_measurement 与 set/get_ambient_pressure（3.6 节）。手册只说其余命令“不得发送”，没写芯片怎么回应；
 *        本模型的确定规则：写头照常应答（开机探测不受影响），命令字第二字节回 NACK、不执行，并发 rejected 事件（periodic，CRC 不符为 crc）；表 9 没有的命令与本型号没有的命令同样 NACK、不执行，计 unmodeled 并发 unmodeled 事件；
 *        写型命令的 CRC 不符时 CRC 字节回 NACK、参数不生效。0xE000 只带命令字是 get_ambient_pressure，跟数据字是 set_ambient_pressure（3.7.5、3.7.6 节）。
 *        周期测量 5 s、低功耗周期测量 30 s（3.6.1、3.9.1 节），第 k 次结果在启动命令后 k 个周期到达；measure_single_shot 5000 ms、measure_single_shot_rht_only 50 ms（CO2 报 0）。
 *        结果进单格缓冲，新结果覆盖未读的旧结果，read_measurement 的读头被应答时清空，缓冲空时读头回 NACK（3.6.2 节）；
 *        get_data_ready_status 无数据回 0x8000（表 25 例），有数据时低 11 位非零（取 0x8006，手册只要求非零）。
 *        编码（表 11）：CO2 = word[0] ppm（钳在表 1 输出范围 0..40000），T = −45 + 175 × word[1] / (2^16 − 1)，RH = 100 × word[2] / (2^16 − 1)，四舍五入并钳在 0..0xFFFF。
 *        温度偏移按表 13/14 以 word = Toffset × (2^16 − 1) / 175 存取，默认 4 °C；输出温度 = 环境温度 + 自热 − 偏移（式 (1)：偏移等于自热时输出即环境温度），
 *        自热是参数（默认 4 °C，与默认偏移相抵）；偏移对湿度输出的影响手册没有给公式，不建模。海拔（默认 0 m）、环境气压（默认 101300 Pa，word = Pa / 100）照存照读，
 *        压力补偿算法未公开，不改 CO2 输出；手册给出的有效范围之外的写入如何处理手册未写，按原值保存。ASC 只存开关、目标（默认 400 ppm）与初始/标准周期（44/156 h），算法不建模。
 *        perform_forced_recalibration（表 19）：自上电或 reinit 以来没完成过 CO2 测量回 0xFFFF；否则校正量 = 目标 − 最近一次 CO2 输出（例：输出 530、目标 480 → −50），
 *        回 校正量 + 0x8000，之后的 CO2 输出都带上它；校准历史在独立 EEPROM 里（3.10.1 节），掉电保留，perform_factory_reset 清除。
 *        persist_settings（800 ms）把温度偏移、海拔与 ASC 参数写入 EEPROM；上电与 reinit（30 ms）从 EEPROM 重新装载，环境气压回默认、测量缓冲与待读应答清空；
 *        上电视为已进入空闲：表 7 的上电时间（30 ms）短于真实 MCU 自身的上电启动，仿真里 MCU 与传感器同刻上电、固件没有启动延时，照 30 ms 拒绝命令会让板子上能跑的固件在仿真里失败，单独给传感器断电再上电也按此处理。
 *        perform_factory_reset（1200 ms）把 EEPROM 恢复出厂值、清除校准历史，再像 reinit 一样装载。perform_self_test 10 s 后回 0（无故障）。
 *        get_serial_number 回 48 位序列号参数（默认取表 27 例 273'325'796'834'238），get_sensor_variant 回芯片表的字（表 31 例：SCD40 0x0440、SCD41 0x1440）。
 *        单次测量组（3.11 节：两种单次测量、power_down、wake_up、ASC 初始/标准周期）只有 SCD41 有，SCD40 收到按 unsupported 拒绝。
 *        power_down 后睡眠：地址头一律 NACK，写头同时唤醒，30 ms 后回空闲（wake_up 不被应答，3.11.4 节；地址头没被应答时主机发不出命令字，所以任何写头都起唤醒作用）；
 *        睡眠只关接口，RAM 里的设置与缓冲保留；空闲时收到 wake_up，命令字第二字节回 NACK、无动作。
 *        数据手册未定义的情形按确定规则处理：新命令取代未读的应答；stop 不清测量缓冲；测量值取完成时刻的环境值。set 改 co2、温度、湿度、自热，与电路参数同一规格，非法值按用法错误失败。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { int, num, inputs, observe } from '../define.mjs';

const ADDRESS = 0x62;
const WAKE_UP = 0x36f6;
const INTERVAL_US = { periodic: 5_000_000, 'low-power': 30_000_000 };
const CO2_MAX = 40_000;
const DATA_READY = 0x8006; const DATA_NOT_READY = 0x8000;
const FRC_FAILED = 0xffff; const FRC_ZERO = 0x8000;
const SELF_TEST_OK = 0x0000;

/* 可经 persist_settings 写入 EEPROM 的设置，值是线上的 16 位字；出厂值见各命令说明（温度偏移 4 °C） */
const FACTORY = { temperatureOffset: Math.round((4 * 0xffff) / 175), altitude: 0, asc: 1, ascTarget: 400, ascInitialPeriod: 44, ascStandardPeriod: 156 };
const PRESSURE_DEFAULT = 1013;

/* 表 9：命令 → 操作、执行时间（ms）、测量中可否执行（during）、所属命令组（group，默认 core）；
   in = 命令字后跟一个数据字 + CRC，收齐才执行；bare = 只有命令字时的操作；
   ack: false = 命令字不被应答（wake_up：睡眠中由写头触发，ms 是醒来的时间，见 accept）；
   holds = 分表说明里写明了这段时间内芯片不回应其他命令（3.6.3 节 stop_periodic_measurement：“only respond to other commands 500 ms after”），
   其余命令的 ms 只是 3.4 节要求主机等待的上限，见 settle */
const COMMANDS = {
  0x21b1: { op: 'start', mode: 'periodic', ms: 0 },
  0xec05: { op: 'readMeasurement', ms: 1, during: true },
  0x3f86: { op: 'stop', ms: 500, during: true, holds: true },
  0x241d: { op: 'set', setting: 'temperatureOffset', ms: 1, in: true },
  0x2318: { op: 'get', setting: 'temperatureOffset', ms: 1 },
  0x2427: { op: 'set', setting: 'altitude', ms: 1, in: true },
  0x2322: { op: 'get', setting: 'altitude', ms: 1 },
  0xe000: { op: 'setPressure', bare: 'getPressure', ms: 1, during: true, in: true },
  0x362f: { op: 'forcedRecalibration', ms: 400, in: true },
  0x2416: { op: 'set', setting: 'asc', ms: 1, in: true },
  0x2313: { op: 'get', setting: 'asc', ms: 1 },
  0x243a: { op: 'set', setting: 'ascTarget', ms: 1, in: true },
  0x233f: { op: 'get', setting: 'ascTarget', ms: 1 },
  0x21ac: { op: 'start', mode: 'low-power', ms: 0 },
  0xe4b8: { op: 'dataReady', ms: 1, during: true },
  0x3615: { op: 'persist', ms: 800 },
  0x3682: { op: 'serial', ms: 1 },
  0x3639: { op: 'selfTest', ms: 10_000 },
  0x3632: { op: 'factoryReset', ms: 1200 },
  0x3646: { op: 'reinit', ms: 30 },
  0x202f: { op: 'variant', ms: 1 },
  0x219d: { op: 'single', co2: true, ms: 5000, group: 'single-shot' },
  0x2196: { op: 'single', co2: false, ms: 50, group: 'single-shot' },
  0x36e0: { op: 'powerDown', ms: 1, group: 'single-shot' },
  [WAKE_UP]: { ms: 30, group: 'single-shot', ack: false },
  0x2445: { op: 'set', setting: 'ascInitialPeriod', ms: 1, group: 'single-shot', in: true },
  0x2340: { op: 'get', setting: 'ascInitialPeriod', ms: 1, group: 'single-shot' },
  0x244e: { op: 'set', setting: 'ascStandardPeriod', ms: 1, group: 'single-shot', in: true },
  0x234b: { op: 'get', setting: 'ascStandardPeriod', ms: 1, group: 'single-shot' },
};

/* 型号差异是数据：支持的命令组与 get_sensor_variant 的字（表 31 例，位 15..12 = 型号） */
const CHIPS = {
  scd40: { variant: 0x0440, groups: ['core'] },
  scd41: { variant: 0x1440, groups: ['core', 'single-shot'] },
};

/* 可由 set 改的物理量：电路参数与 set 共用同一份规格 */
const SCENE = { co2: num(0, CO2_MAX, 400), temperature: num(-10, 60, 25), humidity: num(0, 100, 50), selfHeating: num(0, 20, 4) };

/* CRC-8（表 40）：多项式 0x31，初值 0xFF，不反射，无终值异或；覆盖前面两个数据字节 */
const CRC8_31 = new Uint8Array(256);
for (let b = 0; b < 256; b++) {
  let c = b;
  for (let i = 0; i < 8; i++) c = c & 0x80 ? ((c << 1) ^ 0x31) & 0xff : (c << 1) & 0xff;
  CRC8_31[b] = c;
}

function crc8(bytes) {
  let crc = 0xff;
  for (let i = 0; i < bytes.length; i++) crc = CRC8_31[crc ^ bytes[i]];
  return crc;
}

const word = (value) => {
  const hi = (value >> 8) & 0xff;
  const lo = value & 0xff;
  return [hi, lo, CRC8_31[CRC8_31[0xff ^ hi] ^ lo]];
};
const DATA_READY_BYTES = word(DATA_READY);
const DATA_NOT_READY_BYTES = word(DATA_NOT_READY);
const FRC_FAILED_BYTES = word(FRC_FAILED);
const SELF_TEST_OK_BYTES = word(SELF_TEST_OK);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const encode = (value, low, span) => clamp(Math.round(((value - low) / span) * 0xffff), 0, 0xffff);
const hex = (code) => `0x${code.toString(16).padStart(4, '0')}`;
const round3 = (v) => Math.round(v * 1000) / 1000;

function scd4x(type, chip) {
  return {
    type, needs: ['i2c'], pins: ['sda', 'scl'], actions: ['set'],
    events: [{ kind: 'read', requiresControlledClock: true, description: 'Firmware addresses a pending measurement response for reading. Internal conversions and status polls do not emit this event.' }],
    observations: observe({number: 'co2 temperature humidity selfHeating temperatureOffset altitude ascTarget ascInitialPeriod ascStandardPeriod ambientPressure frcCorrection measurements reads rejected unmodeled persists', string: 'mode', boolean: 'busy dataReady ascEnabled', object: 'eeprom raw'}, {co2: 'ppm', temperature: '°C', humidity: '%RH', selfHeating: '°C', temperatureOffset: '°C', altitude: 'm', ascTarget: 'ppm', ascInitialPeriod: 'h', ascStandardPeriod: 'h', ambientPressure: 'Pa', frcCorrection: 'ppm'}),
    params: { ...SCENE, serial: int(0, 2 ** 48 - 1, 273325796834238) },
    setParams: inputs(SCENE, { co2: ['ppm', 'Ambient carbon dioxide concentration.'], temperature: ['°C', 'Ambient air temperature.'], humidity: ['%RH', 'Ambient relative humidity.'], selfHeating: ['°C', 'Temperature rise from sensor self-heating before compensation.'] }),
    create(io) {
      const hasSingleShot = chip.groups.includes('single-shot');
      const variantBytes = word(chip.variant);
      const scene = Object.fromEntries(Object.keys(SCENE).map((k) => [k, io.params[k]]));
      const serialWords = [Math.floor(io.params.serial / 2 ** 32), Math.floor(io.params.serial / 2 ** 16) % 2 ** 16, io.params.serial % 2 ** 16];
      const serialBytes = serialWords.flatMap(word);
      let eeprom = { ...FACTORY }; let settings = { ...FACTORY }; let pressure = PRESSURE_DEFAULT; let frcPpm = 0;
      let mode = 'idle'; let busyUntil = 0; let exec = null; let periodic = null; let single = null; let completeSingle = null;
      let data = null; let answer = null; let operated = false; let measuredCo2 = 0;
      const rx = []; let cmd = null; let refused = false; let out = []; let sent = 0;
      let measurements = 0; let reads = 0; let rejected = 0; let unmodeled = 0; let persists = 0; let last = null;

      const offsetC = () => (settings.temperatureOffset * 175) / 0xffff;
      /* 一次测量：取完成时刻的环境值；单次 RH/T 测量的 CO2 字为 0；measuredCo2 记最近一次 CO2 测量时未加校正的浓度，FRC 以它加当前校正量为“最近输出” */
      const sample = (withCo2) => {
        const temperature = scene.temperature + scene.selfHeating - offsetC();
        const co2 = withCo2 ? clamp(Math.round(scene.co2 + frcPpm), 0, CO2_MAX) : 0;
        if (withCo2) { operated = true; measuredCo2 = scene.co2; }
        const words = [co2, encode(temperature, -45, 175), encode(scene.humidity, 0, 100)];
        last = { co2: words[0], temperature: words[1], humidity: words[2] }; measurements++;
        return { co2, temperature: round3(temperature), humidity: scene.humidity, words };
      };
      const stopTimers = () => { periodic?.(); periodic = null; single?.(); single = null; completeSingle = null; };
      /* 周期测量落在以启动命令为原点的网格上，第 k 次结果在 k 个周期后到达 */
      const startPeriodic = (kind) => {
        mode = kind;
        const startAt = io.nowUs(); let done = 0;
        const next = () => { periodic = io.after(Math.max(0, startAt + (done + 1) * INTERVAL_US[kind] - io.nowUs()), () => { done++; data = sample(true); next(); }); };
        next();
      };
      /* 上电、reinit、恢复出厂共用：设置从 EEPROM 装载，RAM 里的其余状态清空 */
      const reload = () => {
        stopTimers();
        settings = { ...eeprom }; pressure = PRESSURE_DEFAULT; data = null; answer = null; operated = false; mode = 'idle';
      };
      const replyBytes = (bytes, consumes = null) => { answer = { bytes, readyAt: busyUntil, consumes }; };
      const reply = (words, consumes = null) => {
        const n = words.length;
        const bytes = new Array(n * 3);
        for (let i = 0; i < n; i++) {
          const v = words[i];
          const hi = (v >> 8) & 0xff;
          const lo = v & 0xff;
          const base = i * 3;
          bytes[base] = hi;
          bytes[base + 1] = lo;
          bytes[base + 2] = CRC8_31[CRC8_31[0xff ^ hi] ^ lo];
        }
        answer = { bytes, readyAt: busyUntil, consumes };
      };

      const OPS = {
        start: (c) => startPeriodic(c.mode),
        stop: () => { periodic?.(); periodic = null; mode = 'idle'; },
        readMeasurement: () => { if (data) reply(data.words, data); },
        get: (c) => reply([settings[c.setting]]),
        set: (c, value) => { settings[c.setting] = value; },
        getPressure: () => reply([pressure]),
        setPressure: (c, value) => { pressure = value; },
        forcedRecalibration: (c, target) => {
          if (!operated) { replyBytes(FRC_FAILED_BYTES); return; }
          const correction = clamp(Math.round(target - measuredCo2 - frcPpm), -FRC_ZERO, FRC_FAILED - FRC_ZERO - 1);
          frcPpm += correction;
          reply([correction + FRC_ZERO]);
        },
        dataReady: () => replyBytes(data ? DATA_READY_BYTES : DATA_NOT_READY_BYTES),
        persist: () => { eeprom = { ...settings }; persists++; },
        serial: () => replyBytes(serialBytes),
        selfTest: () => replyBytes(SELF_TEST_OK_BYTES),
        factoryReset: () => { eeprom = { ...FACTORY }; frcPpm = 0; reload(); },
        reinit: () => reload(),
        variant: () => replyBytes(variantBytes),
        single: (c) => {
          completeSingle = () => { single?.(); single = null; completeSingle = null; data = sample(c.co2); };
          single = io.after(c.ms * 1000, () => { single = null; completeSingle(); });
        },
        powerDown: () => { mode = 'sleep'; },
      };
      const begin = (code, ms, holds = false) => { exec = { code, at: io.nowUs(), us: ms * 1000, holds }; busyUntil = exec.at + exec.us; };
      const run = (code, op, c, value) => { begin(code, c.ms, c.holds); answer = null; OPS[op](c, value); };
      /* 表 9 的时间是上限（分表“Max. command duration”），3.4 节只要求主机等满它再发读头、期间不发新命令，没写芯片提前被访问时怎么回应；
         真片不慢于上限（官方驱动 SensirionI2cScd4x 发命令后 delay(1)，ESP32 上 delay(1) 是 1 个 FreeRTOS 节拍、可能不足 1 ms，照样读到数）。
         所以上限之内来的读头或新命令：命令按此刻已完成处理（应答可读、单次测量当场出结果），另计 unmodeled 并给出早了多少（HOST_CONTRACT §9.1） */
      const settle = (reason, code) => {
        const atUs = io.nowUs() - exec.at;
        unmodeled++;
        io.emit('unmodeled', { reason, command: hex(code), ...(code === exec.code ? {} : { executing: hex(exec.code) }), atUs, maxUs: exec.us });
        busyUntil = io.nowUs();
        if (answer) answer.readyAt = busyUntil;
        completeSingle?.();
      };
      const refuse = (code, reason) => { refused = true; rejected++; io.emit('rejected', { command: hex(code), reason }); return false; };
      const unknown = (code, reason) => { refused = true; unmodeled++; io.emit('unmodeled', { reason, command: hex(code) }); return false; };

      /* 命令字收齐（第二字节）时判定；拒绝即对这一字节回 NACK */
      const command = (code) => {
        const c = COMMANDS[code];
        /* 表 9 没有的命令、本型号没有的命令（如 SCD40 上的单次测量）：手册没写真片的反应，照本模型规则 NACK，另计 unmodeled（HOST_CONTRACT §9.1） */
        if (!c) return unknown(code, 'command not in Table 9');
        if (c.group === 'single-shot' && !hasSingleShot) return unknown(code, `command not available on ${type}`);
        if (io.nowUs() < busyUntil) {
          if (exec.holds) return refuse(code, 'busy');
          settle('command before the Table 9 maximum execution time of the previous command elapsed', code);
        }
        if ((mode === 'periodic' || mode === 'low-power') && !c.during) return refuse(code, 'periodic');
        if (c.ack === false) { refused = true; return false; }
        cmd = c;
        if (!c.in) run(code, c.op, c);
        else if (c.bare) run(code, c.bare, c);
        else answer = null;
        return true;
      };
      /* 数据字 + CRC 收齐才执行；CRC 不符回 NACK、不生效 */
      const parameter = () => {
        const b0 = rx[2]; const b1 = rx[3];
        if (CRC8_31[CRC8_31[0xff ^ b0] ^ b1] !== rx[4]) return refuse((rx[0] << 8) | rx[1], 'crc');
        run((rx[0] << 8) | rx[1], cmd.op, cmd, (b0 << 8) | b1); cmd = null;
        return true;
      };

      io.i2c(ADDRESS, {
        accept(write) {
          if (mode === 'sleep') {
            if (write) { mode = 'idle'; begin(WAKE_UP, COMMANDS[WAKE_UP].ms); }
            return false;
          }
          if (write) return true;
          if (answer === null) return false;
          if (io.nowUs() < answer.readyAt) settle('read header before the Table 9 maximum execution time elapsed', exec.code);
          return true;
        },
        begin(write) {
          if (write) { rx.length = 0; cmd = null; refused = false; return; }
          out = answer.bytes; sent = 0;
          if (answer.consumes) {
            const m = answer.consumes;
            if (data === m) data = null;
            reads++; io.emit('read', { co2: m.co2, temperature: m.temperature, humidity: m.humidity, reads });
          }
          answer = null;
        },
        write(byte) {
          rx.push(byte);
          if (refused) return false;
          if (rx.length === 1) return true;
          if (rx.length === 2) return command((rx[0] << 8) | rx[1]);
          if (!cmd?.in || rx.length > 5) return false;
          return rx.length < 5 ? true : parameter();
        },
        read: () => out[sent++] ?? 0xff,
      });

      /* 上电视为已进入空闲：表 7 的 30 ms 短于真实 MCU 自身的上电启动，见文件头 */
      const powerUp = () => { reload(); exec = null; busyUntil = io.nowUs(); };
      powerUp();

      /* set 与参数同一规格：先全部校验再生效 */
      const checked = (key, raw) => {
        const spec = SCENE[key];
        const value = spec.parse(raw);
        if (!spec.check(value)) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (${type}): set ${key} = ${JSON.stringify(raw)} is invalid (${spec.hint})`, { exit: EXIT.USAGE });
        return value;
      };

      return {
        state: () => ({
          ...scene, mode, busy: io.nowUs() < busyUntil, dataReady: data !== null,
          temperatureOffset: round3(offsetC()), altitude: settings.altitude, ascEnabled: settings.asc !== 0, ascTarget: settings.ascTarget,
          ascInitialPeriod: settings.ascInitialPeriod, ascStandardPeriod: settings.ascStandardPeriod, ambientPressure: pressure * 100,
          frcCorrection: frcPpm, eeprom: { ...eeprom }, measurements, reads, rejected, unmodeled, persists, raw: last,
        }),
        power: (on) => {
          if (on) { powerUp(); return; }
          stopTimers(); answer = null; data = null; mode = 'off';
        },
        actions: {
          set: (a) => {
            const next = Object.fromEntries(Object.keys(SCENE).filter((k) => a[k] !== undefined).map((k) => [k, checked(k, a[k])]));
            Object.assign(scene, next);
          },
        },
      };
    },
  };
}

export const scd40 = scd4x('scd40', CHIPS.scd40);
export const scd41 = scd4x('scd41', CHIPS.scd41);
