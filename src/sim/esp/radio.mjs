/**
 * [INPUT]: 无依赖；原因码与认证方式取自 ESP-IDF 公开头文件 esp_wifi_types_generic.h（wifi_err_reason_t、wifi_auth_mode_t，Apache-2.0）。
 * [OUTPUT]: 对外提供 RadioFacts（port.radio，onSoftAp：AP 凭据 / 启动 / 停止 / 站点握手完成与离开同时交给 port.softAp；onSta：STA 凭据与关联事件订阅）：fact(payload) 收下替身的 V 帧，report() → {credentials（含 unchanged：与驱动当前配置相同）, station, softAp（started / active 与固件配的热点名）}；wifiReasonName(code)、wifiAuthName(mode)、apParamsFor(credential)、credentialMatchesAp(credential, ap)、attachWifiProbe({port, circuit, settleMs?})（Wi-Fi 凭据对齐探测提前结束，stoppedBy 'wifi-probe'）。
 * [POS]: sim/esp 的射频事实；固件真正交给 Wi-Fi 驱动的凭据、驱动发出的关联 / 断开 / 拿到 IP 事件，按发生顺序整理成结果里的 radio.wifi。
 *        事实来自固件自己的驱动调用与事件，不是从主机侧猜：SSID 不匹配、口令错、没开 Wi-Fi，结果里看得到原因码（NO_AP_FOUND、AUTH_FAIL……）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* wifi_err_reason_t：数值 → 名字（去掉 WIFI_REASON_ 前缀）；表外的值如实给 REASON_<n> */
const REASONS = {
  1: 'UNSPECIFIED', 2: 'AUTH_EXPIRE', 3: 'AUTH_LEAVE', 4: 'DISASSOC_DUE_TO_INACTIVITY', 5: 'ASSOC_TOOMANY', 6: 'CLASS2_FRAME_FROM_NONAUTH_STA', 7: 'CLASS3_FRAME_FROM_NONASSOC_STA',
  8: 'ASSOC_LEAVE', 9: 'ASSOC_NOT_AUTHED', 10: 'DISASSOC_PWRCAP_BAD', 11: 'DISASSOC_SUPCHAN_BAD', 12: 'BSS_TRANSITION_DISASSOC', 13: 'IE_INVALID', 14: 'MIC_FAILURE',
  15: '4WAY_HANDSHAKE_TIMEOUT', 16: 'GROUP_KEY_UPDATE_TIMEOUT', 17: 'IE_IN_4WAY_DIFFERS', 18: 'GROUP_CIPHER_INVALID', 19: 'PAIRWISE_CIPHER_INVALID', 20: 'AKMP_INVALID',
  21: 'UNSUPP_RSN_IE_VERSION', 22: 'INVALID_RSN_IE_CAP', 23: '802_1X_AUTH_FAILED', 24: 'CIPHER_SUITE_REJECTED', 25: 'TDLS_PEER_UNREACHABLE', 26: 'TDLS_UNSPECIFIED',
  27: 'SSP_REQUESTED_DISASSOC', 28: 'NO_SSP_ROAMING_AGREEMENT', 29: 'BAD_CIPHER_OR_AKM', 30: 'NOT_AUTHORIZED_THIS_LOCATION', 31: 'SERVICE_CHANGE_PERCLUDES_TS',
  32: 'UNSPECIFIED_QOS', 33: 'NOT_ENOUGH_BANDWIDTH', 34: 'MISSING_ACKS', 35: 'EXCEEDED_TXOP', 36: 'STA_LEAVING', 37: 'END_BA', 38: 'UNKNOWN_BA', 39: 'TIMEOUT',
  46: 'PEER_INITIATED', 47: 'AP_INITIATED', 48: 'INVALID_FT_ACTION_FRAME_COUNT', 49: 'INVALID_PMKID', 50: 'INVALID_MDE', 51: 'INVALID_FTE',
  67: 'TRANSMISSION_LINK_ESTABLISH_FAILED', 68: 'ALTERATIVE_CHANNEL_OCCUPIED',
  200: 'BEACON_TIMEOUT', 201: 'NO_AP_FOUND', 202: 'AUTH_FAIL', 203: 'ASSOC_FAIL', 204: 'HANDSHAKE_TIMEOUT', 205: 'CONNECTION_FAIL', 206: 'AP_TSF_RESET', 207: 'ROAMING',
  208: 'ASSOC_COMEBACK_TIME_TOO_LONG', 209: 'SA_QUERY_TIMEOUT', 210: 'NO_AP_FOUND_W_COMPATIBLE_SECURITY', 211: 'NO_AP_FOUND_IN_AUTHMODE_THRESHOLD', 212: 'NO_AP_FOUND_IN_RSSI_THRESHOLD',
};
export const wifiReasonName = (code) => REASONS[code] ?? `REASON_${code}`;

/* wifi_auth_mode_t 的枚举顺序（WIFI_AUTH_ 前缀去掉、小写） */
const AUTH_MODES = ['open', 'wep', 'wpa-psk', 'wpa2-psk', 'wpa-wpa2-psk', 'wpa2-enterprise', 'wpa3-psk', 'wpa2-wpa3-psk', 'wapi-psk', 'owe', 'wpa3-ent-192',
  'wpa3-ext-psk', 'wpa3-ext-psk-mixed-mode', 'dpp', 'wpa3-enterprise', 'wpa2-wpa3-enterprise', 'wpa-enterprise'];
export const wifiAuthName = (mode) => AUTH_MODES[mode] ?? `auth-${mode}`;

/* 站点的认证门槛 → 能让它连上的 wifi-ap auth 取值（wifi-ap 只模型化 open / wpa2-psk / wpa2-wpa3 / wpa3-sae）；门槛是“最低接受”，取满足门槛的最弱一档 */
const AP_AUTH_FOR_THRESHOLD = {
  open: 'wpa2-psk', wep: 'wpa2-psk', 'wpa-psk': 'wpa2-psk', 'wpa2-psk': 'wpa2-psk', 'wpa-wpa2-psk': 'wpa2-psk',
  'wpa2-wpa3-psk': 'wpa2-wpa3', 'wpa3-psk': 'wpa3-sae', 'wpa3-ext-psk': 'wpa3-sae', 'wpa3-ext-psk-mixed-mode': 'wpa3-sae',
};

/** STA 凭据 → 可以原样交给 wifi-ap 的 {ssid, password, auth}；门槛是企业级 / WAPI / OWE 这类 wifi-ap 不模型化的方式时返回 null。 */
export function apParamsFor({ ssid, password, auth }) {
  if (!password) return auth === 'open' ? { ssid, password: '', auth: 'open' } : null;
  const apAuth = AP_AUTH_FOR_THRESHOLD[auth];
  return apAuth ? { ssid, password, auth: apAuth } : null;
}

/** STA 凭据与虚拟 wifi-ap 配置是否匹配（SSID 相同；open 热点要求无口令，其余要求口令相同）。 */
export function credentialMatchesAp(cred, ap) {
  return Boolean(cred && ap && ap.ssid === cred.ssid && (ap.auth === 'open' ? !cred.password : ap.password === cred.password));
}

const KIND = { CREDENTIALS: 0, STA_START: 1, STA_CONNECTED: 2, STA_DISCONNECTED: 3, GOT_IP: 4, AP_START: 5, AP_STATION: 6, AP_STOP: 7, AP_STATION_LEFT: 8 };
const HEX_BYTE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const utf8Slice = (buf, start, end) => (Buffer.isBuffer(buf) ? buf.toString('utf8', start, end) : Buffer.from(buf.subarray(start, end)).toString('utf8'));
const macAt = (buf, off) => `${HEX_BYTE[buf[off]]}:${HEX_BYTE[buf[off + 1]]}:${HEX_BYTE[buf[off + 2]]}:${HEX_BYTE[buf[off + 3]]}:${HEX_BYTE[buf[off + 4]]}:${HEX_BYTE[buf[off + 5]]}`;

export class RadioFacts {
  /* onSoftAp：与固件软 AP 有关的事实同时交给 ./softap-peer（虚拟手机据此判断能不能用这条链路） */
  constructor({ nowUs, onSoftAp = () => {} }) {
    this.nowUs = nowUs; this.onSoftAp = onSoftAp; this.staListeners = [];
    this.credentials = []; this.attempts = []; this.staStarted = false; this.ip = null; this.apStarted = false; this.apActive = false; this.apStations = [];
  }

  onSta(listener) { this.staListeners.push(listener); }

  /* 同样的结果连续出现（驱动的重连循环）合成一条，带次数与首末时刻 */
  outcome(entry) {
    const us = Math.round(this.nowUs()); const last = this.attempts.at(-1);
    if (last && last.ssid === entry.ssid && last.ok === entry.ok && last.reasonCode === entry.reasonCode) { last.count++; last.lastUs = us; return; }
    this.attempts.push({ ...entry, count: 1, firstUs: us, lastUs: us });
  }

  credential(p, off = 0) {
    const iface = p[off] ? 'ap' : 'sta'; const auth = wifiAuthName(p[off + 1]);
    const ssidLen = p[off + 2];
    const ssid = utf8Slice(p, off + 3, off + 3 + ssidLen);
    const at = off + 3 + ssidLen;
    const passLen = p[at];
    const password = utf8Slice(p, at + 1, at + 1 + passLen);
    const unchanged = p[at + 1 + passLen] === 1;
    if (iface === 'ap') this.onSoftAp({ kind: 'config', ssid, password, auth });
    const last = this.credentials.at(-1);
    if (last && last.interface === iface && last.ssid === ssid && last.password === password && last.auth === auth) return;
    const entry = { interface: iface, ssid, password, auth, unchanged, us: Math.round(this.nowUs()), ...(iface === 'sta' ? { wifiAp: apParamsFor({ ssid, password, auth }) } : {}) };
    this.credentials.push(entry);
    if (iface === 'sta' && this.staListeners.length) {
      for (const listener of this.staListeners) listener({ kind: 'credentials', credential: entry });
    }
  }

  fact(p) {
    switch (p[0]) {
      case KIND.CREDENTIALS: return this.credential(p, 1);
      case KIND.STA_START: this.staStarted = true; return undefined;
      case KIND.STA_CONNECTED: {
        const entry = { ssid: utf8Slice(p, 4, 4 + p[3]), ok: true, channel: p[1], auth: wifiAuthName(p[2]) };
        this.outcome(entry);
        if (this.staListeners.length) {
          for (const listener of this.staListeners) listener({ kind: 'sta-connected', ...entry });
        }
        return undefined;
      }
      case KIND.STA_DISCONNECTED: {
        this.ip = null;
        const reasonCode = p[1] | (p[2] << 8);
        return this.outcome({ ssid: utf8Slice(p, 5, 5 + p[4]), ok: false, reasonCode, reason: wifiReasonName(reasonCode) });
      }
      case KIND.GOT_IP: this.ip = `${p[1]}.${p[2]}.${p[3]}.${p[4]}`; return undefined;
      case KIND.AP_START: this.apStarted = true; this.apActive = true; return this.onSoftAp({ kind: 'start' });
      case KIND.AP_STOP: this.apActive = false; return this.onSoftAp({ kind: 'stop' });
      case KIND.AP_STATION: {
        const m = macAt(p, 1);
        this.apStations.push(m);
        return this.onSoftAp({ kind: 'joined', mac: m });
      }
      case KIND.AP_STATION_LEFT: return this.onSoftAp({ kind: 'left', mac: macAt(p, 1) });
      default: return undefined;
    }
  }

  report() {
    return {
      credentials: this.credentials,
      station: { started: this.staStarted, attempts: this.attempts, ip: this.ip },
      /* ssid：固件给软 AP 配的热点名；清掉配置（Arduino APClass::clear()，WiFiManager 关门户时就这样）给的是空 SSID，那不是热点名，不覆盖 */
      softAp: { started: this.apStarted, active: this.apActive, ssid: this.credentials.filter((c) => c.interface === 'ap' && c.ssid).at(-1)?.ssid ?? null, stations: this.apStations },
    };
  }
}

/* Wi-Fi 对齐探测提前结束（simulate 的 wifiProbe 选项）：
 * - STA 凭据匹配任一电路 wifi-ap，或驱动报告 STA_CONNECTED → 立即 port.stop('wifi-probe')；
 * - STA 凭据不匹配（或电路无 wifi-ap）→ 排 settleMs 虚拟定时器；窗口内收到更新的 STA 凭据时至多重置一次（覆盖多 SSID 回退），到期即停；
 * - 空 SSID（驱动清空配置）不触发；全程无 STA 凭据时照常跑满 duration。 */
export function attachWifiProbe({ port, circuit, settleMs = 150 }) {
  if (!port?.radio) return;
  const aps = (circuit?.devices ?? []).filter((d) => d.type === 'wifi-ap').map((d) => d.params);
  const settleUs = Math.round(settleMs * 1000);
  let cancelTimer = null;
  let resetUsed = false;
  const stopNow = () => {
    cancelTimer?.();
    cancelTimer = null;
    port.stop('wifi-probe');
  };
  port.radio.onSta((ev) => {
    if (port.stopped) return;
    if (ev.kind === 'sta-connected') { stopNow(); return; }
    if (ev.kind !== 'credentials' || !ev.credential.ssid) return;
    if (aps.some((ap) => credentialMatchesAp(ev.credential, ap))) { stopNow(); return; }
    if (settleUs <= 0) { stopNow(); return; }
    if (!cancelTimer) {
      cancelTimer = port.after(settleUs, () => { cancelTimer = null; port.stop('wifi-probe'); });
    } else if (!resetUsed) {
      resetUsed = true;
      cancelTimer();
      cancelTimer = port.after(settleUs, () => { cancelTimer = null; port.stop('wifi-probe'); });
    }
  });
}
