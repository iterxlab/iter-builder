/**
 * [INPUT]: 依赖 ../define 的 SET_ENVELOPE、actionArgs、actionValues、chipsByParam、flag、inputs、int、num、observe、oneOf、orModel、publisher、publishes、text。
 *          数据手册依据 Semtech《SX1276/77/78/79 137 MHz to 1020 MHz Low Power Long Range Transceiver》Datasheet Rev. 7 (May 2020)：
 *          - §4.3 SPI Interface（Figure 21–24）：4 线 SPI Mode 0（CPOL=0, CPHA=0），NSS 低有效；首字节 bit7 wnr = 1 表示 WRITE、0 表示 READ，bit6..0 为 7 位寄存器地址；
 *            访问 RegFifo (0x00) 时地址不自增而是连续读写内部 256 字节 FIFO 并自增 RegFifoAddrPtr (0x0D)，访问其余寄存器时突发地址自动递增。
 *          - §4.1.3 LoRa Operating Modes（RegOpMode 0x01）：LongRangeMode (bit7) 仅允许在 SLEEP (000) 模式下修改；TX/RXSINGLE/CAD 完成后自动返回 STDBY (001)。
 *          - §4.1.4 Frequency Settings（RegFrMsb/Mid/Lsb 0x06..0x08）：F_RF = Frf × F_XOSC / 2^19（复位值 0x6C8000 = 434.0 MHz @ 32 MHz）。
 *          - §4.1.1.6 LoRa Time on Air：符号时长 T_sym = 2^SF / BW，前导码与负载符号数按手册公式精确计算空中时长。
 *          - §5.4.3 PA Output Power（RegPaConfig 0x09、RegPaDac 0x4D）：PA_BOOST / RFO 功率与 +20 dBm 高功率模式计算。
 *          - §5.5.5 RSSI & SNR（RegPktSnrValue 0x19 = SNR×4 有符号补码、RegPktRssiValue 0x1A HF 偏移 -157 / LF 偏移 -164 dBm）。
 *          - §6.4 Table 41 LoRa Mode Register Map：全部关键寄存器地址、复位值与 RegVersion (0x42 = 0x12)；RegIrqFlags (0x12) 写 1 清零（W1C），RegIrqFlagsMask (0x11) 置 1 屏蔽。
 *          - Table 18 LoRa DIO Mapping（RegDioMapping1 0x40）：DIO0（00=RxDone, 01=TxDone, 10=CadDone）与 DIO1（00=RxTimeout, 01=FhssChangeChannel, 10=CadDetected）。
 *          - §7.2.2 Manual Reset：rst (NRESET) 低电平异步复位寄存器与 FIFO。
 * [OUTPUT]: 对外提供 sx127x（type: 'sx127x'，chipsBy 按 chip 覆盖 sx1276/sx1278/rfm95w/rfm96w/ra01/ra02）、SX127X 常量表、SX127X_CHIPS 与 loraAirtimeUs 纯函数。
 * [POS]: sim/devices/net 的 LoRa 扩频射频收发器模型；支持 SPI 硬件/位翻转双路径、完整 LoRa 寄存器与 FIFO/IRQ/DIO0/DIO1 状态机、
 *        packet 场景注入动作、可选挂载 io.rfAir?.lora 闭环多芯片互通，以及 published LoRa 遥测。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import {
  SET_ENVELOPE, actionArgs, actionValues, chipsByParam, flag, inputs, int, num, observe, oneOf, orModel, publisher, publishes, text,
} from '../define.mjs';

export const SX127X_CHIPS = Object.freeze({
  sx1276: { chips: ['SX1276'], minHz: 137_000_000, maxHz: 1_020_000_000 },
  sx1278: { chips: ['SX1278'], minHz: 137_000_000, maxHz: 525_000_000 },
  rfm95w: { chips: ['RFM95W', 'RFM95'], minHz: 137_000_000, maxHz: 1_020_000_000 },
  rfm96w: { chips: ['RFM96W', 'RFM96'], minHz: 137_000_000, maxHz: 525_000_000 },
  ra01: { chips: ['Ra-01', 'RA01'], minHz: 410_000_000, maxHz: 525_000_000 },
  ra02: { chips: ['Ra-02', 'RA02'], minHz: 410_000_000, maxHz: 525_000_000 },
});

const REG = Object.freeze({
  FIFO: 0x00,
  OP_MODE: 0x01,
  FR_MSB: 0x06,
  FR_MID: 0x07,
  FR_LSB: 0x08,
  PA_CONFIG: 0x09,
  PA_RAMP: 0x0a,
  OCP: 0x0b,
  LNA: 0x0c,
  FIFO_ADDR_PTR: 0x0d,
  FIFO_TX_BASE_ADDR: 0x0e,
  FIFO_RX_BASE_ADDR: 0x0f,
  FIFO_RX_CURRENT_ADDR: 0x10,
  IRQ_FLAGS_MASK: 0x11,
  IRQ_FLAGS: 0x12,
  RX_NB_BYTES: 0x13,
  RX_HEADER_CNT_MSB: 0x14,
  RX_HEADER_CNT_LSB: 0x15,
  RX_PACKET_CNT_MSB: 0x16,
  RX_PACKET_CNT_LSB: 0x17,
  MODEM_STAT: 0x18,
  PKT_SNR_VALUE: 0x19,
  PKT_RSSI_VALUE: 0x1a,
  RSSI_VALUE: 0x1b,
  HOP_CHANNEL: 0x1c,
  MODEM_CONFIG1: 0x1d,
  MODEM_CONFIG2: 0x1e,
  SYMB_TIMEOUT_LSB: 0x1f,
  PREAMBLE_MSB: 0x20,
  PREAMBLE_LSB: 0x21,
  PAYLOAD_LENGTH: 0x22,
  MAX_PAYLOAD_LENGTH: 0x23,
  HOP_PERIOD: 0x24,
  FIFO_RX_BYTE_ADDR: 0x25,
  MODEM_CONFIG3: 0x26,
  DETECT_OPTIMIZE: 0x31,
  INVERT_IQ: 0x33,
  DETECTION_THRESHOLD: 0x37,
  SYNC_WORD: 0x39,
  DIO_MAPPING1: 0x40,
  DIO_MAPPING2: 0x41,
  VERSION: 0x42,
  TCXO: 0x4b,
  PA_DAC: 0x4d,
});

const MODE = Object.freeze({
  SLEEP: 0,
  STDBY: 1,
  FSTX: 2,
  TX: 3,
  FSRX: 4,
  RXCONTINUOUS: 5,
  RXSINGLE: 6,
  CAD: 7,
});
const MODE_NAMES = Object.freeze(['sleep', 'stdby', 'fstx', 'tx', 'fsrx', 'rxcontinuous', 'rxsingle', 'cad']);

const IRQ = Object.freeze({
  CAD_DETECTED: 0x01,
  FHSS_CHANGE_CHANNEL: 0x02,
  CAD_DONE: 0x04,
  TX_DONE: 0x08,
  VALID_HEADER: 0x10,
  PAYLOAD_CRC_ERROR: 0x20,
  RX_DONE: 0x40,
  RX_TIMEOUT: 0x80,
});

/* Table 41 RegModemConfig1 bits 7..4 带宽编码 */
const BW_HZ = Object.freeze([7800, 10400, 15600, 20800, 31250, 41700, 62500, 125000, 250000, 500000]);
const CR_LABELS = Object.freeze({ 1: '4/5', 2: '4/6', 3: '4/7', 4: '4/8' });
const VERSION = 0x12;
const DEFAULT_FXOSC = 32_000_000;
const HF_THRESHOLD_HZ = 779_000_000;

export const SX127X = Object.freeze({ REG, MODE, IRQ, BW_HZ, VERSION, FXOSC: DEFAULT_FXOSC });

const READ_ONLY_REGS = new Set([
  REG.FIFO_RX_CURRENT_ADDR,
  REG.RX_NB_BYTES,
  REG.RX_HEADER_CNT_MSB,
  REG.RX_HEADER_CNT_LSB,
  REG.RX_PACKET_CNT_MSB,
  REG.RX_PACKET_CNT_LSB,
  REG.MODEM_STAT,
  REG.PKT_SNR_VALUE,
  REG.PKT_RSSI_VALUE,
  REG.RSSI_VALUE,
  REG.HOP_CHANNEL,
  REG.FIFO_RX_BYTE_ADDR,
  REG.VERSION,
]);

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const hex = (bytes) => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('hex');

/**
 * Semtech SX1276/77/78/79 Datasheet Rev. 7 §4.1.1.6 LoRa 空中时间（µs）。
 */
export function loraAirtimeUs({
  payloadLen,
  sf = 7,
  bwHz = 125_000,
  cr = 1,
  preambleLen = 8,
  explicitHeader = true,
  crcOn = false,
  lowDataRateOptimize = false,
}) {
  const effSf = clamp(sf, 6, 12);
  const effBw = bwHz > 0 ? bwHz : 125_000;
  const effCr = clamp(cr, 1, 4);
  const symUs = (2 ** effSf / effBw) * 1e6;
  const tPreamble = (preambleLen + 4.25) * symUs;
  const ih = explicitHeader ? 0 : 1;
  const crc = crcOn ? 1 : 0;
  const de = lowDataRateOptimize ? 1 : 0;
  const numTerms = 8 * payloadLen - 4 * effSf + 28 + 16 * crc - 20 * ih;
  const denom = 4 * (effSf - 2 * de);
  const payloadSymNb = 8 + Math.max(Math.ceil(numTerms / denom) * (effCr + 4), 0);
  return tPreamble + payloadSymNb * symUs;
}

const PARAMS = {
  chip: oneOf(Object.keys(SX127X_CHIPS), 'sx1276'),
  fxoscHz: int(26_000_000, 32_000_000, DEFAULT_FXOSC),
  noiseRssiDbm: num(-164, -40, -115),
  cadDetected: flag(false),
  linkLossDb: num(0, 160, 70),
  keep: int(1, 1024, 32),
};

const PACKET_SPEC = {
  payload: text('^[0-9a-fA-F]{2}(?: *[0-9a-fA-F]{2}){0,254}$', undefined, '1..255 hex byte pairs, optionally separated by spaces'),
  freqHz: orModel(num(137_000_000, 1_020_000_000), 'carrier frequency in Hz (137e6..1020e6; omitted = match receiver)'),
  sf: orModel(int(6, 12), 'LoRa spreading factor 6..12 (omitted = match receiver)'),
  bwHz: orModel(num(7800, 500_000), 'LoRa signal bandwidth in Hz 7800..500000 (omitted = match receiver)'),
  cr: orModel(int(1, 4), 'coding rate index 1..4 for 4/5..4/8 (omitted = match receiver)'),
  syncWord: orModel(int(0, 255), 'LoRa sync word byte 0..255 (omitted = match receiver)'),
  rssiDbm: num(-164, -10, -70),
  snrDb: num(-32, 31.75, 8),
  crcOn: flag(true),
  crcError: flag(false),
  explicitHeader: orModel(flag(true), 'boolean header mode (omitted = match receiver)'),
};

const PACKET_KEYS = new Set(Object.keys(PACKET_SPEC));
const packetArgsCheck = actionArgs(PACKET_SPEC);

export function sx127xPacketProblem(args) {
  for (const key of Object.keys(args)) {
    if (!PACKET_KEYS.has(key) && !SET_ENVELOPE.has(key)) {
      return `unknown packet field "${key}" (fields: ${[...PACKET_KEYS].join(', ')})`;
    }
  }
  return packetArgsCheck(args);
}

const LORA_OUTPUTS = publishes('lora', {
  mode: ['string', 'Current SX127x operating mode (sleep, stdby, fstx, tx, fsrx, rxcontinuous, rxsingle, cad).'],
  longRangeMode: ['boolean', 'Whether LoRa LongRangeMode (RegOpMode bit 7) is active instead of FSK/OOK.'],
  freqHz: ['number', 'Carrier frequency computed from RegFrMsb/Mid/Lsb and FXOSC.', 'Hz'],
  sf: ['number', 'Configured LoRa spreading factor (6..12) from RegModemConfig2.'],
  bwHz: ['number', 'Configured LoRa signal bandwidth from RegModemConfig1.', 'Hz'],
  txPowerDbm: ['number', 'Configured RF transmit output power from RegPaConfig and RegPaDac.', 'dBm'],
  txCount: ['number', 'Total LoRa packets transmitted by this SX127x transceiver.'],
  rxCount: ['number', 'Total LoRa packets written into RX FIFO by this SX127x transceiver.'],
  irqFlags: ['number', 'Current RegIrqFlags (0x12) interrupt bitmask before W1C clear.'],
  dio0: ['boolean', 'Current logic output level of DIO0 mapped via RegDioMapping1.'],
  lastTxHex: ['string', 'Hex-encoded payload of the most recently transmitted LoRa packet, or empty string.'],
  lastRxHex: ['string', 'Hex-encoded payload of the most recently received LoRa packet, or empty string.'],
});

function parsePayloadBytes(raw) {
  if (raw instanceof Uint8Array) return Uint8Array.from(raw);
  if (Array.isArray(raw)) return Uint8Array.from(raw.map((b) => b & 0xff));
  if (typeof raw === 'string') return Uint8Array.from(Buffer.from(raw.replace(/\s+/g, ''), 'hex'));
  return new Uint8Array(0);
}

export const sx127x = {
  type: 'sx127x',
  ...chipsByParam('chip', SX127X_CHIPS),
  needs: ['spi'],
  pins: ['mosi', 'sck', 'cs'],
  optionalPins: ['miso', 'dio0', 'dio1', 'rst'],
  params: PARAMS,
  actions: ['set', 'packet'],
  setParams: inputs(PARAMS, {
    noiseRssiDbm: ['dBm', 'Ambient RF noise floor RSSI reported by RegRssiValue (0x1B).'],
    cadDetected: [null, 'Whether standalone Channel Activity Detection (CAD) reports preamble activity.'],
  }),
  validate: { packet: sx127xPacketProblem },
  observations: [
    ...observe({
      string: 'chip codingRate',
      boolean: 'explicitHeader crcOn lowDataRateOptimize dio1 inReset cadDetected',
      number: 'version opMode syncWord preambleLength payloadLength fifoAddrPtr fifoTxBaseAddr fifoRxBaseAddr fifoRxCurrentAddr rxNbBytes irqFlagsMask noiseRssiDbm lastRssiDbm lastSnrDb rxTimeouts crcErrors rxMismatch txAirtimeUs unmodeled',
      object: 'lastTx lastRx',
      array: 'txFrames rxFrames',
    }, {
      noiseRssiDbm: 'dBm',
      lastRssiDbm: 'dBm',
      lastSnrDb: 'dB',
      txAirtimeUs: 'us',
    }),
    ...LORA_OUTPUTS,
  ],
  create(io) {
    const { chip, fxoscHz, linkLossDb, keep } = io.params;
    const chipSpec = SX127X_CHIPS[chip];
    let noiseRssiDbm = io.params.noiseRssiDbm;
    let cadDetected = io.params.cadDetected;

    const reg = new Uint8Array(0x80);
    const fifo = new Uint8Array(256);
    const txFrames = [];
    const rxFrames = [];

    let powered = true;
    let inReset = false;
    let txn = null;
    let opTimer = null;

    let txCount = 0;
    let rxCount = 0;
    let rxTimeouts = 0;
    let crcErrors = 0;
    let rxMismatch = 0;
    let lastRssiDbm = noiseRssiDbm;
    let lastSnrDb = 0;
    let txAirtimeUs = 0;
    let lastTxHex = '';
    let lastRxHex = '';
    let unmodeled = 0;

    const remember = (list, item) => {
      list.push(item);
      if (list.length > keep) list.shift();
    };
    const report = (reason, detail = {}) => {
      unmodeled++;
      io.emit('unmodeled', { reason, ...detail });
      io.mark();
    };

    /* ---- 寄存器派生参数 ---- */
    const longRangeMode = () => (reg[REG.OP_MODE] & 0x80) !== 0;
    const opModeCode = () => reg[REG.OP_MODE] & 0x07;
    const freqHz = () => {
      const frf = (reg[REG.FR_MSB] << 16) | (reg[REG.FR_MID] << 8) | reg[REG.FR_LSB];
      return Math.round((frf * fxoscHz) / 524288);
    };
    const bwHz = () => {
      const code = (reg[REG.MODEM_CONFIG1] >> 4) & 0x0f;
      return BW_HZ[code] ?? 500_000;
    };
    const crCode = () => clamp((reg[REG.MODEM_CONFIG1] >> 1) & 0x07, 1, 4);
    const explicitHeader = () => (reg[REG.MODEM_CONFIG1] & 0x01) === 0;
    const sfValue = () => clamp((reg[REG.MODEM_CONFIG2] >> 4) & 0x0f, 6, 12);
    const crcOn = () => (reg[REG.MODEM_CONFIG2] & 0x04) !== 0;
    const lowDataRateOptimize = () => (reg[REG.MODEM_CONFIG3] & 0x08) !== 0;
    const preambleLength = () => (reg[REG.PREAMBLE_MSB] << 8) | reg[REG.PREAMBLE_LSB];
    const symbTimeout = () => ((reg[REG.MODEM_CONFIG2] & 0x03) << 8) | reg[REG.SYMB_TIMEOUT_LSB];
    const rssiOffset = (hz) => (hz >= HF_THRESHOLD_HZ ? 157 : 164);

    function txPowerDbm() {
      const pa = reg[REG.PA_CONFIG];
      const out = pa & 0x0f;
      if (pa & 0x80) {
        if ((reg[REG.PA_DAC] & 0x07) === 0x07 && out === 15) return 20;
        return 2 + out;
      }
      const maxPower = 10.8 + 0.6 * ((pa >> 4) & 0x07);
      return Number((maxPower - (15 - out)).toFixed(1));
    }

    /* ---- 中断与 DIO0 / DIO1 驱动（Table 18） ---- */
    const unmaskedFlags = () => reg[REG.IRQ_FLAGS] & (~reg[REG.IRQ_FLAGS_MASK] & 0xff);

    function dio0High() {
      if (!powered || inReset || !longRangeMode()) return false;
      const active = unmaskedFlags();
      const map = (reg[REG.DIO_MAPPING1] >> 6) & 0x03;
      if (map === 0) return (active & IRQ.RX_DONE) !== 0;
      if (map === 1) return (active & IRQ.TX_DONE) !== 0;
      if (map === 2) return (active & IRQ.CAD_DONE) !== 0;
      return false;
    }

    function dio1High() {
      if (!powered || inReset || !longRangeMode()) return false;
      const active = unmaskedFlags();
      const map = (reg[REG.DIO_MAPPING1] >> 4) & 0x03;
      if (map === 0) return (active & IRQ.RX_TIMEOUT) !== 0;
      if (map === 1) return (active & IRQ.FHSS_CHANGE_CHANNEL) !== 0;
      if (map === 2) return (active & IRQ.CAD_DETECTED) !== 0;
      return false;
    }

    function updateDio() {
      if (io.has('dio0')) io.drive('dio0', dio0High() ? 1 : 0);
      if (io.has('dio1')) io.drive('dio1', dio1High() ? 1 : 0);
    }

    function cancelOp() {
      opTimer?.();
      opTimer = null;
    }

    /* ---- 复位值（Table 41 LoRa Mode Register Map） ---- */
    function resetRegisters() {
      cancelOp();
      reg.fill(0);
      fifo.fill(0);
      reg[REG.OP_MODE] = 0x09; // FSK/OOK, LowFrequencyModeOn=1, STDBY
      reg[REG.FR_MSB] = 0x6c; // 434.0 MHz @ 32 MHz FXOSC
      reg[REG.FR_MID] = 0x80;
      reg[REG.FR_LSB] = 0x00;
      reg[REG.PA_CONFIG] = 0x4f;
      reg[REG.PA_RAMP] = 0x09;
      reg[REG.OCP] = 0x2b;
      reg[REG.LNA] = 0x20;
      reg[REG.FIFO_ADDR_PTR] = 0x00;
      reg[REG.FIFO_TX_BASE_ADDR] = 0x80;
      reg[REG.FIFO_RX_BASE_ADDR] = 0x00;
      reg[REG.FIFO_RX_CURRENT_ADDR] = 0x00;
      reg[REG.IRQ_FLAGS_MASK] = 0x00;
      reg[REG.IRQ_FLAGS] = 0x00;
      reg[REG.RX_NB_BYTES] = 0x00;
      reg[REG.MODEM_STAT] = 0x10; // ModemClear=1
      reg[REG.MODEM_CONFIG1] = 0x72; // BW=125 kHz, CR=4/5, Explicit
      reg[REG.MODEM_CONFIG2] = 0x70; // SF7, CRC off
      reg[REG.SYMB_TIMEOUT_LSB] = 0x64; // 100 symbols
      reg[REG.PREAMBLE_MSB] = 0x00;
      reg[REG.PREAMBLE_LSB] = 0x08;
      reg[REG.PAYLOAD_LENGTH] = 0x01;
      reg[REG.MAX_PAYLOAD_LENGTH] = 0xff;
      reg[REG.MODEM_CONFIG3] = 0x00;
      reg[REG.DETECT_OPTIMIZE] = 0xc3;
      reg[REG.INVERT_IQ] = 0x27;
      reg[REG.DETECTION_THRESHOLD] = 0x0a;
      reg[REG.SYNC_WORD] = 0x12;
      reg[REG.DIO_MAPPING1] = 0x00;
      reg[REG.DIO_MAPPING2] = 0x00;
      reg[REG.VERSION] = VERSION;
      reg[REG.TCXO] = 0x09;
      reg[REG.PA_DAC] = 0x84;
      txn = null;
      updateDio();
      io.mark();
    }

    /* ---- 可选挂载 rfAir.lora 闭环空口 ---- */
    const airLink = io.rfAir?.lora?.attach?.((pkt) => {
      receivePacket(pkt, 'air');
    }) ?? null;

    /* ---- TX / RX / CAD 状态机 ---- */
    function startTx() {
      cancelOp();
      const len = reg[REG.PAYLOAD_LENGTH];
      const base = reg[REG.FIFO_TX_BASE_ADDR];
      const payload = new Uint8Array(len);
      if (len > 0) {
        const first = Math.min(len, 256 - base);
        payload.set(fifo.subarray(base, base + first), 0);
        if (first < len) payload.set(fifo.subarray(0, len - first), first);
      }

      const fHz = freqHz();
      if (fHz < chipSpec.minHz || fHz > chipSpec.maxHz) {
        report(`carrier frequency ${fHz} Hz is outside ${chip.toUpperCase()} band (${chipSpec.minHz}..${chipSpec.maxHz} Hz)`, { freqHz: fHz });
      }
      const sf = sfValue();
      const bw = bwHz();
      const cr = crCode();
      const explicit = explicitHeader();
      const crc = crcOn();
      const sync = reg[REG.SYNC_WORD];
      const power = txPowerDbm();
      const airtime = loraAirtimeUs({
        payloadLen: len,
        sf,
        bwHz: bw,
        cr,
        preambleLen: preambleLength(),
        explicitHeader: explicit,
        crcOn: crc,
        lowDataRateOptimize: lowDataRateOptimize(),
      });
      txAirtimeUs = Math.round(airtime);
      reg[REG.MODEM_STAT] &= ~0x10;

      opTimer = io.after(airtime, () => {
        opTimer = null;
        if (!powered || inReset) return;
        /* §4.1.3：TX 完成自动返回 STDBY 并置 TxDone (bit 3) */
        reg[REG.OP_MODE] = (reg[REG.OP_MODE] & ~0x07) | MODE.STDBY;
        reg[REG.MODEM_STAT] |= 0x10;
        reg[REG.IRQ_FLAGS] |= IRQ.TX_DONE;
        txCount++;
        lastTxHex = hex(payload);
        const frame = {
          payload: lastTxHex,
          length: len,
          freqHz: fHz,
          sf,
          bwHz: bw,
          codingRate: CR_LABELS[cr],
          syncWord: sync,
          crcOn: crc,
          explicitHeader: explicit,
          txPowerDbm: power,
          airtimeUs: txAirtimeUs,
          at: io.nowUs() / 1000,
        };
        remember(txFrames, frame);
        updateDio();
        io.emit('lora', { direction: 'tx', ...frame });
        io.mark();

        airLink?.send({
          freqHz: fHz,
          sf,
          bwHz: bw,
          cr,
          syncWord: sync,
          crcOn: crc,
          crcError: false,
          explicitHeader: explicit,
          payload: Uint8Array.from(payload),
          rssiDbm: clamp(Math.round(power - linkLossDb), -164, -10),
          snrDb: 8,
          txPowerDbm: power,
          from: io.id,
        }, { delayUs: 0 });
      });
    }

    function startRxSingle() {
      cancelOp();
      const symUs = (2 ** sfValue() / bwHz()) * 1e6;
      const symbols = Math.max(1, symbTimeout());
      opTimer = io.after(symbols * symUs, () => {
        opTimer = null;
        if (!powered || inReset || opModeCode() !== MODE.RXSINGLE) return;
        reg[REG.OP_MODE] = (reg[REG.OP_MODE] & ~0x07) | MODE.STDBY;
        reg[REG.IRQ_FLAGS] |= IRQ.RX_TIMEOUT;
        rxTimeouts++;
        updateDio();
        io.emit('lora', { direction: 'rx', timeout: true, at: io.nowUs() / 1000 });
        io.mark();
      });
    }

    function startCad() {
      cancelOp();
      const symUs = (2 ** sfValue() / bwHz()) * 1e6;
      opTimer = io.after(2 * symUs, () => {
        opTimer = null;
        if (!powered || inReset || opModeCode() !== MODE.CAD) return;
        reg[REG.OP_MODE] = (reg[REG.OP_MODE] & ~0x07) | MODE.STDBY;
        reg[REG.IRQ_FLAGS] |= IRQ.CAD_DONE | (cadDetected ? IRQ.CAD_DETECTED : 0);
        updateDio();
        io.emit('lora', { direction: 'cad', detected: cadDetected, at: io.nowUs() / 1000 });
        io.mark();
      });
    }

    function receivePacket(pkt, source) {
      if (!powered || inReset || !longRangeMode()) return false;
      const mode = opModeCode();
      if (mode !== MODE.RXCONTINUOUS && mode !== MODE.RXSINGLE) return false;

      const myFreq = freqHz();
      const mySf = sfValue();
      const myBw = bwHz();
      const mySync = reg[REG.SYNC_WORD];
      const myExplicit = explicitHeader();

      const pktFreq = pkt.freqHz ?? myFreq;
      const pktSf = pkt.sf ?? mySf;
      const pktBw = pkt.bwHz ?? myBw;
      const pktCr = pkt.cr ?? crCode();
      const pktSync = pkt.syncWord ?? mySync;
      const pktExplicit = pkt.explicitHeader ?? myExplicit;

      const freqTol = Math.max(myBw * 0.25, 1000);
      if (
        Math.abs(pktFreq - myFreq) > freqTol
        || pktSf !== mySf
        || Math.abs(pktBw - myBw) > 10
        || pktSync !== mySync
        || pktExplicit !== myExplicit
      ) {
        rxMismatch++;
        io.emit('lora', {
          direction: 'rx',
          accepted: false,
          reason: 'modem-mismatch',
          source,
          freqHz: pktFreq,
          sf: pktSf,
          bwHz: pktBw,
          syncWord: pktSync,
        });
        io.mark();
        return false;
      }

      const rawBytes = parsePayloadBytes(pkt.payload);
      const maxLen = myExplicit ? reg[REG.MAX_PAYLOAD_LENGTH] : reg[REG.PAYLOAD_LENGTH];
      if (myExplicit && rawBytes.length > maxLen) {
        rxMismatch++;
        io.mark();
        return false;
      }
      const bytes = myExplicit ? rawBytes : rawBytes.subarray(0, maxLen);

      if (mode === MODE.RXSINGLE) {
        cancelOp();
        reg[REG.OP_MODE] = (reg[REG.OP_MODE] & ~0x07) | MODE.STDBY;
      }

      const base = reg[REG.FIFO_RX_BASE_ADDR];
      const bLen = bytes.length;
      if (bLen > 0) {
        const first = Math.min(bLen, 256 - base);
        fifo.set(bytes.subarray(0, first), base);
        if (first < bLen) fifo.set(bytes.subarray(first, bLen), 0);
      }
      reg[REG.FIFO_RX_CURRENT_ADDR] = base;
      reg[REG.FIFO_RX_BYTE_ADDR] = (base + bytes.length) & 0xff;
      reg[REG.RX_NB_BYTES] = bytes.length & 0xff;

      const hdrCnt = (((reg[REG.RX_HEADER_CNT_MSB] << 8) | reg[REG.RX_HEADER_CNT_LSB]) + 1) & 0xffff;
      reg[REG.RX_HEADER_CNT_MSB] = (hdrCnt >> 8) & 0xff;
      reg[REG.RX_HEADER_CNT_LSB] = hdrCnt & 0xff;

      const pktCrcOn = pkt.crcOn ?? true;
      const badCrc = Boolean(pkt.crcError) && (pktCrcOn || crcOn());
      if (!badCrc) {
        const pktCnt = (((reg[REG.RX_PACKET_CNT_MSB] << 8) | reg[REG.RX_PACKET_CNT_LSB]) + 1) & 0xffff;
        reg[REG.RX_PACKET_CNT_MSB] = (pktCnt >> 8) & 0xff;
        reg[REG.RX_PACKET_CNT_LSB] = pktCnt & 0xff;
      } else {
        crcErrors++;
      }

      const rssi = pkt.rssiDbm ?? -70;
      const snr = pkt.snrDb ?? 8;
      lastRssiDbm = rssi;
      lastSnrDb = snr;
      reg[REG.PKT_SNR_VALUE] = clamp(Math.round(snr * 4), -128, 127) & 0xff;
      reg[REG.PKT_RSSI_VALUE] = clamp(Math.round(rssi + rssiOffset(myFreq)), 0, 255);
      reg[REG.HOP_CHANNEL] = (pktCrcOn ? 0x40 : 0x00) | (reg[REG.HOP_CHANNEL] & 0x3f);
      reg[REG.MODEM_STAT] = ((clamp(pktCr, 1, 4) & 0x07) << 5) | 0x10;
      reg[REG.IRQ_FLAGS] |= IRQ.VALID_HEADER | IRQ.RX_DONE | (badCrc ? IRQ.PAYLOAD_CRC_ERROR : 0);

      rxCount++;
      lastRxHex = hex(bytes);
      const view = {
        payload: lastRxHex,
        length: bytes.length,
        freqHz: pktFreq,
        sf: pktSf,
        bwHz: pktBw,
        codingRate: CR_LABELS[clamp(pktCr, 1, 4)],
        syncWord: pktSync,
        rssiDbm: rssi,
        snrDb: snr,
        crcOn: pktCrcOn,
        crcError: badCrc,
        source,
        ...(pkt.from ? { from: pkt.from } : {}),
        at: io.nowUs() / 1000,
      };
      remember(rxFrames, view);
      updateDio();
      io.emit('lora', { direction: 'rx', accepted: true, ...view });
      io.mark();
      return true;
    }

    /* ---- 寄存器访问 ---- */
    function peekRegister(addr) {
      const a = addr & 0x7f;
      if (a === REG.FIFO) return fifo[reg[REG.FIFO_ADDR_PTR]];
      if (a === REG.VERSION) return VERSION;
      if (a === REG.RSSI_VALUE) return clamp(Math.round(noiseRssiDbm + rssiOffset(freqHz())), 0, 255);
      return reg[a];
    }

    function readRegister(addr) {
      const a = addr & 0x7f;
      if (a === REG.FIFO) {
        const ptr = reg[REG.FIFO_ADDR_PTR];
        const value = fifo[ptr];
        reg[REG.FIFO_ADDR_PTR] = (ptr + 1) & 0xff;
        return value;
      }
      return peekRegister(a);
    }

    function writeRegister(addr, value) {
      const a = addr & 0x7f;
      const v = value & 0xff;
      if (a === REG.FIFO) {
        const ptr = reg[REG.FIFO_ADDR_PTR];
        fifo[ptr] = v;
        reg[REG.FIFO_ADDR_PTR] = (ptr + 1) & 0xff;
        return;
      }
      if (READ_ONLY_REGS.has(a)) return;
      if (a === REG.IRQ_FLAGS) {
        /* Table 41: W1C (writing 1 clears the flag bit) */
        reg[REG.IRQ_FLAGS] &= ~v;
        updateDio();
        io.mark();
        return;
      }
      if (a === REG.OP_MODE) {
        const prev = reg[REG.OP_MODE];
        const prevMode = prev & 0x07;
        const reqMode = v & 0x07;
        const prevLoRa = (prev & 0x80) !== 0;
        const reqLoRa = (v & 0x80) !== 0;
        let next = v;
        /* §4.1.3: LongRangeMode (bit 7) 只能在 SLEEP 模式下修改（允许在 SLEEP 中修改，或写入目标即为 SLEEP 时同时切入） */
        if (reqLoRa !== prevLoRa && prevMode !== MODE.SLEEP && reqMode !== MODE.SLEEP) {
          report('LongRangeMode (RegOpMode bit 7) can only be modified in SLEEP mode (§4.1.3)', { prevMode, attempted: v });
          next = (v & 0x7f) | (prev & 0x80);
        }
        reg[REG.OP_MODE] = next;
        const nextMode = next & 0x07;
        if (nextMode !== prevMode || reqLoRa !== prevLoRa) {
          cancelOp();
          if (longRangeMode()) {
            if (nextMode === MODE.TX) startTx();
            else if (nextMode === MODE.RXSINGLE) startRxSingle();
            else if (nextMode === MODE.CAD) startCad();
          }
        }
        updateDio();
        io.mark();
        return;
      }
      if (a === REG.MODEM_CONFIG1) {
        const bwCode = (v >> 4) & 0x0f;
        if (bwCode >= BW_HZ.length) report('reserved LoRa bandwidth code in RegModemConfig1', { bwCode });
      }
      reg[a] = v;
      if (a === REG.IRQ_FLAGS_MASK || a === REG.DIO_MAPPING1) updateDio();
      io.mark();
    }

    /* ---- 4 线 SPI Mode 0（§4.3：bit7 = 1 WRITE, 0 READ） ---- */
    const txnObj = { phase: 'addr', write: false, addr: 0, checked: false };
    function nextByte() {
      if (!txn || txn.phase === 'addr' || txn.write || inReset) return 0x00;
      return peekRegister(txn.addr);
    }

    io.spi({
      clock: { cpol: 0, cpha: 0 },
      next: nextByte,
      select(on) {
        if (on) {
          txnObj.phase = 'addr'; txnObj.write = false; txnObj.addr = 0; txnObj.checked = false;
          txn = txnObj;
        } else {
          txn = null;
          io.mark();
        }
      },
      byte(b, mode) {
        if (!txn) {
          txnObj.phase = 'addr'; txnObj.write = false; txnObj.addr = 0; txnObj.checked = false;
          txn = txnObj;
        }
        if (txn.phase === 'data' && txn.addr === REG.FIFO && txn.checked && !inReset && b !== null) {
          const ptr = reg[REG.FIFO_ADDR_PTR];
          if (txn.write) {
            fifo[ptr] = b & 0xff;
            reg[REG.FIFO_ADDR_PTR] = (ptr + 1) & 0xff;
            return 0x00;
          }
          const out = fifo[ptr];
          reg[REG.FIFO_ADDR_PTR] = (ptr + 1) & 0xff;
          return out;
        }
        if (!txn.checked) {
          txn.checked = true;
          if (mode !== null && mode !== undefined && mode !== 0) {
            report('SX127x SPI requires mode 0 (CPOL=0, CPHA=0; §4.3)', { mode });
          }
          if (inReset) report('SPI transaction while NRESET (rst) is held low (§7.2.2)');
        }
        if (b === null || inReset) return 0x00;
        if (txn.phase === 'addr') {
          txn.write = (b & 0x80) !== 0;
          txn.addr = b & 0x7f;
          txn.phase = 'data';
          return 0x00;
        }
        if (txn.write) {
          writeRegister(txn.addr, b);
          if (txn.addr !== REG.FIFO) txn.addr = (txn.addr + 1) & 0x7f;
          return 0x00;
        }
        const out = readRegister(txn.addr);
        if (txn.addr !== REG.FIFO) txn.addr = (txn.addr + 1) & 0x7f;
        return out;
      },
    });

    if (io.has('rst')) {
      io.onPin('rst', (level) => {
        if (level === 0) {
          inReset = true;
          resetRegisters();
        } else if (inReset) {
          inReset = false;
          resetRegisters();
        }
      });
    }

    resetRegisters();
    if (io.has('rst') && io.level('rst') === 0) {
      inReset = true;
      updateDio();
    }

    const state = () => ({
      chip,
      version: VERSION,
      opMode: reg[REG.OP_MODE],
      mode: MODE_NAMES[opModeCode()],
      longRangeMode: longRangeMode(),
      freqHz: freqHz(),
      sf: sfValue(),
      bwHz: bwHz(),
      codingRate: CR_LABELS[crCode()],
      explicitHeader: explicitHeader(),
      crcOn: crcOn(),
      lowDataRateOptimize: lowDataRateOptimize(),
      txPowerDbm: txPowerDbm(),
      syncWord: reg[REG.SYNC_WORD],
      preambleLength: preambleLength(),
      payloadLength: reg[REG.PAYLOAD_LENGTH],
      fifoAddrPtr: reg[REG.FIFO_ADDR_PTR],
      fifoTxBaseAddr: reg[REG.FIFO_TX_BASE_ADDR],
      fifoRxBaseAddr: reg[REG.FIFO_RX_BASE_ADDR],
      fifoRxCurrentAddr: reg[REG.FIFO_RX_CURRENT_ADDR],
      rxNbBytes: reg[REG.RX_NB_BYTES],
      irqFlagsMask: reg[REG.IRQ_FLAGS_MASK],
      irqFlags: reg[REG.IRQ_FLAGS],
      dio0: dio0High(),
      dio1: dio1High(),
      inReset,
      noiseRssiDbm,
      cadDetected,
      lastRssiDbm,
      lastSnrDb,
      txCount,
      rxCount,
      rxTimeouts,
      crcErrors,
      rxMismatch,
      txAirtimeUs,
      lastTxHex,
      lastRxHex,
      lastTx: txFrames.at(-1) ?? null,
      lastRx: rxFrames.at(-1) ?? null,
      txFrames: txFrames.slice(),
      rxFrames: rxFrames.slice(),
      unmodeled,
    });

    const pubState = () => ({
      mode: MODE_NAMES[opModeCode()],
      longRangeMode: longRangeMode(),
      freqHz: freqHz(),
      sf: sfValue(),
      bwHz: bwHz(),
      txPowerDbm: txPowerDbm(),
      txCount,
      rxCount,
      irqFlags: reg[REG.IRQ_FLAGS],
      dio0: dio0High(),
      lastTxHex,
      lastRxHex,
    });

    return {
      state,
      publish: publisher(LORA_OUTPUTS, pubState),
      power(on) {
        powered = on;
        if (!on) {
          cancelOp();
          txn = null;
        } else {
          inReset = io.has('rst') && io.level('rst') === 0;
          resetRegisters();
        }
        io.mark();
      },
      actions: {
        set(args) {
          if (args.noiseRssiDbm !== undefined) noiseRssiDbm = args.noiseRssiDbm;
          if (args.cadDetected !== undefined) cadDetected = args.cadDetected;
          io.mark();
        },
        packet(args) {
          const v = actionValues(PACKET_SPEC, args);
          receivePacket({
            payload: v.payload,
            freqHz: v.freqHz ?? undefined,
            sf: v.sf ?? undefined,
            bwHz: v.bwHz ?? undefined,
            cr: v.cr ?? undefined,
            syncWord: v.syncWord ?? undefined,
            rssiDbm: v.rssiDbm,
            snrDb: v.snrDb,
            crcOn: v.crcOn,
            crcError: v.crcError,
            explicitHeader: v.explicitHeader ?? undefined,
          }, 'scene');
        },
      },
    };
  },
};

export default sx127x;
