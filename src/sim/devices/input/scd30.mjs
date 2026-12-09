/**
 * [INPUT]: 依赖 ../define 的 flag、int、num、inputs、observe、publishes、publisher，core/errors 的 fail、EXIT。
 * [OUTPUT]: 对外提供 scd30（Sensirion SCD30 CO2、温湿度传感器模块，I2C）设备定义。
 * [POS]: sim/devices/input 的命令式 I2C 传感器；依据 Sensirion《Interface Description Sensirion SCD30 Sensor Module》Version 1.0（2020-05）
 *        与《Datasheet Sensirion SCD30 Sensor Module》Version 1.0（2020-05）实现：
 *        地址 0x61（1.1.1 节）；命令 16 位、MSB 先，可跟一个 16 位参数 + CRC（1.1.2 节）；收发的每个 16 位字后跟 CRC-8（多项式 0x31、初值 0xFF，1.1.3 节）。
 *        0x0010 + 气压（0 或 700–1400 mbar，0 = 不补偿）启动连续测量，运行中再发只更新气压、不打乱节拍；0x0104 停止（1.4.1、1.4.2 节）。
 *        连续测量状态、测量间隔 0x4600（2–1800 s，初值 2 s）、ASC 0x5306（1 开 0 关，默认关）、温度偏移 0x5403（1 字 = 0.01 °C）、海拔 0x5102（m）
 *        存在非易失存储，掉电与软复位都保留；掉电前在连续测量，上电后不用命令自己继续（1.4.1、1.4.3、1.4.6–1.4.8 节）。
 *        这些设置命令只发命令 = 读回当前值（读头取一个字 + CRC），带参数 = 写入。0x0202 数据就绪：有未读测量为 1，测量被读出后为 0（1.4.4 节）；
 *        数据手册第 3 节的 RDY 脚（可选 rdy）同一含义，就绪为高。0x0300 读测量：CO2（ppm）、温度（°C）、湿度（%RH）三个大端 IEEE 754 单精度浮点，
 *        每个拆成两个字各带 CRC，共 18 字节，可在任一字节后 NACK 中止（1.4.5 节、表 2、1.5 节）；未读的数据被新测量覆盖。
 *        FRC 0x5204（400–2000 ppm）永久改写校准曲线；读回值只在易失存储，上电与软复位后回 400（FRC 一节）。0xD100 固件版本（参数 firmware，默认手册示例 0x0342 = 3.66）。
 *        0xD304 软复位：回到上电状态，随时可收（1.4.10 节）。启动时间 < 2 s，取上限 2 s；手册规定此间以时钟延展拖住事务直到微控制器起来（1.1 节），
 *        仿真里延展不占时间，所以启动期间的事务照常应答、命令当刻生效，只是测量节拍从启动结束算起（与 sht3x 的延展取舍一致）。
 *        测量：连续模式在节拍原点之后每过一个间隔完成一次，取完成时刻的环境值，第一次在启动（或开始命令）后一个间隔；改间隔后下一次落在上一次（或原点）之后一个新间隔、最早当刻。
 *        读数：CO2 = max(0, co2 + FRC 偏移)，温度 = temperature − 偏移 / 100，湿度 = humidity。
 *        手册没给出的算法按取舍处理：FRC 按加性偏移建模（生效时刻的读数正好等于参考值），曲线形状不建模；温度偏移对湿度的换算手册未给，湿度不改；
 *        气压/海拔补偿与 ASC（需 7 天以上、算法未公开）只存取不改读数；气压未列为非易失，上电与软复位回 0。
 *        手册未定义的情形按确定规则处理：参数 CRC 错、越界参数、不收参数的命令多带参数，都丢弃并发 ignored 事件；接口说明里没有的命令丢弃，计 unmodeled 并发 unmodeled 事件；新命令取代未读的应答；
 *        没有应答可读时读头回 NACK；0x0300 在本次上电还没有测量时读头 NACK，之后总给出最近一次测量（就绪位只在读出时清零）；
 *        命令按字节到达即执行，不依赖 STOP，所以不校验读头前 3 ms 的间隔、100 kHz 上限与“不支持重复起始”。
 *        set 改 co2、温度、湿度，取值与参数同一规格（CO2 按 I2C 输出范围 0–40000 ppm，温湿度按 1.5 节表 4），非法值按用法错误失败。Modbus/UART、PWM 输出与 SEL 脚不建模。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { flag, int, num, inputs, observe, publishes, publisher } from '../define.mjs';

const ADDRESS = 0x61;
const BOOT_US = 2_000_000;
const FRC_DEFAULT_PPM = 400;

/* 命令码（1.4 节） */
const START = 0x0010; const STOP = 0x0104; const INTERVAL = 0x4600; const READY = 0x0202; const READ = 0x0300;
const ASC = 0x5306; const FRC = 0x5204; const TEMPERATURE_OFFSET = 0x5403; const ALTITUDE = 0x5102;
const FIRMWARE = 0xd100; const SOFT_RESET = 0xd304;

/* 读测量的应答在读头时才从测量缓冲取数 */
const MEASUREMENT = 'measurement';

/* 可由 set 改的环境量：电路参数与 set 共用同一份规格 */
const SCENE = { co2: { ...num(0, 40_000, 400), hint: 'ppm 0..40000' }, temperature: { ...num(-40, 125, 25), hint: '°C -40..125' }, humidity: { ...num(0, 100, 50), hint: '%RH 0..100' } };

/* 模拟开始时非易失存储里的设置（出厂：不测量、2 s、ASC 关、偏移与海拔 0） */
const NVM = {
  continuous: flag(false), interval: { ...int(2, 1800, 2), hint: 's 2..1800' }, asc: flag(false),
  temperatureOffset: { ...int(0, 0xffff, 0), hint: 'integer 0..65535, 0.01 °C per tick' }, altitude: { ...int(0, 0xffff, 0), hint: 'm above sea level 0..65535' },
};

/* status 事件带的输出：固件经命令设下的测量状态与读出次数，宿主据此公布可断言的输出 */
const OUTPUTS = publishes('status', {
  continuous: ['boolean', 'Continuous measurement runs (started by 0x0010, stopped by 0x0104; kept across power cycles).'],
  intervalS: ['number', 'Measurement interval set by 0x4600 (2..1800 s).', 's'],
  asc: ['boolean', 'Automatic self-calibration is on (0x5306).'],
  altitudeM: ['number', 'Altitude compensation set by 0x5102.', 'm'],
  pressureMbar: ['number', 'Ambient pressure compensation given with the start command (0 = none).', 'mbar'],
  temperatureOffset: ['number', 'Temperature offset set by 0x5403.', '0.01 °C'],
  dataReady: ['boolean', 'An unread measurement waits (0x0202 answers 1, RDY high).'],
  reads: ['number', 'Measurements the firmware read out with 0x0300.'],
});

const firmwareWord = { ...int(0, 0xffff, 0x0342), parse: (v) => (typeof v === 'string' ? parseInt(v, 16) : Number(v)), hint: '16-bit word major << 8 | minor, e.g. "0x0342" = 3.66' };

/* CRC-8（1.1.3 节）：多项式 0x31，初值 0xFF，不反射，无终值异或 */
const CRC8_31 = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let b = 0; b < 8; b++) c = c & 0x80 ? ((c << 1) ^ 0x31) & 0xff : (c << 1) & 0xff;
  CRC8_31[i] = c;
}
const crc8Word = (hi, lo) => CRC8_31[CRC8_31[0xff ^ hi] ^ lo];

const word = (value) => {
  const hi = (value >> 8) & 0xff; const lo = value & 0xff;
  return [hi, lo, crc8Word(hi, lo)];
};
const hex = (code) => `0x${code.toString(16).padStart(4, '0')}`;

/* 大端单精度浮点拆成高、低两个字，各带 CRC（表 2） */
const FLOAT_BUF = new Uint8Array(4);
const FLOAT_VIEW = new DataView(FLOAT_BUF.buffer);
function writeFloat(out, offset, value) {
  FLOAT_VIEW.setFloat32(0, value);
  const b0 = FLOAT_BUF[0]; const b1 = FLOAT_BUF[1];
  const b2 = FLOAT_BUF[2]; const b3 = FLOAT_BUF[3];
  out[offset] = b0; out[offset + 1] = b1; out[offset + 2] = crc8Word(b0, b1);
  out[offset + 3] = b2; out[offset + 4] = b3; out[offset + 5] = crc8Word(b2, b3);
}

export const scd30 = {
  type: 'scd30', needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: ['rdy'], actions: ['set'],
  observations: [...observe({number: 'co2 temperature humidity frcPpm calibrationPpm measurements ignored unmodeled reading.co2 reading.temperature reading.humidity', boolean: 'booting', object: 'reading'}, {co2: 'ppm', temperature: '°C', humidity: '%RH', frcPpm: 'ppm', calibrationPpm: 'ppm', 'reading.co2': 'ppm', 'reading.temperature': '°C', 'reading.humidity': '%RH'}), ...OUTPUTS],
  params: { ...SCENE, ...NVM, firmware: firmwareWord },
  setParams: inputs(SCENE, { co2: ['ppm', 'Ambient carbon dioxide concentration.'], temperature: ['°C', 'Ambient air temperature.'], humidity: ['%RH', 'Ambient relative humidity.'] }),
  create(io) {
    const scene = { co2: io.params.co2, temperature: io.params.temperature, humidity: io.params.humidity };
    /* calibration：FRC 留下的 CO2 偏移（ppm），属于校准曲线，掉电保留 */
    const nvm = { ...Object.fromEntries(Object.keys(NVM).map((k) => [k, io.params[k]])), calibration: 0 };
    let readyAt = 0; let timer = null; let lastAt = 0;
    let pressure = 0; let frc = FRC_DEFAULT_PPM; let buffer = null; let ready = false;
    let frame = []; let op = null; let answer = null; let out = []; let sent = 0;
    let measurements = 0; let reads = 0; let ignored = 0; let unmodeled = 0;

    const hasRdy = io.has('rdy');
    const showReady = () => { if (hasRdy) io.drive('rdy', ready ? 1 : 0); };
    const ignore = (code, reason) => { ignored++; io.emit('ignored', { command: hex(code), reason }); };
    const cancel = () => { timer?.(); timer = null; };

    /* 一次测量：取完成时刻的环境值，按单精度存入缓冲并置就绪 */
    const measure = () => {
      lastAt = io.nowUs(); measurements++;
      buffer = {
        co2: Math.fround(Math.max(0, scene.co2 + nvm.calibration)),
        temperature: Math.fround(scene.temperature - nvm.temperatureOffset / 100),
        humidity: Math.fround(scene.humidity),
      };
      ready = true; showReady(); io.mark();
      schedule();
    };
    const schedule = () => { cancel(); timer = io.after(Math.max(0, lastAt + nvm.interval * 1e6 - io.nowUs()), measure); };
    /* 节拍原点：启动期间收到的开始命令被延展拖到启动结束才生效 */
    const anchor = () => { lastAt = Math.max(io.nowUs(), readyAt); schedule(); };
    const start = (mbar) => { pressure = mbar; nvm.continuous = true; if (!timer) anchor(); };
    const stop = () => { nvm.continuous = false; cancel(); };
    /* 上电与软复位：易失状态回初值，非易失设置保留，掉电前在测量就接着测 */
    const boot = () => {
      cancel();
      pressure = 0; frc = FRC_DEFAULT_PPM; buffer = null; ready = false; answer = null;
      readyAt = io.nowUs() + BOOT_US;
      showReady(); io.mark();
      if (nvm.continuous) anchor();
    };

    /* get：只发命令时准备的应答字；run：命令到齐即执行；set：带参数时校验范围后写入 */
    const OPS = {
      [START]: { ok: (v) => v === 0 || (v >= 700 && v <= 1400), set: start },
      [STOP]: { run: stop },
      [INTERVAL]: { get: () => nvm.interval, ok: (v) => v >= 2 && v <= 1800, set: (v) => { nvm.interval = v; if (timer) schedule(); } },
      [READY]: { get: () => (ready ? 1 : 0) },
      [READ]: { run: () => { answer = buffer ? MEASUREMENT : null; } },
      [ASC]: { get: () => (nvm.asc ? 1 : 0), ok: (v) => v === 0 || v === 1, set: (v) => { nvm.asc = v === 1; } },
      [FRC]: { get: () => frc, ok: (v) => v >= 400 && v <= 2000, set: (v) => { frc = v; nvm.calibration = v - scene.co2; } },
      [TEMPERATURE_OFFSET]: { get: () => nvm.temperatureOffset, ok: () => true, set: (v) => { nvm.temperatureOffset = v; } },
      [ALTITUDE]: { get: () => nvm.altitude, ok: () => true, set: (v) => { nvm.altitude = v; } },
      [FIRMWARE]: { get: () => io.params.firmware },
      [SOFT_RESET]: { run: boot },
    };
    const code = () => (frame[0] << 8) | frame[1];

    /* 命令两字节到齐：取代未读应答，准备读回值或直接执行 */
    const command = () => {
      answer = null; op = OPS[code()] ?? null;
      /* 接口说明里没有的命令：模型不知道真片怎样反应，丢弃并计 unmodeled（HOST_CONTRACT §9.1） */
      if (!op) { unmodeled++; io.emit('unmodeled', { reason: 'command not in the interface description', command: hex(code()) }); return; }
      if (op.get) answer = word(op.get());
      op.run?.(); io.mark();
    };
    /* 参数字 + CRC 到齐（参数第一个字节到达时已撤掉应答：带参数的帧从不留下可读应答） */
    const argument = () => {
      if (!op) return;
      if (!op.set) { ignore(code(), 'command takes no argument'); return; }
      const [, , msb, lsb, crc] = frame;
      if (crc8Word(msb, lsb) !== crc) { ignore(code(), 'argument CRC mismatch'); return; }
      const value = (msb << 8) | lsb;
      if (!op.ok(value)) { ignore(code(), `argument ${value} out of range`); return; }
      op.set(value); io.mark();
    };
    const readout = () => {
      ready = false; showReady(); reads++; io.mark();
      io.emit('read', { ...buffer, reads });
      const bytes = new Uint8Array(18);
      writeFloat(bytes, 0, buffer.co2);
      writeFloat(bytes, 6, buffer.temperature);
      writeFloat(bytes, 12, buffer.humidity);
      return bytes;
    };

    io.i2c(ADDRESS, {
      accept: (write) => write || answer !== null,
      begin(write) {
        if (write) { frame.length = 0; op = null; return; }
        out = answer === MEASUREMENT ? readout() : answer; sent = 0; answer = null;
      },
      write(byte) {
        frame.push(byte);
        if (frame.length === 2) command();
        else if (frame.length === 3) answer = null;
        else if (frame.length === 5) argument();
        else if (frame.length === 6 && op?.set) ignore(code(), 'more than one argument word');
        return true;
      },
      read: () => out[sent++] ?? 0xff,
      /* STOP 时补报没到齐的参数；命令本身不等 STOP */
      end() {
        if (!op) return;
        if (frame.length === 2 && op.set && !op.get) ignore(code(), 'argument missing');
        else if (frame.length === 3 || frame.length === 4) ignore(code(), 'argument incomplete');
      },
    });
    boot();

    const state = () => ({
      co2: scene.co2, temperature: scene.temperature, humidity: scene.humidity,
      continuous: nvm.continuous, intervalS: nvm.interval, pressureMbar: pressure, altitudeM: nvm.altitude,
      temperatureOffset: nvm.temperatureOffset, asc: nvm.asc, frcPpm: frc, calibrationPpm: nvm.calibration,
      booting: io.nowUs() < readyAt, dataReady: ready, measurements, reads, ignored, unmodeled, reading: buffer,
    });
    const pubState = () => ({
      continuous: nvm.continuous, intervalS: nvm.interval, asc: nvm.asc, altitudeM: nvm.altitude,
      pressureMbar: pressure, temperatureOffset: nvm.temperatureOffset, dataReady: ready, reads,
    });
    return {
      state,
      publish: publisher(OUTPUTS, pubState),
      /* 断电：定时器与易失状态清掉，非易失设置留在 nvm，上电由 boot 接着来 */
      power: (on) => {
        if (on) { boot(); return; }
        cancel(); answer = null; ready = false; buffer = null;
      },
      actions: {
        /* 先全部校验再生效：非法值按用法错误失败，不进时间线 */
        set: (a) => {
          const next = {};
          for (const [key, spec] of Object.entries(SCENE)) {
            if (a[key] === undefined) continue;
            const value = spec.parse(a[key]);
            if (!spec.check(value)) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (scd30): set ${key} = ${JSON.stringify(a[key])} is invalid (${spec.hint})`, { exit: EXIT.USAGE });
            next[key] = value;
          }
          Object.assign(scene, next);
        },
      },
    };
  },
};
