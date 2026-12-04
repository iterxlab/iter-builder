/**
 * [INPUT]: 无运行时依赖（纯数据 UART 描述符）。
 * [OUTPUT]: 默认导出 modbus-meter（AC301 / SUI-101A / PZEM004T Modbus-RTU 电能/电压/电流表）的声明式描述符。
 * [POS]: sim/devices/uart/described 的 Modbus 电力计量仪表模型；支持 0x03 读保持寄存器与 0x04 读输入寄存器，返回编码后的电压 V、电流 A、功率 W、电能 kWh、频率 Hz 与功率因数，校验为 Modbus CRC-16（低字节在前）；
 *        PZEM004T v3 按手册使用 32 位低字在前（u32cdab）并支持 0x42 电能清零命令；AC301 与 SUI-101A 按对应分辨率返回大端寄存器字。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
const PZEM_REGISTERS = [
  { addr: 0x0000, quantity: 'voltage', type: 'u16be', scale: 10, clamp: [0, 65535] },
  { addr: 0x0001, quantity: 'current', type: 'u32cdab', scale: 1000, clamp: [0, 0xffffffff] },
  { addr: 0x0003, quantity: 'activePower', type: 'u32cdab', scale: 10, clamp: [0, 0xffffffff] },
  { addr: 0x0005, quantity: 'energy', type: 'u32cdab', scale: 1000, clamp: [0, 0xffffffff] },
  { addr: 0x0007, quantity: 'frequency', type: 'u16be', scale: 10, clamp: [0, 65535] },
  { addr: 0x0008, quantity: 'powerFactor', type: 'u16be', scale: 100, clamp: [0, 100] },
  { addr: 0x0009, const: 0, type: 'u16be' },
];

const AC301_REGISTERS = [
  { addr: 0x0000, quantity: 'voltage', type: 'u16be', scale: 10, clamp: [0, 65535] },
  { addr: 0x0001, quantity: 'current', type: 'u16be', scale: 100, clamp: [0, 65535] },
  { addr: 0x0002, quantity: 'activePower', type: 'u16be', scale: 10, clamp: [0, 65535] },
  { addr: 0x0003, quantity: 'energy', type: 'u32be', scale: 100, clamp: [0, 0xffffffff] },
  { addr: 0x0005, quantity: 'frequency', type: 'u16be', scale: 10, clamp: [0, 65535] },
  { addr: 0x0006, quantity: 'powerFactor', type: 'u16be', scale: 100, clamp: [0, 100] },
];

const SUI101A_REGISTERS = [
  { addr: 0x0000, quantity: 'voltage', type: 'u16be', scale: 100, clamp: [0, 65535] },
  { addr: 0x0001, quantity: 'current', type: 'u16be', scale: 1000, clamp: [0, 65535] },
  { addr: 0x0002, quantity: 'activePower', type: 'u32be', scale: 100, clamp: [0, 0xffffffff] },
  { addr: 0x0004, quantity: 'energy', type: 'u32be', scale: 1000, clamp: [0, 0xffffffff] },
  { addr: 0x0006, quantity: 'frequency', type: 'u16be', scale: 100, clamp: [0, 65535] },
  { addr: 0x0007, quantity: 'powerFactor', type: 'u16be', scale: 1000, clamp: [0, 1000] },
];

export default {
  type: 'modbus-meter',
  defaultModel: 'pzem004t',
  baud: 9600,
  quantities: {
    voltage: { min: 0, max: 600, default: 220, unit: 'V', description: 'RMS line voltage measured by the Modbus power meter.' },
    current: { min: 0, max: 200, default: 0, unit: 'A', description: 'Line current measured by the Modbus power meter.' },
    activePower: { min: 0, max: 50000, default: 0, unit: 'W', description: 'Active power measured by the Modbus power meter.' },
    energy: { min: 0, max: 99999.999, default: 0, unit: 'kWh', description: 'Accumulated active energy in kilowatt-hours.' },
    frequency: { min: 0, max: 100, default: 50, unit: 'Hz', description: 'Mains line frequency measured by the Modbus power meter.' },
    powerFactor: { min: 0, max: 1, default: 1, unit: null, description: 'Power factor (0.00..1.00) measured by the Modbus power meter.' },
  },
  frames: {
    resetEnergyAck: {
      head: [],
      fields: [{ rxByte: 0, type: 'u8' }, { const: 0x42, type: 'u8' }],
      checksum: { kind: 'modbusCrc16', from: 0 },
    },
  },
  models: {
    pzem004t: {
      chips: ['PZEM004T'],
      baud: 9600,
      modbus: {
        address: { default: 1, min: 1, max: 247 },
        functions: [0x03, 0x04],
        input: PZEM_REGISTERS,
        holding: PZEM_REGISTERS,
      },
      commands: [
        {
          code: 0x42,
          effects: [{ set: 'energy', target: 'quantity', value: 0 }, { reply: 'resetEnergyAck' }],
        },
      ],
    },
    ac301: {
      chips: ['AC301'],
      baud: 9600,
      modbus: {
        address: { default: 1, min: 1, max: 247 },
        functions: [0x03, 0x04],
        holding: AC301_REGISTERS,
        input: AC301_REGISTERS,
      },
    },
    'sui-101a': {
      chips: ['SUI-101A'],
      baud: 9600,
      modbus: {
        address: { default: 1, min: 1, max: 247 },
        functions: [0x03, 0x04],
        holding: SUI101A_REGISTERS,
        input: SUI101A_REGISTERS,
      },
    },
  },
  published: {
    kind: 'meter',
    fields: {
      reads: ['number', 'Modbus register read requests answered by the power meter.'],
      voltage: ['number', 'Current RMS voltage configured on the Modbus power meter.', 'V'],
      current: ['number', 'Current line current configured on the Modbus power meter.', 'A'],
      activePower: ['number', 'Current active power configured on the Modbus power meter.', 'W'],
      energy: ['number', 'Current accumulated energy configured on the Modbus power meter.', 'kWh'],
    },
  },
};
