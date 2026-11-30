/**
 * [INPUT]: 依赖 ../define 的 int；串口线路由世界层的 io.uart 给出（硬件 USART 或同一对引脚上的位流 8N1）。
 * [OUTPUT]: 对外提供 uartPeer 设备定义（send）、peerBytes(args) → Buffer | 问题描述（动作参数的唯一解码处）、byteLog()（收到字节的记录，透传模组的空中一侧共用）与 serialEvent(direction, bytes)。
 * [POS]: sim/devices/input 的通用串口对端：没有专用模型的“往主控串口发字节”的模块用它表达（蓝牙/数传透传、指纹、AT 模组、语音/读卡事件源已有 uart/ 下的专用模型）；不解释协议，只按波特率收发字节，
 *        收到的字节与行如实记录，发布时直接编码当前批次，发送内容全部来自电路数据或运行中注入。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { int, observe } from '../define.mjs';

/* 收到的内容保留上限：超出后丢最早的部分并记 truncated，计数照常累加 */
const KEEP_BYTES = 65_536;
const KEEP_LINES = 1000;
const ENCODINGS = ['text', 'hex', 'bytes', 'data'];

/** 发送内容四选一：text（UTF-8 文本）、hex（十六进制，可夹空白）、bytes（0..255 数组）、data（base64）。 */
export function peerBytes(args) {
  const given = ENCODINGS.filter((k) => args[k] !== undefined);
  if (given.length !== 1) return `give exactly one of ${ENCODINGS.join(', ')} (got ${given.length ? given.join(', ') : 'none'})`;
  const [kind] = given; const value = args[kind];
  if (kind === 'text') return Buffer.from(String(value), 'utf8');
  if (kind === 'data') return Buffer.from(String(value), 'base64');
  if (kind === 'hex') {
    const digits = String(value).replace(/\s+/g, '');
    return /^([0-9a-fA-F]{2})*$/.test(digits) ? Buffer.from(digits, 'hex') : `hex ${JSON.stringify(value)} is not whole bytes of hex digits`;
  }
  return Array.isArray(value) && value.every((b) => Number.isInteger(b) && b >= 0 && b <= 255) ? Buffer.from(value) : 'bytes must be an array of integers 0..255';
}

/**
 * 收到字节的记录：计数、最近 64 KiB、按 LF 切的行（去行尾 CR，最近 1000 行）、未成行的部分与未发布的批次。
 * uart-peer 与透传模组的“空中”一侧共用这一份，state() 的形状因此相同。
 */
export function byteLog() {
  let rx = []; let count = 0; let truncated = false; let lines = []; let partial = []; let unpublished = [];
  const utf8 = (bytes) => Buffer.from(bytes).toString('utf8');
  return {
    /* 保留区超过上限两倍时一次裁到上限，摊还 O(1) */
    push(byte) {
      count++;
      rx.push(byte);
      if (rx.length > 2 * KEEP_BYTES) { rx = rx.slice(-KEEP_BYTES); truncated = true; }
      unpublished.push(byte);
      if (byte === 0x0a) {
        lines.push(utf8(partial).replace(/\r$/, ''));
        if (lines.length > 2 * KEEP_LINES) { lines = lines.slice(-KEEP_LINES); truncated = true; }
        partial = [];
      } else partial.push(byte);
    },
    get count() { return count; },
    /* 当前批次（发布用），取走后清空 */
    take() { const chunk = Buffer.from(unpublished); unpublished = []; return chunk; },
    get pending() { return unpublished.length > 0; },
    dropPartial() { partial = []; unpublished = []; },
    view() {
      const kept = rx.slice(-KEEP_BYTES);
      return { hex: Buffer.from(kept).toString('hex'), text: utf8(kept), lines: lines.slice(-KEEP_LINES), partial: utf8(partial),
        truncated: truncated || count > KEEP_BYTES || lines.length > KEEP_LINES };
    },
  };
}

/** serial 事件的数据：方向、十六进制、文本与字节数 */
export const serialEvent = (direction, bytes) => ({ direction, hex: bytes.toString('hex'), text: bytes.toString('utf8'), bytes: bytes.length });

export const uartPeer = {
  type: 'uart-peer', needs: ['uart'], pins: ['tx', 'rx'], params: { baud: int(300, 2_000_000, 9600) }, actions: ['send'],
  observations: observe({number: 'baud received sent', string: 'hex text partial', array: 'lines', boolean: 'truncated'}, {baud: 'baud', received: 'bytes', sent: 'bytes'}),
  validate: { send: (args) => (Buffer.isBuffer(peerBytes(args)) ? null : peerBytes(args)) },
  create(io) {
    const log = byteLog(); let sent = 0; let powered = true;
    const wire = io.uart(io.params.baud, (byte) => { log.push(byte); io.mark(); });
    return {
      state: () => ({ baud: io.params.baud, received: log.count, sent, ...log.view() }),
      /* 收到的字节合并发布（33 ms 一批），发出的字节在发送时立即发事件 */
      publish: () => (log.pending ? { kind: 'serial', data: serialEvent('rx', log.take()) } : null),
      /* 断电的模块不收不发：接收由世界层的供电门控挡住，发送在这里挡住 */
      power: (on) => { powered = on; if (!on) log.dropPartial(); },
      actions: {
        send(args) {
          if (!powered) return;
          const bytes = peerBytes(args);
          sent += bytes.length;
          wire([...bytes]);
          io.emit('serial', serialEvent('tx', bytes));
        },
      },
    };
  },
};
