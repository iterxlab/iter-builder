/**
 * [INPUT]: 依赖 ../define 的 int、observe，../reply 的 replyPort；应答在收完命令、端口安静一个字符时间后开始（../reply.mjs 的统一规则，手册没给应答时延）；协议依据 VC0706 公开命令手册（56/76 帧头、序列号、命令、长度）。
 * [OUTPUT]: 对外提供 vc0706 设备定义（frame 注入 JPEG：恰好给 data（base64，空串清空帧缓冲）或 file（宿主 mediaRoots 之内的文件，由 world/circuit 在调度前解析真实路径并读出，见 world/media；没给 mediaRoots 一律拒绝）之一，否则调度前 SIM_CIRCUIT_INVALID）。
 * [POS]: sim/devices/input 的串口摄像头；真实走 UART 收发，帧缓冲由外部注入，没有注入时长度为 0；读帧窗口直接拷贝进带协议头尾的字节缓冲。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { int, observe } from '../define.mjs';
import { replyPort } from '../reply.mjs';

const VERSION = 'VC0703 1.00';
const CMD = { VERSION: 0x11, RESET: 0x26, READ_DATA: 0x30, WRITE_DATA: 0x31, READ_FBUF: 0x32, GET_FBUF_LEN: 0x34, FBUF_CTRL: 0x36 };
const be32 = (a, i) => ((a[i] << 24) | (a[i + 1] << 16) | (a[i + 2] << 8) | a[i + 3]) >>> 0;
const IMAGE_SIZE_REG = 0x0019;

const VERSION_BYTES = [...Buffer.from(VERSION)];
const INIT_END_BYTES = [...Buffer.from('Init end\r\n')];
/* 版本与复位没有载荷：常见驱动（Adafruit）发 56 00 11 01 却不跟任何字节，模组照样应答，所以这两条不信长度字节 */
const payloadLength = (rx) => (rx[2] === CMD.VERSION || rx[2] === CMD.RESET ? 0 : rx[3]);

const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}(?:==)?|[A-Za-z0-9+/]{3}=?)?$/;
function frameProblem(args) {
  const given = ['data', 'file'].filter((key) => args[key] !== undefined);
  if (given.length !== 1) return `give exactly one of "data" (base64 JPEG, "" clears the frame) or "file" (path to a JPEG file), got ${given.length ? 'both' : 'none'}`;
  if (given[0] === 'data') return typeof args.data === 'string' && BASE64.test(args.data) ? null : `"data" must be a base64 string, got ${typeof args.data === 'string' ? 'a string that is not base64' : JSON.stringify(args.data)}`;
  return typeof args.file === 'string' && args.file ? null : `"file" must be a non-empty path string, got ${JSON.stringify(args.file)}`;
}
/* file 的内容由世界层在调度前按宿主的 mediaRoots 解析并读出（files.file，见 world/media），设备模型不碰宿主文件系统 */
const jpegOf = (args, files) => (args.file !== undefined ? files.file : Buffer.from(args.data, 'base64'));

export const vc0706 = {
  type: 'vc0706', needs: ['uart'], pins: ['tx', 'rx'], params: { baud: int(1200, 921600, 38400), serial: int(0, 255, 0) }, actions: ['frame'],
  validate: { frame: frameProblem },
  files: { frame: ['file'] },
  observations: observe({boolean: 'frozen', number: 'frameBytes captures reads imageSize'}, {frameBytes: 'bytes'}),
  create(io) {
    const sn = io.params.serial;
    const rx = []; let live = Buffer.alloc(0); let frozen = Buffer.alloc(0); let isFrozen = false; let reads = 0; let captures = 0; let size = 0x11;
    const reply = (cmd, status = 0, data = []) => send([0x76, sn, cmd, status, data.length, ...data]);
    const wire = replyPort(io, io.params.baud, (byte) => receive(byte), (us, fn) => io.after(us, fn));
    const send = (bytes) => wire.afterSent(bytes);
    const handlers = {
      [CMD.VERSION]: () => reply(CMD.VERSION, 0, VERSION_BYTES),
      [CMD.RESET]: () => { isFrozen = false; reply(CMD.RESET); send(INIT_END_BYTES); },
      [CMD.FBUF_CTRL]: ([mode]) => {
        if (mode === 0 || mode === 1) { frozen = live; isFrozen = true; captures++; io.emit('capture', { bytes: frozen.length, captures }); }
        if (mode === 2) isFrozen = false;
        reply(CMD.FBUF_CTRL);
      },
      [CMD.GET_FBUF_LEN]: () => { const n = (isFrozen ? frozen : live).length; reply(CMD.GET_FBUF_LEN, 0, [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]); },
      [CMD.READ_FBUF]: (a) => readFbuf(be32(a, 2), be32(a, 6)),
      [CMD.WRITE_DATA]: (a) => { if (((a[2] << 8) | a[3]) === IMAGE_SIZE_REG) size = a[4]; reply(CMD.WRITE_DATA); },
      [CMD.READ_DATA]: (a) => reply(CMD.READ_DATA, 0, ((a[2] << 8) | a[3]) === IMAGE_SIZE_REG ? [size] : [0]),
    };
    const readFbuf = (at, length) => {
      const source = isFrozen ? frozen : live;
      reads++;
      const data = source.subarray(at, at + length);
      const len = data.length;
      const out = Buffer.allocUnsafe(len + 10);
      out[0] = 0x76; out[1] = sn; out[2] = CMD.READ_FBUF; out[3] = 0; out[4] = 0;
      data.copy(out, 5);
      out[len + 5] = 0x76; out[len + 6] = sn; out[len + 7] = CMD.READ_FBUF; out[len + 8] = 0; out[len + 9] = 0;
      send(out);
    };
    const receive = (byte) => {
      rx.push(byte);
      if (rx[0] !== 0x56) { rx.length = 0; return; }
      if (rx.length < 4) return;
      const pLen = payloadLength(rx);
      if (rx.length < 4 + pLen) return;
      const cmd = rx[2]; const args = rx.slice(4, 4 + pLen); rx.length = 0;
      io.emit('command', { command: cmd, args });
      const run = handlers[cmd];
      if (run) run(args); else reply(cmd);
    };
    return {
      state: () => ({ frozen: isFrozen, frameBytes: (isFrozen ? frozen : live).length, captures, reads, imageSize: size }),
      power: (on) => { if (!on) { rx.length = 0; isFrozen = false; wire.cancel(); } },
      actions: { frame: (args, files) => { live = jpegOf(args, files); } },
    };
  },
};
