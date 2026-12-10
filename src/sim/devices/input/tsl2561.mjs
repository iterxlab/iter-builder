/**
 * [INPUT]: 依赖 ../define 的 address、chipsByParam、num、oneOf、inputs、observe。
 * [OUTPUT]: 对外提供 tsl2561（TAOS TSL2560/TSL2561 两通道光到数字转换器，I2C/SMBus）设备定义。
 * [POS]: sim/devices/input 的 I2C 光传感器（手写：命令字节协议不是寄存器指针）；依据 TAOS《TSL2560, TSL2561 LIGHT-TO-DIGITAL CONVERTER》TAOS059N（2009-03）：
 *        地址（表 1）：ADDR SEL 接 GND / 悬空 / VDD → 0x29 / 0x39 / 0x49。
 *        协议（“SMBus and I2C Protocols”节、表 3）：最高位为 1 的字节是 COMMAND（CMD 位 7、CLEAR 位 6、WORD 位 5、BLOCK 位 4、ADDRESS 位 3:0），存下地址；
 *        最高位为 0 的字节是写到所存地址的数据（Send Byte 协议，COMMAND 上电为 00h，即 CONTROL）；读（Receive Byte）回所存地址的内容。
 *        WORD / BLOCK 的事务里后续字节依次落到下一个地址（Write/Read Word 是低字节、高字节一对，I2C 块读写直到 STOP / NACK，图 14–17）。
 *        寄存器（表 2、4–12）：0h CONTROL（POWER 1:0，写 03h 上电、00h 掉电，写 03h 读回 03h）、1h TIMING（复位 02h：GAIN 位 4 = 16×、Manual 位 3、INTEG 1:0）、
 *        2h–5h 中断阈值、6h INTERRUPT（INTR 5:4、PERSIST 3:0）、Ah ID（PARTNO 7:4：0000 = TSL2560、0001 = TSL2561；REVNO 3:0）、Ch–Fh DATA0/DATA1（低字节在前，上电 0）。
 *        读低字节把同通道高字节锁进影子寄存器，读高字节读影子（表 12 下方）。
 *        转换（“Analog-to-Digital Converter”节、表 6、第 5 页注 5/6/7）：上电后两通道同时积分，结束时双缓冲写入数据寄存器并立即开始下一次；
 *        INTEG 00/01/10 = 13.7/101/402 ms，计数按 11/322、81/322、1 的比例缩放，满量程 5047/37177/65535；低增益是高增益的 1/16。
 *        输入 ch0 / ch1 是“402 ms、低增益（1×）下的计数”（光谱响应与照度换算不建模，固件按手册第 22 页公式自己算 lux）；计数 = floor(输入 × 增益 × 比例)，钳在满量程。
 *        TIMING 在下一次积分开始时生效（手册未写，最少假设）。
 *        Level 中断（INTR = 01，可选引脚 int）：每次转换结束按 DATA0 与 THRESHLOW(2h–3h)/THRESHHIGH(4h–5h) 及 PERSIST(6h[3:0]) 判定，置位时开漏拉低 int，写带 CLEAR(bit6) 的 COMMAND 字节清除并释放；
 *        不建模（计 unmodeled 并发事件）：INTEG = 11 的手动积分、SMBAlert 中断（INTR = 10/11）、保留地址（7h、9h、Bh）与测试寄存器 8h 的读写、
 *        不带 WORD/BLOCK 的同一事务里第二个数据字节（手册只定义了 Send/Write/Read Byte 各一个数据字节）。
 *        写只读寄存器（ID、DATA）计 ignored。REVNO 是参数（默认 0，手册只说“修订号”）；PARTNO 由 part 参数决定。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { address, chipsByParam, int, num, oneOf, inputs, observe } from '../define.mjs';

const PARTS = { TSL2561: { chips: ['TSL2561', 'TSL2561T', 'TSL2561FN', 'TSL2561CL'], partNo: 1 }, TSL2560: { chips: ['TSL2560', 'TSL2560T', 'TSL2560FN', 'TSL2560CL', 'TSL2560CS'], partNo: 0 } };
const CMD = 0x80; const CLEAR = 0x40; const WORD = 0x20; const BLOCK = 0x10;
/* 表 6 与注 5/6：积分时长、相对 402 ms 的比例、满量程 */
const INTEG = [{ us: 13_700, scale: 11 / 322, full: 5047 }, { us: 101_000, scale: 81 / 322, full: 37177 }, { us: 402_000, scale: 1, full: 65535 }];
const RESERVED_MASK = (1 << 0x7) | (1 << 0x8) | (1 << 0x9) | (1 << 0xb);
const READ_ONLY_MASK = (1 << 0xa) | (1 << 0xc) | (1 << 0xd) | (1 << 0xe) | (1 << 0xf);
const SCENE = { ch0: num(0, 65535, 800), ch1: num(0, 65535, 200) };
const ADDRESSES = [0x29, 0x39, 0x49];

export const tsl2561 = {
  type: 'tsl2561', ...chipsByParam('part', PARTS), needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: ['int'], actions: ['set'],
  observations: observe({ number: 'ch0 ch1 data0 data1 control timing integrationMs gain conversions ignored unmodeled', boolean: 'powered interrupt', string: 'part' }, { ch0: 'counts', ch1: 'counts', integrationMs: 'ms' }),
  setParams: inputs(SCENE, {
    ch0: ['counts', 'Channel 0 (visible + IR) ADC counts at 402 ms integration and low gain (1x); the chip scales by integration time and gain.'],
    ch1: ['counts', 'Channel 1 (IR) ADC counts at 402 ms integration and low gain (1x).'],
  }),
  params: { address: { ...address(0x39), check: (v) => ADDRESSES.includes(v), hint: '0x29 (ADDR SEL GND) | 0x39 (float) | 0x49 (VDD)' }, ...SCENE, part: oneOf(Object.keys(PARTS), 'TSL2561'), revision: int(0, 15, 0) },
  create(io) {
    const part = PARTS[io.params.part];
    const idByte = (part.partNo << 4) | io.params.revision;
    let { ch0, ch1 } = io.params;
    const regs = new Uint8Array(16);
    let command = 0; let index = 0; let shadow0 = 0; let shadow1 = 0;
    let pending = null; let activeInteg = INTEG[0]; let conversions = 0; let ignored = 0; let unmodeled = 0;
    let interrupt = false; let outOfRange = 0; let driven;
    const hasInt = io.has('int');
    const report = (reason, detail = {}) => { unmodeled++; io.emit('unmodeled', { reason, ...detail }); };
    const cancel = () => { if (pending) { pending(); pending = null; } };
    const powered = () => (regs[0x0] & 0x03) === 0x03;
    const updateInt = () => {
      if (!hasInt) return;
      const level = interrupt && (regs[0x6] & 0x30) === 0x10 ? 0 : null;
      if (level !== driven) { driven = level; io.drive('int', level); }
    };
    const onConverted = () => {
      pending = null;
      const gain = (regs[0x1] & 0x10) ? 16 : 1;
      const full = activeInteg.full;
      const scale = activeInteg.scale;
      const d0 = Math.min(full, Math.floor(ch0 * gain * scale + 1e-9));
      const d1 = Math.min(full, Math.floor(ch1 * gain * scale + 1e-9));
      regs[0xc] = d0 & 0xff; regs[0xd] = d0 >> 8; regs[0xe] = d1 & 0xff; regs[0xf] = d1 >> 8;
      if ((regs[0x6] & 0x30) === 0x10) {
        const low = regs[0x2] | (regs[0x3] << 8);
        const high = regs[0x4] | (regs[0x5] << 8);
        const persist = regs[0x6] & 0x0f;
        const outside = d0 < low || d0 > high;
        outOfRange = outside ? outOfRange + 1 : 0;
        if (persist === 0 || outOfRange >= persist) interrupt = true;
        updateInt();
      }
      conversions++; io.mark();
      start();
    };
    const start = () => {
      cancel();
      if (!powered()) return;
      const field = regs[0x1] & 0x03;
      if (field === 3) { report('manual integration (INTEG = 11) is not modeled'); return; }
      activeInteg = INTEG[field];
      pending = io.after(activeInteg.us, onConverted);
    };
    const reset = () => { cancel(); regs.fill(0); regs[0x1] = 0x02; command = 0; shadow0 = 0; shadow1 = 0; interrupt = false; outOfRange = 0; updateInt(); };

    const writeData = (reg, value) => {
      if ((RESERVED_MASK >> reg) & 1) { report('reserved or factory-test register', { register: reg }); return; }
      if ((READ_ONLY_MASK >> reg) & 1) { ignored++; return; }
      const was = powered();
      regs[reg] = value;
      if (reg === 0x0 && powered() !== was) start();
      if (reg === 0x6) {
        const intr = value & 0x30;
        if (intr === 0x20 || intr === 0x30) report('SMBAlert interrupt (INTR = 10/11) is not modeled', { value });
        if (intr === 0x00) outOfRange = 0;
        updateInt();
      }
    };
    const readData = (reg) => {
      if (reg === 0xc) { shadow0 = regs[0xd]; return regs[0xc]; }
      if (reg === 0xd) return shadow0;
      if (reg === 0xe) { shadow1 = regs[0xf]; return regs[0xe]; }
      if (reg === 0xf) return shadow1;
      if (reg === 0xa) return idByte;
      if ((RESERVED_MASK >> reg) & 1) { report('reserved or factory-test register', { register: reg }); return 0; }
      return regs[reg];
    };

    io.i2c(io.params.address, {
      begin: () => { index = 0; },
      write(byte) {
        if (byte & CMD) {
          command = byte; index = 0;
          if (byte & CLEAR) { interrupt = false; outOfRange = 0; updateInt(); }
          return true;
        }
        if (index > 0 && !(command & (WORD | BLOCK))) { report('second data byte without WORD/BLOCK', { register: command & 0x0f }); return true; }
        writeData(((command & 0x0f) + index) & 0x0f, byte);
        index++;
        return true;
      },
      read() {
        if (index > 0 && !(command & (WORD | BLOCK))) { report('second byte of a Receive Byte without WORD/BLOCK', { register: command & 0x0f }); return readData(command & 0x0f); }
        const v = readData(((command & 0x0f) + index) & 0x0f);
        index++;
        return v;
      },
    });
    reset();

    return {
      state: () => ({
        part: io.params.part, ch0, ch1, data0: regs[0xc] | (regs[0xd] << 8), data1: regs[0xe] | (regs[0xf] << 8), control: regs[0x0], timing: regs[0x1],
        integrationMs: (regs[0x1] & 3) === 3 ? null : INTEG[regs[0x1] & 3].us / 1000, gain: (regs[0x1] & 0x10) ? 16 : 1, powered: powered(), interrupt, conversions, ignored, unmodeled,
      }),
      power: (on) => { reset(); if (!on) cancel(); },
      actions: { set: (a) => { if (a.ch0 !== undefined) ch0 = Number(a.ch0); if (a.ch1 !== undefined) ch1 = Number(a.ch1); } },
    };
  },
};
