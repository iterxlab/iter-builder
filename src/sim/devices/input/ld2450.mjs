/**
 * [INPUT]: 依赖 ../reply 的 replyPort，../define 的 chipsByParam、int、flag、oneOf、text、inputs、observe、observeInputs、publishes、publisher，./ld2410 的 LD2410_BAUDS。
 * [OUTPUT]: 对外提供 ld2450（海凌科 HLK-LD2450 / 安信可 Rd-03D 24 GHz 多目标轨迹雷达）设备定义与 signMagnitude(v)（上报帧的坐标编码）。
 * [POS]: sim/devices/input 的 UART 协议模型；依据《LD2450 Serial Communication Protocol》V1.03（2023-10-17）与安信可《Rd-03D 多目标轨迹追踪用户手册》V1.0.0（2023-09-14）：
 *        默认 256000 8N1、每秒 10 帧上报 AA FF 03 00 + 3 个目标 × [X int16, Y int16, 速度 int16, 距离分辨率 uint16] + 55 CC，小端；
 *        X、Y（mm）与速度（cm/s）是“最高位 1 为正、0 为负，其余 15 位为绝对值”的符号-数值编码（手册例子 0E 03 → −782、B1 86 → 1713、10 00 → −16），
 *        不存在的目标整段为 0；分辨率是单个距离门的毫米数（LD2450 例子 320，Rd-03D 例子 360，按型号取 resolutionMm）。没有 OUT 脚。
 *        命令帧与 LD2410 相同（FD FC FB FA + 长度 + 命令字 + 值 + 04 03 02 01，ACK 命令字 | 0x0100 + 状态）：0x00FF 使能配置（回协议版本 0x0001、缓冲区 0x0040）、
 *        0x00FE 结束配置、0x0080 单目标、0x0090 多目标（出厂）、0x0091 查询（1 单 / 2 多）、0x00A0 固件（类型 0x0000、V1.02.22062416）、0x00A1 波特率（表 6，重启生效）、
 *        0x00A2 恢复出厂（重启生效）、0x00A3 重启、0x00A4 蓝牙开关、0x00A5 MAC、0x00C1 读区域过滤、0x00C2 设区域过滤（类型 0 关 / 1 只测区域内 / 2 不测区域内，
 *        3 个矩形各以两个对角顶点给出，坐标是普通补码 int16，全 0 表示不用；立即生效、断电保留）。“其余命令须在使能配置之后，否则无效”：模式外回失败 ACK。
 *        Rd-03D 手册只给上报帧、不给命令协议（单/多目标命令只见于第三方库），model 'rd-03d' 收到的命令帧一律不执行、不应答，计 unmodeled。
 *        取舍（手册未写）：单目标模式上报场景里第一个通过区域过滤的目标、放在目标 1，其余为 0；区域判定含边界；配置模式期间停止上报（与 ld2410 同一取舍）；
 *        应答在收完帧尾、端口安静一个字符时间后开始（../reply.mjs 的统一规则，手册没给应答时延）；未知命令不应答、计 unmodeled；手册没给目标判定的距离门与灵敏度，场景里的目标按给出的坐标直接上报（只经区域过滤与单目标选择）。
 *        set 改三个目标（t1..t3：在场、X mm、Y mm、速度 cm/s）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { replyPort } from '../reply.mjs';
import { chipsByParam, flag, int, oneOf, text, inputs, observe, observeInputs, publishes, publisher } from '../define.mjs';
import { LD2410_BAUDS } from './ld2410.mjs';

const CONFIG_HEAD = [0xfd, 0xfc, 0xfb, 0xfa];
const CONFIG_TAIL = [0x04, 0x03, 0x02, 0x01];
const REPORT_HEAD = [0xaa, 0xff, 0x03, 0x00];
const REPORT_TAIL = [0x55, 0xcc];
const CMD = { enable: 0x00ff, end: 0x00fe, single: 0x0080, multi: 0x0090, mode: 0x0091, firmware: 0x00a0, baud: 0x00a1, factory: 0x00a2, restart: 0x00a3, bluetooth: 0x00a4, mac: 0x00a5, readZones: 0x00c1, zones: 0x00c2 };
const ACK_BIT = 0x0100;
const BUFFER_SIZE = 0x0040;
const FIRMWARE = { type: 0x0000, major: 0x0102, minor: 0x22062416 };
const DEFAULT_BAUD_INDEX = 7;
const REPORT_US = 100_000;
const TARGETS = 3;
const MODELS = { ld2450: { chips: ['HLK-LD2450'], resolutionMm: 320, commands: true }, 'rd-03d': { chips: ['Rd-03D'], resolutionMm: 360, commands: false } };

/** 上报帧坐标编码：最高位 1 = 正，其余 15 位为绝对值。 */
export const signMagnitude = (v) => (v >= 0 ? 0x8000 | Math.min(0x7fff, v) : Math.min(0x7fff, -v));

const SCENE = Object.fromEntries([1, 2, 3].flatMap((n) => [
  [`t${n}`, flag(false)], [`t${n}x`, int(-32767, 32767, 0)], [`t${n}y`, int(-32767, 32767, 1000)], [`t${n}speed`, int(-32767, 32767, 0)],
]));
const SCENE_INPUTS = inputs(SCENE, Object.fromEntries([1, 2, 3].flatMap((n) => [
  [`t${n}`, [null, `Target ${n} is in the scene.`]],
  [`t${n}x`, ['mm', `Target ${n} X coordinate (sideways; the sign follows the radar's axis).`]],
  [`t${n}y`, ['mm', `Target ${n} Y coordinate (distance in front of the radar).`]],
  [`t${n}speed`, ['cm/s', `Target ${n} speed (signed, as the radar reports it).`]],
])));

const OUTPUTS = publishes('tracking', {
  targets: ['number', 'Targets in the last report (non-zero slots).'],
  tracking: ['string', 'Tracking mode: multi (factory) or single (0x0080).'],
  zoneType: ['number', 'Zone filter type set by 0x00C2: 0 off, 1 only inside the zones, 2 not inside the zones.'],
  baud: ['number', 'Serial baud rate the radar runs at (0x00A1 takes effect after a restart).', 'baud'],
});

const le16 = (v) => [v & 0xff, (v >> 8) & 0xff];
const le32 = (v) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
const u16 = (b, i) => b[i] | (b[i + 1] << 8);
const s16 = (b, i) => (u16(b, i) << 16) >> 16;

export const ld2450 = {
  type: 'ld2450', ...chipsByParam('model', MODELS), needs: ['uart'], pins: ['tx', 'rx'], actions: ['set'],
  params: {
    ...SCENE, model: oneOf(Object.keys(MODELS), 'ld2450'), mac: text('^[0-9A-Fa-f]{12}$', '8F272EB80F65', '12 hex digits'),
    baud: oneOf(Object.values(LD2410_BAUDS).map(String), String(LD2410_BAUDS[DEFAULT_BAUD_INDEX])),
  },
  setParams: SCENE_INPUTS,
  observations: [
    ...observeInputs(SCENE_INPUTS),
    ...observe({ boolean: 'configMode bluetooth', number: 'frames commands ignored unmodeled badFrames', string: 'model', array: 'reported zones' }),
    ...OUTPUTS,
  ],
  create(io) {
    const model = MODELS[io.params.model];
    const scene = Object.fromEntries(Object.keys(SCENE).map((key) => [key, io.params[key]]));
    const initialIndex = Number(Object.keys(LD2410_BAUDS).find((index) => String(LD2410_BAUDS[index]) === io.params.baud));
    const FACTORY = { baudIndex: DEFAULT_BAUD_INDEX, single: false, bluetooth: true, zoneType: 0, zones: new Array(12).fill(0) };
    let saved = { ...FACTORY, zones: [...FACTORY.zones], baudIndex: initialIndex };
    let pending = { baudIndex: null, factory: false, bluetooth: null };
    let activeBaud = LD2410_BAUDS[initialIndex];
    let configMode = false; let rx = []; let reported = []; let reportedTargets = 0;
    let frames = 0; let commands = 0; let ignored = 0; let unmodeled = 0; let badFrames = 0;
    const timers = new Set();
    const later = (us, fn) => {
      const cancel = () => { stop(); timers.delete(cancel); };
      const stop = io.after(Math.max(0, us), () => { timers.delete(cancel); fn(); });
      timers.add(cancel);
      return cancel;
    };
    const cancelAll = () => { for (const cancel of [...timers]) cancel(); wire.cancel(); };
    const wire = replyPort(io, activeBaud, (byte) => receive(byte), later);
    const macBytes = io.params.mac.match(/../g).map((h) => parseInt(h, 16));

    /* 区域过滤：矩形按两个对角顶点，全 0 的区域不用；含边界 */
    const inZone = (x, y) => {
      const z = saved.zones;
      for (let off = 0; off < 12; off += 4) {
        const x1 = z[off]; const y1 = z[off + 1]; const x2 = z[off + 2]; const y2 = z[off + 3];
        if (!x1 && !y1 && !x2 && !y2) continue;
        const xLo = x1 < x2 ? x1 : x2; const xHi = x1 < x2 ? x2 : x1;
        const yLo = y1 < y2 ? y1 : y2; const yHi = y1 < y2 ? y2 : y1;
        if (x >= xLo && x <= xHi && y >= yLo && y <= yHi) return true;
      }
      return false;
    };
    const passes = (x, y) => saved.zoneType === 0 || (saved.zoneType === 1 ? inZone(x, y) : !inZone(x, y));
    const report = () => {
      const maxSlots = saved.single ? 1 : TARGETS;
      const resMm = model.resolutionMm;
      const out = new Uint8Array(30);
      out[0] = REPORT_HEAD[0]; out[1] = REPORT_HEAD[1]; out[2] = REPORT_HEAD[2]; out[3] = REPORT_HEAD[3];
      const nextReported = [null, null, null];
      let slot = 0;
      for (let n = 1; n <= 3 && slot < maxSlots; n++) {
        if (!scene[`t${n}`]) continue;
        const x = scene[`t${n}x`]; const y = scene[`t${n}y`];
        if (!passes(x, y)) continue;
        const speed = scene[`t${n}speed`];
        nextReported[slot] = { x, y, speed, resolutionMm: resMm };
        const off = 4 + slot * 8;
        const sx = signMagnitude(x); const sy = signMagnitude(y); const ss = signMagnitude(speed);
        out[off] = sx & 0xff; out[off + 1] = (sx >> 8) & 0xff;
        out[off + 2] = sy & 0xff; out[off + 3] = (sy >> 8) & 0xff;
        out[off + 4] = ss & 0xff; out[off + 5] = (ss >> 8) & 0xff;
        out[off + 6] = resMm & 0xff; out[off + 7] = (resMm >> 8) & 0xff;
        slot++;
      }
      reported = nextReported;
      reportedTargets = slot;
      out[28] = REPORT_TAIL[0]; out[29] = REPORT_TAIL[1];
      wire(out);
      frames++; io.mark();
    };
    const tick = (k, startUs) => {
      if (!configMode) report();
      later(startUs + (k + 1) * REPORT_US - io.nowUs(), () => tick(k + 1, startUs));
    };

    const ack = (command, status, values = [], then = null) => {
      const vlen = values.length;
      const dataLen = 4 + vlen;
      const out = new Uint8Array(10 + dataLen);
      out[0] = CONFIG_HEAD[0]; out[1] = CONFIG_HEAD[1]; out[2] = CONFIG_HEAD[2]; out[3] = CONFIG_HEAD[3];
      out[4] = dataLen & 0xff; out[5] = (dataLen >> 8) & 0xff;
      const ackCmd = command | ACK_BIT;
      out[6] = ackCmd & 0xff; out[7] = (ackCmd >> 8) & 0xff;
      out[8] = status & 0xff; out[9] = (status >> 8) & 0xff;
      for (let i = 0; i < vlen; i++) out[10 + i] = values[i];
      const tailAt = 10 + vlen;
      out[tailAt] = CONFIG_TAIL[0]; out[tailAt + 1] = CONFIG_TAIL[1]; out[tailAt + 2] = CONFIG_TAIL[2]; out[tailAt + 3] = CONFIG_TAIL[3];
      wire.afterSent(out, then);
    };
    const ok = (command, values) => ack(command, 0, values);
    const failed = (command) => ack(command, 1);
    const run = {
      [CMD.end]: () => { configMode = false; return ok(CMD.end); },
      [CMD.single]: () => { saved.single = true; return ok(CMD.single); },
      [CMD.multi]: () => { saved.single = false; return ok(CMD.multi); },
      [CMD.mode]: () => ok(CMD.mode, le16(saved.single ? 1 : 2)),
      [CMD.firmware]: () => ok(CMD.firmware, [...le16(FIRMWARE.type), ...le16(FIRMWARE.major), ...le32(FIRMWARE.minor)]),
      [CMD.baud]: (value) => {
        const index = value.length === 2 ? u16(value, 0) : 0;
        if (!(index in LD2410_BAUDS)) return failed(CMD.baud);
        pending.baudIndex = index; return ok(CMD.baud);
      },
      [CMD.factory]: () => { pending.factory = true; return ok(CMD.factory); },
      [CMD.restart]: () => ack(CMD.restart, 0, [], restart),
      [CMD.bluetooth]: (value) => {
        const v = value.length === 2 ? u16(value, 0) : -1;
        if (v !== 0x0100 && v !== 0x0000) return failed(CMD.bluetooth);
        pending.bluetooth = v === 0x0100; return ok(CMD.bluetooth);
      },
      [CMD.mac]: (value) => (value.length === 2 && u16(value, 0) === 0x0001 ? ok(CMD.mac, macBytes) : failed(CMD.mac)),
      [CMD.readZones]: () => ok(CMD.readZones, [...le16(saved.zoneType), ...saved.zones.flatMap((v) => le16(v & 0xffff))]),
      [CMD.zones]: (value) => {
        if (value.length !== 26 || u16(value, 0) > 2) return failed(CMD.zones);
        saved.zoneType = u16(value, 0);
        saved.zones = Array.from({ length: 12 }, (_, i) => s16(value, 2 + 2 * i));
        return ok(CMD.zones);
      },
    };
    const execute = (command, value) => {
      commands++;
      const known = model.commands && (command === CMD.enable || command in run);
      const allowed = command === CMD.enable || command === CMD.end || configMode;
      io.emit('command', { command, value, handled: known && allowed });
      if (!known) { unmodeled++; io.emit('unmodeled', { reason: model.commands ? 'command word not in the protocol' : 'the Rd-03D manual documents no command protocol', command }); return; }
      if (!allowed) { ignored++; failed(command); return; }
      if (command === CMD.enable) {
        if (value.length !== 2 || u16(value, 0) !== 0x0001) { failed(CMD.enable); return; }
        configMode = true;
        ok(CMD.enable, [...le16(0x0001), ...le16(BUFFER_SIZE)]);
        return;
      }
      run[command](value);
      io.mark();
    };
    const findHead = () => {
      const len = rx.length;
      for (let i = 0; i < len; i++) {
        if (rx[i] !== 0xfd) continue;
        if (i + 1 >= len || rx[i + 1] === 0xfc) {
          if (i + 2 >= len || rx[i + 2] === 0xfb) {
            if (i + 3 >= len || rx[i + 3] === 0xfa) return i;
          }
        }
      }
      return -1;
    };
    const receive = (byte) => {
      rx.push(byte);
      for (;;) {
        const at = findHead();
        if (at < 0) { rx.length = 0; return; }
        if (at > 0) rx = rx.slice(at);
        if (rx.length < 6) return;
        const length = rx[4] | (rx[5] << 8);
        if (length < 2 || length > BUFFER_SIZE) { badFrames++; rx = rx.slice(1); continue; }
        const total = 10 + length;
        if (rx.length < total) return;
        const t = total - 4;
        if (rx[t] !== 0x04 || rx[t + 1] !== 0x03 || rx[t + 2] !== 0x02 || rx[t + 3] !== 0x01) {
          badFrames++; io.emit('bad-frame', { bytes: rx.slice(0, total) }); rx = rx.slice(1); continue;
        }
        const command = rx[6] | (rx[7] << 8);
        const value = rx.slice(8, 6 + length);
        if (rx.length === total) rx.length = 0;
        else rx = rx.slice(total);
        execute(command, value);
      }
    };

    const boot = () => {
      if (pending.factory) saved = { ...FACTORY, zones: [...FACTORY.zones] };
      if (pending.baudIndex !== null) saved.baudIndex = pending.baudIndex;
      if (pending.bluetooth !== null) saved.bluetooth = pending.bluetooth;
      pending = { baudIndex: null, factory: false, bluetooth: null };
      activeBaud = LD2410_BAUDS[saved.baudIndex];
      wire.setBaud(activeBaud);
      configMode = false; rx = [];
      tick(0, io.nowUs());
    };
    const restart = () => { cancelAll(); io.emit('restart', {}); boot(); };
    boot();

    const state = () => ({
      ...scene, model: io.params.model, targets: reportedTargets, reported, tracking: saved.single ? 'single' : 'multi',
      zoneType: saved.zoneType, zones: [...saved.zones], bluetooth: saved.bluetooth, configMode, baud: activeBaud, frames, commands, ignored, unmodeled, badFrames,
    });
    const pubState = () => ({ targets: reportedTargets, tracking: saved.single ? 'single' : 'multi', zoneType: saved.zoneType, baud: activeBaud });
    return {
      state,
      publish: publisher(OUTPUTS, pubState),
      power(on) { cancelAll(); rx = []; reported = []; reportedTargets = 0; if (on) boot(); },
      actions: { set(args) { for (const key of Object.keys(SCENE)) if (args[key] !== undefined) scene[key] = args[key]; io.mark(); } },
    };
  },
};
