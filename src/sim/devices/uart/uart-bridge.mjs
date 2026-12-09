/**
 * [INPUT]: 依赖 core/errors 的 fail、EXIT；../define 的 chipsByParam、int、noArgs、oneOf、orModel、text、observe、publishes；
 *          ../input/uart-peer 的 byteLog、peerBytes、serialEvent；../reply 的 replyPort。
 * [OUTPUT]: 对外提供 uartBridge（串口透传模组：经典蓝牙 SPP、BLE 透传、433/LoRa 数传、Zigbee 透传、串口转以太网）设备定义与 BRIDGE_MODELS。
 * [POS]: sim/devices/uart 的透传模组：数据模式下 MCU 发的字节原样到“空中”一侧（场景可观测，state.air 与 serial 事件），场景注入的空中字节
 *        （动作 send，参数与 uart-peer 同一编码：text / hex / bytes / data）原样回到 MCU；配置态按各型号手册应答 AT 或十六进制命令。
 *        数据模式的透传是所有型号共同的行为；配置态的方言、进入条件与出厂波特率逐型号写在 BRIDGE_MODELS，依据在各条 source 里：
 *        - hc05（BC417，HC-05 AT Command Set）：上电时 KEY 高进 AT 模式，固定 38400 8N1；命令以 \r\n 结束、区分大小写；
 *          AT、AT+RESET、AT+VERSION?（+VERSION:2.0-20100601）、AT+NAME?/=、AT+ROLE?/=、AT+UART?/=（出厂 9600,0,0）、AT+PSWD?/=（出厂 1234）、AT+ADDR?、
 *          AT+ORGL（恢复：从机、1234、名字 H-C-2010-06-01、UART 38400,0,0）。设置掉电保存。STATE（PIO9，AT+POLAR 出厂 1,1）：连上时高。
 *          上电后才把 KEY 拉高（手册另称“小 AT 模式”）不建模，计 unmodeled，模组留在数据模式。
 *        - hc06（linvor 固件；没有厂家文档，依据 SunFounder HC-06 AT Commands Reference）：只在没连上时、按数据波特率受理 AT，命令不带结束符，
 *          以字节间隔 atGapMs 结束（参考资料没给，缺省 1000 ms 是社区经验值）：AT→OK、AT+NAMExx→OKsetname、AT+PINxxxx→OKsetPIN、
 *          AT+BAUDn→OK<rate>（n 1..8 = 1200..115200，应答之后生效）、AT+VERSION→OKlinvorV1.8。
 *        - hc12（Si4463，HC-12 V2.4 User Manual）：SET 低进 AT 模式，拉低 40 ms 后才受理命令，拉高 80 ms 后回到数据模式；上电时 SET 已低固定 9600，
 *          工作中拉低用当前数据波特率。AT、AT+Bxxxx、AT+Cxxx（001..127）、AT+FUx（1..4）、AT+Px（1..8）、AT+RB/RC/RF/RP、AT+RX、AT+V、AT+DEFAULT、AT+SLEEP；
 *          出厂 9600、C001、FU3、P8（+20 dBm）。新波特率在离开 AT 模式时生效（手册：参数退出后生效）。命令结束同 hc06（字节间隔），行尾 CR/LF 去掉。
 *        - e32 / e49（Ebyte E32-433T30D User Manual；E49 用户手册）：M1M0 = 00 透传；E32 11、E49 M1=1 M0=0 为配置态，固定 9600 8N1：
 *          C1 C1 C1 回 C0 + 5 字节参数（出厂 E32 00 00 1A 17 44、E49 00 00 18 20 00）；C0 / C2 + 5 字节写参数（C0 掉电保存、C2 不保存），
 *          SPED 位 5..3 为串口波特率（000..111 = 1200..115200），回到透传时生效。写参数的应答、C3 版本、C4 复位手册没给出可用的字节：不应答，计 unmodeled。
 *          其余模式（唤醒、省电）不建模：计 unmodeled，不透传。OPTION 位 7 = 1 的定点传输不建模（计 unmodeled）。AUX：上电后为高（自检时长手册未给，取 0），
 *          发送中拉低的时长取决于空中速率，不建模。
 *        - transparent（DL-20/DL-22 Zigbee 透传、JDY-xx 数据模式、HC-08 数据模式、CH9121 数据模式、DTU 等）：只有数据模式；厂家文档没取得的型号，电路必须给 baud。
 *        链路：link = connection（蓝牙、TCP：动作 connect / disconnect，连上前 MCU 的字节丢掉计 dropped；HC-06 没连上时字节进 AT 解释器）；
 *        link = broadcast（433/LoRa/2.4G 数传、Zigbee 透传：一直在“空中”，没有连接概念）。配置态里收到的空中字节丢掉（计 dropped）。
 *        掉电：配置与设置保留（各手册：掉电保存的那几项），连接断开，配置态退出。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { chipsByParam, int, noArgs, oneOf, orModel, text, observe, publishes } from '../define.mjs';
import { byteLog, peerBytes, serialEvent } from '../input/uart-peer.mjs';
import { replyPort } from '../reply.mjs';

const HC12_BAUDS = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200];
const HC12_BAUDS_SET = new Set(HC12_BAUDS);
const HC06_BAUDS = { 1: 1200, 2: 2400, 3: 4800, 4: 9600, 5: 19200, 6: 38400, 7: 57600, 8: 115200 };
const SPED_BAUDS = [1200, 2400, 4800, 9600, 19200, 38400, 57600, 115200];
const HC12_DBM = { 1: -1, 2: 2, 3: 5, 4: 8, 5: 11, 6: 14, 7: 17, 8: 20 };
const HC05_AT_RE = /^AT(\+[A-Z]+)?(\?|=)?(.*)$/;
const HC05_QUOTE_RE = /^"|"$/g;
const HC06_PIN_RE = /^AT\+PIN\d{4}$/;
const HC06_BAUD_RE = /^AT\+BAUD([1-8])$/;
const HC12_B_RE = /^AT\+B(\d+)$/;
const HC12_C_RE = /^AT\+C(\d{3})$/;
const HC12_FU_RE = /^AT\+FU([1-4])$/;
const HC12_P_RE = /^AT\+P([1-8])$/;
const TRAIL_CRLF_RE = /[\r\n]+$/;

function latin1Bytes(str) {
  const n = str.length;
  const out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = str.charCodeAt(i) & 0xff;
  return out;
}

function bytesToLatin1(bytes, len = bytes.length) {
  if (len === 0) return '';
  if (len <= 64) {
    let s = '';
    for (let i = 0; i < len; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }
  return Buffer.from(len === bytes.length ? bytes : bytes.slice(0, len)).toString('latin1');
}

export const BRIDGE_MODELS = {
  hc05: { chips: ['HC-05'], baud: 9600, link: 'connection', pins: ['key', 'state'], source: 'HC-05 AT Command Set（HC-03/05 命令表）；iTead HC-05 datasheet：KEY 高上电进 AT 模式 38400' },
  hc06: { chips: ['HC-06'], baud: 9600, link: 'connection', pins: [], source: 'SunFounder HC-06 AT Commands Reference（非厂家文档）：出厂 9600、只在未连接时受理 AT' },
  hc12: { chips: ['HC-12'], baud: 9600, link: 'broadcast', pins: ['set'], source: 'HC-12 V2.4 User Manual（hc01.com）' },
  e32: { chips: ['E32-433T30D'], baud: 9600, link: 'broadcast', pins: ['m0', 'm1', 'aux'], config: [1, 1], params: [0x00, 0x00, 0x1a, 0x17, 0x44], source: 'Ebyte E32-433T30D User Manual' },
  e49: { chips: ['E49-400T20D'], baud: 9600, link: 'broadcast', pins: ['m0', 'm1', 'aux'], config: [0, 1], params: [0x00, 0x00, 0x18, 0x20, 0x00], source: 'Ebyte E49 用户手册（配置态 M0=0 M1=1）' },
  transparent: { chips: [], baud: null, link: null, pins: [], source: '只有数据模式；厂家文档没取得，波特率与链路形态由电路给出' },
};
const OPTIONAL_PINS = [...new Set(Object.values(BRIDGE_MODELS).flatMap((m) => m.pins))];
const invalid = (message, fix) => fail('SIM_CIRCUIT_INVALID', message, { exit: EXIT.USAGE, fix });

/* bridge 事件带的输出：模式、连接、空中收发计数，宿主据此公布可断言的输出 */
const OUTPUTS = publishes('bridge', {
  mode: ['string', 'data (transparent) or config (AT / configuration commands).'],
  connected: ['boolean', 'A remote end is connected (always true for broadcast radios in data mode).'],
  airSent: ['number', 'Bytes the module sent over the air (from the MCU in data mode).', 'bytes'],
  airReceived: ['number', 'Bytes that arrived over the air and went to the MCU.', 'bytes'],
});

export const uartBridge = {
  type: 'uart-bridge',
  ...chipsByParam('model', BRIDGE_MODELS),
  needs: ['uart'], pins: ['tx', 'rx'], optionalPins: OPTIONAL_PINS,
  variants: { by: 'model', pins: Object.fromEntries(Object.entries(BRIDGE_MODELS).map(([name, m]) => [name, { optional: m.pins }])) },
  actions: ['send', 'connect', 'disconnect'],
  params: {
    model: oneOf(Object.keys(BRIDGE_MODELS), 'transparent'),
    baud: orModel(int(1200, 921_600), 'data-mode baud; default: the model factory value (required for transparent)'),
    link: orModel(oneOf(['connection', 'broadcast']), 'connection (Bluetooth, TCP) or broadcast (433/LoRa/Zigbee); default: the model'),
    name: orModel(text('^[^\\r\\n]{1,32}$'), 'Bluetooth name; default: the model factory name'),
    atGapMs: int(10, 5000, 1000),
  },
  checkParams(params) {
    const m = BRIDGE_MODELS[params.model];
    if (params.baud === null && m.baud === null) return `model ${params.model}: give baud (the module's configured data baud)`;
    if (params.link === null && m.link === null) return `model ${params.model}: give link (connection or broadcast)`;
    return null;
  },
  validate: { connect: noArgs, disconnect: noArgs, send: (args) => (Buffer.isBuffer(peerBytes(args)) ? null : peerBytes(args)) },
  observations: [
    ...observe({ string: 'model link', number: 'baud dropped unmodeled', object: 'air settings', array: 'commands' }, { baud: 'baud', dropped: 'bytes' }),
    ...OUTPUTS,
  ],
  create(io) {
    const model = io.params.model;
    const isHc05 = model === 'hc05';
    const isHc06 = model === 'hc06';
    const isHc12 = model === 'hc12';
    const isEbyte = model === 'e32' || model === 'e49';
    const m = BRIDGE_MODELS[model];
    const hasStatePin = m.pins.includes('state') && io.has('state');
    const stray = Object.keys(io.pins).filter((k) => !['tx', 'rx', ...m.pins].includes(k));
    if (stray.length) throw invalid(`device "${io.id}" (uart-bridge ${model}): pin ${stray.join(', ')} does not exist on this module`, `pins: tx, rx${m.pins.length ? `, ${m.pins.join(', ')}` : ''}`);
    const link = io.params.link ?? m.link;
    const air = byteLog();
    /* 掉电保存的设置 */
    const saved = {
      baud: io.params.baud ?? m.baud,
      name: io.params.name ?? (isHc05 ? 'HC-05' : isHc06 ? 'linvor' : null),
      pswd: '1234', role: 0, uartStop: 0, uartParity: 0,
      hc12: { channel: 1, fu: 3, power: 8 },
      ebyte: m.params ? [...m.params] : null,
    };
    let ebyteVolatile = null;
    let mode = 'data'; let connected = link === 'broadcast'; let airReceived = 0; let dropped = 0; let unmodeled = 0;
    let atBuffer = []; let atTimer = null; let settle = null; let pendingBaud = null; let wireBaud = saved.baud;
    const CMD_CAP = 200;
    const cmdRing = new Array(CMD_CAP); let cmdHead = 0; let cmdLen = 0;
    const readCommands = () => {
      const out = new Array(cmdLen);
      for (let i = 0; i < cmdLen; i++) out[i] = cmdRing[(cmdHead + i) % CMD_CAP];
      return out;
    };
    const timers = new Set();
    const later = (us, fn) => {
      const cancel = () => { stop(); timers.delete(cancel); };
      const stop = io.after(Math.max(0, us), () => { timers.delete(cancel); fn(); });
      timers.add(cancel);
      return cancel;
    };
    const gap = (reason, extra = {}) => { unmodeled++; io.emit('unmodeled', { reason, ...extra }); io.mark(); };

    const wire = replyPort(io, saved.baud, (byte) => receive(byte), later);
    const setWireBaud = (rate) => { wireBaud = rate; wire.setBaud(rate); };
    /* 配置态的应答在命令收完、端口安静一个字符时间后开始（../reply.mjs）；then 在应答发完时执行 */
    const reply = (text, then = null) => wire.afterSent(latin1Bytes(text), then);
    const stateLevel = () => { if (hasStatePin) io.drive('state', connected && mode === 'data' ? 1 : 0); };
    const setMode = (next) => { mode = next; atBuffer.length = 0; atTimer?.(); atTimer = null; stateLevel(); io.mark(); io.emit('mode', { mode }); };
    const record = (line) => {
      if (cmdLen < CMD_CAP) cmdRing[(cmdHead + cmdLen++) % CMD_CAP] = line;
      else { cmdRing[cmdHead] = line; cmdHead = (cmdHead + 1) % CMD_CAP; }
      io.emit('command', { line });
    };

    /* ---------- HC-05：\r\n 结束的 AT 行 ---------- */
    const hc05 = (lineText) => {
      record(lineText);
      const ok = (info, then = null) => reply(`${info ? `${info}\r\n` : ''}OK\r\n`, then);
      if (lineText === 'AT') return ok();
      const mAt = HC05_AT_RE.exec(lineText);
      const cmd = mAt?.[1]; const op = mAt?.[2]; const arg = mAt?.[3];
      switch (`${cmd}${op ?? ''}`) {
        /* 重启时长手册没给：OK 发完即按 KEY 的电平重新进入 AT 或数据模式 */
        case '+RESET': ok(null, () => powerUp(false)); return;
        case '+VERSION?': return ok('+VERSION:2.0-20100601');
        case '+NAME?': return ok(`+NAME:${saved.name}`);
        case '+NAME=': saved.name = arg; return ok();
        case '+ROLE?': return ok(`+ROLE:${saved.role}`);
        case '+ROLE=': if (arg !== '0' && arg !== '1' && arg !== '2') break; saved.role = Number(arg); return ok();
        case '+PSWD?': return ok(`+PSWD:${saved.pswd}`);
        case '+PSWD=': saved.pswd = arg.replace(HC05_QUOTE_RE, ''); return ok();
        case '+UART?': return ok(`+UART:${saved.baud},${saved.uartStop},${saved.uartParity}`);
        case '+UART=': {
          const [rate, stop = '0', parity = '0'] = arg.split(',');
          if (!(Number(rate) >= 1200 && Number(rate) <= 1_382_400)) break;
          saved.baud = Number(rate); saved.uartStop = Number(stop); saved.uartParity = Number(parity); return ok();
        }
        case '+ORGL': Object.assign(saved, { role: 0, pswd: '1234', name: 'H-C-2010-06-01', baud: 38400, uartStop: 0, uartParity: 0 }); return ok();
        default: break;
      }
      gap('AT command not modeled', { command: lineText });
    };

    /* ---------- HC-06 与 HC-12：不带结束符，字节间隔结束 ---------- */
    const hc06 = (cmd) => {
      record(cmd);
      if (cmd === 'AT') return reply('OK');
      if (cmd === 'AT+VERSION') return reply('OKlinvorV1.8');
      if (cmd.startsWith('AT+NAME') && cmd.length > 7) { saved.name = cmd.slice(7); return reply('OKsetname'); }
      if (HC06_PIN_RE.test(cmd)) { saved.pswd = cmd.slice(6); return reply('OKsetPIN'); }
      const baud = HC06_BAUD_RE.exec(cmd);
      if (baud) {
        const rate = HC06_BAUDS[baud[1]]; saved.baud = rate;
        reply(`OK${rate}`, () => setWireBaud(rate));
        return undefined;
      }
      return gap('AT command not modeled', { command: cmd });
    };
    const hc12 = (cmd) => {
      record(cmd);
      const s = saved.hc12;
      if (cmd === 'AT') return reply('OK\r\n');
      const b = HC12_B_RE.exec(cmd);
      if (b && HC12_BAUDS_SET.has(Number(b[1]))) { pendingBaud = Number(b[1]); return reply(`OK+B${b[1]}\r\n`); }
      const c = HC12_C_RE.exec(cmd);
      if (c && Number(c[1]) >= 1 && Number(c[1]) <= 127) { s.channel = Number(c[1]); return reply(`OK+C${c[1]}\r\n`); }
      const fu = HC12_FU_RE.exec(cmd);
      if (fu) { s.fu = Number(fu[1]); return reply(`OK+FU${fu[1]}\r\n`); }
      const p = HC12_P_RE.exec(cmd);
      if (p) { s.power = Number(p[1]); return reply(`OK+P${p[1]}\r\n`); }
      const ch = String(s.channel).padStart(3, '0');
      const rp = `OK+RP:${HC12_DBM[s.power] >= 0 ? '+' : ''}${HC12_DBM[s.power]}dBm\r\n`;
      const shown = pendingBaud ?? saved.baud;
      switch (cmd) {
        case 'AT+RB': return reply(`OK+B${shown}\r\n`);
        case 'AT+RC': return reply(`OK+C${ch}\r\n`);
        case 'AT+RF': return reply(`OK+FU${s.fu}\r\n`);
        case 'AT+RP': return reply(rp);
        case 'AT+RX': return reply(`OK+FU${s.fu}\r\nOK+B${shown}\r\nOK+C${ch}\r\n${rp}`);
        case 'AT+V': return reply('www.hc01.com HC-12_V2.4\r\n');
        case 'AT+DEFAULT': Object.assign(s, { channel: 1, fu: 3, power: 8 }); pendingBaud = 9600; return reply('OK+DEFAULT\r\n');
        case 'AT+SLEEP': gap('HC-12 sleep after leaving AT mode is not modeled', { command: cmd }); return reply('OK+SLEEP\r\n');
        default: return gap('AT command not modeled', { command: cmd });
      }
    };
    const gapCommand = (byte, run) => {
      atBuffer.push(byte);
      atTimer?.();
      atTimer = later(io.params.atGapMs * 1000, () => {
        atTimer = null;
        const cmd = bytesToLatin1(atBuffer).replace(TRAIL_CRLF_RE, ''); atBuffer.length = 0;
        if (cmd) run(cmd);
      });
    };

    /* ---------- Ebyte：十六进制配置命令 ---------- */
    const ebyteParams = () => ebyteVolatile ?? saved.ebyte;
    const ebyte = (byte) => {
      atBuffer.push(byte);
      const b = atBuffer;
      if (b.length === 3 && b.every((x) => x === 0xc1)) { record('C1C1C1'); atBuffer = []; wire.afterSent([0xc0, ...ebyteParams()]); return; }
      if (b.length === 3 && (b.every((x) => x === 0xc3) || b.every((x) => x === 0xc4))) { record(Buffer.from(b).toString('hex')); atBuffer = []; gap('Ebyte version / reset command has no documented reply bytes', { command: b[0] }); return; }
      if ((b[0] === 0xc0 || b[0] === 0xc2) && b.length === 6) {
        record(Buffer.from(b).toString('hex'));
        if (b[0] === 0xc0) { saved.ebyte = b.slice(1); ebyteVolatile = null; } else ebyteVolatile = b.slice(1);
        atBuffer = [];
        gap('the reply to an Ebyte parameter write is not documented', { command: b[0] });
        io.mark();
        return;
      }
      const repeated = [0xc1, 0xc3, 0xc4].includes(b[0]);
      if (![0xc0, 0xc1, 0xc2, 0xc3, 0xc4].includes(b[0]) || (repeated && b[b.length - 1] !== b[0])) { record(Buffer.from(b).toString('hex')); atBuffer = []; gap('configuration bytes not in the manual command table', { bytes: b }); }
    };
    const ebyteBaud = () => SPED_BAUDS[(ebyteParams()[2] >> 3) & 0x07];
    const ebyteFixed = () => (ebyteParams()[4] & 0x80) !== 0;

    /* ---------- 数据模式 ---------- */
    let lineBuf = [];
    function receive(byte) {
      if (settle) { dropped++; return; }
      if (mode === 'config') {
        if (isHc05) {
          if (byte === 0x0a) {
            const len = lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d ? lineBuf.length - 1 : lineBuf.length;
            const text = bytesToLatin1(lineBuf, len);
            lineBuf.length = 0;
            hc05(text);
            return;
          }
          lineBuf.push(byte); if (lineBuf.length > 256) lineBuf.length = 0;
          return;
        }
        if (isHc12) { gapCommand(byte, hc12); return; }
        ebyte(byte);
        return;
      }
      if (mode === 'other') { dropped++; return; }
      if (isHc06 && !connected) { gapCommand(byte, hc06); return; }
      if (!connected) { dropped++; io.mark(); return; }
      if (isEbyte && ebyteFixed()) { gap('Ebyte fixed-point transmission (OPTION bit 7) is not modeled'); return; }
      air.push(byte); io.mark();
    }

    /* 模式引脚 */
    const ebyteMode = () => {
      const m0 = io.level('m0') === 1 ? 1 : 0; const m1 = io.level('m1') === 1 ? 1 : 0;
      if (m0 === 0 && m1 === 0) return 'data';
      if (m0 === m.config[0] && m1 === m.config[1]) return 'config';
      return 'other';
    };
    const applyEbyte = () => {
      const next = ebyteMode();
      if (next === mode) return;
      if (next === 'other') { gap('Ebyte wake-up / power-saving modes are not modeled', { m0: io.level('m0'), m1: io.level('m1') }); }
      setMode(next);
      setWireBaud(next === 'config' ? 9600 : ebyteBaud());
      saved.baud = ebyteBaud();
    };
    const hc12Set = (level) => {
      if (level === 0 && mode === 'data') {
        setMode('config');
        settle = later(40_000, () => { settle = null; });
      } else if (level !== 0 && mode === 'config') {
        if (pendingBaud !== null) { saved.baud = pendingBaud; pendingBaud = null; }
        setMode('data');
        setWireBaud(saved.baud);
        settle = later(80_000, () => { settle = null; });
      }
    };

    function powerUp(fresh) {
      for (const cancel of [...timers]) cancel();
      wire.cancel();
      settle = null; atBuffer = []; lineBuf = []; pendingBaud = null; ebyteVolatile = fresh ? ebyteVolatile : null;
      connected = link === 'broadcast'; mode = 'data';
      if (io.params.model === 'hc05' && io.has('key') && io.level('key') === 1) { mode = 'config'; setWireBaud(38400); }
      else if (io.params.model === 'hc12' && io.has('set') && io.level('set') === 0) { mode = 'config'; setWireBaud(9600); }
      else if (m.config && io.has('m0') && io.has('m1')) { mode = ebyteMode(); setWireBaud(mode === 'config' ? 9600 : ebyteBaud()); }
      else setWireBaud(saved.baud);
      if (m.pins.includes('aux') && io.has('aux')) io.drive('aux', 1);
      stateLevel(); io.mark();
      io.emit('mode', { mode });
    }

    if (io.params.model === 'hc05' && io.has('key')) io.onPin('key', (level) => { if (level === 1 && mode === 'data') gap('KEY raised after power-up (HC-05 mini AT mode) is not modeled'); });
    if (io.params.model === 'hc12' && io.has('set')) io.onPin('set', hc12Set);
    if (m.config && io.has('m0') && io.has('m1')) { io.onPin('m0', applyEbyte); io.onPin('m1', applyEbyte); }
    if (m.config && io.has('m0') !== io.has('m1')) throw invalid(`device "${io.id}" (uart-bridge ${io.params.model}): wire both m0 and m1, or neither (both low = transparent)`);
    powerUp(true);

    const state = () => ({
      model, link, baud: wireBaud, mode, connected, dropped, unmodeled,
      air: { ...air.view(), sent: air.count, received: airReceived },
      airSent: air.count, airReceived,
      settings: {
        name: saved.name, pswd: saved.pswd, role: saved.role, dataBaud: saved.baud,
        ...(isHc12 ? { channel: saved.hc12.channel, fu: saved.hc12.fu, power: saved.hc12.power } : {}),
        ...(saved.ebyte ? { ebyte: Buffer.from(ebyteParams()).toString('hex') } : {}),
      },
      commands: readCommands(),
    });
    let hasPub = false; let lastPubMode = ''; let lastPubConn = false; let lastPubSent = -1; let lastPubRecv = -1;
    return {
      state,
      /* 空中发出的字节合并发布（与 uart-peer 同一 serial 事件），bridge 事件发布模式与连接 */
      publish() {
        if (air.pending) io.emit('serial', serialEvent('rx', air.take()));
        const airSent = air.count;
        if (hasPub && mode === lastPubMode && connected === lastPubConn && airSent === lastPubSent && airReceived === lastPubRecv) return null;
        hasPub = true; lastPubMode = mode; lastPubConn = connected; lastPubSent = airSent; lastPubRecv = airReceived;
        return { kind: 'bridge', data: { mode, connected, airSent, airReceived } };
      },
      power: (on) => { if (on) powerUp(false); else { for (const cancel of [...timers]) cancel(); wire.cancel(); connected = false; air.dropPartial(); } },
      actions: {
        send(args) {
          const bytes = peerBytes(args);
          if (mode !== 'data' || !connected) { dropped += bytes.length; io.emit('dropped', { reason: mode !== 'data' ? 'module is in configuration mode' : 'not connected', bytes: bytes.length }); io.mark(); return; }
          airReceived += bytes.length; io.mark();
          wire([...bytes]);
          io.emit('serial', serialEvent('tx', bytes));
        },
        connect() {
          if (link !== 'connection') { io.emit('rejected', { reason: 'broadcast radios have no connection' }); return; }
          if (mode !== 'data') { io.emit('rejected', { reason: 'module is in configuration mode' }); return; }
          connected = true; atBuffer = []; atTimer?.(); atTimer = null; stateLevel(); io.mark(); io.emit('connected', {});
        },
        disconnect() {
          if (link !== 'connection' || !connected) return;
          connected = false; stateLevel(); io.mark(); io.emit('disconnected', {});
        },
      },
    };
  },
};
