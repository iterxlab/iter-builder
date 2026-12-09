/**
 * [INPUT]: 依赖 core/errors 的 fail、EXIT，../define 的 num、oneOf。
 * [OUTPUT]: 对外提供 tsl2591（ams TSL2591 高动态范围光数字转换器，I2C）设备定义。
 * [POS]: sim/devices/input 的 I2C 寄存器式光传感器；依据 ams《TSL2591 Light-to-Digital Converter》数据手册 [v2-04] 2018-Jun-05 实现，
 *        Apr. 2013（ams163.5）版补充自动递增读法；TSL25911FN 与 TSL25913FN 只差 I2C 电平，地址都是 0x29（图 5），共用本模型：
 *        COMMAND 字节（每个写事务的第一个字节）CMD 位 7 必须为 1，TRANSACTION 位 6:5 = 01 普通操作：ADDR 位 4:0 设寄存器指针，指针跨事务保留，
 *        同一写事务后续字节与读事务都从指针起自动递增（2013 版 ALS 数据寄存器一节：四字节读用 TRANSACTION 字段选的自动递增协议）；
 *        = 11 特殊功能：00100 置 AINT 与 NPINTR（强制中断），00110 清 AINT，00111 清两者，01010 清 NPINTR，指针不变。
 *        寄存器（图 15，复位全 0）：ENABLE 0x00（PON 位 0、AEN 位 1、AIEN 位 4、SAI 位 6、NPIEN 位 7）、CONTROL 0x01（SRESET 位 7 自清零、等同上电复位；
 *        AGAIN 位 5:4 低/中/高/最大；ATIME 位 2:0 = 000..101 积分 100..600 ms）、AILT/AIHT 0x04–0x07、NPAILT/NPAIHT 0x08–0x0B（16 位、低字节在前）、
 *        PERSIST 0x0C（APERS 位 3:0：0 每个周期都中断，1/2/3/5/10..60 个连续越限周期）、PID 0x11 = 0x00、ID 0x12 = 0x50、
 *        STATUS 0x13（AVALID 位 0、AINT 位 4、NPINTR 位 5）、C0DATA 0x14–0x15、C1DATA 0x16–0x17（低字节在前；读低字节把同通道高字节锁进影子寄存器，读高字节读影子）。
 *        PON 与 AEN 都为 1 时 ALS 连续积分：每个周期 (ATIME+1) × 100 ms（积分步长典型值），结束时两通道结果转入数据寄存器、置 AVALID、判中断，
 *        随即开始下一个周期；AEN 由 0 写 1 时清 AVALID。积分是累加：计数 = 窗口内输入均值 × 增益比 × 积分步数比，向下取整，
 *        钳在最大计数（ATIME 000b 为 36863，其余 65535）。输入 ch0（全光谱）、ch1（红外）是“在参考增益 refGain、参考积分时间 refMs 下的计数”，
 *        增益比取图 8 典型值（相对低增益：中 24.5、高 400、最大 CH0 9200 / CH1 9900），默认输入取图 8 白光典型计数（高增益、100 ms：1315 / 174）；
 *        模型不算 lux，lux 由固件按自己的经验公式换算。
 *        中断（阈值一节、PERSIST 一节）：每个周期结束时 C0DATA 低于 NPAILT 或高于 NPAIHT 即置 NPINTR；APERS = 0 每个周期都置 AINT，
 *        否则 C0DATA 低于 AILT 或高于 AIHT 的连续周期数达到 APERS 对应次数才置 AINT。状态位总是可读；INT（可选 int 脚，开漏低有效，
 *        按图 16 典型电路带上拉）在 AINT 且 AIEN、或 NPINTR 且 NPIEN 时拉低。中断只由特殊功能清除。
 *        手册没有写的行为按最少假设处理：CMD 为 0、保留的 TRANSACTION、保留的特殊功能码不受理，本事务其余字节也不受理（计 unmodeled 并发事件，照常应答）；
 *        特殊功能之后同一写事务的字节不受理（计 ignored）；写只读地址不受理（计 ignored）；写保留地址不受理、读保留地址回 0（计 unmodeled 并发事件）；指针按 5 位 ADDR 字段回绕；
 *        AGAIN/ATIME 在下一个积分周期开始时生效，进行中的周期按开始时的设置完成；ATIME 110b/111b 按最大积分步数 6 处理；
 *        连续越限计数只在落回阈值内、上电复位与 SRESET 时清零（ALS 停开不清）；SAI 置位时周期结束若有已使能的中断，ALS 停在睡眠，
 *        ENABLE 寄存器照旧，下次写 ENABLE 才按 PON/AEN 重新开始；SRESET 之后同一写事务的字节不受理；上电与 PON 之后没有额外启动延时。
 *        2018 版注 1 提到的只读副地址 0x28 未给出读法，不建模。set 改 ch0、ch1，取值与参数同一规格，非法值按用法错误失败、不改任何值。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { num, oneOf, inputs, observe } from '../define.mjs';

const ADDRESS = 0x29;
const REGISTER_COUNT = 0x20;
/* COMMAND 字节 */
const CMD = 0x80;
const TRANSACTION_MASK = 0x60;
const NORMAL = 0x20;
const SPECIAL = 0x60;
const FIELD_MASK = 0x1f;
/* ENABLE、CONTROL、STATUS 的位 */
const PON = 0x01; const AEN = 0x02; const AIEN = 0x10; const SAI = 0x40; const NPIEN = 0x80;
const SRESET = 0x80;
const AVALID = 0x01; const AINT = 0x10; const NPINTR = 0x20;
/* 特殊功能（ADDR/SF 字段）：set 置位、clear 清位 */
const SPECIAL_FUNCTIONS = {
  0x04: { set: AINT | NPINTR },
  0x06: { clear: AINT },
  0x07: { clear: AINT | NPINTR },
  0x0a: { clear: NPINTR },
};
const REG = { enable: 0x00, control: 0x01, persist: 0x0c };
/* 可读写寄存器：ENABLE、CONTROL、四组阈值、PERSIST；只读寄存器按地址查表 */
const WRITABLE_LIST = [0x00, 0x01, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c];
const WRITABLE_MASK = new Uint8Array(REGISTER_COUNT);
for (const r of WRITABLE_LIST) WRITABLE_MASK[r] = 1;
const PACKAGE_ID = 0x00;
const DEVICE_ID = 0x50;
/* 阈值低字节地址：[低阈值, 高阈值] */
const THRESHOLDS = { persist: [0x04, 0x06], noPersist: [0x08, 0x0a] };
/* 手册寄存器表里有定义的地址（其余是保留地址）：可写寄存器、ID 与 STATUS、数据寄存器 */
const DEFINED_MASK = new Uint8Array(REGISTER_COUNT);
for (const r of [...WRITABLE_LIST, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17]) DEFINED_MASK[r] = 1;

/* AGAIN 位 5:4 → 图 8 典型增益比（相对低增益），按通道 [CH0, CH1] */
const GAINS = [
  { name: 'low', ratio: [1, 1] },
  { name: 'medium', ratio: [24.5, 24.5] },
  { name: 'high', ratio: [400, 400] },
  { name: 'max', ratio: [9200, 9900] },
];
const STEP_US = 100_000;
const MAX_STEPS = 6;
const stepsOf = (control) => Math.min(MAX_STEPS, (control & 0x07) + 1);
const maxCount = (steps) => (steps === 1 ? 36863 : 65535);
/* APERS → 需要的连续越限周期数；0 表示每个周期都中断 */
const PERSISTENCE = [0, 1, 2, 3, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60];
/* 积分换算可能落在 1314.99999… 这类浮点边上，向下取整前给一点余量 */
const FLOOR_SLACK = 1e-6;

const CHANNELS = ['ch0', 'ch1'];
/* 可由 set 改的物理量：电路参数与 set 共用同一份规格 */
const SCENE = { ch0: num(0, 1e9, 1315), ch1: num(0, 1e9, 174) };

export const tsl2591 = {
  type: 'tsl2591', needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: ['int'], actions: ['set'],
  observations: observe({ number: 'ch0 ch1 refMs enable control integrationMs persist c0data c1data status cycles ignored unmodeled outOfRange', boolean: 'avalid aint npintr interrupt integrating asleep', string: 'refGain gain', object: 'thresholds' }, { ch0: 'counts', ch1: 'counts', refMs: 'ms', integrationMs: 'ms', c0data: 'counts', c1data: 'counts' }),
  setParams: inputs(SCENE, { ch0: ['counts', 'Full-spectrum channel counts at the reference gain and integration time.'], ch1: ['counts', 'Infrared channel counts at the reference gain and integration time.'] }),
  params: {
    ...SCENE,
    refGain: oneOf(GAINS.map((g) => g.name), 'high'),
    refMs: oneOf(['100', '200', '300', '400', '500', '600'], '100'),
  },
  create(io) {
    const reference = { gain: GAINS.find((g) => g.name === io.params.refGain), steps: Number(io.params.refMs) / 100 };
    const refScaleInv0 = 1 / (reference.gain.ratio[0] * reference.steps);
    const refScaleInv1 = 1 / (reference.gain.ratio[1] * reference.steps);
    const light = { ch0: io.params.ch0, ch1: io.params.ch1 };
    const regs = new Uint8Array(REGISTER_COUNT);
    let status = 0; let data = [0, 0]; let shadow = [0, 0];
    let pointer = 0; let phase = 'idle'; let cycle = null; let asleep = false; let outOfRange = 0;
    let cycles = 0; let ignored = 0; let unmodeled = 0; let driven;
    /* 保留地址、保留的命令码：模型不知道真片怎样反应，计 unmodeled 并发事件（HOST_CONTRACT §9.1） */
    const notModeled = (reason, detail) => { unmodeled++; io.emit('unmodeled', { reason, ...detail }); };

    const hasInt = io.has('int');
    const word = (a) => regs[a] | (regs[a + 1] << 8);
    const asserted = () => Boolean((status & AINT && regs[REG.enable] & AIEN) || (status & NPINTR && regs[REG.enable] & NPIEN));
    /* 开漏低有效：拉低 = 驱动 0，释放 = 交给上拉；只在本器件的驱动变化时才写 */
    const updateInt = () => {
      if (!hasInt) return;
      const level = asserted() ? 0 : null;
      if (level !== driven) { driven = level; io.drive('int', level); }
    };

    const countOf = (mean, ch, again, steps) => {
      const scale = GAINS[again].ratio[ch] * steps * (ch === 0 ? refScaleInv0 : refScaleInv1);
      const max = steps === 1 ? 36863 : 65535;
      const v = Math.floor(mean * scale + FLOOR_SLACK);
      return v < max ? v : max;
    };
    /* 输入变化前先把旧值按时长计入当前积分窗口 */
    const integrate = () => {
      if (!cycle) return;
      const now = io.nowUs();
      const dt = now - cycle.fromUs;
      cycle.sum[0] += light.ch0 * dt;
      cycle.sum[1] += light.ch1 * dt;
      cycle.fromUs = now;
    };
    const interrupts = (c0) => {
      if (c0 < word(THRESHOLDS.noPersist[0]) || c0 > word(THRESHOLDS.noPersist[1])) status |= NPINTR;
      const outside = c0 < word(THRESHOLDS.persist[0]) || c0 > word(THRESHOLDS.persist[1]);
      outOfRange = outside ? outOfRange + 1 : 0;
      const needed = PERSISTENCE[regs[REG.persist] & 0x0f];
      if (needed === 0 || outOfRange >= needed) status |= AINT;
    };
    const finish = () => {
      integrate();
      const { again, steps, sum, startUs } = cycle;
      const span = io.nowUs() - startUs;
      data[0] = countOf(sum[0] / span, 0, again, steps);
      data[1] = countOf(sum[1] / span, 1, again, steps);
      status |= AVALID; cycles++; cycle = null;
      interrupts(data[0]);
      updateInt();
      io.emit('als', { c0data: data[0], c1data: data[1], gain: GAINS[again].name, integrationMs: steps * 100, status, cycles });
      if (regs[REG.enable] & SAI && asserted()) asleep = true;
      run();
    };
    const begin = () => {
      const now = io.nowUs(); const control = regs[REG.control];
      cycle = { again: (control >> 4) & 0x03, steps: stepsOf(control), startUs: now, fromUs: now, sum: [0, 0], cancel: null };
      cycle.cancel = io.after(cycle.steps * STEP_US, finish);
    };
    const stop = () => { cycle?.cancel(); cycle = null; };
    /* ALS 是否运行只看 PON、AEN 与睡眠：要运行而没在积分就开新周期，不该运行就丢弃进行中的周期 */
    const run = () => {
      const wanted = (regs[REG.enable] & (PON | AEN)) === (PON | AEN) && !asleep;
      if (wanted && !cycle) begin(); else if (!wanted) stop();
    };
    /* 上电复位与 SRESET：寄存器、状态、数据、影子、指针全部回零 */
    const reset = () => {
      stop();
      regs.fill(0); status = 0; data = [0, 0]; shadow = [0, 0];
      pointer = 0; phase = 'idle'; asleep = false; outOfRange = 0;
      updateInt();
    };

    const writeRegister = (a, value) => {
      if (!WRITABLE_MASK[a]) { if (DEFINED_MASK[a]) ignored++; else notModeled('reserved register', { register: a }); return; }
      const prev = regs[a];
      regs[a] = value;
      if (a === REG.enable) {
        if (value & AEN && !(prev & AEN)) status &= ~AVALID;
        asleep = false;
        run(); updateInt();
      } else if (a === REG.control) {
        if (value & SRESET) reset();
      }
    };
    const readRegister = (a) => {
      if (a === 0x14) { shadow[0] = data[0] >> 8; return data[0] & 0xff; }
      if (a === 0x15) return shadow[0];
      if (a === 0x16) { shadow[1] = data[1] >> 8; return data[1] & 0xff; }
      if (a === 0x17) return shadow[1];
      if (a === 0x13) return status;
      if (a === 0x12) return DEVICE_ID;
      if (a === 0x11) return PACKAGE_ID;
      if (!DEFINED_MASK[a]) { notModeled('reserved register', { register: a }); return 0; }
      return regs[a];
    };

    /* 每个写事务的第一个字节是 COMMAND；返回本事务后续字节的去向 */
    const command = (byte) => {
      const field = byte & FIELD_MASK;
      const transaction = byte & TRANSACTION_MASK;
      if (byte & CMD && transaction === NORMAL) { pointer = field; return 'data'; }
      const sf = byte & CMD && transaction === SPECIAL ? SPECIAL_FUNCTIONS[field] : undefined;
      if (!sf) { notModeled('reserved COMMAND (CMD 0, reserved TRANSACTION or special function)', { command: byte }); return 'ignore'; }
      status = (status | (sf.set ?? 0)) & ~(sf.clear ?? 0);
      updateInt();
      return 'ignore';
    };
    const advance = () => { const a = pointer; pointer = (pointer + 1) & FIELD_MASK; return a; };

    io.i2c(ADDRESS, {
      begin: (write) => { if (write) phase = 'command'; },
      write(byte) {
        if (phase === 'command') phase = command(byte);
        else if (phase === 'data') writeRegister(advance(), byte);
        else ignored++;
        return true;
      },
      read: () => readRegister(advance()),
      end: () => { phase = 'idle'; },
    });
    if (io.has('int')) io.wirePull('int', 1);
    reset();

    /* set 与参数同一规格：先全部校验再生效，NaN 与负数进不了积分 */
    const valid = (key, raw) => {
      const spec = SCENE[key];
      const value = spec.parse(raw);
      if (!spec.check(value)) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (tsl2591): set ${key} = ${JSON.stringify(raw)} is invalid (${spec.hint})`, { exit: EXIT.USAGE });
      return value;
    };

    return {
      state: () => {
        const control = regs[REG.control];
        return {
          ch0: light.ch0, ch1: light.ch1, refGain: reference.gain.name, refMs: reference.steps * 100,
          enable: regs[REG.enable], control, gain: GAINS[(control >> 4) & 0x03].name, integrationMs: stepsOf(control) * 100,
          persist: regs[REG.persist] & 0x0f,
          thresholds: { low: word(THRESHOLDS.persist[0]), high: word(THRESHOLDS.persist[1]), npLow: word(THRESHOLDS.noPersist[0]), npHigh: word(THRESHOLDS.noPersist[1]) },
          c0data: data[0], c1data: data[1], status,
          avalid: Boolean(status & AVALID), aint: Boolean(status & AINT), npintr: Boolean(status & NPINTR), interrupt: asserted(),
          integrating: cycle !== null, asleep, outOfRange, cycles, ignored, unmodeled,
        };
      },
      /* 断电取消积分（世界层已释放 INT）；上电即上电复位 */
      power: (on) => {
        stop();
        if (on) reset(); else driven = null;
      },
      actions: {
        set: (a) => {
          const next = Object.fromEntries(CHANNELS.filter((key) => a[key] !== undefined).map((key) => [key, valid(key, a[key])]));
          integrate();
          Object.assign(light, next);
        },
      },
    };
  },
};
