/**
 * [INPUT]: 真实 McuPort、电路合同与外设世界；测试自己推进时钟、自己当 MCU，按 MFRC522 1.4.12 的寄存器调用顺序驱动 SPI。
 * [OUTPUT]: MFRC522 离线回归：uid 的 pattern 描述与引擎校验同源、SPI 读写约定与复位值、CRC_A、定时器超时（库的 25 ms）、REQA/WUPA 与 ATQA、防冲突与 SELECT（单/双级联、RxAlign 位对齐）、
 *           ACTIVE 收 REQA 回 IDLE、HLTA 进 HALT、天线关无应答、NRSTPD 硬掉电、换卡、未建模命令；MIFARE Classic：MFAuthent（MFCrypto1On、IdleIRq / 失败时 TimerIRq、WrErr、7 字节 UID 取末级）、
 *           READ（尾块隐藏密钥 A）、两步 WRITE 的 4 位 ACK、厂商块与扇区外 NAK、运输配置下密钥 B 认证后拒绝访问、加密开关两端不一致不应答。
 * [POS]: test/sim 中无需工具链的 MFRC522 模型行为测试；取舍依据见 src/sim/devices/input/mfrc522.mjs 文件头。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { MFRC522, UID_PATTERN, crcA } from '../../src/sim/devices/input/mfrc522.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const R = MFRC522.reg;
const CMD = MFRC522.command;
const MS = 1000;

async function reader(params = {}, pins = {}) {
  let t = 0;
  const port = new McuPort({ engine: 'fake', caps: ['spi', 'gpio-in', 'gpio-out'], resolve: (pin) => pin,
    hw: { nowUs: () => t, input() {}, spiIndex: () => 0, boot() {}, halt() {}, idleTo() {} }, buses: { spi: 1 } });
  port.powered = true;
  const events = [];
  const w = createWorld({
    circuit: await loadCircuit({ devices: [{ id: 'r', type: 'mfrc522', pins: { mosi: 'M', sck: 'S', cs: 'C', miso: 'I', ...pins }, ...params }] }),
    port, onEvent: (e) => events.push(e),
  });
  const bus = port.spiBus('S', 'M');
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  const txn = (bytes) => { port.driver('C', 0, null); const back = bytes.map((b) => bus.transfer(b, { mode: 0, duplex: true })); port.driver('C', 1, null); return back; };
  // PCD_ReadRegister / PCD_WriteRegister：地址在位 6..1，读时最高位 1
  const read = (reg) => txn([0x80 | (reg << 1), 0])[1];
  const write = (reg, ...values) => txn([reg << 1, ...values]);
  const readFifo = (n) => (n ? txn([...new Array(n).fill(0x80 | (R.fifoData << 1)), 0]).slice(1, n + 1) : []);
  /* PCD_Init 的软复位与寄存器设置 */
  const init = () => {
    write(R.command, CMD.softReset); advance(50 * MS);
    for (const [reg, value] of [[R.txMode, 0], [R.rxMode, 0], [R.modWidth, 0x26], [R.tMode, 0x80], [R.tPrescaler, 0xa9], [R.tReloadH, 0x03], [R.tReloadL, 0xe8], [R.txAsk, 0x40], [R.mode, 0x3d]]) write(reg, value);
    write(R.txControl, read(R.txControl) | 0x03);
  };
  /* PCD_CommunicateWithPICC(Transceive)：等 RxIRq|IdleIRq 或 TimerIRq */
  const transceive = (bytes, lastBits = 0, rxAlign = 0) => {
    write(R.command, CMD.idle); write(R.comIrq, 0x7f); write(R.fifoLevel, 0x80);
    write(R.fifoData, ...bytes); write(R.bitFraming, (rxAlign << 4) | lastBits);
    write(R.command, CMD.transceive); write(R.bitFraming, read(R.bitFraming) | 0x80);
    const start = t;
    for (;;) {
      advance(20);
      const irq = read(R.comIrq);
      if (irq & 0x30) {
        const n = read(R.fifoLevel);
        return { ok: true, us: t - start, error: read(R.error), data: readFifo(n), lastBits: read(R.control) & 7 };
      }
      if (irq & 0x01) return { ok: false, us: t - start };
      assert.ok(t - start < 40 * MS, 'neither RxIRq nor TimerIRq within 40 ms');
    }
  };
  const withCrc = (bytes) => [...bytes, ...crcA(bytes)];
  /* PICC_Select 的单张卡路径：每级先防冲突（NVB 0x20）再 SELECT（NVB 0x70） */
  const select = () => {
    const uid = []; let sak;
    for (const sel of [0x93, 0x95, 0x97]) {
      const anti = transceive([sel, 0x20]);
      assert.ok(anti.ok, 'anticollision answered');
      assert.equal(anti.data.length, 5);
      const answer = transceive(withCrc([sel, 0x70, ...anti.data]));
      assert.ok(answer.ok, 'select answered');
      assert.deepEqual(answer.data.slice(1), crcA([answer.data[0]]), 'SAK carries CRC_A');
      uid.push(...(anti.data[0] === 0x88 ? anti.data.slice(1, 4) : anti.data.slice(0, 4)));
      sak = answer.data[0];
      if (!(sak & 0x04)) break;
    }
    return { uid, sak };
  };
  const set = (args) => { w.send({ device: 'r', action: 'set', ...args }); w.pump(); };
  return { advance, read, write, txn, init, transceive, select, withCrc, events, port, set, state: () => w.report().r.state };
}

const setCard = (r, args) => r.set(args);

test('describes the SPI pins and the card inputs; CRC_A matches ISO/IEC 14443-3 (HLTA = 50 00 57 CD)', () => {
  const entry = describeDevices().find((d) => d.type === 'mfrc522');
  assert.deepEqual(entry.pins, ['mosi', 'sck', 'cs']);
  assert.deepEqual(entry.optionalPins, ['miso', 'rst', 'irq']);
  assert.deepEqual(entry.setParams.map((p) => p.name), ['present', 'uid', 'card']);
  assert.deepEqual(crcA([0x50, 0x00]), [0x57, 0xcd]);
});

test('the uid format is described as one pattern that the engine also enforces', async () => {
  const uid = describeDevices().find((d) => d.type === 'mfrc522').setParams.find((p) => p.name === 'uid');
  assert.deepEqual([uid.type, uid.pattern], ['string', UID_PATTERN]);
  const re = new RegExp(uid.pattern);
  assert.deepEqual(['04A1B2C3', '04112233445566', '0102030405060708090A', '88A1B2C3', '04A1B2', '04A1B2C3D5', '04A1B2CG'].map((v) => re.test(v)),
    [true, true, true, false, false, false, false]);
  await assert.rejects(loadCircuit({ devices: [{ id: 'r', type: 'mfrc522', pins: { mosi: 'M', sck: 'S', cs: 'C' }, uid: '88A1B2C3' }] }), /uid/);
  const r = await reader();
  assert.throws(() => r.set({ uid: '04A1B2' }), /uid/);
});

test('SPI reads the register at the previous address byte and writes every data byte to one address', async () => {
  const r = await reader();
  assert.equal(r.read(R.version), 0x92);
  assert.equal(r.read(R.command), 0x20, 'CommandReg reset value: RcvOff, Idle');
  assert.equal(r.read(R.txControl), 0x80);
  r.write(R.fifoData, 1, 2, 3);
  assert.equal(r.read(R.fifoLevel), 3);
  // Multi-byte read: each MOSI byte is the next address; the address byte itself returns 0.
  assert.deepEqual(r.txn([0x80 | (R.fifoData << 1), 0x80 | (R.fifoData << 1), 0x80 | (R.version << 1), 0]), [0, 1, 2, 0x92]);
  // CalcCRC with ModeReg preset 6363 (PCD_Init writes 0x3D).
  r.write(R.mode, 0x3d); r.write(R.fifoLevel, 0x80); r.write(R.fifoData, 0x50, 0x00); r.write(R.command, CMD.calcCrc);
  assert.equal(r.read(R.divIrq) & 0x04, 0x04);
  assert.deepEqual([r.read(R.crcResultL), r.read(R.crcResultH)], [0x57, 0xcd]);
  assert.equal((await reader({ version: '1.0' })).read(R.version), 0x91);
});

test('with no card the library timer (TPrescaler 0xA9, TReload 1000) raises TimerIRq after 25 ms', async () => {
  const r = await reader();
  r.init();
  assert.equal(r.state().antenna, true);
  const reqa = r.transceive([0x26], 7);
  assert.equal(reqa.ok, false);
  // (169 × 2 + 1) × 1001 / 13.56 MHz = 25.03 ms after the 9-bit short frame.
  assert.ok(reqa.us >= 25_000 && reqa.us <= 25_200, `timeout after ${reqa.us} µs`);
});

test('a 4-byte Classic 1K answers REQA, anticollision and SELECT; HLTA halts it until WUPA', async () => {
  const r = await reader({ present: true, uid: '04A1B2C3' });
  r.init();
  const reqa = r.transceive([0x26], 7);
  assert.deepEqual([reqa.ok, reqa.data, reqa.lastBits, reqa.error], [true, [0x04, 0x00], 0, 0]);
  // FDT (1172/fc) + 2-byte answer: well under one millisecond.
  assert.ok(reqa.us < 400, `ATQA after ${reqa.us} µs`);
  assert.equal(r.state().cardState, 'ready');
  const { uid, sak } = r.select();
  assert.deepEqual([uid, sak], [[0x04, 0xa1, 0xb2, 0xc3], 0x08]);
  assert.deepEqual([r.state().cardState, r.state().selected, r.state().selects], ['active', true, 1]);
  const halt = r.transceive(r.withCrc([0x50, 0x00]));
  assert.equal(halt.ok, false, 'HLTA has no answer: the library treats the timeout as success');
  assert.equal(r.state().cardState, 'halt');
  assert.equal(r.transceive([0x26], 7).ok, false, 'REQA does not wake a halted card');
  assert.deepEqual(r.transceive([0x52], 7).data, [0x04, 0x00], 'WUPA does');
  assert.deepEqual(r.events.filter((e) => e.kind === 'select').map((e) => e.data), [{ uid: '04A1B2C3', sak: 0x08 }]);
});

test('without HLTA a REQA in ACTIVE sends the card back to IDLE, so every other poll sees it', async () => {
  const r = await reader({ present: true, uid: '11223344' });
  r.init();
  r.transceive([0x26], 7); r.select();
  assert.equal(r.transceive([0x26], 7).ok, false);
  assert.equal(r.state().cardState, 'idle');
  assert.equal(r.transceive([0x26], 7).ok, true);
});

test('a 7-byte Ultralight cascades: ATQA 0x44, CL1 starts with the cascade tag, SAK 0x04 then 0x00', async () => {
  const r = await reader({ present: true, uid: '04112233445566', card: 'mifare-ultralight' });
  r.init();
  assert.deepEqual(r.transceive([0x26], 7).data, [0x44, 0x00]);
  const anti = r.transceive([0x93, 0x20]);
  assert.deepEqual(anti.data, [0x88, 0x04, 0x11, 0x22, 0x88 ^ 0x04 ^ 0x11 ^ 0x22]);
  r.transceive(r.withCrc([0x93, 0x70, ...anti.data]));
  const cl2 = r.transceive([0x95, 0x20]);
  assert.deepEqual(cl2.data, [0x33, 0x44, 0x55, 0x66, 0x33 ^ 0x44 ^ 0x55 ^ 0x66]);
  assert.deepEqual(r.transceive(r.withCrc([0x95, 0x70, ...cl2.data])).data[0], 0x00);
  assert.equal(r.state().cardState, 'active');
});

test('anticollision with known bits answers the rest of the UID, placed from RxAlign', async () => {
  const r = await reader({ present: true, uid: '04A1B2C3' });
  r.init();
  r.transceive([0x26], 7);
  // 12 known bits: 0x04 and the low nibble of 0xA1 (NVB = 0x34, TxLastBits = RxAlign = 4).
  const answer = r.transceive([0x93, 0x34, 0x04, 0x01], 4, 4);
  assert.deepEqual(answer.data, [0xa0, 0xb2, 0xc3, 0x04 ^ 0xa1 ^ 0xb2 ^ 0xc3]);
  assert.equal(answer.lastBits, 0);
  // Known bits that do not match: the card stays silent in READY (ISO/IEC 14443-3 6.5.3.2).
  assert.equal(r.transceive([0x93, 0x34, 0x04, 0x02], 4, 4).ok, false);
  assert.equal(r.state().cardState, 'ready');
});

test('antenna off, NRSTPD low and a changed card all behave like the hardware', async () => {
  const r = await reader({ present: true }, { rst: 'RST' });
  r.port.driver('RST', 1, null);
  r.init();
  r.write(R.txControl, 0x80);
  assert.equal(r.state().antenna, false);
  assert.equal(r.transceive([0x26], 7).ok, false, 'no field, no card');
  r.write(R.txControl, 0x83);
  assert.equal(r.transceive([0x26], 7).ok, true);
  r.port.driver('RST', 0, null);
  assert.deepEqual(r.txn([0x80 | (R.version << 1), 0]), [0xff, 0xff], 'hard power-down: SPI does not answer');
  r.port.driver('RST', 1, null);
  assert.equal(r.read(R.txControl), 0x80, 'the rising edge hard-resets the registers');
  r.init();
  setCard(r, { uid: '0A0B0C0D' });
  r.transceive([0x26], 7);
  assert.deepEqual(r.select().uid, [0x0a, 0x0b, 0x0c, 0x0d]);
  setCard(r, { present: false });
  assert.equal(r.transceive([0x52], 7).ok, false);
  // MIFARE READ before any authentication: the datasheets do not say what the card answers, so it is not modelled: no answer, counted.
  setCard(r, { present: true });
  r.transceive([0x26], 7); r.select();
  assert.equal(r.transceive(r.withCrc([0x30, 0x04])).ok, false);
  assert.equal(r.state().unmodeled, 1);
});

/* ================= MIFARE Classic：MFAuthent + READ / WRITE（MFRC522 10.3.1.9，MF1S50yyX/V1 Rev. 3.2） ================= */
/* PCD_Authenticate：FIFO 写 60h/61h、块号、6 字节密钥、4 字节 UID，命令 MFAuthent，等 IdleIRq 或 TimerIRq */
function authenticate(r, keyType, block, key, uid) {
  r.write(R.command, CMD.idle); r.write(R.comIrq, 0x7f); r.write(R.fifoLevel, 0x80);
  r.write(R.fifoData, keyType, block, ...key, ...uid); r.write(R.bitFraming, 0);
  r.write(R.command, CMD.mfAuthent);
  for (let waited = 0; waited < 40 * MS; waited += 20) {
    r.advance(20);
    const irq = r.read(R.comIrq);
    if (irq & 0x10) return { ok: true, crypto1: Boolean(r.read(R.status2) & 0x08) };
    if (irq & 0x01) return { ok: false, crypto1: Boolean(r.read(R.status2) & 0x08) };
  }
  throw new Error('MFAuthent: neither IdleIRq nor TimerIRq within 40 ms');
}
const KEY_FF = [0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
async function selectedCard(params = {}) {
  const r = await reader({ present: true, ...params });
  r.init();
  assert.ok(r.transceive([0x26], 7).ok);
  const { uid } = r.select();
  return { r, uid };
}

test('MFAuthent with the transport key A sets MFCrypto1On and IdleIRq; READ returns the block with CRC_A, the trailer hides key A', async () => {
  const { r, uid } = await selectedCard({ uid: 'DEADBEEF' });
  const a = authenticate(r, 0x60, 4, KEY_FF, uid);
  assert.deepEqual(a, { ok: true, crypto1: true });
  assert.equal(r.read(R.command) & 0x0f, CMD.idle, 'the command terminates by itself');
  const data = r.transceive(r.withCrc([0x30, 4]));
  assert.ok(data.ok);
  assert.deepEqual(data.data, r.withCrc(new Array(16).fill(0)));
  const trailer = r.transceive(r.withCrc([0x30, 7]));
  // Key A reads as zeros; transport access bytes FF 07 80, byte 9 (not given by the datasheet) 00; key B readable in this configuration.
  assert.deepEqual(trailer.data.slice(0, 16), [0, 0, 0, 0, 0, 0, 0xff, 0x07, 0x80, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  assert.deepEqual(r.state().mifare, { authenticated: { sector: 1, key: 'A' }, auths: 1, blockReads: 2, blockWrites: 0 });
  assert.equal(r.state().unmodeled, 0);
});

test('WRITE is two steps with 4-bit ACKs (RxLastBits 4); the manufacturer block and other sectors answer NAK 4h', async () => {
  const { r, uid } = await selectedCard();
  assert.ok(authenticate(r, 0x60, 1, KEY_FF, uid).ok);
  const step1 = r.transceive(r.withCrc([0xa0, 1]));
  assert.deepEqual([step1.data, step1.lastBits], [[0x0a], 4], 'ACK Ah, four bits');
  const payload = Array.from({ length: 16 }, (_, i) => i + 1);
  const step2 = r.transceive(r.withCrc(payload));
  assert.deepEqual([step2.data, step2.lastBits], [[0x0a], 4]);
  assert.deepEqual(r.transceive(r.withCrc([0x30, 1])).data, r.withCrc(payload));
  const block0 = r.transceive(r.withCrc([0xa0, 0]));
  assert.deepEqual([block0.data, block0.lastBits], [[0x04], 4], 'manufacturer block is read-only');
  const otherSector = r.transceive(r.withCrc([0x30, 8]));
  assert.deepEqual([otherSector.data, otherSector.lastBits], [[0x04], 4], 'outside the authenticated sector');
  assert.equal(r.state().mifare.blockWrites, 1);
});

test('a wrong key or UID: no answer to {nR}{aR}, MFAuthent ends on TimerIRq, MFCrypto1On stays 0 and the card leaves ACTIVE', async () => {
  const { r, uid } = await selectedCard();
  assert.deepEqual(authenticate(r, 0x60, 4, [1, 2, 3, 4, 5, 6], uid), { ok: false, crypto1: false });
  assert.equal(r.read(R.command) & 0x0f, CMD.mfAuthent, 'the command does not terminate by itself');
  assert.equal(r.state().cardState, 'idle');
  assert.ok(r.transceive([0x26], 7).ok); r.select();
  assert.equal(authenticate(r, 0x60, 4, KEY_FF, [0, 0, 0, 0]).ok, false, 'wrong serial number');
  assert.equal(r.state().unmodeled, 0);
});

test('transport configuration: key B is readable, so authenticating with key B refuses every access (Table 8 footnote)', async () => {
  const { r, uid } = await selectedCard();
  assert.ok(authenticate(r, 0x61, 4, KEY_FF, uid).ok);
  assert.deepEqual(r.transceive(r.withCrc([0x30, 4])).data, [0x04]);
  assert.deepEqual(r.transceive(r.withCrc([0xa0, 4])).data, [0x04]);
});

test('7-byte UID: MFAuthent uses the last cascade level; Crypto1 must be on for both ends; writing FIFO during MFAuthent sets WrErr', async () => {
  const { r, uid } = await selectedCard({ uid: '04112233445566' });
  assert.equal(uid.length, 7);
  assert.ok(authenticate(r, 0x60, 4, KEY_FF, uid.slice(3)).ok);
  // PCD_StopCrypto1 before PICC_HaltA: the authenticated card cannot decode a plain frame
  r.write(R.status2, r.read(R.status2) & ~0x08);
  assert.equal(r.read(R.status2) & 0x08, 0);
  r.write(R.status2, 0x08);
  assert.equal(r.read(R.status2) & 0x08, 0, 'software cannot set MFCrypto1On');
  assert.equal(r.transceive(r.withCrc([0x30, 4])).ok, false);
  assert.equal(r.state().unmodeled, 1);
  // FIFO access while MFAuthent runs
  r.write(R.command, CMD.idle); r.write(R.fifoLevel, 0x80);
  r.write(R.fifoData, 0x60, 4, ...KEY_FF, ...uid.slice(3)); r.write(R.command, CMD.mfAuthent);
  r.write(R.fifoData, 0x00);
  assert.equal(r.read(R.error) & 0x80, 0x80);
});
