/**
 * [INPUT]: 依赖 ../reply 的 replyPort，../define 的 chipsByParam、int、num、oneOf、inputs、observe、publishes、publisher，core/errors 的 fail、EXIT。
 * [OUTPUT]: 对外提供 mhz19（NDIR 二氧化碳模块，MH-Z19B / MH-Z19C / MH-Z16）设备定义。
 * [POS]: sim/devices/input 的 UART 传感器；依据炜盛（Winsen）MH-Z19B 用户手册 V1.0（2016-01-21）、V1.5（2019-09-23）与 MH-Z19C 用户手册 V1.0（2020-02-04）、V1.2（2021-05-14）实现：
 *        9600 8N1；9 字节帧 FF 01 命令 …，校验和 = (NOT(Byte1+…+Byte7)) + 1。0x86 读浓度回 FF 86 HIGH LOW 00 00 00 00 校验和，浓度 = HIGH×256 + LOW，
 *        Byte4–7 手册标“-”，按 V1.5 示例（FF 86 02 20 00 00 00 00 58）回 0。以下命令手册都写“无应答”：0x87 零点校准（当前环境记为 400 ppm）；
 *        0x88 量程点校准（当前环境记为 Byte3/4 给出的 ppm）；0x79 ABC 开关（Byte3 A0 开、00 关，出厂开，其他值不改）；
 *        0x99 检测范围（按 V1.5：Byte4–7 是 32 位范围，只认 2000/5000/10000；V1.0 曾写在 Byte3/4，已被 V1.5 取代）。
 *        MH-Z19C 手册只列 0x86 与 0x79，其余命令在 C 上照收不执行。MH-Z16 见 MODELS 条。MH-Z19E、MH-Z1911A 的说明书没有串口协议页（MH-Z1911A V1.3 只有 I2C），不收。手册未列的命令（驱动库常发的 0x9B、0xA0、0xA2 等）一律不应答，计 unmodeled 并发 unmodeled 事件。
 *        例外：MH-Z19B 的 0x85（手册未列，WifWaf MH-Z19 1.5.4 的 begin() 与缺省 getCO2() 都发它），依据与可信度：
 *          - 帧格式 FF 85 d2..d7 校验和（可靠）：revspace.nl/MH-Z19B（Disasm，SWD 导出 MH-Z19B 固件分析 + 实测）、mysku.club/blog/aliexpress/76358（paulsimon 2019，实物抓包
 *            ff018500000000007a → ff8506150359000004）、revspace.nl/MHZ19（bertrik，原版 MH-Z19 实物）三处一致；
 *          - d4..d5 = 钳位前的浓度读数（较可靠）：Disasm 的固件分析“b[4..5] is CO2 level before clamping”，抓包里与同时刻 0x86 的读数一致；
 *          - d2..d3（Disasm：“smoothed temperature ADC value”）与 d6..d7（“minimum light ADC value”）的换算没有公开依据：模型不从任何物理量推它们，
 *            按参数 raw85TemperatureAdc、raw85LightAdc（16 位原始字，缺省取上面 MH-Z19B 抓包的 0x0615、0x0000）原样回。WifWaf 把 d2..d3 当作 °C × 100 读温度，模型不保证这个解释。
 *          应答时刻与 0x86 相同；读数 = 400 + 量程系数 × (浓度 − 零点修正 − 400) 取整，不钳检测范围（只钳进 0..65535）。MH-Z19C 没有 0x85 的证据，仍按未列命令处理。
 *        0xA2（WifWaf begin() 的 verify() 发它，把应答 d2..d5 与上一条 0x85 比较）：没有公开抓包，Disasm 也只记“???”，不建模（不应答、计 unmodeled），库因此在 begin() 里报连接错误(2)。
 *        HD 脚低电平持续 7 s 做零点校准（满 7 s 那一刻生效，提前释放不算）。PWM 周期 1004 ms：TH = 2 ms + 1000 ms × 读数/量程，其余为低，
 *        即手册的 Cppm = 量程 × (TH−2ms)/(TH+TL−4ms)；每个周期开头按当时的读数定 TH。
 *        预热 B 3 min、C 1 min：手册只给预热时间，没给预热期间输出什么，所以读数照常，state().preheated 标出是否已过预热，届时发 preheated 事件。
 *        取舍（手册未写）：校验和不符的帧不执行，从下一个 0xFF 重新对齐；应答在收完第 9 字节、端口安静一个字符时间后开始（../reply.mjs 的统一规则，手册没给应答时延）。
 *        读数 = 400 + 量程系数 × (浓度 − 零点修正 − 400)，取整后钳在检测范围（B 0..量程，C 400..量程）；校准按两点线性：
 *        零点校准使当下读数为 400，量程点校准使当下读数为给定 ppm（给定值不高于 400 或零点修正后浓度不高于 400 时不执行，发 rejected）。
 *        T90 < 120 s 只是上限，不建模响应曲线，set 后读数立即变化；ABC 只记开关，手册没给判零算法，不做自动校零。
 *        校准、ABC 与检测范围是模块设置，断电保留；断电清掉收到一半的帧、待发应答、PWM 与 HD 计时，上电重新预热。
 *        set 改浓度 ppm，取值与参数同一规格，非法值按用法错误失败。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { chipsByParam, int, num, oneOf, inputs, observe, publishes, publisher } from '../define.mjs';
import { replyPort } from '../reply.mjs';

const BAUD = 9600;
const START = 0xff;
const FRAME = 9;
const ZERO_PPM = 400;
const RANGES = [2000, 5000, 10000];
const HD_HOLD_US = 7_000_000;
/* PWM：周期开头 2 ms 高、中段 1000 ms 按读数/量程分高低、末尾 2 ms 低 */
const PWM = { cycleUs: 1_004_000, edgeUs: 2_000, middleUs: 1_000_000 };
const CMD = { read: 0x86, zero: 0x87, span: 0x88, abc: 0x79, range: 0x99, unlimited: 0x85 };
const ABC = { 0xa0: true, 0x00: false };

/* 型号差异是数据：预热时间、检测范围下限、手册列出的命令 */
const MODELS = {
  mhz19b: { chips: ['MH-Z19B'], preheatS: 180, floor: 0, commands: ['read', 'zero', 'span', 'abc', 'range', 'unlimited'] },
  mhz19c: { chips: ['MH-Z19C'], preheatS: 60, floor: 400, commands: ['read', 'abc'] },
  /* 《MH-Z16 NDIR 红外气体模块使用说明书》V2.4（2019-04-29）：0x86/0x87/0x88/0x79/0x99 与 MH-Z19B 同帧同语义，预热 3 min，PWM 同为 1004 ms 周期；
     0x99 的量程写在字节 4–7，但说明书没列可接受的量程值（MH-Z16 有 0–2000 ppm 到 0–15 %vol 多档），模型不建 0x99（unmodeled）；V2.6（2022）删掉了协议页，以 V2.4 为准 */
  mhz16: { chips: ['MH-Z16'], preheatS: 180, floor: 0, commands: ['read', 'zero', 'span', 'abc'] },
};

/* (NOT(Byte1..Byte7)) + 1 即和的补码 */
const checksum = (f) => (-(f[1] + f[2] + f[3] + f[4] + f[5] + f[6] + f[7])) & 0xff;

const CONCENTRATION = num(0, 1_000_000, 400);

/* status 事件带的输出：固件经命令（与 HD 脚）设下的量程、ABC、校准次数与读数次数，宿主据此公布可断言的输出 */
const OUTPUTS = publishes('status', {
  range: ['number', 'Detection range set by 0x99: 2000, 5000 or 10000.', 'ppm'],
  abc: ['boolean', 'Automatic baseline correction is on (0x79; on from the factory).'],
  preheated: ['boolean', 'The preheat time since power-up has passed (MH-Z19B 3 min, MH-Z19C 1 min).'],
  reads: ['number', 'Concentration reads answered (0x86).'],
  zeroCalibrations: ['number', 'Zero-point calibrations done (0x87, or HD held low for 7 s).'],
  spanCalibrations: ['number', 'Span-point calibrations done (0x88).'],
});

export const mhz19 = {
  type: 'mhz19', ...chipsByParam('model', MODELS), needs: ['uart'], pins: ['tx', 'rx'], optionalPins: ['pwm', 'hd'], actions: ['set'],
  observations: [...observe({string: 'model', number: 'ppm reading unmodeled badFrames', boolean: 'hdHeld', object: 'calibration'}, {ppm: 'ppm', reading: 'ppm'}), ...OUTPUTS],
  params: {
    model: oneOf(Object.keys(MODELS), 'mhz19b'), ppm: CONCENTRATION, range: oneOf(RANGES.map(String), '5000'),
    /* MH-Z19B 0x85 应答 d2..d3、d6..d7 的原始字（含义未公开，见文件头）；缺省取实物抓包 */
    raw85TemperatureAdc: int(0, 0xffff, 0x0615), raw85LightAdc: int(0, 0xffff, 0x0000),
  },
  setParams: inputs({ ppm: CONCENTRATION }, { ppm: ['ppm', 'Ambient carbon dioxide concentration.'] }),
  create(io) {
    const chip = MODELS[io.params.model];
    const handled = new Set(chip.commands.map((name) => CMD[name]));
    let ppm = io.params.ppm; let range = Number(io.params.range);
    let abc = true; let zero = 0; let span = 1; let preheated = false; let poweredAt = 0; let hdTimer = null;
    let rx = []; let reads = 0; let unmodeled = 0; let badFrames = 0; let zeroCalibrations = 0; let spanCalibrations = 0;
    const timers = new Set();

    /* 所有定时器登记在一处，断电一次取消 */
    const later = (us, fn) => {
      const cancel = () => { stop(); timers.delete(cancel); };
      const stop = io.after(Math.max(0, us), () => { timers.delete(cancel); fn(); });
      timers.add(cancel);
      return cancel;
    };
    const cancelAll = () => { for (const cancel of [...timers]) cancel(); wire.cancel(); hdTimer = null; };

    const hasPwm = io.has('pwm');
    const hasHd = io.has('hd');
    const unclamped = () => Math.round(ZERO_PPM + span * (ppm - zero - ZERO_PPM));
    const reading = () => Math.min(range, Math.max(chip.floor, unclamped()));
    const wire = replyPort(io, BAUD, (byte) => receive(byte), later);
    const reply = (cmd, b2, b3, b4, b5, b6, b7) => wire.afterSent([
      START, cmd, b2, b3, b4, b5, b6, b7, (-(cmd + b2 + b3 + b4 + b5 + b6 + b7)) & 0xff,
    ]);

    const zeroCalibrate = (source) => {
      zero = ppm - ZERO_PPM; zeroCalibrations++; io.mark();
      io.emit('calibrate', { kind: 'zero', source, ppm, reading: reading() });
    };
    const spanCalibrate = (target) => {
      const above = ppm - zero - ZERO_PPM;
      if (target <= ZERO_PPM || above <= 0) { io.emit('rejected', { command: CMD.span, span: target, ppm }); return; }
      span = (target - ZERO_PPM) / above; spanCalibrations++; io.mark();
      io.emit('calibrate', { kind: 'span', source: 'command', span: target, ppm, reading: reading() });
    };
    const run = {
      [CMD.read]: () => {
        const value = reading(); reads++; io.mark();
        io.emit('read', { ppm, reading: value, reads });
        reply(CMD.read, value >> 8, value & 0xff, 0, 0, 0, 0);
      },
      /* 0x85（MH-Z19B，手册未列，依据见文件头）：d2..d3 原始字、d4..d5 钳位前读数、d6..d7 原始字 */
      [CMD.unlimited]: () => {
        const value = Math.min(0xffff, Math.max(0, unclamped())); const a = io.params.raw85TemperatureAdc; const b = io.params.raw85LightAdc;
        reads++; io.mark();
        io.emit('read', { ppm, reading: value, unlimited: true, reads });
        reply(CMD.unlimited, a >> 8, a & 0xff, value >> 8, value & 0xff, b >> 8, b & 0xff);
      },
      [CMD.zero]: () => zeroCalibrate('command'),
      [CMD.span]: (f) => spanCalibrate((f[3] << 8) | f[4]),
      [CMD.abc]: (f) => {
        if (!(f[3] in ABC)) { io.emit('rejected', { command: CMD.abc, value: f[3] }); return; }
        abc = ABC[f[3]]; io.mark(); io.emit('abc', { on: abc });
      },
      [CMD.range]: (f) => {
        const value = ((f[4] << 24) | (f[5] << 16) | (f[6] << 8) | f[7]) >>> 0;
        if (!RANGES.includes(value)) { io.emit('rejected', { command: CMD.range, range: value }); return; }
        range = value; io.mark(); io.emit('range', { range });
      },
    };
    const execute = (f) => {
      const known = handled.has(f[2]);
      io.emit('command', { command: f[2], args: [f[3], f[4], f[5], f[6], f[7]], handled: known });
      /* 本型号手册没列的命令：模型不知道真片怎样应答，不应答，计 unmodeled（HOST_CONTRACT §9.1） */
      if (known) run[f[2]](f); else { unmodeled++; io.emit('unmodeled', { reason: 'command not in the module manual', command: f[2] }); }
    };
    /* 以 0xFF 对齐收满 9 字节；校验和不符丢掉这个起始字节，从下一个 0xFF 再试 */
    const receive = (byte) => {
      if (rx.length === 0) {
        if (byte === START) rx.push(byte);
        return;
      }
      rx.push(byte);
      if (rx.length < FRAME) return;
      for (;;) {
        const at = rx[0] === START ? 0 : rx.indexOf(START);
        if (at < 0) { rx.length = 0; return; }
        if (at > 0) rx = rx.slice(at);
        if (rx.length < FRAME) return;
        const f = rx.length === FRAME ? rx : rx.slice(0, FRAME);
        if (checksum(f) !== f[8]) { badFrames++; io.emit('bad-frame', { bytes: f }); rx = rx.slice(1); continue; }
        rx = f === rx ? [] : rx.slice(FRAME);
        execute(f);
        if (rx.length < FRAME) return;
      }
    };

    /* PWM 第 k 个周期从上电后 k × 1004 ms 开始，边沿排在绝对时刻上 */
    const pwmCycle = (k) => {
      const start = poweredAt + k * PWM.cycleUs;
      const highUs = PWM.edgeUs + (PWM.middleUs * reading()) / range;
      io.drive('pwm', 1);
      later(start + highUs - io.nowUs(), () => io.drive('pwm', 0));
      later(start + PWM.cycleUs - io.nowUs(), () => pwmCycle(k + 1));
    };
    /* HD 低满 7 s 零点校准；中途回高或浮空就重新计时 */
    const hd = (level) => {
      if (level !== 0) { hdTimer?.(); hdTimer = null; return; }
      hdTimer ??= later(HD_HOLD_US, () => { hdTimer = null; zeroCalibrate('hd'); });
    };
    const powerUp = () => {
      poweredAt = io.nowUs(); preheated = false; rx = [];
      later(chip.preheatS * 1e6, () => { preheated = true; io.mark(); io.emit('preheated', { seconds: chip.preheatS }); });
      if (hasPwm) pwmCycle(0);
      if (hasHd) hd(io.level('hd'));
    };
    if (hasHd) io.onPin('hd', hd);
    powerUp();

    /* set 与参数同一规格：非法值在改动前就失败 */
    const quantity = (key, raw) => {
      const spec = mhz19.params[key];
      const value = spec.parse(raw);
      if (!spec.check(value)) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (mhz19): set ${key} = ${JSON.stringify(raw)} is invalid (${spec.hint})`, { exit: EXIT.USAGE });
      return value;
    };

    const state = () => ({
      model: io.params.model, ppm, reading: reading(), range, abc, preheated, hdHeld: Boolean(hdTimer),
      calibration: { offset: zero, slope: span }, zeroCalibrations, spanCalibrations, reads, unmodeled, badFrames,
    });
    const pubState = () => ({ range, abc, preheated, reads, zeroCalibrations, spanCalibrations });
    return {
      state,
      publish: publisher(OUTPUTS, pubState),
      power: (on) => { cancelAll(); rx = []; preheated = false; if (on) powerUp(); },
      actions: { set: (a) => { if (a.ppm !== undefined) ppm = quantity('ppm', a.ppm); } },
    };
  },
};
