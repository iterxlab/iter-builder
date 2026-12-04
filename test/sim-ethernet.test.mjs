/**
 * [INPUT]: 依赖 WIZnet W5500（src/sim/devices/net/w5500.mjs）、Microchip ENC28J60（src/sim/devices/net/enc28j60.mjs）、
 *          虚拟网络层原语（packets/dhcp/mqtt-codec/ethernet-lan）与真实 McuPort + createWorld；测试期内临时登记 DEVICE_TYPES，结束后撤回。
 * [OUTPUT]: W5500 与 ENC28J60 的完整离线回归：目录/观测/参数与动作校验、W5500 SPI VDM/FDM1/2/4 帧协议、VERSIONR/PHYCFGR/软硬复位/8-Socket 隔离与环形缓冲回绕、
 *           W5500 经虚拟网络对端的 DHCP/DNS/NTP/UDP/TCP-Echo/HTTP（含超过 RX 缓冲的窗口流控）/MQTT/TLS 拒绝与 TCP Server 应答 request 动作；
 *           ENC28J60 SPI 操作码（RCR/RBM/WCR/WBM/BFS/BFC/SRC）、Bank 0..3 切换、MAC/MII 哑字节、MII PHY 读写与链路状态、硬件 DMA、
 *           以太网帧 + 6 字节接收状态向量 + CRC-32 FCS、ERX 环形回绕与溢出、ARP/DHCP/ICMP/DNS/UDP/TCP/HTTP/MQTT 与主动 request 互通。
 * [POS]: test/ 根下有线以太网 SPI 控制器专项测试套件（npm test 自动发现运行）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test, { after, before } from 'node:test';
import { DEVICE_TYPES } from '../src/sim/devices/index.mjs';
import { DHCP, DHCP_CLIENT_PORT, DHCP_SERVER_PORT, dhcpClientMessage, leaseOf, parseDhcp } from '../src/sim/devices/net/dhcp.mjs';
import enc28j60Default, { ENC28J60, enc28j60, ethernetCrc32 } from '../src/sim/devices/net/enc28j60.mjs';
import { ETHERNET_HOST_MAC } from '../src/sim/devices/net/ethernet-lan.mjs';
import { connectPacket, decodeServerPacket, PACKET, publishPacket, subscribePacket } from '../src/sim/devices/net/mqtt-codec.mjs';
import {
  arpFrame, dnsQuery, dnsReply, ETH, icmpEchoRequest, ipBytes, ipText, ipv4Frame, parseFrame, parseTcp, parseUdp,
  PROTO, TCP_FLAG as F, tcpPayload, udpPayload,
} from '../src/sim/devices/net/packets.mjs';
import w5500Default, { W5500, w5500 } from '../src/sim/devices/net/w5500.mjs';
import { LAN_CLIENT_ADDRESS } from '../src/sim/devices/net/wifi.mjs';
import { loadCircuit } from '../src/sim/world/circuit.mjs';
import { McuPort } from '../src/sim/world/port.mjs';
import { createWorld } from '../src/sim/world/world.mjs';

const tempRegistered = [];
before(() => {
  for (const def of [w5500, enc28j60]) {
    if (!DEVICE_TYPES.has(def.type)) {
      DEVICE_TYPES.set(def.type, def);
      tempRegistered.push(def.type);
    }
  }
});
after(() => {
  for (const type of tempRegistered) DEVICE_TYPES.delete(type);
  tempRegistered.length = 0;
});

const PINS = { mosi: 'D11', miso: 'D12', sck: 'D13', cs: 'D10', rst: 'D9', int: 'D2' };

async function spiFixture(type, params = {}, wiring = PINS) {
  let now = 0;
  const port = new McuPort({
    engine: 'fixture', caps: ['spi', 'gpio-in', 'gpio-out', 'edges'], resolve: (pin) => pin,
    hw: { nowUs: () => now, input() {}, spiIndex: () => 0 }, buses: { spi: 1 },
  });
  port.powered = true;
  const events = [];
  const circuit = await loadCircuit({ devices: [{ id: 'eth', type, pins: wiring, ...params }] });
  const w = createWorld({ circuit, port, onEvent: (e) => events.push(e) });
  const drive = (pin, level) => port.driver(wiring[pin], level, null);
  const level = (pin) => port.level(wiring[pin]);
  drive('cs', 1);
  if (wiring.rst) drive('rst', 1);
  drive('sck', 0);
  const bus = port.spiBus(wiring.sck, wiring.mosi);
  const byte = (value, mode = 0) => bus.transfer(value, { mode, duplex: true });
  function txn(bytes, mode = 0) {
    drive('cs', 0);
    const out = bytes.map((b) => byte(b, mode));
    drive('cs', 1);
    return out;
  }
  function bitbang(bytes, cpol = 0) {
    drive('sck', cpol);
    drive('cs', 0);
    const out = [];
    for (const val of bytes) {
      let miso = 0;
      for (let bit = 7; bit >= 0; bit--) {
        if (cpol === 0) {
          drive('mosi', (val >> bit) & 1);
          drive('sck', 1);
          miso = (miso << 1) | (level('miso') === 1 ? 1 : 0);
          drive('sck', 0);
        } else {
          drive('sck', 0);
          drive('mosi', (val >> bit) & 1);
          drive('sck', 1);
          miso = (miso << 1) | (level('miso') === 1 ? 1 : 0);
        }
      }
      out.push(miso);
    }
    drive('cs', 1);
    drive('sck', 0);
    return out;
  }
  function advance(us) {
    const end = now + us;
    while (port.nextDueUs() <= end) { now = port.nextDueUs(); port.fireDue(); }
    now = end;
  }
  return {
    port, w, events, drive, level, byte, txn, bitbang, advance,
    state: () => w.report().eth.state,
    send(args) { w.send({ device: 'eth', ...args }); w.pump(); },
  };
}

/* ---------------- W5500 SPI 辅助函数 ---------------- */
function w5500Helpers(f) {
  const ctrl = (bsb, rw, om = 0) => ((bsb & 0x1f) << 3) | ((rw & 1) << 2) | (om & 3);
  const read = (bsb, addr, len = 1, om = 0) => f.txn([(addr >> 8) & 0xff, addr & 0xff, ctrl(bsb, 0, om), ...Array(len).fill(0x00)]).slice(3);
  const write = (bsb, addr, bytes, om = 0) => f.txn([(addr >> 8) & 0xff, addr & 0xff, ctrl(bsb, 1, om), ...bytes]);
  const read8 = (bsb, addr) => read(bsb, addr, 1)[0];
  const read16 = (bsb, addr) => { const [h, l] = read(bsb, addr, 2); return (h << 8) | l; };
  const write8 = (bsb, addr, val) => write(bsb, addr, [val & 0xff]);
  const write16 = (bsb, addr, val) => write(bsb, addr, [(val >> 8) & 0xff, val & 0xff]);
  const snReg = (n) => 1 + 4 * n;
  const snTx = (n) => 2 + 4 * n;
  const snRx = (n) => 3 + 4 * n;
  function sockSend(n, data) {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const wr = read16(snReg(n), W5500.SN.TX_WR);
    if (buf.length) write(snTx(n), wr, [...buf]);
    write16(snReg(n), W5500.SN.TX_WR, (wr + buf.length) & 0xffff);
    write8(snReg(n), W5500.SN.CR, W5500.CR.SEND);
  }
  function sockRecv(n, maxLen = null) {
    const avail = read16(snReg(n), W5500.SN.RX_RSR);
    const take = maxLen === null ? avail : Math.min(avail, maxLen);
    if (take === 0) return Buffer.alloc(0);
    const rd = read16(snReg(n), W5500.SN.RX_RD);
    const bytes = Buffer.from(read(snRx(n), rd, take));
    write16(snReg(n), W5500.SN.RX_RD, (rd + take) & 0xffff);
    write8(snReg(n), W5500.SN.CR, W5500.CR.RECV);
    return bytes;
  }
  return { ctrl, read, write, read8, read16, write8, write16, snReg, snTx, snRx, sockSend, sockRecv };
}

/* ---------------- ENC28J60 SPI 辅助函数 ---------------- */
function encHelpers(f) {
  const rcrEth = (addr) => f.txn([ENC28J60.OP.RCR | (addr & 0x1f), 0x00])[1];
  const rcrMac = (addr) => f.txn([ENC28J60.OP.RCR | (addr & 0x1f), 0x00, 0x00])[2];
  const wcr = (addr, val) => f.txn([ENC28J60.OP.WCR | (addr & 0x1f), val & 0xff]);
  const bfs = (addr, mask) => f.txn([ENC28J60.OP.BFS | (addr & 0x1f), mask & 0xff]);
  const bfc = (addr, mask) => f.txn([ENC28J60.OP.BFC | (addr & 0x1f), mask & 0xff]);
  const src = () => f.txn([ENC28J60.OP.SRC]);
  const rbm = (len) => Buffer.from(f.txn([ENC28J60.OP.RBM, ...Array(len).fill(0x00)]).slice(1));
  const wbm = (bytes) => f.txn([ENC28J60.OP.WBM, ...bytes]);
  const setBank = (bank) => {
    bfc(ENC28J60.CMN.ECON1, 0x03);
    if (bank & 0x03) bfs(ENC28J60.CMN.ECON1, bank & 0x03);
  };
  const writeReg16 = (bank, lowAddr, val) => {
    setBank(bank);
    wcr(lowAddr, val & 0xff);
    wcr(lowAddr + 1, (val >> 8) & 0xff);
  };
  const readReg16Eth = (bank, lowAddr) => {
    setBank(bank);
    return rcrEth(lowAddr) | (rcrEth(lowAddr + 1) << 8);
  };
  function readPhy(phyReg) {
    setBank(2);
    wcr(ENC28J60.B2.MIREGADR, phyReg);
    wcr(ENC28J60.B2.MICMD, ENC28J60.MICMD.MIIRD);
    setBank(3);
    assert.equal(rcrMac(ENC28J60.B3.MISTAT) & 0x01, 0);
    setBank(2);
    wcr(ENC28J60.B2.MICMD, 0x00);
    return rcrMac(ENC28J60.B2.MIRDL) | (rcrMac(ENC28J60.B2.MIRDH) << 8);
  }
  function writePhy(phyReg, val) {
    setBank(2);
    wcr(ENC28J60.B2.MIREGADR, phyReg);
    wcr(ENC28J60.B2.MIWRL, val & 0xff);
    wcr(ENC28J60.B2.MIWRH, (val >> 8) & 0xff);
  }
  function initNic(macBytes, { rxStart = 0x0000, rxEnd = 0x0fff, txStart = 0x1000 } = {}) {
    src();
    assert.equal(rcrEth(ENC28J60.CMN.ESTAT) & ENC28J60.ESTAT.CLKRDY, 1);
    writeReg16(0, ENC28J60.B0.ERXSTL, rxStart);
    writeReg16(0, ENC28J60.B0.ERXRDPTL, rxStart);
    writeReg16(0, ENC28J60.B0.ERXNDL, rxEnd);
    writeReg16(0, ENC28J60.B0.ETXSTL, txStart);
    setBank(2);
    wcr(ENC28J60.B2.MACON1, ENC28J60.MACON1.MARXEN | ENC28J60.MACON1.TXPAUS | ENC28J60.MACON1.RXPAUS);
    wcr(ENC28J60.B2.MACON3, 0x32); // PADCFG=001, TXCRCEN=1, FRMLNEN=1
    wcr(ENC28J60.B2.MAMXFLL, 1518 & 0xff);
    wcr(ENC28J60.B2.MAMXFLH, (1518 >> 8) & 0xff);
    setBank(3);
    wcr(ENC28J60.B3.MAADR1, macBytes[0]);
    wcr(ENC28J60.B3.MAADR2, macBytes[1]);
    wcr(ENC28J60.B3.MAADR3, macBytes[2]);
    wcr(ENC28J60.B3.MAADR4, macBytes[3]);
    wcr(ENC28J60.B3.MAADR5, macBytes[4]);
    wcr(ENC28J60.B3.MAADR6, macBytes[5]);
    bfs(ENC28J60.CMN.ECON1, ENC28J60.ECON1.RXEN);
    return { rxStart, rxEnd, txStart, nextPtr: rxStart };
  }
  function sendFrame(nic, frame) {
    const start = nic.txStart;
    writeReg16(0, ENC28J60.B0.ETXSTL, start);
    writeReg16(0, ENC28J60.B0.EWRPTL, start);
    wbm([0x00, ...frame]); // Per-Packet Control Byte 0x00 + Ethernet frame
    writeReg16(0, ENC28J60.B0.ETXNDL, start + frame.length);
    bfc(ENC28J60.CMN.EIR, ENC28J60.EIR.TXIF);
    bfs(ENC28J60.CMN.ECON1, ENC28J60.ECON1.TXRTS);
  }
  function popRxFrame(nic) {
    setBank(1);
    const cnt = rcrEth(ENC28J60.B1.EPKTCNT);
    if (cnt === 0) return null;
    writeReg16(0, ENC28J60.B0.ERDPTL, nic.nextPtr);
    const hdr = rbm(6);
    const nextPtr = hdr.readUInt16LE(0);
    const byteCount = hdr.readUInt16LE(2);
    const status = hdr.readUInt16LE(4);
    const wire = rbm(byteCount);
    nic.nextPtr = nextPtr;
    /* Errata #14 风格更新 ERXRDPT = nextPtr - 1（若在 ERXST 则回绕到 ERXND） */
    const freePtr = nextPtr === nic.rxStart ? nic.rxEnd : nextPtr - 1;
    writeReg16(0, ENC28J60.B0.ERXRDPTL, freePtr);
    bfs(ENC28J60.CMN.ECON2, ENC28J60.ECON2.PKTDEC);
    return { nextPtr, byteCount, status, wire, frame: wire.subarray(0, byteCount - 4), fcs: wire.readUInt32LE(byteCount - 4) };
  }
  return { rcrEth, rcrMac, wcr, bfs, bfc, src, rbm, wbm, setBank, writeReg16, readReg16Eth, readPhy, writePhy, initNic, sendFrame, popRxFrame };
}

/* ================================================================== *
 *  1. 目录、观测、参数与动作校验合同
 * ================================================================== */
test('w5500 & enc28j60 exports, catalog metadata, observations and strict validation', async () => {
  assert.equal(w5500, w5500Default);
  assert.equal(enc28j60, enc28j60Default);
  assert.deepEqual([w5500.type, w5500.chips], ['w5500', ['W5500']]);
  assert.deepEqual([enc28j60.type, enc28j60.chips], ['enc28j60', ['ENC28J60']]);

  for (const def of [w5500, enc28j60]) {
    assert.deepEqual(def.actions, ['set', 'request', 'mqtt-publish', 'mqtt-disconnect']);
    for (const action of def.actions.filter((a) => a !== 'set')) {
      assert.equal(typeof def.validate[action], 'function', `${def.type}.${action}`);
    }
    assert.deepEqual(Object.keys(def.setParams), ['link']);
    assert.ok(def.setParams.link.description.length > 0);
    assert.equal(def.setParams.link.unit, null);

    /* 仅接必接引脚（无可选 miso/rst/int）也能干净实例化，且 state 与 observations 完全对齐 */
    const f = await spiFixture(def.type, {}, { mosi: 'D11', sck: 'D13', cs: 'D10' });
    const state = f.state();
    assert.deepEqual(state, JSON.parse(JSON.stringify(state)));
    const topPaths = def.observations.map((o) => o.path);
    for (const key of Object.keys(state)) assert.ok(topPaths.includes(key), `${def.type}: undocumented key "${key}"`);
    for (const { path, type } of def.observations) {
      const val = path.split('.').reduce((s, k) => s?.[k], state);
      if (val === undefined || val === null) continue;
      assert.equal(Array.isArray(val) ? 'array' : typeof val, type, `${def.type}.${path}`);
    }

    /* 坏参数与坏动作均在调度前被 SIM_CIRCUIT_INVALID 拦截 */
    assert.throws(() => f.send({ action: 'set', link: 'yes' }), { code: 'SIM_CIRCUIT_INVALID' });
    assert.throws(() => f.send({ action: 'request', port: 0 }), { code: 'SIM_CIRCUIT_INVALID' });
    assert.throws(() => f.send({ action: 'mqtt-publish', topic: 'a/b', payload: 'x' }), { code: 'SIM_CIRCUIT_INVALID' });
    assert.throws(() => f.send({ action: 'mqtt-disconnect' }), { code: 'SIM_CIRCUIT_INVALID' });

    await assert.rejects(loadCircuit({ devices: [{ id: 'e', type: def.type, pins: { mosi: 'M', sck: 'S', cs: 'C' }, udpEcho: [70000] }] }), { code: 'SIM_CIRCUIT_INVALID' });
    await assert.rejects(loadCircuit({ devices: [{ id: 'e', type: def.type, pins: { mosi: 'M', sck: 'S', cs: 'C' }, tcpEcho: ['80'] }] }), { code: 'SIM_CIRCUIT_INVALID' });
    await assert.rejects(loadCircuit({ devices: [{ id: 'e', type: def.type, pins: { mosi: 'M', sck: 'S', cs: 'C' }, dns: { 'a.lan': 'not-ip' } }] }), { code: 'SIM_CIRCUIT_INVALID' });
    await assert.rejects(loadCircuit({ devices: [{ id: 'e', type: def.type, pins: { mosi: 'M', sck: 'S', cs: 'C' }, http: { 'bad-path': 'x' } }] }), { code: 'SIM_CIRCUIT_INVALID' });
    await assert.rejects(loadCircuit({ devices: [{ id: 'e', type: def.type, pins: { mosi: 'M', sck: 'S', cs: 'C' }, dhcp: { ip: '999.0.0.1' } }] }), { code: 'SIM_CIRCUIT_INVALID' });
  }
});

/* ================================================================== *
 *  2. W5500 寄存器、VERSIONR、PHYCFGR、VDM/FDM1/2/4、复位与位翻转 SPI
 * ================================================================== */
test('w5500: VERSIONR=0x04, PHYCFGR (0xBF/0xDF/10M/link-down), VDM/FDM1/2/4, soft/hard reset, bit-banged SPI', async () => {
  const f = await spiFixture('w5500');
  const w = w5500Helpers(f);

  /* VERSIONR === 0x04（VDM 与 FDM1/2/4 均工作） */
  assert.equal(w.read8(0, W5500.CMN.VERSIONR), 0x04);
  assert.deepEqual(w.read(0, W5500.CMN.VERSIONR, 1, 1), [0x04]); // FDM1
  assert.equal(w.read8(0, W5500.CMN.PHYCFGR), 0xbf);

  /* FDM 连续多帧（CS 保持低电平，FDM1 写完 1B 后直接进入下一帧 3B 地址+控制） */
  const chained = f.txn([
    0x00, 0x0f, w.ctrl(0, 1, 3), 192, 168, 1, 42, // FDM4 写 SIPR = 192.168.1.42
    0x00, 0x39, w.ctrl(0, 0, 1), 0x00,            // FDM1 读 VERSIONR
    0x00, 0x19, w.ctrl(0, 0, 2), 0x00, 0x00,      // FDM2 读 RTR (0x07D0)
  ]);
  assert.deepEqual(chained.slice(0, 3), [0x00, 0x01, 0x02]);
  assert.equal(chained[10], 0x04);
  assert.deepEqual(chained.slice(14, 16), [0x07, 0xd0]);
  assert.equal(f.state().ip, '192.168.1.42');

  /* PHYCFGR OPMD=1 + 100BT Full (0xD8) => 0xDF；link 下线 => bit 0 清零 */
  w.write8(0, W5500.CMN.PHYCFGR, 0xd8);
  assert.equal(w.read8(0, W5500.CMN.PHYCFGR), 0xdf);
  f.send({ action: 'set', link: false });
  assert.equal(w.read8(0, W5500.CMN.PHYCFGR), 0xd8);
  assert.equal(f.state().link, false);
  f.send({ action: 'set', link: true });
  assert.equal(w.read8(0, W5500.CMN.PHYCFGR), 0xdf);

  /* 写入 GAR/SUBR/SHAR/SIPR 并读回；MR 软复位清空所有配置 */
  w.write(0, W5500.CMN.GAR, [192, 168, 1, 1]);
  w.write(0, W5500.CMN.SUBR, [255, 255, 255, 0]);
  w.write(0, W5500.CMN.SHAR, [0xde, 0xad, 0xbe, 0xef, 0xfe, 0xed]);
  assert.equal(f.state().gateway, '192.168.1.1');
  assert.equal(f.state().subnet, '255.255.255.0');
  assert.equal(f.state().mac, 'de:ad:be:ef:fe:ed');

  /* 位翻转 SPI Mode 0 与 Mode 3 读 VERSIONR 与 SHAR */
  const bb0 = f.bitbang([0x00, 0x39, w.ctrl(0, 0, 0), 0x00], 0);
  assert.equal(bb0[3], 0x04);
  const bb3 = f.bitbang([0x00, 0x09, w.ctrl(0, 0, 0), 0, 0, 0, 0, 0, 0], 1);
  assert.deepEqual(bb3.slice(3), [0xde, 0xad, 0xbe, 0xef, 0xfe, 0xed]);

  /* MR=0x80 软复位 */
  w.write8(0, W5500.CMN.MR, 0x80);
  assert.equal(w.read8(0, W5500.CMN.MR), 0x00);
  assert.equal(f.state().ip, '0.0.0.0');
  assert.equal(f.state().mac, '00:00:00:00:00:00');
  assert.equal(w.read8(0, W5500.CMN.PHYCFGR), 0xbf);

  /* 硬件 RST 脚低电平复位并忽略 SPI */
  w.write(0, W5500.CMN.SIPR, [10, 0, 0, 9]);
  assert.equal(f.state().ip, '10.0.0.9');
  f.drive('rst', 0);
  assert.equal(f.state().ip, '0.0.0.0');
  assert.equal(w.read8(0, W5500.CMN.VERSIONR), 0xff);
  f.drive('rst', 1);
  assert.equal(w.read8(0, W5500.CMN.VERSIONR), 0x04);

  /* 非法 SPI 模式（Mode 1/2）与保留 BSB 计 unmodeled */
  f.txn([0x00, 0x39, 0x00, 0x00], 1);
  f.txn([0x00, 0x00, w.ctrl(4, 0, 0), 0x00], 0);
  assert.equal(f.state().unmodeled, 2);

  /* 10 Mbps 速度指示 */
  const slow = await spiFixture('w5500', { speed: '10', duplex: 'half' });
  const ws = w5500Helpers(slow);
  assert.equal(ws.read8(0, W5500.CMN.PHYCFGR), 0xb9); // LNK=1, SPD=0, DPX=0
});

/* ================================================================== *
 *  3. W5500 8 路 Socket 隔离 + 环形缓冲回绕
 * ================================================================== */
test('w5500: 8 sockets maintain independent registers, states and circular TX/RX buffers', async () => {
  const f = await spiFixture('w5500', { udpEcho: [7000, 7001, 7002, 7003] });
  const w = w5500Helpers(f);
  w.write(0, W5500.CMN.SHAR, [0x02, 0x11, 0x22, 0x33, 0x44, 0x55]);
  w.write(0, W5500.CMN.SIPR, [192, 168, 1, 20]);

  for (let s = 0; s < 8; s++) {
    const mode = s < 4 ? W5500.MR_PROTO.UDP : W5500.MR_PROTO.TCP;
    w.write8(w.snReg(s), W5500.SN.MR, mode);
    w.write16(w.snReg(s), W5500.SN.PORT, 5000 + s);
    w.write8(w.snReg(s), W5500.SN.CR, W5500.CR.OPEN);
    assert.equal(w.read8(w.snReg(s), W5500.SN.SR), s < 4 ? W5500.SR.SOCK_UDP : W5500.SR.SOCK_INIT);
    assert.equal(w.read16(w.snReg(s), W5500.SN.TX_FSR), 2048);
  }
  /* Socket 4..7 进入 LISTEN，Socket 0..3 同时各自收发互不串扰 */
  for (let s = 4; s < 8; s++) {
    w.write8(w.snReg(s), W5500.SN.CR, W5500.CR.LISTEN);
    assert.equal(w.read8(w.snReg(s), W5500.SN.SR), W5500.SR.SOCK_LISTEN);
  }
  for (let s = 0; s < 4; s++) {
    w.write(w.snReg(s), W5500.SN.DIPR, [10, 0, 0, 10 + s]);
    w.write16(w.snReg(s), W5500.SN.DPORT, 7000 + s);
    w.sockSend(s, `sock-${s}`);
  }
  for (let s = 0; s < 4; s++) {
    const raw = w.sockRecv(s);
    assert.equal(ipText(raw.subarray(0, 4)), `10.0.0.${10 + s}`);
    assert.equal(raw.readUInt16BE(4), 7000 + s);
    assert.equal(raw.readUInt16BE(6), 6);
    assert.equal(raw.subarray(8).toString(), `sock-${s}`);
    assert.equal(w.read16(w.snReg(s), W5500.SN.RX_RSR), 0);
  }

  /* 环形 TX 缓冲跨越 2048 边界回绕测试：先定位到 0x07FC 再发 12 字节 */
  w.write(w.snReg(0), W5500.SN.DIPR, [10, 0, 0, 99]);
  w.write16(w.snReg(0), W5500.SN.DPORT, 7000);
  const pad = Buffer.alloc(2044, 0x41);
  w.sockSend(0, pad);
  w.sockRecv(0); // 清空回包
  assert.equal(w.read16(w.snReg(0), W5500.SN.TX_WR), 2044 + 6); // 2050 = 0x0802，已回绕过 2048
  w.sockSend(0, 'WRAP_BOUNDARY_OK');
  const wrapped = w.sockRecv(0);
  assert.equal(wrapped.subarray(8).toString(), 'WRAP_BOUNDARY_OK');
});

/* ================================================================== *
 *  4. W5500 DHCP + DNS + HTTP 客户端（含大响应窗口流控）+ INT 引脚
 * ================================================================== */
test('w5500: DHCP lease, DNS resolution, HTTP GET/POST, large response TCP window flow control & INT pin', async () => {
  const bigBody = '0123456789ABCDEF'.repeat(320); // 5120 字节 > 默认 2048B Socket RX 缓冲
  const f = await spiFixture('w5500', {
    dns: { 'api.lab': '10.20.0.5' },
    http: {
      'GET /hello': { status: 200, headers: { 'X-Srv': 'iterb' }, body: 'world' },
      'POST /echo': { status: 201, body: 'stored', captureBody: true },
      'GET /big': { status: 200, body: bigBody },
    },
  });
  const w = w5500Helpers(f);
  const mac = Buffer.from([0x02, 0xaa, 0xbb, 0xcc, 0xdd, 0xee]);
  w.write(0, W5500.CMN.SHAR, [...mac]);

  /* Step A: DHCP DISCOVER -> OFFER -> REQUEST -> ACK via Socket 0 UDP (port 68 -> 255.255.255.255:67) */
  w.write8(w.snReg(0), W5500.SN.MR, W5500.MR_PROTO.UDP);
  w.write16(w.snReg(0), W5500.SN.PORT, DHCP_CLIENT_PORT);
  w.write8(w.snReg(0), W5500.SN.CR, W5500.CR.OPEN);
  w.write(w.snReg(0), W5500.SN.DIPR, [255, 255, 255, 255]);
  w.write16(w.snReg(0), W5500.SN.DPORT, DHCP_SERVER_PORT);

  w.sockSend(0, dhcpClientMessage({ type: DHCP.DISCOVER, xid: 0x12345678, mac }));
  const offerPkt = w.sockRecv(0);
  const offer = parseDhcp(offerPkt.subarray(8));
  assert.equal(offer.type, DHCP.OFFER);
  const offeredLease = leaseOf(offer);
  assert.equal(offeredLease.ip, '192.168.1.100');

  w.sockSend(0, dhcpClientMessage({ type: DHCP.REQUEST, xid: 0x12345678, mac, requested: offeredLease.ip, server: offeredLease.server }));
  const ackPkt = w.sockRecv(0);
  const ack = parseDhcp(ackPkt.subarray(8));
  assert.equal(ack.type, DHCP.ACK);
  const lease = leaseOf(ack);
  assert.deepEqual([lease.ip, lease.netmask, lease.gateway, lease.dns], ['192.168.1.100', '255.255.255.0', '192.168.1.1', '192.168.1.1']);

  w.write(0, W5500.CMN.SIPR, [...ipBytes(lease.ip)]);
  w.write(0, W5500.CMN.SUBR, [...ipBytes(lease.netmask)]);
  w.write(0, W5500.CMN.GAR, [...ipBytes(lease.gateway)]);
  w.write8(w.snReg(0), W5500.SN.CR, W5500.CR.CLOSE);

  /* Step B: DNS 查询 api.lab -> 10.20.0.5 */
  w.write8(w.snReg(1), W5500.SN.MR, W5500.MR_PROTO.UDP);
  w.write16(w.snReg(1), W5500.SN.PORT, 53001);
  w.write8(w.snReg(1), W5500.SN.CR, W5500.CR.OPEN);
  w.write(w.snReg(1), W5500.SN.DIPR, [...ipBytes(lease.dns)]);
  w.write16(w.snReg(1), W5500.SN.DPORT, 53);
  w.sockSend(1, dnsQuery(0x4242, 'api.lab'));
  const dnsPkt = w.sockRecv(1);
  const resolved = dnsReply(dnsPkt.subarray(8));
  assert.deepEqual(resolved, { id: 0x4242, rcode: 0, address: '10.20.0.5' });

  /* Step C: 打开 Socket 2 INT 中断，HTTP POST /echo */
  w.write8(0, W5500.CMN.SIMR, 1 << 2);
  assert.equal(f.level('int'), 1);

  w.write8(w.snReg(2), W5500.SN.MR, W5500.MR_PROTO.TCP);
  w.write16(w.snReg(2), W5500.SN.PORT, 40002);
  w.write8(w.snReg(2), W5500.SN.CR, W5500.CR.OPEN);
  w.write(w.snReg(2), W5500.SN.DIPR, [...ipBytes(resolved.address)]);
  w.write16(w.snReg(2), W5500.SN.DPORT, 80);
  w.write8(w.snReg(2), W5500.SN.CR, W5500.CR.CONNECT);
  assert.equal(w.read8(w.snReg(2), W5500.SN.SR), W5500.SR.SOCK_ESTABLISHED);
  assert.equal(w.read8(w.snReg(2), W5500.SN.IR) & W5500.IR.CON, W5500.IR.CON);
  assert.equal(f.level('int'), 0, 'INT asserted low on CON');
  w.write8(w.snReg(2), W5500.SN.IR, 0xff);
  assert.equal(f.level('int'), 1, 'INT released after W1C');

  w.sockSend(2, 'POST /echo HTTP/1.1\r\nHost: api.lab\r\nContent-Length: 11\r\n\r\nhello-w5500');
  assert.equal(w.read8(w.snReg(2), W5500.SN.SR), W5500.SR.SOCK_CLOSE_WAIT);
  assert.equal(f.level('int'), 0, 'INT asserted low on RECV/SEND_OK/DISCON');
  const httpResp = w.sockRecv(2).toString();
  assert.match(httpResp, /^HTTP\/1\.1 201 Created\r\n/);
  assert.ok(httpResp.endsWith('\r\n\r\nstored'));
  w.write8(w.snReg(2), W5500.SN.CR, W5500.CR.DISCON);
  assert.equal(w.read8(w.snReg(2), W5500.SN.SR), W5500.SR.SOCK_CLOSED);

  /* Step D: 5120 字节大响应分批经 TCP 接收窗口读完（默认 2048B RX 缓冲） */
  w.write8(w.snReg(3), W5500.SN.MR, W5500.MR_PROTO.TCP);
  w.write16(w.snReg(3), W5500.SN.PORT, 40003);
  w.write8(w.snReg(3), W5500.SN.CR, W5500.CR.OPEN);
  w.write(w.snReg(3), W5500.SN.DIPR, [...ipBytes(resolved.address)]);
  w.write16(w.snReg(3), W5500.SN.DPORT, 80);
  w.write8(w.snReg(3), W5500.SN.CR, W5500.CR.CONNECT);
  w.sockSend(3, 'GET /big HTTP/1.1\r\nHost: api.lab\r\n\r\n');

  const chunks = [];
  for (let i = 0; i < 10; i++) {
    const avail = w.read16(w.snReg(3), W5500.SN.RX_RSR);
    if (avail === 0) break;
    assert.ok(avail <= 2048, `RX_RSR (${avail}) must not exceed 2048B socket RX buffer`);
    chunks.push(w.sockRecv(3));
  }
  const fullBig = Buffer.concat(chunks).toString();
  const bodyIdx = fullBig.indexOf('\r\n\r\n');
  assert.ok(bodyIdx > 0);
  assert.equal(fullBig.slice(bodyIdx + 4), bigBody);
  assert.equal(w.read8(w.snReg(3), W5500.SN.SR), W5500.SR.SOCK_CLOSE_WAIT);

  const s = f.state();
  assert.deepEqual(s.http.map((h) => [h.method, h.path, h.status, h.body]), [
    ['POST', '/echo', 201, 'hello-w5500'],
    ['GET', '/big', 200, undefined],
  ]);
  assert.equal(s.connections[0].name, 'api.lab');
  assert.equal(s.unmodeled, 0);
});

/* ================================================================== *
 *  5. W5500 MQTT Broker + TCP Echo + NTP + TLS 拒绝 + 服务端 LISTEN / request
 * ================================================================== */
test('w5500: MQTT pub/sub + mqtt-publish action, TCP echo, NTP, TLS refusal, and TCP server answering request', async () => {
  const f = await spiFixture('w5500', {
    mqtt: true,
    tcpEcho: [9000],
    udpEcho: [7000],
  });
  const w = w5500Helpers(f);
  w.write(0, W5500.CMN.SHAR, [0x02, 0x55, 0x00, 0x00, 0x00, 0x01]);
  w.write(0, W5500.CMN.SIPR, [192, 168, 1, 50]);

  /* Socket 0: MQTT 3.1.1 完整交互 */
  w.write8(w.snReg(0), W5500.SN.MR, W5500.MR_PROTO.TCP);
  w.write16(w.snReg(0), W5500.SN.PORT, 41000);
  w.write8(w.snReg(0), W5500.SN.CR, W5500.CR.OPEN);
  w.write(w.snReg(0), W5500.SN.DIPR, [203, 0, 113, 83]);
  w.write16(w.snReg(0), W5500.SN.DPORT, 1883);
  w.write8(w.snReg(0), W5500.SN.CR, W5500.CR.CONNECT);
  assert.equal(w.read8(w.snReg(0), W5500.SN.SR), W5500.SR.SOCK_ESTABLISHED);

  w.sockSend(0, connectPacket({ clientId: 'w5500-node' }));
  assert.deepEqual(decodeServerPacket(w.sockRecv(0)).packet, { type: PACKET.CONNACK, sessionPresent: false, returnCode: 0 });

  w.sockSend(0, subscribePacket(1, [{ filter: 'cmd/#', qos: 0 }]));
  assert.deepEqual(decodeServerPacket(w.sockRecv(0)).packet, { type: PACKET.SUBACK, packetId: 1, codes: [0] });

  w.sockSend(0, publishPacket({ topic: 'sensor/temp', payload: Buffer.from('24.5'), qos: 0, retain: true }));
  assert.equal(f.state().mqtt.topics['sensor/temp'].last.payload, '24.5');

  /* 场景主动下发 mqtt-publish -> 到达 W5500 Socket 0 RX 缓冲 */
  f.send({ action: 'mqtt-publish', topic: 'cmd/relay', payload: 'ON' });
  const delivered = decodeServerPacket(w.sockRecv(0)).packet;
  assert.equal(delivered.type, PACKET.PUBLISH);
  assert.equal(delivered.topic, 'cmd/relay');
  assert.equal(delivered.payload.toString(), 'ON');

  /* Socket 1: TCP Echo */
  w.write8(w.snReg(1), W5500.SN.MR, W5500.MR_PROTO.TCP);
  w.write16(w.snReg(1), W5500.SN.PORT, 41001);
  w.write8(w.snReg(1), W5500.SN.CR, W5500.CR.OPEN);
  w.write(w.snReg(1), W5500.SN.DIPR, [10, 0, 0, 7]);
  w.write16(w.snReg(1), W5500.SN.DPORT, 9000);
  w.write8(w.snReg(1), W5500.SN.CR, W5500.CR.CONNECT);
  w.sockSend(1, 'echo-tcp-payload');
  assert.equal(w.sockRecv(1).toString(), 'echo-tcp-payload');
  w.write8(w.snReg(1), W5500.SN.CR, W5500.CR.DISCON);
  assert.equal(w.read8(w.snReg(1), W5500.SN.SR), W5500.SR.SOCK_CLOSED);

  /* Socket 2: NTP 请求 */
  w.write8(w.snReg(2), W5500.SN.MR, W5500.MR_PROTO.UDP);
  w.write16(w.snReg(2), W5500.SN.PORT, 41002);
  w.write8(w.snReg(2), W5500.SN.CR, W5500.CR.OPEN);
  w.write(w.snReg(2), W5500.SN.DIPR, [203, 0, 113, 123]);
  w.write16(w.snReg(2), W5500.SN.DPORT, 123);
  const ntpReq = Buffer.alloc(48);
  ntpReq[0] = (4 << 3) | 3; // NTPv4 client
  w.sockSend(2, ntpReq);
  const ntpAns = w.sockRecv(2).subarray(8);
  assert.equal(ntpAns.length, 48);
  assert.equal(ntpAns[0] & 7, 4); // server mode
  assert.equal(ntpAns.subarray(12, 15).toString('latin1'), 'SIM');

  /* Socket 3: 连接未开放端口（无 HTTP 时 80 被 RST 拒绝） */
  w.write8(w.snReg(3), W5500.SN.MR, W5500.MR_PROTO.TCP);
  w.write16(w.snReg(3), W5500.SN.PORT, 41003);
  w.write8(w.snReg(3), W5500.SN.CR, W5500.CR.OPEN);
  w.write(w.snReg(3), W5500.SN.DIPR, [10, 0, 0, 8]);
  w.write16(w.snReg(3), W5500.SN.DPORT, 8080);
  w.write8(w.snReg(3), W5500.SN.CR, W5500.CR.CONNECT);
  assert.equal(w.read8(w.snReg(3), W5500.SN.SR), W5500.SR.SOCK_CLOSED);
  assert.equal(f.state().connections.at(-1).outcome, 'refused');

  /* Socket 4: W5500 TCP Server LISTEN 应答场景 request 动作（复用 lan-client） */
  w.write8(w.snReg(4), W5500.SN.MR, W5500.MR_PROTO.TCP);
  w.write16(w.snReg(4), W5500.SN.PORT, 80);
  w.write8(w.snReg(4), W5500.SN.CR, W5500.CR.OPEN);
  w.write8(w.snReg(4), W5500.SN.CR, W5500.CR.LISTEN);
  assert.equal(w.read8(w.snReg(4), W5500.SN.SR), W5500.SR.SOCK_LISTEN);

  f.send({ action: 'request', path: '/led?on=1' });
  assert.equal(w.read8(w.snReg(4), W5500.SN.SR), W5500.SR.SOCK_ESTABLISHED);
  assert.equal(ipText(Buffer.from(w.read(w.snReg(4), W5500.SN.DIPR, 4))), LAN_CLIENT_ADDRESS);
  const reqText = w.sockRecv(4).toString();
  assert.match(reqText, /^GET \/led\?on=1 HTTP\/1\.1\r\n/);

  w.sockSend(4, 'HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\r\nw5500ok');
  w.write8(w.snReg(4), W5500.SN.CR, W5500.CR.DISCON);
  assert.equal(w.read8(w.snReg(4), W5500.SN.SR), W5500.SR.SOCK_CLOSED);
  assert.deepEqual([f.state().requests[0].outcome, f.state().requests[0].status, f.state().requests[0].body], ['response', 200, 'w5500ok']);

  /* link 断开时发起 CONNECT 触发 Sn_IR.TIMEOUT */
  f.send({ action: 'set', link: false });
  w.write8(w.snReg(5), W5500.SN.MR, W5500.MR_PROTO.TCP);
  w.write16(w.snReg(5), W5500.SN.PORT, 41005);
  w.write8(w.snReg(5), W5500.SN.CR, W5500.CR.OPEN);
  w.write(w.snReg(5), W5500.SN.DIPR, [10, 0, 0, 7]);
  w.write16(w.snReg(5), W5500.SN.DPORT, 9000);
  w.write8(w.snReg(5), W5500.SN.CR, W5500.CR.CONNECT);
  assert.equal(w.read8(w.snReg(5), W5500.SN.SR), W5500.SR.SOCK_SYNSENT);
  f.advance(2_000_000); // 默认 RTR=2000 (200ms) * (RCR=8 + 1) = 1.8s
  assert.equal(w.read8(w.snReg(5), W5500.SN.SR), W5500.SR.SOCK_CLOSED);
  assert.equal(w.read8(w.snReg(5), W5500.SN.IR) & W5500.IR.TIMEOUT, W5500.IR.TIMEOUT);
});

/* ================================================================== *
 *  6. ENC28J60 Banked 寄存器、MAC/MII 哑字节、PHY 状态、DMA 与位翻转 SPI
 * ================================================================== */
test('enc28j60: SPI opcodes, Bank 0..3 switching, MAC/MII dummy byte, PHY registers, link IRQ, DMA & bit-banged SPI', async () => {
  const f = await spiFixture('enc28j60');
  const e = encHelpers(f);

  /* 复位与公共寄存器默认值 */
  e.src();
  assert.equal(e.rcrEth(ENC28J60.CMN.ESTAT), 0x01); // CLKRDY=1
  assert.equal(e.rcrEth(ENC28J60.CMN.ECON2), 0x80); // AUTOINC=1
  assert.equal(e.rcrEth(ENC28J60.CMN.ECON1), 0x00);

  /* Bank 3 EREVID = 0x06（ETH 寄存器，无哑字节） */
  e.setBank(3);
  assert.equal(f.state().bank, 3);
  assert.equal(e.rcrEth(ENC28J60.B3.EREVID), 0x06);

  /* 位翻转 SPI Mode 0 读 EREVID */
  const bb = f.bitbang([ENC28J60.OP.RCR | ENC28J60.B3.EREVID, 0x00], 0);
  assert.equal(bb[1], 0x06);

  /* Bank 3 MAADR1..6（非顺序映射 5,6,3,4,1,2，MAC 寄存器 RCR 带 1 哑字节） */
  const macBytes = [0x74, 0x69, 0x69, 0x2d, 0x30, 0x31];
  e.wcr(ENC28J60.B3.MAADR1, macBytes[0]);
  e.wcr(ENC28J60.B3.MAADR2, macBytes[1]);
  e.wcr(ENC28J60.B3.MAADR3, macBytes[2]);
  e.wcr(ENC28J60.B3.MAADR4, macBytes[3]);
  e.wcr(ENC28J60.B3.MAADR5, macBytes[4]);
  e.wcr(ENC28J60.B3.MAADR6, macBytes[5]);
  assert.equal(f.state().mac, '74:69:69:2d:30:31');
  /* 核对带哑字节读回（字节 1 是哑字节 0x00，字节 2 是真值） */
  assert.deepEqual(f.txn([ENC28J60.OP.RCR | ENC28J60.B3.MAADR1, 0, 0]), [0x00, 0x00, 0x74]);
  assert.equal(e.rcrMac(ENC28J60.B3.MAADR6), 0x31);

  /* Bank 0 ERXST 写入同步 ERXWRPT，ERXRDPTL 缓冲至 ERXRDPTH 才提交 */
  e.writeReg16(0, ENC28J60.B0.ERXSTL, 0x0100);
  assert.equal(e.readReg16Eth(0, ENC28J60.B0.ERXWRPTL), 0x0100);
  e.wcr(ENC28J60.B0.ERXRDPTL, 0x22);
  assert.equal(e.readReg16Eth(0, ENC28J60.B0.ERXRDPTL), 0x05fa, 'ERXRDPT does not commit until ERXRDPTH write');
  e.wcr(ENC28J60.B0.ERXRDPTH, 0x01);
  assert.equal(e.readReg16Eth(0, ENC28J60.B0.ERXRDPTL), 0x0122);

  /* MII PHY 寄存器：PHID1/PHID2/PHSTAT1/PHSTAT2 与全双工设置 */
  assert.equal(e.readPhy(ENC28J60.PHY.PHID1), 0x0083);
  assert.equal(e.readPhy(ENC28J60.PHY.PHID2), 0x1400);
  assert.equal(e.readPhy(ENC28J60.PHY.PHSTAT1), 0x1804); // LLSTAT=1
  assert.equal(e.readPhy(ENC28J60.PHY.PHSTAT2), 0x0400); // LSTAT=1, Half duplex
  e.writePhy(ENC28J60.PHY.PHCON1, 0x0100); // PDPXMD=1 Full duplex
  assert.equal(e.readPhy(ENC28J60.PHY.PHSTAT2), 0x0600); // LSTAT=1, DPXSTAT=1

  /* 链路中断（PHIE + EIE.LINKIE + EIE.INTIE）与 PHIR 读清 */
  e.writePhy(ENC28J60.PHY.PHIE, 0x0012);
  e.wcr(ENC28J60.CMN.EIE, ENC28J60.EIE.INTIE | ENC28J60.EIE.LINKIE);
  assert.equal(f.level('int'), 1);
  f.send({ action: 'set', link: false });
  assert.equal(e.readPhy(ENC28J60.PHY.PHSTAT2) & 0x0400, 0);
  assert.equal(e.rcrEth(ENC28J60.CMN.EIR) & ENC28J60.EIR.LINKIF, ENC28J60.EIR.LINKIF);
  assert.equal(f.level('int'), 0);
  /* WCR/BFC 不能清除 LINKIF，必须读 PHIR */
  e.bfc(ENC28J60.CMN.EIR, ENC28J60.EIR.LINKIF);
  assert.equal(e.rcrEth(ENC28J60.CMN.EIR) & ENC28J60.EIR.LINKIF, ENC28J60.EIR.LINKIF);
  assert.ok((e.readPhy(ENC28J60.PHY.PHIR) & 0x0010) !== 0);
  assert.equal(e.rcrEth(ENC28J60.CMN.EIR) & ENC28J60.EIR.LINKIF, 0);
  assert.equal(f.level('int'), 1);
  f.send({ action: 'set', link: true });

  /* 硬件 DMA 复制与 DMA 校验和 */
  e.writeReg16(0, ENC28J60.B0.EWRPTL, 0x1200);
  e.wbm([0x45, 0x00, 0x00, 0x14, 0x00, 0x00, 0x00, 0x00, 0x40, 0x11, 0x00, 0x00, 192, 168, 1, 100, 192, 168, 1, 1]);
  e.writeReg16(0, ENC28J60.B0.EDMASTL, 0x1200);
  e.writeReg16(0, ENC28J60.B0.EDMANDL, 0x1213);
  e.writeReg16(0, ENC28J60.B0.EDMADSTL, 0x1300);
  e.bfs(ENC28J60.CMN.ECON1, ENC28J60.ECON1.DMAST);
  e.writeReg16(0, ENC28J60.B0.ERDPTL, 0x1300);
  assert.deepEqual([...e.rbm(4)], [0x45, 0x00, 0x00, 0x14]);
  e.bfs(ENC28J60.CMN.ECON1, ENC28J60.ECON1.CSUMEN | ENC28J60.ECON1.DMAST);
  const dmaCs = e.readReg16Eth(0, ENC28J60.B0.EDMACSL);
  assert.ok(dmaCs > 0 && dmaCs <= 0xffff);

  /* 非法 BFS 作用于 MAC 寄存器、非法 SPI 模式与无效操作码计 unmodeled */
  e.setBank(2);
  e.bfs(ENC28J60.B2.MACON1, 0x01);
  f.txn([ENC28J60.OP.RCR | ENC28J60.CMN.ESTAT, 0x00], 3);
  f.txn([0xc0, 0x00]);
  assert.equal(f.state().unmodeled, 3);
});

/* ================================================================== *
 *  7. ENC28J60 ARP + DHCP + ICMP + DNS + UDP + TCP/HTTP + MQTT + request + ERX 环回绕
 * ================================================================== */
test('enc28j60: ARP, DHCP, ICMP, DNS, UDP, TCP/HTTP, MQTT, request action & ERX ring wrap/overflow', async () => {
  const f = await spiFixture('enc28j60', {
    dns: { 'srv.lan': '10.30.0.8' },
    http: { 'GET /ping': { status: 200, body: 'pong-enc' } },
    udpEcho: [7000],
    mqtt: true,
  });
  const e = encHelpers(f);
  const myMac = Buffer.from([0x74, 0x69, 0x69, 0x2d, 0x30, 0x31]);
  const nic = e.initNic(myMac);
  e.wcr(ENC28J60.CMN.EIE, ENC28J60.EIE.INTIE | ENC28J60.EIE.PKTIE);

  /* 1. ARP 请求 -> 收到带有效 6B 状态向量 + CRC-32 的 ARP 应答 */
  const arpReq = arpFrame({ op: 1, senderMac: myMac, senderIp: ipBytes('192.168.1.100'), targetIp: ipBytes('192.168.1.1') });
  e.sendFrame(nic, arpReq);
  assert.equal(e.rcrEth(ENC28J60.CMN.ECON1) & ENC28J60.ECON1.TXRTS, 0);
  assert.equal(e.rcrEth(ENC28J60.CMN.EIR) & (ENC28J60.EIR.TXIF | ENC28J60.EIR.PKTIF), ENC28J60.EIR.TXIF | ENC28J60.EIR.PKTIF);
  assert.equal(f.level('int'), 0, 'INT asserted low while EPKTCNT > 0');

  const arpPkt = e.popRxFrame(nic);
  assert.ok(arpPkt !== null);
  assert.equal(arpPkt.nextPtr % 2, 0, 'NextPacketPtr must be even');
  assert.equal(arpPkt.status & 0x0080, 0x0080, 'Received OK status bit');
  assert.equal(arpPkt.byteCount, 64, '60B padded Ethernet frame + 4B FCS');
  assert.equal(arpPkt.fcs, ethernetCrc32(arpPkt.frame), 'valid IEEE 802.3 CRC-32 FCS');
  const arpParsed = parseFrame(arpPkt.frame);
  assert.equal(arpParsed.type, ETH.ARP);
  assert.equal(arpParsed.arp.op, 2);
  assert.deepEqual(arpParsed.srcMac, ETHERNET_HOST_MAC);
  assert.equal(f.level('int'), 1, 'INT released after PKTDEC drops EPKTCNT to 0');

  /* 2. DHCP DISCOVER -> OFFER -> REQUEST -> ACK */
  const zeroIp = ipBytes('0.0.0.0');
  const allIp = ipBytes('255.255.255.255');
  const bcast = Buffer.alloc(6, 0xff);
  e.sendFrame(nic, ipv4Frame({
    dstMac: bcast, srcMac: myMac, src: zeroIp, dst: allIp, proto: PROTO.UDP,
    payload: udpPayload({ src: zeroIp, dst: allIp, srcPort: DHCP_CLIENT_PORT, dstPort: DHCP_SERVER_PORT, data: dhcpClientMessage({ type: DHCP.DISCOVER, xid: 0xabcdef01, mac: myMac }) }),
  }));
  const offerRx = e.popRxFrame(nic);
  assert.equal(offerRx.status & 0x0280, 0x0280, 'Broadcast + Received OK status bits');
  const offerMsg = parseDhcp(parseUdp(parseFrame(offerRx.frame).ip.payload).data);
  assert.equal(offerMsg.type, DHCP.OFFER);
  const leased = leaseOf(offerMsg);

  e.sendFrame(nic, ipv4Frame({
    dstMac: bcast, srcMac: myMac, src: zeroIp, dst: allIp, proto: PROTO.UDP,
    payload: udpPayload({ src: zeroIp, dst: allIp, srcPort: DHCP_CLIENT_PORT, dstPort: DHCP_SERVER_PORT, data: dhcpClientMessage({ type: DHCP.REQUEST, xid: 0xabcdef01, mac: myMac, requested: leased.ip, server: leased.server }) }),
  }));
  const ackMsg = parseDhcp(parseUdp(parseFrame(e.popRxFrame(nic).frame).ip.payload).data);
  assert.equal(ackMsg.type, DHCP.ACK);
  const myIp = ipBytes(leaseOf(ackMsg).ip);

  /* 3. ICMP Echo + DNS + UDP Echo */
  e.sendFrame(nic, ipv4Frame({ dstMac: ETHERNET_HOST_MAC, srcMac: myMac, src: myIp, dst: ipBytes('192.168.1.1'), proto: PROTO.ICMP, payload: icmpEchoRequest({ id: 7, seq: 1, data: Buffer.from('ping') }) }));
  const icmpRx = parseFrame(e.popRxFrame(nic).frame);
  assert.equal(icmpRx.ip.proto, PROTO.ICMP);
  assert.equal(icmpRx.ip.payload[0], 0); // Echo Reply

  e.sendFrame(nic, ipv4Frame({
    dstMac: ETHERNET_HOST_MAC, srcMac: myMac, src: myIp, dst: ipBytes('192.168.1.1'), proto: PROTO.UDP,
    payload: udpPayload({ src: myIp, dst: ipBytes('192.168.1.1'), srcPort: 50000, dstPort: 53, data: dnsQuery(0x1122, 'srv.lan') }),
  }));
  const dnsAns = dnsReply(parseUdp(parseFrame(e.popRxFrame(nic).frame).ip.payload).data);
  assert.equal(dnsAns.address, '10.30.0.8');

  e.sendFrame(nic, ipv4Frame({
    dstMac: ETHERNET_HOST_MAC, srcMac: myMac, src: myIp, dst: ipBytes('10.30.0.8'), proto: PROTO.UDP,
    payload: udpPayload({ src: myIp, dst: ipBytes('10.30.0.8'), srcPort: 50001, dstPort: 7000, data: Buffer.from('enc-udp') }),
  }));
  assert.equal(parseUdp(parseFrame(e.popRxFrame(nic).frame).ip.payload).data.toString(), 'enc-udp');

  /* 4. TCP 三次握手 + HTTP GET /ping */
  const srvIp = ipBytes('10.30.0.8');
  let seq = 5000;
  const sendTcp = (dstPort, srcPort, flags, ackNum, data = Buffer.alloc(0), dstIp = srvIp) => {
    e.sendFrame(nic, ipv4Frame({
      dstMac: ETHERNET_HOST_MAC, srcMac: myMac, src: myIp, dst: dstIp, proto: PROTO.TCP,
      payload: tcpPayload({ src: myIp, dst: dstIp, srcPort, dstPort, seq, ack: ackNum, flags, data, mss: flags & F.SYN ? 1460 : null }),
    }));
    seq += data.length + ((flags & (F.SYN | F.FIN)) ? 1 : 0);
  };
  sendTcp(80, 51000, F.SYN, 0);
  const synAck = parseTcp(parseFrame(e.popRxFrame(nic).frame).ip.payload);
  assert.equal(synAck.flags & (F.SYN | F.ACK), F.SYN | F.ACK);
  sendTcp(80, 51000, F.ACK, synAck.seq + 1);
  sendTcp(80, 51000, F.ACK | F.PSH, synAck.seq + 1, Buffer.from('GET /ping HTTP/1.1\r\nHost: srv.lan\r\n\r\n'));

  const httpChunks = [];
  let peerAck = synAck.seq + 1;
  for (let p = e.popRxFrame(nic); p; p = e.popRxFrame(nic)) {
    const seg = parseTcp(parseFrame(p.frame).ip.payload);
    if (seg.data.length) httpChunks.push(seg.data);
    peerAck = seg.seq + seg.data.length + ((seg.flags & F.FIN) ? 1 : 0);
  }
  const httpResp = Buffer.concat(httpChunks).toString();
  assert.match(httpResp, /^HTTP\/1\.1 200 OK\r\n/);
  assert.ok(httpResp.endsWith('\r\n\r\npong-enc'));
  sendTcp(80, 51000, F.ACK | F.FIN, peerAck);
  while (e.popRxFrame(nic)) {}

  /* 5. MQTT 3.1.1 via ENC28J60 TCP */
  const mqttIp = ipBytes('203.0.113.83');
  seq = 8000;
  sendTcp(1883, 51001, F.SYN, 0, Buffer.alloc(0), mqttIp);
  const mSynAck = parseTcp(parseFrame(e.popRxFrame(nic).frame).ip.payload);
  sendTcp(1883, 51001, F.ACK, mSynAck.seq + 1, Buffer.alloc(0), mqttIp);
  sendTcp(1883, 51001, F.ACK | F.PSH, mSynAck.seq + 1, connectPacket({ clientId: 'enc-dev' }), mqttIp);
  let mRecv = Buffer.alloc(0);
  let mPeerSeq = mSynAck.seq + 1;
  for (let p = e.popRxFrame(nic); p; p = e.popRxFrame(nic)) {
    const seg = parseTcp(parseFrame(p.frame).ip.payload);
    if (seg.data.length) { mRecv = Buffer.concat([mRecv, seg.data]); mPeerSeq = seg.seq + seg.data.length; }
  }
  assert.equal(decodeServerPacket(mRecv).packet.type, PACKET.CONNACK);
  sendTcp(1883, 51001, F.ACK | F.PSH, mPeerSeq, publishPacket({ topic: 'enc/alive', payload: Buffer.from('1'), qos: 0, retain: false }), mqttIp);
  assert.equal(f.state().mqtt.topics['enc/alive'].last.payload, '1');
  while (e.popRxFrame(nic)) {}

  /* 6. 场景 request 动作 -> ENC28J60 固件 HTTP Server 应答 */
  f.send({ action: 'request', path: '/enc' });
  const reqSyn = parseTcp(parseFrame(e.popRxFrame(nic).frame).ip.payload);
  assert.equal(reqSyn.flags & F.SYN, F.SYN);
  assert.equal(reqSyn.dstPort, 80);
  let srvSeq = 9000;
  const replyLan = (flags, ackNum, data = Buffer.alloc(0)) => {
    e.sendFrame(nic, ipv4Frame({
      dstMac: ETHERNET_HOST_MAC, srcMac: myMac, src: myIp, dst: ipBytes(LAN_CLIENT_ADDRESS), proto: PROTO.TCP,
      payload: tcpPayload({ src: myIp, dst: ipBytes(LAN_CLIENT_ADDRESS), srcPort: 80, dstPort: reqSyn.srcPort, seq: srvSeq, ack: ackNum, flags, data }),
    }));
    srvSeq += data.length + ((flags & (F.SYN | F.FIN)) ? 1 : 0);
  };
  replyLan(F.SYN | F.ACK, reqSyn.seq + 1);
  let reqData = Buffer.alloc(0);
  let lanNext = reqSyn.seq + 1;
  for (let p = e.popRxFrame(nic); p; p = e.popRxFrame(nic)) {
    const seg = parseTcp(parseFrame(p.frame).ip.payload);
    if (seg.data.length) { reqData = Buffer.concat([reqData, seg.data]); lanNext = seg.seq + seg.data.length; }
  }
  assert.match(reqData.toString(), /^GET \/enc HTTP\/1\.1\r\n/);
  replyLan(F.ACK | F.PSH | F.FIN, lanNext, Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 13\r\nConnection: close\r\n\r\nfrom-enc28j60'));
  assert.deepEqual([f.state().requests[0].outcome, f.state().requests[0].status, f.state().requests[0].body], ['response', 200, 'from-enc28j60']);

  /* 7. 小型 ERX 环形缓冲（256 字节）验证指针回绕与溢出 RXERIF */
  const small = await spiFixture('enc28j60', { udpEcho: [7000] });
  const es = encHelpers(small);
  const sNic = es.initNic(myMac, { rxStart: 0x0000, rxEnd: 0x00ff, txStart: 0x0200 });
  for (let i = 0; i < 6; i++) {
    const tag = `wrap-${i}`;
    es.sendFrame(sNic, ipv4Frame({
      dstMac: ETHERNET_HOST_MAC, srcMac: myMac, src: myIp, dst: ipBytes('10.0.0.1'), proto: PROTO.UDP,
      payload: udpPayload({ src: myIp, dst: ipBytes('10.0.0.1'), srcPort: 52000, dstPort: 7000, data: Buffer.from(tag) }),
    }));
    const pkt = es.popRxFrame(sNic);
    assert.ok(pkt !== null, `packet ${i} survived ring wrap`);
    assert.equal(pkt.fcs, ethernetCrc32(pkt.frame));
    assert.equal(parseUdp(parseFrame(pkt.frame).ip.payload).data.toString(), tag);
  }
  /* 不读取直接连续注入 4 包（每包 70B，4*70 = 280B > 255B）触发溢出 */
  for (let i = 0; i < 4; i++) {
    es.sendFrame(sNic, ipv4Frame({
      dstMac: ETHERNET_HOST_MAC, srcMac: myMac, src: myIp, dst: ipBytes('10.0.0.1'), proto: PROTO.UDP,
      payload: udpPayload({ src: myIp, dst: ipBytes('10.0.0.1'), srcPort: 52000, dstPort: 7000, data: Buffer.from(`ovf-${i}`) }),
    }));
  }
  assert.equal(small.state().epktcnt, 3);
  assert.equal(small.state().rxDropped, 1);
  assert.equal(es.rcrEth(ENC28J60.CMN.EIR) & ENC28J60.EIR.RXERIF, ENC28J60.EIR.RXERIF);
});

/* ================================================================== *
 *  8. 边界回归：TLS SNI 拒绝、MQTT 遗嘱与断线动作、W5500 MACRAW/缓冲扩容、
 *     ENC28J60 ERXFCON/PHY 环回/硬件 RST、电源循环与 MQTT absent 断言
 * ================================================================== */
function buildTlsClientHello(host) {
  const name = Buffer.from(host, 'latin1');
  const sniExt = Buffer.alloc(9 + name.length);
  sniExt.writeUInt16BE(0, 0);                 // extension type = server_name
  sniExt.writeUInt16BE(5 + name.length, 2);   // extension len
  sniExt.writeUInt16BE(3 + name.length, 4);   // server_name_list len
  sniExt[6] = 0;                              // host_name
  sniExt.writeUInt16BE(name.length, 7);
  name.copy(sniExt, 9);
  const body = Buffer.concat([
    Buffer.from([0x03, 0x03]), Buffer.alloc(32, 0x11), // TLS 1.2 + random
    Buffer.from([0]),                                  // session id len = 0
    Buffer.from([0, 2, 0x13, 0x01]),                   // 1 cipher suite
    Buffer.from([1, 0]),                               // compression methods
    Buffer.from([(sniExt.length >> 8) & 0xff, sniExt.length & 0xff]),
    sniExt,
  ]);
  const hs = Buffer.concat([Buffer.from([1, 0, (body.length >> 8) & 0xff, body.length & 0xff]), body]);
  return Buffer.concat([Buffer.from([0x16, 0x03, 0x01, (hs.length >> 8) & 0xff, hs.length & 0xff]), hs]);
}

test('w5500 & enc28j60 edge cases: TLS SNI refusal, mqtt-disconnect will, MACRAW/resize, ERXFCON/loopback/RST, power cycle & absent checks', async () => {
  /* W5500: TLS SNI 识别拒绝、mqtt-disconnect 触发遗嘱、Sn_TXBUF_SIZE/RXBUF_SIZE 扩容、Socket 0 MACRAW、掉电再上电 */
  const f = await spiFixture('w5500', { http: { '/': 'ok' }, mqtt: true });
  const w = w5500Helpers(f);
  const mac = Buffer.from([0x02, 0x55, 0xaa, 0xbb, 0xcc, 0x01]);
  w.write(0, W5500.CMN.SHAR, [...mac]);
  w.write(0, W5500.CMN.SIPR, [192, 168, 1, 77]);

  /* TLS ClientHello -> tls-refused + SNI 记录 */
  w.write8(w.snReg(1), W5500.SN.MR, W5500.MR_PROTO.TCP);
  w.write16(w.snReg(1), W5500.SN.PORT, 42001);
  w.write8(w.snReg(1), W5500.SN.CR, W5500.CR.OPEN);
  w.write(w.snReg(1), W5500.SN.DIPR, [10, 0, 0, 44]);
  w.write16(w.snReg(1), W5500.SN.DPORT, 443);
  w.write8(w.snReg(1), W5500.SN.CR, W5500.CR.CONNECT);
  w.sockSend(1, buildTlsClientHello('tls.example.com'));
  assert.equal(w.read8(w.snReg(1), W5500.SN.SR), W5500.SR.SOCK_CLOSED);
  assert.deepEqual(f.state().tls, [{ to: '10.0.0.44:443', sni: 'tls.example.com', answered: false }]);
  assert.equal(f.state().connections.at(-1).outcome, 'tls-refused');

  /* MQTT 带遗嘱 + mqtt-disconnect 动作 */
  w.write8(w.snReg(2), W5500.SN.MR, W5500.MR_PROTO.TCP);
  w.write16(w.snReg(2), W5500.SN.PORT, 42002);
  w.write8(w.snReg(2), W5500.SN.CR, W5500.CR.OPEN);
  w.write(w.snReg(2), W5500.SN.DIPR, [203, 0, 113, 83]);
  w.write16(w.snReg(2), W5500.SN.DPORT, 1883);
  w.write8(w.snReg(2), W5500.SN.CR, W5500.CR.CONNECT);
  w.sockSend(2, connectPacket({ clientId: 'will-node', cleanSession: false, will: { topic: 'node/status', payload: 'offline', qos: 0, retain: true } }));
  assert.equal(decodeServerPacket(w.sockRecv(2)).packet.type, PACKET.CONNACK);
  f.send({ action: 'mqtt-disconnect', clientId: 'will-node' });
  assert.equal(w.read8(w.snReg(2), W5500.SN.SR), W5500.SR.SOCK_CLOSED);
  assert.equal(f.state().mqtt.retained['node/status'].payload, 'offline');

  /* Socket 0 扩容至 4KB + MACRAW 原始以太网帧收发 */
  w.write8(w.snReg(0), W5500.SN.TXBUF_SIZE, 4);
  w.write8(w.snReg(0), W5500.SN.RXBUF_SIZE, 4);
  assert.equal(w.read16(w.snReg(0), W5500.SN.TX_FSR), 4096);
  w.write8(w.snReg(0), W5500.SN.MR, W5500.MR_PROTO.MACRAW);
  w.write8(w.snReg(0), W5500.SN.CR, W5500.CR.OPEN);
  assert.equal(w.read8(w.snReg(0), W5500.SN.SR), W5500.SR.SOCK_MACRAW);
  w.sockSend(0, arpFrame({ op: 1, senderMac: mac, senderIp: ipBytes('192.168.1.77'), targetIp: ipBytes('192.168.1.1') }));
  const macrawRx = w.sockRecv(0);
  assert.equal(macrawRx.readUInt16BE(0), macrawRx.length);
  assert.equal(parseFrame(macrawRx.subarray(2)).arp.op, 2);

  /* W5500 掉电再上电 */
  f.send({ power: false });
  assert.equal(w.read8(0, W5500.CMN.VERSIONR), 0xff);
  f.send({ power: true });
  assert.equal(w.read8(0, W5500.CMN.VERSIONR), 0x04);
  assert.equal(f.state().ip, '0.0.0.0');

  /* ENC28J60: ERXFCON 过滤、PHY 环回、硬件 RST 与掉电再上电 */
  const fe = await spiFixture('enc28j60');
  const e = encHelpers(fe);
  const encMac = Buffer.from([0x02, 0x28, 0x60, 0x00, 0x00, 0x01]);
  const nic = e.initNic(encMac);

  /* PHY 环回（PHCON1.PLOOPBK = 0x4000）：发出的单播帧回环进 ERX */
  e.writePhy(ENC28J60.PHY.PHCON1, 0x4000);
  const loopFrame = Buffer.concat([encMac, encMac, Buffer.from([0x88, 0xb5]), Buffer.from('loopback-test')]);
  e.sendFrame(nic, loopFrame);
  const looped = e.popRxFrame(nic);
  assert.ok(looped !== null);
  assert.equal(looped.frame.subarray(14, 27).toString(), 'loopback-test');

  /* 关掉 BCEN 只保留 UCEN，环回广播帧应被过滤 */
  e.setBank(1);
  e.wcr(ENC28J60.B1.ERXFCON, ENC28J60.ERXFCON.UCEN | ENC28J60.ERXFCON.CRCEN);
  const bcastFrame = Buffer.concat([Buffer.alloc(6, 0xff), encMac, Buffer.from([0x88, 0xb5]), Buffer.from('drop-me')]);
  e.sendFrame(nic, bcastFrame);
  assert.equal(e.popRxFrame(nic), null, 'broadcast filtered out when BCEN=0');

  /* 硬件 RST 复位与电源循环 */
  fe.drive('rst', 0);
  assert.equal(fe.state().mac, '00:00:00:00:00:00');
  assert.equal(e.rcrEth(ENC28J60.CMN.ESTAT), 0xff);
  fe.drive('rst', 1);
  assert.equal(e.rcrEth(ENC28J60.CMN.ESTAT), 0x01);
  fe.send({ power: false });
  assert.equal(e.rcrEth(ENC28J60.CMN.ESTAT), 0xff);
  fe.send({ power: true });
  e.setBank(3);
  assert.equal(e.rcrEth(ENC28J60.B3.EREVID), 0x06);

  /* mqtt.topics / mqtt.retained 的 absent 断言口径（与 wifi-ap 一致） */
  const port = new McuPort({
    engine: 'fixture', caps: ['spi'], resolve: (pin) => pin,
    hw: { nowUs: () => 0, input() {}, spiIndex: () => 0 }, buses: { spi: 1 },
  });
  port.powered = true;
  const circuit = await loadCircuit({
    devices: [{ id: 'eth', type: 'w5500', pins: { mosi: 'D11', sck: 'D13', cs: 'D10' }, mqtt: true }],
    expect: [
      { device: 'eth', path: 'mqtt.topics.never/seen.count', equals: 0 },
      { device: 'eth', path: 'mqtt.retained.never/seen', equals: null },
    ],
  });
  const world = createWorld({ circuit, port });
  assert.deepEqual(world.checks().map((c) => c.ok), [true, true]);
});
