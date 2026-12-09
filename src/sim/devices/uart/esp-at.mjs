/**
 * [INPUT]: 依赖 ../reply 的 replyPort；../define 的 flag、int、orModel、text、observe、publishes；./at 的 atCommandLine、SILENT；
 *          ../net/station 的模组协议栈；io.wifiStation（../../world/wifi-air：电路里的 wifi-ap 是热点）。
 * [OUTPUT]: 对外提供 espAt（ESP8266 Non-OS AT 固件 Wi-Fi 模组：ESP-01 / ESP-01S 一类）设备定义、atArgs（带转义的参数切分）。
 * [POS]: sim/devices/uart 的 Wi-Fi AT 模组：命令行引擎在 ./at（V.250），TCP/IP 在 ../net/station（真实以太网帧，经空口进 wifi-ap 的虚拟局域网，
 *        所以连接、HTTP、MQTT、UDP 记录与 ESP32 固件走的是同一个局域网；wifi-ap 的 request 动作连得上模组的 TCP 服务器）。
 *        依据（逐条）：Espressif《ESP8266 Non-OS AT Instruction Set》V3.0.5（2021.08，下称 IS）、《ESP8266 AT Command Examples》V1.3（下称 EX）、
 *        IS V1.5.4（已弃用的 AT+CWMODE / AT+CWJAP 等不带 _CUR/_DEF 的写法：语义同 _DEF，写进 Flash）、ESP-AT User Guide（release-v2.2.0.0_esp8266，下称 ESP-AT，只用于 IS 没写全的消息形状）。
 *        - 串口：缺省 115200（IS §2）；AT+UART_CUR / _DEF（及弃用的 AT+UART，同 _DEF）=<baud>,8,1,0,<flow>：OK 发完后换波特率，_DEF 写进 Flash（下次上电生效）；8N1 以外计 unmodeled。
 *        - 上电：Flash 里的 UART、Wi-Fi 模式、已存 AP、自动连接跨断电保留；“ready”（IS 附录 B）在启动完成时发出。启动时长没有文档给出：参数 bootMs（缺省 0）。
 *          ROM 引导日志在 74880 波特（IS 附录 C 的日志）——主机波特率下是乱码，不建模。自动连接（IS §4.2.15，出厂打开）：Flash 里存了 AP 且模式含站点时上电即连，结果发 WIFI CONNECTED / WIFI GOT IP。
 *        - 基本：AT、ATE0/1（IS §3.2.5，其余参数 ERROR）、AT+RST（OK 发完后重启：连接全断、_CUR 设置回到 Flash 值）、AT+GMR（版本三行，文档只有格式：参数 version 给出，否则 unmodeled）。
 *        - Wi-Fi：AT+CWMODE[_CUR|_DEF]（1 站点 / 2 软 AP / 3 两者；出厂值 IS 没写：参数 mode，不给且固件没设时依赖它的命令计 unmodeled）；
 *          AT+CWJAP[_CUR|_DEF]="<ssid>","<pwd>"（IS §4.2.3 的转义写法 \" \, \\）：关联电路里的 wifi-ap（../../world/wifi-air：SSID、口令、加密方式与 esp-emu 软 AP 同一判据），
 *          成功按附录 B 发 WIFI CONNECTED、WIFI GOT IP 再 OK；失败 +CWJAP:<code> 与 FAIL（1 超时、2 口令错、3 找不到 AP、4 失败）：找不到 3、口令错 2；
 *          wpa3-sae 热点（ESP8266 没有 SAE，文档没说哪个码）与 bssid / pci_en 参数计 unmodeled；已连着时先 WIFI DISCONNECT。查询 ? 要 AP 的 BSSID / 信道 / RSSI，虚拟热点没有这些事实：unmodeled。
 *          AT+CWQAP（OK 之前 WIFI DISCONNECT）、AT+CWAUTOCONN、AT+CWDHCP[_CUR|_DEF]=<mode>,<en>、AT+CIPSTA[_CUR|_DEF]="<ip>"[,"<gw>","<mask>"]（静态地址与站点 DHCP 互斥，后设者生效，IS §4.2.11/§4.2.20；
 *          只给 ip 时网关与掩码文档没说取什么，关联时计 unmodeled）、查询行 +CIPSTA_CUR:ip:"…" / gateway / netmask（三行顺序按 IS，ip:"…" 形状按 ESP-AT）、AT+CIPSTAMAC[_CUR|_DEF]。
 *          出厂站点 DHCP 打开：EX §2 没开 DHCP 就从路由器拿到了地址。
 *        - TCP/IP：AT+CIPMUX（出厂 0，IS §5.2.15；有连接或服务器时 ERROR）、AT+CIPSTART（TCP / UDP，IS §5.2.3：成功先发 [<id>,]CONNECT 再 OK——附录 B 的 <conn_id>,CONNECT，单连接没有 id 的形状按 ESP-AT
 *          [<conn_id>,]CONNECT；被拒 ERROR；已有连接 ALREADY CONNECTED；域名先经虚拟 DNS，查不到按 IS §5.2.2 回 DNS Fail 与 ERROR）；
 *          "SSL"：模组自己做 TLS，模型没有 TLS 客户端，不伪造握手——不应答、计 unmodeled，目标记进 state.tls（与 ESP32 路径一样，TLS 不是可验证的事实）。
 *          AT+CIPSEND=[<id>,]<len>[,<ip>,<port>]（IS §5.2.6：最多 2048 字节；回 OK 与 '>'（ESP-AT 的应答形状），收满 len 字节即发；TCP 在对方确认后 SEND OK，UDP 发出即 SEND OK；
 *          连接在途中断 ERROR；超出的字节回 busy s...（EX §2 的说明））；收到数据 +IPD,[<id>,]<len>[,<ip>,<port>]:<data>（IS §5.2.24，AT+CIPDINFO=1 才带地址；出厂不带：EX 的 +IPD 例子），前面按 V.250 的格式带一个 CRLF；
 *          对方关闭或 AT+CIPCLOSE[=<id>]（5 = 全部）：[<id>,]CLOSED（附录 B）后 OK；AT+CIPSTATUS（IS §5.2.1：STATUS:2 有地址无连接、3 有连接、4 连接都断了、5 没连 AP）；AT+CIFSR（站点 IP/MAC，模式 2/3 另有软 AP 两行，
 *          软 AP 地址按 ESP-FAQ：缺省网段 192.168.4.*、地址 192.168.4.1）；AT+CIPSERVER=1[,<port>]（缺省 333，需 CIPMUX=1，接入的连接占最小的空闲 id 并发 <id>,CONNECT）；
 *          AT+CIPMODE=1 + AT+CIPSEND（透传，IS §5.2.6：串口字节按 20 ms 间隔或满 2048 字节成包发出，单独一包 "+++" 回到命令模式；收到的数据原样上串口）；
 *          AT+CIPDOMAIN、AT+PING（+<往返毫秒>：虚拟局域网上即时应答，往返为 0）、AT+CIPSTO、AT+CIPSSLSIZE（2048–4096）记下设置；服务器空闲超时不建模。
 *          模式 2/3 时软 AP 与站点同在 192.168.4.0/24：ESP-FAQ 写明 ESP8266 分不清发往这个网段的包——站点经这个网段（含 DNS 与网关）的通信计 unmodeled，电路可改 wifi-ap 的 stationIp/gateway。
 *        - 附录 B 的系统消息（ready、WIFI CONNECTED / GOT IP / DISCONNECT、[<id>,]CONNECT / CLOSED、busy …）是文字 + CRLF、前面不加空行：WiFiEsp 2.2.2 EspDrv::getData
 *          在 +IPD 的数据之后直接 peek 到 '<id>' 认 "<id>,CLOSED"（库源码是真机输出形状的证据）；命令的信息文本与结果码照 V.250（CRLF 文字 CRLF）。
 *        - 执行异步命令期间又收到命令行：busy p...（附录 B）。其余表外命令（CWLAP、SmartConfig、WPS、SNTP、被动接收、软 AP 配置等）：不应答、计 unmodeled。
 *        - 应答时刻（../reply.mjs，HOST_CONTRACT §12.1）：手册没有最小时延，命令行的应答在端口安静一个字符时间后开始；网络事件（CONNECT、+IPD、CLOSED、SEND OK）在发生的时刻发出。
 *          关联与 DHCP 在空口上不占仿真时间（没有可引用的时长）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { flag, int, orModel, text, observe, publishes } from '../define.mjs';
import { createStation } from '../net/station.mjs';
import { replyPort } from '../reply.mjs';
import { SILENT, atCommandLine } from './at.mjs';

/* IS §5.2.6：CIPSEND 一次最多 2048 字节；透传一包最多 2048 字节、包间隔 20 ms */
const SEND_MAX = 2048;
const PASSTHROUGH_GAP_US = 20_000;
const LINKS = 5; // IS §5.2.1：<link ID> 0~4
const SERVER_PORT = 333; // IS §5.2.16
const SOFTAP_IP = '192.168.4.1'; // ESP-FAQ（Wi-Fi）：ESP8266 SoftAP 缺省网段 192.168.4.*，地址 192.168.4.1
const MAC = /^[0-9a-fA-F]{2}([:][0-9a-fA-F]{2}){5}$/;
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const HISTORY = 200;

/** IS §4.2.3 的参数写法：逗号分隔，双引号内 \x 转义（\" \, \\），外层引号去掉；返回 [{value, quoted}] */
export function atArgs(textArgs) {
  const n = textArgs.length;
  if (n === 0) return [];
  const out = [];
  let i = 0;
  for (;;) {
    let quoted = false;
    let wasQuoted = false;
    let segStart = i;
    let cur = null;
    while (i < n) {
      const ch = textArgs.charCodeAt(i);
      if (quoted && ch === 0x5c && i + 1 < n) {
        cur = (cur === null ? textArgs.slice(segStart, i) : cur + textArgs.slice(segStart, i)) + textArgs[i + 1];
        i += 2;
        segStart = i;
        continue;
      }
      if (ch === 0x22) {
        cur = cur === null ? textArgs.slice(segStart, i) : cur + textArgs.slice(segStart, i);
        quoted = !quoted;
        wasQuoted = true;
        i++;
        segStart = i;
        continue;
      }
      if (ch === 0x2c && !quoted) break;
      i++;
    }
    const val = cur === null ? textArgs.slice(segStart, i) : (segStart < i ? cur + textArgs.slice(segStart, i) : cur);
    out.push({ value: wasQuoted ? val : val.trim(), quoted: wasQuoted });
    if (i >= n) break;
    i++; // skip comma
  }
  return out;
}

function ringLog(cap) {
  const buf = new Array(cap);
  let head = 0;
  let len = 0;
  return {
    push(item) {
      if (len < cap) buf[(head + len++) % cap] = item;
      else { buf[head] = item; head = (head + 1) % cap; }
    },
    snapshot() {
      const out = new Array(len);
      for (let i = 0; i < len; i++) out[i] = { ...buf[(head + i) % cap] };
      return out;
    },
  };
}

const OUTPUTS = publishes('wifi-module', {
  connected: ['boolean', 'The module is joined to the virtual access point and has an IP address.'],
  ip: ['string', 'Station IP address from DHCP or AT+CIPSTA, or null while not joined.'],
  links: ['number', 'Open TCP and UDP links (AT+CIPSTART or accepted by AT+CIPSERVER).'],
  bytesSent: ['number', 'Payload bytes the firmware sent to the network (CIPSEND and passthrough).'],
  bytesReceived: ['number', 'Payload bytes the module delivered to the firmware (+IPD and passthrough).'],
});

const savedAp = {
  default: null, required: false, parse: (v) => v,
  check: (v) => v === null || (v && typeof v.ssid === 'string' && (v.password === undefined || typeof v.password === 'string')),
  hint: '{ssid, password} the module already stored in flash (AT+CWJAP_DEF earlier), or null',
};

export const espAt = {
  type: 'esp-at', chips: ['ESP8266EX', 'ESP-01', 'ESP-01S'], needs: ['uart'], provides: ['wifi'], pins: ['tx', 'rx'], actions: [],
  params: {
    baud: int(1200, 4_608_000, 115_200),
    bootMs: int(0, 60_000, 0),
    mode: orModel(int(1, 3), 'Wi-Fi mode stored in flash before the firmware sets it (1 station, 2 softAP, 3 both); default: unknown (the manual gives no factory value)'),
    saved: savedAp,
    autoconnect: flag(true),
    mac: text('^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}$', '18:fe:35:98:d3:7b', 'station MAC (default: the AT+CIPSTAMAC example in the instruction set)'),
    apMac: text('^[0-9a-fA-F]{2}(:[0-9a-fA-F]{2}){5}$', '1a:fe:35:98:d3:7b', 'softAP MAC shown by AT+CIFSR in modes 2/3'),
    version: { default: null, required: false, parse: (v) => v, check: (v) => v === null || (Array.isArray(v) && v.length === 3 && v.every((l) => typeof l === 'string' && !/[\r\n]/.test(l))),
      hint: 'AT+GMR lines ["AT version:…", "SDK version:…", "compile time:…"]; default: unknown (unmodeled)' },
  },
  observations: [
    ...observe({ number: 'baud mode commands unmodeled', boolean: 'ready', object: 'wifi settings server flash', array: 'connections sent tls' }),
    ...OUTPUTS,
  ],
  create(io) {
    const p = io.params;
    /* Flash（跨断电与 AT+RST）：UART、模式、已存 AP、自动连接、站点 MAC、DHCP 与静态地址 */
    const flash = { baud: p.baud, mode: p.mode, saved: p.saved ? { ssid: p.saved.ssid, password: p.saved.password ?? '' } : null, autoconnect: p.autoconnect, mac: p.mac.toLowerCase(), dhcp: true, staticIp: null };
    let cur = null; // 本次启动的设置（_CUR）
    let ready = false; let commands = 0; let unmodeled = 0; let bytesSent = 0; let bytesReceived = 0;
    const links = new Array(LINKS).fill(null); // {id, type, conn | udp, remote, localPort, server, udpMode}
    let hadLinks = false; let server = null; let joined = null; // {ssid, ip, gateway, netmask, mac}
    const sent = ringLog(HISTORY); const tls = ringLog(HISTORY);
    let passthrough = null; let sending = null; let busyNoted = false;
    const timers = new Set();
    const later = (us, fn) => { const cancel = () => { stop(); timers.delete(cancel); }; const stop = io.after(Math.max(0, us), () => { timers.delete(cancel); fn(); }); timers.add(cancel); return cancel; };
    const gap = (reason, extra = {}) => { unmodeled++; io.emit('unmodeled', { reason, ...extra }); io.mark(); };
    /* 命令受理之后的同一时刻：虚拟局域网同步应答，网络结果不能早于命令进入“执行中”；重启、换波特率排在这条命令的应答之后 */
    const soon = (fn) => later(0, fn);

    const air = io.wifiStation((frame) => stack.onFrame(frame));
    const stack = createStation({ send: (frame) => air.send(frame), after: (us, fn) => later(us, fn), nowUs: io.nowUs });

    const wire = replyPort(io, flash.baud, (byte) => { if (!ready) return; if (passthrough) passthrough.byte(byte); else line.receive(byte); }, later);
    const OK = { result: 'OK' }; const ERROR = { result: 'ERROR' };
    /* 附录 B 的系统消息（ready、WIFI …、[<id>,]CONNECT / CLOSED、busy …）：文字 + CRLF，前面不加空行——WiFiEsp 2.2.2 的 EspDrv::getData 在 +IPD 数据之后
     * 直接 peek 到 '<id>' 就认 "<id>,CLOSED"，所以这些消息紧接着上一个字节出现（命令应答仍按 V.250 的 CRLF 文字 CRLF） */
    const message = (textLine) => line.raw(`${textLine}\r\n`);
    const done = (info) => ({ info, result: 'OK' });
    const tag = (id) => (cur.mux ? `${id},` : '');
    const linkCount = () => { let n = 0; for (let i = 0; i < LINKS; i++) if (links[i]) n++; return n; };
    const modeKnown = () => cur.mode !== null;
    const hasStation = () => cur.mode === 1 || cur.mode === 3;
    /* ESP-FAQ：模式 2/3 时软 AP 占着 192.168.4.0/24，发往这个网段的包 ESP8266 分不清是给自己软 AP 的还是给路由器的 */
    const apSubnetClash = (ip) => cur.mode !== 1 && joined && ip.startsWith('192.168.4.');
    const clash = (command, ip) => { gap('softAP and station share 192.168.4.0/24 in this Wi-Fi mode: ESP8266 cannot tell which interface a packet to this subnet is for (ESP-FAQ); set wifi-ap stationIp/gateway outside 192.168.4.0/24', { command, ip }); return SILENT; };

    /* ---------------- Wi-Fi ---------------- */
    const leave = () => {
      if (!joined) return false;
      for (let id = 0; id < LINKS; id++) if (links[id]) dropLink(id, null);
      stack.down(); air.leave(); joined = null; io.emit('wifi', { connected: false }); io.mark();
      return true;
    };
    /** 关联：成功 → null 并发 URC 行；失败 → {code} | SILENT（已计 unmodeled） */
    const join = (ssid, password) => {
      const r = air.join({ ssid, password, mac: cur.mac });
      if (r.error === 'no-ap') return { code: 3 };
      if (r.error === 'wrong-password') return { code: 2 };
      if (r.error) { gap(r.error === 'auth-unsupported' ? 'the access point is WPA3-SAE only; ESP8266 has no SAE and the manual does not say which +CWJAP code it reports' : 'a second module station on one wifi-ap is not modeled', { ssid }); return SILENT; }
      let lease = r;
      if (!cur.dhcp) {
        if (!cur.staticIp?.gateway) { air.leave(); gap('static IP without gateway and netmask: the manual does not say what the module uses', { ip: cur.staticIp?.ip ?? null }); return SILENT; }
        lease = { ...cur.staticIp, dns: cur.staticIp.gateway };
      }
      stack.up(lease, cur.mac);
      joined = { ssid, ip: lease.ip, gateway: lease.gateway, netmask: lease.netmask, mac: cur.mac };
      io.emit('wifi', { connected: true, ssid, ip: lease.ip }); io.mark();
      return null;
    };
    const cwmode = (name, save) => (cmd) => {
      if (cmd.op === '?') return modeKnown() ? done([`${name}:${cur.mode}`]) : (gap('the factory Wi-Fi mode is not in the manual and the firmware has not set it', { command: name }), SILENT);
      if (cmd.op !== '=') return undefined;
      const m = Number(cmd.args);
      if (![1, 2, 3].includes(m)) return ERROR;
      cur.mode = m; if (save) flash.mode = m;
      if (!hasStation()) leave();
      io.mark();
      return OK;
    };
    const cwjap = (name, save) => (cmd) => {
      if (cmd.op === '?') { gap('the virtual access point has no BSSID, channel or RSSI to report', { command: name }); return SILENT; }
      if (cmd.op !== '=') return undefined;
      if (!modeKnown()) { gap('the factory Wi-Fi mode is not in the manual and the firmware has not set it', { command: name }); return SILENT; }
      if (!hasStation()) return ERROR;
      const args = atArgs(cmd.args);
      if (args.length < 2) return ERROR;
      if (args.length > 2) { gap('joining by BSSID / pci_en is not modeled', { command: name }); return SILENT; }
      const [ssid, password] = args.map((a) => a.value);
      const info = [];
      if (leave()) info.push('WIFI DISCONNECT');
      const failed = join(ssid, password);
      if (failed === SILENT) return SILENT;
      if (save) flash.saved = { ssid, password };
      for (const m of info) message(m);
      if (failed) return { info: [`${name}:${failed.code}`], result: { text: 'FAIL' } };
      message('WIFI CONNECTED'); message('WIFI GOT IP');
      return OK;
    };
    const cwdhcp = (name, save) => (cmd) => {
      if (cmd.op !== '=') { if (cmd.op === '?') { gap('the softAP DHCP bit of the query is not modeled', { command: name }); return SILENT; } return undefined; }
      const [mode, en] = atArgs(cmd.args).map((a) => Number(a.value));
      if (![0, 1, 2].includes(mode) || ![0, 1].includes(en)) return ERROR;
      if (mode !== 0) { cur.dhcp = en === 1; if (cur.dhcp) cur.staticIp = null; if (save) { flash.dhcp = cur.dhcp; flash.staticIp = cur.staticIp; } }
      io.mark();
      return OK;
    };
    const cipsta = (name, save) => (cmd) => {
      if (cmd.op === '?') {
        if (!joined) { gap('the station IP query before joining is not described in the manual', { command: name }); return SILENT; }
        return done([`${name}:ip:"${joined.ip}"`, `${name}:gateway:"${joined.gateway}"`, `${name}:netmask:"${joined.netmask}"`]);
      }
      if (cmd.op !== '=') return undefined;
      const [ip, gw, mask] = atArgs(cmd.args).map((a) => a.value);
      if (!IPV4.test(ip ?? '') || (gw !== undefined && !IPV4.test(gw)) || (mask !== undefined && !IPV4.test(mask))) return ERROR;
      cur.staticIp = { ip, gateway: gw ?? null, netmask: mask ?? null }; cur.dhcp = false;
      if (save) { flash.staticIp = cur.staticIp; flash.dhcp = false; }
      io.mark();
      return OK;
    };
    const cipstamac = (name, save) => (cmd) => {
      if (cmd.op === '?') return done([`${name}:"${cur.mac}"`]);
      if (cmd.op !== '=') return undefined;
      const [mac] = atArgs(cmd.args).map((a) => a.value);
      /* IS §4.2.16：MAC 的 bit 0 不能为 1 */
      if (!MAC.test(mac ?? '') || (parseInt(mac.slice(0, 2), 16) & 1)) return ERROR;
      cur.mac = mac.toLowerCase(); if (save) flash.mac = cur.mac;
      return OK;
    };
    const uart = (name, save) => (cmd) => {
      if (cmd.op !== '=') { if (cmd.op === '?') return done([`${name}:${wireBaud},8,1,0,0`]); return undefined; }
      const [baud, bits, stop, parity, flow] = atArgs(cmd.args).map((a) => Number(a.value));
      if (!(baud >= 110 && baud <= 4_608_000) || [bits, stop, parity, flow].some((v) => !Number.isInteger(v))) return ERROR;
      if (bits !== 8 || stop !== 1 || parity !== 0) { gap('UART framing other than 8N1 is not modeled', { command: name }); return SILENT; }
      if (save) flash.baud = baud;
      /* 新波特率在 OK 发完之后生效 */
      soon(() => wire.whenQuiet(() => { wire.setBaud(baud); wireBaud = baud; io.mark(); }));
      return OK;
    };
    let wireBaud = flash.baud;

    /* ---------------- 连接 ---------------- */
    const deliver = (id, bytes, from) => {
      bytesReceived += bytes.length; io.mark();
      if (passthrough && passthrough.id === id) { wire([...bytes]); return; }
      const where = cur.dinfo ? `,${from.ip},${from.port}` : '';
      line.raw(Buffer.concat([Buffer.from(`\r\n+IPD,${tag(id)}${bytes.length}${where}:`, 'latin1'), bytes]));
    };
    const dropLink = (id, urc) => {
      const l = links[id];
      if (!l) return;
      links[id] = null; hadLinks = true;
      if (l.udp) l.udp.close(); else if (l.conn.state !== 'closed') l.conn.abort();
      if (sending?.id === id) { const s = sending; sending = null; s.fail(); }
      if (passthrough?.id === id) passthrough = null;
      if (urc) message(urc);
      io.emit('link', { id, open: false }); io.mark();
    };
    const tcpHandlers = (id) => ({
      data: (bytes) => deliver(id, bytes, links[id].remote),
      closed: (how) => {
        const l = links[id];
        if (!l) return;
        links[id] = null; hadLinks = true;
        if (sending?.id === id) { const s = sending; sending = null; s.fail(); }
        /* IS §5.2.18：透传中 TCP 断开时模组一直重连直到 +++——重连不建模 */
        if (passthrough?.id === id) gap('reconnecting a broken link in passthrough mode is not modeled', { link: id });
        message(`${tag(id)}CLOSED`);
        l.onClosed?.();
        io.emit('link', { id, open: false, how }); io.mark();
      },
    });
    const openTcp = (id, ip, port, host) => {
      const handlers = tcpHandlers(id);
      const l = { id, type: 'TCP', conn: null, remote: { ip, port }, localPort: null, server: false, pending: true };
      links[id] = l;
      l.conn = stack.connect(ip, port, {
        connected: () => { l.pending = false; message(`${tag(id)}CONNECT`); line.final('OK'); io.emit('link', { id, open: true, type: 'TCP', remote: `${ip}:${port}`, ...(host !== ip ? { host } : {}) }); io.mark(); },
        data: handlers.data,
        /* 建连被拒（RST）：IS §5.2.3 只给 ERROR */
        closed: (how) => { if (!l.pending) { handlers.closed(how); return; } if (links[id] === l) links[id] = null; line.final('ERROR'); io.mark(); },
      });
      l.localPort = l.conn?.localPort ?? null;
    };
    const openUdp = (id, ip, port, localPort, udpMode) => {
      const l = { id, type: 'UDP', remote: { ip, port }, server: false, udpMode, changes: 0 };
      l.udp = stack.udp(localPort, (data, fromIp, fromPort) => {
        if (fromIp !== l.remote.ip || fromPort !== l.remote.port) {
          /* IS §5.2.3 <UDP mode>：0 对端不变，1 可以变一次，2 跟着最近的对端走 */
          if (l.udpMode === 2 || (l.udpMode === 1 && l.changes === 0)) { l.remote = { ip: fromIp, port: fromPort }; l.changes++; }
        }
        deliver(id, data, { ip: fromIp, port: fromPort });
      });
      l.localPort = l.udp.port;
      links[id] = l;
      io.emit('link', { id, open: true, type: 'UDP', remote: `${ip}:${port}`, localPort: l.localPort }); io.mark();
    };
    const resolveThen = (host, command, go) => {
      if (IPV4.test(host)) { if (apSubnetClash(host)) return clash(command, host); soon(() => go(host)); return null; }
      if (apSubnetClash(joined.gateway)) return clash(command, joined.gateway);
      soon(() => stack.resolve(host, (ip) => {
        if (ip === null) { line.urc('DNS Fail'); line.final('ERROR'); return; }
        if (apSubnetClash(ip)) { clash(command, ip); line.idle(); return; }
        go(ip);
      }));
      return null;
    };

    const cipstart = (cmd) => {
      if (cmd.op !== '=') return undefined;
      const args = atArgs(cmd.args).map((a) => a.value);
      let id = 0;
      if (cur.mux) { id = Number(args.shift()); if (!(Number.isInteger(id) && id >= 0 && id < LINKS)) return ERROR; }
      const [type, host, portText, a4, a5] = args;
      const port = Number(portText);
      if (!host || !(Number.isInteger(port) && port > 0 && port < 65536)) return ERROR;
      if (links[id]) return { result: { text: 'ALREADY CONNECTED' } };
      if (!joined) return ERROR;
      if (type === 'SSL') { tls.push({ to: `${host}:${port}`, us: Math.round(io.nowUs()) }); gap('SSL: the module does TLS itself and the model has no TLS client (no handshake is faked)', { command: '+CIPSTART', to: `${host}:${port}` }); return SILENT; }
      if (type === 'TCP') {
        const r = resolveThen(host, '+CIPSTART', (ip) => { openTcp(id, ip, port, host); });
        return r ?? { result: null };
      }
      if (type === 'UDP') {
        const localPort = a4 === undefined || a4 === '' ? null : Number(a4);
        const udpMode = a5 === undefined ? 0 : Number(a5);
        if ((localPort !== null && !(Number.isInteger(localPort) && localPort > 0 && localPort < 65536)) || ![0, 1, 2].includes(udpMode)) return ERROR;
        const r = resolveThen(host, '+CIPSTART', (ip) => {
          openUdp(id, ip, port, localPort, udpMode);
          message(`${tag(id)}CONNECT`); line.final('OK');
        });
        return r ?? { result: null };
      }
      return ERROR;
    };

    const transmit = (l, bytes, to, onSent, onFail) => {
      const text = bytes.toString('latin1');
      bytesSent += bytes.length;
      sent.push({ link: l.id, bytes: bytes.length, text, us: Math.round(io.nowUs()) });
      io.emit('send', { link: l.id, bytes: bytes.length, text }); io.mark();
      if (l.udp) { const dst = to ?? l.remote; l.udp.send(bytes, dst.ip, dst.port); onSent?.(); return; }
      if (!l.conn.write(bytes, onSent)) onFail?.();
    };
    const cipsend = (cmd) => {
      if (cmd.op === '') {
        /* 透传（IS §5.2.6 执行命令）：只在 CIPMODE=1、单连接时可用 */
        if (!cur.cipmode || cur.mux || !links[0]) return ERROR;
        /* '>' 发出之后串口字节才是透传数据（命令行结尾的 LF 仍属于命令行） */
        const l = links[0];
        line.raw('\r\nOK\r\n>');
        soon(() => wire.whenQuiet(() => { if (links[0] === l) startPassthrough(l); }));
        return { result: null };
      }
      if (cmd.op !== '=') return undefined;
      const args = atArgs(cmd.args).map((a) => a.value);
      let id = 0;
      if (cur.mux) id = Number(args.shift());
      const [lenText, ip, portText] = args;
      const len = Number(lenText);
      const l = links[id];
      if (!l || l.pending || !(Number.isInteger(len) && len > 0 && len <= SEND_MAX)) return ERROR;
      let to = null;
      if (ip !== undefined) { const port = Number(portText); if (!l.udp || !IPV4.test(ip) || !(port > 0 && port < 65536)) return ERROR; to = { ip, port }; }
      line.raw('\r\nOK\r\n>');
      const body = Buffer.allocUnsafe(len);
      let bodyPos = 0;
      line.enterRaw((byte) => {
        body[bodyPos++] = byte;
        if (bodyPos < len) return true;
        const finish = (result) => { if (sending?.token === token) { sending = null; busyNoted = false; line.final(result); } };
        const token = {};
        sending = { id, token, fail: () => { busyNoted = false; line.final('ERROR'); } };
        transmit(l, body, to, () => finish({ text: 'SEND OK' }), () => finish('ERROR'));
        return false;
      });
      return { result: null };
    };
    const cipclose = (cmd) => {
      let ids;
      if (cmd.op === '') { if (cur.mux) return ERROR; ids = [0]; } else if (cmd.op === '=') {
        const id = Number(cmd.args);
        if (!cur.mux || !(Number.isInteger(id) && id >= 0 && id <= LINKS)) return ERROR;
        ids = id === LINKS ? [...links.keys()].filter((i) => links[i]) : [id];
      } else return undefined;
      const open = ids.filter((i) => links[i]);
      if (!open.length) return ERROR;
      /* UDP 与还在建连的连接立即结束；TCP 发 FIN，两个方向都关了才 CLOSED（附录 B），全部结束后 OK */
      soon(() => {
        let left = open.length;
        const one = () => { if (--left === 0) line.final('OK'); };
        for (const i of open) {
          const l = links[i];
          if (!l) { one(); continue; }
          if (l.udp || l.pending) { dropLink(i, `${tag(i)}CLOSED`); one(); continue; }
          l.onClosed = one;
          l.conn.close();
        }
      });
      return { result: null };
    };
    const cipstatus = (cmd) => {
      if (cmd.op !== '') return undefined;
      const stat = !joined ? 5 : linkCount() ? 3 : hadLinks ? 4 : 2;
      const rows = links.filter(Boolean).map((l) => `+CIPSTATUS:${l.id},"${l.type}","${l.remote.ip}",${l.remote.port},${l.localPort},${l.server ? 1 : 0}`);
      return done([`STATUS:${stat}`, ...rows]);
    };
    const cifsr = (cmd) => {
      if (cmd.op !== '') return undefined;
      if (!modeKnown()) { gap('the factory Wi-Fi mode is not in the manual and the firmware has not set it', { command: '+CIFSR' }); return SILENT; }
      const rows = [];
      if (cur.mode !== 1) rows.push(`+CIFSR:APIP,"${SOFTAP_IP}"`, `+CIFSR:APMAC,"${p.apMac.toLowerCase()}"`);
      if (hasStation()) {
        if (!joined) { gap('the station IP before joining is not described in the manual (IS §5.2.14: only a connected station has one)', { command: '+CIFSR' }); return SILENT; }
        rows.push(`+CIFSR:STAIP,"${joined.ip}"`, `+CIFSR:STAMAC,"${cur.mac}"`);
      }
      return done(rows);
    };
    const cipserver = (cmd) => {
      if (cmd.op !== '=') return undefined;
      const [modeText, portText] = atArgs(cmd.args).map((a) => a.value);
      const mode = Number(modeText); const port = portText === undefined ? SERVER_PORT : Number(portText);
      if (![0, 1].includes(mode) || !(Number.isInteger(port) && port > 0 && port < 65536)) return ERROR;
      if (mode === 0) { if (server) stack.unlisten(server.port); server = null; io.mark(); return OK; }
      if (!cur.mux) return ERROR;
      if (server) stack.unlisten(server.port);
      server = { port };
      stack.listen(port, (conn) => {
        const id = links.findIndex((l) => l === null);
        if (id < 0) { conn.abort(); return {}; }
        links[id] = { id, type: 'TCP', conn, remote: conn.remote, localPort: port, server: true };
        message(`${id},CONNECT`);
        io.emit('link', { id, open: true, type: 'TCP', remote: `${conn.remote.ip}:${conn.remote.port}`, server: true }); io.mark();
        return tcpHandlers(id);
      });
      io.mark();
      return OK;
    };
    const startPassthrough = (l) => {
      let buf = []; let flushTimer = null;
      const flush = () => {
        flushTimer = null;
        const chunk = Buffer.from(buf); buf = [];
        if (!chunk.length) return;
        /* IS §5.2.6：单独一包 "+++" 退出透传 */
        if (chunk.toString('latin1') === '+++') { passthrough = null; line.idle(); io.emit('passthrough', { active: false }); io.mark(); return; }
        if (links[l.id] === l) transmit(l, chunk, null);
      };
      passthrough = {
        id: l.id,
        byte(b) {
          buf.push(b);
          flushTimer?.();
          if (buf.length >= SEND_MAX) flush(); else flushTimer = later(PASSTHROUGH_GAP_US, flush);
        },
      };
      io.emit('passthrough', { active: true, link: l.id }); io.mark();
    };

    const setting = (key, values) => (cmd) => {
      const name = `+${key.toUpperCase()}`;
      if (cmd.op === '?') return done([`${name}:${cur[key]}`]);
      if (cmd.op !== '=') return undefined;
      const v = Number(cmd.args);
      if (!values.includes(v)) return ERROR;
      return v;
    };
    const commandsTable = {
      E: (cmd) => { const v = Number(cmd.args || 0); if (v > 1) return ERROR; line.settings.echo = v === 1; return OK; },
      /* OK 发完（端口安静）之后重启 */
      '+RST': (cmd) => { if (cmd.op !== '') return undefined; soon(() => wire.whenQuiet(() => restart())); return OK; },
      '+GMR': (cmd) => { if (cmd.op !== '') return undefined; if (p.version === null) { gap('AT+GMR version text: give parameter version', { command: '+GMR' }); return SILENT; } return done(p.version); },
      '+CWMODE': cwmode('+CWMODE', true), '+CWMODE_CUR': cwmode('+CWMODE_CUR', false), '+CWMODE_DEF': cwmode('+CWMODE_DEF', true),
      '+CWJAP': cwjap('+CWJAP', true), '+CWJAP_CUR': cwjap('+CWJAP_CUR', false), '+CWJAP_DEF': cwjap('+CWJAP_DEF', true),
      '+CWQAP': (cmd) => { if (cmd.op !== '') return undefined; if (leave()) message('WIFI DISCONNECT'); return OK; },
      '+CWAUTOCONN': (cmd) => { if (cmd.op !== '=') return undefined; const v = Number(cmd.args); if (v !== 0 && v !== 1) return ERROR; flash.autoconnect = v === 1; io.mark(); return OK; },
      '+CWDHCP': cwdhcp('+CWDHCP', true), '+CWDHCP_CUR': cwdhcp('+CWDHCP_CUR', false), '+CWDHCP_DEF': cwdhcp('+CWDHCP_DEF', true),
      '+CIPSTA': cipsta('+CIPSTA', true), '+CIPSTA_CUR': cipsta('+CIPSTA_CUR', false), '+CIPSTA_DEF': cipsta('+CIPSTA_DEF', true),
      '+CIPSTAMAC': cipstamac('+CIPSTAMAC', true), '+CIPSTAMAC_CUR': cipstamac('+CIPSTAMAC_CUR', false), '+CIPSTAMAC_DEF': cipstamac('+CIPSTAMAC_DEF', true),
      '+UART': uart('+UART', true), '+UART_CUR': uart('+UART_CUR', false), '+UART_DEF': uart('+UART_DEF', true),
      '+CIPMUX': (cmd) => {
        const v = setting('mux', [0, 1])(cmd);
        if (typeof v !== 'number') return v;
        if (linkCount() || server || (v === 1 && cur.cipmode)) return ERROR;
        cur.mux = v; io.mark(); return OK;
      },
      '+CIPMODE': (cmd) => {
        const v = setting('cipmode', [0, 1])(cmd);
        if (typeof v !== 'number') return v;
        if (v === 1 && (cur.mux || server)) return ERROR;
        cur.cipmode = v; io.mark(); return OK;
      },
      '+CIPDINFO': (cmd) => { const v = setting('dinfo', [0, 1])(cmd); if (typeof v !== 'number') return v; cur.dinfo = v; io.mark(); return OK; },
      '+CIPSTO': (cmd) => {
        if (cmd.op === '?') return done([`+CIPSTO:${cur.cipsto}`]);
        if (cmd.op !== '=') return undefined;
        const v = Number(cmd.args); if (!(Number.isInteger(v) && v >= 0 && v <= 7200)) return ERROR;
        cur.cipsto = v; io.mark(); return OK;
      },
      '+CIPSSLSIZE': (cmd) => { if (cmd.op !== '=') return undefined; const v = Number(cmd.args); if (!(v >= 2048 && v <= 4096)) return ERROR; cur.sslSize = v; return OK; },
      '+CIPSTART': cipstart, '+CIPSEND': cipsend, '+CIPCLOSE': cipclose, '+CIPSTATUS': cipstatus, '+CIFSR': cifsr, '+CIPSERVER': cipserver,
      '+CIPDOMAIN': (cmd) => {
        if (cmd.op !== '=') return undefined;
        const [name] = atArgs(cmd.args).map((a) => a.value);
        if (!name || !joined) return ERROR;
        if (apSubnetClash(joined.gateway)) return clash('+CIPDOMAIN', joined.gateway);
        soon(() => stack.resolve(name, (ip) => { if (ip === null) { line.urc('DNS Fail'); line.final('ERROR'); return; } line.urc(`+CIPDOMAIN:${ip}`); line.final('OK'); }));
        return { result: null };
      },
      '+PING': (cmd) => {
        if (cmd.op !== '=') return undefined;
        const [host] = atArgs(cmd.args).map((a) => a.value);
        if (!host || !joined) return ERROR;
        const r = resolveThen(host, '+PING', (ip) => stack.ping(ip, (us) => { line.urc(`+${Math.round(us / 1000)}`); line.final('OK'); }));
        return r ?? { result: null };
      },
    };

    const line = atCommandLine({
      write: (bytes) => wire(bytes),
      echo: (bytes) => wire(bytes),
      whenQuiet: (fn) => wire.whenQuiet(fn),
      commands: Object.fromEntries(Object.entries(commandsTable).map(([name, fn]) => [name, (cmd) => { commands++; return fn(cmd); }])),
      onUnknown: (cmd) => gap('command not modeled', { command: cmd.raw }),
      onLine: (textLine) => io.emit('command', { line: textLine }),
      /* 附录 B：处理上一条命令时又来了输入——发送中 busy s...，其余 busy p...；每次忙碌只报一次 */
      onBusy: () => { if (busyNoted) return; busyNoted = true; message(sending ? 'busy s...' : 'busy p...'); },
    });
    /* 每次异步命令结束（final）后允许下一次 busy 提示 */
    const final = line.final;
    line.final = (result) => { busyNoted = false; final(result); };

    const freshSettings = () => ({ mode: flash.mode, mac: flash.mac, dhcp: flash.dhcp, staticIp: flash.staticIp, mux: 0, cipmode: 0, dinfo: 0, cipsto: null, sslSize: null });
    const boot = () => {
      cur = freshSettings(); ready = false; passthrough = null; sending = null; busyNoted = false; hadLinks = false; server = null;
      line.settings.echo = true;
      if (wireBaud !== flash.baud) { wire.setBaud(flash.baud); wireBaud = flash.baud; }
      later(p.bootMs * 1000, () => {
        ready = true;
        message('ready');
        io.emit('ready', {}); io.mark();
        if (flash.autoconnect && flash.saved && hasStation()) {
          const failed = join(flash.saved.ssid, flash.saved.password);
          if (failed === null) { message('WIFI CONNECTED'); message('WIFI GOT IP'); }
        } else if (flash.autoconnect && flash.saved && !modeKnown()) gap('auto-connect on power-up depends on the Wi-Fi mode in flash, which is unknown: give parameter mode');
      });
    };
    const halt = () => {
      for (const cancel of [...timers]) cancel();
      wire.cancel();
      for (let id = 0; id < LINKS; id++) links[id] = null;
      if (server) stack.unlisten(server.port);
      stack.down(); air.leave(); joined = null; ready = false;
    };
    const restart = () => { halt(); io.emit('restart', {}); boot(); io.mark(); };
    boot();

    let hasPub = false; let lastPubConn = false; let lastPubIp = null; let lastPubLinks = -1; let lastPubSent = -1; let lastPubRecv = -1;
    const state = () => ({
      baud: wireBaud, ready, mode: cur.mode, connected: Boolean(joined), ip: joined?.ip ?? null,
      wifi: joined ? { ssid: joined.ssid, ip: joined.ip, gateway: joined.gateway, netmask: joined.netmask, mac: joined.mac } : null,
      links: linkCount(),
      connections: links.filter(Boolean).map((l) => ({ id: l.id, type: l.type, remote: `${l.remote.ip}:${l.remote.port}`, localPort: l.localPort, server: l.server })),
      server: server ? { port: server.port } : null,
      settings: { echo: line.settings.echo, mux: cur.mux, cipmode: cur.cipmode, dinfo: cur.dinfo, dhcp: cur.dhcp, staticIp: cur.staticIp, cipsto: cur.cipsto, passthrough: Boolean(passthrough) },
      flash: { baud: flash.baud, mode: flash.mode, saved: flash.saved ? { ssid: flash.saved.ssid } : null, autoconnect: flash.autoconnect, mac: flash.mac },
      bytesSent, bytesReceived, sent: sent.snapshot(), tls: tls.snapshot(), commands, unmodeled,
    });
    return {
      state,
      publish() {
        const connected = Boolean(joined);
        const ip = joined ? joined.ip : null;
        const openLinks = linkCount();
        if (hasPub && connected === lastPubConn && ip === lastPubIp && openLinks === lastPubLinks && bytesSent === lastPubSent && bytesReceived === lastPubRecv) return null;
        hasPub = true; lastPubConn = connected; lastPubIp = ip; lastPubLinks = openLinks; lastPubSent = bytesSent; lastPubRecv = bytesReceived;
        return { kind: 'wifi-module', data: { connected, ip, links: openLinks, bytesSent, bytesReceived } };
      },
      power: (on) => { halt(); if (on) boot(); io.mark(); },
    };
  },
};
