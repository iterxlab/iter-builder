/**
 * [INPUT]: 依赖 core/errors 的 fail、EXIT，../define 的 chipsByParam、num、oneOf、inputs、observe。
 * [OUTPUT]: 对外提供 tcs34725（TAOS/ams TCS3472 系列 RGBC 颜色光数字转换器，I2C）设备定义。
 * [POS]: sim/devices/input 的 I2C 颜色传感器；依据 TAOS《TCS3472 COLOR LIGHT-TO-DIGITAL CONVERTER with IR FILTER》TAOS135 - AUGUST 2012 实现：
 *        型号（第 2 页订购表、表 12）：TCS34725 / TCS34727 地址 0x29，TCS34721 / TCS34723 地址 0x39；ID 0x44（…21 与 …25）、0x4D（…23 与 …27），四者寄存器相同，只差 I2C 电平。
 *        COMMAND 字节（表 4）：CMD 位 7 为 1 才是命令；TYPE 位 6:5 = 00 重复字节协议（每次数据访问都是同一个寄存器）、01 自动递增、11 特殊功能（00110 清除通道中断，
 *        其余“Reserved — Do not write”）、10 保留；ADDR 位 4:0。CMD 为 0 的字节按“I2C Protocol”一节写到上一个有效命令的地址（沿用其 TYPE）；读事务用上一个命令的地址。
 *        寄存器（表 3，复位值）：ENABLE 0x00（PON 位 0、AEN 位 1、WEN 位 3、AIEN 位 4）、ATIME 0x01 = FFh、WTIME 0x03 = FFh、AILT/AIHT 0x04–0x07（低字节在前）、
 *        PERS 0x0C（APERS 位 3:0）、CONFIG 0x0D（WLONG 位 1）、CONTROL 0x0F（AGAIN 位 1:0 = 1×/4×/16×/60×）、ID 0x12、STATUS 0x13（AVALID 位 0、AINT 位 4）、
 *        CDATA/RDATA/GDATA/BDATA 0x14–0x1B（低字节在前；读低字节把同通道高字节锁进影子寄存器，读高字节读影子，表 14 上方）。
 *        状态机（图 6、图 9）：PON 置位后 2.4 ms 预热；PON 与 AEN 都为 1 时循环 [WEN 时 Wait：(256 − WTIME) × 2.4 ms，WLONG 时 × 12] → RGBC Init 2.4 ms → RGBC ADC (256 − ATIME) × 2.4 ms，
 *        ADC 结束时四通道结果转入数据寄存器、置 AVALID、判中断（双缓冲）。计数 = ADC 窗口内输入均值 × 增益 × 积分步数，向下取整，钳在 min(65535, (256 − ATIME) × 1024)（表 6）；
 *        增益取电气特性表“Gain scaling”典型值 1/4/16/60；ATIME、AGAIN 在 ADC 开始时锁存。输入 clear/red/green/blue 是“1× 增益下每 2.4 ms 积分步的计数”（光谱响应不建模，固件自己换算色温、照度）。
 *        中断（“Interrupts”一节、表 9）：每次 ADC 结束先比低阈值再比高阈值，低阈值高于高阈值时只比低阈值；APERS = 0 每个周期置 AINT，否则连续越限次数达到表 9 的次数才置；
 *        AINT 总是可读，INT（可选 int 脚，开漏低有效）在 AINT 且 AIEN 时拉低；只由特殊功能 00110 清除。
 *        手册没有写、这里不编造的（计 unmodeled 并发 unmodeled 事件，读出 0、写入不生效）：保留寄存器地址（0x02、0x08–0x0B、0x0E、0x10、0x11、0x1C–0x1F）的读写、
 *        TYPE = 10、保留的特殊功能码、特殊功能之后同一写事务里的字节。写只读寄存器（ID、STATUS、数据）计 ignored。
 *        手册没写 AVALID 何时清零：只有上电复位清零。
 *        【此处与 TAOS135 表 4 字面不一致，依据为主流库在真机上的使用情况，尚未用实物核实】表 4 写 TYPE 00 是“重复字节”（每次访问同一寄存器），
 *        但三个主流库都以 TYPE 00 连读数据寄存器并在真机上读数正确：Adafruit TCS34725 1.4.4 Adafruit_TCS34725.cpp read16()（第 72–77 行，0x80 | reg 后读 2 字节，
 *        getRawData() 第 207–210 行对 0x14/0x16/0x18/0x1A 调用）；hideakitai TCS34725 0.1.2 TCS34725.h update()（第 224–232 行，0x80 | 0x14 后读 8 字节 = 0x14..0x1B）；
 *        DFRobot_TCS34725 1.0.0 DFRobot_TCS34725.cpp readRegword()/readReg()（第 193–215 行，0x80 | reg 后读 2 字节，第 73–76 行对四个低字节调用）。
 *        取证据支持的最小范围：TYPE 00 的读、指针落在数据块 0x14..0x1A 时每字节前进一格，止于 BDATAH 0x1B；数据块以外的寄存器、全部写入、以及从 0x1B
 *        继续读（没有库这样读，证据不足）保持表 4 的重复字节行为，后者另计 unmodeled。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { chipsByParam, num, oneOf, inputs, observe } from '../define.mjs';

const PARTS = {
  TCS34725: { chips: ['TCS34725'], address: 0x29, id: 0x44 }, TCS34727: { chips: ['TCS34727'], address: 0x29, id: 0x4d },
  TCS34721: { chips: ['TCS34721'], address: 0x39, id: 0x44 }, TCS34723: { chips: ['TCS34723'], address: 0x39, id: 0x4d },
};
const CMD = 0x80; const TYPE_MASK = 0x60; const FIELD_MASK = 0x1f;
const TYPE = { repeated: 0x00, increment: 0x20, reserved: 0x40, special: 0x60 };
const SF_CLEAR = 0x06;
const PON = 0x01; const AEN = 0x02; const WEN = 0x08; const AIEN = 0x10;
const WLONG = 0x02; const AVALID = 0x01; const AINT = 0x10;
const REG = { enable: 0x00, atime: 0x01, wtime: 0x03, ailt: 0x04, aiht: 0x06, pers: 0x0c, config: 0x0d, control: 0x0f, id: 0x12, status: 0x13 };
const WRITABLE_MASK = (1 << 0x00) | (1 << 0x01) | (1 << 0x03) | (1 << 0x04) | (1 << 0x05) | (1 << 0x06) | (1 << 0x07) | (1 << 0x0c) | (1 << 0x0d) | (1 << 0x0f);
const READ_ONLY_MASK = (1 << 0x12) | (1 << 0x13) | (1 << 0x14) | (1 << 0x15) | (1 << 0x16) | (1 << 0x17) | (1 << 0x18) | (1 << 0x19) | (1 << 0x1a) | (1 << 0x1b);
const CHANNELS = ['clear', 'red', 'green', 'blue'];
const GAINS = [1, 4, 16, 60];
const STEP_US = 2400;
const PERSISTENCE = [0, 1, 2, 3, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60];
const FLOOR_SLACK = 1e-6;

const SCENE = { clear: num(0, 65535, 120), red: num(0, 65535, 50), green: num(0, 65535, 40), blue: num(0, 65535, 30) };
const DESCRIPTION = (what) => [`counts/step`, `${what} channel counts per 2.4 ms integration step at 1x gain (the chip multiplies by gain and integration steps).`];

export const tcs34725 = {
  type: 'tcs34725', ...chipsByParam('part', PARTS), needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: ['int'], actions: ['set'],
  observations: observe({
    number: 'clear red green blue enable atime integrationMs gain wtime waitMs persist status cycles ignored unmodeled outOfRange',
    boolean: 'avalid aint interrupt', string: 'part phase', object: 'thresholds data',
  }, { clear: 'counts/step', red: 'counts/step', green: 'counts/step', blue: 'counts/step', integrationMs: 'ms', waitMs: 'ms' }),
  setParams: inputs(SCENE, { clear: DESCRIPTION('Clear'), red: DESCRIPTION('Red'), green: DESCRIPTION('Green'), blue: DESCRIPTION('Blue') }),
  params: { ...SCENE, part: oneOf(Object.keys(PARTS), 'TCS34725') },
  create(io) {
    const part = PARTS[io.params.part];
    const light = Object.fromEntries(CHANNELS.map((k) => [k, io.params[k]]));
    const regs = new Uint8Array(0x20);
    const data = new Uint16Array(4); const shadow = new Uint8Array(4);
    let status = 0;
    let pointer = 0; let type = TYPE.repeated; let phase = 'idle'; let stage = 'sleep'; let ponAt = 0;
    let timer = null; let adcActive = false; let adcSteps = 0; let adcAgain = 0; let adcStartUs = 0; let adcFromUs = 0;
    let sum0 = 0; let sum1 = 0; let sum2 = 0; let sum3 = 0;
    let outOfRange = 0; let cycles = 0; let ignored = 0; let unmodeled = 0; let driven;

    const hasInt = io.has('int');
    const report = (reason, detail = {}) => { unmodeled++; io.emit('unmodeled', { reason, ...detail }); };
    const word = (a) => regs[a] | (regs[a + 1] << 8);
    const asserted = () => Boolean(status & AINT && regs[REG.enable] & AIEN);
    const updateInt = () => {
      if (!hasInt) return;
      const level = asserted() ? 0 : null;
      if (level !== driven) { driven = level; io.drive('int', level); }
    };
    const waitUs = () => (256 - regs[REG.wtime]) * STEP_US * (regs[REG.config] & WLONG ? 12 : 1);

    const integrate = () => {
      if (!adcActive) return;
      const now = io.nowUs();
      const dt = now - adcFromUs;
      sum0 += light.clear * dt;
      sum1 += light.red * dt;
      sum2 += light.green * dt;
      sum3 += light.blue * dt;
      adcFromUs = now;
    };
    const cancel = () => { if (timer) { timer(); timer = null; } adcActive = false; };
    const after = (us, next, name) => { stage = name; timer = io.after(us, next); };
    const interrupts = (c) => {
      const low = word(REG.ailt); const high = word(REG.aiht);
      const outside = c < low || (low <= high && c > high);
      outOfRange = outside ? outOfRange + 1 : 0;
      const needed = PERSISTENCE[regs[REG.pers] & 0x0f];
      if (needed === 0 || outOfRange >= needed) status |= AINT;
    };
    function finish() {
      integrate();
      const span = io.nowUs() - adcStartUs;
      const max = adcSteps * 1024 < 65535 ? adcSteps * 1024 : 65535;
      const factor = span > 0 ? (GAINS[adcAgain] * adcSteps) / span : 0;
      let v = Math.floor(sum0 * factor + FLOOR_SLACK); data[0] = v < max ? v : max;
      v = Math.floor(sum1 * factor + FLOOR_SLACK); data[1] = v < max ? v : max;
      v = Math.floor(sum2 * factor + FLOOR_SLACK); data[2] = v < max ? v : max;
      v = Math.floor(sum3 * factor + FLOOR_SLACK); data[3] = v < max ? v : max;
      adcActive = false; timer = null; status |= AVALID; cycles++;
      interrupts(data[0]);
      updateInt();
      io.emit('rgbc', { clear: data[0], red: data[1], green: data[2], blue: data[3], gain: GAINS[adcAgain], integrationMs: adcSteps * 2.4, status, cycles });
      io.mark();
      cycle();
    }
    const convert = () => {
      const now = io.nowUs();
      adcSteps = 256 - regs[REG.atime];
      adcAgain = regs[REG.control] & 0x03;
      adcStartUs = now; adcFromUs = now;
      sum0 = 0; sum1 = 0; sum2 = 0; sum3 = 0;
      adcActive = true;
      after(adcSteps * STEP_US, finish, 'integrating');
    };
    const init = () => after(STEP_US, convert, 'init');
    /* 一个周期：WEN 时先 Wait，再 RGBC Init、RGBC ADC（图 9） */
    function cycle() {
      if (regs[REG.enable] & WEN) after(waitUs(), init, 'wait'); else init();
    }
    /* PON、AEN 决定是否运行：PON 之后 2.4 ms 预热才开始第一个周期；停下时丢弃进行中的周期 */
    const run = () => {
      const on = regs[REG.enable] & PON; const wanted = on && regs[REG.enable] & AEN;
      if (!wanted) { cancel(); stage = on ? 'idle' : 'sleep'; return; }
      if (timer) return;
      const warm = Math.max(0, ponAt + STEP_US - io.nowUs());
      if (warm > 0) after(warm, cycle, 'warmup'); else cycle();
    };
    const reset = () => {
      cancel();
      regs.fill(0); regs[REG.atime] = 0xff; regs[REG.wtime] = 0xff;
      status = 0; data.fill(0); shadow.fill(0);
      pointer = 0; type = TYPE.repeated; phase = 'idle'; stage = 'sleep'; outOfRange = 0;
      updateInt();
    };

    const writeRegister = (a, value) => {
      if ((READ_ONLY_MASK >>> a) & 1) { ignored++; return; }
      if (!((WRITABLE_MASK >>> a) & 1)) { report('write to a reserved register address', { register: a }); return; }
      const prev = regs[a];
      regs[a] = value;
      if (a === REG.enable) {
        if (value & PON && !(prev & PON)) ponAt = io.nowUs();
        run(); updateInt();
      }
      io.mark();
    };
    const readRegister = (a) => {
      if (a >= 0x14 && a <= 0x1b) {
        const ch = (a - 0x14) >> 1;
        if (!(a & 1)) { shadow[ch] = data[ch] >> 8; return data[ch] & 0xff; }
        return shadow[ch];
      }
      if (a === REG.id) return part.id;
      if (a === REG.status) return status;
      if ((WRITABLE_MASK >>> a) & 1) return regs[a];
      report('read of a reserved register address', { register: a });
      return 0;
    };
    const advance = () => { const a = pointer; if (type === TYPE.increment) pointer = (pointer + 1) & FIELD_MASK; return a; };
    /* 读：TYPE 00 在数据块 0x14..0x1A 内按真机惯例前进（见文件头），0x1B 之后的继续读保持重复字节并计 unmodeled */
    let readInTx = 0;
    const readAdvance = () => {
      const a = pointer;
      if (type === TYPE.increment) pointer = (pointer + 1) & FIELD_MASK;
      else if (a >= 0x14 && a <= 0x1a) pointer = a + 1;
      else if (a === 0x1b && readInTx > 0 && prevRead === 0x1b) report('TYPE 00 read continuing past BDATAH (0x1B): no library evidence; repeats 0x1B per Table 4', { register: a });
      prevRead = a; readInTx++;
      return a;
    };
    let prevRead = -1;

    /* 写事务第一个字节：CMD 为 1 是命令，返回本事务后续字节的去向；CMD 为 0 是写到上一个有效地址的数据 */
    const command = (byte) => {
      if (!(byte & CMD)) { writeRegister(advance(), byte); return 'data'; }
      const t = byte & TYPE_MASK; const field = byte & FIELD_MASK;
      if (t === TYPE.repeated || t === TYPE.increment) { type = t; pointer = field; return 'data'; }
      if (t === TYPE.special && field === SF_CLEAR) { status &= ~AINT; updateInt(); io.mark(); return 'after-special'; }
      report(t === TYPE.special ? 'reserved special function' : 'reserved command TYPE 10b', { command: byte });
      return 'after-special';
    };

    io.i2c(part.address, {
      begin: (write) => { if (write) phase = 'command'; else { readInTx = 0; prevRead = -1; } },
      write(byte) {
        if (phase === 'command') phase = command(byte);
        else if (phase === 'data') writeRegister(advance(), byte);
        else report('data byte after a special function in the same write', { byte });
        return true;
      },
      read: () => readRegister(readAdvance()),
      end: () => { phase = 'idle'; },
    });
    if (io.has('int')) io.wirePull('int', 1);
    reset();

    const valid = (key, raw) => {
      const spec = SCENE[key]; const value = spec.parse(raw);
      if (!spec.check(value)) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (tcs34725): set ${key} = ${JSON.stringify(raw)} is invalid (${spec.hint})`, { exit: EXIT.USAGE });
      return value;
    };

    return {
      state: () => ({
        ...light, part: io.params.part, enable: regs[REG.enable], atime: regs[REG.atime], integrationMs: Math.round((256 - regs[REG.atime]) * 24) / 10,
        gain: GAINS[regs[REG.control] & 0x03], wtime: regs[REG.wtime], waitMs: Math.round(waitUs() / 100) / 10, persist: regs[REG.pers] & 0x0f,
        thresholds: { low: word(REG.ailt), high: word(REG.aiht) },
        data: { clear: data[0], red: data[1], green: data[2], blue: data[3] }, status,
        avalid: Boolean(status & AVALID), aint: Boolean(status & AINT), interrupt: asserted(),
        phase: stage, outOfRange, cycles, ignored, unmodeled,
      }),
      power: (on) => { cancel(); if (on) reset(); else { driven = null; stage = 'sleep'; } },
      actions: {
        set: (a) => {
          const next = Object.fromEntries(CHANNELS.filter((k) => a[k] !== undefined).map((k) => [k, valid(k, a[k])]));
          integrate();
          Object.assign(light, next);
        },
      },
    };
  },
};
