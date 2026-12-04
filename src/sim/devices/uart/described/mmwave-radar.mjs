/**
 * [INPUT]: 无运行时依赖（纯数据 UART 描述符）。
 * [OUTPUT]: 默认导出 mmwave-radar（LD2411S / LD6003 / R60A / S3KM111L 24G/60G 毫米波雷达）的声明式描述符。
 * [POS]: sim/devices/uart/described 的毫米波雷达族模型；按 intervalMs 周期汇报目标存在（presence）、运动/静止状态（targetState: 0 无人 / 1 运动 / 2 静止微动）、距离 cm 与回波能量：
 *        - ld2411s（HLK-LD2411S，256000 baud）：7 字节 AA AA [状态] [距离 u16le] 55 55，并支持 FD FC FB FA 固件查询命令；
 *        - ld6003（HLK-LD6003，115200 baud）：9 字节 55 5A 05 [状态] [距离 u16be] [能量] [运动标志] [sum8]；
 *        - r60a（Micradar R60A，115200 baud）：13 字节 53 59 80 02 00 04 [状态] [距离 u16be] [能量] [sum8] 54 43；
 *        - s3km111l（S3KM111L，115200 baud）：6 字节 FF [状态] [距离 u16be] [能量] [sum8]。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
const DISTANCE_WHEN_PRESENT = (type) => ({
  when: { quantity: 'presence', equals: true },
  then: { quantity: 'distanceCm' },
  else: { const: 0 },
  type,
});

const ENERGY_WHEN_PRESENT = {
  when: { quantity: 'presence', equals: true },
  then: { quantity: 'energy' },
  else: { const: 0 },
  type: 'u8',
};

export default {
  type: 'mmwave-radar',
  defaultModel: 'ld2411s',
  intervalParam: { default: 100 },
  quantities: {
    presence: { type: 'boolean', default: false, unit: null, description: 'Whether a human target is present in the radar detection zone.' },
    motion: { type: 'boolean', default: false, unit: null, description: 'Whether the detected target is actively moving (false means stationary when present).' },
    distanceCm: { min: 0, max: 1000, default: 0, integer: true, unit: 'cm', description: 'Distance from the mmWave radar module to the detected target.' },
    energy: { min: 0, max: 100, default: 0, integer: true, unit: null, description: 'Echo signal energy score of the detected radar target (0..100).' },
  },
  derived: {
    targetState: {
      type: 'number',
      rules: [
        { when: { quantity: 'presence', equals: false }, value: 0 },
        { when: { quantity: 'motion', equals: true }, value: 1 },
      ],
      default: 2,
    },
  },
  models: {
    ld2411s: {
      chips: ['LD2411S'],
      baud: 256000,
      rx: {
        header: [0xfd, 0xfc, 0xfb, 0xfa],
        lengthByte: { offset: 4, type: 'u16le', add: 10, min: 2, max: 64 },
        tail: [0x04, 0x03, 0x02, 0x01],
        cmdOffset: 6,
        payloadOffset: 8,
      },
      frames: {
        report: {
          head: [0xaa, 0xaa],
          fields: [
            { state: 'targetState', type: 'u8' },
            DISTANCE_WHEN_PRESENT('u16le'),
          ],
          tail: [0x55, 0x55],
        },
        fwAck: {
          head: [0xfd, 0xfc, 0xfb, 0xfa],
          fields: [
            { bytes: [0x0c, 0x00, 0xa0, 0x01, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00] },
          ],
          tail: [0x04, 0x03, 0x02, 0x01],
        },
      },
      commands: [
        { prefix: [0xfd, 0xfc, 0xfb, 0xfa, 0x02, 0x00, 0xa0, 0x00], reply: 'fwAck' },
      ],
      periodic: { intervalMs: 100, configurable: true, frame: 'report' },
    },
    ld6003: {
      chips: ['LD6003'],
      baud: 115200,
      frames: {
        report: {
          head: [0x55, 0x5a],
          fields: [
            { const: 0x05, type: 'u8' },
            { state: 'targetState', type: 'u8' },
            DISTANCE_WHEN_PRESENT('u16be'),
            ENERGY_WHEN_PRESENT,
            { when: { quantity: 'motion', equals: true }, then: { const: 1 }, else: { const: 0 }, type: 'u8' },
          ],
          checksum: { kind: 'sum8', from: 0 },
        },
      },
      periodic: { intervalMs: 100, configurable: true, frame: 'report' },
    },
    r60a: {
      chips: ['R60A'],
      baud: 115200,
      frames: {
        report: {
          head: [0x53, 0x59],
          fields: [
            { const: 0x80, type: 'u8' },
            { const: 0x02, type: 'u8' },
            { const: 4, type: 'u16be' },
            { state: 'targetState', type: 'u8' },
            DISTANCE_WHEN_PRESENT('u16be'),
            ENERGY_WHEN_PRESENT,
          ],
          checksum: { kind: 'sum8', from: 0, position: 'beforeTail' },
          tail: [0x54, 0x43],
        },
      },
      periodic: { intervalMs: 100, configurable: true, frame: 'report' },
    },
    s3km111l: {
      chips: ['S3KM111L'],
      baud: 115200,
      frames: {
        report: {
          head: [0xff],
          fields: [
            { state: 'targetState', type: 'u8' },
            DISTANCE_WHEN_PRESENT('u16be'),
            ENERGY_WHEN_PRESENT,
          ],
          checksum: { kind: 'sum8', from: 0 },
        },
      },
      periodic: { intervalMs: 100, configurable: true, frame: 'report' },
    },
  },
  published: {
    kind: 'radar',
    fields: {
      presence: ['boolean', 'Whether the mmWave radar currently reports a target present.'],
      motion: ['boolean', 'Whether the detected radar target is moving rather than stationary.'],
      targetState: ['number', 'Encoded radar target state: 0 none, 1 moving, 2 stationary.'],
      distanceCm: ['number', 'Target distance reported by the mmWave radar module.', 'cm'],
      frames: ['number', 'Periodic radar target report frames transmitted over UART.'],
    },
  },
};
