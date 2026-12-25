/**
 * [INPUT]: 依赖可选依赖 avr8js（动态加载，版本钉死 0.21.1），node:fs，../world/port 的 McuPort/runPort，../simtime 的 NO_SIMTIME，./avr/profiles 的芯片档案，./avr/timer 的比较匹配修正，./avr/usb 的 USB 控制器，./avr/eeprom 的预置与报告。
 * [OUTPUT]: 对外提供 AVR_MCUS、avrCaps(profile)（端口能力，与 simCapabilities 共用）、parseIntelHex(text, flashBytes)、spiModeOf(cpu, spiConfig)（SPCR 的 CPOL/CPHA → SPI 模式 0..3）、runAvr({hexFile, mcu, fCpu, durationMs, onSerial, attach, signal, realtime, eeprom, aliases, simtime, fuses}) → {serial, pins, cycles, simulatedMs, notes, eeprom, startup}。
 * [POS]: sim 的 AVR 引擎（USART 发送经 ./avr/usart-tx：字节在停止位结束时到达外设；上电后按 ./avr/startup 由熔丝换算的复位时间按住 CPU，hw.halted() 为真，世界照常走）；进程内跑真实固件（ATmega328P/168/2560/1280/32U4），把 GPIO/USART/TWI/SPI/ADC/USB/EEPROM 接到 McuPort（一次 PORT/DDR 写入改动的几只脚整批上报），芯片差异全部是 ./avr/profiles 的档案数据。
 *        定时器用 ./avr/timer 的子类：比较匹配按手册在计数器离开 OCR 的时钟发生（avr8js 0.21.1 早一个计数），快速 PWM 高电平 OCR+1 个计数。
 *        EEPROM 内容由引擎持有、跨越电源循环（冷启动只重建 CPU 与外设），可由 eeprom 段落预置，结束时随结果返回。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import { fail, EXIT } from '../../core/errors.mjs';
import { McuPort, runPort } from '../world/port.mjs';
import { NO_SIMTIME } from '../simtime.mjs';
import { AVR_MCUS, avrBoardProfile, timersFor } from './avr/profiles.mjs';
import { avrTimerClass } from './avr/timer.mjs';
import { attachUsb } from './avr/usb.mjs';
import { attachUsartTx } from './avr/usart-tx.mjs';
import { EEPROM_PHASE_MS, eepromImage, eepromReport } from './avr/eeprom.mjs';
import { avrStartup } from './avr/startup.mjs';

export { AVR_MCUS };

const HEX_NIBBLE = new Int8Array(128).fill(-1);
for (let i = 0; i < 10; i++) HEX_NIBBLE[48 + i] = i;
for (let i = 0; i < 6; i++) { HEX_NIBBLE[65 + i] = 10 + i; HEX_NIBBLE[97 + i] = 10 + i; }

function hexByte(text, pos) {
  const c0 = text.charCodeAt(pos);
  const c1 = text.charCodeAt(pos + 1);
  if (c0 >= 128 || c1 >= 128) return -1;
  const hi = HEX_NIBBLE[c0];
  const lo = HEX_NIBBLE[c1];
  return (hi | lo) < 0 ? -1 : (hi << 4) | lo;
}

export function parseIntelHex(text, flashBytes) {
  const flash = new Uint8Array(flashBytes);
  const n = text.length;
  let base = 0;
  let pos = 0;
  while (pos < n) {
    let end = text.indexOf('\n', pos);
    if (end < 0) end = n;
    let lineEnd = end;
    if (lineEnd > pos && text.charCodeAt(lineEnd - 1) === 13) lineEnd--;
    if (text.charCodeAt(pos) === 58 && lineEnd - pos >= 9) { // ':'
      const count = hexByte(text, pos + 1);
      const addrHi = hexByte(text, pos + 3);
      const addrLo = hexByte(text, pos + 5);
      const type = hexByte(text, pos + 7);
      if ((count | addrHi | addrLo | type) >= 0) {
        if (type === 0) {
          const dst = base + ((addrHi << 8) | addrLo);
          let p = pos + 9;
          for (let i = 0; i < count; i++, p += 2) {
            const c0 = text.charCodeAt(p);
            const c1 = text.charCodeAt(p + 1);
            if (c0 >= 128 || c1 >= 128) break;
            const hi = HEX_NIBBLE[c0];
            const lo = HEX_NIBBLE[c1];
            if ((hi | lo) < 0) break;
            flash[dst + i] = (hi << 4) | lo;
          }
        } else if (type === 2 && lineEnd - pos >= 13) {
          const hi = hexByte(text, pos + 9);
          const lo = hexByte(text, pos + 11);
          if ((hi | lo) >= 0) base = ((hi << 8) | lo) << 4;
        } else if (type === 4 && lineEnd - pos >= 13) {
          const hi = hexByte(text, pos + 9);
          const lo = hexByte(text, pos + 11);
          if ((hi | lo) >= 0) base = ((hi << 8) | lo) << 16;
        }
      }
    }
    pos = end + 1;
  }
  return new Uint16Array(flash.buffer);
}

async function loadAvr8js() {
  try { return await import('avr8js'); } catch {
    throw fail('SIM_ENGINE_MISSING', 'AVR simulation needs the avr8js package', { exit: EXIT.ENV, fix: 'npm install -g avr8js  (or reinstall @iterx/builder with optional dependencies)' });
  }
}

/* 名字解析：PB5、D13、13 都指向同一只脚，对外统一成 Arduino 名（没有 Arduino 名的芯片用端口名）；
 * 板卡 variant 声明的名字（LED_BUILTIN、SDA…）按它们的引脚号解析，与其他引擎一致 */
function pinResolver(profile, aliases = new Map()) {
  const byPort = new Map(Object.entries(profile.names).map(([arduino, chip]) => [chip, arduino]));
  const canonical = new Set([...Object.keys(profile.names), ...(profile.adcOnly ?? [])]);
  return (name) => {
    if (canonical.has(name)) return name;
    if (aliases.has(name)) return numberedPin(aliases.get(name), profile, canonical);
    if (byPort.has(name)) return byPort.get(name);
    if (/^\d+$/.test(name)) return numberedPin(Number(name), profile, canonical);
    return !canonical.size && /^P[A-L][0-7]$/.test(name) ? name : null;
  };
}

function numberedPin(n, profile, canonical) {
  const first = profile.firstAnalog;
  const pin = first !== undefined && n >= first ? `A${n - first}` : `D${n}`;
  return canonical.has(pin) ? pin : null;
}

function portBitNames(byPort, letter) {
  return Array.from({ length: 8 }, (_, bit) => byPort.get(`P${letter}${bit}`) ?? `P${letter}${bit}`);
}

/* 把一个 AVR 端口的 PORT/DDR 写入翻译成驱动事实；输入脚的 PORT 位就是内部上拉。
   一次写入在硬件上同时生效，改动的几只脚整批交给 McuPort：无源器件只按写完后的状态解算，不会按逐位的中间态去驱动别的脚 */
function attachGpio(avr, cpu, letter, byPort, port, inputs) {
  const cfg = avr[`port${letter}Config`];
  if (!cfg) return;
  const io = new avr.AVRIOPort(cpu, cfg);
  const names = portBitNames(byPort, letter);
  names.forEach((name, bit) => inputs.set(name, (level) => io.setPin(bit, level)));
  let lastValue = 0; let lastDdr = 0;
  io.addListener((value) => {
    const ddr = cpu.data[cfg.DDR]; const changed = (value ^ lastValue) | (ddr ^ lastDdr);
    if (!changed) return;
    lastValue = value; lastDdr = ddr;
    if ((changed & (changed - 1)) === 0) {
      const bit = 31 - Math.clz32(changed);
      const high = (value >> bit) & 1;
      if ((ddr >> bit) & 1) port.driver(names[bit], high, null);
      else port.driver(names[bit], null, high ? 1 : null);
      return;
    }
    const facts = [];
    for (let bit = 0; changed >> bit; bit++) {
      if (!((changed >> bit) & 1)) continue;
      const high = (value >> bit) & 1;
      facts.push((ddr >> bit) & 1 ? [names[bit], high, null] : [names[bit], null, high ? 1 : null]);
    }
    port.drivers(facts);
  });
}

function attachTwi(avr, cpu, v, fCpu, bus) {
  const twi = new avr.AVRTWI(cpu, { ...avr.twiConfig, ...v.twi }, fCpu);
  twi.eventHandler = {
    start: (repeated) => { bus.start(repeated); twi.completeStart(); },
    stop: () => { bus.stop(); twi.completeStop(); },
    connectToSlave: (addr, write) => twi.completeConnect(bus.connect(addr, write)),
    writeByte: (value) => twi.completeWrite(bus.write(value)),
    readByte: (ack) => twi.completeRead(bus.read(ack)),
  };
}

/* 总线上的字节是线上顺序（先出线的位在最高位）：SPCR.DORD = 1（LSB 先行）时 SPDR 的值按位倒序上线、收回的线上字节同样倒序进 SPDR；
   CPOL/CPHA 给出的模式随每个字节报给总线 */
const REV8 = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let r = 0;
  for (let b = 0; b < 8; b++) r |= ((i >> b) & 1) << (7 - b);
  REV8[i] = r;
}
const reverse8 = (b) => REV8[b & 0xff];

/* SPI 模式 = CPOL × 2 + CPHA，CPOL 是 SPCR bit 3、CPHA 是 bit 2（ATmega328P 数据手册 SPCR 寄存器节、表“CPOL / CPHA 功能”）。
   avr8js 0.21.1 的 AVRSPI.spiMode 把两位对调了（CPHA × 2 + CPOL），模式 1 与 2 互换，这里直接按寄存器位计算 */
export const spiModeOf = (cpu, config) => (cpu.data[config.SPCR] >> 2) & 3;

const SPI_DUPLEX_OPTS = [0, 1, 2, 3].map((mode) => Object.freeze({ mode, duplex: true }));

function attachSpi(avr, cpu, v, fCpu, bus) {
  const config = { ...avr.spiConfig, ...v.spi };
  const spi = new avr.AVRSPI(cpu, config, fCpu);
  spi.onByte = (value) => {
    const lsb = spi.dataOrder === 'lsbFirst';
    const tx = lsb ? reverse8(value) : value;
    const rx = bus.transfer(tx, SPI_DUPLEX_OPTS[spiModeOf(cpu, config)]);
    const miso = lsb ? reverse8(rx) : rx;
    cpu.addClockEvent(() => spi.completeTransfer(miso), spi.transferCycles);
  };
}

function attachUarts(avr, cpu, v, fCpu, profile, port) {
  profile.buses.usart.forEach((u, i) => {
    const usart = new avr.AVRUSART(cpu, { ...avr.usart0Config, ...(u.regs ?? v.usart0) }, fCpu);
    const link = port.uart[i];
    /* 字节在它那一帧的停止位结束时到达外设（./avr/usart-tx：双缓冲发送器，帧长按 UBRR/U2X/数据位/校验/停止位） */
    /* 起始位时刻 = 到达（停止位结束）减一帧 */
    const tx = attachUsartTx(cpu, usart, (b) => link.fromMcu(b, port.nowUs() - (usart.cyclesPerChar * 1e6) / fCpu));
    link.mcuSending = () => tx.shifting;
    link.feed = (b) => usart.writeByte(b);
  });
}

/* EEPROM：存储体是会话级的（断电保持），每次冷启动只新建控制器；编程时间按片内 RC 计时换算成本次主频的周期数 */
function attachEeprom(avr, cpu, profile, fCpu, backend) {
  const phaseCycles = Math.round((EEPROM_PHASE_MS / 1000) * fCpu);
  new avr.AVREEPROM(cpu, backend, { ...avr.eepromConfig, eepromReadyInterrupt: profile.eeprom.readyVector, eraseCycles: phaseCycles, writeCycles: phaseCycles });
}

function bootMachine({ avr, flash, profile, fCpu, port, onCdc, eeprom }) {
  const cpu = new avr.CPU(flash, profile.sram); const v = profile.vectors ?? {}; const inputs = new Map();
  const Timer = avrTimerClass(avr);
  for (const config of timersFor(avr, profile)) new Timer(cpu, config);
  attachEeprom(avr, cpu, profile, fCpu, eeprom);
  attachUarts(avr, cpu, v, fCpu, profile, port);
  const usb = profile.usb ? attachUsb(cpu, { fCpu, onData: onCdc }) : null;
  const byPort = new Map(Object.entries(profile.names).map(([arduino, chip]) => [chip, arduino]));
  for (const letter of profile.ports) attachGpio(avr, cpu, letter, byPort, port, inputs);
  const { twi, spi, adc: adcPins } = profile.buses;
  if (twi) attachTwi(avr, cpu, v, fCpu, port.i2c[0]);
  if (spi) attachSpi(avr, cpu, v, fCpu, port.spi[0]);
  const adc = adcPins ? new avr.AVRADC(cpu, { ...avr.adcConfig, ...v.adc }) : null;
  return { cpu, inputs, adc, usb };
}

/* 只接一个方向的外设按接了的那根脚归属；两根都没给不属于任何一路 */
export const uartIndex = (usart, tx, rx) => ((tx ?? rx) === undefined ? -1
  : usart.findIndex((u) => (tx === undefined || u.tx === tx) && (rx === undefined || u.rx === rx)));

/** 端口能力：芯片档案里有哪些外设就声明哪些；端口与 simCapabilities 共用这一处。 */
export function avrCaps(profile) {
  const { twi, spi, adc } = profile.buses;
  return ['gpio-out', 'gpio-in', 'edges', 'timed-read', 'pulses', ...(adc ? ['adc'] : []), ...(twi ? ['i2c'] : []), ...(spi ? ['spi'] : []), 'uart'];
}

/* 上电后的复位时间（./avr/startup：熔丝选的 tTOUT + 起振周期）里 CPU 不执行、引脚保持复位态（DDR 全 0，高阻），世界照常走；
 * 复位释放的那一刻 baseUs 定为周期时钟的零点。releases 记每次上电与复位释放的时刻 */
function createAvrPort({ avr, flash, profile, fCpu, onCdc, eeprom, aliases, startupUs }) {
  let m = null; let idleUs = 0; let baseUs = 0; let endCycles = 0; let releaseUs = null;
  const releases = [];
  const { twi, spi, usart, adc } = profile.buses;
  const adcIndex = adc ? new Map(adc.map((p, i) => [p, i])) : null;
  const fCpuPerUs = fCpu / 1e6;
  const usPerCycle = 1e6 / fCpu;
  const toCycles = (us) => (us - baseUs) * fCpuPerUs;
  const avrInstruction = avr.avrInstruction;
  const hw = {
    nowUs: () => (m && releaseUs === null ? baseUs + m.cpu.cycles * usPerCycle : idleUs),
    input: (pin, level) => m?.inputs.get(pin)?.(level),
    ...(profile.adcOnly ? { digitalPin: (pin) => !profile.adcOnly.includes(pin) } : {}),
    adcPin: (pin) => Boolean(adcIndex?.has(pin)),
    analog: (pin, volts) => { if (m?.adc && adcIndex) m.adc.channelValues[adcIndex.get(pin)] = volts; },
    boot: () => {
      m = bootMachine({ avr, flash, profile, fCpu, port, onCdc, eeprom });
      releaseUs = idleUs + startupUs; baseUs = releaseUs;
      releases.push({ powerOnUs: idleUs, releaseUs });
      if (startupUs <= 0) releaseUs = null;
    },
    halt: () => { idleUs = hw.nowUs(); m = null; releaseUs = null; },
    /* 复位时间里 CPU 不执行：运行循环不按时间片切，step 只把时钟推到复位释放 */
    halted: () => releaseUs !== null,
    idleTo: (us) => { idleUs = Math.max(idleUs, us); },
    i2cIndex: (sda, scl) => (twi?.sda === sda && twi?.scl === scl ? 0 : -1),
    spiIndex: (sck, mosi) => (spi?.sck === sck && (mosi === undefined || spi.mosi === mosi) ? 0 : -1),
    uartIndex: (tx, rx) => uartIndex(usart, tx, rx),
    /* 固件的 Serial 走 USB 的芯片（32U4），控制台输入进 CDC 端点；其余进第一路 USART */
    console: (bytes) => { if (m?.usb) m.usb.write(bytes); else if (usart[0]) port.uart[0].write(bytes); },
    step(targetUs) {
      if (releaseUs !== null) {
        idleUs = Math.min(targetUs, releaseUs);
        if (idleUs >= releaseUs) releaseUs = null;
        return;
      }
      const { cpu } = m;
      endCycles = toCycles(targetUs);
      while (cpu.cycles < endCycles) { avrInstruction(cpu); cpu.tick(); }
    },
    retarget: (us) => { endCycles = Math.min(endCycles, toCycles(us)); },
  };
  const port = new McuPort({
    engine: 'avr8js',
    caps: avrCaps(profile),
    resolve: pinResolver(profile, aliases), hw, buses: { i2c: twi ? 1 : 0, spi: spi ? 1 : 0, uart: usart.length },
  });
  return { port, cycles: () => (m ? m.cpu.cycles : 0), releases };
}

/**
 * @param {{hexFile: string, mcu: string, variant?: string, fCpu: number, durationMs: number, onSerial?: (s: string) => void, signal?: AbortSignal, attach?: (port: McuPort) => object, realtime?: boolean,
 *   eeprom?: Array<{at?: number, data: number[]|Uint8Array|string}>, fuses?: {low?: string, high?: string, extended?: string}}} o
 *   fuses：板卡 bootloader.*_fuses；决定上电后的复位时间（./avr/startup），不给时 CPU 上电即执行，结果 startup.level 'unverifiable'
 *   eeprom：EEPROM 初始内容的段落（未覆盖的字节为擦除态 0xFF）；结果的 eeprom 是结束时的内容 {size, sha256, hex}
 *   simtime：../simtime 的 simClock(...)，运行中按墙钟报告仿真时刻（周期时钟）
 */
export async function runAvr(o) {
  const profile = avrBoardProfile(o.mcu, o.variant);
  if (!profile) throw fail('SIM_UNSUPPORTED', `no AVR simulator profile for ${o.mcu}`, { exit: EXIT.ENV, details: { supported: Object.keys(AVR_MCUS) } });
  const avr = await loadAvr8js();
  const flash = parseIntelHex(await fs.readFile(o.hexFile, 'utf8'), profile.flash);
  const eeprom = new avr.EEPROMMemoryBackend(profile.eeprom.bytes);
  eeprom.memory.set(eepromImage(profile.eeprom.bytes, o.eeprom));
  let serial = '';
  const capture = (b) => { const s = String.fromCharCode(b); serial += s; o.onSerial?.(s); };
  const startup = avrStartup({ fuses: o.fuses ?? null, fCpu: o.fCpu, clock: profile.clock });
  const { port, cycles, releases } = createAvrPort({ avr, flash, profile, fCpu: o.fCpu, onCdc: capture, eeprom, aliases: o.aliases, startupUs: startup.us });
  port.uart[0]?.onConsole(capture);
  const world = o.attach?.(port);
  port.powerOn();
  const { simtime = NO_SIMTIME } = o;
  const stopClock = simtime(() => port.nowUs() / 1000);
  try {
    await runPort({ port, durationUs: o.durationMs * 1000, signal: o.signal, realtime: o.realtime, before: () => world?.pump(), step: (us) => port.hw.step(us) });
  } finally { stopClock(); }
  return {
    serial, pins: port.timeline, cycles: cycles(), simulatedMs: Math.round(port.nowUs() / 1000), eeprom: eepromReport(eeprom.memory),
    startup: { ...startup, powerOns: releases.map(({ powerOnUs, releaseUs }) => ({ at: powerOnUs, runAt: releaseUs })) },
    notes: profile.usb ? ['Serial is USB CDC through a modelled host; Serial1 (USART1) output is captured too'] : [],
  };
}
