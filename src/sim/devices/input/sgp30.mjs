/**
 * [INPUT]: 依赖 ../define 的 int，core/errors 的 fail、EXIT。
 * [OUTPUT]: 对外提供 sgp30（Sensirion SGP30 室内空气质量 TVOC / CO2eq 气体传感器）设备定义。
 * [POS]: sim/devices/input 的命令式 I2C 传感器；依据 Sensirion《Datasheet SGP30》Version 1.0（2020-05）实现：
 *        地址固定 0x58（表 8）；命令 16 位、MSB 先；写方向每个参数字后必须跟正确的 CRC，否则数据不被接受（第 6 节），整条命令丢弃。
 *        表 10（feature set 0x0022，第 11 页，列 Measurement duration [ms] Typ. / Max.）的命令；命令在典型时长完成（真片在典型值附近完成，第 8 页：主机可以等最长时长，
 *        也可以“waiting for the expected duration and then poll data until the read header is acknowledged”，expected durations 即表 10）：
 *        iaq_init 0x2003（2 / 10 ms）、measure_iaq 0x2008（10 / 12 ms）、get_iaq_baseline 0x2015 / set_iaq_baseline 0x201E（1 / 10 ms）、
 *        set_absolute_humidity 0x2061（1 / 10 ms）、measure_test 0x2032（200 / 220 ms，自检通过返回 0xD400）、get_feature_set 0x202F（1 / 10 ms）、measure_raw 0x2050（20 / 25 ms）、
 *        get_tvoc_inceptive_baseline 0x20B3 与 set_tvoc_baseline 0x2077（1 / 10 ms，feature set 34 = 0x22 起，脚注 9），取前一个数；get_serial_id 0x3682（6.5 节：只给一个值 tIDLE 0.5 ms 后应答读头，3 个字共 48 位）。
 *        命令被应答即开始执行（带参数的命令在最后一个参数 CRC 被应答时开始），执行期间任何地址头回 NACK（6.2 节），到典型时长后结果可读；
 *        读头应答即取走结果，数据只能读一次，超出规定长度读 0xFF（6.2 节）；主机可在任一字节后 NACK 提前结束。
 *        measure_iaq 按 CO2eq（ppm）、TVOC（ppb）返回，iaq_init 后前 15 s 固定返回 400 ppm / 0 ppb（6.3 节 Air Quality Signals）；
 *        get_iaq_baseline 按 CO2eq、TVOC 返回，set_iaq_baseline 按 TVOC、CO2eq 接收（6.3 节 Set and Get Baseline）；measure_raw 按 H2、乙醇返回原始信号（Sensor Raw Signals）；
 *        set_absolute_humidity 收 8.8 定点 g/m³，0 关闭补偿，上电与软复位后关闭（Humidity Compensation）；feature set 字高 4 位为产品类型 0（SGP30），低字节为产品版本（表 9），
 *        其中只有低 5 位（第 12–16 位）会变，SGP30 的高 3 位固定为 001（0x0022），故参数取 0x20–0x3F。
 *        软复位走 I2C General Call：地址 0x00 后跟 0x06，两字节都应答（6.4 节、表 11），复位后 tSR 典型 0.4 ms（表 6：Typ. 0.4 / Max. 0.6 ms）内不通信；复位与上电回到睡眠模式，需重新 iaq_init；
 *        数据手册只定义这一种软复位，写到 0x58 的命令字 0x0006 不在表 10 中，按未知命令处理、不复位。
 *        数据每 16 位后跟 CRC-8（多项式 0x31、初值 0xFF，表 13）。
 *        片上 IAQ 算法未公开，不建模：eCO2 / TVOC 是 set 可改的算法输出（表 2 输出范围 400–60000 ppm、0–60000 ppb，不按表 2 的分档分辨率量化），湿度补偿只记录、不改输出，
 *        基线不随时间演化：iaq_init 把基线置为参数给的初值，set_iaq_baseline / set_tvoc_baseline 覆盖，get 读回当前值；H2 / 乙醇原始信号是 set 可改的 16 位值。
 *        数据手册未定义的情形按确定规则处理：上电即空闲、不计 tPU（仿真里 MCU 与传感器同刻上电、固件没有启动延时，UNO 上的库 0.44 ms 就探测地址，
 *        而真实板子的 MCU 启动时间远长于 0.6 ms）；iaq_init 之前、measure_test 之后（脚注 10：此后处于睡眠模式）measure_iaq 同样返回 400 / 0；
 *        CRC 错的参数照常应答但丢弃（计 crcErrors）；未知命令与所选 feature set 没有的命令照常应答但不执行，计 unmodeled 并发 unmodeled 事件；没有待读结果时读头回 NACK；新命令取代未读的结果；
 *        General Call 第二字节不是 0x06 时回 NACK，执行命令期间 General Call 与其他地址头一样回 NACK；本器件占用总线的 0x00 应答者；
 *        事务进行中掉电或复位：丢弃已收的半条命令与待读结果，余下写字节回 NACK、读字节为 0xFF。
 *        set 与参数同一规格，先全部校验再生效，非法值按用法错误失败。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { int, inputs, observe } from '../define.mjs';

const ADDRESS = 0x58;
const GENERAL_CALL = 0x00;
const GENERAL_RESET = 0x06;
const SOFT_RESET_US = 400;
const INIT_PHASE_US = 15_000_000;
const INIT_OUTPUT = { eco2: 400, tvoc: 0 };
const SELF_TEST_PASSED = 0xd400;
const PARAM_BYTES = 3;

/* 表 10 与 6.5 节：命令 → 名称、参数字数、典型时长（µs）、最早 feature set、完成时执行（返回应答字或空）；fields 标出测量命令的应答字含义 */
const COMMANDS = {
  0x2003: { name: 'iaq_init', params: 0, us: 2_000, run: (c, _, at) => { c.iaqAt = at; c.baseline = { ...c.initialBaseline }; c.inceptive = false; } },
  0x2008: { name: 'measure_iaq', params: 0, us: 10_000, fields: ['eco2', 'tvoc'], run: (c) => { const v = c.iaq(); return [v.eco2, v.tvoc]; } },
  0x2015: { name: 'get_iaq_baseline', params: 0, us: 1_000, run: (c) => [c.baseline.eco2, c.baseline.tvoc] },
  0x201e: { name: 'set_iaq_baseline', params: 2, us: 1_000, run: (c, [tvoc, eco2]) => { c.baseline = { eco2, tvoc }; } },
  0x2061: { name: 'set_absolute_humidity', params: 1, us: 1_000, run: (c, [humidity]) => { c.humidity = humidity; } },
  0x2032: { name: 'measure_test', params: 0, us: 200_000, run: (c) => { c.iaqAt = null; return [SELF_TEST_PASSED]; } },
  0x202f: { name: 'get_feature_set', params: 0, us: 1_000, run: (c) => [c.featureSet] },
  0x2050: { name: 'measure_raw', params: 0, us: 20_000, fields: ['h2', 'ethanol'], run: (c) => [c.signals.h2, c.signals.ethanol] },
  0x20b3: { name: 'get_tvoc_inceptive_baseline', params: 0, us: 1_000, since: 0x22, run: (c) => [c.inceptiveBaseline] },
  0x2077: { name: 'set_tvoc_baseline', params: 1, us: 1_000, since: 0x22, run: (c, [tvoc]) => { c.baseline = { ...c.baseline, tvoc }; c.inceptive = true; } },
  0x3682: { name: 'get_serial_id', params: 0, us: 500, run: (c) => [Math.floor(c.serial / 2 ** 32), Math.floor(c.serial / 2 ** 16), c.serial].map((v) => v % 0x10000) },
};

/* CRC-8（表 13）：多项式 0x31，初值 0xFF，不反射，无终值异或；覆盖前面两个数据字节 */
const CRC8_31 = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let b = 0; b < 8; b++) c = c & 0x80 ? ((c << 1) ^ 0x31) & 0xff : (c << 1) & 0xff;
  CRC8_31[i] = c;
}
const crc8Word = (hi, lo) => CRC8_31[CRC8_31[0xff ^ hi] ^ lo];
const hint = (spec, text) => ({ ...spec, hint: text });

/* 可由 set 改的量：算法输出（表 2 输出范围）与原始信号；电路参数与 set 共用同一份规格 */
const SIGNALS = {
  eco2: hint(int(400, 60_000, 400), 'CO2eq ppm, integer 400..60000'),
  tvoc: hint(int(0, 60_000, 0), 'TVOC ppb, integer 0..60000'),
  h2: hint(int(0, 0xffff, 13_000), 'raw H2 signal, integer 0..65535'),
  ethanol: hint(int(0, 0xffff, 18_000), 'raw ethanol signal, integer 0..65535'),
};

export const sgp30 = {
  type: 'sgp30', needs: ['i2c'], pins: ['sda', 'scl'], actions: ['set'],
  observations: observe({number: 'eco2 tvoc h2 ethanol humidity humidityRaw featureSet measurements reads unmodeled crcErrors softResets', string: 'iaq serial busy pending', boolean: 'inceptive', object: 'reading baseline last'}, {eco2: 'ppm', tvoc: 'ppb', h2: 'counts', ethanol: 'counts', humidity: 'g/m³'}),
  setParams: inputs(SIGNALS, {
    eco2: ['ppm', 'Equivalent carbon dioxide concentration.'], tvoc: ['ppb', 'Total volatile organic compound concentration.'],
    h2: ['counts', 'Raw hydrogen channel signal.'], ethanol: ['counts', 'Raw ethanol channel signal.'],
  }),
  params: {
    ...SIGNALS,
    eco2Baseline: hint(int(0, 0xffff, 0), 'CO2eq baseline word after iaq_init, 0..65535'),
    tvocBaseline: hint(int(0, 0xffff, 0), 'TVOC baseline word after iaq_init, 0..65535'),
    inceptiveBaseline: hint(int(0, 0xffff, 0), 'TVOC inceptive baseline word, 0..65535'),
    featureSet: hint(int(0x20, 0x3f, 0x22), 'product version 0x20..0x3f (Table 9: only the low 5 bits vary; inceptive baseline from 0x22)'),
    serial: hint(int(0, 2 ** 48 - 1, 0x0000_01a2_b3c4), '48-bit serial ID 0..0xffffffffffff'),
  },
  create(io) {
    const { featureSet, serial, inceptiveBaseline } = io.params;
    const signals = Object.fromEntries(Object.keys(SIGNALS).map((k) => [k, io.params[k]]));
    const chip = {
      signals, featureSet, serial, inceptiveBaseline,
      initialBaseline: { eco2: io.params.eco2Baseline, tvoc: io.params.tvocBaseline },
      iaqAt: null, baseline: null, inceptive: false, humidity: 0,
      /* 未初始化与 15 s 初始化阶段（以 iaq_init 命令时刻为起点）都是固定值，之后是设定的算法输出 */
      phase: () => (chip.iaqAt === null ? 'off' : io.nowUs() - chip.iaqAt < INIT_PHASE_US ? 'init' : 'running'),
      iaq: () => (chip.phase() === 'running' ? { eco2: signals.eco2, tvoc: signals.tvoc } : INIT_OUTPUT),
    };
    /* rxActive / general：进行中的写事务（掉电或复位后为 false，余下字节 NACK）；outBuf / sent：进行中的读事务 */
    let jobName = null; let jobCancel = null; let jobEntry = null; let jobParams = null; let jobAt = 0;
    let ansName = null; let ansValues = null; let ansLen = 0;
    const ansBuf = new Uint8Array(9);
    const outBuf = new Uint8Array(9);
    let outLen = 0; let sent = 0;
    const rxBytes = new Uint8Array(8);
    let rxActive = false; let rxLen = 0; let rxDone = false; let rxEntry = null;
    let generalActive = false; let generalBytes = 0;
    let measurements = 0; let reads = 0; let unmodeled = 0; let crcErrors = 0; let softResets = 0; let last = null;
    const EMPTY_PARAMS = [];

    const supported = (code) => {
      const entry = COMMANDS[code];
      return entry && featureSet >= (entry.since ?? 0) ? entry : null;
    };
    const onJobDone = () => {
      const entry = jobEntry; const params = jobParams; const at = jobAt;
      jobName = null; jobCancel = null; jobEntry = null; jobParams = null;
      const words = entry.run(chip, params, at);
      if (!words) { ansName = null; ansValues = null; ansLen = 0; return; }
      let values = null;
      if (entry.fields) {
        values = {};
        for (let i = 0; i < entry.fields.length; i++) values[entry.fields[i]] = words[i];
        measurements++; last = values;
      }
      let p = 0;
      for (let i = 0; i < words.length; i++) {
        const w = words[i];
        const hi = (w >> 8) & 0xff; const lo = w & 0xff;
        ansBuf[p++] = hi; ansBuf[p++] = lo; ansBuf[p++] = crc8Word(hi, lo);
      }
      ansName = entry.name; ansValues = values; ansLen = p;
    };
    const onSoftResetDone = () => { jobName = null; jobCancel = null; };
    const start = (entry, params) => {
      ansName = null; ansValues = null; ansLen = 0;
      jobName = entry.name; jobEntry = entry; jobParams = params; jobAt = io.nowUs();
      jobCancel = io.after(entry.us, onJobDone);
    };
    /* 上电、断电、软复位：停掉进行中的命令并丢弃进行中的事务，回到睡眠模式，湿度补偿关闭，基线回初值 */
    const reset = () => {
      if (jobCancel) { jobCancel(); jobCancel = null; }
      jobName = null; jobEntry = null; jobParams = null;
      ansName = null; ansValues = null; ansLen = 0;
      rxActive = false; rxLen = 0; rxDone = false; rxEntry = null;
      generalActive = false; generalBytes = 0; outLen = 0; sent = 0;
      Object.assign(chip, { iaqAt: null, baseline: { ...chip.initialBaseline }, inceptive: false, humidity: 0 });
    };
    const softReset = () => {
      reset(); softResets++;
      jobName = 'soft_reset';
      jobCancel = io.after(SOFT_RESET_US, onSoftResetDone);
    };

    /* 写方向：前两字节是命令；带参数的命令每 3 字节（字 + CRC）校验一次，收齐即执行 */
    const receive = (byte) => {
      if (rxLen < rxBytes.length) rxBytes[rxLen] = byte;
      rxLen++;
      if (rxDone || rxLen < 2) return;
      if (rxLen === 2) {
        const code = (rxBytes[0] << 8) | rxBytes[1];
        rxEntry = supported(code);
        /* 表 10 没有的命令、所选 feature set 还没有的命令：模型不知道真片怎样反应，照常应答但不执行，计 unmodeled（HOST_CONTRACT §9.1） */
        if (!rxEntry) {
          rxDone = true; unmodeled++;
          io.emit('unmodeled', { reason: COMMANDS[code] ? `command needs feature set 0x${COMMANDS[code].since.toString(16)}` : 'command not in Table 10', command: code });
          return;
        }
      }
      const got = rxLen - 2;
      if (got > 0 && got % PARAM_BYTES === 0) {
        const hi = rxBytes[rxLen - 3]; const lo = rxBytes[rxLen - 2]; const crc = rxBytes[rxLen - 1];
        if (crc8Word(hi, lo) !== crc) {
          rxDone = true; crcErrors++;
          io.emit('crc-error', { command: rxEntry.name, word: got / PARAM_BYTES - 1 });
          return;
        }
      }
      if (got === rxEntry.params * PARAM_BYTES) {
        rxDone = true;
        let params = EMPTY_PARAMS;
        if (rxEntry.params > 0) {
          params = new Array(rxEntry.params);
          for (let i = 0; i < rxEntry.params; i++) params[i] = (rxBytes[2 + i * PARAM_BYTES] << 8) | rxBytes[3 + i * PARAM_BYTES];
        }
        start(rxEntry, params);
      }
    };

    io.i2c(ADDRESS, {
      /* 执行中所有地址头 NACK；读头有结果才应答 */
      accept: (write) => jobName === null && (write || ansName !== null),
      begin(write) {
        if (write) { rxActive = true; rxLen = 0; rxDone = false; rxEntry = null; return; }
        for (let i = 0; i < ansLen; i++) outBuf[i] = ansBuf[i];
        outLen = ansLen; sent = 0;
        if (ansValues) { reads++; io.emit('read', { command: ansName, ...ansValues, reads }); }
        ansName = null; ansValues = null; ansLen = 0;
      },
      write(byte) {
        if (jobName !== null || !rxActive) return false;
        receive(byte);
        return true;
      },
      read: () => (sent < outLen ? outBuf[sent++] : (sent++, 0xff)),
    });

    /* General Call（6.4 节）：只认 0x00 后的第一个字节 0x06；软复位清掉 general，之后的字节 NACK */
    io.i2c(GENERAL_CALL, {
      accept: (write) => write && jobName === null,
      begin() { generalActive = true; generalBytes = 0; },
      write(byte) {
        if (!generalActive || generalBytes++ > 0 || byte !== GENERAL_RESET) return false;
        softReset();
        return true;
      },
    });

    /* set 与参数同一规格：先全部校验再生效 */
    const checked = (key, raw) => {
      const spec = SIGNALS[key];
      const value = spec.parse(raw);
      if (!spec.check(value)) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (sgp30): set ${key} = ${JSON.stringify(raw)} is invalid (${spec.hint})`, { exit: EXIT.USAGE });
      return value;
    };

    reset();

    return {
      state: () => ({
        ...signals, iaq: chip.phase(), reading: { ...chip.iaq() },
        baseline: { ...chip.baseline }, inceptive: chip.inceptive,
        humidity: chip.humidity ? chip.humidity / 256 : null, humidityRaw: chip.humidity,
        featureSet, serial: `0x${serial.toString(16).padStart(12, '0')}`,
        busy: jobName, pending: ansName,
        measurements, reads, unmodeled, crcErrors, softResets, last,
      }),
      /* 断电取消进行中的命令与事务（余下写字节 NACK、读字节 0xFF）；上电即空闲（见文件头） */
      power: () => reset(),
      actions: {
        set: (a) => {
          const next = Object.fromEntries(Object.keys(SIGNALS).filter((k) => a[k] !== undefined).map((k) => [k, checked(k, a[k])]));
          Object.assign(signals, next);
        },
      },
    };
  },
};
