/**
 * [INPUT]: 依赖 ../reply 的 replyPort，../define 的 int、num、inputs、observe、observeInputs、publishes、publisher，core/errors 的 fail、EXIT。
 * [OUTPUT]: 对外提供 pms5003、pms7003、pms3003、pms5003st（Plantower 激光颗粒物传感器，UART）设备定义。
 * [POS]: sim/devices/input 的串口传感器；两种型号共用一个模型，模型里没有型号分支。依据 Plantower《PMS5003 series data manual》V2.3（2016-06-01）、
 *        《PMS5003 Datasheet》PTQ3004-2015 V1.0（2019-07-31）、《PMS7003 series data manual》V2.5（2016-06-01）与 PMS7003 数据手册 V2.2（2016-04-07，中文）实现。
 *        四份手册的命令集（0xE1/0xE2/0xE4、7 字节命令）与 32 字节帧格式一致；英文版 V2.3 与 V2.5 的附录 I 主动帧、附录 II 被动协议、SET/RESET 语义与时间参数逐字相同，
 *        连接器针号不同（PMS5003：PIN3 SET、PIN4 RX、PIN5 TX、PIN6 RESET；PMS7003：PIN5 RESET、PIN7 RX、PIN9 TX、PIN10 SET），接线按名字表达。
 *        两型号的手册另有两处不同，模型对两种型号统一处理：（1）0xE1/0xE4 的 8 字节应答只见于 PMS5003 的 PTQ3004 附录 B 第 3 节；PMS5003 V2.3、
 *        PMS7003 V2.5 与 V2.2 的应答一节只定义 0xE2 的 32 字节，没有任何 PMS7003 手册给出 0xE1/0xE4 应答，pms7003 沿用 PTQ3004 的应答属类推。
 *        （2）PMS7003 V2.2 的主动节拍写法与 V2.3/V2.5 不同（见下），两种型号都用 V2.3/V2.5 的稳定模式间隔 2.3 s 作默认值。
 *        串口 9600 bps、无校验、1 位停止位。主动帧 32 字节：0x42 0x4D、帧长 2×13+2 = 28、数据 1–3 为 CF=1 标准颗粒物 PM1.0/PM2.5/PM10（µg/m³）、
 *        数据 4–6 为大气环境下 PM1.0/PM2.5/PM10、数据 7–12 为 0.1 L 空气中直径大于 0.3/0.5/1.0/2.5/5.0/10 µm 的颗粒数、
 *        数据 13 高字节版本号、低字节错误码（PTQ3004 与 PMS7003 V2.2；V2.3/V2.5 英文版记作保留），全部 16 位大端；校验 = 前 30 字节之和的低 16 位。
 *        参数默认值即 PTQ3004 附录 A 的校验例帧（PM2.5 CF=1 为 159 µg/m³，版本 0x98，校验 0x0613）。
 *        上电默认主动模式。手册写主动模式分稳定模式（实际间隔 2.3 s；PMS7003 V2.2 写作每 200–800 ms 一帧、每三帧同值、实际更新约 2 s）
 *        与快速模式（200–800 ms，浓度越高越短），但没有量化何为“变化小/大”
 *        和间隔与浓度的关系，所以不建模自动切换：主动模式按 intervalMs 固定节拍发帧（默认 2.3 s；快速模式的间隔由参数选），每帧都带发送时刻的设定值，
 *        帧排在以进入发送状态时刻为原点的绝对网格上，第一帧在一个间隔之后。
 *        主机命令 7 字节：0x42 0x4D CMD DATAH DATAL LRCH LRCL，校验为前 5 字节之和；0xE1 DATAL 00 被动 / 01 主动，0xE2 被动读，0xE4 DATAL 00 睡眠 / 01 唤醒，DATAH 不看。
 *        0xE2 回一帧主动帧格式的 32 字节；0xE1、0xE4 按 PTQ3004 附录 B 回 8 字节 0x42 0x4D 0x00 0x04 CMD DATA LRCH LRCL，DATA 即本条命令设定的值（pms7003 同样，见上（1））。
 *        手册未定义的情形按确定规则处理：0xE2 只在被动模式且醒着时应答（命令表写明“被动模式读”）；校验不符、DATAL 不是 00/01 的模式/睡眠命令
 *        与主动模式或睡眠中的 0xE2 都不执行、不应答，记入 ignored；命令表里没有的命令字不执行、不应答，计 unmodeled 并发 unmodeled 事件；应答时刻按 ../reply 的共用规则（手册没给应答延迟：端口安静一个字符时间后开始，HOST_CONTRACT §12.1）。
 *        SET（内部上拉，悬空或高为工作，低为睡眠）与睡眠命令：SET 为低时始终睡眠，期间的唤醒命令照常应答但不唤醒；SET 为高时按睡眠/唤醒命令；
 *        SET 上升沿还会清除此前的睡眠命令，传感器醒来。
 *        睡眠停发主动帧、不答被动读，但照收并应答模式与睡眠命令，主动/被动模式在睡眠中保持。手册说唤醒后风机需 30 s 才出稳定数据，模型不模拟风机，醒来照常发设定值。
 *        RESET（内部上拉，低电平复位）为低时芯片停住：不收命令、不发数据，发到一半的帧作废；释放后与上电相同（主动模式、睡眠命令清除）。上电时 RESET 仍为低则从复位开始。
 *        set 改 12 个数据量与错误码，取值与参数同一规格（0..65535 整数，错误码 0..255），非法值按用法错误失败，全部校验通过才生效。
 *        数据逐字节按 8N1 字节时间送出，掉电或复位时未发完的字节作废，不会在断电后继续出现在线上。
 *        型号差异是数据（MODELS：帧里的数据字、命令是否可用、覆盖的芯片）：
 *        - pms5003 另覆盖 PMS1003（V2.5）与 PMS6003（V2.5），pms7003 另覆盖 PMSA003（V2.6）：四份手册与 PMS5003/PMS7003 同为 32 字节帧、帧长 28、同一命令集；
 *          PMS1003/PMS6003 手册把数据 13 记作保留，PMSA003 记作版本号/错误码，与本模型的 version/error 参数同位。
 *        - pms3003（《PMS3003 series data manual》V2.3）：帧长 20、共 24 字节，数据 1–6 与 PMS5003 相同，数据 7–9 保留（发 0）。手册自相矛盾：正文写 24 字节、列 9 个数据，
 *          另一处又写“2×13+2”、被动模式附录写 0xE2 回 32 字节，且没有给出 PMS3003 的命令应答；所以模型只建主动上传，0xE1/0xE2/0xE4 一律不执行、不应答，计 unmodeled。
 *        - pms5003st（《PMS5003ST series data manual》V2.6）：帧长 36、共 40 字节，数据 1–12 同 PMS5003，数据 13 甲醛（原始值 = µg/m³，÷1000 为 mg/m³）、
 *          数据 14 温度（有符号，÷10 为 °C）、数据 15 湿度（÷10 为 %）、数据 16 保留、数据 17 高字节版本号低字节错误码；0xE2 回 40 字节帧。
 *        - PMS5003T 的手册没有拿到（只有第三方库的字段解释），PMSA003I 只有 I2C 接口，均不收。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { int, num, inputs, observe, observeInputs, publishes, publisher } from '../define.mjs';
import { replyPort } from '../reply.mjs';

const BAUD = 9600;
/* 8N1：起始位 + 8 个数据位 + 停止位 */
const BYTE_US = (10 * 1e6) / BAUD;
const START = [0x42, 0x4d];
/* 附录 I/A 数据 1–12 的顺序：CF=1 标准颗粒物、大气环境、0.1 L 颗粒数 */
const FIELDS = ['pm1_0', 'pm2_5', 'pm10', 'atm1_0', 'atm2_5', 'atm10', 'n0_3', 'n0_5', 'n1_0', 'n2_5', 'n5_0', 'n10'];
const ACK_LENGTH = 4;
const CMD = { MODE: 0xe1, READ: 0xe2, SLEEP: 0xe4 };
const COMMAND_BYTES = 7;
/* PTQ3004 附录 A 的校验例帧：42 4d 00 1c 00 67 00 9f 00 ae 00 44 00 69 00 74 43 b6 14 38 04 3a 00 5a 00 1a 00 04 98 00 06 13 */
const EXAMPLE = { pm1_0: 103, pm2_5: 159, pm10: 174, atm1_0: 68, atm2_5: 105, atm10: 116, n0_3: 17334, n0_5: 5176, n1_0: 1082, n2_5: 90, n5_0: 26, n10: 4, version: 0x98, error: 0x00 };
/* 型号数据：words 是帧里数据字的来源（字段名，'reserved' 为 0，'versionError' 为 version 高字节 error 低字节），commands 为 false 时命令一律 unmodeled */
const PM6 = FIELDS.slice(0, 6);
const MODELS = {
  pms5003: { chips: ['PMS5003', 'PMS1003', 'PMS6003'], words: [...FIELDS, 'versionError'], extra: [], commands: true },
  pms7003: { chips: ['PMS7003', 'PMSA003'], words: [...FIELDS, 'versionError'], extra: [], commands: true },
  pms3003: { chips: ['PMS3003'], words: [...PM6, 'reserved', 'reserved', 'reserved'], extra: [], commands: false },
  pms5003st: { chips: ['PMS5003ST'], words: [...FIELDS, 'hcho', 'temperature', 'humidity', 'reserved', 'versionError'], extra: ['hcho', 'temperature', 'humidity'], commands: true },
};
/* PMS5003ST 的附加量：甲醛 µg/m³（原始值）、温度 °C（帧里有符号 ×10）、湿度 %（×10） */
const EXTRA = {
  hcho: { spec: int(0, 0xffff, 0), unit: 'µg/m³', meaning: 'Formaldehyde concentration (data 13; mg/m³ × 1000).', word: (v) => v },
  temperature: { spec: num(-3276.8, 3276.7, 25), unit: '°C', meaning: 'Temperature (data 14, signed, × 10 in the frame).', word: (v) => Math.round(v * 10) & 0xffff },
  humidity: { spec: num(0, 100, 50), unit: '%', meaning: 'Relative humidity (data 15, × 10 in the frame).', word: (v) => Math.round(v * 10) },
};

const wordOf = (v, name) => (name === 'reserved' ? 0 : name === 'versionError' ? (v.version << 8) | v.error : name in EXTRA ? EXTRA[name].word(v[name]) : v[name]);
const frameOf = (model, v) => {
  const words = model.words;
  const nWords = words.length;
  const lenField = nWords * 2 + 2;
  const out = new Uint8Array(nWords * 2 + 6);
  out[0] = 0x42; out[1] = 0x4d;
  out[2] = (lenField >> 8) & 0xff; out[3] = lenField & 0xff;
  let sum = out[0] + out[1] + out[2] + out[3];
  let pos = 4;
  for (let i = 0; i < nWords; i++) {
    const w = wordOf(v, words[i]);
    const hi = (w >> 8) & 0xff; const lo = w & 0xff;
    out[pos++] = hi; out[pos++] = lo;
    sum += hi + lo;
  }
  out[pos++] = (sum >> 8) & 0xff;
  out[pos] = sum & 0xff;
  return out;
};
const ackOf = (cmd, data) => {
  const out = new Uint8Array(8);
  out[0] = 0x42; out[1] = 0x4d; out[2] = 0x00; out[3] = ACK_LENGTH;
  out[4] = cmd; out[5] = data;
  const sum = 0x42 + 0x4d + ACK_LENGTH + cmd + data;
  out[6] = (sum >> 8) & 0xff; out[7] = sum & 0xff;
  return out;
};

const paramsOf = (model) => ({
  intervalMs: int(200, 2300, 2300),
  ...Object.fromEntries(model.words.filter((k) => FIELDS.includes(k)).map((k) => [k, int(0, 0xffff, EXAMPLE[k])])),
  ...Object.fromEntries(model.extra.map((k) => [k, EXTRA[k].spec])),
  ...(model.words.includes('versionError') ? { version: int(0, 0xff, EXAMPLE.version), error: int(0, 0xff, EXAMPLE.error) } : {}),
});

const FIELD_UNITS = ['µg/m³', 'µg/m³', 'µg/m³', 'µg/m³', 'µg/m³', 'µg/m³', ...Array(6).fill('particles/0.1 L')];
const SIZES_UM = ['1.0', '2.5', '10', '1.0', '2.5', '10', '0.3', '0.5', '1.0', '2.5', '5.0', '10'];
const FIELD_MEANINGS = FIELDS.map((_, i) => i < 3 ? `PM${SIZES_UM[i]} mass concentration, CF=1 standard particles.`
  : i < 6 ? `PM${SIZES_UM[i]} mass concentration under atmospheric conditions.` : `Count of particles larger than ${SIZES_UM[i]} µm per 0.1 litre.`);
const setOf = (model, params) => inputs(params, {
  ...Object.fromEntries(FIELDS.map((name, i) => [name, [FIELD_UNITS[i], FIELD_MEANINGS[i]]]).filter(([name]) => name in params)),
  ...Object.fromEntries(model.extra.map((k) => [k, [EXTRA[k].unit, EXTRA[k].meaning]])),
  ...('error' in params ? { error: [null, 'Sensor error/status byte in emitted frames.'] } : {}),
});

/* status 事件带的输出：固件经 0xE1/0xE4 命令与 SET 脚设下的模式、睡眠，以及发出的帧与被动读次数，宿主据此公布可断言的输出 */
const OUTPUTS = publishes('status', {
  mode: ['string', 'Output mode set by 0xE1: active (frames on its own interval) or passive (one frame per 0xE2 read).'],
  asleep: ['boolean', 'The sensor sleeps (0xE4 sleep or SET low): no frames and no passive reads.'],
  frames: ['number', 'Data frames sent, active frames and passive read answers together.'],
  reads: ['number', 'Passive reads answered (0xE2).'],
});

const pmsx003 = (type) => { const model = MODELS[type]; const PARAMS = paramsOf(model); const SET = setOf(model, PARAMS); const SETTABLE = Object.keys(SET); return {
  type, chips: model.chips, needs: ['uart'], pins: ['tx', 'rx'], optionalPins: ['set', 'reset'], actions: ['set'], params: PARAMS,
  setParams: SET,
  observations: [...observeInputs(SET), ...observe({boolean: 'resetHeld', number: `${'version' in PARAMS ? 'version ' : ''}ignored unmodeled`}), ...OUTPUTS],
  create(io) {
    const values = Object.fromEntries(Object.keys(PARAMS).filter((k) => k !== 'intervalMs').map((k) => [k, io.params[k]]));
    const intervalUs = io.params.intervalMs * 1000;
    let active = true; let slept = false; let setLow = false; let held = false;
    let rx = []; let outbox = []; let outHead = 0; let sending = null; let stream = null; let t0 = 0; let k = 0;
    const oneByte = [0];
    let frames = 0; let reads = 0; let ignored = 0; let unmodeled = 0;
    const timers = new Set();

    /* 本器件的全部定时器都登记在 timers：掉电、复位一次作废 */
    const later = (us, fn) => {
      const cancel = () => { stop(); timers.delete(cancel); };
      const stop = io.after(us, () => { timers.delete(cancel); fn(); });
      timers.add(cancel);
      return cancel;
    };
    const wire = replyPort(io, BAUD, (byte) => receive(byte), later);
    const halt = () => { for (const cancel of [...timers]) cancel(); wire.cancel(); sending = null; stream = null; outbox = []; outHead = 0; rx = []; };

    const pinLow = (key) => io.has(key) && io.level(key) === 0;
    const asleep = () => slept || setLow;
    const streaming = () => active && !held && !asleep();

    /* 逐字节送出：每个字节占一个 8N1 字节时间 */
    const pump = () => {
      sending = null;
      const len = outbox.length;
      if (outHead >= len) return;
      oneByte[0] = outbox[outHead++];
      if (outHead === len) { outbox.length = 0; outHead = 0; }
      else if (outHead >= 64 && outHead * 2 >= len) { outbox = outbox.slice(outHead); outHead = 0; }
      wire(oneByte);
      sending = later(BYTE_US, pump);
    };
    const transmit = (bytes) => {
      for (let i = 0; i < bytes.length; i++) outbox.push(bytes[i]);
      if (!sending) pump();
    };
    const sendFrame = (source) => {
      frames++; io.mark();
      transmit(frameOf(model, values));
      io.emit('frame', { source, frames, ...values });
    };

    /* 主动帧排在 t0 + k × 间隔 的绝对时刻上，不随引擎步长漂移 */
    const tick = () => { k++; stream = later(Math.max(0, t0 + k * intervalUs - io.nowUs()), () => { stream = null; sendFrame('active'); tick(); }); };
    const stopStream = () => { stream?.(); stream = null; };
    /* 状态变化前后比较：进入发送状态才重开网格，已在发送就保持原节拍 */
    const update = (change) => {
      const before = streaming();
      change(); io.mark();
      if (!streaming()) stopStream();
      else if (!before) { t0 = io.nowUs(); k = 0; tick(); }
    };

    const reply = (fn) => wire.whenQuiet(fn);
    const handlers = {
      [CMD.READ]: () => {
        if (active || asleep()) return false;
        reply(() => { reads++; sendFrame('read'); });
        return true;
      },
      [CMD.MODE]: (data) => {
        if (data > 1) return false;
        update(() => { active = data === 1; });
        reply(() => transmit(ackOf(CMD.MODE, data)));
        return true;
      },
      [CMD.SLEEP]: (data) => {
        if (data > 1) return false;
        update(() => { slept = data === 0; });
        reply(() => transmit(ackOf(CMD.SLEEP, data)));
        return true;
      },
    };
    const receive = (byte) => {
      if (held) return;
      rx.push(byte);
      if (rx[0] !== START[0]) { rx = []; return; }
      if (rx.length === 2 && rx[1] !== START[1]) { rx = byte === START[0] ? [byte] : []; return; }
      if (rx.length < COMMAND_BYTES) return;
      const frame = rx; rx = [];
      const [, , command, , data, lrcH, lrcL] = frame;
      const valid = ((frame[0] + frame[1] + frame[2] + frame[3] + frame[4]) & 0xffff) === ((lrcH << 8) | lrcL);
      /* 命令表里没有的命令字：模型不知道真模块怎样反应，不执行、不应答，计 unmodeled（HOST_CONTRACT §9.1） */
      const known = model.commands && command in handlers;
      const done = valid && known && handlers[command](data);
      if (valid && !known) { unmodeled++; io.emit('unmodeled', { reason: model.commands ? 'command not in the command table' : 'the manual gives no command answers for this model', command }); } else if (!done) ignored++;
      io.emit('command', { command, data, valid, done });
    };

    /* RESET 低：芯片停住；释放：与上电相同 */
    const hold = () => { halt(); held = true; };
    const boot = () => update(() => { held = false; active = true; slept = false; });
    const powerUp = () => { held = true; setLow = pinLow('set'); if (!pinLow('reset')) boot(); };

    if (io.has('set')) {
      io.wirePull('set', 1);
      /* 回调里引脚已是新电平：SET 状态自己记，update 才比得出跳变前后 */
      io.onPin('set', (level) => update(() => { setLow = level === 0; if (!setLow) slept = false; }));
    }
    if (io.has('reset')) {
      io.wirePull('reset', 1);
      io.onPin('reset', (level) => { if (level === 0 && !held) hold(); else if (level === 1 && held) boot(); });
    }
    powerUp();

    /* set 与参数同一规格：先全部校验再生效 */
    const checked = (key, raw) => {
      const spec = PARAMS[key];
      const value = spec.parse(raw);
      if (!spec.check(value)) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (${type}): set ${key} = ${JSON.stringify(raw)} is invalid (${spec.hint})`, { exit: EXIT.USAGE });
      return value;
    };

    const state = () => ({
      mode: active ? 'active' : 'passive', asleep: asleep(), resetHeld: held,
      ...values, frames, reads, ignored, unmodeled,
    });
    const pubState = () => ({ mode: active ? 'active' : 'passive', asleep: slept || setLow, frames, reads });
    return {
      state,
      publish: publisher(OUTPUTS, pubState),
      power: (on) => { halt(); if (on) powerUp(); },
      actions: {
        set: (a) => { Object.assign(values, Object.fromEntries(SETTABLE.filter((key) => a[key] !== undefined).map((key) => [key, checked(key, a[key])]))); },
      },
    };
  },
}; };

export const pms5003 = pmsx003('pms5003');
export const pms7003 = pmsx003('pms7003');
export const pms3003 = pmsx003('pms3003');
export const pms5003st = pmsx003('pms5003st');
