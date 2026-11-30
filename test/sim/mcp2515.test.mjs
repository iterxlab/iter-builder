/**
 * [INPUT]: 真实 McuPort、电路合同与外设世界；测试自己推进时钟、自己当 MCU，按 MCP2515 SPI 指令（DS20001801J 表 12-1）驱动。
 * [OUTPUT]: MCP2515 离线回归：复位值与 xEh/xFh 别名、x 复位值的读、配置模式专属寄存器、BIT MODIFY 只对阴影寄存器有效、位时序（mcp_can 与 arduino-CAN 的 CNF 表）、
 *           帧时长（手算的全零帧与独立长除法 CRC 的参考实现）、TXREQ/TXnIF/INT、仲裁与 MLOA/单发模式、ABAT、接收滤波器/掩码/数据字节过滤、BUKT 滚存与 RXnOVR、
 *           READ RX BUFFER 清标志、READ STATUS / RX STATUS、模式切换等待发送、环回、只听、睡眠唤醒、frame 动作校验、未建模指令。
 * [POS]: test/sim 中无需工具链的 MCP2515 模型行为测试；预期值按数据手册与 CAN 2.0B 独立算出，不从模型输出回填。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { canFrameBits, canFrameProblem, mcp2515 } from '../../src/sim/devices/net/mcp2515.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

const CANSTAT = 0x0e; const CANCTRL = 0x0f; const CNF3 = 0x28; const CANINTE = 0x2b; const CANINTF = 0x2c; const EFLG = 0x2d;
const TXB0 = 0x30; const TXB1 = 0x40; const RXB0 = 0x60; const RXB1 = 0x70;

async function chip(params = {}, pins = {}) {
  let t = 0;
  const port = new McuPort({ engine: 'fake', caps: ['spi', 'gpio-in', 'gpio-out'], resolve: (pin) => pin,
    hw: { nowUs: () => t, input() {}, spiIndex: () => 0, boot() {}, halt() {}, idleTo() {} }, buses: { spi: 1 } });
  port.powered = true;
  const events = [];
  const w = createWorld({
    circuit: await loadCircuit({ devices: [{ id: 'can', type: 'mcp2515', pins: { mosi: 'M', sck: 'S', cs: 'C', miso: 'I', int: 'N', ...pins }, oscillatorHz: 8e6, ...params }] }),
    port, onEvent: (e) => events.push(e),
  });
  port.driver('C', 1, null);
  const bus = port.spiBus('S', 'M');
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  const txn = (bytes, mode = 0) => { port.driver('C', 0, null); const back = bytes.map((b) => bus.transfer(b, { mode, duplex: true })); port.driver('C', 1, null); return back; };
  const read = (addr, n = 1) => txn([0x03, addr, ...new Array(n).fill(0)]).slice(2);
  const write = (addr, ...values) => txn([0x02, addr, ...values]);
  const modify = (addr, mask, value) => txn([0x05, addr, mask, value]);
  const state = () => w.report().can.state;
  const inject = (frame) => { w.send({ device: 'can', action: 'frame', ...frame }); w.pump(); };
  const unmodeled = () => events.filter((e) => e.kind === 'unmodeled').map((e) => e.data.reason);
  const intLevel = () => port.level('N');
  return { port, w, t: () => t, advance, txn, read, write, modify, state, inject, events, unmodeled, intLevel };
}

/* RESET、等 OST（8 MHz：128 × 125 ns = 16 µs）、500 kbit/s（mcp_can 的 MCP_8MHz_500kBPS_CFG1..3 = 00/D1/81） */
function setup(c, { cnf = [0x81, 0xd1, 0x00], mode = 0x00 } = {}) {
  c.txn([0xc0]); c.advance(16);
  c.write(CNF3, ...cnf);
  for (const base of [0x00, 0x04, 0x08, 0x10, 0x14, 0x18]) c.write(base, 0, 0, 0, 0);
  for (const b of [TXB0, TXB1, 0x50]) c.write(b + 1, ...new Array(13).fill(0));
  c.write(CANINTE, 0x03);
  c.write(CANCTRL, mode);
}
/* 标准 ID → SIDH/SIDL；扩展 ID → SIDH/SIDL(EXIDE)/EID8/EID0（寄存器 3-3..3-6） */
const stdId = (id) => [id >> 3, (id & 7) << 5, 0, 0];
const extId = (id) => { const sid = Math.floor(id / 2 ** 18); const eid = id % 2 ** 18; return [sid >> 3, ((sid & 7) << 5) | 0x08 | (eid >> 16), (eid >> 8) & 0xff, eid & 0xff]; };

test('mcp2515: reset values, CANSTAT/CANCTRL aliases, x registers and filters read 0 outside configuration mode', async () => {
  const c = await chip();
  c.advance(16);
  // Table 11-2: CANSTAT 100- 000-, CANCTRL 1000 0111; both at every xEh / xFh.
  assert.deepEqual(c.read(0x1e), [0x80]);
  assert.deepEqual(c.read(0x7f), [0x87]);
  assert.deepEqual(c.read(CNF3, 3), [0, 0, 0]);
  assert.equal(c.unmodeled().length, 0);
  c.read(0x31);
  assert.deepEqual(c.unmodeled(), ['read of a register whose reset value is unknown (x) and that was not written since']);
  c.write(0x00, 0xab, 0xff);
  assert.deepEqual(c.read(0x00, 2), [0xab, 0xeb], 'RXF0SIDL: bits 4 and 2 unimplemented');
  c.write(CANCTRL, 0x00);
  assert.deepEqual(c.read(CANSTAT), [0x00], 'normal mode');
  assert.deepEqual(c.read(0x00, 2), [0, 0], 'Register 4-10 note 1: filters read 0 outside configuration mode');
  c.write(CNF3, 0x05);
  assert.equal(c.state().ignored, 1, 'CNF3 only writable in configuration mode');
  assert.deepEqual(c.read(CNF3), [0x00]);
  c.read(0x80);
  assert.equal(c.unmodeled().at(-1), 'read outside the Table 11-1 register map');
  c.txn([0x50]);
  assert.equal(c.unmodeled().at(-1), 'instruction not in Table 12-1');
});

test('mcp2515: SPI during the oscillator start-up timer is reported', async () => {
  const c = await chip();
  c.advance(16);
  c.txn([0xc0]);
  c.advance(10);
  c.read(CANSTAT);
  assert.deepEqual(c.unmodeled(), ['SPI during the oscillator start-up timer (128 TOSC after reset, section 8.1)']);
  c.advance(6);
  c.read(CANSTAT);
  assert.equal(c.unmodeled().length, 1);
});

test('mcp2515: bit timing from CNF1..3 (TQ = 2(BRP+1)/FOSC, PS2 by BTLMODE)', async () => {
  const c = await chip();
  const timing = (cnf) => { c.txn([0xc0]); c.advance(16); c.write(CNF3, ...cnf); return c.state(); };
  // mcp_can MCP_8MHz_500kBPS: CNF1 00, CNF2 D1 (PS1 3, PropSeg 2), CNF3 81 (PS2 2): 8 TQ × 250 ns = 2 µs, sample at 6/8.
  let s = timing([0x81, 0xd1, 0x00]);
  assert.equal(s.bitrate, 500000); assert.equal(s.samplePointPct, 75); assert.equal(s.bitTiming.tqPerBit, 8); assert.equal(s.bitTiming.sam, true);
  // mcp_can MCP_8MHz_125kBPS: CNF1 81 (SJW 3, BRP 1 → 500 ns), CNF2 E5 (PS1 5, PropSeg 6), CNF3 83 (PS2 4): 16 TQ = 8 µs, sample 12/16.
  s = timing([0x83, 0xe5, 0x81]);
  assert.equal(s.bitrate, 125000); assert.equal(s.samplePointPct, 75); assert.equal(s.bitTiming.sjw, 3);
  // arduino-CAN 8 MHz 500 kbit/s: CNF1 00, CNF2 90, CNF3 02: 1 + 1 + 3 + 3 = 8 TQ, sample 5/8.
  s = timing([0x02, 0x90, 0x00]);
  assert.equal(s.bitrate, 500000); assert.equal(s.samplePointPct, 62.5);
  // BTLMODE 0: PS2 = max(PS1, IPT 2); CNF2 08 → PS1 2, PropSeg 1, PS2 2: 6 TQ.
  s = timing([0x07, 0x08, 0x00]);
  assert.equal(s.bitTiming.ps2, 2); assert.equal(s.bitTiming.tqPerBit, 6); assert.equal(s.bitTiming.valid, true);
  // BTLMODE 1 with PHSEG2 0 → PS2 1 TQ: violates section 5.5.
  s = timing([0x00, 0x80, 0x00]);
  assert.equal(s.bitTiming.valid, false);
});

/* 独立参考：CAN 2.0B 的 CRC 以多项式长除法计算（位串后补 15 个 0 再除），与模型的移位寄存器写法不同 */
function referenceBits(frame) {
  const bits = [0];
  const push = (v, n) => { for (let i = n - 1; i >= 0; i--) bits.push(Math.floor(v / 2 ** i) % 2); };
  if (frame.ext) { push(Math.floor(frame.id / 2 ** 18), 11); bits.push(1, 1); push(frame.id % 2 ** 18, 18); bits.push(frame.rtr ? 1 : 0, 0, 0); }
  else { push(frame.id, 11); bits.push(frame.rtr ? 1 : 0, 0, 0); }
  push(frame.dlc, 4);
  for (const b of frame.rtr ? [] : frame.data) push(b, 8);
  const poly = [1, 1, 0, 0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1]; // x^15 + x^14 + x^10 + x^8 + x^7 + x^4 + x^3 + 1
  const work = [...bits, ...new Array(15).fill(0)];
  for (let i = 0; i < bits.length; i++) if (work[i]) for (let j = 0; j < 16; j++) work[i + j] ^= poly[j];
  const all = [...bits, ...work.slice(bits.length)];
  let out = 0; let run = 0; let prev = -1;
  for (const b of all) {
    out++;
    run = b === prev ? run + 1 : 1; prev = b;
    if (run === 5) { out++; prev = 1 - b; run = 1; }
  }
  return out + 10;
}

test('mcp2515: frame length = stuffed SOF..CRC + CRC delimiter + ACK + EOF', () => {
  // All-zero standard frame (ID 0, DLC 0): 19 zero bits and a zero CRC = 34 zeros, a stuff bit after every fifth → 6, plus 10 = 50.
  assert.equal(canFrameBits({ id: 0, ext: false, rtr: false, dlc: 0, data: [] }).bits, 50);
  for (const frame of [
    { id: 0x123, ext: false, rtr: false, dlc: 2, data: [0xde, 0xad] },
    { id: 0x7ff, ext: false, rtr: true, dlc: 8, data: [] },
    { id: 0x18daf110, ext: true, rtr: false, dlc: 8, data: [0, 0xff, 0x55, 0xaa, 1, 2, 3, 4] },
    { id: 0x1fffffff, ext: true, rtr: false, dlc: 0, data: [] },
  ]) assert.equal(canFrameBits(frame).bits, referenceBits(frame), JSON.stringify(frame));
});

test('mcp2515: transmission clears TXREQ at the end of EOF, sets TX0IF and pulls INT low', async () => {
  const c = await chip();
  c.advance(16); setup(c);
  c.write(CANINTE, 0x04);
  c.write(TXB0 + 1, ...stdId(0), 0x00);
  const t0 = c.t();
  c.modify(TXB0, 0x08, 0x08);
  assert.deepEqual(c.read(TXB0), [0x08]);
  assert.equal(c.intLevel(), 1);
  // 50 bits × 2 µs.
  c.advance(t0 + 99 - c.t());
  assert.deepEqual(c.read(TXB0), [0x08]);
  c.advance(1);
  assert.deepEqual(c.read(TXB0), [0x00]);
  assert.deepEqual(c.read(CANINTF), [0x04]);
  assert.equal(c.intLevel(), 0);
  assert.deepEqual(c.read(CANSTAT), [0x06], 'ICOD 011 = TXB0');
  assert.deepEqual(c.state().lastSent, { id: 0, ext: false, rtr: false, dlc: 0, data: '', buffer: 0, at: (t0 + 100) / 1000 });
  c.modify(CANINTF, 0x04, 0x00);
  assert.equal(c.intLevel(), 1);
});

test('mcp2515: priority by TXP then buffer number; READ STATUS bits', async () => {
  const c = await chip();
  c.advance(16); setup(c);
  c.write(TXB0 + 1, ...stdId(0x10), 0x00); c.write(TXB1 + 1, ...stdId(0x20), 0x00); c.write(0x51, ...stdId(0x30), 0x00);
  // Hold the bus with an injected frame so all three are queued together.
  c.inject({ id: 0x700 });
  c.write(TXB0, 0x0b); c.write(TXB1, 0x08); c.write(0x50, 0x0b);
  // Figure 12-8: bit 2 TXB0 TXREQ, bit 4 TXB1 TXREQ, bit 6 TXB2 TXREQ.
  assert.deepEqual(c.txn([0xa0, 0, 0]).slice(1), [0x54, 0x54], 'repeated while clocked');
  c.advance(2000);
  // TXB0 and TXB2 both TXP 11: the higher buffer number goes first (section 3.2), then TXB0, then TXB1.
  assert.deepEqual(c.state().sent.map((f) => f.id), [0x30, 0x10, 0x20]);
  assert.deepEqual(c.txn([0xa0, 0]).slice(1), [0xa9], 'TX0IF, TX1IF, TX2IF and RX0IF of the injected frame');
});

test('mcp2515: losing arbitration sets MLOA and retries; one-shot mode aborts instead', async () => {
  for (const oneShot of [false, true]) {
    const c = await chip();
    c.advance(16); setup(c, { mode: oneShot ? 0x08 : 0x00 });
    c.write(TXB0 + 1, ...stdId(0x200), 0x00);
    c.inject({ id: 0x300 });
    c.inject({ id: 0x100, data: '01' });
    c.write(TXB0, 0x08);
    c.advance(2000);
    const ctrl = c.read(TXB0)[0];
    if (oneShot) {
      assert.equal(ctrl, 0x60, 'ABTF + MLOA, TXREQ cleared (section 3.6 note 2)');
      assert.equal(c.state().sentCount, 0);
    } else {
      assert.equal(ctrl, 0x20, 'MLOA stays set after the successful retry');
      assert.equal(c.state().sentCount, 1);
    }
  }
});

test('mcp2515: ABAT aborts pending buffers with ABTF; clearing TXREQ aborts without it', async () => {
  const c = await chip();
  c.advance(16); setup(c);
  c.write(TXB0 + 1, ...stdId(1), 0x00); c.write(TXB1 + 1, ...stdId(2), 0x00);
  c.inject({ id: 0x700 });
  c.write(TXB0, 0x08); c.write(TXB1, 0x08);
  c.modify(TXB1, 0x08, 0x00);
  c.modify(CANCTRL, 0x10, 0x10);
  assert.deepEqual([c.read(TXB0)[0], c.read(TXB1)[0]], [0x40, 0x00]);
  c.write(TXB0, 0x08);
  assert.deepEqual(c.read(TXB0), [0x40], 'requests while ABAT = 1 are aborted');
  c.modify(CANCTRL, 0x10, 0x00);
  c.write(TXB0, 0x08);
  c.advance(2000);
  assert.equal(c.state().sentCount, 1);
});

test('mcp2515: filters and masks, data-byte filtering, FILHIT, READ RX BUFFER clears RXnIF', async () => {
  const c = await chip();
  c.advance(16);
  c.txn([0xc0]); c.advance(16);
  c.write(CNF3, 0x81, 0xd1, 0x00);
  // RXM0: all 11 SID bits + data byte 0 (EID15..8); RXF0 std 0x100 data0 0x5A, RXF1 std 0x101 (no data match needed: data0 0x00).
  c.write(0x20, 0xff, 0xe0, 0xff, 0x00);
  c.write(0x00, ...[0x100 >> 3, 0x00, 0x5a, 0x00]);
  c.write(0x04, ...[0x101 >> 3, 0x20, 0x00, 0x00]);
  // RXM1: all 29 bits; RXF2 extended 0x18DAF110, RXF3..5 extended 0.
  c.write(0x24, 0xff, 0xe3, 0xff, 0xff);
  c.write(0x08, ...extId(0x18daf110));
  for (const base of [0x10, 0x14, 0x18]) c.write(base, 0, 0x08, 0, 0);
  c.write(CANINTE, 0x03);
  c.write(CANCTRL, 0x00);
  c.inject({ id: 0x100, data: '5a01' });
  c.advance(1000);
  assert.deepEqual(c.read(CANINTF), [0x01]);
  assert.equal(c.intLevel(), 0);
  assert.deepEqual(c.read(RXB0), [0x00], 'FILHIT0 = 0');
  // READ RX BUFFER 1001 0000: from RXB0SIDH; SIDL = SID2..0, SRR 0, IDE 0.
  assert.deepEqual(c.txn([0x90, 0, 0, 0, 0, 0, 0, 0]).slice(1), [0x20, 0x00, 0x00, 0x00, 0x02, 0x5a, 0x01]);
  assert.deepEqual(c.read(CANINTF), [0x00], 'RX0IF cleared when CS rose');
  assert.equal(c.intLevel(), 1);
  c.inject({ id: 0x100, data: '5b01' });
  c.inject({ id: 0x200 });
  c.advance(2000);
  assert.equal(c.state().dropped, 2, 'data byte 0 mismatch and SID mismatch');
  c.inject({ id: 0x101, data: '00' });
  c.advance(1000);
  assert.deepEqual(c.read(RXB0), [0x01], 'FILHIT0 = 1');
  // RX STATUS: 01 message in RXB0, standard data frame, RXF1.
  assert.deepEqual(c.txn([0xb0, 0]).slice(1), [0x41]);
  c.inject({ id: 0x18daf110, ext: true, rtr: true, dlc: 3 });
  c.advance(1000);
  assert.deepEqual(c.read(RXB1, 6), [0x0a | 0x08 | 0x00, ...extId(0x18daf110).map((b, i) => (i === 1 ? b | 0x10 : b)), 0x43], 'RXRTR, FILHIT 010; SRR received recessive; DLC RTR + 3');
  // RX STATUS with both buffers full reflects RXB0 in bits 4:0.
  assert.deepEqual(c.txn([0xb0, 0]).slice(1), [0xc1]);
  c.modify(CANINTF, 0x01, 0);
  assert.deepEqual(c.txn([0xb0, 0]).slice(1), [0x80 | 0x18 | 0x02], 'RXB1, extended remote frame, RXF2');
  assert.equal(c.unmodeled().length, 0);
});

test('mcp2515: BUKT rollover into RXB1 (FILHIT 000, RX STATUS 110) and RXnOVR with ERRIF', async () => {
  const c = await chip();
  c.advance(16); setup(c);
  c.write(CANCTRL, 0x80);
  c.write(RXB0, 0x04);
  c.write(0x20, 0, 0, 0, 0);
  c.write(CANCTRL, 0x00);
  c.write(CANINTE, 0x23);
  c.inject({ id: 1 }); c.inject({ id: 2 }); c.inject({ id: 3 });
  c.advance(3000);
  assert.deepEqual(c.read(CANINTF), [0x23]);
  assert.deepEqual(c.read(RXB0), [0x06], 'BUKT + BUKT1 copy, FILHIT0 0');
  assert.deepEqual(c.read(RXB1), [0x00], 'FILHIT 000 = RXF0 rolled over');
  assert.deepEqual(c.read(EFLG), [0x80], 'RX1OVR');
  assert.deepEqual(c.read(CANSTAT), [0x02], 'ICOD 001: error interrupt has the highest priority');
  c.modify(CANINTF, 0x01, 0);
  assert.deepEqual(c.txn([0xb0, 0]).slice(1), [0x80 | 0x06]);
  assert.equal(c.state().overflows, 1);
});

test('mcp2515: mode change waits for the pending transmission; listen-only and loopback', async () => {
  const c = await chip();
  c.advance(16); setup(c);
  c.write(TXB0 + 1, ...stdId(0x55), 0x01, 0x99);
  c.write(TXB0, 0x08);
  c.write(CANCTRL, 0x80);
  assert.deepEqual(c.read(CANSTAT), [0x00], 'still normal while the message is on the bus');
  c.advance(1000);
  assert.deepEqual(c.read(CANSTAT), [0x80]);
  // Loopback: RXM = 11 on RXB0, the frame returns to RXB0.
  c.write(RXB0, 0x60);
  c.write(CANCTRL, 0x40);
  c.write(TXB0, 0x08);
  c.advance(1000);
  assert.deepEqual(c.read(CANINTF), [0x05]);
  assert.deepEqual(c.read(RXB0 + 1, 7).slice(0, 6), [0x55 >> 3, (0x55 & 7) << 5, 0, 0, 0x01, 0x99]);
  // Listen-only: no transmission, and filters do not apply.
  c.write(CANINTF, 0);
  c.write(CANCTRL, 0x60);
  c.write(TXB1 + 1, ...stdId(0x66), 0x00);
  c.write(TXB1, 0x08);
  c.inject({ id: 0x321, data: [7] });
  c.advance(2000);
  assert.deepEqual(c.read(TXB1), [0x08], 'listen-only does not transmit');
  assert.deepEqual(c.read(CANINTF), [0x01]);
});

test('mcp2515: sleep; bus activity wakes into listen-only after the OST and the waking frame is dropped', async () => {
  const c = await chip();
  c.advance(16); setup(c);
  c.write(CANINTE, 0x41);
  c.write(CANCTRL, 0x20);
  assert.deepEqual(c.read(CANSTAT), [0x20]);
  c.inject({ id: 0x10 });
  c.advance(15);
  assert.deepEqual(c.read(CANSTAT), [0x24], 'still asleep, WAKIF pending (ICOD 010)');
  assert.equal(c.intLevel(), 0);
  c.advance(1000);
  assert.deepEqual(c.read(CANSTAT), [0x64]);
  assert.deepEqual(c.read(CANINTF), [0x40], 'the frame that woke the device is not received');
  // MCU wake: WAKIF set by SPI with WAKIE = 1.
  c.write(CANINTF, 0); c.write(CANCTRL, 0x20);
  c.modify(CANINTF, 0x40, 0x40);
  c.advance(16);
  assert.deepEqual(c.read(CANSTAT).map((v) => v >> 5), [3]);
});

test('mcp2515: BIT MODIFY acts as a byte write on registers outside Table 11-1 shading', async () => {
  const c = await chip();
  c.advance(16); setup(c);
  c.write(TXB0 + 6, 0xf0);
  c.modify(TXB0 + 6, 0x0f, 0x05);
  assert.deepEqual(c.read(TXB0 + 6), [0x05], 'mask forced to FFh');
  c.write(CANINTE, 0xf0);
  c.modify(CANINTE, 0x0f, 0x05);
  assert.deepEqual(c.read(CANINTE), [0xf5]);
});

test('mcp2515: RXnBF pins and the frame action validation', async () => {
  const c = await chip({}, { rx0bf: 'B0', rx1bf: 'B1' });
  c.advance(16); setup(c);
  assert.equal(c.port.level('B0'), null, 'BnBFE = 0: high impedance');
  c.write(0x0c, 0x3c);
  assert.deepEqual([c.port.level('B0'), c.port.level('B1')], [1, 1], 'digital output 1');
  c.write(0x0c, 0x0f);
  c.write(CANCTRL, 0x80); c.write(RXB0, 0x60); c.write(CANCTRL, 0x00);
  c.inject({ id: 5 });
  c.advance(1000);
  assert.deepEqual([c.port.level('B0'), c.port.level('B1')], [0, 1]);
  assert.match(canFrameProblem({ id: 0x800 }), /0x7ff/);
  assert.equal(canFrameProblem({ id: 0x800, ext: true, data: '0102' }), null);
  assert.match(canFrameProblem({ id: 1, rtr: true, data: '01' }), /remote/);
  assert.match(canFrameProblem({ id: 1, data: '010203040506070809' }), /8 bytes/);
  assert.match(canFrameProblem({ id: 1, dlc: 2, data: '01' }), /needs 2/);
  assert.equal(mcp2515.validate.frame({ device: 'can', action: 'frame', at: 0, id: 1 }), null);
  await assert.rejects(loadCircuit({ devices: [{ id: 'x', type: 'mcp2515', pins: { mosi: 'M', sck: 'S', cs: 'C' } }] }), /oscillatorHz/);
});

test('mcp2515: injected frame at a different bit rate is not received', async () => {
  const c = await chip();
  c.advance(16); setup(c);
  c.write(CANCTRL, 0x80); c.write(RXB0, 0x60); c.write(CANCTRL, 0x00);
  c.inject({ id: 5, bitrate: 250000 });
  c.inject({ id: 6, bitrate: 504000 });
  c.advance(3000);
  assert.deepEqual(c.state().received.map((f) => f.id), [6], '0.8% off is within the 1.7% tolerance');
  assert.equal(c.unmodeled().length, 1);
});
