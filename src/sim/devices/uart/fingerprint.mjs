/**
 * [INPUT]: 依赖 ../define 的 chipsByParam、int、oneOf、text、inputs、observe、observeInputs、publishes。
 * [OUTPUT]: 对外提供 fingerprint（EF01 包协议的指纹模组：AS608、ZW111）设备定义、FINGERPRINT（指令码、确认码、包标识）、FINGERPRINT_SOURCES 与 fingerprintPacket(pid, payload, address)。
 * [POS]: sim/devices/uart 的指纹模组：模组内有图像缓冲 ImageBuffer、两个特征缓冲 CharBuffer1/2 与按页号存放的指纹库；
 *        “手指”是场景给出的名字（set finger），特征与模板就是这个名字——同名即同一根手指，不建模图像与特征值本身。
 *        依据（逐型号来源见 FINGERPRINT_SOURCES）：
 *        - 包格式（ATK-AS608 用户手册 §2.4.1、§2.6）：包头 EF01、4 字节芯片地址（缺省 FFFFFFFF；§2.3“数据包的地址域必须与该地址相配，命令包/数据包才被系统接收”，
 *          所以地址不符的包不应答）、包标识（01 命令、02 数据、08 结束、07 应答）、2 字节包长度（= 内容 + 2 字节校验和）、内容、
 *          2 字节校验和（从包标识至校验和之间所有字节之和，低 16 位），大端。校验和错的命令包回确认码 01（收包有错）。
 *        - 指令：ATK-AS608 指令表列 01 GetImage、02 GenChar、03 Match、04 Search、05 RegModel、06 StoreChar、0C DeletChar、0D Empty、0E WriteReg、
 *          0F ReadSysPara、1B HighSpeedSearch、1D ValidTempleteNum；07 LoadChar、12 SetPwd、13 VfyPwd、15 SetAdder、1F ReadIndexTable 取自 Hi-Link 指纹模组用户手册 1.4
 *          §3.3.1 / §3.5（同一 EF01 协议、同一指令码，Grow R307 手册也列 07/0C/0D）。WriteReg 寄存器 4 波特率系数 N（1..12）、5 安全等级（1..5）、6 数据包大小（0..3）。
 *        - 确认码（ATK-AS608 §2.5）：00 成功、01 收包错、02 无手指、06 图像太乱、07 特征点太少、08 不匹配、09 没搜到、0A 合并失败、0B 页号超出指纹库、
 *          0C 读模板出错或无效、10 删除失败、13 口令不正确、15 缓冲区内没有有效原始图、1A 寄存器序号有误。
 *        - ReadSysPara 16 字节：AS608 自己的布局没有取得，按 Grow R307 用户手册 1.20 的 PS_ReadSysPara（状态寄存器、系统识别码 0x0009、指纹库大小、安全等级、
 *          设备地址、数据包大小 0..3、波特率系数 N）；Adafruit_Fingerprint 2.1.4 的 getParameters() 也按此读。状态寄存器固定回 0（忙/通过/口令/图像有效位不建模）。
 *        - 口令（§2.3）：缺省 0 时不要求验证；口令被改过后第一条指令必须是 VfyPwd，“只有口令验证通过后，芯片才接收其它指令”——此前的其余指令不应答（计 ignored）。
 *        - 时间（ATK-AS608 表 1.1）：图像处理 < 0.4 s、搜索 < 0.3 s、上电约 0.1 s 初始化。参数 processMs（缺省 400，GenImg/GenChar/RegModel/StoreChar/LoadChar/删除）、
 *          searchMs（缺省 300）取上限；上电后 bootMs（缺省 100）内不收命令（计 ignored）。其余指令 1 ms 内应答（手册没给）。
 *        - WAK 引脚（表 2.1.1“感应信号输出，默认高电平有效”）：可选接线，有手指时输出高、没有时输出低。
 *        取舍（依赖真实图像或手册没写）：
 *        - 匹配得分：真片得分随两枚图像变化，没有可推导的值；同名手指的得分取参数 matchScore，不同名为 0。
 *        - 图像质量由场景给出（set image：good / messy / few-features），对应 GenChar 的 00 / 06 / 07。
 *        - UpChar / DownChar / UpImage / DownImage（数据包传送模板与图像）、记事本、随机数、自动注册/自动验证、LED 等：不应答，计 unmodeled 并发 unmodeled 事件（HOST_CONTRACT §9.1）。
 *        - 口令、地址、安全等级、数据包大小与指纹库掉电保存；波特率改动在应答之后生效（本端字节节拍，世界层不比对双方波特率）。
 *        set 改场景：finger（传感器上的手指名，'' = 没有手指）与 image；初始指纹库由参数 templates 给出（"页号=手指名" 用逗号分隔）。
 *        HLK-FPM383C/F 用另一种帧（F1 1F E2 2E B6 6B A8 8A 包头、32 位错误码），不是本模型的协议，不在 chips 里。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { chipsByParam, int, oneOf, text, inputs, observe, observeInputs, publishes } from '../define.mjs';

export const FINGERPRINT = Object.freeze({
  start: 0xef01,
  pid: { command: 0x01, data: 0x02, ack: 0x07, end: 0x08 },
  cmd: {
    genImg: 0x01, img2Tz: 0x02, match: 0x03, search: 0x04, regModel: 0x05, store: 0x06, loadChar: 0x07, upChar: 0x08, downChar: 0x09,
    upImage: 0x0a, downImage: 0x0b, deleteChar: 0x0c, empty: 0x0d, writeReg: 0x0e, readSysPara: 0x0f, setPwd: 0x12, vfyPwd: 0x13,
    getRandomCode: 0x14, setAdder: 0x15, highSpeedSearch: 0x1b, templateNum: 0x1d, readIndexTable: 0x1f,
  },
  code: {
    ok: 0x00, packetError: 0x01, noFinger: 0x02, imageMessy: 0x06, featureFail: 0x07, noMatch: 0x08, notFound: 0x09, enrollMismatch: 0x0a,
    badLocation: 0x0b, templateError: 0x0c, deleteFail: 0x10, wrongPassword: 0x13, noImage: 0x15, badRegister: 0x1a,
  },
});
const P = FINGERPRINT.pid; const C = FINGERPRINT.cmd; const E = FINGERPRINT.code;

/* 型号差异是数据：指纹库容量、系统识别码与出厂波特率；来源见 FINGERPRINT_SOURCES */
const MODELS = {
  as608: { chips: ['AS608'], capacity: 300, systemId: 0x0009 },
  zw111: { chips: ['ZW111'], capacity: 100, systemId: 0x0009 },
};
export const FINGERPRINT_SOURCES = Object.freeze({
  as608: 'ALIENTEK ATK-AS608 指纹模块用户手册 V1.00（2016-05-12）：表 1.1（9600×N、缺省 N = 6 即 57600，300 枚 ID 0..299，处理 < 0.4 s、搜索 < 0.3 s、上电 0.1 s）、'
    + '§2.3 地址与口令、§2.4–2.6 包格式与校验和、确认码与指令表；Synochip《AS60x 通讯手册 v1.0》未取得',
  zw111: 'Hi-Link ZW111 半导体指纹处理模组规格书 V1.2.2：缺省 57600 bps、容量 100 枚；协议在《指纹模组通讯协议总览》（未取得），'
    + '按 Hi-Link 指纹模组用户手册 1.4（同一厂家、“所有类型的光学/半导体指纹模组”的 EF01 协议）建模——两份文件之间的对应是推断（规格书没有点名协议文件内容）',
});

/** 一个完整的包：EF 01 + 地址 + 包标识 + 长度 + 内容 + 校验和 */
export function fingerprintPacket(pid, payload, address = 0xffffffff) {
  const plen = payload.length;
  const length = plen + 2;
  const lenHi = (length >> 8) & 0xff;
  const lenLo = length & 0xff;
  const out = new Array(11 + plen);
  out[0] = 0xef; out[1] = 0x01;
  out[2] = (address >>> 24) & 0xff; out[3] = (address >>> 16) & 0xff;
  out[4] = (address >>> 8) & 0xff; out[5] = address & 0xff;
  out[6] = pid; out[7] = lenHi; out[8] = lenLo;
  let sum = pid + lenHi + lenLo;
  for (let i = 0; i < plen; i++) {
    const b = payload[i];
    out[9 + i] = b;
    sum += b;
  }
  out[9 + plen] = (sum >> 8) & 0xff;
  out[10 + plen] = sum & 0xff;
  return out;
}

const TEMPLATES_PATTERN = '^\\s*(\\d+\\s*=\\s*[^,=]+(\\s*,\\s*\\d+\\s*=\\s*[^,=]+)*)?\\s*$';
const parseTemplates = (spec) => new Map(spec.trim() ? spec.split(',').map((pair) => {
  const [page, name] = pair.split('=');
  return [Number(page), name.trim()];
}) : []);

const SCENE = {
  finger: text('^[^,=]{0,64}$', '', "finger name on the sensor, '' = none"),
  image: oneOf(['good', 'messy', 'few-features'], 'good'),
};
const SCENE_INPUTS = inputs(SCENE, {
  finger: [null, "Finger on the sensor window: a name ('' = no finger). The same name enrolled at a page is the same finger."],
  image: [null, 'Quality of the next captured image: good, messy (Img2Tz 0x06) or few-features (Img2Tz 0x07).'],
});

/* fingerprint 事件带的输出：库里的模板数、最近一次搜索的结果，宿主据此公布可断言的输出 */
const OUTPUTS = publishes('fingerprint', {
  templateCount: ['number', 'Templates stored in the fingerprint library.'],
  lastSearch: ['object', 'Last Search / HighSpeedSearch: {code, page, score}; page is null when nothing matched.'],
  enrolled: ['object', 'Library contents: page → finger name.'],
});

export const fingerprint = {
  type: 'fingerprint', ...chipsByParam('model', MODELS), needs: ['uart'], pins: ['tx', 'rx'], optionalPins: ['wak'], actions: ['set'],
  params: {
    model: oneOf(Object.keys(MODELS), 'as608'),
    ...SCENE,
    baud: int(9600, 115200, 57600),
    address: int(0, 0xffffffff, 0xffffffff),
    password: int(0, 0xffffffff, 0),
    templates: text(TEMPLATES_PATTERN, '', 'enrolled library: "page=finger,page=finger"'),
    matchScore: int(0, 0xffff, 100),
    processMs: int(0, 5000, 400),
    searchMs: int(0, 5000, 300),
    bootMs: int(0, 5000, 100),
  },
  checkParams(params) {
    if (params.baud % 9600) return `baud ${params.baud} is not N × 9600 (the module's baud register holds N = 1..12)`;
    const capacity = MODELS[params.model].capacity;
    for (const page of parseTemplates(params.templates).keys()) {
      if (page >= capacity) return `templates page ${page} is outside the ${params.model} library (0..${capacity - 1})`;
    }
    return null;
  },
  setParams: SCENE_INPUTS,
  observations: [
    ...observeInputs(SCENE_INPUTS),
    ...observe({ string: 'model', number: 'baud commands badPackets ignored unmodeled', boolean: 'passwordOk', object: 'buffers' }),
    ...OUTPUTS,
  ],
  create(io) {
    const chip = MODELS[io.params.model];
    let finger = io.params.finger; let image = io.params.image;
    let baud = io.params.baud;
    let address = io.params.address; let password = io.params.password; let passwordOk = password === 0;
    let security = 3; let packetSize = 2;
    const library = parseTemplates(io.params.templates);
    let libRev = 0;
    let imageBuffer = null; const charBuffer = { 1: null, 2: null };
    let lastSearch = null; let commands = 0; let badPackets = 0; let unmodeled = 0; let ignored = 0; let booting = false;
    let rx = []; let rxHead = 0; let pending = null;
    const timers = new Set();
    const later = (us, fn) => {
      const cancel = () => { stop(); timers.delete(cancel); };
      const stop = io.after(Math.max(0, us), () => { timers.delete(cancel); fn(); });
      timers.add(cancel);
    };

    const wire = io.uart(baud, (byte) => receive(byte));
    const wak = () => { if (io.has('wak')) io.drive('wak', finger ? 1 : 0); };
    const boot = () => {
      wak();
      if (!io.params.bootMs) return;
      booting = true;
      later(io.params.bootMs * 1000, () => { booting = false; });
    };
    boot();
    /* 应答：内部处理 ms 之后发；同一时刻只处理一条命令（命令-应答协议，主机等应答） */
    const ack = (ms, payload, after) => {
      pending = true;
      later(ms * 1000, () => { pending = null; wire(fingerprintPacket(P.ack, payload, address)); after?.(); io.mark(); });
    };
    const word = (v) => [(v >> 8) & 0xff, v & 0xff];
    const inRange = (page) => Number.isInteger(page) && page >= 0 && page < chip.capacity;
    const bufferOf = (id) => (id === 1 || id === 2 ? id : null);

    const search = (cmd, args) => {
      const buffer = bufferOf(args[0]); const start = (args[1] << 8) | args[2]; const count = (args[3] << 8) | args[4];
      const ms = io.params.searchMs;
      if (buffer === null || charBuffer[buffer] === null) { lastSearch = { code: E.notFound, page: null, score: 0 }; ack(ms, [E.notFound, 0, 0, 0, 0]); return; }
      const end = Math.min(chip.capacity, start + count);
      let hit = null;
      for (let page = start; page < end; page++) if (library.get(page) === charBuffer[buffer]) { hit = page; break; }
      if (hit === null) { lastSearch = { code: E.notFound, page: null, score: 0 }; ack(ms, [E.notFound, 0, 0, 0, 0]); }
      else { lastSearch = { code: E.ok, page: hit, score: io.params.matchScore }; ack(ms, [E.ok, ...word(hit), ...word(io.params.matchScore)]); }
      io.emit('search', { command: cmd, finger: charBuffer[buffer], ...lastSearch });
    };

    const run = {
      [C.genImg]: () => {
        if (!finger) { imageBuffer = null; ack(io.params.processMs, [E.noFinger]); return; }
        imageBuffer = { finger, image };
        io.emit('image', { finger, image });
        ack(io.params.processMs, [E.ok]);
      },
      [C.img2Tz]: (args) => {
        const buffer = bufferOf(args[0]);
        if (buffer === null) { ack(io.params.processMs, [E.packetError]); return; }
        if (!imageBuffer) { ack(io.params.processMs, [E.noImage]); return; }
        if (imageBuffer.image === 'messy') { ack(io.params.processMs, [E.imageMessy]); return; }
        if (imageBuffer.image === 'few-features') { ack(io.params.processMs, [E.featureFail]); return; }
        charBuffer[buffer] = imageBuffer.finger;
        ack(io.params.processMs, [E.ok]);
      },
      [C.match]: () => {
        const same = charBuffer[1] !== null && charBuffer[1] === charBuffer[2];
        ack(io.params.processMs, same ? [E.ok, ...word(io.params.matchScore)] : [E.noMatch, 0, 0]);
      },
      [C.search]: (args) => search(C.search, args),
      [C.highSpeedSearch]: (args) => search(C.highSpeedSearch, args),
      /* 两个特征缓冲合成模板，结果同时放回两个缓冲 */
      [C.regModel]: () => {
        if (charBuffer[1] === null || charBuffer[1] !== charBuffer[2]) { ack(io.params.processMs, [E.enrollMismatch]); return; }
        ack(io.params.processMs, [E.ok]);
      },
      [C.store]: (args) => {
        const buffer = bufferOf(args[0]); const page = (args[1] << 8) | args[2];
        if (!inRange(page)) { ack(io.params.processMs, [E.badLocation]); return; }
        if (buffer === null || charBuffer[buffer] === null) { ack(io.params.processMs, [E.templateError]); return; }
        if (library.get(page) !== charBuffer[buffer]) { library.set(page, charBuffer[buffer]); libRev++; }
        io.emit('store', { page, finger: charBuffer[buffer] });
        ack(io.params.processMs, [E.ok]);
      },
      [C.loadChar]: (args) => {
        const buffer = bufferOf(args[0]); const page = (args[1] << 8) | args[2];
        if (!inRange(page)) { ack(io.params.processMs, [E.badLocation]); return; }
        if (buffer === null || !library.has(page)) { ack(io.params.processMs, [E.templateError]); return; }
        charBuffer[buffer] = library.get(page);
        ack(io.params.processMs, [E.ok]);
      },
      [C.deleteChar]: (args) => {
        const page = (args[0] << 8) | args[1]; const count = (args[2] << 8) | args[3];
        if (!inRange(page) || count === 0 || page + count > chip.capacity) { ack(io.params.processMs, [E.deleteFail]); return; }
        for (let p = page; p < page + count; p++) if (library.delete(p)) libRev++;
        io.emit('delete', { page, count });
        ack(io.params.processMs, [E.ok]);
      },
      [C.empty]: () => { if (library.size) { library.clear(); libRev++; } io.emit('empty', {}); ack(io.params.processMs, [E.ok]); },
      [C.writeReg]: (args) => {
        const [reg, value] = args;
        if (reg === 4 && value >= 1 && value <= 12) { ack(0, [E.ok], () => { baud = value * 9600; wire.setBaud(baud); io.emit('baud', { baud }); }); return; }
        if (reg === 5 && value >= 1 && value <= 5) { security = value; ack(0, [E.ok]); return; }
        if (reg === 6 && value <= 3) { packetSize = value; ack(0, [E.ok]); return; }
        ack(0, [E.badRegister]);
      },
      [C.readSysPara]: () => ack(0, [E.ok, 0, 0, ...word(chip.systemId), ...word(chip.capacity), ...word(security),
        (address >>> 24) & 0xff, (address >>> 16) & 0xff, (address >>> 8) & 0xff, address & 0xff, ...word(packetSize), ...word(baud / 9600)]),
      [C.setPwd]: (args) => { password = ((args[0] << 24) | (args[1] << 16) | (args[2] << 8) | args[3]) >>> 0; ack(0, [E.ok]); },
      [C.vfyPwd]: (args) => {
        const given = ((args[0] << 24) | (args[1] << 16) | (args[2] << 8) | args[3]) >>> 0;
        passwordOk = given === password;
        ack(0, [passwordOk ? E.ok : E.wrongPassword]);
      },
      /* 新地址在应答之后生效：应答仍用旧地址（手册：应答包用原地址） */
      [C.setAdder]: (args) => { const next = ((args[0] << 24) | (args[1] << 16) | (args[2] << 8) | args[3]) >>> 0; ack(0, [E.ok], () => { address = next; }); },
      [C.templateNum]: () => ack(0, [E.ok, ...word(library.size)]),
      [C.readIndexTable]: (args) => {
        const index = args[0];
        if (index > 3) { ack(0, [E.packetError]); return; }
        const table = new Array(32).fill(0);
        for (const page of library.keys()) {
          const bit = page - index * 256;
          if (bit >= 0 && bit < 256) table[bit >> 3] |= 1 << (bit & 7);
        }
        ack(0, [E.ok, ...table]);
      },
    };
    const LENGTHS = { [C.img2Tz]: 1, [C.search]: 5, [C.highSpeedSearch]: 5, [C.store]: 3, [C.loadChar]: 3, [C.deleteChar]: 4, [C.writeReg]: 2,
      [C.setPwd]: 4, [C.vfyPwd]: 4, [C.setAdder]: 4, [C.readIndexTable]: 1 };

    const execute = (cmd, args) => {
      commands++;
      io.emit('command', { command: cmd, args });
      if (!(cmd in run)) { unmodeled++; io.emit('unmodeled', { reason: 'instruction not modeled (not in the AS608 instruction table, or moves image/template data)', command: cmd }); return; }
      if ((LENGTHS[cmd] ?? 0) !== args.length) { ack(0, [E.packetError]); return; }
      /* 口令改过而还没验证：芯片不接收其它指令（§2.3），不应答 */
      if (!passwordOk && cmd !== C.vfyPwd) { ignored++; io.emit('ignored', { reason: 'password not verified', command: cmd }); return; }
      run[cmd](args);
    };

    /* 以 EF 01 对齐；包长度取自包头，凑满再判地址与校验和 */
    const sum16Range = (buf, start, end) => {
      let s = 0;
      for (let i = start; i < end; i++) s += buf[i];
      return s & 0xffff;
    };
    const receive = (byte) => {
      rx.push(byte);
      for (;;) {
        const len = rx.length;
        let at = -1;
        for (let i = rxHead; i < len; i++) {
          if (rx[i] === 0xef && (i + 1 >= len || rx[i + 1] === 0x01)) { at = i; break; }
        }
        if (at < 0) { rx.length = 0; rxHead = 0; return; }
        rxHead = at;
        const avail = len - rxHead;
        if (avail < 9) break;
        const length = (rx[rxHead + 7] << 8) | rx[rxHead + 8];
        if (length < 2 || length > 258) { badPackets++; rxHead++; continue; }
        const pktLen = 9 + length;
        if (avail < pktLen) break;
        const base = rxHead;
        const target = ((rx[base + 2] << 24) | (rx[base + 3] << 16) | (rx[base + 4] << 8) | rx[base + 5]) >>> 0;
        const sumEnd = base + pktLen - 2;
        const sum = (rx[sumEnd] << 8) | rx[sumEnd + 1];
        const pid = rx[base + 6];
        const cmd = rx[base + 9];
        const okSum = sum16Range(rx, base + 6, sumEnd) === sum;
        let packet = null;
        if (!okSum) packet = rx.slice(base, base + pktLen);
        const args = okSum && target === address && !booting && !pending && pid === P.command
          ? rx.slice(base + 10, sumEnd)
          : null;
        rxHead += pktLen;
        if (rxHead === rx.length) { rx.length = 0; rxHead = 0; }
        if (target !== address) { ignored++; io.emit('ignored', { reason: 'address', address: target }); continue; }
        if (booting) { ignored++; io.emit('ignored', { reason: 'initializing after power-up' }); continue; }
        if (pending) { ignored++; io.emit('ignored', { reason: 'busy' }); continue; }
        if (!okSum) { badPackets++; io.emit('bad-packet', { bytes: packet }); ack(0, [E.packetError]); continue; }
        if (pid !== P.command) { unmodeled++; io.emit('unmodeled', { reason: 'data packet outside an upload/download', pid }); continue; }
        execute(cmd, args);
      }
      if (rxHead > 64) { rx = rx.slice(rxHead); rxHead = 0; }
    };

    const enrolledSnapshot = () => Object.fromEntries([...library].sort((a, b) => a[0] - b[0]));
    const state = () => ({
      model: io.params.model, finger, image, baud, passwordOk,
      buffers: { image: imageBuffer?.finger ?? null, char1: charBuffer[1], char2: charBuffer[2] },
      templateCount: library.size, enrolled: enrolledSnapshot(), lastSearch,
      commands, badPackets, ignored, unmodeled,
    });
    let pubInit = false; let pubLibRev = -1;
    let pubLsCode = null; let pubLsPage = null; let pubLsScore = null;
    const publish = () => {
      const ls = lastSearch;
      const lsCode = ls ? ls.code : null;
      const lsPage = ls ? ls.page : null;
      const lsScore = ls ? ls.score : null;
      if (pubInit && pubLibRev === libRev && pubLsCode === lsCode && pubLsPage === lsPage && pubLsScore === lsScore) return null;
      pubInit = true; pubLibRev = libRev;
      pubLsCode = lsCode; pubLsPage = lsPage; pubLsScore = lsScore;
      return { kind: 'fingerprint', data: { templateCount: library.size, lastSearch, enrolled: enrolledSnapshot() } };
    };
    return {
      state,
      publish,
      /* 断电：缓冲区与口令验证状态丢失，指纹库、口令、地址与寄存器掉电保存 */
      power: (on) => {
        for (const cancel of [...timers]) cancel();
        rx = []; rxHead = 0; pending = null; imageBuffer = null; charBuffer[1] = null; charBuffer[2] = null; booting = false;
        if (on) { passwordOk = password === 0; boot(); }
      },
      actions: {
        set(a) {
          if (a.finger !== undefined) { finger = a.finger; wak(); }
          if (a.image !== undefined) image = a.image;
          io.mark();
        },
      },
    };
  },
};
