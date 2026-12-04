/**
 * [INPUT]: 无运行时依赖（纯数据 UART 描述符）。
 * [OUTPUT]: 默认导出 dy-player（DY-SV17F / DY-HV20T / DY-HV8F / DY-HL50F / DY1900A 0xAA 串口语音模块）的声明式描述符。
 * [POS]: sim/devices/uart/described 的 DY 系列语音模块模型：9600 8N1，帧格式 AA CMD LEN DATA… SM（sum8 低 8 位）；
 *        解析播放（0x02）、暂停（0x03）、停止（0x04/0x10）、上/下一曲（0x05/0x06）、指定曲目播放（0x07）、选曲不播（0x1F）、
 *        音量设置/加减（0x13/0x14/0x15）及查询状态/总曲目/当前曲目（0x01/0x0C/0x0D），维护可读 track / volume / playing / status 状态；
 *        校验和错误与超界参数均计 unmodeled。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
const PLAY_EFFECTS = [
  { set: 'playing', value: true },
  { set: 'paused', value: false },
  { set: 'status', value: 'playing' },
  { set: 'statusCode', value: 1 },
];

const PAUSE_EFFECTS = [
  { set: 'playing', value: false },
  { set: 'paused', value: true },
  { set: 'status', value: 'paused' },
  { set: 'statusCode', value: 2 },
];

const STOP_EFFECTS = [
  { set: 'playing', value: false },
  { set: 'paused', value: false },
  { set: 'status', value: 'stopped' },
  { set: 'statusCode', value: 0 },
];

export default {
  type: 'dy-player',
  chips: ['DY-SV17F', 'DY-HV20T', 'DY-HV8F', 'DY-HL50F', 'DY1900A'],
  baud: 9600,
  quantities: {
    tracks: { min: 1, max: 65535, default: 100, integer: true, unit: null, description: 'Number of audio tracks stored on the DY voice module.' },
  },
  states: {
    track: { type: 'number', default: 1 },
    volume: { type: 'number', default: 20 },
    playing: { type: 'boolean', default: false },
    paused: { type: 'boolean', default: false },
    status: { type: 'string', default: 'stopped' },
    statusCode: { type: 'number', default: 0, hidden: true },
  },
  rx: {
    header: [0xaa],
    lengthByte: { offset: 2, add: 4, min: 0, max: 32 },
    checksum: { kind: 'sum8', from: 0 },
    checksumError: 'unmodeled',
    cmdOffset: 1,
    payloadOffset: 3,
  },
  frames: {
    statusReply: {
      head: [0xaa, 0x01, 0x01],
      fields: [{ state: 'statusCode', type: 'u8' }],
      checksum: { kind: 'sum8', from: 0 },
    },
    totalReply: {
      head: [0xaa, 0x0c, 0x02],
      fields: [{ quantity: 'tracks', type: 'u16be' }],
      checksum: { kind: 'sum8', from: 0 },
    },
    currentReply: {
      head: [0xaa, 0x0d, 0x02],
      fields: [{ state: 'track', type: 'u16be' }],
      checksum: { kind: 'sum8', from: 0 },
    },
  },
  commands: [
    { code: 0x01, payloadLength: 0, reply: 'statusReply' },
    { code: 0x02, payloadLength: 0, effects: PLAY_EFFECTS },
    { code: 0x03, payloadLength: 0, effects: PAUSE_EFFECTS },
    { code: 0x04, payloadLength: 0, effects: STOP_EFFECTS },
    { code: 0x05, payloadLength: 0, effects: [{ step: 'track', delta: -1, min: 1, maxQuantity: 'tracks', wrap: true }, ...PLAY_EFFECTS] },
    { code: 0x06, payloadLength: 0, effects: [{ step: 'track', delta: 1, min: 1, maxQuantity: 'tracks', wrap: true }, ...PLAY_EFFECTS] },
    {
      code: 0x07,
      payloadLength: 2,
      args: { track: { offset: 3, type: 'u16be' } },
      effects: [
        { check: { arg: 'track', min: 1, maxQuantity: 'tracks' }, onFail: 'unmodeled', reason: 'track number outside available tracks' },
        { set: 'track', fromArg: 'track' },
        ...PLAY_EFFECTS,
      ],
    },
    { code: 0x0c, payloadLength: 0, reply: 'totalReply' },
    { code: 0x0d, payloadLength: 0, reply: 'currentReply' },
    { code: 0x10, payloadLength: 0, effects: STOP_EFFECTS },
    {
      code: 0x13,
      payloadLength: 1,
      args: { volume: { offset: 3, type: 'u8' } },
      effects: [
        { check: { arg: 'volume', min: 0, max: 30 }, onFail: 'unmodeled', reason: 'volume above DY maximum 30' },
        { set: 'volume', fromArg: 'volume' },
      ],
    },
    { code: 0x14, payloadLength: 0, effects: [{ step: 'volume', delta: 1, min: 0, max: 30, wrap: false }] },
    { code: 0x15, payloadLength: 0, effects: [{ step: 'volume', delta: -1, min: 0, max: 30, wrap: false }] },
    {
      code: 0x1f,
      payloadLength: 2,
      args: { track: { offset: 3, type: 'u16be' } },
      effects: [
        { check: { arg: 'track', min: 1, maxQuantity: 'tracks' }, onFail: 'unmodeled', reason: 'track number outside available tracks' },
        { set: 'track', fromArg: 'track' },
        ...STOP_EFFECTS,
      ],
    },
  ],
  published: {
    kind: 'player',
    fields: {
      track: ['number', 'Current active or selected track number on the DY voice player.'],
      volume: ['number', 'Current playback volume level on the DY voice player (0..30).'],
      playing: ['boolean', 'Whether the DY voice player is actively playing audio right now.'],
      status: ['string', 'Playback state of the DY voice player: stopped, playing, or paused.'],
    },
  },
};
