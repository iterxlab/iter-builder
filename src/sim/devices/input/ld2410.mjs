/**
 * [INPUT]: 依赖 ../reply 的 replyPort，../define 的 chipsByParam、int、oneOf、text、inputs、observe、observeInputs、publishes、publisher。
 * [OUTPUT]: 对外提供 ld2410（海凌科 HLK-LD2410 / LD2410B / LD2410C 24 GHz 人体存在雷达）设备定义与 LD2410_BAUDS（波特率索引表）。
 * [POS]: sim/devices/input 的 UART 协议模型；依据海凌科《HLK-LD2410 串口通信协议》V1.02（2022-7-1）实现：
 *        默认 256000 8N1（表 6 的索引 1..8 = 9600..460800）。命令帧 FD FC FB FA + 2 字节小端帧内长度 + 命令字（2 字节）+ 命令值 + 04 03 02 01；
 *        ACK 同头尾，命令字 | 0x0100 后跟 2 字节状态（0 成功、1 失败）与返回值。0x00FF 使能配置与 0x00FE 结束配置随时可收；其余命令只在配置模式内执行（2.2.1：“否则无效”），
 *        配置模式外收到时不执行、回失败 ACK（状态 1）。手册没写“无效”时回不回 ACK：MyLD2410 1.2.8 的 begin() 先发 0x00FE 并等它的 ACK，
 *        按实机能用的事实，0x00FE 在工作模式下照常回成功（已在工作模式）。0x00FF 回协议版本 0x0001 与缓冲区大小 0x0040；0x00FE 结束配置；
 *        0x0060 设最远运动/静止距离门（2..8，2.2.3）与无人持续时间（0..65535 s）；0x0061 读参数（AA、最大距离门 8、两个最远门、门 0..8 的运动与静止灵敏度、无人时间）；
 *        0x0062/0x0063 开关工程模式（上电默认关，断电丢失）；0x0064 设距离门灵敏度（0..100，门值 0xFFFF 一次设全部门）；
 *        0x00A0 读固件版本（类型 0x0000、主版本 0x0102、次版本 0x22062416，即手册例子的 V1.02.22062416）；
 *        0x00A1 设波特率、0x00A2 恢复出厂（表 7）都在重启后生效；0x00A3 发完 ACK 后重启。距离门、灵敏度、无人时间与波特率断电不丢。
 *        上报帧 F4 F3 F2 F1 + 长度 + 类型（0x02 基础、0x01 工程）+ 0xAA + 目标数据 + 0x55 + 0x00 + F8 F7 F6 F5：
 *        基础目标数据为目标状态（0 无、1 运动、2 静止、3 两者）、运动距离 cm、运动能量、静止距离 cm、静止能量、探测距离 cm（帧长 0x0D）；
 *        工程模式再加最大运动门 N、最大静止门 N、门 0..N 的运动能量、门 0..N 的静止能量与保留数据（帧长 0x23，按手册例子 N = 8、保留 2 字节）。
 *        判定（1.2.2）：每个距离门 0.75 m，门 g 覆盖 [0.75g, 0.75(g+1)) m（按手册“门 3、门 4 对应 2.25–3.75 m”的例子；同节“最远门 2 即 1.5 m 内”与之矛盾，取前者）；
 *        目标所在门不超过最远门且能量大于该门灵敏度才算有目标。目标从有到无时，在无人持续时间内仍报有人（报最后一次判定到的目标数据），期间再判到就刷新；
 *        OUT 脚有人高、无人低（表 1）。
 *        取舍（手册未写）：上报周期取 100 ms（手册没给，常见实测约 10 Hz）；配置模式期间停止上报（1.2.3：上位机开始接收后不能读写参数）；
 *        应答在收完帧尾、端口安静一个字符时间后开始（../reply.mjs 的统一规则，手册没给应答时延）；探测距离取判到的运动目标距离，没有运动目标时取静止目标距离；工程模式的门能量只在目标所在的门上给出其能量；
 *        保留数据填 0；静止灵敏度门 0、门 1 表 7 标“不可设置”，0x0064 照常成功但不改这两门的静止值；未知命令不应答（计 unmodeled 并发 unmodeled 事件）；帧内长度超过缓冲区大小 0x40 的帧丢弃，按下一个帧头重新对齐。
 *        重启（0x00A3、断电再上电）退出配置与工程模式，并让待生效的波特率与出厂值生效；世界层串口不比对双方波特率，改波特率只改本端字节节拍（引擎边界）。
 *        set 改目标场景（运动/静止目标的距离 cm 与能量 0..100），取值与参数同一规格。
 *        model 'ld2410b' / 'ld2410c'：依据《HLK-LD2410B 串口通信协议》V1.06（2023-02-21）/ V1.07（2024-08-05）与《LD2410C 串口通信协议》（修订表到 V1.08，2024-11-22）。
 *        帧格式、默认 256000、V1.02 的全部命令与出厂值（表 7 与 V1.02 相同，固件版本例子仍是 V1.02.22062416）不变，另有（只在配置模式内执行）：
 *        0x00A4 蓝牙开关（0x0100 开 / 0x0000 关，重启后生效，出厂开）；0x00A5 读 MAC（命令值 0x0001，回状态 + 6 字节；正文写“1 字节类型 + 3 字节”与例子
 *        FD FC FB FA 0A 00 A5 01 00 00 8F 27 2E B8 0F 65 … 矛盾，按例子与帧长；MAC 取参数 mac，缺省即该例子）；0x00A8 获取蓝牙权限（手册注明只经蓝牙应答、串口不回，模型不回）；
 *        0x00A9 设蓝牙密码（6 字节）；0x00AA 设距离分辨率（索引 0 = 0.75 m、1 = 0.2 m，断电保留、重启后生效；正文“出厂 0x0001 即 0.75 m”与表 8 矛盾，按表 8 与出厂值表取 0）、
 *        0x00AB 读分辨率；0x00AD 光感辅助控制（4 字节：功能 0 关 / 1 光感值小于门限 / 2 大于门限、门限 0..255 默认 0x80、OUT 空闲电平 0 = 无人低有人高 / 1 = 无人高有人低、0）、
 *        0x00AE 读回。光感开启时 OUT 只在雷达有人且光感条件成立时置“有人”电平，雷达无人即回空闲电平；光感值来自场景参数 light（set）。
 *        工程帧末尾的 2 字节保留数据在 B/C 上是光感值与 OUT 状态。0x000B 底噪检测与自动灵敏度、0x001B 查询其状态：手册没给检测算法，计 unmodeled、不应答；
 *        检测期间的目标状态 4/5/6 因此不出现。光感辅助配置手册没写是否断电保留，按其余配置保留。V1.02 的 ld2410 收到这些命令同样计 unmodeled。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { replyPort } from '../reply.mjs';
import { chipsByParam, int, oneOf, text, inputs, observe, observeInputs, publishes, publisher } from '../define.mjs';

/* 表 6：索引 → 波特率 */
export const LD2410_BAUDS = { 1: 9600, 2: 19200, 3: 38400, 4: 57600, 5: 115200, 6: 230400, 7: 256000, 8: 460800 };
const DEFAULT_BAUD_INDEX = 7;

const CONFIG_HEAD = [0xfd, 0xfc, 0xfb, 0xfa];
const CONFIG_TAIL = [0x04, 0x03, 0x02, 0x01];
const DATA_HEAD = [0xf4, 0xf3, 0xf2, 0xf1];
const DATA_TAIL = [0xf8, 0xf7, 0xf6, 0xf5];
const CMD = { enable: 0x00ff, end: 0x00fe, maxGates: 0x0060, read: 0x0061, engOn: 0x0062, engOff: 0x0063, sensitivity: 0x0064, firmware: 0x00a0, baud: 0x00a1, factory: 0x00a2, restart: 0x00a3 };
const ACK_BIT = 0x0100;
const PROTOCOL_VERSION = 0x0001;
const BUFFER_SIZE = 0x0040;
const FIRMWARE = { type: 0x0000, major: 0x0102, minor: 0x22062416 };

const GATES = 9; // 距离门 0..8（0x0061 的“最大距离门 N = 0x08”）
const MAX_GATE = GATES - 1;
const GATE_CM = 75;
const MIN_FAR_GATE = 2; // 0x0060 的配置范围 2..8
const ALL_GATES = 0xffff;
const FIXED_STATIC_GATES = 2; // 表 7：门 0、门 1 的静止灵敏度不可设置
const RESERVED_BYTES = 2;
/* LD2410B/C：分辨率索引 → 每门厘米；光感辅助出厂值 [功能, 门限, OUT 空闲电平, 0] */
const RESOLUTION_CM = [75, 20];
const AUX_FACTORY = [0, 0x80, 0, 0];
const BC_CMD = { bluetooth: 0x00a4, mac: 0x00a5, btAuth: 0x00a8, btPassword: 0x00a9, resolution: 0x00aa, readResolution: 0x00ab, aux: 0x00ad, readAux: 0x00ae, noise: 0x000b, noiseStatus: 0x001b };
const MODELS = { ld2410: { chips: ['HLK-LD2410'], extras: false }, ld2410b: { chips: ['HLK-LD2410B'], extras: true }, ld2410c: { chips: ['HLK-LD2410C'], extras: true } };

/* 表 7 出厂值 */
const FACTORY = Object.freeze({
  maxMoving: 8, maxStatic: 8, noOneS: 5, baudIndex: DEFAULT_BAUD_INDEX, resolution: 0, bluetooth: true, aux: AUX_FACTORY,
  moving: [50, 50, 40, 30, 20, 15, 15, 15, 15], static: [0, 0, 40, 40, 30, 30, 20, 20, 20],
});

const REPORT_US = 100_000;
const BITS_PER_BYTE = 10; // 8N1

const SCENE = {
  movingCm: int(0, 0xffff, 0), movingEnergy: int(0, 100, 0),
  stationaryCm: int(0, 0xffff, 0), stationaryEnergy: int(0, 100, 0),
  light: int(0, 255, 0),
};

const SCENE_INPUTS = inputs(SCENE, {
  movingCm: ['cm', 'Distance from the radar to the moving person.'],
  movingEnergy: [null, 'Radar echo energy of the moving person (0..100).'],
  stationaryCm: ['cm', 'Distance from the radar to the stationary person.'],
  stationaryEnergy: [null, 'Radar echo energy of the stationary person (0..100).'],
  light: [null, 'Light-sensor value 0..255 the LD2410B/C reads (its light-assisted OUT control and engineering frames; no effect on the LD2410).'],
});

/* presence 事件带的输出：雷达按固件所设距离门、灵敏度与无人时间判出并上报的结果，以及固件设下的工作参数，宿主据此公布可断言的输出 */
const OUTPUTS = publishes('presence', {
  presence: ['boolean', 'The radar reports someone (OUT high); after the target leaves it stays on for the no-one duration.'],
  targetState: ['number', 'Reported target state: 0 none, 1 moving, 2 stationary, 3 both.'],
  reportedMovingCm: ['number', 'Reported distance of the moving target (0 without one).', 'cm'],
  reportedMovingEnergy: ['number', 'Reported energy of the moving target, 0..100.'],
  reportedStationaryCm: ['number', 'Reported distance of the stationary target (0 without one).', 'cm'],
  reportedStationaryEnergy: ['number', 'Reported energy of the stationary target, 0..100.'],
  detectionCm: ['number', 'Reported detection distance: the moving target when there is one, else the stationary target.', 'cm'],
  engineering: ['boolean', 'Engineering mode is on (0x0062): reports carry the per-gate energies.'],
  maxMovingGate: ['number', 'Farthest moving-target gate set by 0x0060, 2..8 (0.75 m per gate).'],
  maxStaticGate: ['number', 'Farthest stationary-target gate set by 0x0060, 2..8.'],
  noOneS: ['number', 'No-one duration set by 0x0060.', 's'],
  baud: ['number', 'Serial baud rate the radar runs at (0x00A1 takes effect after a restart).', 'baud'],
});

const le16 = (v) => [v & 0xff, (v >> 8) & 0xff];
const le32 = (v) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];
const u16 = (b, i) => b[i] | (b[i + 1] << 8);
const u32 = (b, i) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0;

export const ld2410 = {
  type: 'ld2410', ...chipsByParam('model', MODELS), needs: ['uart'], pins: ['tx', 'rx'], optionalPins: ['out'], actions: ['set'],
  params: { ...SCENE, model: oneOf(Object.keys(MODELS), 'ld2410'), mac: text('^[0-9A-Fa-f]{12}$', '8F272EB80F65', '12 hex digits'), baud: oneOf(Object.values(LD2410_BAUDS).map(String), String(LD2410_BAUDS[DEFAULT_BAUD_INDEX])) },
  setParams: SCENE_INPUTS,
  observations: [
    ...observeInputs(SCENE_INPUTS),
    ...observe(
      { boolean: 'configMode bluetooth', number: 'frames commands ignored unmodeled badFrames gateCm', string: 'model', object: 'sensitivity', array: 'aux' },
    ),
    { path: 'out', type: 'number', unit: null },
    ...observe(
      {},
    ),
    ...OUTPUTS,
  ],
  create(io) {
    const scene = Object.fromEntries(Object.keys(SCENE).map((key) => [key, io.params[key]]));
    const initialIndex = Number(Object.keys(LD2410_BAUDS).find((index) => String(LD2410_BAUDS[index]) === io.params.baud));
    /* 断电保留的设置；pending 是重启后才生效的波特率与出厂恢复 */
    const model = MODELS[io.params.model];
    const fresh = () => ({ ...FACTORY, moving: [...FACTORY.moving], static: [...FACTORY.static], aux: [...FACTORY.aux] });
    let saved = { ...fresh(), baudIndex: initialIndex };
    let pending = { baudIndex: null, factory: false, resolution: null, bluetooth: null };
    let gateCm = RESOLUTION_CM[saved.resolution];
    const gateOf = (cm) => Math.floor(cm / gateCm);
    let activeBaud = LD2410_BAUDS[initialIndex];
    let configMode = false; let engineering = false;
    let held = null; let holdCancel = null; let presence = false;
    let rx = []; let frames = 0; let commands = 0; let ignored = 0; let unmodeled = 0; let badFrames = 0;
    const timers = new Set();

    const later = (us, fn) => {
      const cancel = () => { stop(); timers.delete(cancel); };
      const stop = io.after(Math.max(0, us), () => { timers.delete(cancel); fn(); });
      timers.add(cancel);
      return cancel;
    };
    const cancelAll = () => { for (const cancel of [...timers]) cancel(); wire.cancel(); holdCancel = null; };

    const wire = replyPort(io, activeBaud, (byte) => receive(byte), later);

    /* 1.2.2：目标在最远门以内且能量大于所在门灵敏度才算有目标 */
    const detects = (cm, energy, farGate, table) => {
      const gate = gateOf(cm);
      return energy > 0 && gate <= farGate && energy > table[gate];
    };
    const judge = () => {
      const moving = detects(scene.movingCm, scene.movingEnergy, saved.maxMoving, saved.moving);
      const stationary = detects(scene.stationaryCm, scene.stationaryEnergy, saved.maxStatic, saved.static);
      if (!moving && !stationary) return null;
      return {
        targetState: (moving ? 1 : 0) | (stationary ? 2 : 0),
        movingCm: moving ? scene.movingCm : 0, movingEnergy: moving ? scene.movingEnergy : 0,
        stationaryCm: stationary ? scene.stationaryCm : 0, stationaryEnergy: stationary ? scene.stationaryEnergy : 0,
        detectionCm: moving ? scene.movingCm : scene.stationaryCm,
      };
    };
    /* OUT：LD2410B/C 的光感辅助开启时，有人还须光感条件成立；空闲电平按辅助配置第 3 字节 */
    const lightOk = () => { const [fn, threshold] = saved.aux; return !model.extras || fn === 0 || (fn === 1 ? scene.light < threshold : fn === 2 ? scene.light > threshold : true); };
    const outActive = () => presence && lightOk();
    const hasOut = io.has('out');
    const outLevel = () => { const idle = model.extras ? saved.aux[2] : 0; return outActive() ? 1 - idle : idle; };
    const driveOut = () => { if (hasOut) io.drive('out', outLevel()); };
    const setPresence = (on) => {
      presence = on;
      driveOut();
      io.mark();
    };
    /* 有人立即刷新；从有到无时按无人持续时间保持，期间再判到就取消保持 */
    const refresh = () => {
      const target = judge();
      if (target) {
        holdCancel?.(); holdCancel = null;
        held = target; setPresence(true);
        return;
      }
      if (!presence || holdCancel) return;
      const expire = () => { holdCancel = null; held = null; setPresence(false); };
      if (saved.noOneS === 0) expire();
      else holdCancel = later(saved.noOneS * 1e6, expire);
    };
    const NO_TARGET = { targetState: 0, movingCm: 0, movingEnergy: 0, stationaryCm: 0, stationaryEnergy: 0, detectionCm: 0 };
    const reported = () => held ?? NO_TARGET;

    const report = () => {
      const r = reported();
      const extraLen = engineering ? 2 + GATES * 2 + (model.extras ? 2 : RESERVED_BYTES) : 0;
      const dataLen = 13 + extraLen;
      const out = new Uint8Array(10 + dataLen);
      out[0] = DATA_HEAD[0]; out[1] = DATA_HEAD[1]; out[2] = DATA_HEAD[2]; out[3] = DATA_HEAD[3];
      out[4] = dataLen & 0xff; out[5] = (dataLen >> 8) & 0xff;
      out[6] = engineering ? 0x01 : 0x02; out[7] = 0xaa;
      out[8] = r.targetState;
      out[9] = r.movingCm & 0xff; out[10] = (r.movingCm >> 8) & 0xff;
      out[11] = r.movingEnergy;
      out[12] = r.stationaryCm & 0xff; out[13] = (r.stationaryCm >> 8) & 0xff;
      out[14] = r.stationaryEnergy;
      out[15] = r.detectionCm & 0xff; out[16] = (r.detectionCm >> 8) & 0xff;
      let pos = 17;
      if (engineering) {
        out[pos++] = MAX_GATE; out[pos++] = MAX_GATE;
        const mg = gateOf(scene.movingCm);
        if (mg >= 0 && mg < GATES) out[pos + mg] = scene.movingEnergy;
        pos += GATES;
        const sg = gateOf(scene.stationaryCm);
        if (sg >= 0 && sg < GATES) out[pos + sg] = scene.stationaryEnergy;
        pos += GATES;
        if (model.extras) { out[pos++] = scene.light; out[pos++] = outActive() ? 1 : 0; }
        else pos += RESERVED_BYTES;
      }
      out[pos++] = 0x55; out[pos++] = 0x00;
      out[pos++] = DATA_TAIL[0]; out[pos++] = DATA_TAIL[1]; out[pos++] = DATA_TAIL[2]; out[pos] = DATA_TAIL[3];
      wire(out);
      frames++;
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

    /* 6 字节一组的“参数字 + 4 字节值”，按参数字取值；缺字或多出的字都按失败处理 */
    const words = (value, names) => {
      if (value.length !== names.length * 6) return null;
      const out = {};
      for (let i = 0; i < value.length; i += 6) {
        const name = names[u16(value, i)];
        if (name === undefined || name in out) return null;
        out[name] = u32(value, i + 2);
      }
      return out;
    };
    const run = {
      [CMD.end]: () => { configMode = false; return ok(CMD.end); },
      [CMD.maxGates]: (value) => {
        const p = words(value, ['maxMoving', 'maxStatic', 'noOneS']);
        const gate = (g) => g >= MIN_FAR_GATE && g <= MAX_GATE;
        if (!p || !gate(p.maxMoving) || !gate(p.maxStatic) || p.noOneS > 0xffff) return failed(CMD.maxGates);
        Object.assign(saved, p); refresh();
        return ok(CMD.maxGates);
      },
      [CMD.read]: () => ok(CMD.read, [0xaa, MAX_GATE, saved.maxMoving, saved.maxStatic, ...saved.moving, ...saved.static, ...le16(saved.noOneS)]),
      [CMD.engOn]: () => { engineering = true; return ok(CMD.engOn); },
      [CMD.engOff]: () => { engineering = false; return ok(CMD.engOff); },
      [CMD.sensitivity]: (value) => {
        const p = words(value, ['gate', 'moving', 'static']);
        if (!p || (p.gate > MAX_GATE && p.gate !== ALL_GATES) || p.moving > 100 || p.static > 100) return failed(CMD.sensitivity);
        const gates = p.gate === ALL_GATES ? [...Array(GATES).keys()] : [p.gate];
        for (const gate of gates) {
          saved.moving[gate] = p.moving;
          if (gate >= FIXED_STATIC_GATES) saved.static[gate] = p.static;
        }
        refresh();
        return ok(CMD.sensitivity);
      },
      [CMD.firmware]: () => ok(CMD.firmware, [...le16(FIRMWARE.type), ...le16(FIRMWARE.major), ...le32(FIRMWARE.minor)]),
      [CMD.baud]: (value) => {
        const index = value.length === 2 ? u16(value, 0) : 0;
        if (!(index in LD2410_BAUDS)) return failed(CMD.baud);
        pending.baudIndex = index;
        return ok(CMD.baud);
      },
      [CMD.factory]: () => { pending.factory = true; return ok(CMD.factory); },
      [CMD.restart]: () => ack(CMD.restart, 0, [], restart),
      ...(model.extras ? {
        [BC_CMD.bluetooth]: (value) => {
          const v = value.length === 2 ? u16(value, 0) : -1;
          if (v !== 0x0100 && v !== 0x0000) return failed(BC_CMD.bluetooth);
          pending.bluetooth = v === 0x0100;
          return ok(BC_CMD.bluetooth);
        },
        [BC_CMD.mac]: (value) => (value.length === 2 && u16(value, 0) === 0x0001 ? ok(BC_CMD.mac, macBytes) : failed(BC_CMD.mac)),
        /* 手册注明只经蓝牙应答 */
        [BC_CMD.btAuth]: () => 0,
        [BC_CMD.btPassword]: (value) => (value.length === 6 ? ok(BC_CMD.btPassword) : failed(BC_CMD.btPassword)),
        [BC_CMD.resolution]: (value) => {
          const index = value.length === 2 ? u16(value, 0) : -1;
          if (!(index in RESOLUTION_CM)) return failed(BC_CMD.resolution);
          pending.resolution = index;
          return ok(BC_CMD.resolution);
        },
        [BC_CMD.readResolution]: () => ok(BC_CMD.readResolution, le16(saved.resolution)),
        [BC_CMD.aux]: (value) => {
          if (value.length !== 4 || value[0] > 2 || value[2] > 1) return failed(BC_CMD.aux);
          saved.aux = [value[0], value[1], value[2], 0]; driveOut();
          return ok(BC_CMD.aux);
        },
        [BC_CMD.readAux]: () => ok(BC_CMD.readAux, [...saved.aux]),
      } : {}),
    };
    const macBytes = io.params.mac.match(/../g).map((h) => parseInt(h, 16));
    const execute = (command, value) => {
      commands++;
      const known = command === CMD.enable || command in run;
      const allowed = command === CMD.enable || command === CMD.end || configMode;
      io.emit('command', { command, value, handled: known && allowed });
      /* 协议表里没有的命令字：模型不知道真模块怎样应答，不应答，计 unmodeled（HOST_CONTRACT §9.1） */
      if (!known) { unmodeled++; io.emit('unmodeled', { reason: 'command word not in the protocol', command }); return; }
      if (!allowed) { ignored++; failed(command); return; }
      if (command === CMD.enable) {
        if (value.length !== 2 || u16(value, 0) !== 0x0001) { failed(CMD.enable); return; }
        configMode = true;
        ok(CMD.enable, [...le16(PROTOCOL_VERSION), ...le16(BUFFER_SIZE)]);
        return;
      }
      run[command](value);
      io.mark();
    };

    /* 查找 rx 中最早可能匹配 CONFIG_HEAD 前缀的位置（热路径索引 0 零分配） */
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

    /* 帧：4 字节头 + 2 字节长度 + 帧内数据 + 4 字节尾；坏帧丢掉这个起点，从下一个帧头重新对齐 */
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

    /* 重启：易失状态复位，待生效的出厂值与波特率此刻生效，上报节拍从启动重新起算 */
    const boot = () => {
      if (pending.factory) saved = fresh();
      if (pending.baudIndex !== null) saved.baudIndex = pending.baudIndex;
      if (pending.resolution !== null) saved.resolution = pending.resolution;
      if (pending.bluetooth !== null) saved.bluetooth = pending.bluetooth;
      pending = { baudIndex: null, factory: false, resolution: null, bluetooth: null };
      gateCm = RESOLUTION_CM[saved.resolution];
      activeBaud = LD2410_BAUDS[saved.baudIndex];
      wire.setBaud(activeBaud);
      configMode = false; engineering = false; rx = [];
      held = judge(); setPresence(held !== null);
      tick(0, io.nowUs());
    };
    const restart = () => { cancelAll(); io.emit('restart', { baud: LD2410_BAUDS[pending.baudIndex ?? saved.baudIndex], factory: pending.factory }); boot(); };
    boot();

    const state = () => {
      const r = reported();
      return {
        ...scene, presence, targetState: r.targetState,
        reportedMovingCm: r.movingCm, reportedMovingEnergy: r.movingEnergy,
        reportedStationaryCm: r.stationaryCm, reportedStationaryEnergy: r.stationaryEnergy, detectionCm: r.detectionCm,
        configMode, engineering, baud: activeBaud, maxMovingGate: saved.maxMoving, maxStaticGate: saved.maxStatic, noOneS: saved.noOneS,
        sensitivity: { moving: [...saved.moving], static: [...saved.static] }, frames, commands, ignored, unmodeled, badFrames,
        model: io.params.model, gateCm, bluetooth: saved.bluetooth, aux: [...saved.aux], out: io.has('out') ? outLevel() : null,
      };
    };
    const pubState = () => {
      const r = reported();
      return {
        presence, targetState: r.targetState,
        reportedMovingCm: r.movingCm, reportedMovingEnergy: r.movingEnergy,
        reportedStationaryCm: r.stationaryCm, reportedStationaryEnergy: r.stationaryEnergy, detectionCm: r.detectionCm,
        engineering, maxMovingGate: saved.maxMoving, maxStaticGate: saved.maxStatic, noOneS: saved.noOneS, baud: activeBaud,
      };
    };
    return {
      state,
      publish: publisher(OUTPUTS, pubState),
      power(on) { cancelAll(); rx = []; held = null; presence = false; if (on) boot(); },
      actions: { set(args) {
        for (const key of Object.keys(SCENE)) if (args[key] !== undefined) scene[key] = args[key];
        refresh(); driveOut(); io.mark();
      } },
    };
  },
};
