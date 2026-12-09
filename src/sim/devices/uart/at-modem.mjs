/**
 * [INPUT]: 依赖 ../reply 的 replyPort；../define 的 chipsByParam、int、noArgs、oneOf、orModel、text、inputs、observe、observeInputs、publishes；./at 的 atCommandLine、splitArgs。
 * [OUTPUT]: 对外提供 atModem（AT 指令蜂窝模组：SIM800 系列、SIM868、A7670C、SIM7600CE、Air724UG、Air780E）设备定义与 MODEM_MODELS。
 * [POS]: sim/devices/uart 的 AT 调制解调器：命令行引擎在 ./at（V.250），本文件只写 3GPP TS 27.007 / 27.005 的公共子集、型号差异表与场景（SIM、注册、信号、来短信、来电）。
 *        公共子集（Arduino 库实际发的）：AT、ATE、ATV、ATI、+CGMI/+CGMM/+CGMR/+GMR、+CMEE、+CPIN、+CSQ、+CREG/+CGREG/+CEREG（各型号手册列出的那几条）、+COPS?、+CFUN、
 *        +CMGF、+CSCS、+CNMI、+CSDH、+CMGS（文本模式：'> ' 提示、Ctrl-Z 发送、ESC 取消）、+CMGR、+CMGL、+CMGD、+CMTI、+CMT、+CLIP、ATD…;、ATA、ATH、RING。
 *        依据：SIM800 Series AT Command Manual V1.09（2015-08-03）、A76XX Series AT Command Manual V1.09、SIM7500_SIM7600 Series AT Command Manual V1.12、
 *        合宙 Cat.1 AT 命令手册 V1.1.3（Air724UG）、合宙 Air780E 在线 AT 文档；格式与取舍逐条如下：
 *        - V0/V1、E0/E1、结果码数字（OK 0、CONNECT 1、RING 2、NO CARRIER 3、ERROR 4、NO DIALTONE 6、BUSY 7、NO ANSWER 8）按 V.250 与 SIM800 手册 §2.2.25（在 ./at）。
 *        - 错误：+CMEE 0 → ERROR，1 → +CME ERROR: <n>，2 → 文字（27.007 §9.2）；短信错误用 +CMS ERROR（27.005 §3.2.5）。手册没写出厂 CMEE 的型号（SIM800）
 *          在固件设置 +CMEE 之前出错时不知道真片的格式：不应答，计 unmodeled。
 *        - +CPIN?：READY / SIM PIN / SIM PUK；没插卡回 +CME ERROR: 10。+CPIN=<pin> 与参数 pin 相同则解锁，否则 +CME ERROR: 16。
 *        - 注册：+CREG/+CGREG/+CEREG <n>,<stat>（0 未注册、1 本地、2 搜索、3 拒绝、4 未知、5 漫游），n = 1 时注册状态变化发 +CREG: <stat>；n = 2 的位置码不建模（照 n = 1 回）。
 *          SIM 未就绪或 +CFUN=0/4 时 stat 为 0。+CSQ: <rssi>,99（误码率未知）；未注册时 rssi 照场景给出。
 *        - 短信文本模式（27.005 §3.5.1 / SIM800 §4.2.5）：+CMGS="<da>" → CRLF + "> "，正文直到 Ctrl-Z 发送、ESC 取消（回 OK）；发送在 submitMs 之后回 +CMGS: <mr> 与 OK；
 *          未注册回 +CMS ERROR: 331。PDU 模式（+CMGF=0，出厂值按 27.005“缺省 0”）的 +CMGS/+CMGR 不解码 PDU：不应答，计 unmodeled。
 *        - 来短信（动作 sms）按 +CNMI=<mode>,<mt>,<bm>,<ds>,<bfr>（27.005 §3.4.1、SIM800 手册 §4.2.8）：场景的短信不带消息类别，按表 3.4.1-2/3.4.1-3
 *          mt = 0 存进 SIM 存储不报、1 存储并发 +CMTI: "SM",<index>、2 不存储直接发 +CMT（文本模式 +CMT: <oa>,<alpha>,<scts>[,<tooa>,<fo>,<pid>,<dcs>,<sca>,<tosca>,<length>] CRLF <data>，
 *          方括号内各栏按 +CSDH，SIM800 手册 §4.2.14）、3 只直送 class 3，所以同 1。存储有 slots 个位置，满了回 rejected 事件（直送不占位置）。
 *          <mode> 0 时这两条 URC 留在 TA 缓冲，再设成 1–3 时 <bfr> 0 在 OK 之后送出、1 清掉；1–3 直接送（模型没有在线数据模式，TA-TE 链路从不占用）。
 *          <mode> 取值与组合限制是型号数据（A76XX/SIM7600 手册只有 0–2，且 mt = 2 须 mode 1/2、mt = 3 或 ds = 1 须 mode 1，“否则返回错误”但没说哪个：计 unmodeled）。
 *          PDU 模式（+CMGF=0）的 +CMT 不编码 PDU：计 unmodeled。SIM800 手册没写出厂 +CNMI：参数 cnmi 不给且固件没设过时，来短信只存不报，计 unmodeled。
 *          +CMGR / +CMGL / +CMT 的头与正文按 27.005 §3.1：<oa> 与 <data> 换成 +CSCS 的 TE 字符集（GSM 7 bit 字母表外的正文是 UCS2，<data> 为十六进制），
 *          <alpha>（电话簿名字）不建模、空栏写法是型号数据（SIM800/A76XX/SIM7600 手册例子为 ""，Air724UG 为空）；出厂 +CSDH 各型号手册例子都是 0。
 *          +CSDH=1 的 <sca> 是参数 smsc（不给时这些头计 unmodeled），<fo> 4、<pid> 0、<length> 为字符数（字符数与八位组数不同的正文计 unmodeled）。
 *          读后 REC UNREAD → REC READ。<scts> = 参数 networkTime 加仿真时间（时区 +00）。读空位置不知道真片怎样回：不应答，计 unmodeled。
 *        - 来电（动作 call）：RING，+CLIP 打开时随后 +CLIP: "<number>",<type>（+ 开头 145，否则 129），每 ringMs 重复直到 ATA（接通）、ATH（挂断）或动作 hangup（对方挂断：NO CARRIER）。
 *          ATD<number>; 语音呼叫按 SIM800 手册 COLP=0 出厂行为立即回 OK（呼叫进行中，对方状态由动作 hangup 结束：NO CARRIER）；不带 ';' 的数据呼叫不建模。
 *          SIM800 没写出厂 +CLIP：参数 clip 不给且固件没设过时，来电只发 RING，计 unmodeled。
 *        - 厂家专有命令只收手册明写了设置语义的（SIM800 +CLTS；A7670/SIM7600 +CTZR、+CTZU）：记下设置回 OK，网络时间 URC（*PSUTTZ、+CTZV）不建模。
 *          数据/HTTP/TCP/MQTT/GNSS（+CGATT、+CIPxxx、+HTTPxxx、+CMQTTxxx、+CGNSxxx…）与其余命令表外命令：不应答、计 unmodeled 并发 unmodeled 事件（HOST_CONTRACT §9.1），本行剩下的命令不执行。
 *        - 应答时刻：手册只给“Max Response Time”，没有最小时延。命令行的应答（信息文本、结果码、提示符）在终止序列结束、端口安静一个字符时间后开始（../reply.mjs：
 *          V.250 §5.6.1 主机会在 S3 后追加 LF，半双工的 SoftwareSerial 主机收完回显才发它）；回显随收随发，URC 在发生的时刻发（命令行应答还没发出时排在它后面）。
 *        - 上电：readyMs（各型号硬件设计手册的串口可用时间）之前收到的字节丢掉。自动波特率（SIM800/SIM868/Air724UG 出厂 AT+IPR=0）：模组跟随主机的“AT”，
 *          世界层不比对双方波特率，所以电路必须给 baud（固件 begin() 的值）；固定波特率型号缺省取手册值。上电 URC（RDY、+CPIN: READY、Call Ready、SMS Ready、*ATREADY…）
 *          自动波特率下手册明写不发，A7670/SIM7600 的 AT 手册没列：都不发。
 *        - 身份字符串取手册例子里本型号的值；手册例子是别的型号（A76XX 手册的 CGMM 例子是 A7600E）或没有例子时为 null，这条命令不应答、计 unmodeled，电路可用参数给出。
 *        set 改场景：sim、registration、rssi、operator；动作 sms {from, text}、call {from}、hangup。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { chipsByParam, int, noArgs, oneOf, orModel, text, inputs, observe, observeInputs, publishes } from '../define.mjs';
import { replyPort } from '../reply.mjs';
import { SILENT, atCommandLine, splitArgs } from './at.mjs';

/* 型号差异是数据：出厂波特率（null = 自动波特率）、串口可用时间、身份字符串、注册查询命令、专有设置命令、出厂设置（null = 手册没写） */
export const MODEM_MODELS = {
  sim800: {
    chips: ['SIM800', 'SIM800C', 'SIM800L', 'SIM800H'], baud: null, readyMs: 3000,
    id: { ati: 'SIM800 R11.08', cgmi: null, cgmm: null, cgmr: null, format: 'plain', gmrPrefix: 'Revision: ' },
    registers: ['+CREG', '+CGREG'], vendor: ['+CLTS'], defaults: { cmee: null, cnmi: null, clip: null, csdh: 0 },
    sms: { alpha: '""', cnmiModes: [0, 1, 2, 3], cnmiNeedsMode: null },
    source: 'SIM800 Series AT Command Manual V1.09（IPR 出厂 0 自动波特率 §2.2.41、ATI 例子 §2.2.9、COLP=0 时 ATD 立即 OK §2.2.3、+CLTS §6.2.12、+CNMI <mode> 0–3 §4.2.8、'
      + '§20.7 短信演示没设 +CSDH 时 +CMGR 头里没有 <tooa>…<length>、空 <alpha> 写作 ""）；SIM800C Hardware Design V1.05 Fig.13 串口 >3 s 可用',
  },
  sim868: {
    chips: ['SIM868'], baud: null, readyMs: 3000,
    id: { ati: null, cgmi: null, cgmm: null, cgmr: null, format: 'plain', gmrPrefix: 'Revision: ' },
    registers: ['+CREG', '+CGREG'], vendor: ['+CLTS'], defaults: { cmee: null, cnmi: null, clip: null, csdh: 0 },
    sms: { alpha: '""', cnmiModes: [0, 1, 2, 3], cnmiNeedsMode: null },
    source: 'SIM868 Series Hardware Design V1.06：出厂自动波特率、自动波特率下不报 RDY/+CFUN/+CPIN；没有单独的 SIM868 AT 手册，GSM 部分的命令按 SIM800 Series AT Command Manual V1.09',
  },
  a7670: {
    chips: ['A7670C'], baud: 115200, readyMs: 8000,
    id: { ati: null, cgmi: 'SIMCOM INCORPORATED', cgmm: null, cgmr: null, format: 'plain', gmrPrefix: null },
    registers: ['+CREG', '+CGREG', '+CEREG'], vendor: ['+CTZR', '+CTZU'], defaults: { cmee: 2, cnmi: null, clip: null, csdh: 0 },
    sms: { alpha: '""', cnmiModes: [0, 1, 2], cnmiNeedsMode: { mt: { 2: [1, 2], 3: [1] }, ds: { 1: [1] } } },
    source: 'A76XX Series AT Command Manual V1.09（115200 8N1 §1.5.1、CGMI 例子 §2.2.16、AT&V 显示 +CMEE: 2 与 +CSDH: 0 §2.2.9、+CTZR §4.2.13、+CTZU §4.2.12、'
      + '+CNMI <mode> 0–2 且“<mt>=3 或 <ds>=1 须 <mode>=1、<mt>=2 须 <mode>=1 或 2，否则返回错误”§9.2.9、+CMT 例子空 <alpha> 写作 "" §9.2.8）；A7672X/A7670X Hardware Design V1.03 表 10 Ton(uart) 8 s',
  },
  sim7600: {
    chips: ['SIM7600CE', 'SIM7600CE-T'], baud: 115200, readyMs: 12000,
    id: { ati: null, cgmi: 'SIMCOM INCORPORATED', cgmm: null, cgmr: null, format: 'plain', gmrPrefix: null },
    registers: ['+CREG', '+CGREG', '+CEREG'], vendor: ['+CTZR', '+CTZU'], defaults: { cmee: null, cnmi: null, clip: null, csdh: 0 },
    sms: { alpha: '""', cnmiModes: [0, 1, 2], cnmiNeedsMode: { mt: { 2: [1, 2], 3: [1] }, ds: { 1: [1] } } },
    source: 'SIM7500_SIM7600 Series AT Command Manual V1.12（115200、ATI 例子为 SIM7600C 而非 CE，不采用；+CSDH 例子未设置时读出 0 §7.7、+CMT 例子空 <alpha> 写作 "" §7.8、'
      + '+CNMI <mode> 0–2 与同 A76XX 的 <mt>/<ds> 组合限制 §7.9）；SIM7600 Series Hardware Design V1.02 表 8 Ton(uart) 典型 12 s',
  },
  air724ug: {
    chips: ['Air724UG'], baud: null, readyMs: 3000,
    id: { ati: 'AirM2M_Air724UG_V401874_LTE_AT', cgmi: 'AirM2M', cgmm: 'Air724UG', cgmr: 'AirM2M_Air724UG_V401874_LTE_AT', format: 'prefixed', gmrPrefix: null },
    registers: ['+CREG', '+CGREG', '+CEREG'], vendor: [], defaults: { cmee: null, cnmi: null, clip: null, csdh: 0 },
    sms: { alpha: '', cnmiModes: [0, 1, 2, 3], cnmiNeedsMode: null },
    source: '合宙 Cat.1（展锐 8910）AT 命令手册 V1.1.3：出厂 AT+IPR=0 自动波特率 §4.8、ATI/CGMI/CGMM/CGMR 例子 §2.7（+CGMI: "AirM2M" 带前缀与引号）；'
      + '+CSDH 例子未设置时读出 0、+CMT/+CMGR 例子空 <alpha> 不带引号（"<oa>",,"<scts>"）§7.7（§7.15 +CMGL 同此，只有 §7.14 一个 CSCS 例子省掉了这一栏）、+CNMI <mode> 0–3 §7.8；串口可用时间按硬件设计手册 2–3 s 取上限',
  },
};

const STAT = { none: 0, home: 1, searching: 2, denied: 3, unknown: 4, roaming: 5 };
const REGISTERED = new Set(['home', 'roaming']);
const CME = { 3: 'operation not allowed', 4: 'operation not supported', 10: 'SIM not inserted', 11: 'SIM PIN required', 12: 'SIM PUK required', 16: 'incorrect password', 30: 'no network service', 100: 'unknown' };
const CMS = { 302: 'operation not allowed', 310: 'SIM not inserted', 321: 'invalid memory index', 322: 'memory full', 331: 'no network service' };
const CTRL_Z = 0x1a; const ESC = 0x1b;

/* 3GPP TS 23.038 §6.2.1 GSM 7 bit 缺省字母表（下标 = 码值；0x1B 是扩展表转义，不当字符用）与 §6.2.1.1 扩展表（转义后的码值） */
const GSM7 = '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ\x1bÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM7_EXT = { '\f': 0x0a, '^': 0x14, '{': 0x28, '}': 0x29, '\\': 0x2f, '[': 0x3c, '~': 0x3d, ']': 0x3e, '|': 0x40, '€': 0x65 };
const GSM7_ASCII = new Int16Array(128).fill(-1);
const GSM7_NON_ASCII = new Map();
for (let i = 0; i < GSM7.length; i++) {
  if (i === 0x1b) continue;
  const code = GSM7.charCodeAt(i);
  if (code < 128) GSM7_ASCII[code] = i;
  else GSM7_NON_ASCII.set(code, i);
}
const GSM7_EXT_CODE = new Map();
for (const [k, v] of Object.entries(GSM7_EXT)) GSM7_EXT_CODE.set(k.charCodeAt(0), v);
const HEX2 = Array.from({ length: 256 }, (_, i) => i.toString(16).toUpperCase().padStart(2, '0'));
const CRLF_RE = /\r\n?/g;

/** 文本 → GSM 7 bit 码值（扩展字符是 0x1B + 码值两个）；有字母表外的字符时 null（这条短信按 23.038 §4 只能用 UCS2，<dcs> 8） */
export function gsm7(textBody) {
  const n = textBody.length;
  const out = [];
  for (let idx = 0; idx < n; idx++) {
    const ch = textBody.charCodeAt(idx);
    const hit = ch < 128 ? GSM7_ASCII[ch] : GSM7_NON_ASCII.get(ch);
    if (hit !== undefined && hit >= 0) out.push(hit);
    else {
      const ext = GSM7_EXT_CODE.get(ch);
      if (ext !== undefined) out.push(0x1b, ext);
      else return null;
    }
  }
  return out;
}
/* UCS2 每个 16 位码元四位十六进制（27.007 §5.5 +CSCS "UCS2"） */
function ucs2Hex(s) {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const u = s.charCodeAt(i);
    out += HEX2[(u >>> 8) & 0xff] + HEX2[u & 0xff];
  }
  return out;
}
/**
 * GSM 7 bit 字母表里的字符串（号码、正文）换成 TE 字符集（27.005 §3.1 <oa>/<data>，27.007 §5.5 +CSCS）：HEX 每个 7 bit 码两位十六进制、UCS2 每个字符四位十六进制、
 * GSM 原样输出码值字节、IRA（T.50 即 ASCII）/ 8859-1 / PCCP936 输出该字符集里同一个字符。目标字符集里没有这个字符时 Annex A 的替代不建模，返回 null。
 */
function toTe(s, cscs, precomputed = undefined) {
  const codes = precomputed !== undefined ? precomputed : gsm7(s);
  if (codes === null) return null;
  if (cscs === 'HEX') {
    let out = '';
    for (let i = 0; i < codes.length; i++) out += HEX2[codes[i]];
    return out;
  }
  if (cscs === 'UCS2') return ucs2Hex(s);
  if (cscs === 'GSM') return String.fromCharCode(...codes);
  const max = cscs === '8859-1' ? 0xff : 0x7f;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > max) return null;
  return s;
}

const SCENE = {
  sim: oneOf(['ready', 'pin', 'puk', 'absent'], 'ready'),
  registration: oneOf(Object.keys(STAT), 'home'),
  rssi: { ...int(0, 99, 20), check: (v) => Number.isInteger(v) && ((v >= 0 && v <= 31) || v === 99), hint: 'CSQ rssi 0..31, or 99 = not known' },
  operator: text('^[^"]{0,32}$', 'CHINA MOBILE', 'operator long name (+COPS)'),
};
const SCENE_INPUTS = inputs(SCENE, {
  sim: [null, 'SIM card: ready, PIN-locked (pin), PUK-locked (puk) or not inserted (absent).'],
  registration: [null, 'Network registration (+CREG/+CGREG/+CEREG <stat>): none, home, searching, denied, unknown, roaming.'],
  rssi: [null, 'Signal quality +CSQ <rssi>: 0..31 (-113..-51 dBm in 2 dB steps) or 99 not known.'],
  operator: [null, 'Operator name reported by +COPS? while registered.'],
});

/* modem 事件带的输出：网络状态、发出的短信数与最后一条、通话状态，宿主据此公布可断言的输出 */
const OUTPUTS = publishes('modem', {
  registered: ['boolean', 'The module reports itself registered (home or roaming) to the firmware.'],
  smsSent: ['number', 'Text messages the firmware sent (+CMGS completed).'],
  lastSms: ['object', 'Last sent message: {to, text}; null before the first.'],
  call: ['string', 'Call state: idle, ringing (incoming), dialing/active (outgoing or answered).'],
});

const smsArgs = (args) => (typeof args.from !== 'string' || !/^\+?[0-9*#]{1,20}$/.test(args.from) ? 'from must be a phone number (digits, optional leading +)'
  : typeof args.text !== 'string' ? 'text must be a string' : null);

export const atModem = {
  type: 'at-modem', ...chipsByParam('model', MODEM_MODELS), needs: ['uart'], pins: ['tx', 'rx'], actions: ['set', 'sms', 'call', 'hangup'],
  params: {
    model: oneOf(Object.keys(MODEM_MODELS), 'sim800'),
    baud: orModel(int(1200, 921_600), 'baud; default: the model factory baud. Auto-bauding models (SIM800, SIM868, Air724UG) need the firmware begin() rate'),
    readyMs: orModel(int(0, 60_000), 'ms after power-up before the UART takes commands; default: the model hardware design value'),
    ...SCENE,
    pin: text('^[0-9]{4,8}$', '1234', 'SIM PIN for +CPIN='),
    slots: int(1, 255, 20),
    networkTime: text('^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z$', '2026-01-01T00:00:00Z', 'network time at simulation start (SMS service centre time stamps)'),
    submitMs: int(0, 60_000, 1000),
    ringMs: int(100, 60_000, 5000),
    cnmi: orModel(text('^[0-3],[0-3]$'), '"<mode>,<mt>" before the firmware sets +CNMI; default: the model factory value (unknown for SIM800)'),
    smsc: orModel(text('^\\+?[0-9]{1,20}$'), 'service centre address (<sca>) of incoming messages, shown in +CMT/+CMGR headers after +CSDH=1; default: unknown (those headers count unmodeled)'),
    clip: orModel(int(0, 1), '+CLIP before the firmware sets it; default: the model factory value'),
    cmee: orModel(int(0, 2), '+CMEE before the firmware sets it; default: the model factory value'),
    manufacturer: orModel(text('^[^\\r\\n]{1,64}$'), '+CGMI text; default: the model manual example'),
    modelName: orModel(text('^[^\\r\\n]{1,64}$'), '+CGMM text; default: the model manual example'),
    revision: orModel(text('^[^\\r\\n]{1,64}$'), '+CGMR text; default: the model manual example'),
  },
  checkParams(params) {
    const chip = MODEM_MODELS[params.model];
    if (params.baud === null && chip.baud === null) {
      return `model ${params.model} auto-bauds (factory AT+IPR=0): give baud, the rate the firmware opens the port with`;
    }
    if (params.cnmi !== null) {
      const [mode, mt] = params.cnmi.split(',').map(Number);
      const needs = chip.sms.cnmiNeedsMode?.mt[mt];
      if (!chip.sms.cnmiModes.includes(mode) || (needs && !needs.includes(mode))) return `model ${params.model} does not take +CNMI ${params.cnmi}`;
    }
    return null;
  },
  setParams: SCENE_INPUTS,
  validate: { sms: smsArgs, hangup: noArgs, call: (args) => (typeof args.from !== 'string' || !/^\+?[0-9*#]{1,20}$/.test(args.from) ? 'from must be a phone number' : null) },
  observations: [
    ...observeInputs(SCENE_INPUTS),
    ...observe({ string: 'model', number: 'baud commands unmodeled', boolean: 'ready', array: 'sent inbox buffered dialed', object: 'settings' }),
    ...OUTPUTS,
  ],
  create(io) {
    const chip = MODEM_MODELS[io.params.model];
    const baud = io.params.baud ?? chip.baud;
    const scene = { sim: io.params.sim, registration: io.params.registration, rssi: io.params.rssi, operator: io.params.operator };
    const id = {
      ati: chip.id.ati, cgmi: io.params.manufacturer ?? chip.id.cgmi, cgmm: io.params.modelName ?? chip.id.cgmm, cgmr: io.params.revision ?? chip.id.cgmr,
    };
    const cnmi0 = io.params.cnmi ?? chip.defaults.cnmi;
    const fresh = () => ({
      cmee: io.params.cmee ?? chip.defaults.cmee, cmgf: 0, cscs: 'IRA', clip: io.params.clip ?? chip.defaults.clip, csdh: chip.defaults.csdh,
      cnmi: cnmi0 === null ? null : [...cnmi0.split(',').map(Number), 0, 0, 0], cfun: 1, reg: Object.fromEntries(chip.registers.map((r) => [r, 0])), vendor: {},
    });
    let settings = fresh();
    let ready = false; let simUnlocked = scene.sim === 'ready';
    let commands = 0; let unmodeled = 0; let mr = 0;
    const sent = []; const dialed = []; const inbox = new Map();
    /* +CNMI <mode> 0：本命令定义的 URC（+CMTI、+CMT）留在 TA 的缓冲里，换到 <mode> 1–3 时按 <bfr> 送出或清掉（27.005 §3.4.1）；手册没给容量，不丢 */
    let taBuffer = [];
    let call = { state: 'idle', number: null }; let ringTimer = null;
    const timers = new Set();
    const later = (us, fn) => {
      const cancel = () => { stop(); timers.delete(cancel); };
      const stop = io.after(Math.max(0, us), () => { timers.delete(cancel); fn(); });
      timers.add(cancel);
      return cancel;
    };
    const gap = (reason, extra = {}) => { unmodeled++; io.emit('unmodeled', { reason, ...extra }); io.mark(); };

    const wire = replyPort(io, baud, (byte) => { if (ready) line.receive(byte); }, (us, fn) => later(us, fn));
    const OK = { result: 'OK' };
    const done = (info) => ({ info, result: 'OK' });
    /* +CME / +CMS 错误按当前 CMEE；CMEE 未知（手册没写出厂值、固件也没设）时不知道真片的格式 */
    const failWith = (prefix, table, n) => {
      if (settings.cmee === null) { gap('error format unknown: the factory +CMEE is not in the manual and the firmware has not set it', { error: `${prefix} ${n}` }); return SILENT; }
      if (settings.cmee === 0) return { result: 'ERROR' };
      return { result: { text: `${prefix} ERROR: ${settings.cmee === 2 ? table[n] : n}` } };
    };
    const cme = (n) => failWith('+CME', CME, n);
    const cms = (n) => failWith('+CMS', CMS, n);

    const simReady = () => scene.sim !== 'absent' && (scene.sim === 'ready' || simUnlocked);
    const stat = () => (settings.cfun === 1 && simReady() ? STAT[scene.registration] : 0);
    const registered = () => settings.cfun === 1 && simReady() && REGISTERED.has(scene.registration);
    let lastStat = null;
    const regChanged = () => {
      const now = stat();
      if (now === lastStat) return;
      lastStat = now;
      for (const r of chip.registers) if (settings.reg[r] >= 1) line.urc(`${r}: ${now}`);
      io.mark();
    };
    const pad = (n) => (n < 10 ? `0${n}` : `${n}`);
    const networkTimeBaseMs = Date.parse(io.params.networkTime);
    const scts = () => {
      const t = new Date(networkTimeBaseMs + io.nowUs() / 1000);
      return `${pad(t.getUTCFullYear() % 100)}/${pad(t.getUTCMonth() + 1)}/${pad(t.getUTCDate())},${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}:${pad(t.getUTCSeconds())}+00`;
    };
    const idText = (key, prefix) => (chip.id.format === 'prefixed' ? `${prefix}: "${id[key]}"` : `${chip.id.gmrPrefix && key === 'cgmr' ? chip.id.gmrPrefix : ''}${id[key]}`);
    const identity = (key, prefix) => () => (id[key] === null ? undefined : done([idText(key, prefix)]));

    /*
     * 收到的短信（SMS-DELIVER）在文本模式下的头与正文：27.005 §3.4.1 +CMT、§3.4.3 +CMGR、§3.4.2 +CMGL，各栏定义 §3.1。
     * <dcs>：正文都在 GSM 7 bit 字母表里为 0，否则 8（UCS2，23.038 §4）；<data>：<dcs> 0 换成 TE 字符集，<dcs> 8 每个八位组两位十六进制。<oa>/<sca> 换成 TE 字符集，<scts> 不换。
     * <alpha>（电话簿里的名字）不建模，空栏的写法是型号数据。+CSDH=1 另加 <tooa>（+ 开头 145，否则 129）、<fo> 4（23.040 §9.2.2.1 SMS-DELIVER，TP-MMS = 1 没有更多短信，
     * 无状态报告、无用户数据头、无应答路径）、<pid> 0（§9.2.3.9 普通短信）、<dcs>、<sca>/<tosca>（参数 smsc，没给不知道）、<length>（正文的字符数；
     * 正文有扩展表字符或 <dcs> 8 时字符数与八位组数不同，27.005 没说按哪个数，不建模）。给不出真片的字节时计 unmodeled，返回 null。
     */
    const deliverText = (m, command) => {
      const no = (reason) => { gap(reason, { command, from: m.from }); return null; };
      const codes = gsm7(m.text); const dcs = codes === null ? 8 : 0;
      const data = dcs === 0 ? toTe(m.text, settings.cscs, codes) : ucs2Hex(m.text);
      const oa = toTe(m.from, settings.cscs);
      if (data === null || oa === null) return no(`text-mode conversion of the message to the TE character set ${settings.cscs} is not modeled`);
      const head = `"${oa}",${chip.sms.alpha},"${m.scts}"`;
      if (settings.csdh === 0) return { head, detail: '', listDetail: '', data };
      const tooa = m.from.startsWith('+') ? 145 : 129;
      if (dcs !== 0 || codes.length !== m.text.length) return no('+CSDH=1 <length> of a UCS2 or extension-table message is not modeled (characters or octets)');
      if (io.params.smsc === null) return no('+CSDH=1 needs the service centre address: give parameter smsc');
      const sca = toTe(io.params.smsc, settings.cscs);
      if (sca === null) return no(`the service centre address in the TE character set ${settings.cscs} is not modeled`);
      const tosca = io.params.smsc.startsWith('+') ? 145 : 129;
      return { head, detail: `,${tooa},4,0,${dcs},"${sca}",${tosca},${m.text.length}`, listDetail: `,${tooa},${m.text.length}`, data };
    };
    /* +CNMI 定义的 URC：<mode> 0 进 TA 缓冲；1–3 在 TA-TE 链路没被占用时直接送（模型没有在线数据模式，链路从不占用） */
    const indicate = (urc) => {
      if (settings.cnmi[0] === 0) { taBuffer.push(urc); io.mark(); return; }
      line.urc(urc);
    };

    /* 文本模式短信正文：回显（E1），Ctrl-Z 发送，ESC 取消 */
    const smsBody = (to) => {
      const body = [];
      return (byte) => {
        if (line.settings.echo) wire([byte]);
        if (byte === ESC) { line.final('OK'); io.emit('sms-cancelled', { to }); return false; }
        if (byte !== CTRL_Z) { if (byte === 0x08) body.pop(); else body.push(byte); return true; }
        const textBody = Buffer.from(body).toString('latin1').replace(CRLF_RE, '\n');
        later(io.params.submitMs * 1000, () => {
          if (!registered()) { const r = cms(331); if (r === SILENT) line.idle(); else line.final(r.result); return; }
          mr = (mr + 1) % 256;
          sent.push({ to, text: textBody, charset: settings.cscs, mr }); io.mark();
          io.emit('sms', { to, text: textBody, charset: settings.cscs, mr });
          line.urc(`+CMGS: ${mr}`); line.final('OK');
        });
        return false;
      };
    };
    const startRinging = (number) => {
      const ring = () => {
        if (call.state !== 'ringing') return;
        line.urc('RING');
        if (settings.clip === 1) line.urc(`+CLIP: "${number}",${number.startsWith('+') ? 145 : 129},"",0,"",0`);
        else if (settings.clip === null) gap('caller ID presentation unknown: the factory +CLIP is not in the manual and the firmware has not set it');
        ringTimer = later(io.params.ringMs * 1000, ring);
      };
      ring();
    };
    const endCall = (urc) => {
      ringTimer?.(); ringTimer = null;
      const was = call; call = { state: 'idle', number: null }; io.mark();
      if (urc) line.urc(urc);
      io.emit('call', { state: 'idle', number: was.number });
    };

    const regCommand = (name) => (cmd) => {
      if (cmd.op === '?') return done([`${name}: ${settings.reg[name]},${stat()}`]);
      if (cmd.op === '=?') return done([`${name}: (0-2)`]);
      if (cmd.op === '=') {
        const n = Number(cmd.args || 0);
        if (![0, 1, 2].includes(n)) return { result: 'ERROR' };
        settings.reg[name] = n; io.mark();
        return OK;
      }
      return undefined;
    };
    const storeOrder = () => [...inbox.keys()].sort((a, b) => a - b);
    const listed = (filter) => storeOrder().filter((i) => filter === 'ALL' || inbox.get(i).stat === filter);

    const commandsTable = {
      E: (cmd) => { const v = Number(cmd.args || 0); if (v > 1) return { result: 'ERROR' }; line.settings.echo = v === 1; return OK; },
      V: (cmd) => { const v = Number(cmd.args || 0); if (v > 1) return { result: 'ERROR' }; line.settings.verbose = v === 1; return OK; },
      I: () => (chip.id.ati === null ? undefined : done([chip.id.ati])),
      '+CGMI': identity('cgmi', '+CGMI'),
      '+CGMM': identity('cgmm', '+CGMM'),
      '+CGMR': identity('cgmr', '+CGMR'),
      '+GMR': chip.id.gmrPrefix ? identity('cgmr', '+GMR') : () => undefined,
      '+CMEE': (cmd) => {
        if (cmd.op === '?') return settings.cmee === null ? undefined : done([`+CMEE: ${settings.cmee}`]);
        if (cmd.op !== '=') return undefined;
        const v = Number(cmd.args || 0); if (![0, 1, 2].includes(v)) return { result: 'ERROR' };
        settings.cmee = v; return OK;
      },
      '+CPIN': (cmd) => {
        if (cmd.op === '?') {
          if (scene.sim === 'absent') return cme(10);
          return done([`+CPIN: ${simReady() ? 'READY' : scene.sim === 'pin' ? 'SIM PIN' : 'SIM PUK'}`]);
        }
        if (cmd.op !== '=') return undefined;
        if (scene.sim === 'absent') return cme(10);
        if (scene.sim !== 'pin' || simReady()) return cme(3);
        if (splitArgs(cmd.args)[0] !== io.params.pin) return cme(16);
        simUnlocked = true; io.emit('sim', { unlocked: true }); regChanged();
        return OK;
      },
      '+CSQ': (cmd) => (cmd.op === '' ? done([`+CSQ: ${scene.rssi},99`]) : cmd.op === '=?' ? done(['+CSQ: (0-31,99),(0-7,99)']) : undefined),
      '+COPS': (cmd) => (cmd.op === '?' ? done([registered() ? `+COPS: 0,0,"${scene.operator}"` : '+COPS: 0']) : undefined),
      '+CFUN': (cmd) => {
        if (cmd.op === '?') return done([`+CFUN: ${settings.cfun}`]);
        if (cmd.op !== '=') return undefined;
        const [fun, rst] = splitArgs(cmd.args).map(Number);
        if (rst === 1 || ![0, 1, 4].includes(fun)) return undefined;
        settings.cfun = fun; regChanged();
        return OK;
      },
      '+CMGF': (cmd) => {
        if (cmd.op === '?') return done([`+CMGF: ${settings.cmgf}`]);
        if (cmd.op !== '=') return undefined;
        const v = Number(cmd.args || 0); if (v > 1) return { result: 'ERROR' };
        settings.cmgf = v; return OK;
      },
      '+CSCS': (cmd) => {
        if (cmd.op === '?') return done([`+CSCS: "${settings.cscs}"`]);
        if (cmd.op !== '=') return undefined;
        const v = splitArgs(cmd.args)[0];
        if (!['GSM', 'IRA', 'HEX', 'UCS2', 'PCCP936', '8859-1'].includes(v)) return { result: 'ERROR' };
        settings.cscs = v; return OK;
      },
      '+CNMI': (cmd) => {
        if (cmd.op === '?') return settings.cnmi === null ? undefined : done([`+CNMI: ${settings.cnmi.join(',')}`]);
        if (cmd.op !== '=') return undefined;
        /* 27.005 §3.4.1：<mode> 按型号手册、<mt> 0–3、<bm> 0–3、<ds> 0–2、<bfr> 0–1；不给的后几项取 0 */
        const [mode, mt = 0, bm = 0, ds = 0, bfr = 0] = splitArgs(cmd.args).map(Number);
        const within = (v, max) => Number.isInteger(v) && v >= 0 && v <= max;
        if (!(chip.sms.cnmiModes.includes(mode) && within(mt, 3) && within(bm, 3) && within(ds, 2) && within(bfr, 1))) return cms(302);
        const needs = chip.sms.cnmiNeedsMode;
        if (needs && ((needs.mt[mt] && !needs.mt[mt].includes(mode)) || (needs.ds[ds] && !needs.ds[ds].includes(mode)))) {
          gap('the manual says this +CNMI <mode>/<mt>/<ds> combination returns an error but not which one', { command: '+CNMI' });
          return SILENT;
        }
        settings.cnmi = [mode, mt, bm, ds, bfr]; io.mark();
        /* 进入 <mode> 1–3：<bfr> 0 在 OK 之后把缓冲的 URC 送出，1 清掉 */
        if (mode !== 0 && taBuffer.length) {
          const pending = taBuffer; taBuffer = [];
          if (bfr === 0) later(0, () => { for (const urc of pending) line.urc(urc); });
        }
        return OK;
      },
      '+CSDH': (cmd) => {
        if (cmd.op === '?') return done([`+CSDH: ${settings.csdh}`]);
        if (cmd.op !== '=') return undefined;
        const v = Number(cmd.args || 0); if (v !== 0 && v !== 1) return { result: 'ERROR' };
        settings.csdh = v; io.mark(); return OK;
      },
      '+CMGS': (cmd) => {
        if (cmd.op === '=?') return OK;
        if (cmd.op !== '=') return undefined;
        if (settings.cmgf === 0) { gap('PDU mode SMS is not decoded', { command: '+CMGS' }); return SILENT; }
        if (scene.sim === 'absent') return cms(310);
        const [to] = splitArgs(cmd.args);
        line.raw('\r\n> ');
        line.enterRaw(smsBody(to));
        return { result: null };
      },
      '+CMGR': (cmd) => {
        if (cmd.op !== '=') return undefined;
        if (settings.cmgf === 0) { gap('PDU mode SMS is not encoded', { command: '+CMGR' }); return SILENT; }
        const index = Number(splitArgs(cmd.args)[0]);
        if (!(index >= 1 && index <= io.params.slots)) return cms(321);
        const m = inbox.get(index);
        if (!m) { gap('reading an empty storage location', { command: '+CMGR', index }); return SILENT; }
        const t = deliverText(m, '+CMGR');
        if (t === null) return SILENT;
        const r = done([`+CMGR: "${m.stat}",${t.head}${t.detail}\r\n${t.data}`]);
        if (m.stat === 'REC UNREAD') { m.stat = 'REC READ'; io.mark(); }
        return r;
      },
      '+CMGL': (cmd) => {
        if (settings.cmgf === 0) { gap('PDU mode SMS is not encoded', { command: '+CMGL' }); return SILENT; }
        const filter = cmd.op === '=' ? splitArgs(cmd.args)[0] : 'REC UNREAD';
        if (!['ALL', 'REC UNREAD', 'REC READ', 'STO UNSENT', 'STO SENT'].includes(filter)) return cms(302);
        const texts = listed(filter).map((i) => [i, deliverText(inbox.get(i), '+CMGL')]);
        if (texts.some(([, t]) => t === null)) return SILENT;
        const rows = texts.map(([i, t]) => { const m = inbox.get(i); const row = `+CMGL: ${i},"${m.stat}",${t.head}${t.listDetail}\r\n${t.data}`; if (m.stat === 'REC UNREAD') m.stat = 'REC READ'; return row; });
        io.mark();
        return done(rows);
      },
      '+CMGD': (cmd) => {
        if (cmd.op !== '=') return undefined;
        const [index, flag = 0] = splitArgs(cmd.args).map(Number);
        if (!(index >= 0 && index <= io.params.slots) || !(flag >= 0 && flag <= 4)) return cms(321);
        const drop = flag === 0 ? [index] : storeOrder().filter((i) => flag === 4 || inbox.get(i).stat === 'REC READ');
        for (const i of drop) inbox.delete(i);
        io.mark();
        return OK;
      },
      '+CLIP': (cmd) => {
        if (cmd.op === '?') return settings.clip === null ? undefined : done([`+CLIP: ${settings.clip},1`]);
        if (cmd.op !== '=') return undefined;
        const v = Number(cmd.args || 0); if (v > 1) return { result: 'ERROR' };
        settings.clip = v; return OK;
      },
      D: (cmd) => {
        const dial = cmd.args.trim();
        if (!dial.endsWith(';')) { gap('data calls are not modeled', { command: 'D' }); return SILENT; }
        if (!registered()) return { result: 'NO CARRIER' };
        const number = dial.slice(0, -1);
        dialed.push(number); call = { state: 'active', number }; io.mark();
        io.emit('call', { state: 'active', number, direction: 'out' });
        return OK;
      },
      A: () => {
        if (call.state !== 'ringing') return { result: 'NO CARRIER' };
        ringTimer?.(); ringTimer = null;
        call = { ...call, state: 'active' }; io.mark();
        io.emit('call', { state: 'active', number: call.number, direction: 'in' });
        return OK;
      },
      H: () => { if (call.state !== 'idle') endCall(null); return OK; },
    };
    for (const r of chip.registers) commandsTable[r] = regCommand(r);
    for (const v of chip.vendor) {
      commandsTable[v] = (cmd) => {
        if (cmd.op === '?') return settings.vendor[v] === undefined ? undefined : done([`${v}: ${settings.vendor[v]}`]);
        if (cmd.op !== '=') return undefined;
        const value = Number(cmd.args);
        if (value !== 0 && value !== 1) return { result: 'ERROR' };
        settings.vendor[v] = value; return OK;
      };
    }

    const line = atCommandLine({
      /* 回显随收随发；命令行的应答等终止序列结束（wire.whenQuiet） */
      write: (bytes) => wire(bytes),
      echo: (bytes) => wire(bytes),
      whenQuiet: (fn) => wire.whenQuiet(fn),
      commands: Object.fromEntries(Object.entries(commandsTable).map(([name, fn]) => [name, (cmd) => { commands++; return fn(cmd); }])),
      onUnknown: (cmd) => gap('command not modeled', { command: cmd.raw }),
      onLine: (text) => io.emit('command', { line: text }),
    });

    const powerUp = () => {
      settings = fresh(); taBuffer = []; line.settings.echo = true; line.settings.verbose = true;
      ready = false; simUnlocked = scene.sim === 'ready'; lastStat = null;
      later((io.params.readyMs ?? chip.readyMs) * 1000, () => { ready = true; lastStat = stat(); io.mark(); io.emit('ready', {}); });
    };
    powerUp();

    let hasPub = false; let lastPubReg = false; let lastPubSent = -1; let lastPubCall = '';
    const state = () => ({
      model: io.params.model, baud, ready, ...scene, registered: registered(), commands, unmodeled,
      settings: { echo: line.settings.echo, verbose: line.settings.verbose, cmee: settings.cmee, cmgf: settings.cmgf, cscs: settings.cscs, cnmi: settings.cnmi, csdh: settings.csdh, clip: settings.clip, cfun: settings.cfun, reg: { ...settings.reg }, vendor: { ...settings.vendor } },
      sent: sent.map((m) => ({ ...m })), smsSent: sent.length, lastSms: sent.length ? { to: sent.at(-1).to, text: sent.at(-1).text } : null,
      inbox: storeOrder().map((i) => ({ index: i, ...inbox.get(i) })), buffered: [...taBuffer], dialed: [...dialed], call: call.state,
    });
    return {
      state,
      publish() {
        const isReg = registered();
        const smsSent = sent.length;
        const callState = call.state;
        if (hasPub && isReg === lastPubReg && smsSent === lastPubSent && callState === lastPubCall) return null;
        hasPub = true; lastPubReg = isReg; lastPubSent = smsSent; lastPubCall = callState;
        const lastSms = smsSent ? { to: sent[smsSent - 1].to, text: sent[smsSent - 1].text } : null;
        return { kind: 'modem', data: { registered: isReg, smsSent, lastSms, call: callState } };
      },
      power: (on) => {
        for (const cancel of [...timers]) cancel();
        wire.cancel();
        ringTimer = null; call = { state: 'idle', number: null }; ready = false;
        if (on) powerUp();
      },
      actions: {
        set(a) {
          for (const key of Object.keys(SCENE)) if (a[key] !== undefined) scene[key] = a[key];
          if (a.sim !== undefined) simUnlocked = a.sim === 'ready';
          io.mark();
          if (ready) regChanged();
        },
        sms({ from, text: body }) {
          if (!ready || !registered()) { io.emit('rejected', { reason: ready ? 'not registered' : 'module not ready', from }); return; }
          const message = { from, text: body, scts: scts() };
          /* 场景的短信不带消息类别：27.005 表 3.4.1-2 / 3.4.1-3 里 <mt> 2 直接用 +CMT 送 TE、不存储，<mt> 0、1、3 存进 SIM（3 只直送 class 3） */
          if (settings.cnmi !== null && settings.cnmi[1] === 2) {
            io.emit('sms-received', { index: null, from, text: body });
            if (settings.cmgf === 0) { gap('PDU mode +CMT is not encoded', { from }); return; }
            const t = deliverText(message, '+CMT');
            if (t !== null) indicate(`+CMT: ${t.head}${t.detail}\r\n${t.data}`);
            return;
          }
          let index = 1; while (inbox.has(index)) index++;
          if (index > io.params.slots) { io.emit('rejected', { reason: 'SIM storage full', from }); return; }
          inbox.set(index, { stat: 'REC UNREAD', ...message }); io.mark();
          io.emit('sms-received', { index, from, text: body });
          if (settings.cnmi === null) { gap('new-message indication unknown: the factory +CNMI is not in the manual and the firmware has not set it', { index }); return; }
          if (settings.cnmi[1] !== 0) indicate(`+CMTI: "SM",${index}`);
        },
        call({ from }) {
          if (!ready || !registered() || call.state !== 'idle') { io.emit('rejected', { reason: call.state !== 'idle' ? 'busy' : 'not registered', from }); return; }
          call = { state: 'ringing', number: from }; io.mark();
          io.emit('call', { state: 'ringing', number: from, direction: 'in' });
          startRinging(from);
        },
        hangup() { if (call.state !== 'idle') endCall('NO CARRIER'); },
      },
    };
  },
};
