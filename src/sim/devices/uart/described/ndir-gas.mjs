/**
 * [INPUT]: 无运行时依赖（纯数据 UART 描述符）。
 * [OUTPUT]: 默认导出 ndir-gas（ACD1200 / MHZ14A / ZE08 / S8 UART 气体传感器）的声明式描述符。
 * [POS]: sim/devices/uart/described 的 UART 气体传感器族模型：
 *        - mhz14a（Winsen MH-Z14A）：9 字节 FF 01 86 … 补码校验和，支持 0x86 问答、0x78 40/41 切换主动/问答与 1 s 主动帧；
 *        - acd1200（ASAIR ACD1200）：变长帧 10 01 03 EC 查询 → 20 05 03 hi lo 00 00 补码校验和，可选主动上报；
 *        - ze08（Winsen ZE08-CH2O）：默认 1 s 主动上传 FF 17 04 00 hi lo 13 88 校验，支持 0x78 41/40 切换与 0x86 问答（µg/m³ + ppb）；
 *        - s8（Senseair S8）：Modbus-RTU 9600（支持 0xFE 任意地址与从站地址），0x04 读输入寄存器 0x0003 返回 CO2 ppm + Modbus CRC-16。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
const ZE08_UG_PER_PPB = 30.03 / 24.04;

export default {
  type: 'ndir-gas',
  defaultModel: 'mhz14a',
  baud: 9600,
  modeParam: { values: ['auto', 'active', 'qa'], default: 'auto' },
  quantities: {
    concentration: { min: 0, max: 50000, default: 400, unit: 'ppm', description: 'Ambient gas concentration in ppm (or ppb for ZE08).' },
    temperature: { min: -40, max: 85, default: 25, unit: '°C', description: 'Internal sensor temperature reported in gas frames.' },
  },
  states: {
    mode: { type: 'string', default: 'qa' },
  },
  models: {
    mhz14a: {
      chips: ['MHZ14A'],
      baud: 9600,
      stateDefaults: { mode: 'qa' },
      rx: { header: [0xff], length: 9, checksum: { kind: 'negSum8', from: 1 }, cmdOffset: 2, payloadOffset: 3 },
      frames: {
        reading: {
          head: [0xff, 0x86],
          fields: [
            { quantity: 'concentration', type: 'u16be', clamp: [0, 5000] },
            { quantity: 'temperature', type: 'u8', offset: 40, clamp: [0, 255] },
            { bytes: [0x00, 0x00, 0x00] },
          ],
          checksum: { kind: 'negSum8', from: 1 },
        },
      },
      commands: [
        { code: 0x86, match: [{ offset: 1, value: 0x01 }], reply: 'reading' },
        { code: 0x78, match: [{ offset: 1, value: 0x01 }, { offset: 3, value: 0x40 }], effects: [{ set: 'mode', value: 'active' }] },
        { code: 0x78, match: [{ offset: 1, value: 0x01 }, { offset: 3, value: 0x41 }], effects: [{ set: 'mode', value: 'qa' }] },
      ],
      periodic: { intervalMs: 1000, frame: 'reading', when: { state: 'mode', equals: 'active' } },
    },
    acd1200: {
      chips: ['ACD1200'],
      baud: 9600,
      stateDefaults: { mode: 'qa' },
      rx: { header: [0x10], lengthByte: { offset: 1, add: 3, min: 1, max: 16 }, checksum: { kind: 'negSum8', from: 0 }, cmdOffset: 2, payloadOffset: 3 },
      frames: {
        reading: {
          head: [0x20, 0x05, 0x03],
          fields: [
            { quantity: 'concentration', type: 'u16be', clamp: [0, 5000] },
            { bytes: [0x00, 0x00] },
          ],
          checksum: { kind: 'negSum8', from: 0 },
        },
      },
      commands: [
        { code: 0x03, payloadLength: 1, reply: 'reading' },
      ],
      periodic: { intervalMs: 1000, frame: 'reading', when: { state: 'mode', equals: 'active' } },
    },
    ze08: {
      chips: ['ZE08'],
      baud: 9600,
      stateDefaults: { mode: 'active' },
      rx: { header: [0xff], length: 9, checksum: { kind: 'negSum8', from: 1 }, cmdOffset: 2, payloadOffset: 3 },
      frames: {
        active: {
          head: [0xff, 0x17, 0x04, 0x00],
          fields: [
            { quantity: 'concentration', type: 'u16be', clamp: [0, 5000] },
            { bytes: [0x13, 0x88] },
          ],
          checksum: { kind: 'negSum8', from: 1 },
        },
        qaReply: {
          head: [0xff, 0x86],
          fields: [
            { quantity: 'concentration', type: 'u16be', scale: ZE08_UG_PER_PPB, clamp: [0, 65535] },
            { bytes: [0x00, 0x00] },
            { quantity: 'concentration', type: 'u16be', clamp: [0, 5000] },
          ],
          checksum: { kind: 'negSum8', from: 1 },
        },
      },
      commands: [
        { code: 0x86, match: [{ offset: 1, value: 0x01 }], reply: 'qaReply' },
        { code: 0x78, match: [{ offset: 1, value: 0x01 }, { offset: 3, value: 0x41 }], effects: [{ set: 'mode', value: 'qa' }] },
        { code: 0x78, match: [{ offset: 1, value: 0x01 }, { offset: 3, value: 0x40 }], effects: [{ set: 'mode', value: 'active' }] },
      ],
      periodic: { intervalMs: 1000, frame: 'active', when: { state: 'mode', equals: 'active' } },
    },
    s8: {
      chips: ['S8'],
      baud: 9600,
      stateDefaults: { mode: 'qa' },
      modbus: {
        address: { default: 1, min: 1, max: 247 },
        acceptAny: [0xfe],
        functions: [0x03, 0x04],
        input: [
          { addr: 0x0000, const: 0, type: 'u16be' },
          { addr: 0x0001, const: 0, type: 'u16be' },
          { addr: 0x0002, const: 0, type: 'u16be' },
          { addr: 0x0003, quantity: 'concentration', type: 'u16be', clamp: [0, 10000] },
        ],
        holding: [
          { addr: 0x0003, quantity: 'concentration', type: 'u16be', clamp: [0, 10000] },
        ],
      },
    },
  },
  published: {
    kind: 'gas',
    fields: {
      mode: ['string', 'Current reporting mode of the NDIR gas sensor: active or qa.'],
      concentration: ['number', 'Current ambient gas concentration configured on the sensor.', 'ppm'],
      frames: ['number', 'Periodic active gas report frames transmitted over UART.'],
      reads: ['number', 'Passive gas concentration queries answered over UART.'],
    },
  },
};
