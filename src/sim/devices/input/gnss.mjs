/**
 * [INPUT]: 依赖 ../define 的 int、num、oneOf、flag，core/errors 的 fail、EXIT。
 * [OUTPUT]: 对外提供 gnss（GNSS 定位模块，UART 输出 NMEA-0183）设备定义。
 * [POS]: sim/devices/input 的串口定位模块；模块只管发，按导航历元每秒一组标准 NMEA 语句（XOR 校验），场景量（位置、高度、速度、航向、卫星、DOP、UTC、是否定位）由参数与 set 给出。
 *        NEO-6M 依据 u-blox NEO-6 数据手册 GPS.G6-HW-09005-E（表 6：默认 9600 波特、GSV/RMC/GSA/GGA/GLL/VTG；1 Hz；热启动 1 s）
 *        与 u-blox 6 Receiver Description incl. Protocol Specification GPS.G6-SW-10018-F（NMEA 2.3、各语句字段与小数位、定位标志表、无效数据输出空字段、发送包 2 s 寿命）；
 *        手册没写的两处取自公开的实机抓包（forum.arduino.cc/t/neo-6m-v2-data-problem/659051）：每秒语句顺序 RMC、VTG、GGA、GSA、GSV、GLL，未定位时 DOP 输出 99.99。
 *        AT6558/AT6558R 依据中科微《CASIC 多模卫星导航接收机协议规范》两个版本（发送者标识 GP/BD/GN、字段格式、PCAS03 语句开关）：
 *        V3.6（2017，默认 NMEA 4.0，GSA/GSV 用各系统标识）对应 ATGM336H-5N 用户手册 v1.2（2016，AT6558，只写 NMEA0183）；
 *        V4.2.0.3（2020，默认 NMEA 4.1：GSA systemId、GSV signalId、RMC navStatus）对应 ATGM336H-5NR32-G 用户手册（AT6558R-G，写明 NMEA0183 4.1，GSV 默认 3 s 一次）。两份手册都是 9600 波特、1 Hz。
 *        规范没写出厂语句集：各型号取对应版本 PCAS03 示例里开着的标准语句（V3.6 不含 ZDA，V4.2.0.3 含 ZDA），按 PCAS03 字段顺序发；
 *        AT6558 这一组有实机佐证：tomverbeure.github.io/2023/07/09/TM4313-GPSDO-Teardown.html（ATGM332D，IC=AT6558-5N-31，SW=URANUS5 V5.3.0.0）
 *        每秒正是 GNGGA、GNGLL、GPGSA、BDGSA、GPGSV、BDGSV、GNRMC、GNVTG，没有 ZDA。NMEA 4.1 GSV 的 signalId 取 V4.2.0.3 唯一写出的 0（全部信号）。
 *        规范也没写未定位时的 DOP：取同一抓包，三个 DOP 都是 25.5（$GNGGA,,,,,,0,00,25.5,,,,,,*64、$GPGSA,A,1,,,,,,,,,,,,,25.5,25.5,25.5*02、$BDGSA,…,25.5,25.5,25.5*13），
 *        另见 github.com/345ljh/Cycling_Assistance_Release 的 STM32/Core/HAL/gps.c 注释里的离线抓包（$GNGGA,101755.000,,,,,0,00,25.5,,,,,,*7D、$GNGLL,,,,,101755.000,V,N*63）。
 *        定位等级按 u-blox 定位标志表：2D 与 3D 只差 GSA navMode；使用卫星 ≥4 颗为 3D、3 颗为 2D，更少即使 fix=true 也没有解。
 *        工作极限是数据：NEO-6M 只有默认 Portable 平台（u-blox 6 规格 Dynamic Platform Model 表：最高 12000 m、最快 310 m/s，校验高度与速度；
 *        数据手册表 2 的 50000 m / 500 m/s 注明假设 Airborne <4g 平台，要 UBX 切换，不建模），另有规格 A.3 默认 PDOP 掩码 25（§2.3：PDOP 低于掩码的解才标有效）；
 *        AT6558 取 ATGM336H-5N 手册 §2.6 的最大高度 18000 m、最大速度 515 m/s，AT6558R 手册没写，沿用，CASIC 没写 PDOP 掩码。
 *        高度（海拔）或速度超过任一项、或 PDOP 达到掩码，按 u-blox 定位标志表"有 GPS 解但超出限制"一栏输出（V、质量 0、navMode 1、模式 N），与无解相同；CASIC 没写超限行为，同样处理。
 *        u-blox 6 规格另两条默认行为也是数据：§2.5 速度低于 0.1 m/s 时航向冻结、RMC/VTG 不输出航向（§6 航迹过滤默认开；空航向的字段形状见
 *        mischianti.org "Arduino: manage GPS signal with GY NEO 6M" 的实机抓包 $GPRMC,…,1.314,,141022,,,A*72、$GPVTG,,T,,M,1.314,N,2.434,K,A*25）；
 *        §2.6.1 2D 定位时高度保持最后一次 3D 定位的值（还没有 3D 时取创建时的高度，即热启动记住的位置）。
 *        CASIC 两版规范的 RMC/VTG 示例在 0.009 节时仍输出航向 75.020/75.20，也没写 2D 高度，所以 AT6558/AT6558R 航向照发、2D 高度跟场景。
 *        格式差异全是数据（小数位取自各自手册的示例语句）；厂商私有语句（UBX、$PCAS、TXT）不在范围内，MCU 发来的字节只计数。
 *        set 改场景量，取值与参数同一规格，先全部校验再生效，非法值按用法错误失败、场景不变。
 *        天空是合成的：每个系统的卫星号从 1 起，均布在 45° 仰角圈上，载噪比取 cn0；不是星历轨道模型。
 *        tx/rx 按 MCU 视角接线（与 vc0706 相同）：rx 接模块 TXD（NMEA 输出），tx 接模块 RXD。
 * [UPDATE]: model=nmea 只按联调情景每秒发 GNGGA 和 GNRMC；不套用特定接收机、惯导或 RTK 行为。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { flag, int, num, oneOf, inputs, observe, observeInputs } from '../define.mjs';

const KMH_PER_KNOT = 1.852;
const KMH_PER_MS = 3.6;
/* m/s 门限换成 km/h 比较时的容差：0.1 m/s × 3.6 在浮点里不等于 0.36，恰好在门限上的输入不能被舍入误差推过去 */
const KMH_EPS = 1e-9;
const EPOCH_US = 1_000_000;
/* 两份手册的热启动首次定位都是 ≤1 s：上电 1 s 后的第一个整秒开始输出 */
const STARTUP_US = 1_000_000;
const SKY_ELEVATION = 45;
const GSA_SLOTS = 12;
const GSV_PER_MESSAGE = 4;
const MIN_USED_3D = 4;
const MIN_USED_2D = 3;
const BAUDS = [4800, 9600, 19200, 38400, 57600, 115200];

const GPS = { talker: 'GP', systemId: 1 };
const BDS = { talker: 'BD', systemId: 4 };

/* digits = 各字段小数位：time 秒、minutes 经纬度分、alt/sep 高度、dop、knots/kph 速度、rmcCourse/vtgCourse 航向
 * lifetimeUs = 语句生成后多久还没开始发就丢弃：u-blox 手册规定 2 s；CASIC 未规定，取一个历元，积压永远不超过一组
 * noFixDop = 未定位时的 DOP 字段（两家手册都没写，取实机抓包：u-blox 99.99、CASIC 25.5）
 * limits = 工作极限（海拔 m、速度 m/s，超出任一项报无解）与 PDOP 掩码（pdopMask，PDOP 不低于它报无解，null = 没有）：
 *          u-blox Portable 平台 12000 m / 310 m/s、默认 PDOP 掩码 25；ATGM336H-5N 手册 18000 m / 515 m/s、未写 PDOP 掩码
 * cogMinSpeedMs = 速度低于它时 RMC/VTG 航向输出空字段（u-blox §2.5 冻结门限 0.1 m/s；CASIC 示例低速照发，取 0）
 * hold2dAltitude = 2D 定位时高度保持最后一次 3D 的值（u-blox §2.6.1；CASIC 未写，跟场景） */
const UBLOX6 = {
  nmea41: false, systems: [GPS], maxUsed: 12, gsvEvery: 1, lifetimeUs: 2_000_000, noFixDop: '99.99',
  limits: { altitude: 12000, speedMs: 310, pdopMask: 25 }, cogMinSpeedMs: 0.1, hold2dAltitude: true,
  sentences: ['RMC', 'VTG', 'GGA', 'GSA', 'GSV', 'GLL'],
  digits: { time: 2, minutes: 5, alt: 1, sep: 1, dop: 2, knots: 3, kph: 3, rmcCourse: 2, vtgCourse: 2 },
};
const CASIC = {
  nmea41: false, systems: [GPS, BDS], maxUsed: 24, gsvEvery: 1, lifetimeUs: EPOCH_US, noFixDop: '25.5',
  limits: { altitude: 18000, speedMs: 515, pdopMask: null }, cogMinSpeedMs: 0, hold2dAltitude: false,
  sentences: ['GGA', 'GLL', 'GSA', 'GSV', 'RMC', 'VTG'],
  digits: { time: 3, minutes: 4, alt: 2, sep: 2, dop: 2, knots: 3, kph: 3, rmcCourse: 3, vtgCourse: 2 },
};
const MODELS = {
  // 通用串口联调，取场景给定定位状态。没有芯片工作上限、私有指令或卫星观测输出。
  nmea: {
    nmea41: false, systems: [GPS, BDS], maxUsed: 24, lifetimeUs: EPOCH_US, noFixDop: '99.9',
    limits: { altitude: Infinity, speedMs: Infinity, pdopMask: null }, cogMinSpeedMs: 0, hold2dAltitude: false,
    sentences: ['GGA', 'RMC'],
    digits: { time: 2, minutes: 4, alt: 1, sep: 1, dop: 1, knots: 2, rmcCourse: 2 },
  },
  'neo-6m': UBLOX6,
  at6558: CASIC,
  at6558r: { ...CASIC, nmea41: true, gsvEvery: 3, sentences: [...CASIC.sentences, 'ZDA'] },
};

/* UTC 时刻参数（只有本设备用，形状同 ../define 的规格）：ISO 8601、带 Z，如 "2026-01-01T00:00:00Z"；
 * 日历字段必须原样往返，2 月 30 日、24:00 这类会被 Date 顺延的写法不收 */
const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/;
const realUtc = (v) => ISO_UTC.test(v) && Number.isFinite(Date.parse(v)) && new Date(v).toISOString().slice(0, 19) === v.slice(0, 19);
const utcTime = (def) => ({ default: def, required: false, parse: String, check: realUtc, hint: 'ISO 8601 UTC, e.g. 2026-01-01T00:00:00Z', type: 'datetime', format: 'utc' });

const PARAMS = {
  model: oneOf(Object.keys(MODELS), 'neo-6m'), baud: { ...int(BAUDS[0], BAUDS[BAUDS.length - 1], 9600), check: (v) => BAUDS.includes(v), hint: BAUDS.join(' | ') },
  fix: flag(true), lat: num(-90, 90, 0), lon: num(-180, 180, 0), altitude: num(-1000, 50000, 0), geoid: num(-200, 200, 0),
  speed: num(0, 2000, 0), course: num(0, 359.99, 0), satellites: int(0, 24, 8), cn0: int(0, 99, 40),
  hdop: num(0.5, 99, 1), vdop: num(0.5, 99, 1.5), utc: utcTime('2026-01-01T00:00:00Z'),
};
const EPOCH_TIMING = { settleMs: EPOCH_US / 1000, settleDescription: 'Time to the next fix epoch once the receiver is ready; serial transmission time is additional.' };
const SET = inputs(PARAMS, {
  fix: [null, 'Allow a position fix when receiver limits are met.', EPOCH_TIMING],
  lat: ['°', 'Latitude, positive north.', EPOCH_TIMING], lon: ['°', 'Longitude, positive east.', EPOCH_TIMING],
  altitude: ['m', 'Altitude above mean sea level.', EPOCH_TIMING], geoid: ['m', 'Geoid separation.', EPOCH_TIMING],
  speed: ['km/h', 'Speed over ground.', EPOCH_TIMING], course: ['°', 'True course over ground.', EPOCH_TIMING],
  satellites: [null, 'Number of satellites in the scene.', EPOCH_TIMING], cn0: ['dB-Hz', 'Carrier-to-noise density.', EPOCH_TIMING],
  hdop: [null, 'Horizontal dilution of precision.', EPOCH_TIMING], vdop: [null, 'Vertical dilution of precision.', EPOCH_TIMING],
  utc: [null, 'Receiver UTC time, ISO 8601 with Z; setting it also realigns fix epochs.', EPOCH_TIMING],
});
const SCENE = Object.keys(SET);

/* ---------------- 字段编码 ---------------- */
const pad = (n, width) => String(n).padStart(width, '0');

/* 度 → d(d)dmm.mmmm：先按分的末位取整再拆度，进位不会出现 60 分 */
function angle(value, degWidth, decimals) {
  const scale = 10 ** decimals;
  const units = Math.round(Math.abs(value) * 60 * scale);
  const deg = Math.floor(units / (60 * scale));
  const minutes = units - deg * 60 * scale;
  return `${pad(deg, degWidth)}${pad(Math.floor(minutes / scale), 2)}.${pad(minutes % scale, decimals)}`;
}

const HEX_UPPER = Array.from({ length: 256 }, (_, i) => i.toString(16).toUpperCase().padStart(2, '0'));
const checksum = (body) => {
  let x = 0;
  for (let i = 0; i < body.length; i++) x ^= body.charCodeAt(i);
  return HEX_UPPER[x & 0xff];
};
const nmeaLine = (talker, type, fields) => { const body = `${talker}${type},${fields.join(',')}`; return `$${body}*${checksum(body)}`; };

const pdopOf = (scene) => Math.hypot(scene.hdop, scene.vdop);
/* 海拔或速度超过型号工作极限（恰好等于极限仍有效），或 PDOP 不低于掩码（u-blox §2.3："lie below"） */
function overLimit(profile, scene) {
  const { altitude, speedMs, pdopMask } = profile.limits;
  return scene.altitude > altitude || scene.speed > speedMs * KMH_PER_MS + KMH_EPS || (pdopMask !== null && pdopOf(scene) >= pdopMask);
}

/* 定位解：navMode 1 无解、2 为 2D、3 为 3D；没有解（含超出工作极限）就没有使用中的卫星 */
function solutionOf(profile, scene) {
  const usable = scene.fix && !overLimit(profile, scene) ? Math.min(scene.satellites, profile.maxUsed) : 0;
  const navMode = usable >= MIN_USED_3D ? 3 : usable >= MIN_USED_2D ? 2 : 1;
  return { navMode, used: navMode > 1 ? usable : 0 };
}

/* 合成天空：在视卫星轮流分给各系统，系统内卫星号 1..k，均布方位角 */
function skyOf(profile, scene, usedBudget) {
  const per = profile.systems.map(() => []);
  for (let i = 0; i < scene.satellites; i++) per[i % per.length].push(i);
  return profile.systems.map((system, s) => ({
    system,
    view: per[s].map((order, j) => ({ svid: j + 1, elevation: SKY_ELEVATION, azimuth: Math.round((360 * j) / per[s].length) % 360, cn0: scene.cn0, used: order < usedBudget })),
  }));
}

/* 一个历元的全部语句；无效数据按 u-blox 与 CASIC 共同的做法输出空字段，DOP 例外（未定位时填型号的 noFixDop）。
 * altitude = 本历元报出的海拔（u-blox 2D 时是保持值，见 create） */
function epochLines(profile, scene, utcSec, epochNo, altitude) {
  const d = profile.digits;
  const { navMode, used } = solutionOf(profile, scene); const ok = navMode > 1;
  /* 航向：速度低于冻结门限时 RMC/VTG 航向是空字段（恰好等于门限照发），VTG 的 T/M 单位照留 */
  const tracked = ok && scene.speed >= profile.cogMinSpeedMs * KMH_PER_MS - KMH_EPS;
  const course = (digits) => (tracked ? scene.course.toFixed(digits) : '');
  const at = new Date(utcSec * 1000);
  const time = `${pad(at.getUTCHours(), 2)}${pad(at.getUTCMinutes(), 2)}${pad(at.getUTCSeconds(), 2)}.${'0'.repeat(d.time)}`;
  const day = pad(at.getUTCDate(), 2); const month = pad(at.getUTCMonth() + 1, 2); const year = at.getUTCFullYear();
  const sky = skyOf(profile, scene, used);
  const usedBy = sky.filter((s) => s.view.some((v) => v.used));
  /* CASIC [1] 标识：只用一个系统定位用该系统标识，多系统联合或无解用 GN；单系统接收机永远是自己的标识。
   * 合成天空轮流分星，有解（≥3 颗）时两个系统都在用，所以多系统接收机眼下总是 GN */
  const talker = profile.systems.length === 1 ? profile.systems[0].talker : usedBy.length === 1 ? usedBy[0].system.talker : 'GN';
  const position = ok ? [angle(scene.lat, 2, d.minutes), scene.lat < 0 ? 'S' : 'N', angle(scene.lon, 3, d.minutes), scene.lon < 0 ? 'W' : 'E'] : ['', '', '', ''];
  const status = ok ? 'A' : 'V'; const mode = ok ? 'A' : 'N';
  const dop = (v) => (ok ? v.toFixed(d.dop) : profile.noFixDop);
  const pdop = pdopOf(scene);
  const knots = scene.speed / KMH_PER_KNOT;
  const lines = [];
  const sentences = profile.sentences;
  for (let si = 0; si < sentences.length; si++) {
    const type = sentences[si];
    switch (type) {
      case 'GGA':
        lines.push(nmeaLine(talker, type, [time, ...position, ok ? '1' : '0', pad(used, 2), dop(scene.hdop),
          ok ? altitude.toFixed(d.alt) : '', ok ? 'M' : '', ok ? scene.geoid.toFixed(d.sep) : '', ok ? 'M' : '', '', '']));
        break;
      case 'GLL':
        lines.push(nmeaLine(talker, type, [...position, time, status, mode]));
        break;
      /* 多系统联合时每个系统一句 GSA，DOP 都是联合解的；NMEA 4.1 用定位标识加 systemId，之前的版本用各系统标识 */
      case 'GSA':
        for (let k = 0; k < sky.length; k++) {
          const s = sky[k];
          const fields = new Array(profile.nmea41 ? 18 : 17);
          fields[0] = 'A'; fields[1] = String(navMode);
          let slot = 0;
          for (let j = 0; j < s.view.length && slot < GSA_SLOTS; j++) {
            if (s.view[j].used) fields[2 + slot++] = pad(s.view[j].svid, 2);
          }
          for (; slot < GSA_SLOTS; slot++) fields[2 + slot] = '';
          fields[14] = dop(pdop); fields[15] = dop(scene.hdop); fields[16] = dop(scene.vdop);
          if (profile.nmea41) fields[17] = String(s.system.systemId);
          lines.push(nmeaLine(profile.nmea41 ? talker : s.system.talker, type, fields));
        }
        break;
      case 'GSV':
        if (epochNo % profile.gsvEvery === 0) {
          for (let k = 0; k < sky.length; k++) {
            const s = sky[k];
            const view = s.view;
            const total = Math.max(1, Math.ceil(view.length / GSV_PER_MESSAGE));
            const totalStr = String(total);
            const viewLenStr = pad(view.length, 2);
            for (let m = 0; m < total; m++) {
              const fields = [totalStr, String(m + 1), viewLenStr];
              const start = m * GSV_PER_MESSAGE;
              const end = Math.min(view.length, start + GSV_PER_MESSAGE);
              for (let j = start; j < end; j++) {
                const v = view[j];
                fields.push(pad(v.svid, 2), pad(v.elevation, 2), pad(v.azimuth, 3), pad(v.cn0, 2));
              }
              if (profile.nmea41) fields.push('0');
              lines.push(nmeaLine(s.system.talker, type, fields));
            }
          }
        }
        break;
      case 'RMC': {
        const fields = [time, status, ...position, ok ? knots.toFixed(d.knots) : '', course(d.rmcCourse),
          `${day}${month}${pad(year % 100, 2)}`, '', '', mode];
        if (profile.nmea41) fields.push('V');
        lines.push(nmeaLine(talker, type, fields));
        break;
      }
      case 'VTG':
        lines.push(nmeaLine(talker, type, ok
          ? [course(d.vtgCourse), 'T', '', 'M', knots.toFixed(d.knots), 'N', scene.speed.toFixed(d.kph), 'K', mode]
          : ['', '', '', '', '', '', '', '', mode]));
        break;
      case 'ZDA':
        lines.push(nmeaLine(talker, type, [time, day, month, String(year), '00', '00']));
        break;
    }
  }
  return lines;
}

export const gnss = {
  type: 'gnss', needs: ['uart'], pins: ['tx', 'rx'], params: PARAMS, actions: ['set'],
  setParams: SET,
  observations: [...observeInputs(SET), ...observe({string: 'model', number: 'navMode epochs used heldAltitude bytes dropped received', boolean: 'overLimit', array: 'sentences'}, {heldAltitude: 'm', bytes: 'bytes'})],
  create(io) {
    const profile = MODELS[io.params.model];
    const byteUs = 1e7 / io.params.baud;
    const scene = Object.fromEntries(SCENE.map((k) => [k, io.params[k]]));
    let base = { utcMs: Date.parse(scene.utc), us: io.nowUs() };
    let readyAt = null; let epochAt = 0; let epochs = 0; let epochTimer = null; let lastUtc = null; let lastLines = [];
    let outbox = []; let outHead = 0; let line = null; let at = 0; let txTimer = null;
    const oneByte = [0];
    let sentBytes = 0; let dropped = 0; let received = 0;
    /* u-blox 2D 高度：最后一次 3D 历元的海拔；还没有 3D 时是创建时的海拔（热启动记住的位置）。和 UTC 一样跨断电保留（当作有备用电池） */
    let heldAltitude = scene.altitude;

    const wire = io.uart(io.params.baud, () => { received++; });

    /* 8N1 一字节 10 位；语句生成后超过 lifetimeUs 还没开始发就丢弃（已开始的那句发完） */
    const transmit = () => {
      txTimer = null;
      while (!line && outHead < outbox.length) {
        const next = outbox[outHead++];
        if (outHead === outbox.length) { outbox.length = 0; outHead = 0; }
        else if (outHead >= 32 && outHead * 2 >= outbox.length) { outbox = outbox.slice(outHead); outHead = 0; }
        if (io.nowUs() - next.born > profile.lifetimeUs) { dropped++; continue; }
        line = next.bytes; at = 0;
      }
      if (!line) return;
      oneByte[0] = line[at++];
      wire(oneByte); sentBytes++;
      if (at === line.length) line = null;
      txTimer = io.after(byteUs, transmit);
    };
    const send = (text) => {
      outbox.push({ bytes: Buffer.from(`${text}\r\n`, 'ascii'), born: io.nowUs() });
      if (!txTimer) transmit();
    };

    const utcMsAt = (us) => base.utcMs + (us - base.us) / 1000;
    const epoch = () => {
      epochTimer = null;
      const utcSec = Math.round(utcMsAt(epochAt) / 1000);
      const { navMode } = solutionOf(profile, scene);
      if (navMode === 3) heldAltitude = scene.altitude;
      const lines = epochLines(profile, scene, utcSec, epochs, profile.hold2dAltitude && navMode === 2 ? heldAltitude : scene.altitude);
      epochs++; lastUtc = new Date(utcSec * 1000).toISOString().replace('.000Z', 'Z'); lastLines = lines;
      for (const text of lines) send(text);
      io.emit('epoch', { utc: lastUtc, fix: navMode > 1, sentences: lines });
      schedule(epochAt + EPOCH_US);
    };
    const schedule = (due) => { epochAt = due; epochTimer = io.after(Math.max(0, due - io.nowUs()), epoch); };
    /* 历元落在 UTC 整秒上：从 earliest 起（inclusive 时含当刻）的第一个整秒 */
    const alignFrom = (earliest, inclusive) => {
      const frac = ((utcMsAt(earliest) % 1000) + 1000) % 1000;
      const onSecond = frac < 1e-3 || 1000 - frac < 1e-3;
      epochTimer?.();
      schedule(earliest + (onSecond ? (inclusive ? 0 : EPOCH_US) : (1000 - frac) * 1000));
    };
    const stop = () => { epochTimer?.(); txTimer?.(); epochTimer = null; txTimer = null; outbox = []; outHead = 0; line = null; readyAt = null; };
    /* readyAt = 本次上电热启动结束的时刻；之前不出任何历元 */
    const start = () => { epochs = 0; readyAt = io.nowUs() + STARTUP_US; alignFrom(readyAt, true); };
    start();

    /* set 与参数同一规格：先全部校验再生效，任何一项非法都按用法错误失败、场景不变 */
    const sceneValue = (key, raw) => {
      const spec = PARAMS[key];
      const value = spec.parse(raw);
      if (!spec.check(value)) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (gnss): set ${key} = ${JSON.stringify(raw)} is invalid (${spec.hint})`, { exit: EXIT.USAGE });
      return value;
    };

    return {
      state: () => {
        const { navMode, used } = solutionOf(profile, scene);
        return {
          model: io.params.model, ...scene, utc: lastUtc, epochs, navMode, used, overLimit: overLimit(profile, scene),
          heldAltitude: profile.hold2dAltitude ? heldAltitude : null, bytes: sentBytes, dropped, received, sentences: lastLines,
        };
      },
      power: (on) => { stop(); if (on) start(); },
      actions: {
        set: (a) => {
          Object.assign(scene, Object.fromEntries(SCENE.filter((key) => a[key] !== undefined).map((key) => [key, sceneValue(key, a[key])])));
          if (a.utc === undefined) return;
          /* 改时钟：之后的历元对齐新时钟的整秒，但不早于热启动结束；断电时只记下时钟，上电再排 */
          base = { utcMs: Date.parse(scene.utc), us: io.nowUs() };
          if (readyAt === null) return;
          const now = io.nowUs();
          alignFrom(Math.max(now, readyAt), now < readyAt);
        },
      },
    };
  },
};
