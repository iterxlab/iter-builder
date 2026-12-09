/**
 * [INPUT]: 依赖 ../define 的 oneOf、observe、observeInputs、publishedData；./iso14443a 的卡（iso14443aCard、CARD_INPUTS）与 rfid 发布输出 RFID_OUTPUTS、CRC_A 与位时间；world 的 io.spi（片选 select、字节 byte）、io.after、io.onPin、io.drive。
 * [OUTPUT]: 对外提供 mfrc522（NXP MFRC522 13.56 MHz 读卡芯片 + 场内一张 ISO/IEC 14443 A 卡，mfrc522 设备定义）、MFRC522（寄存器、命令、中断位），并转出 iso14443a 的 crcA(bytes, preset) 与 UID_PATTERN。
 * [POS]: sim/devices/input 的 SPI 协议模型：固件看到的是 MFRC522 的寄存器、FIFO、定时器与中断，射频那一侧是一张按 ISO/IEC 14443-3 状态机应答的卡。
 *        依据 NXP MFRC522 数据手册 Rev. 3.9（8.1.2 SPI、9 寄存器、10 命令、8.5 定时器）、ISO/IEC 14443-3（6.3 帧、6.4 状态机、6.5 防冲突）与 NXP AN10833（SAK/ATQA）；
 *        与 miguelbalboa MFRC522 1.4.12 的实际调用逐一核对，取舍如下：
 *        - SPI（8.1.2.3）：地址字节 = 读写位（最高位 1 读）+ 地址（位 6..1）+ 0；读事务里其后每个 MOSI 字节都是下一个要读的地址，MISO 回上一个地址的值，
 *          地址字节本身期间 MISO 为 0（手册写 X，不承诺值）；写事务里地址之后的字节全部写同一地址（FIFO 连续写靠这一点）。模式 0、MSB 先行。
 *        - 寄存器复位值取手册表 20 以下各寄存器描述；VersionReg 0x91 = 1.0、0x92 = 2.0（参数 version）。SoftReset 立即完成（库随后等 50 ms 再查 PowerDown）。
 *        - NRSTPD（可选 rst 脚）低电平为硬掉电：射频关、SPI 不应答；上升沿硬复位。没接 rst 时芯片一直工作。
 *        - FIFO 64 字节；写满再写置 BufferOvfl；LoAlert / HiAlert 按 WaterLevel 判，ComIrqReg 里的两位锁存，Status1Reg 里的是实时值。
 *        - 中断位：ComIrqReg / DivIrqReg 写入时最高位 Set1/Set2 为 1 置位、为 0 清除所标位；IRQ 脚（可选 irq）= Status1.IRq 按 ComIEnReg.IRqInv 取反，
 *          DivIEnReg.IRQPushPull 为 0 时开漏（只拉低）。
 *        - 命令：Idle、CalcCRC、Transmit、Transceive、MFAuthent、SoftReset 建模；Mem、Generate RandomID、Receive 不建模（发 unmodeled 事件，命令不完成）。
 *        - MFAuthent（10.3.1.9）：FIFO 里 12 字节 = 认证命令码 60h/61h、块号、密钥 6 字节、卡序列号 4 字节；命令执行期间 FIFO 不可访问（写 FIFO 置 ErrorReg.WrErr），
 *          RxIRq、TxIRq 不置位。空中按 MIFARE 三步交换计时：PCD 发 AUTH + 块号 + CRC_A → 卡隔 FDT 回 4 字节 nT → PCD 发 8 字节 {nR}{aR} → 卡隔 FDT 回 4 字节 {aT}；
 *          TAuto 时每次发完启动定时器、收到应答停表（8.5）。卡认证通过即 Status2Reg.MFCrypto1On 置 1、IdleIRq 置位、命令回 Idle；卡不应答时命令不自行结束，
 *          靠定时器 TimerIRq 结束（手册原话），MFCrypto1On 保持 0。FIFO 不是 12 字节或命令码不是 60h/61h 手册没写芯片怎样处理，计 unmodeled、不发帧。
 *          MFCrypto1On 只能由 MFAuthent 置 1、由软件清 0（Status2Reg 表 38）；它为 1 时 Transceive / Transmit 的帧在空中加密，卡那一侧见 iso14443a.mjs。
 *          CalcCRC 按 ModeReg.CRCPreset（0000 / 6363 / A671 / FFFF）逐字节吃掉 FIFO 并置 CRCIRq、CRCReady；ModeReg.MSBFirst 为 1 时不建模（同上）。
 *          Transceive 在 BitFramingReg.StartSend 写 1 时发送 FIFO（最后一字节只发 TxLastBits 位），Transmit 在写命令时发送并在发完后置 IdleIRq。
 *        - 只建模 106 kbit/s、收发都不加硬件 CRC（TxModeReg / RxModeReg 为 0，即库 PCD_Init 与 PICC_IsNewCardPresent 写的值）；其它速率或 TxCRCEn/RxCRCEn 时卡不应答并发 unmodeled。
 *        - 定时器（8.5）：周期 = (TPrescaler × 2 + 1（TPrescalEven 时 + 2）) × (TReload + 1) / 13.56 MHz；TAuto 时发完自动启动、收到第一位停止，
 *          到 0 置 TimerIRq（TAutoRestart 时重装再走）；ControlReg.TStartNow / TStopNow 手动启停；TCounterValReg 读当前计数。库的 25 ms 超时就是这一路。
 *        - 时序：位时间、帧形状与卡的帧延迟 FDT 取 iso14443a.mjs（14443-3 6.1、6.2.1.1）。
 *          收到的数据在帧尾进 FIFO，置 RxIRq；ControlReg.RxLastBits 为最后一字节有效位数；RxAlign 让第一字节从该位开始放（低位清零）。ErrorReg 在每条命令开始时清零。
 *        - 卡：场内一张 ISO/IEC 14443 A 卡，状态机、卡型与 UID 规则都在 iso14443a.mjs（与 pn532 共用）；不 HaltA 的轮询每隔一次才看到卡——真卡与库同样如此。
 *          MIFARE Classic 的认证、块读写由卡按 MF1S50 应答（4 位 ACK/NAK 经 ControlReg.RxLastBits = 4 交给固件）；卡不建模的应用命令不应答，这里计 unmodeled 并发事件。
 *          天线（TxControlReg 低两位）关时没有场，卡掉电，再开场回到 IDLE。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { oneOf, observe, observeInputs, publishedData } from '../define.mjs';
import { BIT_US, CARD_INPUTS, FC_MHZ, MIFARE, PICC, RFID_OUTPUTS, answerBitCount, answerBits, crcA, fdtUs, frameShape, iso14443aCard, rxFrameBitCount } from './iso14443a.mjs';

export { crcA, UID_PATTERN } from './iso14443a.mjs';

const FIFO_SIZE = 64;

export const MFRC522 = Object.freeze({
  reg: {
    command: 0x01, comIEn: 0x02, divIEn: 0x03, comIrq: 0x04, divIrq: 0x05, error: 0x06, status1: 0x07, status2: 0x08,
    fifoData: 0x09, fifoLevel: 0x0a, waterLevel: 0x0b, control: 0x0c, bitFraming: 0x0d, coll: 0x0e,
    mode: 0x11, txMode: 0x12, rxMode: 0x13, txControl: 0x14, txAsk: 0x15, txSel: 0x16, rxSel: 0x17, rxThreshold: 0x18, demod: 0x19,
    mfTx: 0x1c, mfRx: 0x1d, serialSpeed: 0x1f, crcResultH: 0x21, crcResultL: 0x22, modWidth: 0x24, rfCfg: 0x26, gsN: 0x27,
    cwGsP: 0x28, modGsP: 0x29, tMode: 0x2a, tPrescaler: 0x2b, tReloadH: 0x2c, tReloadL: 0x2d, tCounterH: 0x2e, tCounterL: 0x2f,
    testPinEn: 0x33, autoTest: 0x36, version: 0x37,
  },
  command: { idle: 0x0, mem: 0x1, randomId: 0x2, calcCrc: 0x3, transmit: 0x4, noChange: 0x7, receive: 0x8, transceive: 0xc, mfAuthent: 0xe, softReset: 0xf },
  comIrq: { set1: 0x80, tx: 0x40, rx: 0x20, idle: 0x10, hiAlert: 0x08, loAlert: 0x04, err: 0x02, timer: 0x01 },
  divIrq: { set2: 0x80, mfinAct: 0x10, crc: 0x04 },
  error: { wrErr: 0x80, tempErr: 0x40, bufferOvfl: 0x10, collErr: 0x08, crcErr: 0x04, parityErr: 0x02, protocolErr: 0x01 },
  picc: { ...PICC, authA: MIFARE.authA, authB: MIFARE.authB },
});
const R = MFRC522.reg;
const CMD = MFRC522.command;
const IRQ = MFRC522.comIrq;
const DIV = MFRC522.divIrq;
const ERR = MFRC522.error;

/* 复位值（手册第 9 节各寄存器描述）；没列的为 0x00 */
const RESET = {
  [R.command]: 0x20, [R.comIEn]: 0x80, [R.comIrq]: 0x14, [R.waterLevel]: 0x08, [R.control]: 0x10, [R.coll]: 0xa0,
  [R.mode]: 0x3f, [R.txControl]: 0x80, [R.txSel]: 0x10, [R.rxSel]: 0x84, [R.rxThreshold]: 0x84, [R.demod]: 0x4d,
  [R.mfTx]: 0x62, [R.serialSpeed]: 0xeb, [R.crcResultH]: 0xff, [R.crcResultL]: 0xff, [R.modWidth]: 0x26, [R.rfCfg]: 0x48,
  [R.gsN]: 0x88, [R.cwGsP]: 0x20, [R.modGsP]: 0x20, [R.testPinEn]: 0x80, [R.autoTest]: 0x40,
};
const CRC_PRESET = [0x0000, 0x6363, 0xa671, 0xffff];
const AUTH_PART2_SHAPE = frameShape(new Array(8).fill(0), 0); // {nR}{aR}：8 字节，帧长与内容无关
const AUTH_NONCE_BITS = rxFrameBitCount(32);

export const mfrc522 = {
  type: 'mfrc522', needs: ['spi'], pins: ['mosi', 'sck', 'cs'], optionalPins: ['miso', 'rst', 'irq'], actions: ['set'],
  params: { ...CARD_INPUTS, version: oneOf(['1.0', '2.0'], '2.0') },
  setParams: CARD_INPUTS,
  observations: [
    ...observeInputs(CARD_INPUTS),
    ...RFID_OUTPUTS,
    ...observe({ boolean: 'poweredDown selected crypto1', string: 'command', number: 'version requests transceives unmodeled', object: 'mifare' }),
  ],
  create(io) {
    const picc = iso14443aCard(io, io.params, (detail) => { unmodeled++; io.emit('unmodeled', detail); });
    const version = io.params.version === '1.0' ? 0x91 : 0x92;
    const regs = new Uint8Array(0x40);
    const fifoBuf = new Uint8Array(FIFO_SIZE);
    let fifoHead = 0; let fifoLen = 0;
    const hasIrq = io.has('irq');
    const clearFifo = () => { fifoHead = 0; fifoLen = 0; };
    const drainFifo = () => {
      const out = new Array(fifoLen);
      for (let i = 0; i < fifoLen; i++) out[i] = fifoBuf[(fifoHead + i) & 63];
      fifoHead = 0; fifoLen = 0;
      return out;
    };
    let hardPowerDown = false;
    let crcState = null; // CalcCRC 进行中的累积值
    let timer = { running: false, startedUs: 0, cancel: null };
    const pending = new Set();
    let transceives = 0; let unmodeled = 0;
    let spi = null; // 当前片选事务 { write: boolean, address }

    const later = (us, fn) => {
      const cancel = () => { stop(); pending.delete(cancel); };
      const stop = io.after(Math.max(0, us), () => { pending.delete(cancel); fn(); });
      pending.add(cancel);
      return cancel;
    };
    const cancelRf = () => { for (const cancel of [...pending]) cancel(); };

    const command = () => regs[R.command] & 0x0f;
    const fieldOn = () => !hardPowerDown && !(regs[R.command] & 0x10) && (regs[R.txControl] & 0x03) !== 0;
    const irqActive = () => Boolean((regs[R.comIrq] & regs[R.comIEn] & 0x7f) || (regs[R.divIrq] & regs[R.divIEn] & 0x14));
    const updateIrqPin = () => {
      if (!hasIrq) return;
      const level = irqActive() !== Boolean(regs[R.comIEn] & 0x80) ? 1 : 0;
      io.drive('irq', regs[R.divIEn] & 0x80 || level === 0 ? level : null);
    };
    const setIrq = (bits) => { regs[R.comIrq] |= bits; updateIrqPin(); };
    const setError = (bits) => { regs[R.error] |= bits; setIrq(IRQ.err); };
    const alerts = () => {
      const water = regs[R.waterLevel] & 0x3f;
      if (fifoLen <= water) setIrq(IRQ.loAlert);
      if (FIFO_SIZE - fifoLen <= water) setIrq(IRQ.hiAlert);
    };

    const syncCard = () => picc.power(fieldOn());
    const crypto1 = () => Boolean(regs[R.status2] & 0x08);

    /* ---------- 定时器 ---------- */
    const prescaler = () => ((regs[R.tMode] & 0x0f) << 8) | regs[R.tPrescaler];
    const reload = () => (regs[R.tReloadH] << 8) | regs[R.tReloadL];
    const tickUs = () => (prescaler() * 2 + (regs[R.demod] & 0x10 ? 2 : 1)) / FC_MHZ;
    const timerStop = () => { timer.cancel?.(); timer = { running: false, startedUs: 0, cancel: null }; };
    /* 定时器与命令无关（换命令不停表），所以不放进射频的 pending */
    const timerStart = () => {
      timerStop();
      const startedUs = io.nowUs();
      const cancel = io.after(tickUs() * (reload() + 1), () => {
        setIrq(IRQ.timer);
        if (regs[R.tMode] & 0x10) timerStart(); else timer = { running: false, startedUs: 0, cancel: null };
      });
      timer = { running: true, startedUs, cancel };
    };
    const counter = () => {
      if (!timer.running) return reload();
      const elapsed = Math.floor((io.nowUs() - timer.startedUs) / tickUs());
      return Math.max(0, reload() - elapsed);
    };

    /* ---------- FIFO 与 CRC 协处理器 ---------- */
    const crcPreset = () => CRC_PRESET[regs[R.mode] & 0x03];
    const crcFeed = () => {
      let crc = crcState;
      for (let i = 0; i < fifoLen; i++) {
        let b = (fifoBuf[(fifoHead + i) & 63] ^ crc) & 0xff;
        b = (b ^ (b << 4)) & 0xff;
        crc = ((crc >> 8) ^ (b << 8) ^ (b << 3) ^ (b >> 4)) & 0xffff;
      }
      const lo = crc & 0xff; const hi = crc >> 8;
      crcState = crc;
      clearFifo();
      regs[R.crcResultL] = lo; regs[R.crcResultH] = hi;
      regs[R.divIrq] |= DIV.crc; updateIrqPin();
      alerts();
    };
    const pushFifo = (b) => {
      if (fifoLen >= FIFO_SIZE) { setError(ERR.bufferOvfl); return; }
      fifoBuf[(fifoHead + fifoLen) & 63] = b;
      fifoLen++;
      if (crcState !== null) crcFeed(); else alerts();
    };
    const popFifo = () => {
      let b = 0x00;
      if (fifoLen > 0) {
        b = fifoBuf[fifoHead];
        fifoHead = (fifoHead + 1) & 63;
        fifoLen--;
      }
      alerts();
      return b;
    };

    /* ---------- 射频：PCD 发一帧，卡按 14443-3 应答（iso14443a） ---------- */
    function transmit(receive) {
      const lastBits = regs[R.bitFraming] & 0x07;
      const rxAlign = (regs[R.bitFraming] >> 4) & 0x07;
      const bytes = drainFifo(); alerts();
      transceives++;
      const shape = frameShape(bytes, lastBits);
      const txUs = shape.bits * BIT_US;
      const linkModeled = regs[R.txMode] === 0 && regs[R.rxMode] === 0;
      later(txUs, () => {
        setIrq(IRQ.tx);
        regs[R.bitFraming] &= 0x7f;
        if (!receive) { setIrq(IRQ.idle); regs[R.command] = (regs[R.command] & 0xf0) | CMD.idle; }
        if (regs[R.tMode] & 0x80) timerStart();
        if (!bytes.length || !fieldOn()) return;
        if (!linkModeled) { unmodeled++; io.emit('unmodeled', { txMode: regs[R.txMode], rxMode: regs[R.rxMode] }); return; }
        const answer = picc.answer(bytes, lastBits, { crypto: crypto1() });
        if (!answer || !receive) return;
        const bitLen = answerBitCount(answer);
        const rxBits = rxFrameBitCount(bitLen);
        later(fdtUs(shape), () => {
          if (regs[R.tMode] & 0x80) timerStop();
          later(rxBits * BIT_US, () => {
            if (command() !== CMD.transceive) return;
            // RxAlign（BitFramingReg 6..4）：收到的第一位放在第一字节的第 rxAlign 位，之前的低位为 0
            const total = rxAlign + bitLen;
            if (rxAlign === 0 && !answer.from) {
              const ab = answer.bytes;
              if (bitLen === ab.length * 8) {
                for (let i = 0; i < ab.length; i++) pushFifo(ab[i]);
              } else if (bitLen > 0) {
                const whole = bitLen >> 3;
                for (let i = 0; i < whole; i++) pushFifo(ab[i]);
                const rem = bitLen & 7;
                if (rem) pushFifo(ab[whole] & ((1 << rem) - 1));
              }
            } else {
              const stream = answerBits(answer);
              const out = new Array(Math.ceil(total / 8)).fill(0);
              for (let i = 0; i < stream.length; i++) out[(rxAlign + i) >> 3] |= stream[i] << ((rxAlign + i) & 7);
              for (let i = 0; i < out.length; i++) pushFifo(out[i]);
            }
            regs[R.control] = (regs[R.control] & 0xf8) | (total & 7);
            setIrq(IRQ.rx);
          });
        });
      });
    }

    /* ---------- MFAuthent（10.3.1.9）：MIFARE 三步认证，Crypto1 在芯片与卡两端，固件只看到结果 ---------- */
    function mfAuthent() {
      const data = drainFifo(); alerts();
      const [keyType, block] = data;
      if (data.length !== 12 || (keyType !== MFRC522.picc.authA && keyType !== MFRC522.picc.authB)) {
        unmodeled++; io.emit('unmodeled', { command: CMD.mfAuthent, fifo: data, reason: 'MFAuthent needs 12 FIFO bytes starting with 60h or 61h' });
        return;
      }
      const key = data.slice(2, 8); const uid = data.slice(8, 12);
      const autoTimer = () => { if (regs[R.tMode] & 0x80) timerStart(); };
      const part1 = [keyType, block, ...crcA([keyType, block])];
      const shape1 = frameShape(part1, 0);
      transceives++;
      later(shape1.bits * BIT_US, () => {
        autoTimer();
        if (!fieldOn() || !picc.authRequest(keyType, block, { crypto: crypto1() })) return;
        later(fdtUs(shape1), () => {
          if (regs[R.tMode] & 0x80) timerStop();
          later(AUTH_NONCE_BITS * BIT_US, () => later(AUTH_PART2_SHAPE.bits * BIT_US, () => {
            autoTimer();
            if (!picc.authResponse(keyType, block, key, uid)) return;
            later(fdtUs(AUTH_PART2_SHAPE), () => {
              if (regs[R.tMode] & 0x80) timerStop();
              later(AUTH_NONCE_BITS * BIT_US, () => {
                if (command() !== CMD.mfAuthent) return;
                regs[R.status2] |= 0x08;
                regs[R.command] = (regs[R.command] & 0xf0) | CMD.idle;
                setIrq(IRQ.idle); io.mark();
              });
            });
          }));
        });
      });
    }

    /* ---------- 寄存器读写 ---------- */
    function reset() {
      cancelRf(); timerStop();
      regs.fill(0);
      for (const [address, value] of Object.entries(RESET)) regs[address] = value;
      clearFifo(); crcState = null;
      updateIrqPin(); syncCard();
    }
    function startCommand(next) {
      if (next === CMD.softReset) { reset(); io.emit('reset', {}); return; }
      cancelRf(); crcState = null;
      regs[R.error] &= ERR.tempErr;
      regs[R.command] = (regs[R.command] & 0xf0) | next;
      if (next === CMD.calcCrc) {
        if (regs[R.mode] & 0x80) { unmodeled++; io.emit('unmodeled', { command: next, msbFirst: true }); return; }
        crcState = crcPreset(); regs[R.status2] &= 0xf8;
        crcFeed();
      } else if (next === CMD.transmit) transmit(false);
      else if (next === CMD.mfAuthent) mfAuthent();
      else if (![CMD.idle, CMD.transceive, CMD.noChange].includes(next)) { unmodeled++; io.emit('unmodeled', { command: next }); }
    }
    function write(address, value) {
      switch (address) {
        case R.command: {
          const flags = value & 0x30;
          regs[R.command] = (regs[R.command] & 0x0f) | flags;
          if ((value & 0x0f) !== CMD.noChange) startCommand(value & 0x0f);
          syncCard();
          io.mark();
          return;
        }
        case R.fifoData: if (command() === CMD.mfAuthent) setError(ERR.wrErr); else pushFifo(value); return;
        case R.fifoLevel: if (value & 0x80) { clearFifo(); regs[R.error] &= ~ERR.bufferOvfl; alerts(); } return;
        case R.comIrq: regs[R.comIrq] = value & 0x80 ? regs[R.comIrq] | (value & 0x7f) : regs[R.comIrq] & ~value; updateIrqPin(); return;
        case R.divIrq: regs[R.divIrq] = value & 0x80 ? regs[R.divIrq] | (value & 0x14) : regs[R.divIrq] & ~(value & 0x14); updateIrqPin(); return;
        case R.error: case R.status1: case R.version: case R.crcResultH: case R.crcResultL: case R.tCounterH: case R.tCounterL: return;
        /* MFCrypto1On（位 3）只能由 MFAuthent 置 1，软件只能清 0（表 38） */
        case R.status2: regs[R.status2] = (regs[R.status2] & 0x07) | (value & 0xc0) | (regs[R.status2] & value & 0x08); return;
        case R.control:
          if (value & 0x80) timerStop();
          if (value & 0x40) timerStart();
          return;
        case R.bitFraming:
          regs[R.bitFraming] = value & 0x77;
          if (value & 0x80 && command() === CMD.transceive) { regs[R.bitFraming] |= 0x80; transmit(true); }
          return;
        case R.txControl:
          regs[R.txControl] = value;
          syncCard(); io.mark();
          return;
        case R.comIEn: case R.divIEn: regs[address] = value; updateIrqPin(); return;
        default: regs[address] = value;
      }
    }
    function read(address) {
      switch (address) {
        case R.fifoData: return popFifo();
        case R.fifoLevel: return fifoLen;
        case R.version: return version;
        case R.tCounterH: return counter() >> 8;
        case R.tCounterL: return counter() & 0xff;
        case R.status1: {
          const water = regs[R.waterLevel] & 0x3f;
          const crcReady = crcState !== null || command() !== CMD.calcCrc;
          const crcZero = regs[R.crcResultH] === 0 && regs[R.crcResultL] === 0;
          return (crcZero ? 0x40 : 0) | (crcReady ? 0x20 : 0) | (irqActive() ? 0x10 : 0) | (timer.running ? 0x08 : 0)
            | (FIFO_SIZE - fifoLen <= water ? 0x02 : 0) | (fifoLen <= water ? 0x01 : 0);
        }
        default: return regs[address];
      }
    }

    io.spi({
      select(on) { spi = on ? { address: null, write: false } : null; },
      byte(mosi) {
        if (hardPowerDown || !spi) return undefined;
        if (spi.address === null) {
          spi.write = (mosi & 0x80) === 0; spi.address = (mosi >> 1) & 0x3f;
          return 0x00;
        }
        if (spi.write) { write(spi.address, mosi); return 0x00; }
        const value = read(spi.address);
        spi.address = (mosi >> 1) & 0x3f;
        return value;
      },
    });
    if (io.has('rst')) {
      io.onPin('rst', (level) => {
        if (level === 0 && !hardPowerDown) { hardPowerDown = true; cancelRf(); syncCard(); io.mark(); }
        else if (level === 1 && hardPowerDown) { hardPowerDown = false; reset(); io.emit('reset', { hard: true }); io.mark(); }
      });
    }

    reset();
    hardPowerDown = io.has('rst') && io.level('rst') === 0;
    syncCard();

    const snapshot = () => ({
      ...picc.card, version, antenna: fieldOn(), poweredDown: hardPowerDown || Boolean(regs[R.command] & 0x10),
      cardState: picc.state(), selected: picc.state() === 'active', command: commandName(), crypto1: crypto1(),
      ...picc.counts(), mifare: picc.classic(), transceives, unmodeled,
    });
    const commandName = () => Object.keys(CMD).find((name) => CMD[name] === command()) ?? 'reserved';
    return {
      state: () => snapshot(),
      publish: () => ({ kind: 'rfid', data: publishedData(RFID_OUTPUTS, snapshot()) }),
      power(on) {
        cancelRf(); timerStop(); spi = null; picc.off();
        if (on) { reset(); hardPowerDown = io.has('rst') && io.level('rst') === 0; syncCard(); }
        else if (io.has('irq')) io.drive('irq', null);
        io.mark();
      },
      actions: { set(args) {
        picc.set(args);
        syncCard();
        io.emit('card', { ...picc.card });
        io.mark();
      } },
    };
  },
};
