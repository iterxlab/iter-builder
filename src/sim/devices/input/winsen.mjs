/**
 * [INPUT]: 依赖 ../reply 的 replyPort，../define 的 chipsByParam、int、num、oneOf、flag、inputs、observe、publishes、publisher，core/errors 的 fail、EXIT。
 * [OUTPUT]: 对外提供 winsenGas（winsen-gas：炜盛 9 字节串口协议的电化学 / 催化 / 半导体气体模组）设备定义、WINSEN_MODELS（型号数据表）与 winsenFrame(bytes)。
 * [POS]: sim/devices/input 的 UART 传感器；型号差异全部是数据（气体代码、单位、小数位、满量程、帧布局、模式命令、预热），模型里没有型号分支。各型号依据写在 WINSEN_MODELS 每条上。
 *        共同协议（各型号说明书“通讯协议”）：9600 8N1，9 字节帧，起始 0xFF，校验 = (NOT(字节1..7 之和)) + 1 取低 8 位。说明书里有几处例子的校验和印错
 *        （ZE25/ZE27 主动帧 0x75 应为 0x76、问答 0x30 应为 0x3A，ZE15 问答 0x7A 应为 0x70），模型按公式算，不抄例子。
 *        上电为主动上传：每 intervalMs 发一帧（布局见 active）。问答模式由型号的模式命令（0x78 + 型号的问答 / 主动码）切换，或由 0x86 自动切换（autoQa：
 *        ZE15/ZC05 收到 0x86 即转问答，30 s 没有查询自动回主动）；问答下 0x86 读浓度按型号的 reply 布局回 FF 86 …。
 *        取舍（说明书未写）：主动模式下收到 0x86（非 autoQa 型号）不应答，计 ignored；说明书未列的命令字、无问答功能型号收到的命令不应答，计 unmodeled 并发 unmodeled 事件
 *        （HOST_CONTRACT §9.1）；校验和不符的帧丢掉起始字节，从下一个 0xFF 重新对齐（badFrames）；应答在收完第 9 字节、端口安静一个字符时间后开始（../reply.mjs 的统一规则，手册没给应答时延）；
 *        主动帧排在上电时刻起的绝对网格上，第一帧在一个间隔之后。
 *        浓度（set 与参数 concentration）用型号上报单位（ppm / ppb / mg/m³），钳在 0..满量程（ZE03 没有满量程字段，钳在码值上限）后按小数位取整成码值。
 *        预热期内照常上报（说明书只给预热时间，没给预热期输出），state().preheated 标出。故障位（ZE15/ZC05 浓度高字节 bit7）由参数 fault 给出。
 *        模拟 / DAC 输出、PWM、报警继电器与阀门脚不建模（只建 UART）；ZE08 的 µg/m³ 见 ze08-ch2o 条。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { chipsByParam, flag, int, num, oneOf, inputs, observe, publishes, publisher } from '../define.mjs';
import { replyPort } from '../reply.mjs';

const BAUD = 9600;
const START = 0xff;
const FRAME = 9;
const READ = 0x86;
const MODE_CMD = 0x78;
const AUTO_QA_TIMEOUT_US = 30_000_000;
const UNIT = { ppm: 0x03, ppb: 0x04, 'mg/m³': 0x11 };

/* 布局里的字段：'code' 浓度码值（高、低两个字节），'full' 满量程码值，'ug' ZE08 的 µg/m³，'gas' 气体代码，'unit' 单位代码，'dec' 小数位，数字为常量字节 */
export const WINSEN_MODELS = {
  /* 《ZE08-CH2O 甲醛模组说明书》V1.7（2020-04-17）与 V1.0（2014-12-12）：气体 0x17、单位 ppb、0 位小数、满量程 5000 ppb（0–5 ppm）；主动 1 s；
     FF 01 78 41 … 问答、FF 01 78 40 … 主动（不应答）；问答应答 FF 86 [µg/m³ 高低] 00 00 [ppb 高低]。说明书没给 µg/m³ 换算式：
     按 20 °C、101.325 kPa（摩尔体积 24.04 L）与甲醛摩尔质量 30.03 g/mol，32 ppb → 40 µg/m³，与说明书问答例子 FF 86 00 28 00 00 00 20 一致；预热 3 min */
  'ze08-ch2o': { chips: ['ZE08-CH2O', 'ZE08'], gas: 0x17, unit: 'ppb', decimals: 0, full: 5000, intervalMs: 1000, preheatS: 180, address: 0x01, modes: { qa: 0x41, active: 0x40 },
    active: ['gas', 'unit', 'dec', 'code', 'full'], reply: ['ug', 0, 0, 'code'], ugPerUnit: 30.03 / 24.04 },
  /* 《ZE07-CO 一氧化碳模组说明书》V1.7（2020-10-19）：气体 0x04、单位 ppm、1 位小数、满量程 5000（500.0 ppm）；主动 1 s；0x78 41/40；
     问答应答两对都是 ppm × 0.1：FF 86 [高低] 00 00 [高低]；预热 3 min */
  'ze07-co': { chips: ['ZE07-CO', 'ZE07'], gas: 0x04, unit: 'ppm', decimals: 1, full: 5000, intervalMs: 1000, preheatS: 180, address: 0x01, modes: { qa: 0x41, active: 0x40 },
    active: ['gas', 'unit', 'dec', 'code', 'full'], reply: ['code', 0, 0, 'code'] },
  /* 《ZE25-O3 臭氧模组说明书》V1.4（2020-04-29）与《ZE27-O3》V1.2（2020-04-29，同一协议，只有串口）：气体 0x2A、单位 ppb、0 位小数、满量程 10000 ppb（0–10 ppm）；
     主动 1 s；0x78 41/40；问答应答两对都是 ppb；预热 3 min */
  'ze25-o3': { chips: ['ZE25-O3', 'ZE25', 'ZE27-O3', 'ZE27'], gas: 0x2a, unit: 'ppb', decimals: 0, full: 10000, intervalMs: 1000, preheatS: 180, address: 0x01, modes: { qa: 0x41, active: 0x40 },
    active: ['gas', 'unit', 'dec', 'code', 'full'], reply: ['code', 0, 0, 'code'] },
  /* 《ZE14-O3》V1.3（2018-03-05）：只有主动上传（说明书没有问答与模式命令），1 s；气体 0x2A、单位 ppm、0–10 ppm 档 2 位小数、满量程码 1000；预热 30 s（规格表抽取顺序乱，取最可能的读法） */
  'ze14-o3': { chips: ['ZE14-O3', 'ZE14'], gas: 0x2a, unit: 'ppm', decimals: 2, full: 1000, intervalMs: 1000, preheatS: 30, address: 0x01, modes: null,
    active: ['gas', 'unit', 'dec', 'code', 'full'], reply: null },
  /* 《ZE15-CO》V1.2（2023-03-27）：主动 1 s，气体 0x04、ppm、1 位小数、满量程 5000（500.0 ppm）；没有 0x78：收到 0x86 自动转问答，30 s 没有查询回主动；
     浓度高字节 bit7 = 传感器故障，浓度 = (高 & 0x1F)·256 + 低；问答应答 FF 86 高 低 00 00 高 低；预热 30 s */
  'ze15-co': { chips: ['ZE15-CO', 'ZE15'], gas: 0x04, unit: 'ppm', decimals: 1, full: 5000, intervalMs: 1000, preheatS: 30, address: 0x01, modes: null, autoQa: true, faultBit: true,
    active: ['gas', 'unit', 'dec', 'code', 'full'], reply: ['code', 0, 0, 'code'] },
  /* 《ZC05 可燃气体（甲烷）模组》V1.2（2018-05-21）：与 ZE15 同一自动问答与故障位规则；气体 0x01（CH4）、ppm、0 位小数、满量程 12500 ppm（25 %LEL）；预热 3 min */
  zc05: { chips: ['ZC05'], gas: 0x01, unit: 'ppm', decimals: 0, full: 12500, intervalMs: 1000, preheatS: 180, address: 0x01, modes: null, autoQa: true, faultBit: true,
    active: ['gas', 'unit', 'dec', 'code', 'full'], reply: ['code', 0, 0, 'code'] },
  /* 《ZP16 VOC 模组》V1.0（2023-08-21）：气体 0x34（TVOC）、单位 0x11 mg/m³、2 位小数、满量程 1000（10.00 mg/m³）；主动 1 s；
     命令的第 2 字节是 0x00 而不是 0x01（FF 00 78 41 / 40、FF 00 86）；问答应答 FF 86 高 低 小数位 00 满量程高 低；预热 3 min */
  zp16: { chips: ['ZP16'], gas: 0x34, unit: 'mg/m³', decimals: 2, full: 1000, intervalMs: 1000, preheatS: 180, address: 0x00, modes: { qa: 0x41, active: 0x40 },
    active: ['gas', 'unit', 'dec', 'code', 'full'], reply: ['code', 'dec', 0, 'full'] },
};
/* 《ZE03 电化学模组说明书》V3.1（2023-03-24）：主动帧与问答应答同一布局 FF 86 高 低 气体号 小数位 00 00；模式命令 FF 01 78 04（问答）/ 03（主动），并回 FF 78 01 00 00 00 00 00（字节2 = 1 成功）；
   说明书原文主动上传“every other second”，按每 2 s；预热 ≥ 5 min；小数位按 V2.4 的气体换算（CO/NH3/H2S ×1 ppm，O3 ×0.1 ppm），V3.1 帧里的小数位字节与之一致；
   V2.4（2016）的帧在气体号与小数位处是 0，与 V3.1 不同，模型按 V3.1。ZE03 是一个系列，按气体分型号 */
for (const [gas, code, decimals] of [['co', 0x04, 0], ['h2s', 0x03, 0], ['nh3', 0x02, 0], ['o3', 0x2a, 1]]) {
  WINSEN_MODELS[`ze03-${gas}`] = {
    chips: [`ZE03-${gas.toUpperCase()}`], gas: code, unit: 'ppm', decimals, full: null, intervalMs: 2000, preheatS: 300, address: 0x01, modes: { qa: 0x04, active: 0x03, ack: true },
    active: [0x86, 'code', 'gas', 'dec', 0, 0], reply: ['code', 'gas', 'dec', 0, 0], ze03: true,
  };
}

const checksum = (f) => (-(f[1] + f[2] + f[3] + f[4] + f[5] + f[6] + f[7])) & 0xff;
/** 补上校验和：bytes 是前 8 个字节（含 0xFF）。 */
export const winsenFrame = (bytes) => [
  bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
  checksum(bytes),
];

const OUTPUTS = publishes('status', {
  mode: ['string', 'Output mode: active (frames on its own interval) or qa (one answer per 0x86 read), set by the mode command or the automatic switch.'],
  preheated: ['boolean', 'The preheat time since power-up has passed.'],
  frames: ['number', 'Active upload frames sent.'],
  reads: ['number', 'Concentration reads answered (0x86).'],
});

export const winsenGas = {
  type: 'winsen-gas', ...chipsByParam('model', WINSEN_MODELS), needs: ['uart'], pins: ['tx', 'rx'], actions: ['set'],
  params: { model: oneOf(Object.keys(WINSEN_MODELS)), concentration: num(0, 100_000, 0), fault: flag(false) },
  setParams: inputs({ concentration: num(0, 100_000, 0), fault: flag(false) }, {
    concentration: [null, 'Gas concentration in the unit the model reports (ppm, ppb or mg/m³; see the model table).'],
    fault: [null, 'Sensor fault (ZE15-CO / ZC05: bit 7 of the concentration high byte).'],
  }),
  observations: [
    ...observe({ string: 'model unit', number: 'concentration code ignored unmodeled badFrames', boolean: 'fault' }),
    ...OUTPUTS,
  ],
  create(io) {
    const m = WINSEN_MODELS[io.params.model];
    let concentration = io.params.concentration; let fault = io.params.fault;
    let qa = false; let preheated = false; let frames = 0; let reads = 0; let ignored = 0; let unmodeled = 0; let badFrames = 0;
    let rx = []; let t0 = 0; let k = 0; let autoBack = null;
    const timers = new Set();
    const later = (us, fn) => {
      const cancel = () => { stop(); timers.delete(cancel); };
      const stop = io.after(Math.max(0, us), () => { timers.delete(cancel); fn(); });
      timers.add(cancel);
      return cancel;
    };
    const cancelAll = () => { for (const cancel of [...timers]) cancel(); wire.cancel(); autoBack = null; };
    const wire = replyPort(io, BAUD, (byte) => receive(byte), later);

    const scale = 10 ** m.decimals;
    const limit = m.full ?? Math.floor((m.faultBit ? 0x1fff : 0xffff));
    const unitByte = UNIT[m.unit];
    const fullHi = m.full === null ? 0 : m.full >> 8;
    const fullLo = m.full === null ? 0 : m.full & 0xff;
    const code = () => Math.min(limit, Math.max(0, Math.round(concentration * scale)));
    const buildFrame = (secondByte, names) => {
      const out = new Array(FRAME);
      let pos = 0;
      out[pos++] = START;
      if (secondByte !== null) out[pos++] = secondByte;
      const value = code();
      const hi = (value >> 8) | (m.faultBit && fault ? 0x80 : 0);
      const lo = value & 0xff;
      for (let i = 0; i < names.length; i++) {
        const name = names[i];
        if (name === 'code') { out[pos++] = hi; out[pos++] = lo; }
        else if (name === 'full') { out[pos++] = fullHi; out[pos++] = fullLo; }
        else if (name === 'ug') { const ug = Math.min(0xffff, Math.round((value / scale) * m.ugPerUnit)); out[pos++] = ug >> 8; out[pos++] = ug & 0xff; }
        else if (name === 'gas') out[pos++] = m.gas;
        else if (name === 'unit') out[pos++] = unitByte;
        else if (name === 'dec') out[pos++] = m.decimals;
        else out[pos++] = name;
      }
      out[8] = checksum(out);
      return out;
    };
    const send = (bytes) => wire(winsenFrame(bytes));
    const unknown = (command, reason) => { unmodeled++; io.emit('unmodeled', { reason, command }); };

    const tick = () => { k++; later(t0 + k * m.intervalMs * 1000 - io.nowUs(), () => { if (!qa) { frames++; io.mark(); wire(buildFrame(null, m.active)); } tick(); }); };
    const setMode = (toQa) => { qa = toQa; io.mark(); io.emit('mode', { mode: qa ? 'qa' : 'active' }); };

    const execute = (f) => {
      const command = f[2];
      io.emit('command', { command, args: [f[3], f[4], f[5], f[6], f[7]] });
      if (f[1] !== m.address || (!m.reply && !m.autoQa)) { unknown(command, m.reply ? 'address byte not in the manual' : 'the manual documents active upload only'); return; }
      if (command === READ) {
        if (m.autoQa) {
          if (!qa) setMode(true);
          autoBack?.(); autoBack = later(AUTO_QA_TIMEOUT_US, () => { autoBack = null; setMode(false); });
        } else if (!qa) { ignored++; return; }
        reads++; io.mark();
        io.emit('read', { concentration, code: code() });
        wire.whenQuiet(() => wire(buildFrame(READ, m.reply)));
        return;
      }
      if (command === MODE_CMD && m.modes) {
        const value = f[3];
        if (value !== m.modes.qa && value !== m.modes.active) { unknown(command, 'mode value not in the manual'); return; }
        setMode(value === m.modes.qa);
        if (m.modes.ack) wire.whenQuiet(() => send([START, MODE_CMD, 0x01, 0, 0, 0, 0, 0]));
        return;
      }
      unknown(command, 'command not in the module manual');
    };
    const receive = (byte) => {
      if (rx.length === 0) {
        if (byte === START) rx.push(byte);
        return;
      }
      rx.push(byte);
      if (rx.length < FRAME) return;
      for (;;) {
        const at = rx[0] === START ? 0 : rx.indexOf(START);
        if (at < 0) { rx.length = 0; return; }
        if (at > 0) rx = rx.slice(at);
        if (rx.length < FRAME) return;
        const f = rx.length === FRAME ? rx : rx.slice(0, FRAME);
        if (checksum(f) !== f[8]) { badFrames++; io.emit('bad-frame', { bytes: f }); rx = rx.slice(1); continue; }
        rx = f === rx ? [] : rx.slice(FRAME);
        execute(f);
        if (rx.length < FRAME) return;
      }
    };

    const powerUp = () => {
      qa = false; preheated = false; rx = []; t0 = io.nowUs(); k = 0;
      later(m.preheatS * 1e6, () => { preheated = true; io.mark(); io.emit('preheated', { seconds: m.preheatS }); });
      tick();
    };
    powerUp();

    const checked = (key, raw) => {
      const spec = winsenGas.params[key];
      const value = spec.parse(raw);
      if (!spec.check(value)) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (winsen-gas): set ${key} = ${JSON.stringify(raw)} is invalid (${spec.hint})`, { exit: EXIT.USAGE });
      return value;
    };
    const state = () => ({
      model: io.params.model, unit: m.unit, concentration, code: code(), fault, mode: qa ? 'qa' : 'active', preheated, frames, reads, ignored, unmodeled, badFrames,
    });
    const pubState = () => ({ mode: qa ? 'qa' : 'active', preheated, frames, reads });
    return {
      state,
      publish: publisher(OUTPUTS, pubState),
      power: (on) => { cancelAll(); rx = []; if (on) powerUp(); },
      actions: { set: (a) => {
        const next = { concentration: a.concentration === undefined ? concentration : checked('concentration', a.concentration), fault: a.fault === undefined ? fault : checked('fault', a.fault) };
        ({ concentration, fault } = next); io.mark();
      } },
    };
  },
};
