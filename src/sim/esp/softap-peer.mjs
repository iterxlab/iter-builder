/**
 * [INPUT]: 依赖端口的仿真时钟（nowUs）；固件软 AP 的事实来自替身的 V 帧（./radio 转来：AP 凭据、启动 / 停止、站点握手完成 / 离开），数据帧来自替身的 n / m 帧（./hostlink）。
 * [OUTPUT]: 对外提供 SoftApPeer（port.softAp）：attach(client) → {send(frame)}（虚拟手机 wifi-client 挂上来，同一时刻只有一台）、ap()（固件软 AP 此刻的事实）、
 *           poll()（m 帧的回复）、fromFirmware(frame)（n 帧拼好的以太网帧）、radio(event)（V 帧里与软 AP 有关的事实）、reset()（固件重启 / 断电：软 AP 与站点作废、待发帧丢弃）。
 * [POS]: sim/esp 里固件软 AP 与虚拟手机之间的链路。关联、认证与四次握手由 esp-emu 内建客户端与固件自己的认证者完成，这里只认握手结果（驱动发出的 AP_STACONNECTED），
 *        不替任何一方判断口令；数据帧在替身那边由驱动的 AP 接口收发（FIXME 与缘由见 firmware/esp32_shim.cpp 的“固件软 AP 的数据面”）。
 *        帧按到达顺序排队，替身的轮询任务每次取一帧；没有虚拟手机时 poll 回 0，替身的轮询任务退出。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { EXIT, fail } from '../../core/errors.mjs';

/* m 帧回复的首字节（与 esp32_shim.cpp 的 apNetPump 相同） */
const POLL = { NO_PEER: 0, IDLE: 1, FRAME: 2 };
const NO_PEER_REPLY = [POLL.NO_PEER];
const IDLE_REPLY = [POLL.IDLE];
const HEX_LOWER = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const isGroup = (frame) => (frame[0] & 1) === 1;
const macText = (b) => `${HEX_LOWER[b[0]]}:${HEX_LOWER[b[1]]}:${HEX_LOWER[b[2]]}:${HEX_LOWER[b[3]]}:${HEX_LOWER[b[4]]}:${HEX_LOWER[b[5]]}`;

function parseMacBytes(mac) {
  if (typeof mac !== 'string' || mac.length !== 17) return null;
  const out = new Uint8Array(6);
  for (let i = 0; i < 6; i++) {
    const off = i * 3;
    if (i > 0 && mac.charCodeAt(off - 1) !== 58) return null;
    const v = parseInt(mac.slice(off, off + 2), 16);
    if (!Number.isFinite(v)) return null;
    out[i] = v;
  }
  return out;
}

export class SoftApPeer {
  constructor({ nowUs }) {
    this.nowUs = nowUs;
    this.client = null; this.queue = []; this.qHead = 0;
    this.state = { config: null, started: false, active: false, stations: new Set() };
    this._singleMac = null;
    /* 引擎在虚拟手机挂上时得到它的配置（esp-emu：客户端加入固件热点用的口令） */
    this.onAttach = null;
  }

  _syncSingleMac() {
    const st = this.state.stations;
    this._singleMac = st.size === 1 ? parseMacBytes(st.values().next().value) : null;
  }

  /** 虚拟手机挂上：client = {config: {ssid, password}, onFrame(frame), onChange(ap)}；返回发帧口（排队等替身取） */
  attach(client) {
    if (this.client) throw fail('SIM_CIRCUIT_INVALID', 'only one wifi-client can join the firmware soft AP: esp-emu has one built-in station', { exit: EXIT.USAGE, fix: 'keep one wifi-client in the circuit' });
    this.client = client;
    this.onAttach?.(client.config);
    return {
      send: (frame) => {
        const out = Buffer.allocUnsafe(frame.length + 1);
        out[0] = POLL.FRAME;
        out.set(frame, 1);
        this.queue.push(out);
      },
    };
  }

  /** 固件软 AP 此刻的事实：固件交给驱动的 AP 凭据、是否在发信标、已完成握手的站点 MAC */
  ap() {
    const { config, started, active, stations } = this.state;
    return { ssid: config?.ssid ?? null, password: config?.password ?? null, auth: config?.auth ?? null, started, active, stations: [...stations] };
  }

  poll() {
    if (!this.client) return NO_PEER_REPLY;
    const len = this.queue.length;
    if (this.qHead >= len) return IDLE_REPLY;
    const frame = this.queue[this.qHead];
    this.queue[this.qHead++] = undefined;
    if (this.qHead === len) { this.queue.length = 0; this.qHead = 0; }
    else if (this.qHead >= 64 && this.qHead * 2 >= len) { this.queue = this.queue.slice(this.qHead); this.qHead = 0; }
    return frame;
  }

  fromFirmware(frame) {
    if (!this.client) return;
    if (!isGroup(frame)) {
      const m = this._singleMac;
      if (m !== null) {
        if (frame[0] !== m[0] || frame[1] !== m[1] || frame[2] !== m[2] || frame[3] !== m[3] || frame[4] !== m[4] || frame[5] !== m[5]) return;
      } else if (this.state.stations.size === 0 || !this.state.stations.has(macText(frame))) {
        return;
      }
    }
    this.client.onFrame(frame);
  }

  /** V 帧里与软 AP 有关的事实：{kind: 'config', ssid, password, auth} | 'start' | 'stop' | {kind: 'joined' | 'left', mac} */
  radio(event) {
    const s = this.state;
    if (event.kind === 'config') { if (event.ssid) s.config = { ssid: event.ssid, password: event.password, auth: event.auth }; }
    else if (event.kind === 'start') { s.started = true; s.active = true; }
    else if (event.kind === 'stop') { s.active = false; s.stations.clear(); this._singleMac = null; this.queue.length = 0; this.qHead = 0; }
    else if (event.kind === 'joined') { s.stations.add(event.mac); this._syncSingleMac(); }
    else if (event.kind === 'left') { s.stations.delete(event.mac); this._syncSingleMac(); }
    else return;
    this.client?.onChange(this.ap(), event);
  }

  /** 固件重启或断电：驱动的软 AP 与它的站点都没了，没取走的帧作废（新的一次启动不会收到上一次的帧） */
  reset() {
    this.state = { config: null, started: false, active: false, stations: new Set() };
    this._singleMac = null;
    this.queue.length = 0; this.qHead = 0;
    this.client?.onChange(this.ap(), { kind: 'reset' });
  }
}
