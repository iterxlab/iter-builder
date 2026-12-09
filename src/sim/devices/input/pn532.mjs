/**
 * [INPUT]: 依赖 ../define 的 observe、observeInputs、publishedData；./iso14443a 的卡（iso14443aCard、CARD_INPUTS、PICC）与 rfid 发布输出 RFID_OUTPUTS、CRC_A、uidBytes 与位时间；world 的 io.i2c、io.after、io.onPin、io.drive。
 * [OUTPUT]: 对外提供 pn532（NXP PN532 NFC 控制器经 I2C + 场内一张 ISO/IEC 14443 A 卡，pn532 设备定义）与 PN532（地址、命令码、帧常量）。
 * [POS]: sim/devices/input 的 I2C 命令级模型：固件看到的是 PN532 的主机帧（命令、ACK、应答、状态字节、P70_IRQ），射频那一侧与 mfrc522 共用同一张卡（iso14443a.mjs）。
 *        依据 NXP PN532 用户手册 UM0701-02（固件 V1.6）：6.2.1 帧、6.2.2 对话结构、6.2.4 I2C、6.3.3 握手、3.1.3 工作模式、7.2.2 GetFirmwareVersion、7.2.10 SAMConfiguration、
 *        7.3.1 RFConfiguration、7.3.5 InListPassiveTarget；PN532/C1 短数据手册的引脚表（RSTPDN、IRQ）；与 Adafruit PN532 1.3.4 的 I2C 收发顺序逐项核对。取舍如下：
 *        - 只建模 I2C 主机接口，7 位地址 0x24（手册写 8 位的 0x48/0x49）。SPI 与 HSU 接口不建模。
 *        - 主机写：一次写事务是一帧，事务结束（STOP 或重复起始）时解析。前导可以是任意字节，从第一个 00 FF 同步；00 FF 00 FF = ACK，00 FF FF 00 = NACK，
 *          00 FF FF FF = 扩展帧（LENM LENL LCS），否则 LEN LCS。LCS 或 DCS 不符、帧不完整是数据链路错误：不回 ACK，帧丢弃（6.2.2.1 b）。
 *        - 主机读（6.2.4）：每个读事务第一个字节是状态字节，有待取帧时为 0x01（RDY），否则 0x00；有帧时后面接这一帧，从帧头开始。
 *          只读状态字节不会取走帧（Adafruit 的 waitready 就是这样单读状态、再整读一次）；读到帧字节就算取走，事务提前结束时余下的字节丢失（手册原话）。
 *          状态 0x00 之后的字节手册写“没有意义”，帧之后的字节手册没写：这两种情况模型都不驱动 SDA，读回总线空闲的 0xFF。
 *        - 对话（6.2.2）：合法命令帧先回 ACK 帧，命令完成后应答帧排在 ACK 之后；应答 TFI 为 D5、命令码 + 1，前导与后导各一个 0x00。
 *          主机发 ACK 中止当前命令、不再应答；处理中收到新命令时中止旧命令、只应答新命令；主机发 NACK 时重发上一帧应答。
 *          未知命令码、长度或参数不对（各命令的 Syntax Error Conditions）回语法错误帧 00 00 FF 01 FF 7F 81 00；TFI 不是 D4 也按语法错误处理（帧已通过链路校验）。
 *        - P70_IRQ（可选 irq，推挽输出）：有待取帧时低，否则高；SAMConfiguration 的 IRQ 参数为 0x00 时一直为高。RSTPDN（可选 rst）低电平掉电：I2C 不应答、射频关、
 *          irq 不驱动（手册没写掉电时的输出电平）；上升沿复位。没接 rst 时芯片一直工作。
 *        - 复位或上电后为 LowVbat 模式（3.1.3.3）：主机命令照常唤醒处理（I2C 时钟延展不占仿真时间），SAMConfiguration 模式 1 进入 Normal；
 *          模式 2..4（SAM 虚拟卡、有线卡、双卡）不建模。
 *        - 命令：GetFirmwareVersion 回 IC 0x32、Ver 0x01、Rev 0x06、Support 0x07（7.2.2 给的 V1.6 值）；SAMConfiguration、RFConfiguration（CfgItem 1 射频开关，
 *          5 的 MxRtyPassiveActivation 生效，2、4 与模拟设置 0x0A..0x0D 只校验长度、照收，理想射频链路不受它们影响）、InListPassiveTarget 建模；
 *          InDataExchange 对 MIFARE Classic 目标建模（见下）；手册命令表里其余命令（PowerDown、Tg* 等）回 ACK 后不应答，计 unmodeled。
 *        - InDataExchange（7.3.8）：D4 40 Tg DataOut → D5 41 Status DataIn。Tg（低 6 位）必须是 InListPassiveTarget 列出的 1 号目标，否则 Status 0x27（第 128 页）；
 *          MIFARE 的 DataOut = Cmd Addr [Data]（第 130 页）：认证 60h/61h + 块号 + 6 字节密钥 + 4 字节 UID（PN532 自己做 Crypto1，成功后本目标的后续交换都加密）、
 *          读 30h（DataIn 16 字节）、写 A0h + 16 字节；认证与 16 字节写的数据个数不对、Cmd 不是表里的值回语法错误帧（Syntax Error Conditions）。
 *          空中交换与卡的应答按 iso14443a.mjs（MF1S50）：认证四步（AUTH → nT → {nR}{aR} → {aT}）、读一来一回、写两步各等 4 位 ACK，都按位时间与 FDT 计时；
 *          卡没有应答时按手册“default timeout value of 51.2 ms”等完回 Status 0x01（Time Out）；认证第二步卡不应答（密钥或 UID 不对）回 0x14（Mifare: Authentication error），
 *          之后本目标不再加密。卡回 NAK（4 位）时手册没写 PN532 给哪个 Status，计 unmodeled、不应答；Ultralight 写 A2h 与值块命令（C0h/C1h/C2h/B0h）同样计 unmodeled。
 *          目标已离开 ACTIVE（如被 HLTA 或换卡）时手册说 PN532 会自动重新选卡，这一步不建模（unmodeled）。
 *        - InListPassiveTarget（7.3.5）：只建模 MaxTg = 1、106 kbps Type A、不带 InitiatorData；MaxTg 2、其它速率、带 UID 的激活计 unmodeled。
 *          激活开场（场原来关着就打开，复位后场是关的），每次尝试：发 REQA（短帧 7 位），卡应答则逐级防冲突与 SELECT，按 14443-3 位时间与 FDT 计时；
 *          得到 SAK 后回 D5 4B 01 01 SENS_RES（高字节在前）SEL_RES NFCIDLength NFCID（不含级联标记）。三种卡都不声明 14443-4，不发 RATS、不带 ATS。卡留在 ACTIVE。
 *          REQA 无应答时按手册的 “~5 ms” 探测超时等完再试；尝试之间固件的其它开销手册没写，不加。卡已在 ACTIVE（上次读过没动）时 REQA 让它回 IDLE 不应答，
 *          下一次尝试再选上，所以卡放着不动也能反复读到。
 *          MxRtyPassiveActivation = 0xFF（默认）时一直试到有卡；有限次重试用完时，手册既没给每次尝试的完整时长，也没给回 NbTg = 0 的时刻，
 *          所以这时计 unmodeled、命令不应答（主机的下一条命令或 ACK 照常中止它）。激活被中止时关场（3.1.3.10）。ATQA 之后防冲突或 SELECT 没有应答的情况同样计 unmodeled。
 *        - 固件处理时延（收到命令到 ACK 就绪、ACK 取走到应答就绪）手册没给，不加；“刚结束一次交换时可能不应答地址”（6.2.4）没有量化，不建模。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { observe, observeInputs, publishedData } from '../define.mjs';
import { BIT_US, CARD_INPUTS, MIFARE, PICC, RFID_OUTPUTS, answerBitCount, crcA, fdtUs, frameShape, iso14443aCard, rxFrameBitCount, uidBytes } from './iso14443a.mjs';

export const PN532 = Object.freeze({
  address: 0x24,
  tfi: { host: 0xd4, chip: 0xd5 },
  ack: Object.freeze([0x00, 0x00, 0xff, 0x00, 0xff, 0x00]),
  syntaxError: Object.freeze([0x00, 0x00, 0xff, 0x01, 0xff, 0x7f, 0x81, 0x00]),
  command: {
    diagnose: 0x00, getFirmwareVersion: 0x02, getGeneralStatus: 0x04, readRegister: 0x06, writeRegister: 0x08, readGpio: 0x0c, writeGpio: 0x0e,
    setSerialBaudRate: 0x10, setParameters: 0x12, samConfiguration: 0x14, powerDown: 0x16, rfConfiguration: 0x32, rfRegulationTest: 0x58,
    inJumpForDep: 0x56, inJumpForPsl: 0x46, inListPassiveTarget: 0x4a, inAtr: 0x50, inPsl: 0x4e, inDataExchange: 0x40, inCommunicateThru: 0x42,
    inDeselect: 0x44, inRelease: 0x52, inSelect: 0x54, inAutoPoll: 0x60, tgInitAsTarget: 0x8c, tgSetGeneralBytes: 0x92, tgGetData: 0x86,
    tgSetData: 0x8e, tgSetMetaData: 0x94, tgGetInitiatorCommand: 0x88, tgResponseToInitiator: 0x90, tgGetTargetStatus: 0x8a,
  },
  /* 7.2.2：PN532 固件 V1.6 */
  firmware: Object.freeze([0x32, 0x01, 0x06, 0x07]),
});
const CMD = PN532.command;
const KNOWN = new Set(Object.values(CMD));
/* 7.3.1 RFConfiguration 各 CfgItem 的 ConfigurationData 长度 */
const CFG_LENGTH = { 0x01: 1, 0x02: 3, 0x04: 1, 0x05: 3, 0x0a: 11, 0x0b: 8, 0x0c: 3, 0x0d: 9 };
/* 7.3.5：“Probe the field for targets using either SENS_REQ or ALL_REQ command with timeout control of ~5 ms” */
const PROBE_TIMEOUT_US = 5000;
/* 7.3.8（第 130 页）：“The PN532 sends the command and waits for the answer with a default timeout value of 51.2 ms” */
const MIFARE_TIMEOUT_US = 51_200;
/* 表 13 的 Status 码 */
const STATUS = { ok: 0x00, timeout: 0x01, authError: 0x14, badContext: 0x27 };
const RETRY_FOREVER = 0xff;

const AUTH_PART2_SHAPE = frameShape(new Array(8).fill(0), 0);
const AUTH_PART2_TX_US = AUTH_PART2_SHAPE.bits * BIT_US;
const AUTH_PART2_FDT_US = fdtUs(AUTH_PART2_SHAPE);
const AUTH_NONCE_US = rxFrameBitCount(32) * BIT_US;

/** PN532 → 主机的普通信息帧（6.2.1.1）：00 00 FF LEN LCS D5 data… DCS 00。 */
export function responseFrame(data) {
  const n = data.length;
  const bodyLen = n + 1;
  const out = new Array(n + 8);
  out[0] = 0x00;
  out[1] = 0x00;
  out[2] = 0xff;
  out[3] = bodyLen;
  out[4] = (0x100 - bodyLen) & 0xff;
  let s = PN532.tfi.chip;
  out[5] = s;
  for (let i = 0; i < n; i++) {
    const b = data[i];
    out[6 + i] = b;
    s += b;
  }
  out[6 + n] = (0x100 - (s & 0xff)) & 0xff;
  out[7 + n] = 0x00;
  return out;
}

/* 主机帧：返回 { kind: 'ack' | 'nack' | 'info', data } 或 null（数据链路错误、没有同步码） */
function parseHostFrame(bytes) {
  const n = bytes.length;
  let i = 0;
  while (i + 1 < n && !(bytes[i] === 0x00 && bytes[i + 1] === 0xff)) i++;
  const off = i + 2;
  const rem = n - off;
  if (rem < 2) return null;
  const b0 = bytes[off];
  const b1 = bytes[off + 1];
  if (b0 === 0x00 && b1 === 0xff) return { kind: 'ack' };
  if (b0 === 0xff && b1 === 0x00) return { kind: 'nack' };
  const extended = b0 === 0xff && b1 === 0xff;
  let length;
  let start;
  if (extended) {
    if (rem < 5 || ((bytes[off + 2] + bytes[off + 3] + bytes[off + 4]) & 0xff) !== 0) return null;
    length = (bytes[off + 2] << 8) | bytes[off + 3];
    start = off + 5;
  } else {
    if (((b0 + b1) & 0xff) !== 0) return null;
    length = b0;
    start = off + 2;
  }
  const end = start + length;
  if (end >= n) return null;
  let s = bytes[end];
  for (let k = start; k < end; k++) s += bytes[k];
  if ((s & 0xff) !== 0) return null;
  return { kind: 'info', data: bytes.slice(start, end) };
}

export const pn532 = {
  type: 'pn532', needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: ['irq', 'rst'], actions: ['set'],
  params: { ...CARD_INPUTS },
  setParams: CARD_INPUTS,
  observations: [
    ...observeInputs(CARD_INPUTS),
    ...RFID_OUTPUTS,
    ...observe({ boolean: 'ready poweredDown crypto1', string: 'samMode', number: 'commands requests errors unmodeled', object: 'mifare' }),
  ],
  create(io) {
    let unmodeled = 0; let commands = 0; let errors = 0;
    const picc = iso14443aCard(io, io.params, (detail) => markUnmodeled(detail));
    let field = false; let samMode = 'lowVbat'; let irqDriven = true; let mxRtyPassive = RETRY_FOREVER;
    let out = []; let outHead = 0; // 待主机取走的帧（队首就是 RDY 对应的那一帧）
    const clearOut = () => { out.length = 0; outHead = 0; };
    const hasIrq = io.has('irq');
    const hasRst = io.has('rst');
    let lastResponse = null;
    let process = null; // 进行中的命令 { code, cancels: Set }
    let txn = null; // 当前 I2C 事务 { write, bytes } 或 { write: false, index, frame }
    let hardPowerDown = false;
    let listed = false; let crypto1 = false; // InListPassiveTarget 列出的 1 号目标；本目标的交换是否加密（MIFARE 认证成功后）

    function markUnmodeled(detail) { unmodeled++; io.emit('unmodeled', detail); io.mark(); }

    const updateIrq = () => {
      if (!hasIrq) return;
      io.drive('irq', hardPowerDown ? null : irqDriven && outHead < out.length ? 0 : 1);
    };
    const offer = (frame) => { out.push(frame); updateIrq(); io.mark(); };
    const setField = (on) => { if (field !== on) { field = on; io.mark(); } picc.power(field && !hardPowerDown); };

    /* ---------- 命令处理 ---------- */
    const later = (us, fn) => {
      const cancel = io.after(Math.max(0, us), () => { process?.cancels.delete(cancel); fn(); });
      process.cancels.add(cancel);
    };
    function abort() {
      if (!process) return;
      for (const cancel of process.cancels) cancel();
      if (process.code === CMD.inListPassiveTarget) setField(false);
      process = null;
    }
    const respond = (data) => { lastResponse = responseFrame(data); process = null; offer(lastResponse); };
    const syntaxError = (code) => { errors++; io.emit('error', { command: code }); lastResponse = [...PN532.syntaxError]; process = null; offer(lastResponse); };
    /* 不建模的命令照样占着“进行中”：主机的下一条命令或 ACK 按 abort 处理它（InListPassiveTarget 因此关场） */
    const notModeled = (detail) => markUnmodeled(detail);

    /* 一次 PCD → 卡的交换：发完帧时卡作答，有应答再过 FDT 与应答帧时长回调 onAnswer(answer)，没有则在帧尾回调 onAnswer(null) */
    function exchange(bytes, lastBits, onAnswer) {
      const shape = frameShape(bytes, lastBits);
      later(shape.bits * BIT_US, () => {
        const answer = picc.answer(bytes, lastBits, { crypto: crypto1 });
        if (!answer) { onAnswer(null); return; }
        later(fdtUs(shape) + rxFrameBitCount(answerBitCount(answer)) * BIT_US, () => onAnswer(answer));
      });
    }

    function activate() {
      let attempts = 0;
      const attempt = () => {
        attempts++;
        exchange([PICC.reqa], 7, (atqa) => {
          if (atqa) { anticollision(atqa.bytes, 0); return; }
          if (mxRtyPassive !== RETRY_FOREVER && attempts > mxRtyPassive) {
            notModeled({ command: CMD.inListPassiveTarget, retries: mxRtyPassive, reason: 'retries exhausted: the manual gives neither the attempt duration nor when NbTg = 0 is answered' });
            return;
          }
          later(PROBE_TIMEOUT_US, attempt);
        });
      };
      const anticollision = (atqa, level) => {
        const sel = PICC.sel[level];
        exchange([sel, 0x20], 0, (cl) => {
          if (!cl) { notModeled({ command: CMD.inListPassiveTarget, step: 'anticollision', level }); return; }
          const frame = [sel, 0x70, ...cl.bytes];
          exchange([...frame, ...crcA(frame)], 0, (answer) => {
            if (!answer) { notModeled({ command: CMD.inListPassiveTarget, step: 'select', level }); return; }
            const sak = answer.bytes[0];
            if (sak & 0x04) { anticollision(atqa, level + 1); return; }
            const uid = uidBytes(picc.card.uid);
            listed = true;
            // SENS_RES 高字节在前（7.3.5 脚注 11）；线上 ATQA 低字节先发
            respond([CMD.inListPassiveTarget + 1, 0x01, 0x01, atqa[1], atqa[0], sak, uid.length, ...uid]);
          });
        });
      };
      listed = false; crypto1 = false;
      setField(true);
      attempt();
    }

    /* ---------- InDataExchange（7.3.8）对 MIFARE Classic 目标 ---------- */
    const exchangeStatus = (status, data = []) => respond([CMD.inDataExchange + 1, status, ...data]);
    /* 卡没应答：模型自己的 unmodeled 已计（卡那一侧不建模的情形）就不编 Status；否则等满 51.2 ms 回 Time Out */
    const noAnswer = (unmodeledBefore) => { if (unmodeled === unmodeledBefore) later(MIFARE_TIMEOUT_US, () => exchangeStatus(STATUS.timeout)); };
    /* 卡的 4 位应答：ACK 时继续，NAK 时手册没写 Status，计 unmodeled */
    const acked = (answer, step) => {
      if (answer.bits === 4 && answer.bytes[0] === MIFARE.ack) return true;
      notModeled({ command: CMD.inDataExchange, step, nak: answer.bytes[0], reason: 'the manual gives no Status for a MIFARE NAK' });
      return false;
    };
    function authenticate(keyType, block, key, uid) {
      const part1 = [keyType, block, ...crcA([keyType, block])];
      const shape1 = frameShape(part1, 0);
      const before = unmodeled;
      later(shape1.bits * BIT_US, () => {
        if (!field || !picc.authRequest(keyType, block, { crypto: crypto1 })) { noAnswer(before); return; }
        later(fdtUs(shape1) + AUTH_NONCE_US + AUTH_PART2_TX_US, () => {
          if (!picc.authResponse(keyType, block, key, uid)) {
            crypto1 = false;
            later(MIFARE_TIMEOUT_US, () => exchangeStatus(STATUS.authError));
            return;
          }
          crypto1 = true;
          later(AUTH_PART2_FDT_US + AUTH_NONCE_US, () => exchangeStatus(STATUS.ok));
        });
      });
    }
    function inDataExchange(params) {
      const tg = params[0];
      if (tg === undefined) return syntaxError(CMD.inDataExchange);
      if ((tg & 0x3f) !== 0x01 || !listed) return exchangeStatus(STATUS.badContext);
      const outLen = params.length - 1;
      const cmd = params[1];
      const addr = params[2];
      if (cmd === MIFARE.authA || cmd === MIFARE.authB) { if (outLen !== 12) return syntaxError(CMD.inDataExchange); }
      else if (cmd === MIFARE.write) { if (outLen !== 18) return syntaxError(CMD.inDataExchange); }
      else if (cmd === 0xa2) { if (outLen !== 6) return syntaxError(CMD.inDataExchange); return notModeled({ command: CMD.inDataExchange, mifare: cmd, reason: 'MIFARE Ultralight write not modelled' }); }
      else if (cmd === 0xc0 || cmd === 0xc1 || cmd === 0xc2 || cmd === 0xb0) return notModeled({ command: CMD.inDataExchange, mifare: cmd, reason: 'MIFARE value block operations not modelled' });
      else if (cmd !== MIFARE.read || outLen !== 2) return syntaxError(CMD.inDataExchange);
      if (picc.state() !== 'active') return notModeled({ command: CMD.inDataExchange, reason: 'automatic reselection of a target that left ACTIVE is not modelled' });
      if (cmd === MIFARE.authA || cmd === MIFARE.authB) return authenticate(cmd, addr, params.slice(3, 9), params.slice(9, 13));
      const before = unmodeled;
      if (cmd === MIFARE.read) {
        return exchange([cmd, addr, ...crcA([cmd, addr])], 0, (answer) => {
          if (!answer) { noAnswer(before); return; }
          if (answer.bits === 4) { acked(answer, 'read'); return; }
          exchangeStatus(STATUS.ok, answer.bytes.slice(0, 16));
        });
      }
      const data = params.slice(3);
      return exchange([cmd, addr, ...crcA([cmd, addr])], 0, (first) => {
        if (!first) { noAnswer(before); return; }
        if (!acked(first, 'write address')) return;
        exchange([...data, ...crcA(data)], 0, (second) => {
          if (!second) { noAnswer(before); return; }
          if (acked(second, 'write data')) exchangeStatus(STATUS.ok);
        });
      });
    }

    function execute(code, params) {
      switch (code) {
        case CMD.getFirmwareVersion:
          if (params.length) return syntaxError(code);
          return respond([code + 1, ...PN532.firmware]);
        case CMD.samConfiguration: {
          const [mode, timeout, irq] = params;
          if (mode === undefined || mode < 0x01 || mode > 0x04 || params.length > 3 || (mode === 0x02 && timeout === undefined)) return syntaxError(code);
          if (mode !== 0x01) return notModeled({ command: code, mode });
          if (irq !== undefined && irq !== 0x00 && irq !== 0x01) return notModeled({ command: code, irq });
          samMode = 'normal'; irqDriven = irq !== 0x00;
          return respond([code + 1]);
        }
        case CMD.rfConfiguration: {
          const [item, ...data] = params;
          if (CFG_LENGTH[item] === undefined || data.length !== CFG_LENGTH[item]) return syntaxError(code);
          if (item === 0x01) setField(Boolean(data[0] & 0x01));
          if (item === 0x05) mxRtyPassive = data[2];
          return respond([code + 1]);
        }
        case CMD.inListPassiveTarget: {
          const [maxTg, brTy] = params;
          if (brTy === undefined || brTy > 0x04 || maxTg === 0 || maxTg > (brTy === 0x04 ? 1 : 2)) return syntaxError(code);
          if (brTy !== 0x00 || maxTg !== 1 || params.length > 2) return notModeled({ command: code, maxTg, brTy, initiatorData: params.length > 2 });
          return activate();
        }
        case CMD.inDataExchange:
          return inDataExchange(params);
        default:
          if (!KNOWN.has(code)) return syntaxError(code);
          return notModeled({ command: code });
      }
    }

    function hostFrame(bytes) {
      const frame = parseHostFrame(bytes);
      if (!frame) { io.emit('linkError', { bytes: bytes.slice() }); return; }
      if (frame.kind === 'nack') { if (lastResponse) offer(lastResponse); return; }
      // ACK 中止当前命令（6.2.2.1 d）；新命令中止旧命令、只应答新命令（6.2.2.2 b）
      abort();
      clearOut(); updateIrq();
      if (frame.kind === 'ack') { io.mark(); return; }
      commands++;
      offer(PN532.ack);
      const [tfi, code, ...params] = frame.data;
      process = { code, cancels: new Set() };
      io.emit('command', { command: code, params });
      if (tfi !== PN532.tfi.host || code === undefined) { syntaxError(code); return; }
      execute(code, params);
    }

    /* ---------- I2C ---------- */
    const writeBuf = [];
    const finishWrite = () => { if (txn?.write) { txn = null; hostFrame(writeBuf); } };
    io.i2c(PN532.address, {
      accept: () => !hardPowerDown,
      begin(write) {
        finishWrite(); // 重复起始结束上一笔写
        if (write) { writeBuf.length = 0; txn = { write: true, bytes: writeBuf }; }
        else { txn = { write: false, index: 0, frame: outHead < out.length ? out[outHead] : null }; }
      },
      write(byte) { txn.bytes.push(byte); return true; },
      read() {
        const index = txn.index++;
        if (index === 0) return txn.frame ? 0x01 : 0x00;
        if (!txn.frame || index > txn.frame.length) return undefined;
        if (index === 1) {
          out[outHead++] = undefined;
          if (outHead === out.length) { out.length = 0; outHead = 0; }
          else if (outHead >= 32 && outHead * 2 >= out.length) { out = out.slice(outHead); outHead = 0; }
          updateIrq(); io.mark();
        }
        return txn.frame[index - 1];
      },
      end() { finishWrite(); txn = null; },
    });

    function reset() {
      abort();
      clearOut(); lastResponse = null; txn = null;
      samMode = 'lowVbat'; irqDriven = true; mxRtyPassive = RETRY_FOREVER; listed = false; crypto1 = false;
      setField(false);
      updateIrq();
    }
    if (hasRst) {
      io.onPin('rst', (level) => {
        if (level === 0 && !hardPowerDown) { hardPowerDown = true; reset(); io.mark(); }
        else if (level === 1 && hardPowerDown) { hardPowerDown = false; reset(); io.emit('reset', { hard: true }); io.mark(); }
      });
    }
    hardPowerDown = hasRst && io.level('rst') === 0;
    reset();

    const snapshot = () => ({
      ...picc.card, antenna: field, ready: outHead < out.length, poweredDown: hardPowerDown, cardState: picc.state(), samMode, crypto1,
      commands, ...picc.counts(), mifare: picc.classic(), errors, unmodeled,
    });
    return {
      state: snapshot,
      publish: () => ({ kind: 'rfid', data: publishedData(RFID_OUTPUTS, snapshot()) }),
      power(on) {
        if (on) { hardPowerDown = hasRst && io.level('rst') === 0; reset(); }
        else { abort(); clearOut(); txn = null; field = false; listed = false; crypto1 = false; picc.off(); if (hasIrq) io.drive('irq', null); }
        io.mark();
      },
      actions: { set(args) {
        picc.set(args);
        picc.power(field && !hardPowerDown);
        io.emit('card', { ...picc.card });
        io.mark();
      } },
    };
  },
};
