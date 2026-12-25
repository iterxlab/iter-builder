/**
 * [INPUT]: 依赖可选依赖 rp2040js（动态加载），store/download 的校验下载，node:fs，../world/port 的 McuPort/runPort，../world/text 的 TextScreens，../world/text-frames 的 textFrameOps，../rp2040/variant 的 RP2040_TEXT_BREAK，../simtime 的 NO_SIMTIME。
 * [OUTPUT]: 对外提供 RP2040_CHIPS、RP2040_CAPS（端口能力）、spiFrame(bus, spi, value)（PL022 帧 → 线上字节，带模式；离线测试用）、romFromElf(buf)、shimBreak(mcu, ops)（BKPT 帧 → 文字层与 panic 记录；离线测试用）；接电路时 port.runWarnings() 给出固件 panic（driver 'panic'，消息原文与时刻）、runRp2040({ctx, binFile, fCpu, durationMs, onSerial, attach, realtime, gdb, simtime}) → {serial, pins, simulatedMs}。
 * [POS]: sim 的 RP2040 引擎；树莓派官方 bootrom b2（BSD-3，固定 sha256，运行时下载）+ rp2040js Cortex-M0+，
 *        UART0 与 USB CDC 都收进串口输出（arduino-pico 的 Serial 默认走 USB），全部 GPIO、I2C、SPI、UART、ADC 接到 McuPort，按仿真时钟计时。
 *        引脚级 I2C：接了 I2C 设备的引脚对同时按电平解码（world/i2c-pins），arduino-pico 的零长度探测（I2C 扫描）直接翻引脚，设备照样应答。
 *        屏上文字：仿真变体的替身（sim/rp2040/firmware）在图形库文字入口执行后 BKPT 0x5A，r0/r1 指向帧；这里当场读固件内存交给 port.text，固件从下一条指令继续。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import { fail, EXIT } from '../../core/errors.mjs';
import { download } from '../../store/download.mjs';
import { RP2040_TEXT_BREAK } from '../rp2040/variant.mjs';
import { McuPort, runPort } from '../world/port.mjs';
import { TextScreens } from '../world/text.mjs';
import { watchI2cPins } from '../world/i2c-pins.mjs';
import { textFrameOps } from '../world/text-frames.mjs';
import { NO_SIMTIME } from '../simtime.mjs';

export const RP2040_CHIPS = new Set(['rp2040']);
const BOOTROM = {
  url: 'https://github.com/raspberrypi/pico-bootrom-rp2040/releases/download/b2/b2.elf',
  checksum: 'SHA-256:3a3c4c617d83bc9b910a6fa7bfdffa11ce26ff89370271d861507be821cc49aa', size: 231324, fileName: 'pico-bootrom-b2.elf',
};
const ROM_BYTES = 16 * 1024;
const FLASH_BASE = 0x10000000;

/** ELF32 小端：取物理地址 0 的 PT_LOAD 段作为 16 KB ROM 镜像。 */
export function romFromElf(buf) {
  const phoff = buf.readUInt32LE(0x1c); const phsize = buf.readUInt16LE(0x2a); const phnum = buf.readUInt16LE(0x2c);
  for (let i = 0; i < phnum; i++) {
    const at = phoff + i * phsize;
    if (buf.readUInt32LE(at) !== 1 || buf.readUInt32LE(at + 12) !== 0) continue;
    const off = buf.readUInt32LE(at + 4); const size = Math.min(buf.readUInt32LE(at + 16), ROM_BYTES);
    const rom = new Uint8Array(ROM_BYTES); rom.set(buf.subarray(off, off + size));
    return new Uint32Array(rom.buffer);
  }
  throw fail('SIM_ENGINE_BROKEN', 'RP2040 bootrom ELF has no ROM segment', { exit: EXIT.ENV });
}

async function loadRp2040js() {
  try { return await import('rp2040js'); } catch {
    throw fail('SIM_ENGINE_MISSING', 'RP2040 simulation needs the rp2040js package', { exit: EXIT.ENV, fix: 'npm install -g rp2040js  (or reinstall @iterx/builder with optional dependencies)' });
  }
}

/* --gdb：rp2040js 自己驱动执行循环，只跑到 durationMs 或 signal；设备世界不参与调试会话 */
function runUntil(sim, durationMs, signal) {
  const wallCap = Date.now() + 30_000 + durationMs * 20;
  return new Promise((resolve) => {
    const poll = setInterval(() => {
      if (sim.clock.nanos >= durationMs * 1e6 || Date.now() > wallCap || signal?.aborted) { clearInterval(poll); sim.stop(); resolve(); }
    }, 20);
    sim.execute();
  });
}

/* GDB 服务器：等到真正 listening，端口被占用时报清楚的错，而不是未处理的 error 事件 */
async function gdbServer(sim, port) {
  const { GDBTCPServer } = await import('rp2040js/gdb-tcp-server');
  const server = new GDBTCPServer(sim, port);
  await new Promise((resolve, reject) => {
    server.socketServer.once('listening', resolve);
    server.socketServer.once('error', (e) => reject(fail('SIM_GDB_PORT', `cannot open GDB port ${port}: ${e.code ?? e.message}`, { exit: EXIT.ENV, fix: 'pick another port: --gdb 3334' })));
  });
  return server;
}

/* ------------------------------------------------------------------ *
 *  外设引脚归属（RP2040 数据手册 GPIO 功能表）：表按 4 脚一组、周期重复
 * ------------------------------------------------------------------ */
const UART_GROUP = [0, 1, 1, 0, 0, 1, 1, 0];
const pinNumber = (pin) => Number(pin.slice(2));
/* GPIO CTRL.FUNCSEL：5 = SIO（RP2040 数据手册 GPIO 功能表；rp2040js gpio-pin 的 FUNCTION_SIO） */
const GPIO_FUNCTION_SIO = 5;
const ADC_FIRST_PIN = 26;
const ADC_MAX = 4095;
const ADC_VREF = 3.3;

function i2cIndex(sda, scl) {
  const a = pinNumber(sda); const b = pinNumber(scl);
  return a % 2 === 0 && b % 2 === 1 && ((a >> 1) & 1) === ((b >> 1) & 1) ? (a >> 1) & 1 : -1;
}

/* SPI 按 SCK 归属：GPIO n % 4 = 2 是 SPI(n >> 3 & 1) 的 SCK；给了 MOSI 时它必须是同一实例的 TX（n % 4 = 3） */
export function spiIndex(sck, mosi) {
  const b = pinNumber(sck);
  if (b % 4 !== 2) return -1;
  const index = (b >> 3) & 1;
  if (mosi === undefined) return index;
  const a = pinNumber(mosi);
  return a % 4 === 3 && ((a >> 3) & 1) === index ? index : -1;
}

/* GPIO n % 4 = 0 是 TX、1 是 RX；只接一个方向的外设按接了的那根脚归属，两根都没给不属于任何一路 */
export function uartIndex(tx, rx) {
  const groups = [[tx, 0], [rx, 1]].filter(([pin]) => pin !== undefined)
    .map(([pin, role]) => (pinNumber(pin) % 4 === role ? UART_GROUP[pinNumber(pin) >> 2] : -1));
  return groups.length && groups.every((group) => group === groups[0]) ? groups[0] : -1;
}

/** 端口能力；端口与 simCapabilities 共用这一处。 */
export const RP2040_CAPS = ['gpio-out', 'gpio-in', 'edges', 'timed-read', 'pulses', 'adc', 'i2c', 'spi', 'i2s', 'uart'];

/* 引脚名：板卡 variant 声明的丝印名优先（XIAO RP2040 的 D6 是 GP0），其余按 GP 号 */
const pinResolver = (aliases) => (name) => {
  if (aliases.has(name)) return `GP${aliases.get(name)}`;
  const m = /^(?:GP|GPIO|D)?(\d+)$/.exec(name);
  return m && Number(m[1]) <= 29 ? `GP${Number(m[1])}` : null;
};

/* GPIOPinState → 驱动事实：0/1 输出，3/4 内部上下拉，其余高阻 */
const OUT_OF_STATE = [0, 1, null, null, null, null];
const PULL_OF_STATE = [null, null, null, 1, 0, null];

const SPI_DUPLEX_OPTS = [
  { mode: 0, duplex: true },
  { mode: 1, duplex: true },
  { mode: 2, duplex: true },
  { mode: 3, duplex: true },
];

/* PL022 的 Motorola 帧只有 MSB 先行（arduino-pico 的 LSBFIRST 在软件里倒序），帧就是线上顺序；SPO/SPH 给出模式。
   总线以字节为单位：16 位帧（SSPCR0.DSS = 16）按线上顺序拆成高、低两个字节，MISO 同样拼回；不是整字节的帧宽原样交给总线 */
export function spiFrame(bus, spi, value) {
  const facts = SPI_DUPLEX_OPTS[spi.spiMode] ?? { mode: spi.spiMode, duplex: true };
  const bits = spi.dataBits;
  if (bits <= 8 || bits % 8) return bus.transfer(value, facts);
  let miso = 0;
  for (let shift = bits - 8; shift >= 0; shift -= 8) miso = (miso << 8) | bus.transfer((value >> shift) & 0xff, facts);
  return miso;
}

function bindMachine(lib, mcu, port) {
  for (let i = 0; i < 30; i++) {
    const name = `GP${i}`;
    mcu.gpio[i].addListener((state) => port.driver(name, OUT_OF_STATE[state], PULL_OF_STATE[state]));
  }
  mcu.i2c.forEach((i2c, n) => bindI2c(lib, i2c, port.i2c[n]));
  mcu.spi.forEach((spi, n) => { spi.onTransmit = (v) => spi.completeTransmit(spiFrame(port.spi[n], spi, v)); });
  mcu.uart.forEach((uart, n) => {
    bindUartTx(mcu, uart, port.uart[n]);
    port.uart[n].feed = (b) => { uart.feedByte(b); return true; };
  });
}

/* PL011 发送端（RP2040 数据手册 §4.2；ARM PL011 TRM r1p5 §3.3.3 UARTFR、§3.3.7 UARTLCR_H）。rp2040js 写 DR 当场上报字节、UARTFR 恒报发送 FIFO 空且从不 BUSY：
 * 外设早一整帧收到字节、固件的 uart_tx_wait_blocking（等 BUSY 清零）立即返回。这里把字节排进 32 级发送 FIFO（FEN = 0 时只有一级保持寄存器），
 * 一帧接一帧上线，停止位结束时交给外设；帧长 = (1 + 数据位 + 校验位 + 停止位) × 16 × 波特率除数 / clk_peri（IBRD + FBRD/64、WLEN、PEN、STP2）。
 * UARTFR 的 TXFE（FIFO 空）、TXFF（满）、BUSY（FIFO 非空或移位寄存器在发，直到最后一个停止位发完）按这条队列给出；满时写入丢弃；TX DREQ 只在 FIFO 有空位时有效。 */
const PL011 = { TXFE: 1 << 7, TXFF: 1 << 5, BUSY: 1 << 3, PEN: 1 << 1, STP2: 1 << 3 };
export function bindUartTx(mcu, uart, link) {
  const depth = () => (uart.fifosEnabled ? 32 : 1);
  const frameUs = () => {
    const divider = uart.baudDivider;
    if (!divider) return link.byteUs;
    const bits = 1 + uart.wordLength + (uart.lineCtrlRegister & PL011.PEN ? 1 : 0) + (uart.lineCtrlRegister & PL011.STP2 ? 2 : 1);
    return (bits * 16 * divider * 1e6) / mcu.clkPeri;
  };
  const dreq = () => {
    if (uart.enabled && link.txQueued() < depth()) mcu.dma.setDREQ(uart.dreq.tx); else mcu.dma.clearDREQ(uart.dreq.tx);
  };
  link.onTxStart = dreq;
  const oneByte = [0];
  uart.onByte = (b) => {
    if (link.txQueued() >= depth()) return;
    oneByte[0] = b;
    link.send(oneByte, frameUs());
    dreq();
  };
  const rxFlags = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(uart), 'flags').get;
  Object.defineProperty(uart, 'flags', {
    get() {
      const queued = link.txQueued(); const busy = queued > 0 || link.mcuSending();
      return (rxFlags.call(uart) & ~PL011.TXFE) | (queued === 0 ? PL011.TXFE : 0) | (queued >= depth() ? PL011.TXFF : 0) | (busy ? PL011.BUSY : 0);
    },
  });
}

function bindI2c(lib, i2c, bus) {
  i2c.onStart = (repeated) => { bus.start(repeated); i2c.completeStart(); };
  i2c.onConnect = (address, mode) => i2c.completeConnect(bus.connect(address, mode === lib.I2CMode.Write));
  i2c.onWriteByte = (value) => i2c.completeWrite(bus.write(value));
  i2c.onReadByte = (ack) => i2c.completeRead(bus.read(ack));
  i2c.onStop = () => { bus.stop(); i2c.completeStop(); };
}

/* ------------------------------------------------------------------ *
 *  PIO 时间线：rp2040js 的 PIO 自带墙钟 setTimeout 循环、每步一条指令、不等分频与延时，只累加 cycles 计数。
 *  这里接管调度：每个状态机按“本条指令消耗的 cycles × CLKDIV”排到仿真时钟上，波形因此是时间真实的
 * ------------------------------------------------------------------ */
function pioTimeline(mcu) {
  const slots = mcu.pio.flatMap((pio) => {
    pio.run = () => {};
    return pio.machines.map((m) => ({ pio, m, due: 0 }));
  });
  const sLen = slots.length;
  return {
    active: () => !mcu.pio[0].stopped || !mcu.pio[1].stopped,
    run(now) {
      for (let i = 0; i < sLen; i++) {
        const slot = slots[i];
        const m = slot.m;
        if (!m.enabled) { slot.due = now; continue; }
        if (slot.due > now) continue;
        let stepped = false;
        while (slot.due <= now) {
          const before = m.cycles;
          m.step();
          const delta = m.cycles - before;
          slot.due += (delta > 1 ? delta : 1) * ((m.clockDivInt || 65536) + m.clockDivFrac * 0.00390625);
          stepped = true;
        }
        if (stepped) slot.pio.checkChangedPins();
      }
    },
    nextDue() {
      let min = Infinity;
      for (let i = 0; i < sLen; i++) {
        const s = slots[i];
        if (s.m.enabled && s.due < min) min = s.due;
      }
      return min;
    },
  };
}

/* 文字帧上限：替身的帧缓冲是 CHUNK_BYTES + 32 字节，超出说明寄存器不是替身给的，不读 */
const TEXT_FRAME_MAX = 256;

/* 固件调用了 pico-sdk 的 panic()：消息原文、时刻与它在真机上的表现（stdout 默认不进 Serial，固件停住） */
const panicWarning = ({ us, message }) => ({
  driver: 'panic',
  at: us,
  message: `firmware called panic() at ${(us / 1000).toFixed(1)} ms: "${message}". The firmware stops there (pico-sdk panic never returns; its text goes to stdout, which arduino-pico does not route to Serial by default), on hardware as well as in simulation.`,
});

/** BKPT 帧（文字与 panic）：r0 = 帧首地址，r1 = 字节数（操作码 + 载荷）；BKPT 执行时 PC 已越过它，返回后固件接着跑。 */
export function shimBreak(mcu, ops) {
  const at = mcu.core.registers[0] >>> 0; const n = mcu.core.registers[1] >>> 0;
  if (!n || n > TEXT_FRAME_MAX) return;
  const bytes = Buffer.alloc(n);
  for (let i = 0; i < n; i++) bytes[i] = mcu.readUint8(at + i);
  ops[String.fromCharCode(bytes[0])]?.(bytes.subarray(1));
}

function bootSimulator(lib, rom, firmware, ctx, fCpu) {
  const sim = new lib.Simulator(); const mcu = sim.rp2040;
  mcu.clkSys = fCpu;
  /* rp2040js 默认把外设调试日志写 stdout，会污染 --json 信封：只留错误并改走 stderr */
  const quiet = () => {};
  mcu.logger = { debug: quiet, info: quiet, warn: quiet, error: (c, m) => ctx.log.verbose(`[rp2040js ${c}] ${m}`) };
  mcu.loadBootrom(rom);
  mcu.flash.set(firmware, 0);
  mcu.core.PC = FLASH_BASE;
  return sim;
}

function createRp2040Port({ lib, rom, firmware, ctx, onCdc, gdb, fCpu, aliases }) {
  /* 仿真主频跟随固件的 build.f_cpu：arduino-pico 默认 200 MHz，rp2040js 默认 125 MHz，不对齐则 PIO 分频、PWM 全部偏 1.6 倍 */
  const CYCLE_NS = 1e9 / fCpu;
  const INV_CYCLE_NS = fCpu / 1e9;
  let sim = null; let cdc = null; let pio = null; let baseUs = 0; let idleUs = 0; let endNanos = 0;
  /* CPU 等待中断：直接跳到下一个闹钟、PIO 状态机或这一步的终点，三者取最近 */
  const idleNanos = (clock) => {
    const alarm = clock.nanosToNextAlarm;
    const left = endNanos - clock.nanos;
    const pioIn = pio.active() ? (pio.nextDue() * CYCLE_NS - clock.nanos) : Infinity;
    return Math.max(CYCLE_NS / 8, Math.min(left, alarm > 0 ? alarm : Infinity, pioIn));
  };
  const hw = {
    nowUs: () => (sim ? baseUs + sim.clock.nanos / 1000 : idleUs),
    input: (pin, level) => sim?.rp2040.gpio[pinNumber(pin)].setInputValue(Boolean(level)),
    adcPin: (pin) => pinNumber(pin) >= ADC_FIRST_PIN,
    analog: (pin, volts) => { if (sim) sim.rp2040.adc.channelValues[pinNumber(pin) - ADC_FIRST_PIN] = Math.round((volts / ADC_VREF) * ADC_MAX); },
    boot() {
      baseUs = idleUs;
      sim = bootSimulator(lib, rom, firmware, ctx, fCpu);
      /* --gdb 由 rp2040js 自己的循环执行，PIO 保持它原来的调度 */
      pio = gdb ? null : pioTimeline(sim.rp2040);
      bindMachine(lib, sim.rp2040, port);
      /* MCU 重启：屏随 MCU 掉电，文字面作废；替身的文字帧走 BKPT 0x5A，其余断点照旧交给 rp2040js */
      port.activity.clear(); port.text.reset();
      const otherBreak = sim.rp2040.onBreak;
      sim.rp2040.onBreak = (code) => (code === RP2040_TEXT_BREAK ? shimBreak(sim.rp2040, shimOps) : otherBreak(code));
      cdc = new lib.USBCDC(sim.rp2040.usbCtrl);
      cdc.onSerialData = onCdc;
    },
    halt: () => { idleUs = hw.nowUs(); sim = null; cdc = null; },
    idleTo: (us) => { idleUs = Math.max(idleUs, us); },
    i2cIndex, spiIndex, uartIndex,
    console: (bytes) => { for (const b of bytes) cdc?.sendSerialByte(b); port.uart[0].write(bytes); },
    step(targetUs) {
      const { clock, rp2040 } = sim;
      const { core } = rp2040;
      const pio0 = rp2040.pio[0];
      const pio1 = rp2040.pio[1];
      endNanos = (targetUs - baseUs) * 1000;
      while (clock.nanos < endNanos) {
        clock.tick(core.waiting ? idleNanos(clock) : core.executeInstruction() * CYCLE_NS);
        if (!pio0.stopped || !pio1.stopped) pio.run(clock.nanos * INV_CYCLE_NS);
      }
    },
    retarget: (us) => { endNanos = Math.min(endNanos, (us - baseUs) * 1000); },
  };
  const port = new McuPort({
    engine: 'rp2040js', caps: RP2040_CAPS, resolve: pinResolver(aliases), hw, buses: { i2c: 2, spi: 2, uart: 2 },
  });
  port.text = new TextScreens({ nowUs: () => port.nowUs() });
  /* arduino-pico 的零长度写（I2C 扫描）不走 I2C 外设，而是 SIO 直接翻 SDA/SCL（Wire.cpp _probe）：接了 I2C 设备的引脚对同时按电平解码 */
  const watchedI2c = new Set();
  port.watchI2cPins = (sda, scl, bus) => {
    const key = `${sda}/${scl}`;
    if (watchedI2c.has(key)) return;
    watchedI2c.add(key);
    /* 只在两只脚都是 SIO 功能（固件直接翻引脚）时解码；I2C 功能下事务由外设交给同一条总线，不重复投递 */
    const sio = (pin) => sim?.rp2040.gpio[pinNumber(pin)].functionSelect === GPIO_FUNCTION_SIO;
    watchI2cPins(port, sda, scl, bus, { decodes: () => sio(sda) && sio(scl) });
  };
  /* 替身经 BKPT 送来的帧：文字（world/text-frames）与 panic 消息（'!'） */
  const panics = [];
  const shimOps = { ...textFrameOps(port), '!': (p) => panics.push({ us: Math.round(port.nowUs()), message: p.toString('utf8') }) };
  port.runWarnings = () => panics.map(panicWarning);
  return { port, simulator: () => sim };
}

export async function runRp2040({ ctx, binFile, fCpu = 125_000_000, aliases = new Map(), durationMs, onSerial, signal, gdb, attach, realtime, simtime = NO_SIMTIME }) {
  const [lib, rom, firmware] = await Promise.all([
    loadRp2040js(),
    download(BOOTROM, ctx).then((p) => fs.readFile(p)).then(romFromElf),
    fs.readFile(binFile),
  ]);
  let serial = '';
  const emit = (s) => { serial += s; onSerial?.(s); };
  const { port, simulator } = createRp2040Port({ lib, rom, firmware, ctx, gdb, fCpu, aliases, onCdc: (buf) => emit(Buffer.from(buf).toString('latin1')) });
  port.uart[0].onConsole((b) => emit(String.fromCharCode(b)));
  const world = attach?.(port);
  port.powerOn();
  /* 两条路径都读同一个仿真时钟（rp2040js 的 clock.nanos）；GDB 停在断点时它不走，speed 如实为 0 */
  const stopClock = simtime(() => port.nowUs() / 1000);
  try {
    if (gdb) {
      /* rp2040js 自带的 GDB 远程协议服务器：gdb 连上即可断点/单步；时长由 signal 结束 */
      const server = await gdbServer(simulator(), gdb);
      try { await runUntil(simulator(), durationMs, signal); } finally { server.socketServer.close(); }
    } else {
      await runPort({ port, durationUs: durationMs * 1000, signal, realtime, before: () => world?.pump(), step: (us) => port.hw.step(us) });
    }
  } finally { stopClock(); }
  simulator()?.rp2040.pio.forEach((p) => p.stop());
  return { serial, pins: port.timeline, simulatedMs: Math.round(port.nowUs() / 1000) };
}
