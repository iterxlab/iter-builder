/**
 * [INPUT]: 依赖 ../define 的 address、flag、num、oneOf，core/errors 的 fail、EXIT。
 * [OUTPUT]: 对外提供 aht（ASAIR AHT10/AHT20（含 AHT21）/AHT25/AHT30 与 Aosong DHT20 I2C 温湿度传感器）设备定义；chipsBy 按 model 参数列出各型号。
 * [POS]: sim/devices/input 的命令式 I2C 传感器；依据 ASAIR 公开数据手册实现：AHT10 Technical Manual（2018，英文）、AHT20 Product manuals V1.1（2020-04）
 *        与 AHT20 说明书（2024-07）、AHT25 产品规格书 V1.0（2021-05）、AHT30 说明书（2024-06）、DHT20 Data Sheet V1.0（2021-05）、DHT30 Datasheet（2024）。地址 0x38，没有寄存器指针：写事务是命令，读事务总是从状态字开始，
 *        依次是状态、20 位湿度、20 位温度（共 6 字节），AHT20/25/30 第 7 字节是 CRC8（初值 0xFF，多项式 x^8+x^5+x^4+1，覆盖前 6 字节）。
 *        0xAC 0x33 0x00 触发测量，忙位 Bit7 在转换期间为 1，转换中读到的是上一次的数据（AHT30 手册注）；Bit3 为校准使能。
 *        RH = SRH / 2^20 × 100%，T = ST / 2^20 × 200 − 50 ℃；编码超出 20 位钳在 0 / 0xFFFFF。
 *        型号差异全是数据：上电到空闲的时间、转换时间、有没有 CRC、状态字里固定为 1 的位、各自手册列出的命令（初始化 0xE1 / 0xBE、软复位 0xBA）。
 *        手册没写的行为按最保守的方式建模并在此声明：启动、复位、初始化、转换期间状态字报忙，命令被忽略（转换和初始化期间只认软复位）；
 *        命令在最后一个参数字节到达时执行（转换计时从此刻起）；参数不符或没收齐就 STOP / 重复 START（args）、忙（busy）照常 ACK 但不执行，
 *        定长命令收齐后同一事务里多出的字节不影响已执行的命令（extra）；这些情况在写事务结束时记一次 ignored（计数加一，事件带整笔写入字节与原因）；
 *        本型号手册没列的命令字照常 ACK 但不执行，在写事务结束时计一次 unmodeled 并发 unmodeled 事件（带整笔写入字节）；
 *        未校准时测量照样给出物理量（不模拟未校准的原始 ADC 输出）；软复位回到上电默认状态；
 *        首次测量前数据字节为 0；AHT10 手册没给初始化等待时间，按立即生效；AHT25 表 8 列出初始化 0xE1 与软复位 0xBA 但没给时长，
 *        初始化取其 §5.4 第 2 步的 10 ms，软复位取同族 AHT10/AHT20 手册的 20 ms。手册只写了地址 0x38，address 参数留给 ADR 接高等改址场景。
 *        set 改温湿度，取值与参数同一规格（温度 −50..150 ℃、湿度 0..100 %RH，即公式的编码范围），非法值按用法错误失败；新值在下一次转换结束时锁存。
 *        掉电时地址不应答，state().status 为 null。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { address, chipsByParam, flag, num, oneOf, inputs, observe } from '../define.mjs';

const FULL = 2 ** 20;
const MAX_CODE = FULL - 1;
const BUSY = 0x80;
const CAL = 0x08;
const DATA_BYTES = 6;

/* 各型号手册的命令表；args 为 null 表示手册只给了命令字，后续字节不校验 */
const trigger = (us) => ({ op: 'measure', args: [0x33, 0x00], us });
const init = (args, us) => ({ op: 'init', args, us });
const SOFT_RESET = { op: 'reset', args: [], us: 20_000 };
const MODELS = {
  aht10: { startUs: 20_000, crc: false, flags: 0x00, commands: { 0xac: trigger(75_000), 0xe1: init(null, 0), 0xba: SOFT_RESET } },
  /* 命令表取 V1.1（2024-07 版只写触发测量）；2024-07 版上电等 5 ms、Bit4 = OTP CRC_flag，V1.1 写 20 ms 内就绪、Bit4 保留，取两版都成立的值 */
  aht20: { startUs: 5_000, crc: true, flags: 0x10, commands: { 0xac: trigger(80_000), 0xbe: init([0x08, 0x00], 10_000), 0xba: SOFT_RESET } },
  /* AHT25 手册要求上电后状态字 & 0x18 == 0x18，Bit4 在正常器件上为 1；表 8 的 0xE1 只给命令字；写 0x1B/0x1C/0x1E 的初始化例程未公开，不建模 */
  aht25: { startUs: 100_000, crc: true, flags: 0x10, commands: { 0xac: trigger(80_000), 0xe1: init(null, 10_000), 0xba: SOFT_RESET } },
  /* AHT30 状态字 Bit4 = OTP CRC 自检通过；手册只列出触发测量 */
  aht30: { startUs: 5_000, crc: true, flags: 0x10, commands: { 0xac: trigger(80_000) } },
  /* DHT20 V1.0：7.1 节上电不到 100 ms 进入空闲（取上限 100 ms）；7.3 节表 9 Bit4 保留，7.4 节第 1 步要求状态 & 0x18 == 0x18（正常器件 Bit4 = 1）；
   * 7.4 节只列出触发测量 0xAC 0x33 0x00（等 80 ms）与第 7 字节 CRC8（初值 0xFF，1+X4+X5+X8）；没有软复位与初始化命令（写 0x1B/0x1C/0x1E 的例程未公开，不建模）；
   * 8.1/8.2 节换算与 AHT20 相同：RH = SRH/2^20 × 100%，T = ST/2^20 × 200 − 50 */
  dht20: { startUs: 100_000, crc: true, flags: 0x10, commands: { 0xac: trigger(80_000) } },
};
/* DHT30 Datasheet（ASAIR，2024；PDF 20250417）第 5 章与 AHT30 说明书逐项相同：上电等 5 ms、只列 0x70 0xAC 0x33 0x00 触发并等 80 ms、
 * 0x71 读状态 + SRH[19:0] + ST[19:0] + CRC8（初值 0xFF、0x31）、表 9 状态位（Bit4 = OTP CRC_flag）、同一换算 —— 作为 aht30 型号的芯片名 */
/* AHT21 与 AHT20 同一命令集（状态 0x71、初始化 0xBE、触发 0xAC 0x33 0x00、地址 0x38，Aosong AHT21 数据手册第 5 节）——作为 aht20 型号的芯片名；
 * AHT21B 是元件库里同一颗芯片的写法（桌面 b8d47c1eb 起的既有对照，B 后缀的手册出处待补），芯片表移到这里后桌面从 chipsBy 派生 */
const CHIPS = { aht10: ['AHT10'], aht20: ['AHT20', 'AHT21', 'AHT21B'], aht25: ['AHT25'], aht30: ['AHT30', 'DHT30'], dht20: ['DHT20'] };

/* 可由 set 改的物理量：电路参数与 set 共用同一份规格（范围即公式的编码范围） */
const SCENE = { temperature: num(-50, 150, 25), humidity: num(0, 100, 50) };

const CRC8_31 = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let b = 0; b < 8; b++) c = c & 0x80 ? ((c << 1) ^ 0x31) & 0xff : (c << 1) & 0xff;
  CRC8_31[i] = c;
}
function crc8(bytes, len = bytes.length) {
  let crc = 0xff;
  for (let i = 0; i < len; i++) crc = CRC8_31[crc ^ bytes[i]];
  return crc;
}

const toCode = (fraction) => Math.min(MAX_CODE, Math.max(0, Math.round(fraction * FULL)));
function sameArgsFrom(want, got) {
  if (want === null) return true;
  if (want.length !== got.length - 1) return false;
  for (let i = 0; i < want.length; i++) if (want[i] !== got[i + 1]) return false;
  return true;
}

export const aht = {
  type: 'aht', ...chipsByParam('model', Object.fromEntries(Object.entries(CHIPS).map(([model, chips]) => [model, { chips }]))), needs: ['i2c'], pins: ['sda', 'scl'], actions: ['set'],
  observations: observe({string: 'model phase', boolean: 'calibrated', number: 'temperature humidity status rawHumidity rawTemperature measurements reads ignored unmodeled measured.humidity measured.temperature', object: 'measured'}, {temperature: '°C', humidity: '%RH', 'measured.temperature': '°C', 'measured.humidity': '%RH'}),
  params: { model: oneOf(Object.keys(MODELS), 'aht20'), address: address(0x38), ...SCENE, calibrated: flag(true) },
  setParams: inputs(SCENE, { temperature: ['°C', 'Ambient air temperature.'], humidity: ['%RH', 'Ambient relative humidity.'] }),
  create(io) {
    const chip = MODELS[io.params.model];
    const hasCrc = chip.crc;
    const frameLen = hasCrc ? DATA_BYTES + 1 : DATA_BYTES;
    const scene = { temperature: io.params.temperature, humidity: io.params.humidity };
    let phase = 'reset'; let calibrated = io.params.calibrated; let pending = null;
    let rawHumidity = 0; let rawTemperature = 0; let measurements = 0; let reads = 0; let ignored = 0; let unmodeled = 0;
    /* 当前写事务：written 收到的字节，command 首字节查到的命令，taken 命令用掉的字节数（0 = 参数还没收齐，Infinity = 后续字节不校验），
       verdict 参数收齐时拒绝执行的原因 */
    const written = []; let command = null; let taken = 0; let verdict = null;
    /* 预分配 7 字节读帧与 5 字节缓存数据：1 字节忙轮询零分配、免算 CRC，读事务开头锁存快照 */
    const frame = new Uint8Array(DATA_BYTES + 1);
    let d0 = 0; let d1 = 0; let d2 = 0; let d3 = 0; let d4 = 0;
    let index = 0; let crcReady = false;
    let snapStatus = 0; let snapRawH = 0; let snapRawT = 0;

    const status = () => (phase === 'idle' ? 0 : BUSY) | (calibrated ? CAL : 0) | chip.flags;
    const busyFor = (us, next, done) => {
      pending?.(); phase = next;
      pending = io.after(us, () => { pending = null; phase = 'idle'; done?.(); });
    };
    const syncData = () => {
      d0 = (rawHumidity >> 12) & 0xff;
      d1 = (rawHumidity >> 4) & 0xff;
      d2 = ((rawHumidity & 0xf) << 4) | ((rawTemperature >> 16) & 0xf);
      d3 = (rawTemperature >> 8) & 0xff;
      d4 = rawTemperature & 0xff;
    };
    const restart = (us) => {
      calibrated = io.params.calibrated; rawHumidity = 0; rawTemperature = 0;
      d0 = 0; d1 = 0; d2 = 0; d3 = 0; d4 = 0;
      busyFor(us, 'reset');
    };
    const latch = () => {
      const { temperature, humidity } = scene;
      rawHumidity = toCode(humidity / 100);
      rawTemperature = toCode((temperature + 50) / 200);
      syncData();
      measurements++;
      io.emit('measure', { temperature, humidity, rawHumidity, rawTemperature, measurements });
    };
    const markCalibrated = () => { calibrated = true; };
    const reject = (reason) => { ignored++; io.emit('ignored', { bytes: [...written], reason }); };

    const clearWrite = () => { written.length = 0; command = null; taken = 0; verdict = null; };

    /* 写事务：首字节是命令字，参数收齐那一刻决定执行或拒绝（参数不符、忙）；读事务：开头那一刻的状态与数据快照 */
    const onWrite = (byte) => {
      written.push(byte);
      if (written.length === 1) command = chip.commands[byte] ?? null;
      if (!command || taken || (command.args !== null && written.length !== 1 + command.args.length)) return true;
      taken = command.args === null ? Infinity : written.length;
      if (!sameArgsFrom(command.args, written)) verdict = 'args';
      else if (!(phase === 'idle' || ((phase === 'measure' || phase === 'init') && command.op === 'reset'))) verdict = 'busy';
      else if (command.op === 'measure') busyFor(command.us, 'measure', latch);
      else if (command.op === 'init') { if (command.us) busyFor(command.us, 'init', markCalibrated); else calibrated = true; }
      else restart(command.us);
      return true;
    };
    /* 写事务结束（STOP，或重复 START 开始下一笔）：没执行的写事务在这里记一次，事件带整笔字节；只有地址的空写不算命令 */
    const unexecuted = () => {
      if (!command) return 'unknown';
      if (!taken) return 'args';
      return verdict ?? (written.length > taken ? 'extra' : null);
    };
    const settle = () => {
      if (!written.length) return;
      const reason = unexecuted();
      /* 本型号手册没列的命令字：模型不知道真片怎样反应，不执行，计 unmodeled（HOST_CONTRACT §9.1）；其余没执行的写事务计 ignored */
      if (reason === 'unknown') { unmodeled++; io.emit('unmodeled', { reason: 'command not in the datasheet', bytes: [...written] }); } else if (reason) reject(reason);
      clearWrite();
    };
    io.i2c(io.params.address, {
      begin(write) {
        if (written.length) settle();
        if (write) return;
        snapStatus = status();
        snapRawH = rawHumidity;
        snapRawT = rawTemperature;
        frame[0] = snapStatus;
        frame[1] = d0; frame[2] = d1; frame[3] = d2; frame[4] = d3; frame[5] = d4;
        crcReady = false;
        index = 0;
      },
      write: onWrite,
      read() {
        const i = index++;
        if (i >= frameLen) return 0xff;
        if (i === DATA_BYTES) {
          if (!crcReady) { frame[DATA_BYTES] = crc8(frame, DATA_BYTES); crcReady = true; }
          return frame[DATA_BYTES];
        }
        const byte = frame[i];
        if (index === DATA_BYTES) { reads++; io.emit('read', { status: snapStatus, rawHumidity: snapRawH, rawTemperature: snapRawT, reads }); }
        return byte;
      },
      end: settle,
    });
    restart(chip.startUs);

    /* set 与参数同一规格：先全部校验再生效，NaN 与越界值进不了时间线 */
    const checked = (key, raw) => {
      const spec = SCENE[key];
      const value = spec.parse(raw);
      if (!spec.check(value)) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (aht): set ${key} = ${JSON.stringify(raw)} is invalid (${spec.hint})`, { exit: EXIT.USAGE });
      return value;
    };

    return {
      state: () => ({
        model: io.params.model, temperature: scene.temperature, humidity: scene.humidity, phase,
        status: phase === 'off' ? null : status(), calibrated,
        rawHumidity, rawTemperature,
        measured: { humidity: (rawHumidity / FULL) * 100, temperature: (rawTemperature / FULL) * 200 - 50 },
        measurements, reads, ignored, unmodeled,
      }),
      power: (on) => {
        clearWrite();
        if (on) restart(chip.startUs); else { pending?.(); pending = null; phase = 'off'; }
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
