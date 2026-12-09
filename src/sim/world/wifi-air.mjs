/**
 * [INPUT]: 依赖端口的可选 wifiLink(config, onFrame)（esp-emu：固件自己是站点，关联与 DHCP 由模拟器内建软 AP 完成）。
 * [OUTPUT]: 对外提供 wifiAir(port) → {ap(config, onFrame) → send(frame)（send.power(on) 标出热点是否在发信标）, station(onFrame) → {join({ssid, password}), leave(), send(frame), lease()}}；
 *           MODULE_LEASE（模组站点拿到的地址，与 esp-emu 内建软 AP 相同）。
 * [POS]: sim/world 的 Wi-Fi 空口：一台 wifi-ap（虚拟局域网）与它的站点之间的以太网帧按目的 MAC 投递。站点有两种：
 *        - 固件自己（ESP32 族经端口的 wifiLink）：关联、四次握手与 DHCP 都在 esp-emu 的内建软 AP 里，密码错就真连不上；
 *        - 电路里的 Wi-Fi 模组（esp-at 这类 AT 固件模组，设备定义 provides: ['wifi']）：模组自己的协议栈只发以太网帧，关联与 DHCP 在这里完成，
 *          判据与 esp-emu 的软 AP 一致：SSID 相同、加密热点要口令相同（open 热点不看口令）；地址按 esp-emu README（Built-in DHCP server assigns 192.168.4.2, gateway 192.168.4.1，
 *          用户态网络 192.168.4.0/24）给出，wifi-ap 的 stationIp / gateway 参数可改（只作用于模组站点；esp-emu 的地址由模拟器定）。
 *          wpa3-sae 热点：模组（ESP8266）的 Wi-Fi 驱动没有 SAE，join 返回 {error: 'auth-unsupported'}，由模组决定怎样如实报告。
 *        热点与模组站点之间的帧在同一仿真时刻按发出顺序排队投递（不在发送方的调用栈里应答）；关联与 DHCP 在空口上不占仿真时间：没有可引用的时长，不取常数（模组按自己的应答规则回话）。
 *        热点断电（send.power(false)）：不再有信标，新的 join 得到 {error: 'no-ap'}；已关联的模组站点收不到帧也看不到断连，与 ESP 路径同一限制（wifi.mjs 的 FIXME）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* esp-emu 1.0.0 README（WiFi / Networking backends）：内建 DHCP 给站点 192.168.4.2、网关 192.168.4.1，网段 192.168.4.0/24 */
export const MODULE_LEASE = Object.freeze({ ip: '192.168.4.2', gateway: '192.168.4.1', netmask: '255.255.255.0' });

const hexNibble = (c) => (c <= 57 ? c - 48 : c <= 70 ? c - 55 : c - 87);
const parseMac = (text) => {
  const out = new Uint8Array(6);
  out[0] = (hexNibble(text.charCodeAt(0)) << 4) | hexNibble(text.charCodeAt(1));
  out[1] = (hexNibble(text.charCodeAt(3)) << 4) | hexNibble(text.charCodeAt(4));
  out[2] = (hexNibble(text.charCodeAt(6)) << 4) | hexNibble(text.charCodeAt(7));
  out[3] = (hexNibble(text.charCodeAt(9)) << 4) | hexNibble(text.charCodeAt(10));
  out[4] = (hexNibble(text.charCodeAt(12)) << 4) | hexNibble(text.charCodeAt(13));
  out[5] = (hexNibble(text.charCodeAt(15)) << 4) | hexNibble(text.charCodeAt(16));
  return out;
};
const isBroadcast = (b) => (b[0] & b[1] & b[2] & b[3] & b[4] & b[5]) === 0xff;
const sameMac = (a, b) => a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3] && a[4] === b[4] && a[5] === b[5];
const airs = new WeakMap();

export function wifiAir(port) {
  if (airs.has(port)) return airs.get(port);
  let ap = null; const stations = new Set();
  /* 热点与模组站点之间的帧排队投递（同一仿真时刻、按发出顺序）：两边都是同步应答的模型，直接调用会让一方在“发出”还没返回时就收到应答，
   * 重入它的发送状态（TCP 发送半边在发出一段之后才推进序号）；真实空口上帧也是一帧发完对方才收到 */
  const qFn = []; const qArg = []; let qHead = 0; let armed = false;
  const drain = () => {
    while (qHead < qFn.length) {
      const cb = qFn[qHead];
      const arg = qArg[qHead];
      qFn[qHead] = undefined;
      qArg[qHead++] = undefined;
      cb(arg);
    }
    qFn.length = 0;
    qArg.length = 0;
    qHead = 0;
    armed = false;
  };
  const post = (fn, arg) => {
    qFn.push(fn);
    qArg.push(arg);
    if (armed) return;
    armed = true;
    port.after(0, drain);
  };
  const toAp = (frame) => { if (ap?.up) ap.onFrame(frame); };
  const air = {
    ap(config, onFrame) {
      ap = { config, onFrame, up: true, engine: null };
      if (port.wifiLink) ap.engine = port.wifiLink(config, toAp);
      const send = (frame) => {
        if (!ap.up) return;
        if (stations.size === 0) { ap.engine?.(frame); return; }
        for (const s of stations) {
          if (s.macBytes && sameMac(frame, s.macBytes)) { post(s.onFrame, frame); return; }
        }
        if (isBroadcast(frame)) {
          for (const s of stations) if (s.macBytes) post(s.onFrame, frame);
        }
        ap.engine?.(frame);
      };
      send.power = (on) => { ap.up = on; };
      return send;
    },
    station(onFrame) {
      const st = { onFrame, mac: null, macBytes: null, lease: null };
      stations.add(st);
      return {
        /** 关联 + DHCP：成功 → {ip, gateway, netmask, dns}；失败 → {error: 'no-ap' | 'wrong-password' | 'auth-unsupported' | 'no-lease'} */
        join({ ssid, password, mac }) {
          st.lease = null; st.mac = null; st.macBytes = null;
          if (!ap?.up || ap.config.ssid !== ssid) return { error: 'no-ap' };
          if (ap.config.auth === 'wpa3-sae') return { error: 'auth-unsupported' };
          if (ap.config.auth !== 'open' && ap.config.password !== password) return { error: 'wrong-password' };
          const ip = ap.config.stationIp ?? MODULE_LEASE.ip;
          for (const s of stations) if (s !== st && s.lease?.ip === ip) return { error: 'no-lease' };
          const gateway = ap.config.gateway ?? MODULE_LEASE.gateway;
          /* DNS 服务器取网关：虚拟局域网在任何地址上回答 DNS（wifi.mjs），只要求包发得出去 */
          st.lease = { ip, gateway, netmask: MODULE_LEASE.netmask, dns: gateway };
          st.mac = mac.toLowerCase();
          st.macBytes = parseMac(st.mac);
          return { ...st.lease };
        },
        leave() { st.lease = null; st.mac = null; st.macBytes = null; },
        send(frame) { if (st.lease) post(toAp, Buffer.from(frame)); },
        lease: () => (st.lease ? { ...st.lease } : null),
      };
    },
  };
  airs.set(port, air);
  return air;
}
