/**
 * [INPUT]: 依赖 ../reply 的 replyPort。依据 EAI《YDLIDAR GS2 开发手册》V1.6.1（2022-06-17）印刷页码：p.3 命令表与报文结构；p.4 地址 0x60、版本 0x62；p.5 参数 0x61；
 *          pp.6–7 扫描 0x63、停止 0x64、波特率 0x68（重启后生效）；pp.7–8 沿边模式 0x69（固定 10 Hz）、复位 0x67；p.9 距离与强度位；p.10 校验；p.15 上电不自动扫描、扫描中只能停止；
 *          数据手册 V1.6：p.4 量程 25–300 mm、测距频率 7.5–28 Hz；p.6 默认 921600。
 * [OUTPUT]: 对外提供 createGs2(io, scene)（{state, power, stopTimers}）与 gs2Problem（两项每台不同的参数的校验）。
 * [POS]: ./ydlidar.mjs 的 GS2 型号；线激光三角测距，160 点一帧，与旋转式型号的报文无关。只建模单机（地址 0x01），不建模级联与 OTA。
 *        避障模式的频率随场景在 7.5–28 Hz 间变化，手册没给算法，取下限 7.5 Hz。环境光（ENV）没有数据，发 0。160 点用同一个原始距离，未做手册 pp.8–10 的角度补偿逆运算。
 *        K、B、Bias 与版本、序列号每台不同，项目不给就不应答并计 unmodeled。重启耗时没给，应答发完即完成。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { replyPort } from '../reply.mjs';

const HEADER = 0xa5;
const HEADER_LENGTH = 4;
const ADDRESS = 0x01;
const POINTS = 160;
const CMD = { address: 0x60, params: 0x61, version: 0x62, scan: 0x63, stop: 0x64, reset: 0x67, baud: 0x68, edge: 0x69 };
const PER_UNIT = new Set([CMD.reset, CMD.edge]); // 只能发给确切地址的命令
const BAUDS = [230400, 512000, 921600, 1500000];
const EDGE_READ = 0xff;
const FRAME_HZ = { obstacle: 7.5, edge: 10 };
const le16 = (v) => [v & 0xff, (v >> 8) & 0xff];

const packet = (type, data = []) => {
  const body = [ADDRESS, type, ...le16(data.length), ...data];
  return [HEADER, HEADER, HEADER, HEADER, ...body, body.reduce((sum, v) => sum + v, 0) & 0xff];
};

const integers = (v, length, ranges) => Array.isArray(v) && v.length === length && v.every((x, i) => Number.isInteger(x) && x >= ranges(i)[0] && x <= ranges(i)[1]);
export function gs2Problem({ compensation, identity }) {
  if (compensation !== undefined && !integers(compensation, 5, (i) => (i < 4 ? [0, 65535] : [-128, 127]))) return 'compensation must be [K0, B0, K1, B1, Bias] as raw integers read from a real GS2 (four uint16 and one int8)';
  if (identity !== undefined && !integers(identity, 19, () => [0, 255])) return 'identity must be 19 bytes read from a real GS2 (3 version bytes and 16 serial number bytes)';
  return null;
}

export function createGs2(io, scene) {
  const { compensation, identity } = io.params;
  let baud = 921600; let nextBaud = baud; let edgeMode = 0; let scanning = false;
  let frames = 0; let sent = 0; let unmodeled = 0; let frame = [];
  const timers = new Set();
  const later = (us, fn) => { const cancel = io.after(us, () => { timers.delete(cancel); fn(); }); timers.add(cancel); return cancel; };
  const port = replyPort(io, baud, receive, later);
  const send = (bytes, done) => { sent += bytes.length; port.afterSent(bytes, done); };
  const note = (reason, command) => { unmodeled++; io.emit('unmodeled', { reason, command }); io.mark(); };

  let cancelFrame = null;
  const nextFrame = () => {
    cancelFrame = later(1e6 / (edgeMode ? FRAME_HZ.edge : FRAME_HZ.obstacle), () => {
      const point = le16((scene.intensity << 9) | scene.distance);
      const bytes = packet(CMD.scan, [0, 0, ...Array.from({ length: POINTS }, () => point).flat()]);
      port(bytes); frames++; sent += bytes.length;
      io.mark();
      nextFrame();
    });
  };
  const stop = () => { scanning = false; cancelFrame?.(); cancelFrame = null; };
  const answers = {
    [CMD.address]: () => send(packet(CMD.address)),
    [CMD.params]: () => (compensation ? send(packet(CMD.params, [...compensation.slice(0, 4).flatMap(le16), compensation[4] & 0xff])) : note('K, B and Bias differ per unit; give them in "compensation"', CMD.params)),
    [CMD.version]: () => (identity ? send(packet(CMD.version, identity)) : note('version and serial number differ per unit; give them in "identity"', CMD.version)),
    [CMD.scan]: () => { scanning = true; send(packet(CMD.scan)); nextFrame(); },
    [CMD.stop]: () => { stop(); send(packet(CMD.stop)); },
    [CMD.reset]: () => send(packet(CMD.reset), () => { stop(); edgeMode = 0; baud = nextBaud; port.setBaud(baud); io.mark(); }),
  };
  const withByte = {
    [CMD.baud]: (code) => { if (BAUDS[code] === undefined) return false; nextBaud = BAUDS[code]; send(packet(CMD.baud, [code])); return true; },
    [CMD.edge]: (mode) => { if (mode > 2 && mode !== EDGE_READ) return false; if (mode !== EDGE_READ) edgeMode = mode; send(packet(CMD.edge, [edgeMode])); return true; },
  };
  function execute([address, type, , , ...rest]) {
    const checksum = rest.pop();
    const sum = [address, type, ...le16(rest.length), ...rest].reduce((total, v) => total + v, 0) & 0xff;
    if (sum !== checksum) { note('wrong checksum: the manual does not give the reaction', type); return; }
    if (scanning && type !== CMD.stop) { note('only the stop command may be sent while scanning', type); return; }
    if (address !== (PER_UNIT.has(type) ? ADDRESS : 0)) { note('no unit at this address (a single GS2 is modeled)', type); return; }
    const known = rest.length === 1 ? withByte[type]?.(rest[0]) : rest.length === 0 && answers[type] ? (answers[type](), true) : false;
    if (!known) note('command, length or value not in the modeled command table', type);
    io.mark();
  }
  /* 四个 0xA5 之后收：地址、类型、长度（小端）、数据、校验 */
  function receive(byte) {
    if (frame.length < HEADER_LENGTH) { frame = byte === HEADER ? [...frame, byte] : []; return; }
    frame.push(byte);
    const body = frame.slice(HEADER_LENGTH);
    if (body.length < 4 || body.length < 5 + body[2] + (body[3] << 8)) return;
    frame = [];
    execute(body);
  }
  return {
    state: () => ({ model: 'gs2', baud, ...scene, frames, sent, unmodeled, scanning }),
    power(on) {
      for (const cancel of timers) cancel();
      timers.clear(); port.cancel(); stop(); frame = []; edgeMode = 0;
      if (!on) return;
      frames = 0; sent = 0; unmodeled = 0; baud = nextBaud; port.setBaud(baud);
    },
  };
}
