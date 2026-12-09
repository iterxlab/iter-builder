/**
 * [INPUT]: 依赖 Microchip《ENC28J60 Stand-Alone Ethernet Controller with SPI Interface Data Sheet》DS39662E（2012）
 *          （§3.1–3.3 4-Bank 控制寄存器与 MII/PHY 寄存器、§4.2 SPI 操作码 RCR/RBM/WCR/WBM/BFS/BFC/SRC 与 MAC/MII 读哑字节、
 *          §6–7 8 KB 双口收发环形缓冲与 6 字节接收状态向量 + IEEE 802.3 CRC-32 FCS、§8 ERXFCON 过滤、§11 DMA、§12 中断）；
 *          复用 node:zlib 的原生 crc32、../define 的 observe，./ethernet-lan 的虚拟局域网对端。
 * [OUTPUT]: 对外提供 enc28j60 设备定义（type: 'enc28j60', chips: ['ENC28J60']，含默认导出）与 ENC28J60 寄存器/操作码/PHY 常量表、ethernetCrc32 纯函数。
 * [POS]: sim/devices/net 的 Microchip ENC28J60 SPI MAC+PHY 以太网控制器模型；兼容 EtherCard 与 UIPEthernet，
 *        将固件构造的原始以太网帧（ARP/DHCP/IPv4/ICMP/UDP/TCP）接入 ./ethernet-lan 虚拟局域网并按硬件接收状态向量写回 ERX 环形缓冲。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { crc32 } from 'node:zlib';
import { observe } from '../define.mjs';
import {
  checkEthernetLanParams, createEthernetLan, ETHERNET_LAN_ACTIONS, ETHERNET_LAN_OBSERVATIONS,
  ETHERNET_LAN_PARAMS, ETHERNET_LAN_SET_PARAMS, ETHERNET_LAN_VALIDATE,
} from './ethernet-lan.mjs';

const RAM_SIZE = 8192;
const RAM_MASK = RAM_SIZE - 1;
const EREVID_B7 = 0x06;
const PHID1_VAL = 0x0083;
const PHID2_VAL = 0x1400;

/* SPI 操作码（高 3 位） */
const OP = Object.freeze({
  RCR: 0x00, RBM: 0x3a, WCR: 0x40, WBM: 0x7a, BFS: 0x80, BFC: 0xa0, SRC: 0xff,
});

/* 公共寄存器（四组 Bank 的 0x1B..0x1F） */
const CMN = Object.freeze({
  EIE: 0x1b, EIR: 0x1c, ESTAT: 0x1d, ECON2: 0x1e, ECON1: 0x1f,
});

/* Bank 0 寄存器 */
const B0 = Object.freeze({
  ERDPTL: 0x00, ERDPTH: 0x01, EWRPTL: 0x02, EWRPTH: 0x03,
  ETXSTL: 0x04, ETXSTH: 0x05, ETXNDL: 0x06, ETXNDH: 0x07,
  ERXSTL: 0x08, ERXSTH: 0x09, ERXNDL: 0x0a, ERXNDH: 0x0b,
  ERXRDPTL: 0x0c, ERXRDPTH: 0x0d, ERXWRPTL: 0x0e, ERXWRPTH: 0x0f,
  EDMASTL: 0x10, EDMASTH: 0x11, EDMANDL: 0x12, EDMANDH: 0x13,
  EDMADSTL: 0x14, EDMADSTH: 0x15, EDMACSL: 0x16, EDMACSH: 0x17,
});

/* Bank 1 寄存器 */
const B1 = Object.freeze({
  EHT0: 0x00, EPMM0: 0x08, EPMCSL: 0x10, EPMCSH: 0x11, EPMOL: 0x14, EPMOH: 0x15,
  ERXFCON: 0x18, EPKTCNT: 0x19,
});

/* Bank 2 寄存器（全为 MAC/MII，RCR 带 1 个哑字节） */
const B2 = Object.freeze({
  MACON1: 0x00, MACON3: 0x02, MACON4: 0x03, MABBIPG: 0x04,
  MAIPGL: 0x06, MAIPGH: 0x07, MACLCON1: 0x08, MACLCON2: 0x09,
  MAMXFLL: 0x0a, MAMXFLH: 0x0b, MICMD: 0x12, MIREGADR: 0x14,
  MIWRL: 0x16, MIWRH: 0x17, MIRDL: 0x18, MIRDH: 0x19,
});

/* Bank 3 寄存器（0x00..0x05 与 0x0A 为 MAC/MII，其余含 EREVID 为 ETH） */
const B3 = Object.freeze({
  MAADR5: 0x00, MAADR6: 0x01, MAADR3: 0x02, MAADR4: 0x03, MAADR1: 0x04, MAADR2: 0x05,
  EBSTSD: 0x06, EBSTCON: 0x07, EBSTCSL: 0x08, EBSTCSH: 0x09, MISTAT: 0x0a,
  EREVID: 0x12, ECOCON: 0x15, EFLOCON: 0x17, EPAUSL: 0x18, EPAUSH: 0x19,
});

/* PHY 寄存器地址（经 MII 访问） */
const PHY = Object.freeze({
  PHCON1: 0x00, PHSTAT1: 0x01, PHID1: 0x02, PHID2: 0x03,
  PHCON2: 0x10, PHSTAT2: 0x11, PHIE: 0x12, PHIR: 0x13, PHLCON: 0x14,
});

/* 常用位掩码 */
const EIE = Object.freeze({ INTIE: 0x80, PKTIE: 0x40, DMAIE: 0x20, LINKIE: 0x10, TXIE: 0x08, TXERIE: 0x02, RXERIE: 0x01 });
const EIR = Object.freeze({ PKTIF: 0x40, DMAIF: 0x20, LINKIF: 0x10, TXIF: 0x08, TXERIF: 0x02, RXERIF: 0x01 });
const ESTAT = Object.freeze({ INT: 0x80, BUFFER: 0x40, LATECOL: 0x10, RXBUSY: 0x04, TXABRT: 0x02, CLKRDY: 0x01 });
const ECON2 = Object.freeze({ AUTOINC: 0x80, PKTDEC: 0x40, PWRSV: 0x20, VRPS: 0x08 });
const ECON1 = Object.freeze({ TXRST: 0x80, RXRST: 0x40, DMAST: 0x20, CSUMEN: 0x10, TXRTS: 0x08, RXEN: 0x04, BSEL: 0x03 });
const ERXFCON = Object.freeze({ UCEN: 0x80, ANDOR: 0x40, CRCEN: 0x20, PMEN: 0x10, MPEN: 0x08, HTEN: 0x04, MCEN: 0x02, BCEN: 0x01 });
const MACON1 = Object.freeze({ TXPAUS: 0x08, RXPAUS: 0x04, PASSALL: 0x02, MARXEN: 0x01 });
const MICMD = Object.freeze({ MIISCAN: 0x02, MIIRD: 0x01 });

export const ENC28J60 = Object.freeze({
  OP, CMN, B0, B1, B2, B3, PHY, EIE, EIR, ESTAT, ECON2, ECON1, ERXFCON, MACON1, MICMD,
  EREVID: EREVID_B7, PHID1: PHID1_VAL, PHID2: PHID2_VAL,
});

/* IEEE 802.3 以太网 CRC-32（反射多项式 0xEDB88320，走 Node 原生 SIMD zlib.crc32） */
export function ethernetCrc32(bytes) {
  if (!bytes.length) return 0;
  return crc32(ArrayBuffer.isView(bytes) ? bytes : Uint8Array.from(bytes));
}

const isMacOrMii = (bank, addr) => {
  if (addr >= 0x1b) return false;
  if (bank === 2) return true;
  if (bank === 3) return (addr <= 0x05) || addr === B3.MISTAT;
  return false;
};

const HEX2 = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const macText = (b) => `${HEX2[b[0]]}:${HEX2[b[1]]}:${HEX2[b[2]]}:${HEX2[b[3]]}:${HEX2[b[4]]}:${HEX2[b[5]]}`;
const isBroadcastMac = (b) => b[0] === 0xff && b[1] === 0xff && b[2] === 0xff && b[3] === 0xff && b[4] === 0xff && b[5] === 0xff;
const isMulticastMac = (b) => (b[0] & 1) === 1 && !isBroadcastMac(b);

const ENC28J60_OBSERVATIONS = [
  ...ETHERNET_LAN_OBSERVATIONS,
  ...observe({
    boolean: 'rxEnabled intLow',
    number: 'revision bank epktcnt eir eie estat phstat1 phstat2 txPackets rxPackets rxDropped txBytes rxBytes unmodeled',
    string: 'mac',
  }),
];

export const enc28j60 = {
  type: 'enc28j60',
  chips: ['ENC28J60'],
  needs: ['spi'],
  pins: ['mosi', 'sck', 'cs'],
  optionalPins: ['miso', 'rst', 'int'],
  params: { ...ETHERNET_LAN_PARAMS },
  checkParams: checkEthernetLanParams,
  actions: ETHERNET_LAN_ACTIONS,
  setParams: ETHERNET_LAN_SET_PARAMS,
  validate: ETHERNET_LAN_VALIDATE,
  observations: ENC28J60_OBSERVATIONS,
  create(io) {
    let link = io.params.link;
    const ram = new Uint8Array(RAM_SIZE);

    /* 通用寄存器 */
    let eie = 0x00;
    let eir = 0x00; // 不含动态 PKTIF，读取时按 epktcnt > 0 合成
    let estat = ESTAT.CLKRDY;
    let econ2 = ECON2.AUTOINC;
    let econ1 = 0x00;

    /* Bank 0 指针 */
    let erdpt = 0x05fa;
    let ewrpt = 0x0000;
    let etxst = 0x0000;
    let etxnd = 0x0000;
    let erxst = 0x05fa;
    let erxnd = 0x1fff;
    let erxrdpt = 0x05fa;
    let erxrdptLow = 0xfa;
    let erxwrpt = 0x0000;
    let edmast = 0x0000;
    let edmand = 0x0000;
    let edmadst = 0x0000;
    let edmacs = 0x0000;

    /* Bank 1 过滤与包计数 */
    const b1Regs = new Uint8Array(24); // EHT0..EPMOH (0x00..0x17)
    let erxfcon = ERXFCON.UCEN | ERXFCON.CRCEN | ERXFCON.BCEN; // 0xA1
    let epktcnt = 0;

    /* Bank 2 MAC/MII */
    let macon1 = 0x00;
    let macon3 = 0x00;
    let macon4 = 0x00;
    let mabbipg = 0x00;
    let maipg = 0x0000;
    let maclcon1 = 0x0f;
    let maclcon2 = 0x37;
    let mamxfl = 0x0600;
    let micmd = 0x00;
    let miregadr = 0x00;
    let miwr = 0x0000;
    let mird = 0x0000;

    /* Bank 3 MAC 地址（按线序 MAADR1..MAADR6）与其他寄存器 */
    const mac = Buffer.alloc(6);
    const b3Extra = new Uint8Array(0x1b);

    /* PHY 寄存器 */
    let phcon1 = 0x0000;
    let phcon2 = 0x0000;
    let phie = 0x0000;
    let phir = 0x0000;
    let phlcon = 0x3422;
    let llstat = link;

    /* 观测统计 */
    let txPackets = 0;
    let rxPackets = 0;
    let rxDropped = 0;
    let txBytes = 0;
    let rxBytes = 0;
    let unmodeled = 0;

    /* SPI 事务状态 */
    let cmd = null;
    let op = -1;
    let arg = 0;
    let step = 0;
    let badMode = false;

    const hasRst = io.has('rst');
    const hasInt = io.has('int');
    const isResetHeld = () => hasRst && io.level('rst') === 0;
    const effectiveLink = () => link && !(phcon1 & 0x0800) && !(econ2 & ECON2.PWRSV);
    const currentBank = () => econ1 & ECON1.BSEL;
    const currentEir = () => (eir & ~EIR.PKTIF) | (epktcnt > 0 ? EIR.PKTIF : 0);
    const isIntLow = () => Boolean((eie & EIE.INTIE) && (currentEir() & eie & 0x7b));
    const currentEstat = () => (estat & ~ESTAT.INT) | (isIntLow() ? ESTAT.INT : 0) | ESTAT.CLKRDY;
    const currentPhstat1 = () => 0x1800 | (llstat ? 0x0004 : 0);
    const currentPhstat2 = () => (effectiveLink() ? 0x0400 : 0) | ((phcon1 & 0x0100) ? 0x0200 : 0);
    const updateInt = () => { if (hasInt) io.drive('int', isIntLow() ? 0 : 1); };

    function setLinkState(nextLink) {
      const prev = effectiveLink();
      link = nextLink;
      const nowUp = effectiveLink();
      if (!nowUp) llstat = false;
      if (prev !== nowUp) {
        phir |= 0x0014; // PLNKIF | PGIF
        if ((phie & 0x0012) === 0x0012) eir |= EIR.LINKIF;
        if (!nowUp) lan.dropAll('link-down');
        updateInt();
        io.mark();
      }
    }

    /* ---------------- MII / PHY 读写 ---------------- */
    function readPhy(reg) {
      switch (reg & 0x1f) {
        case PHY.PHCON1: return phcon1;
        case PHY.PHSTAT1: {
          const val = currentPhstat1();
          llstat = effectiveLink();
          return val;
        }
        case PHY.PHID1: return PHID1_VAL;
        case PHY.PHID2: return PHID2_VAL;
        case PHY.PHCON2: return phcon2;
        case PHY.PHSTAT2: return currentPhstat2();
        case PHY.PHIE: return phie;
        case PHY.PHIR: {
          const val = phir;
          phir = 0;
          eir &= ~EIR.LINKIF;
          updateInt();
          return val;
        }
        case PHY.PHLCON: return phlcon;
        default:
          unmodeled++;
          return 0x0000;
      }
    }

    function writePhy(reg, val) {
      switch (reg & 0x1f) {
        case PHY.PHCON1:
          if (val & 0x8000) {
            phcon1 = 0x0000; phcon2 = 0x0000; phie = 0x0000; phir = 0x0000; phlcon = 0x3422;
            llstat = effectiveLink();
          } else {
            phcon1 = val & 0x4980;
          }
          return;
        case PHY.PHCON2: phcon2 = val & 0x6500; return;
        case PHY.PHIE: phie = val & 0x0012; return;
        case PHY.PHLCON: phlcon = val & 0x3fff; return;
        case PHY.PHSTAT1: case PHY.PHSTAT2: case PHY.PHID1: case PHY.PHID2: case PHY.PHIR:
          return; // RO
        default:
          unmodeled++;
      }
    }

    /* ---------------- RX 环形缓冲辅助（DS39662E §7.2） ---------------- */
    function rxRingSize() {
      return erxnd >= erxst ? (erxnd - erxst + 1) : 0;
    }
    function rxAdvance(ptr, n) {
      const size = rxRingSize();
      if (size <= 0) return ptr & RAM_MASK;
      const offset = ptr >= erxst && ptr <= erxnd ? ptr - erxst : 0;
      return erxst + ((offset + n) % size);
    }
    function rxFreeSpace() {
      const size = rxRingSize();
      if (size <= 1) return 0;
      if (erxwrpt > erxrdpt) return (size - 1) - (erxwrpt - erxrdpt);
      if (erxwrpt < erxrdpt) return (erxrdpt - erxwrpt) - 1;
      return epktcnt === 0 ? size - 1 : 0;
    }

    function passesFilter(frame) {
      if (erxfcon === 0) return true;
      const andMode = Boolean(erxfcon & ERXFCON.ANDOR);
      let anyEnabled = false;
      let anyHit = false;
      if (erxfcon & ERXFCON.UCEN) {
        anyEnabled = true;
        const hit = frame[0] === mac[0] && frame[1] === mac[1] && frame[2] === mac[2]
          && frame[3] === mac[3] && frame[4] === mac[4] && frame[5] === mac[5];
        if (andMode) { if (!hit) return false; } else if (hit) anyHit = true;
      }
      if (erxfcon & ERXFCON.BCEN) {
        anyEnabled = true;
        const hit = isBroadcastMac(frame);
        if (andMode) { if (!hit) return false; } else if (hit) anyHit = true;
      }
      if (erxfcon & ERXFCON.MCEN) {
        anyEnabled = true;
        const hit = isMulticastMac(frame);
        if (andMode) { if (!hit) return false; } else if (hit) anyHit = true;
      }
      return !anyEnabled || andMode || anyHit;
    }

    const rxPadBuf = Buffer.alloc(60);
    function receiveFrame(frame) {
      if (!effectiveLink() || isResetHeld()) return;
      if (!(econ1 & ECON1.RXEN) || !(macon1 & MACON1.MARXEN) || (econ1 & ECON1.RXRST)) return;
      if (!frame || frame.length < 14) return;
      if (!passesFilter(frame)) return;

      /* IEEE 802.3 最小帧长 60B + 4B CRC-32 FCS = 64B */
      let body = frame;
      if (frame.length < 60) {
        frame.copy(rxPadBuf, 0);
        rxPadBuf.fill(0, frame.length);
        body = rxPadBuf;
      }
      const wireLen = body.length + 4;

      if (!(macon3 & 0x04) && mamxfl > 0 && wireLen > mamxfl) {
        rxDropped++;
        eir |= EIR.RXERIF;
        updateInt();
        return;
      }

      const rawLen = 6 + wireLen;
      const totalLen = rawLen + (rawLen & 1); // NextPacketPtr 必须偶对齐（DS39662E §7.2.2）
      if (epktcnt >= 255 || totalLen > rxFreeSpace()) {
        rxDropped++;
        eir |= EIR.RXERIF;
        updateInt();
        return;
      }

      const fcsVal = ethernetCrc32(body);
      const nextPtr = rxAdvance(erxwrpt, totalLen);
      const status = 0x0080 | (isBroadcastMac(frame) ? 0x0200 : isMulticastMac(frame) ? 0x0100 : 0);

      let wp = erxwrpt;
      ram[wp] = nextPtr & 0xff; wp = wp === erxnd ? erxst : ((wp + 1) & RAM_MASK);
      ram[wp] = (nextPtr >> 8) & 0x1f; wp = wp === erxnd ? erxst : ((wp + 1) & RAM_MASK);
      ram[wp] = wireLen & 0xff; wp = wp === erxnd ? erxst : ((wp + 1) & RAM_MASK);
      ram[wp] = (wireLen >> 8) & 0xff; wp = wp === erxnd ? erxst : ((wp + 1) & RAM_MASK);
      ram[wp] = status & 0xff; wp = wp === erxnd ? erxst : ((wp + 1) & RAM_MASK);
      ram[wp] = (status >> 8) & 0xff; wp = wp === erxnd ? erxst : ((wp + 1) & RAM_MASK);
      if (erxnd >= erxst && wp >= erxst && wp <= erxnd) {
        const first = Math.min(body.length, erxnd - wp + 1);
        ram.set(body.subarray(0, first), wp);
        wp = wp + first > erxnd ? erxst : wp + first;
        if (first < body.length) {
          const rest = body.length - first;
          ram.set(body.subarray(first), wp);
          wp = wp + rest > erxnd ? erxst : wp + rest;
        }
      } else {
        for (let i = 0; i < body.length; i++) {
          ram[wp] = body[i];
          wp = wp === erxnd ? erxst : ((wp + 1) & RAM_MASK);
        }
      }
      ram[wp] = fcsVal & 0xff; wp = wp === erxnd ? erxst : ((wp + 1) & RAM_MASK);
      ram[wp] = (fcsVal >>> 8) & 0xff; wp = wp === erxnd ? erxst : ((wp + 1) & RAM_MASK);
      ram[wp] = (fcsVal >>> 16) & 0xff; wp = wp === erxnd ? erxst : ((wp + 1) & RAM_MASK);
      ram[wp] = (fcsVal >>> 24) & 0xff; wp = wp === erxnd ? erxst : ((wp + 1) & RAM_MASK);
      if (rawLen & 1) {
        ram[wp] = 0x00;
        wp = wp === erxnd ? erxst : ((wp + 1) & RAM_MASK);
      }

      erxwrpt = nextPtr;
      epktcnt++;
      rxPackets++;
      rxBytes += frame.length;
      updateInt();
      io.mark();
    }

    const lan = createEthernetLan({ io, toDevice: receiveFrame, getLink: effectiveLink });

    /* ---------------- TX 发送与硬件 DMA（DS39662E §7.1 & §11） ---------------- */
    const dmaScratch = new Uint8Array(RAM_SIZE + 1);
    function transmitPacket() {
      econ1 &= ~ECON1.TXRTS;
      if (econ1 & ECON1.TXRST) return;
      const len = (etxnd - etxst) & RAM_MASK;
      const frame = Buffer.allocUnsafe(len);
      if (len > 0) {
        const start = (etxst + 1) & RAM_MASK;
        const first = Math.min(len, RAM_SIZE - start);
        frame.set(ram.subarray(start, start + first), 0);
        if (first < len) frame.set(ram.subarray(0, len - first), first);
      }

      /* 写入 7 字节 Transmit Status Vector 到 ETXND + 1..7 */
      const totalBytes = len + 4;
      const tsv0 = totalBytes & 0xff;
      const tsv1 = (totalBytes >> 8) & 0xff;
      const tsv2 = 0x80 | (len >= 6 && isBroadcastMac(frame) ? 0x02 : len >= 6 && isMulticastMac(frame) ? 0x01 : 0);
      ram[(etxnd + 1) & RAM_MASK] = tsv0;
      ram[(etxnd + 2) & RAM_MASK] = tsv1;
      ram[(etxnd + 3) & RAM_MASK] = tsv2;
      ram[(etxnd + 4) & RAM_MASK] = 0x00;
      ram[(etxnd + 5) & RAM_MASK] = tsv0;
      ram[(etxnd + 6) & RAM_MASK] = tsv1;
      ram[(etxnd + 7) & RAM_MASK] = 0x00;

      eir |= EIR.TXIF;
      txPackets++;
      txBytes += len;
      updateInt();
      io.mark();

      if (len >= 14) {
        if (phcon1 & 0x4000) lan.batch(() => receiveFrame(frame));
        else lan.fromDevice(frame);
      }
    }

    function executeDma() {
      econ1 &= ~ECON1.DMAST;
      const inRx = edmast >= erxst && edmast <= erxnd && erxnd >= erxst;
      let cur = edmast;
      if (econ1 & ECON1.CSUMEN) {
        let sum = 0;
        let hi = -1;
        for (let guard = 0; guard <= RAM_SIZE; guard++) {
          const b = ram[cur];
          if (hi < 0) hi = b;
          else { sum += (hi << 8) | b; hi = -1; }
          if (cur === edmand) break;
          cur = inRx ? (cur === erxnd ? erxst : ((cur + 1) & RAM_MASK)) : ((cur + 1) & RAM_MASK);
        }
        if (hi >= 0) sum += hi << 8;
        while (sum >> 16) sum = (sum & 0xffff) + (sum >> 16);
        edmacs = (~sum) & 0xffff;
      } else {
        let count = 0;
        for (let guard = 0; guard <= RAM_SIZE; guard++) {
          dmaScratch[count++] = ram[cur];
          if (cur === edmand) break;
          cur = inRx ? (cur === erxnd ? erxst : ((cur + 1) & RAM_MASK)) : ((cur + 1) & RAM_MASK);
        }
        let dst = edmadst;
        let off = 0;
        while (off < count) {
          const chunk = Math.min(count - off, RAM_SIZE - dst);
          ram.set(dmaScratch.subarray(off, off + chunk), dst);
          off += chunk;
          dst = (dst + chunk) & RAM_MASK;
        }
        edmadst = dst;
      }
      eir |= EIR.DMAIF;
      updateInt();
    }

    /* ---------------- 寄存器读写（纯读无副作用，供 next() 复用） ---------------- */
    function readReg(bank, a) {
      if (a === CMN.EIE) return eie;
      if (a === CMN.EIR) return currentEir();
      if (a === CMN.ESTAT) return currentEstat();
      if (a === CMN.ECON2) return econ2 & ~ECON2.PKTDEC;
      if (a === CMN.ECON1) return econ1;
      if (bank === 0) {
        switch (a) {
          case B0.ERDPTL: return erdpt & 0xff;
          case B0.ERDPTH: return (erdpt >> 8) & 0x1f;
          case B0.EWRPTL: return ewrpt & 0xff;
          case B0.EWRPTH: return (ewrpt >> 8) & 0x1f;
          case B0.ETXSTL: return etxst & 0xff;
          case B0.ETXSTH: return (etxst >> 8) & 0x1f;
          case B0.ETXNDL: return etxnd & 0xff;
          case B0.ETXNDH: return (etxnd >> 8) & 0x1f;
          case B0.ERXSTL: return erxst & 0xff;
          case B0.ERXSTH: return (erxst >> 8) & 0x1f;
          case B0.ERXNDL: return erxnd & 0xff;
          case B0.ERXNDH: return (erxnd >> 8) & 0x1f;
          case B0.ERXRDPTL: return erxrdpt & 0xff;
          case B0.ERXRDPTH: return (erxrdpt >> 8) & 0x1f;
          case B0.ERXWRPTL: return erxwrpt & 0xff;
          case B0.ERXWRPTH: return (erxwrpt >> 8) & 0x1f;
          case B0.EDMASTL: return edmast & 0xff;
          case B0.EDMASTH: return (edmast >> 8) & 0x1f;
          case B0.EDMANDL: return edmand & 0xff;
          case B0.EDMANDH: return (edmand >> 8) & 0x1f;
          case B0.EDMADSTL: return edmadst & 0xff;
          case B0.EDMADSTH: return (edmadst >> 8) & 0x1f;
          case B0.EDMACSL: return edmacs & 0xff;
          case B0.EDMACSH: return (edmacs >> 8) & 0xff;
          default: return 0x00;
        }
      }
      if (bank === 1) {
        if (a < b1Regs.length) return b1Regs[a];
        if (a === B1.ERXFCON) return erxfcon;
        if (a === B1.EPKTCNT) return epktcnt;
        return 0x00;
      }
      if (bank === 2) {
        switch (a) {
          case B2.MACON1: return macon1;
          case B2.MACON3: return macon3;
          case B2.MACON4: return macon4;
          case B2.MABBIPG: return mabbipg;
          case B2.MAIPGL: return maipg & 0xff;
          case B2.MAIPGH: return (maipg >> 8) & 0x7f;
          case B2.MACLCON1: return maclcon1;
          case B2.MACLCON2: return maclcon2;
          case B2.MAMXFLL: return mamxfl & 0xff;
          case B2.MAMXFLH: return (mamxfl >> 8) & 0xff;
          case B2.MICMD: return micmd;
          case B2.MIREGADR: return miregadr;
          case B2.MIWRL: return miwr & 0xff;
          case B2.MIWRH: return (miwr >> 8) & 0xff;
          case B2.MIRDL: return mird & 0xff;
          case B2.MIRDH: return (mird >> 8) & 0xff;
          default: return 0x00;
        }
      }
      if (bank === 3) {
        switch (a) {
          case B3.MAADR5: return mac[4];
          case B3.MAADR6: return mac[5];
          case B3.MAADR3: return mac[2];
          case B3.MAADR4: return mac[3];
          case B3.MAADR1: return mac[0];
          case B3.MAADR2: return mac[1];
          case B3.MISTAT: return (micmd & MICMD.MIISCAN) ? 0x02 : 0x00;
          case B3.EREVID: return EREVID_B7;
          default: return a < b3Extra.length ? b3Extra[a] : 0x00;
        }
      }
      return 0x00;
    }

    function writeReg(bank, a, val) {
      if (a === CMN.EIE) { eie = val & 0xfb; updateInt(); return; }
      if (a === CMN.EIR) { eir = (eir & EIR.LINKIF) | (val & 0x2b); updateInt(); return; } // PKTIF/LINKIF 只读
      if (a === CMN.ESTAT) { estat = (estat & 0xc5) | (val & 0x12); return; }
      if (a === CMN.ECON2) {
        econ2 = val & 0xa8;
        if (val & ECON2.PKTDEC) {
          if (epktcnt > 0) epktcnt--;
          updateInt();
          io.mark();
        }
        return;
      }
      if (a === CMN.ECON1) {
        econ1 = val;
        if (val & ECON1.RXRST) { epktcnt = 0; erxwrpt = erxst; updateInt(); }
        if (val & ECON1.DMAST) executeDma();
        if (val & ECON1.TXRTS) transmitPacket();
        io.mark();
        return;
      }
      if (bank === 0) {
        switch (a) {
          case B0.ERDPTL: erdpt = (erdpt & 0x1f00) | val; return;
          case B0.ERDPTH: erdpt = ((val & 0x1f) << 8) | (erdpt & 0xff); return;
          case B0.EWRPTL: ewrpt = (ewrpt & 0x1f00) | val; return;
          case B0.EWRPTH: ewrpt = ((val & 0x1f) << 8) | (ewrpt & 0xff); return;
          case B0.ETXSTL: etxst = (etxst & 0x1f00) | val; return;
          case B0.ETXSTH: etxst = ((val & 0x1f) << 8) | (etxst & 0xff); return;
          case B0.ETXNDL: etxnd = (etxnd & 0x1f00) | val; return;
          case B0.ETXNDH: etxnd = ((val & 0x1f) << 8) | (etxnd & 0xff); return;
          case B0.ERXSTL: erxst = (erxst & 0x1f00) | val; erxwrpt = erxst; return;
          case B0.ERXSTH: erxst = ((val & 0x1f) << 8) | (erxst & 0xff); erxwrpt = erxst; return;
          case B0.ERXNDL: erxnd = (erxnd & 0x1f00) | val; return;
          case B0.ERXNDH: erxnd = ((val & 0x1f) << 8) | (erxnd & 0xff); return;
          case B0.ERXRDPTL: erxrdptLow = val; return;
          case B0.ERXRDPTH: erxrdpt = ((val & 0x1f) << 8) | erxrdptLow; return;
          case B0.ERXWRPTL: erxwrpt = (erxwrpt & 0x1f00) | val; return;
          case B0.ERXWRPTH: erxwrpt = ((val & 0x1f) << 8) | (erxwrpt & 0xff); return;
          case B0.EDMASTL: edmast = (edmast & 0x1f00) | val; return;
          case B0.EDMASTH: edmast = ((val & 0x1f) << 8) | (edmast & 0xff); return;
          case B0.EDMANDL: edmand = (edmand & 0x1f00) | val; return;
          case B0.EDMANDH: edmand = ((val & 0x1f) << 8) | (edmand & 0xff); return;
          case B0.EDMADSTL: edmadst = (edmadst & 0x1f00) | val; return;
          case B0.EDMADSTH: edmadst = ((val & 0x1f) << 8) | (edmadst & 0xff); return;
          case B0.EDMACSL: edmacs = (edmacs & 0xff00) | val; return;
          case B0.EDMACSH: edmacs = (val << 8) | (edmacs & 0xff); return;
          default: return;
        }
      }
      if (bank === 1) {
        if (a < b1Regs.length) { b1Regs[a] = val; return; }
        if (a === B1.ERXFCON) { erxfcon = val; return; }
        return; // EPKTCNT 只读
      }
      if (bank === 2) {
        switch (a) {
          case B2.MACON1: macon1 = val & 0x0f; io.mark(); return;
          case B2.MACON3: macon3 = val; return;
          case B2.MACON4: macon4 = val & 0x73; return;
          case B2.MABBIPG: mabbipg = val & 0x7f; return;
          case B2.MAIPGL: maipg = (maipg & 0x7f00) | (val & 0x7f); return;
          case B2.MAIPGH: maipg = ((val & 0x7f) << 8) | (maipg & 0x7f); return;
          case B2.MACLCON1: maclcon1 = val & 0x0f; return;
          case B2.MACLCON2: maclcon2 = val & 0x3f; return;
          case B2.MAMXFLL: mamxfl = (mamxfl & 0xff00) | val; return;
          case B2.MAMXFLH: mamxfl = (val << 8) | (mamxfl & 0xff); return;
          case B2.MICMD: {
            const prev = micmd;
            micmd = val & 0x03;
            if (((micmd & MICMD.MIIRD) && !(prev & MICMD.MIIRD)) || (micmd & MICMD.MIISCAN)) {
              mird = readPhy(miregadr);
            }
            return;
          }
          case B2.MIREGADR:
            miregadr = val & 0x1f;
            if (micmd & MICMD.MIISCAN) mird = readPhy(miregadr);
            return;
          case B2.MIWRL: miwr = (miwr & 0xff00) | val; return;
          case B2.MIWRH: miwr = (val << 8) | (miwr & 0xff); writePhy(miregadr, miwr); return;
          default: return;
        }
      }
      if (bank === 3) {
        switch (a) {
          case B3.MAADR5: mac[4] = val; return;
          case B3.MAADR6: mac[5] = val; return;
          case B3.MAADR3: mac[2] = val; return;
          case B3.MAADR4: mac[3] = val; return;
          case B3.MAADR1: mac[0] = val; return;
          case B3.MAADR2: mac[1] = val; return;
          case B3.MISTAT: case B3.EREVID: return; // RO
          default: if (a < b3Extra.length) b3Extra[a] = val; return;
        }
      }
    }

    function bitFieldSet(bank, a, mask) {
      if (a === CMN.ECON2) {
        econ2 = (econ2 | mask) & 0xa8;
        if (mask & ECON2.PKTDEC) {
          if (epktcnt > 0) epktcnt--;
          updateInt();
          io.mark();
        }
        return;
      }
      if (a === CMN.ECON1) {
        econ1 |= mask;
        if (mask & ECON1.RXRST) { epktcnt = 0; erxwrpt = erxst; updateInt(); }
        if (mask & ECON1.DMAST) executeDma();
        if (mask & ECON1.TXRTS) transmitPacket();
        io.mark();
        return;
      }
      writeReg(bank, a, readReg(bank, a) | mask);
    }

    function bitFieldClear(bank, a, mask) {
      if (a === CMN.ECON2) { econ2 = (econ2 & ~mask) & 0xa8; return; }
      if (a === CMN.ECON1) { econ1 &= ~mask; io.mark(); return; }
      if (a === CMN.EIR) { eir &= ~(mask & 0x2b); updateInt(); return; }
      writeReg(bank, a, readReg(bank, a) & ~mask);
    }

    function resetChip() {
      eie = 0x00; eir = 0x00; estat = ESTAT.CLKRDY; econ2 = ECON2.AUTOINC; econ1 = 0x00;
      erdpt = 0x05fa; ewrpt = 0x0000; etxst = 0x0000; etxnd = 0x0000;
      erxst = 0x05fa; erxnd = 0x1fff; erxrdpt = 0x05fa; erxrdptLow = 0xfa; erxwrpt = 0x0000;
      edmast = 0x0000; edmand = 0x0000; edmadst = 0x0000; edmacs = 0x0000;
      b1Regs.fill(0); erxfcon = ERXFCON.UCEN | ERXFCON.CRCEN | ERXFCON.BCEN; epktcnt = 0;
      macon1 = 0x00; macon3 = 0x00; macon4 = 0x00; mabbipg = 0x00; maipg = 0x0000;
      maclcon1 = 0x0f; maclcon2 = 0x37; mamxfl = 0x0600;
      micmd = 0x00; miregadr = 0x00; miwr = 0x0000; mird = 0x0000;
      mac.fill(0); b3Extra.fill(0); b3Extra[B3.ECOCON] = 0x04; b3Extra[B3.EPAUSH] = 0x10;
      phcon1 = 0x0000; phcon2 = 0x0000; phie = 0x0000; phir = 0x0000; phlcon = 0x3422;
      llstat = effectiveLink();
      lan.dropAll('chip-reset');
      lan.resetStation();
      updateInt();
      io.mark();
    }

    function next() {
      if (isResetHeld() || badMode) return undefined;
      if (cmd === null) return 0x00;
      if (op === 0) {
        const bank = currentBank();
        if (isMacOrMii(bank, arg)) return step === 0 ? 0x00 : readReg(bank, arg);
        return readReg(bank, arg);
      }
      if (op === 1) return ram[erdpt];
      return 0x00;
    }

    io.spi({
      clock: { cpol: 0, cpha: 0 },
      next,
      select(on) {
        cmd = null; op = -1; arg = 0; step = 0; badMode = false;
        if (!on) io.mark();
      },
      byte(value, mode) {
        if (hasRst && io.level('rst') === 0) return undefined;
        if (badMode) return 0xff;
        if (op === 3) {
          if (value === null) return 0x00;
          ram[ewrpt] = value;
          if (econ2 & ECON2.AUTOINC) ewrpt = (ewrpt + 1) & RAM_MASK;
          step++;
          return 0x00;
        }
        if (op === 1) {
          const out = ram[erdpt];
          if (value === null) return out;
          if (econ2 & ECON2.AUTOINC) {
            erdpt = erdpt === erxnd ? erxst : ((erdpt + 1) & RAM_MASK);
          }
          step++;
          return out;
        }
        if (cmd === null) {
          if (mode != null && mode !== 0) {
            unmodeled++;
            badMode = true;
            return 0xff;
          }
          if (value === null) return 0x00;
          cmd = value;
          const opcode = (value >> 5) & 7;
          arg = value & 0x1f;
          step = 0;
          if (opcode === 0 || opcode === 2) {
            op = opcode;
          } else if (opcode === 1 || opcode === 3) {
            if (arg === 0x1a) op = opcode;
            else { unmodeled++; op = -1; }
          } else if (opcode === 4 || opcode === 5) {
            if (isMacOrMii(currentBank(), arg)) { unmodeled++; op = -1; }
            else op = opcode;
          } else if (opcode === 7 && arg === 0x1f) {
            op = 7;
            resetChip();
          } else {
            unmodeled++;
            op = -1;
          }
          return 0x00;
        }
        const out = next();
        if (value === null) return out;
        const bank = currentBank();
        if (op === 2 && step === 0) {
          writeReg(bank, arg, value);
        } else if (op === 4 && step === 0) {
          bitFieldSet(bank, arg, value);
        } else if (op === 5 && step === 0) {
          bitFieldClear(bank, arg, value);
        }
        step++;
        return out;
      },
    });

    if (io.has('rst')) {
      io.onPin('rst', (level) => {
        if (level === 0) resetChip();
      });
    }
    b3Extra[B3.ECOCON] = 0x04;
    b3Extra[B3.EPAUSH] = 0x10;
    updateInt();

    return {
      power(on) {
        if (!on) {
          lan.dropAll('lan-down');
          lan.resetStation();
          cmd = null; op = -1; badMode = false;
        } else {
          ram.fill(0);
          resetChip();
        }
      },
      actions: {
        set(args) {
          if (args.link !== undefined) setLinkState(args.link);
        },
        request: (args) => lan.request(args),
        'mqtt-publish': (args) => lan.mqttPublish(args),
        'mqtt-disconnect': (args) => lan.mqttDisconnect(args),
      },
      state: () => ({
        ...lan.state(),
        link: effectiveLink(),
        revision: EREVID_B7,
        bank: currentBank(),
        mac: macText(mac),
        rxEnabled: Boolean((econ1 & ECON1.RXEN) && (macon1 & MACON1.MARXEN)),
        epktcnt,
        eir: currentEir(),
        eie,
        estat: currentEstat(),
        phstat1: currentPhstat1(),
        phstat2: currentPhstat2(),
        intLow: isIntLow(),
        txPackets,
        rxPackets,
        rxDropped,
        txBytes,
        rxBytes,
        unmodeled,
      }),
    };
  },
};

export default enc28j60;
