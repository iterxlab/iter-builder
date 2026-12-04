/**
 * [INPUT]: 无运行时依赖（纯 JSON 数据 UART 描述符）；协议依据公开数据手册：
 *          上海贝岭《BL0942 内置时钟免校准电能计量芯片》V1.04 §§3.2.2（UART 通信协议、0x58+0xAA 全电参数数据包、单寄存器读取与反码累加校验）与 §§4.1–4.3（Vref=1.218 V，典型外围 R_L=1 mΩ、R2=5×390 kΩ、R1=510 Ω 换算系数）。
 * [OUTPUT]: 默认导出 bl0942 声明式 UART 描述符（供 uart/described-engine.mjs 的 describedUartDevice 编译）。
 * [POS]: sim/devices/uart/described 的上海贝岭 BL0942 免校准电能计量芯片模型：
 *        - 默认 UART 波特率 4800 bps（8N1），主机发送 2 字节读请求 [0x58, cmd]；
 *        - cmd=0xAA 返回标准 23 字节全电参数数据包：[0x55, I_RMS(3B LE), V_RMS(3B LE), I_FAST_RMS(3B LE), WATT(3B signed LE), CF_CNT(3B LE), FREQ(2B LE, 50 Hz = 0x4E20), 0x00, STATUS(0x00), 0x00, 0x00, CHECKSUM]；
 *        - 校验和按手册 §3.2.2 计算：CHECKSUM = ~(0x58 + 0x55 + sum(bytes[1..21])) & 0xFF（单寄存器读 0x03..0x09 为 ~(0x58 + addr + d0 + d1 + d2) & 0xFF）；
 *        - 导出 voltage / current / activePower / energy 可调物理量与 published 遥测。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* BL0942 手册参考外围（Vref=1.218 V, R_L=1 mΩ, R2=5×390 kΩ=1950 kΩ, R1=0.51 kΩ）下的标称换算系数：
 *   I_RMS  = 305978 * I(A) * R_L(mΩ) / Vref
 *   V_RMS  = 73989  * V(V) * (R1 * 1000 / (R2 + R1)) / Vref
 *   WATT   = 3537   * P(W) * R_L(mΩ) * (R1 * 1000 / (R2 + R1)) / Vref^2
 *   CF_CNT = 3600000 * WATT_SCALE / (1638.4 * 256) pulses/kWh
 */
const VREF = 1.218;
const R_SHUNT_MOHM = 1;
const R_DIVIDER_RATIO_X1000 = 510 / (5 * 390 + 0.51);
const I_RMS_SCALE = (305978 * R_SHUNT_MOHM) / VREF;
const V_RMS_SCALE = (73989 * R_DIVIDER_RATIO_X1000) / VREF;
const WATT_SCALE = (3537 * R_SHUNT_MOHM * R_DIVIDER_RATIO_X1000) / (VREF * VREF);
const CF_CNT_SCALE = (3_600_000 * WATT_SCALE) / (1638.4 * 256);

export default {
  type: 'bl0942',
  chips: ['BL0942'],
  baud: 4800,
  quantities: {
    voltage: { min: 0, max: 600, default: 220, unit: 'V', description: 'RMS AC mains voltage measured by the BL0942 energy meter.' },
    current: { min: 0, max: 60, default: 0, unit: 'A', description: 'RMS AC load current measured by the BL0942 energy meter.' },
    activePower: { min: -13000, max: 13000, default: 0, unit: 'W', description: 'Signed active AC power measured by the BL0942 energy meter.' },
    energy: { min: 0, max: 3000, default: 0, unit: 'kWh', description: 'Accumulated active energy encoded into the 24-bit CF_CNT pulse counter.' },
  },
  rx: {
    header: [0x58],
    length: 2,
    cmdOffset: 1,
  },
  frames: {
    fullPacket: {
      head: [0x55],
      fields: [
        { quantity: 'current', type: 'u24le', scale: I_RMS_SCALE, clamp: [0, 0xffffff] },
        { quantity: 'voltage', type: 'u24le', scale: V_RMS_SCALE, clamp: [0, 0xffffff] },
        { quantity: 'current', type: 'u24le', scale: I_RMS_SCALE, clamp: [0, 0xffffff] },
        { quantity: 'activePower', type: 'i24le', scale: WATT_SCALE, clamp: [-0x800000, 0x7fffff] },
        { quantity: 'energy', type: 'u24le', scale: CF_CNT_SCALE, clamp: [0, 0xffffff] },
        { const: 20000, type: 'u16le' }, // FREQ register: 1,000,000 / 50 Hz = 0x4E20
        { const: 0, type: 'u8' }, // Reserved
        { const: 0, type: 'u8' }, // STATUS
        { bytes: [0, 0] }, // Reserved
      ],
      checksum: { kind: 'invSum8', from: 0, seedRxByte: 0, seed: 0x58 },
    },
    regIRms: {
      head: [],
      fields: [{ quantity: 'current', type: 'u24le', scale: I_RMS_SCALE, clamp: [0, 0xffffff] }],
      checksum: { kind: 'invSum8', from: 0, seedRxBytes: [0, 1] },
    },
    regVRms: {
      head: [],
      fields: [{ quantity: 'voltage', type: 'u24le', scale: V_RMS_SCALE, clamp: [0, 0xffffff] }],
      checksum: { kind: 'invSum8', from: 0, seedRxBytes: [0, 1] },
    },
    regIFastRms: {
      head: [],
      fields: [{ quantity: 'current', type: 'u24le', scale: I_RMS_SCALE, clamp: [0, 0xffffff] }],
      checksum: { kind: 'invSum8', from: 0, seedRxBytes: [0, 1] },
    },
    regWatt: {
      head: [],
      fields: [{ quantity: 'activePower', type: 'i24le', scale: WATT_SCALE, clamp: [-0x800000, 0x7fffff] }],
      checksum: { kind: 'invSum8', from: 0, seedRxBytes: [0, 1] },
    },
    regCfCnt: {
      head: [],
      fields: [{ quantity: 'energy', type: 'u24le', scale: CF_CNT_SCALE, clamp: [0, 0xffffff] }],
      checksum: { kind: 'invSum8', from: 0, seedRxBytes: [0, 1] },
    },
    regFreq: {
      head: [],
      fields: [{ const: 20000, type: 'u16le' }, { const: 0, type: 'u8' }],
      checksum: { kind: 'invSum8', from: 0, seedRxBytes: [0, 1] },
    },
    regStatus: {
      head: [],
      fields: [{ bytes: [0, 0, 0] }],
      checksum: { kind: 'invSum8', from: 0, seedRxBytes: [0, 1] },
    },
  },
  commands: [
    { prefix: [0x58, 0xaa], reply: 'fullPacket' },
    { prefix: [0x58, 0x03], reply: 'regIRms' },
    { prefix: [0x58, 0x04], reply: 'regVRms' },
    { prefix: [0x58, 0x05], reply: 'regIFastRms' },
    { prefix: [0x58, 0x06], reply: 'regWatt' },
    { prefix: [0x58, 0x07], reply: 'regCfCnt' },
    { prefix: [0x58, 0x08], reply: 'regFreq' },
    { prefix: [0x58, 0x09], reply: 'regStatus' },
  ],
  published: {
    kind: 'meter',
    fields: {
      voltage: ['number', 'Current RMS AC line voltage configured on the BL0942 energy meter.', 'V'],
      current: ['number', 'Current RMS AC load current configured on the BL0942 energy meter.', 'A'],
      activePower: ['number', 'Current signed active power configured on the BL0942 energy meter.', 'W'],
      energy: ['number', 'Current accumulated active energy configured on the BL0942 energy meter.', 'kWh'],
      reads: ['number', 'Total UART packet and register read requests answered by the BL0942.'],
    },
  },
};
