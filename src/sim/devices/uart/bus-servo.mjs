/**
 * [INPUT]: 依赖 ../define、../reply 的 replyPort、core/errors 与同目录 bus-servo-{tables,registers,packets,motion}。协议依据：
 *          飞特《Serial Bus Smart Control servo Communication Protocol Manual》V1.01（2019-02-19）pp.2–7；SYNC READ 取自 Waveshare《Communication Protocol User Manual》（文件名标 191218-0923）pp.10–11；
 *          ROBOTIS e-Manual《DYNAMIXEL Protocol 1.0》《DYNAMIXEL Protocol 2.0》与各型号 Control Table 说明（网页，没有页码，2026-12-25 读取）。寄存器与规格书的出处在 ./bus-servo-tables.mjs。
 * [OUTPUT]: 对外提供 busServo（bus-servo 设备定义）。
 * [POS]: sim/devices/uart 的总线舵机。同一对 TX/RX（或单线 signal）上可以挂多个；每个只听 MCU 的字节，SYNC READ / BULK READ 的应答次序按请求里排在前面的器件应答所占的时间推算。
 *        只建模位置控制：匀加速的梯形速度曲线，最高速取规格书的空载转速。没有负载，电压与温度由参数给；负载、电流、PWM 没有值，读到计 unmodeled。
 *        飞特：写目标位置就会动（V1.01 例 4 没有先开扭矩），寄存器 40 因此读回 1 未核实；STS 速度寄存器按协议手册例 4 取 步/秒，相位寄存器里的单位切换不建模。
 *        Dynamixel 1.0：扭矩关着时写目标位置，手册没说会不会自动开扭矩，模型不动并计 unmodeled。角度限位错误位取错误表的 bit 1（目标位置一节写成 0x01，与表矛盾）。
 *        Dynamixel 2.0：扭矩关着时写的目标，在开扭矩后开始走（未核实）。
 *        不建模，用到时计 unmodeled：轮式 / 速度 / PWM / 电流 / 多圈（X 系列扩展位置模式除外）模式、位置偏移、影子 ID、看门狗、反向、备份、间接寻址、快速读取、飞特 RESET。运动中只改速度不会立即生效。
 *        只接 tx（主控只发指令）时舵机照样动，应答没有线可走。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { EXIT, fail } from '../../../core/errors.mjs';
import { chipsByParam, int, num, observe, oneOf, orModel, publisher, publishes } from '../define.mjs';
import { replyPort } from '../reply.mjs';
import { plan } from './bus-servo-motion.mjs';
import { packet1, packet2 } from './bus-servo-packets.mjs';
import { createRegisters } from './bus-servo-registers.mjs';
import { CHIPS, PROTOCOLS } from './bus-servo-tables.mjs';

const BROADCAST = 0xfe;
const REPORT_US = 20_000;
const INST = { ping: 0x01, read: 0x02, write: 0x03, regWrite: 0x04, action: 0x05, reset: 0x06, reboot: 0x08, syncRead: 0x82, syncWrite: 0x83, bulkRead: 0x92, bulkWrite: 0x93 };
/* 手册有、这里没做的指令：清除、备份、快速同步读、快速批量读 */
const KNOWN_UNMODELED = { 'dynamixel-2': new Set([0x10, 0x20, 0x8a, 0x9a]) };
/* 各协议的错误码；没有列的（飞特全部）手册没说应答什么，只计 unmodeled */
const ERRORS = {
  'feetech-sts': {}, 'feetech-scs': {},
  'dynamixel-1': { instruction: 0x40, checksum: 0x10, range: 0x08, limit: 0x02 },
  'dynamixel-2': { instruction: 2, checksum: 3, range: 4, length: 5, limit: 6, access: 7 },
};
/* 写了就会改变真实行为、而模型没有做的寄存器；给出不起作用的取值 */
const NEUTRAL = {
  phase: () => false, offset: (v) => v === 0, angleResolution: (v) => v === 1, multiTurnOffset: (v) => v === 0, resolutionDivider: (v) => v === 1,
  homingOffset: (v) => v === 0, shadowId: (v) => v >= 253, watchdog: (v) => v === 0, startup: (v) => v === 0, protocolType: (v) => v === 2, driveMode: (v) => (v & ~0x0c) === 0,
};
const DRIVE = { timeBased: 0x04, torqueByGoal: 0x08 };
const OTHER_MODE_GOALS = new Set(['pwmSpeed', 'goalVelocity', 'goalPwm', 'goalCurrent']);
const SHAPES = { rectangular: 1, triangular: 2, trapezoidal: 3 };
const X_SPEED_RPM = 0.229;
const X_ACCELERATION = 214.577 / 3600; // rev/min² → rev/s²
const MX_ACCELERATION_DEG = 8.583;
const STS_ACCELERATION = 100; // 8.7°/s² ÷ 0.087°

const word = (bytes, i) => bytes[i] | (bytes[i + 1] << 8);
const chunks = (bytes, size) => Array.from({ length: Math.floor(bytes.length / size) }, (_, i) => bytes.slice(i * size, (i + 1) * size));

const outputs = publishes('bus-servo', {
  protocol: ['string', 'Bus protocol of this servo: feetech-sts, feetech-scs, dynamixel-1 or dynamixel-2.'],
  servoId: ['number', 'Present bus address of this servo (0..253).'],
  torqueEnabled: ['boolean', 'Whether the motor holds its position or is free to turn.'],
  moving: ['boolean', 'Whether the servo is still travelling to its goal position.'],
  goalPosition: ['number', 'Goal position register, in steps of the chosen chip.'],
  presentPosition: ['number', 'Present position register, in steps of the chosen chip.'],
  angle: ['number', 'Present output angle, counted from step 0 with the range in the data sheet.', '°'],
  commands: ['number', 'Number of valid packets sent to this servo, including broadcast ones.'],
});

const resolve = ({ chip, protocol }) => {
  const name = chip ?? PROTOCOLS[protocol ?? 'feetech-sts'].chip;
  return { ...CHIPS[name], ...PROTOCOLS[CHIPS[name].protocol] };
};
function problem(params) {
  const model = resolve(params);
  if (params.protocol && params.protocol !== model.protocol) return `chip ${params.chip} speaks ${model.protocol}, not ${params.protocol}`;
  const rates = Object.values(model.bauds);
  if (!rates.includes(params.baud)) return `baud must be one of ${rates.join(', ')} for ${model.protocol}, got ${params.baud}`;
  if (model.protocol === 'dynamixel-2' && params.servoId > 252) return 'servoId must be 0..252 for dynamixel-2';
  if (params.initialPosition !== null && params.initialPosition >= model.steps) return `initialPosition must be 0..${model.steps - 1} for ${model.chips[0]}, got ${params.initialPosition}`;
  if (params.firmware !== undefined && !model.protocol.startsWith('dynamixel')) return 'firmware is a Dynamixel register (address 2 or 6)';
  return null;
}

export const busServo = {
  type: 'bus-servo', ...chipsByParam('chip', CHIPS), needs: ['uart'], pins: [], optionalPins: ['tx', 'rx', 'signal'], actions: [],
  params: {
    chip: orModel(oneOf(Object.keys(CHIPS)), `${Object.keys(CHIPS).join(' | ')}; default: sts3215, scs0009, ax-12a or xl430 by protocol`),
    protocol: orModel(oneOf(Object.keys(PROTOCOLS)), `${Object.keys(PROTOCOLS).join(' | ')}; default: from the chip, or feetech-sts`),
    servoId: int(0, 253, 1), baud: int(9600, 4_500_000, 1_000_000),
    initialPosition: orModel(int(0, 4095), 'integer 0..4095 in steps of the chip; default: the middle'),
    voltage: { ...num(0, 25.4), required: false }, temperature: { ...int(0, 254), required: false }, firmware: { ...int(0, 255), required: false },
  },
  checkParams: problem,
  observations: [...outputs, ...observe({ string: 'chip', number: 'unmodeled' })],
  create(io) {
    const single = io.has('signal');
    if (single === io.has('tx') || (single && io.has('rx'))) throw fail('SIM_CIRCUIT_INVALID', 'bus-servo: wire either signal (one half-duplex wire) or tx, with rx when the MCU reads replies', { exit: EXIT.USAGE });
    const { voltage, temperature, firmware } = io.params;
    const model = resolve(io.params);
    const { protocol, bauds, eepromEnd, steps, rangeDeg } = model;
    const feetech = protocol.startsWith('feetech'); const x = protocol === 'dynamixel-2';
    const errors = ERRORS[protocol];
    const codec = x ? packet2 : packet1;
    const stepsPerRpm = steps * 360 / rangeDeg / 60;
    const codeOf = (rate) => Number(Object.keys(bauds).find((code) => bauds[code] === rate));

    const regs = createRegisters(model.rows, model.bigEndian);
    const eepromRows = regs.rows.filter((row) => row.address < eepromEnd && row.access === 'rw');
    const factory = new Map(eepromRows.map(({ name, initial }) => [name, initial]));
    const saved = new Map(factory).set('id', io.params.servoId).set('baud', codeOf(io.params.baud));
    const timers = new Set();
    let position = io.params.initialPosition ?? steps / 2; let motion = null; let held = null;
    let reported; let bootUs = 0; let lastByteUs = -Infinity; let commands = 0; let unmodeled = 0;
    let ownId = 0; // 收到指令那一刻的 ID：改 ID 的应答仍用旧 ID

    const later = (us, fn) => { const cancel = io.after(us, () => { timers.delete(cancel); fn(); }); timers.add(cancel); return cancel; };
    const receive = codec.receiver(execute);
    const port = replyPort(io, io.params.baud, (byte) => {
      const gapUs = io.nowUs() - lastByteUs - port.charUs();
      lastByteUs = io.nowUs();
      receive(byte, gapUs);
    }, later, single ? 'signal' : undefined);
    const note = (reason, data) => { unmodeled++; io.emit('unmodeled', { reason, ...data }); io.mark(); };

    /* ---- 运动 ---- */
    const now = () => (motion ? motion.at(io.nowUs()) : { position, speed: 0 });
    const moving = () => motion !== null && io.nowUs() < motion.endUs;
    const settle = () => { position = Math.round(now().position); motion = null; };
    const torqueOn = () => regs.get('torque') === 1;
    const extended = () => x && regs.get('mode') === 4;
    function positionMode() {
      if (x) return regs.get('mode') === 3 || extended();
      const [low, high] = [regs.get('minLimit'), regs.get('maxLimit')];
      if (low === 0 && high === 0) return false; // 飞特与 AX 的电机 / 轮式模式，STS 与 MX 的多圈设置
      return !(protocol === 'feetech-sts' && regs.get('mode') !== 0) && !(protocol === 'dynamixel-1' && steps === 4096 && low === 4095 && high === 4095);
    }
    function profile(distance) {
      const top = model.rpm * stepsPerRpm;
      const raw = regs.get('speed'); const ramp = regs.get('acceleration');
      const capped = (speed, acceleration = Infinity) => ({ speed: Math.min(speed || top, top), acceleration });
      if (protocol === 'feetech-sts') return capped(raw & 0x7fff, ramp ? ramp * STS_ACCELERATION : Infinity);
      if (protocol === 'feetech-scs') return capped(raw || (regs.get('time') && distance * 1000 / regs.get('time')));
      if (protocol === 'dynamixel-1') return capped((raw & 0x3ff) * model.speedRpm * stepsPerRpm, ramp ? ramp * MX_ACCELERATION_DEG * steps / rangeDeg : Infinity);
      if (!(regs.get('driveMode') & DRIVE.timeBased)) return capped(raw * X_SPEED_RPM * stepsPerRpm, ramp ? ramp * X_ACCELERATION * steps : Infinity);
      if (!raw) return capped(0);
      const rampMs = Math.min(ramp, raw / 2);
      const speed = distance * 1000 / (raw - rampMs);
      return capped(speed, rampMs ? speed * 1000 / rampMs : Infinity);
    }
    function goalTarget() {
      const raw = regs.get('goal');
      if (!feetech) return raw;
      const signed = protocol === 'feetech-sts' && raw & 0x8000 ? -(raw & 0x7fff) : raw;
      return Math.min(Math.max(signed, regs.get('minLimit')), regs.get('maxLimit'));
    }
    function start() {
      const { address } = regs.rows.find((row) => row.name === 'goal');
      if (!positionMode()) { note('only position control is modeled', { register: address }); return; }
      if (feetech || (x && regs.get('driveMode') & DRIVE.torqueByGoal)) regs.set('torque', 1);
      if (!torqueOn()) { if (!x) note('goal written while torque is off: the manual does not say whether that turns torque on', { register: address }); return; }
      settle();
      const to = goalTarget();
      motion = plan({ from: position, to, startUs: io.nowUs(), ...profile(Math.abs(to - position)) });
      watch(motion);
    }
    /* 走动期间每 20 ms 报一次位置，到位的那一刻再报一次 */
    function watch(current) {
      io.mark();
      if (motion !== current || !moving()) return;
      later(Math.min(REPORT_US, current.endUs - io.nowUs()), () => watch(current));
    }
    function setTorque(value) {
      if (value === 1) {
        if (x && regs.get('mode') === 3 && !motion) position = ((position % steps) + steps) % steps;
        if (regs.known('goal') && !feetech && positionMode()) start();
        return;
      }
      settle();
      if (value === 128) position = steps / 2;
      else if (value !== 0) note('only torque on and off are modeled', { register: 40, value });
      if (value === 128) regs.set('torque', 1);
    }

    /* ---- 寄存器 ---- */
    const signedSpeed = (perUnit, signBit) => { const { speed } = now(); return Math.round(Math.abs(speed) / perUnit) | (speed < 0 ? signBit : 0); };
    const LIVE = {
      presentPosition: () => Math.round(now().position),
      presentSpeed: () => (x ? Math.round(now().speed / stepsPerRpm / X_SPEED_RPM) : feetech ? signedSpeed(1, protocol === 'feetech-sts' ? 0x8000 : 0) : signedSpeed(model.speedRpm * stepsPerRpm, 0x400)),
      moving: () => (moving() ? 1 : 0), registered: () => (held ? 1 : 0), goalCopy: () => regs.get('goal'),
      tick: () => Math.floor((io.nowUs() - bootUs) / 1000) % 32768,
      movingStatus: () => (moving() ? (SHAPES[motion.shape] << 4) | 0x02 : 0x01),
      velocityTrajectory: () => LIVE.presentSpeed(), positionTrajectory: () => LIVE.presentPosition(),
      ...(voltage === undefined ? {} : { voltage: () => Math.round(voltage * 10) }), ...(temperature === undefined ? {} : { temperature: () => temperature }), ...(firmware === undefined ? {} : { firmware: () => firmware }),
    };
    /* 同一个没有值的寄存器每次上电只报一次，轮询不会刷屏 */
    const missing = (register) => { if (!reported.has(register)) { reported.add(register); note('register without a published or modeled value; reads 0', { register }); } };
    const valueOf = (row) => { if (LIVE[row.name]) return LIVE[row.name](); if (!regs.known(row.name)) missing(row.address); return regs.get(row.name); };
    const read = (address, length) => (x && !regs.rowAt(address) ? { error: errors.access, data: [] } : { error: 0, data: regs.read(address, length, valueOf, missing) });

    /* 一项写入为什么不行：Dynamixel 返回错误码；飞特没有写应答什么，计 unmodeled 后跳过 */
    function refuse({ row, value, whole, address }) {
      if (!row || row.access === 'r') return 'access';
      if (x && !whole) return 'length';
      if (row.address < eepromEnd && ((x && torqueOn()) || (protocol === 'dynamixel-1' && regs.get('lock') === 1))) return 'access';
      if (row.name === 'goal' && !feetech && positionMode() && !extended() && (value < regs.get('minLimit') || value > regs.get('maxLimit'))) return 'limit';
      if (row.min !== undefined && (value < row.min || value > row.max)) return 'range';
      return address === undefined ? 'access' : null;
    }
    function check(address, data) {
      const items = regs.decode(address, data);
      for (const item of items) {
        const why = refuse(item);
        if (!why) continue;
        if (errors[why]) return { error: errors[why], items: [] };
        item.skip = true;
        note(why === 'range' ? 'value outside the range in the memory table' : 'register that the memory table does not list as writable now', { register: item.row?.address ?? item.address, value: item.value });
      }
      return { error: 0, items: items.filter((item) => !item.skip) };
    }
    function commit(items) {
      const touched = new Set();
      for (const { row, value } of items) {
        regs.set(row.name, value); touched.add(row.name);
        if (row.address < eepromEnd && (!feetech || regs.get('lock') === 0)) saved.set(row.name, value);
        if ((NEUTRAL[row.name] && !NEUTRAL[row.name](value)) || (OTHER_MODE_GOALS.has(row.name) && !positionMode())) note('setting without a modeled effect', { register: row.address, value });
      }
      if (['mode', 'minLimit', 'maxLimit'].some((name) => touched.has(name)) && !positionMode()) {
        settle();
        const { row, value } = items.find((item) => ['mode', 'maxLimit', 'minLimit'].includes(item.row.name));
        note('only position control is modeled', { register: row.address, value });
      }
      if (touched.has('torque')) setTorque(regs.get('torque'));
      if (touched.has('goal')) start();
      io.mark();
    }
    /* 波特率在应答发完后才换 */
    const retune = () => port.setBaud(bauds[regs.get('baud')]);
    function write(address, data) {
      const { error, items } = check(address, data);
      commit(items);
      const rate = items.find(({ row }) => row.name === 'baud');
      if (rate && !bauds[rate.value]) note('baud rate not in the table of the manual', { register: rate.row.address, value: rate.value });
      return { error, done: rate && bauds[rate.value] ? retune : undefined };
    }

    /* ---- 应答 ---- */
    const delayUs = () => (feetech ? 0 : regs.get('returnDelay') * 2);
    const statusBytes = (length) => length + (x ? 11 : 6);
    /* before：排在前面的器件各自的数据长度；等它们的应答占完时间再发 */
    function answer({ error = 0, data = [], done, before = [] }) {
      const waitUs = before.reduce((sum, length) => sum + (statusBytes(length) + 1) * port.charUs() + delayUs(), 0) + delayUs();
      const send = () => port.afterSent(codec.status(ownId, error, data), done);
      if (waitUs > 0) later(waitUs, send); else send();
    }
    const level = () => regs.get('statusLevel');
    const answersWrites = () => (feetech ? level() === 1 : level() === 2);
    const answersReads = () => feetech || level() >= 1;
    const addressOf = (params) => (x ? word(params, 0) : params[0]);
    const HEAD = x ? 2 : 1;

    function reboot() {
      settle();
      for (const row of regs.rows) regs.set(row.name, row.address < eepromEnd && row.access === 'rw' ? saved.get(row.name) : row.initial);
      if (regs.rows.some((row) => row.name === 'torqueLimit')) regs.set('torqueLimit', regs.get('maxTorque'));
      if (x) position = ((position % steps) + steps) % steps;
      held = null; reported = new Set(); bootUs = io.nowUs();
      retune();
      io.mark();
    }
    function factoryReset(keep = []) {
      for (const [name, value] of factory) if (!keep.includes(name)) saved.set(name, value);
      reboot();
    }
    const RESET_KEEPS = { 0xff: [], 0x01: ['id'], 0x02: ['id', 'baud'] };

    const common = {
      [INST.ping](params, { id }) {
        const own = regs.get('id');
        const known = x ? [...regs.read(0, 2, valueOf, missing), ...regs.read(6, 1, valueOf, missing)] : [];
        /* 广播 PING：2.0 的示例按 ID 从小到大应答 */
        answer({ data: known, before: id === BROADCAST && x ? Array(own).fill(known.length) : [] });
      },
      [INST.read](params, { broadcast }) {
        if (broadcast || !answersReads()) return;
        answer(read(addressOf(params), x ? word(params, 2) : params[1]));
      },
      [INST.write](params, { broadcast }) {
        const { error, done } = write(addressOf(params), params.slice(HEAD));
        if (!broadcast && answersWrites()) answer({ error, done }); else done?.();
      },
      [INST.regWrite](params, { broadcast }) {
        const { error, items } = check(addressOf(params), params.slice(HEAD));
        if (!error) held = items;
        if (!broadcast && answersWrites()) answer({ error });
      },
      [INST.action](params, { broadcast }) {
        const items = held;
        held = null;
        if (items) commit(items); else if (feetech) note('ACTION without a stored REG WRITE: the manual does not give the reaction', { instruction: INST.action });
        if (!broadcast && answersWrites()) answer({ error: items ? 0 : errors.instruction ?? 0 });
      },
      [INST.syncWrite](params) {
        const size = x ? word(params, 2) : params[1];
        const mine = chunks(params.slice(HEAD * 2), size + 1).find(([id]) => id === regs.get('id'));
        if (mine) write(addressOf(params), mine.slice(1)).done?.();
      },
    };
    const readList = (list) => {
      const index = list.findIndex(({ id }) => id === regs.get('id'));
      if (index >= 0 && answersReads()) answer({ ...read(list[index].address, list[index].length), before: list.slice(0, index).map(({ length }) => length) });
    };
    const syncRead = (params) => readList(params.slice(HEAD * 2).map((id) => ({ id, address: addressOf(params), length: x ? word(params, 2) : params[1] })));
    const reset = (keep) => (params, { broadcast }) => { if (broadcast) return; answer({ done: () => factoryReset(keep) }); };
    const restart = (params, { broadcast }) => { if (broadcast) reboot(); else answer({ done: reboot }); };
    const special = {
      'feetech-sts': { [INST.syncRead]: syncRead }, 'feetech-scs': { [INST.syncRead]: syncRead },
      'dynamixel-1': {
        [INST.reset]: reset([]),
        ...(model.bulkRead ? { [INST.reboot]: restart, [INST.bulkRead]: (params) => readList(chunks(params.slice(1), 3).map(([length, id, address]) => ({ id, address, length }))) } : {}),
      },
      'dynamixel-2': {
        [INST.syncRead]: syncRead, [INST.reboot]: restart,
        [INST.bulkRead]: (params) => readList(chunks(params, 5).map((item) => ({ id: item[0], address: word(item, 1), length: word(item, 3) }))),
        [INST.bulkWrite](params) {
          for (let i = 0; i + 5 <= params.length; i += 5 + word(params, i + 3)) if (params[i] === regs.get('id')) write(word(params, i + 1), params.slice(i + 5, i + 5 + word(params, i + 3))).done?.();
        },
        /* 广播加“全部复位”不执行；执行后重启 */
        [INST.reset](params, { broadcast }) {
          const keep = RESET_KEEPS[params[0]];
          if (!keep) { if (!broadcast) answer({ error: errors.range }); return; }
          if (!broadcast) answer({ done: () => factoryReset(keep) }); else if (keep.length) factoryReset(keep);
        },
      },
    }[protocol];
    const instructions = { ...common, ...special };

    function execute({ id, instruction, params, valid }) {
      ownId = regs.get('id');
      const broadcast = id === BROADCAST;
      if (id !== ownId && !broadcast) return;
      if (!valid) {
        if (feetech) note('wrong checksum: the manual does not give the reaction', { instruction });
        else if (!broadcast) answer({ error: errors.checksum });
        return;
      }
      commands++;
      const run = instructions[instruction];
      if (run) run(params, { id, broadcast });
      else if (feetech || KNOWN_UNMODELED[protocol]?.has(instruction)) note('instruction without a modeled effect', { instruction });
      else if (!broadcast) answer({ error: errors.instruction });
      io.mark();
    }

    const state = () => {
      const at = Math.round(now().position);
      return {
        chip: model.chips[0], protocol, servoId: regs.get('id'), torqueEnabled: torqueOn(), moving: moving(), goalPosition: regs.known('goal') ? regs.get('goal') : at, presentPosition: at,
        angle: +(at * rangeDeg / steps).toFixed(3), commands, unmodeled,
      };
    };
    reboot();
    return {
      state, publish: publisher(outputs, state), actions: {},
      power(on) {
        for (const cancel of timers) cancel();
        timers.clear(); port.cancel(); settle();
        regs.set('torque', 0);
        if (on) { commands = 0; reboot(); }
      },
    };
  },
};
