/**
 * [INPUT]: 依赖 ../define 的 chipsByParam、int、oneOf、orModel、text、observe；../input/uart-peer 的 byteLog。
 * [OUTPUT]: 对外提供 uartEvent（串口事件源：离线语音识别、125 kHz ID 读卡、条码扫描、433/315 MHz 串口解码）设备定义、EVENT_FORMATS 与 em4100Frame(tag)。
 * [POS]: sim/devices/uart 的“事件 → 串口帧”模块：场景给出一次事件（说了第 N 条命令词 / 刷了一张卡 / 扫了一个码），模块按帧格式从自己的 TX 发出。
 *        帧格式三种，按型号取缺省（format 参数可改）：
 *        - table：帧由项目配置（语音模块的命令词与串口输出在厂家平台上逐条配置，出厂没有可依赖的固定帧）。参数 frames 必填，
 *          "事件号=十六进制帧" 用分号分隔；事件 {id} 发出 frames 里那一帧，表外的事件号在调度前失败。
 *        - em4100-ascii：RDM6300 类 125 kHz 读卡模块：02 + 10 个 ASCII 十六进制字符（卡号 5 字节）
 *          + 2 个 ASCII 十六进制校验（5 个数据字节逐字节异或）+ 03，9600 8N1；事件 {tag}（10 位十六进制）。卡留在场内时按 repeatMs 重发（0 = 标准版只发一次，
 *          直到卡离场 {present: false} 再进场）。
 *        - line：条码模块：码的文本后跟 suffix（十六进制给出，必填：GM65 手册没标出厂尾缀）；事件 {text}。
 *        依据与可信度逐型号写在 EVENT_SOURCES；手册没给的（帧、结束符、重发间隔）都是参数，不在模型里猜。
 *        MCU → 模块的字节（语音播报、扫码触发命令、读卡器没有接收）：模型不知道模块怎样响应，只记录字节，每一段计一次 unmodeled 并发事件（HOST_CONTRACT §9.1）。
 *        只接模块 TX 的接法（pins.rx 是主控 RX）：tx 可不接。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { chipsByParam, int, oneOf, orModel, text, observe } from '../define.mjs';
import { byteLog } from '../input/uart-peer.mjs';

export const EVENT_FORMATS = ['table', 'em4100-ascii', 'line'];

/* 型号 → 芯片、帧格式与出厂波特率（null = 厂家文档没给，电路必须给 baud）；帧与波特率的来源见 EVENT_SOURCES。
   chips（目录的 chipsBy）：两款语音模组用同一颗云知声 US516P6（蜂鸟M），宿主按模组再区分——
   SU-03T：机芯智能文档中心 SU-03T 页的芯片资料为“蜂鸟M”，同站蜂鸟M页写明即云知声 US516P6；
   VC-02：安信可《VC-02-Kit Specification V1.0.0》（2022）“The module uses the voice chip US516P6 launched by Unisound”。 */
const MODELS = {
  'su-03t': { chips: ['US516P6'], format: 'table', baud: null },
  'vc-02': { chips: ['US516P6'], format: 'table', baud: 115200 },
  'hlk-v20': { chips: ['HLK-V20'], format: 'table', baud: 115200 },
  rdm6300: { chips: ['RDM6300'], format: 'em4100-ascii', baud: 9600 },
  gm65: { chips: ['GM65'], format: 'line', baud: 9600 },
  generic: { chips: [], format: 'table', baud: null },
};
export const EVENT_SOURCES = Object.freeze({
  'su-03t': '机芯智能 SU-03T 离线语音模组技术开发手册 v1.2 §4 串口配置：发送的十六进制串在平台的控制详情里逐条填写（没有固定帧）；手册正文没写波特率，电路须给 baud。'
    + '出厂固件介绍（2022-08）只有 GPIO/PWM 输出，没有串口帧。MCU → 模块的输入帧 AA 55 msgno 参数… 55 AA（头尾可改）触发的行为由平台配置，模型不执行。',
  'vc-02': 'Ai-Thinker VC-02-Kit 规格书 V1.0.0：UART1 缺省 115200 bps；输出帧同样在平台配置（厂家文档没有出厂帧，网上流传的 5A idx 00 00 chk 未经厂家文档证实，不采用）。',
  'hlk-v20': 'Hi-Link HLK-V20 规格书 V1.4 §2.3：115200-8-N-1；帧在另一份《HLK-V20 UART 通信协议说明》里，未取得，帧由项目配置给出。',
  rdm6300: 'RDM6300 / RDM630 Specification：9600 N 8 1；帧 02 | 10 个 ASCII 数据字符 | 校验 | 03，校验 = 5 个数据字节异或（例：卡 62E3086CED 校验 08H）。'
    + '校验写成 2 个 ASCII 十六进制字符：规格书图只标“Checksum”，按例子与 rdm6300 库的解析取 2 字符。RDM630 Reading Type：标准版卡不离场不再读（repeatMs 0），特殊版连续读（repeatMs 由电路给出间隔）。',
  gm65: 'Grow GM65 Bar Code Reader Module User Manual V1.3：9600 N 8 1（§2.1、§8）；出厂为手动模式（§3.3，按键触发），尾缀由区位 0x0060 选 CR/CRLF/TAB/无（§6.4），'
    + '出厂是否开尾缀手册没标，电路须给 suffix。串口命令（7E 00 …）不建模。',
  generic: '项目配置的帧表与波特率（433/315 MHz 串口解码模块等没有可取得的厂家帧格式）。',
});

const HEX = (s) => s.replace(/\s+/g, '');
const FRAMES_PATTERN = '^\\s*(\\d+\\s*=\\s*([0-9a-fA-F]{2}\\s*)+(;\\s*\\d+\\s*=\\s*([0-9a-fA-F]{2}\\s*)+)*)?\\s*;?\\s*$';
const parseFrames = (spec) => new Map(spec.split(';').map((s) => s.trim()).filter(Boolean).map((entry) => {
  const [id, hex] = entry.split('=');
  return [Number(id), [...Buffer.from(HEX(hex), 'hex')]];
}));
const formatOf = (params) => (params.format === 'model' ? MODELS[params.model].format : params.format);

/** RDM6300 帧：02 + 卡号 10 个 ASCII 十六进制 + 校验 2 个 ASCII 十六进制 + 03（大写） */
export function em4100Frame(tag) {
  const bytes = [...Buffer.from(tag, 'hex')];
  const check = bytes.reduce((a, b) => a ^ b, 0);
  const ascii = (tag + check.toString(16).padStart(2, '0')).toUpperCase();
  return [0x02, ...Buffer.from(ascii, 'latin1'), 0x03];
}

const EVENT_ARGS = { table: 'id', 'em4100-ascii': 'tag', line: 'text' };
function eventProblem(args, params) {
  const format = formatOf(params);
  const key = EVENT_ARGS[format];
  const extra = Object.keys(args).filter((k) => !['at', 'device', 'action', key, 'present'].includes(k));
  if (extra.length) return `unknown argument ${extra.join(', ')} for the ${format} format (give ${key})`;
  if (format === 'table') {
    if (!parseFrames(params.frames).has(args.id)) return `event id ${JSON.stringify(args.id)} is not in frames (${[...parseFrames(params.frames).keys()].join(', ') || 'none configured'})`;
    return null;
  }
  if (format === 'em4100-ascii') {
    if (args.present === false) return args.tag === undefined ? null : 'give either a tag (card enters the field) or present: false (card leaves)';
    return typeof args.tag === 'string' && /^[0-9a-fA-F]{10}$/.test(args.tag) ? null : 'tag must be 10 hexadecimal digits (version byte + 4-byte card number)';
  }
  return typeof args.text === 'string' && args.text.length > 0 ? null : 'text must be a non-empty string';
}

export const uartEvent = {
  type: 'uart-event', ...chipsByParam('model', MODELS), needs: ['uart'], pins: ['rx'], optionalPins: ['tx'], actions: ['event'],
  params: {
    model: oneOf(Object.keys(MODELS), 'generic'),
    format: oneOf(['model', ...EVENT_FORMATS], 'model'),
    baud: orModel(int(1200, 921_600), 'baud; default: the model factory baud'),
    frames: text(FRAMES_PATTERN, '', 'event table: "1=AA 55 01 55 AA; 2=AA 55 02 55 AA"'),
    suffix: orModel(text('^([0-9a-fA-F]{2})*$'), 'line terminator as hex bytes ("" = none); required for the line format'),
    repeatMs: int(0, 60_000, 0),
  },
  checkParams(params) {
    if (params.baud === null && MODELS[params.model].baud === null) return `model ${params.model}: the vendor documents give no factory baud; give baud (the rate configured on the module)`;
    if (formatOf(params) === 'line' && params.suffix === null) return 'the line format needs suffix: the terminator the module is configured to send (hex, "" = none)';
    if (formatOf(params) === 'table' && parseFrames(params.frames).size === 0) {
      return `model ${params.model} sends frames configured on the vendor platform: give frames ("id=hex; id=hex") from the project's configuration`;
    }
    return null;
  },
  validate: { event: eventProblem },
  observations: observe({ string: 'model format last', number: 'baud events sent received unmodeled', boolean: 'present' }, { baud: 'baud', sent: 'bytes', received: 'bytes' }),
  create(io) {
    const format = formatOf(io.params);
    const baud = io.params.baud ?? MODELS[io.params.model].baud;
    const frames = parseFrames(io.params.frames);
    const suffix = [...Buffer.from(io.params.suffix ?? '', 'hex')];
    const fromMcu = byteLog();
    let events = 0; let sent = 0; let unmodeled = 0; let last = null; let present = false; let repeat = null; let burst = false;
    const wire = io.uart(baud, (byte) => {
      fromMcu.push(byte); io.mark();
      /* 一段连续字节计一次（字节间隔超过 2 个字节时长算新的一段） */
      if (!burst) { unmodeled++; io.emit('unmodeled', { reason: 'bytes from the MCU: the module response is not modeled' }); }
      burst = true;
      io.after((2 * 10 * 1e6) / baud, () => { burst = false; });
    });
    const emit = (bytes, what) => {
      sent += bytes.length; events++; last = what; io.mark();
      wire(bytes);
      io.emit('event', { event: what, hex: Buffer.from(bytes).toString('hex'), bytes: bytes.length });
    };
    const stopRepeat = () => { repeat?.(); repeat = null; };
    const cardFrame = (tag) => {
      emit(em4100Frame(tag), tag.toUpperCase());
      if (io.params.repeatMs > 0) repeat = io.after(io.params.repeatMs * 1000, () => { if (present === tag) cardFrame(tag); });
    };
    return {
      state: () => ({ model: io.params.model, format, baud, events, sent, received: fromMcu.count, last, present: Boolean(present), unmodeled }),
      power: (on) => { stopRepeat(); present = false; burst = false; if (!on) fromMcu.dropPartial(); },
      actions: {
        event(args) {
          if (format === 'table') { emit(frames.get(args.id), String(args.id)); return; }
          if (format === 'line') { emit([...Buffer.from(args.text, 'utf8'), ...suffix], args.text); return; }
          stopRepeat();
          if (args.present === false) { present = false; io.mark(); return; }
          present = args.tag.toLowerCase();
          cardFrame(present);
        },
      },
    };
  },
};
