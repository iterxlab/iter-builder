/**
 * [INPUT]: 依赖 node:net、node:child_process，../../world/port 的 McuPort，../renode 的 ensureRenode/renodePath，core/proc 的 killTree，./stm32 的系列数据，../../simtime 的 NO_SIMTIME（运行中按同步行协议的虚拟时间报告仿真时刻）。
 * [OUTPUT]: 对外提供 stm32Caps(series)（端口能力）、runStm32（读时钟再运行，sim 入口用它）、probeClocks（先跑一小段读出固件配置的时钟）、runRenodePort（可接电路的运行）、createPort（会话的 McuPort，引脚按系列表解析；离线测试用）、i2cSession、spiSession。
 * [POS]: sim/engines/renode 的会话层；启动 Renode，配置连接主机的 I2C/SPI 总线，收发行协议并实现 McuPort 的 hw。时间完全跟 Renode 的虚拟时钟走，定时器由桥在虚拟时间上触发，主机快慢不影响结果。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fail, EXIT } from '../../../core/errors.mjs';
import { killTree } from '../../../core/proc.mjs';
import { McuPort } from '../../world/port.mjs';
import { ensureRenode, renodePath, SCRIPT_ERROR } from '../renode.mjs';
import { NO_SIMTIME } from '../../simtime.mjs';
import { busIndex, clocksFromRegisters, renderPlatform } from './stm32.mjs';

const BRIDGE_SOURCE = fileURLToPath(new URL('./bridge/IterbBridge.cs', import.meta.url));
const TICK_US = 5000;
const CLOCK_PROBE_US = 80_000;
const CONNECT_TIMEOUT_MS = 60_000;
/* 定时心跳每 TICK_US 虚拟时间来一次；这么久一条消息都没有，说明 Renode 卡住了 */
const STALL_MS = 120_000;
const at = renodePath;

/* 引脚名 ↔ 端口号与位号 */
const pinParts = (series, pin) => [series.ports.indexOf(pin[1]), Number(pin.slice(2))];
const pinResolver = (series, aliases) => (name) => {
  const target = aliases.get(name) ?? name;
  const m = /^P([A-Z])(\d+)$/.exec(target);
  return m && series.ports.includes(m[1]) && Number(m[2]) <= 15 ? target : null;
};
const gpioHooks = (series) => [...series.ports].flatMap((_, i) => series.gpio.hooks.map((hook) => ({ ...hook, base: series.gpioBase + i * series.gpioStep })));
const hex = (n) => n.toString(16);
const UART_CR3 = 0x14;
const hookList = (series) => [
  ...gpioHooks(series).map(({ base, offset, companion }) => (companion === undefined ? hex(base + offset) : `${hex(base + offset)}:${hex(base + companion)}`)),
  ...(series.adc?.resolution ? [hex(series.adc.resolution.address)] : []),
];
const quietFilters = (series) => gpioHooks(series).filter((h) => h.quiet).map(({ base, offset }) => `F ${hex(base + offset)} 0`);

function bridgePlatform(series, tcpPort, coreHz, devices) {
  const ports = [...series.ports];
  const lines = [
    `dwt: Miscellaneous.IterbDwt @ sysbus 0xE0001000\n    coreHz: ${coreHz}`,
    ...ports.flatMap((p, i) => [`iterbGpio${p}: Miscellaneous.IterbGpio @ none\n    port: ${i}`, `gpioPort${p}:\n    [0-15] -> iterbGpio${p}@[0-15]`]),
    ...devices.map((d) => (d.kind === 'i2c'
      ? `${d.name}:\n    HostBus: ${d.bus}`
      : `${d.periph ?? `iterbSpi${d.bus}`}: Miscellaneous.IterbSpi @ ${d.name}\n    bus: ${d.bus}${d.base ? `\n    cr1Base: 0x${d.base.toString(16)}` : ''}`)),
    `iterbLink: Miscellaneous.IterbLink @ none\n    port: ${tcpPort}\n    uarts: "${series.uarts.join(',')}"\n    gpio: "${ports.map((p) => `gpioPort${p}`).join(',')}"\n    hooks: "${hookList(series).join(',')}"\n    adc: "${series.adc?.name ?? ''}"\n    dma: "${series.dma}"\n    channelDma: "${series.channelDma ?? ''}"\n    uartDma: "${series.buses.uart.map((u) => `${u.name}=${hex(u.base + UART_CR3)}`).join(',')}"`,
  ];
  return `${lines.join('\n\n')}\n`;
}

const HEX_BYTE = Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, '0'));
const HEX_NIBBLE = new Int8Array(128).fill(-1);
for (let i = 0; i < 10; i++) HEX_NIBBLE[48 + i] = i;
for (let i = 0; i < 6; i++) { HEX_NIBBLE[65 + i] = 10 + i; HEX_NIBBLE[97 + i] = 10 + i; }

async function writeScript({ renodeDir, work, series, clocks, tcpPort, devices, elf, gdb }) {
  const stock = await fs.readFile(path.join(renodeDir, series.repl), 'utf8');
  /* 把 IterbBridge.cs 与 ELF 暂存进当前 work 目录，避免 Windows 下源路径含特殊字符/非 ASCII 或 asar 解包路径问题；work 自身经 renodePath 转义空格 */
  const bridgePath = path.join(work, 'IterbBridge.cs');
  let elfPath = elf;
  if (elf) {
    try {
      const stagedElf = path.join(work, 'firmware.elf');
      await fs.copyFile(elf, stagedElf);
      elfPath = stagedElf;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  const script = path.join(work, 'run.resc');
  await Promise.all([
    fs.copyFile(BRIDGE_SOURCE, bridgePath),
    fs.writeFile(path.join(work, 'platform.repl'), renderPlatform(stock, series, clocks)),
    fs.writeFile(path.join(work, 'bridge.repl'), bridgePlatform(series, tcpPort, clocks.coreHz, devices)),
    fs.writeFile(script, [
      `include ${at(bridgePath)}`, 'mach create "iterb"', `machine LoadPlatformDescription ${at(path.join(work, 'platform.repl'))}`,
      `machine LoadPlatformDescription ${at(path.join(work, 'bridge.repl'))}`, `sysbus LoadELF ${at(elfPath)}`,
      /* 每条指令按一个核心周期计，NOP 延时循环才和虚拟时间一致 */
      `cpu PerformanceInMips ${Math.max(1, Math.round(clocks.coreHz / 1e6))}`, ...(gdb ? [`machine StartGdbServer ${gdb}`] : []), 'start', '',
    ].join('\n')),
  ]);
  return script;
}

/* 一个进程一条连接：行文本，来一行处理一行；reply 负责把累积的命令加 K 发回去 */
function openChannel(socket, onLine) {
  let partial = '';
  socket.setNoDelay(true);
  socket.setEncoding('latin1');
  socket.on('data', (chunk) => {
    const data = partial ? partial + chunk : chunk;
    let pos = 0;
    for (;;) {
      const nl = data.indexOf('\n', pos);
      if (nl < 0) break;
      onLine(data.slice(pos, nl));
      pos = nl + 1;
    }
    partial = pos < data.length ? data.slice(pos) : '';
  });
  socket.on('error', () => {});
}

/* 平台描述或桥编译出错时 Renode 把错误打到控制台，然后停在监视器里等输入，不会自己退出 */
const SCRIPT_ERROR_SETTLE_MS = 200;
/* 接通之后的控制台输出是运行流水，只留够排障的一段；启动阶段全留 */
const LOG_KEEP = 1024 * 1024;

async function startRenode({ exe, renodeDir, script, server }) {
  /* 每个会话实例使用 work 内独立配置文件，避免 Windows 并发跑多个 Renode 时读写全局 config 触发 IOException (0xE0434352) */
  const config = path.join(path.dirname(script), 'renode.config');
  const child = spawn(exe, ['--disable-gui', '--console', '--config', config, '-e', `include ${at(script)}`], { cwd: renodeDir, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' });
  let log = '';
  child.on('error', () => {});
  child.stdin.on('error', () => {});
  const socket = await new Promise((resolve, reject) => {
    let done = false;
    const giveUp = (message) => {
      if (done) return;
      done = true; clearTimeout(timer); killTree(child);
      reject(fail('SIM_BRIDGE_FAILED', message, { exit: EXIT.ENV, details: { log } }));
    };
    const collect = (text) => {
      log = done ? (log + text).slice(-LOG_KEEP) : log + text; // 启动失败的根因在最前面，接通之前一个字不丢
      if (!done && SCRIPT_ERROR.test(log)) setTimeout(() => giveUp('Renode could not load the platform or the bridge; see details.log'), SCRIPT_ERROR_SETTLE_MS);
    };
    child.stdout.setEncoding('utf8').on('data', collect);
    child.stderr.setEncoding('utf8').on('data', collect);
    const timer = setTimeout(() => giveUp('Renode did not connect to the device bridge'), CONNECT_TIMEOUT_MS);
    child.once('close', (code) => giveUp(`Renode exited (${code}) before connecting to the device bridge`));
    server.once('connection', (connection) => { done = true; clearTimeout(timer); resolve(connection); });
  });
  return { child, socket, log: () => log };
}

function listen() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, tcpPort: server.address().port }));
  });
}

/* 自带描述的默认时钟只用来跑到固件完成时钟配置，读出 SystemCoreClock 和 APB 分频后就退出 */
const DEFAULT_CLOCKS = { coreHz: 16_000_000, apb1Timer: 16_000_000, apb2Timer: 16_000_000 };

export async function probeClocks({ exe, renodeDir, series, elf }) {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-renode-'));
  const { server, tcpPort } = await listen();
  const script = await writeScript({ renodeDir, work, series, clocks: DEFAULT_CLOCKS, tcpPort, devices: [], elf });
  let renode;
  try {
    renode = await startRenode({ exe, renodeDir, script, server });
    const values = new Map();
    const result = await new Promise((resolve, reject) => {
      const send = (text) => renode.socket.write(text);
      openChannel(renode.socket, (line) => {
        const [op, a, b] = line.split(' ');
        if (op === 'v') { values.set(a, b); if (values.size === 2) resolve(values); return; }
        if (op === 'H') send(`A ${CLOCK_PROBE_US}\nK\n`);
        else if (op === 'T') send(`Q SystemCoreClock\nR ${series.cfgr.toString(16)}\nK\n`);
        else if (op === op.toUpperCase()) send('K\n');
      });
      renode.child.once('close', () => reject(fail('SIM_BRIDGE_FAILED', 'Renode exited while reading the firmware clock', { exit: EXIT.ENV, details: { log: renode.log() } })));
    });
    const core = result.get('SystemCoreClock');
    if (core === 'none') throw fail('SIM_CLOCK_UNKNOWN', 'the firmware has no SystemCoreClock symbol, so its clock cannot be read', { exit: EXIT.ENV, fix: 'define the CMSIS variable SystemCoreClock and keep it up to date' });
    if (parseInt(core, 16) === 0) throw fail('SIM_CLOCK_UNKNOWN', `SystemCoreClock is still 0 after ${CLOCK_PROBE_US / 1000} ms of simulated boot`, { exit: EXIT.ENV, fix: 'check that the startup code copies .data, or set SystemCoreClock earlier' });
    return clocksFromRegisters(series, parseInt(core, 16), parseInt(result.get(series.cfgr.toString(16)), 16));
  } finally {
    if (renode) { renode.socket.destroy(); killTree(renode.child); }
    server.close();
    await fs.rm(work, { recursive: true, force: true });
  }
}

/* 按总线连接主机。I2C 的地址在每次事务内判定，监视器单独接入时也要收到地址头；
 * SPI 若存在引脚重叠（如 F1/F4 的 PB3/PB5 同时属于 SPI1 重映射与 SPI3 默认脚），把未挂独立器件的重叠控制器也桥到同一 SpiBus */
function declaredDevices(port, series) {
  const devices = [];
  port.i2c.forEach((bus, i) => { if (bus.endpoints.length || bus.taps.size) devices.push({ kind: 'i2c', bus: i, name: series.buses.i2c[i].name }); });
  const attachedSpi = new Set();
  port.spi.forEach((bus, i) => {
    if (!bus.peers.length) return;
    const spec = series.buses.spi[i];
    devices.push({ kind: 'spi', bus: i, name: spec.name, base: spec.base, periph: `iterbSpi${i}` });
    attachedSpi.add(i);
  });
  for (const [i, pins] of port._spiPins ?? []) {
    if (!port.spi[i]?.peers.length) continue;
    for (let j = 0; j < series.buses.spi.length; j++) {
      if (attachedSpi.has(j)) continue;
      const alt = series.buses.spi[j];
      if (pins.some(({ sck, mosi }) => alt.sck.includes(sck) && (mosi === undefined || alt.mosi.includes(mosi)))) {
        devices.push({ kind: 'spi', bus: i, name: alt.name, base: alt.base, periph: `iterbSpi${i}_${alt.name}` });
        attachedSpi.add(j);
      }
    }
  }
  return devices;
}

/* Renode 的 F4 ADC 永远回主机喂的值：按固件设的分辨率缩放后再喂，读到的量程才和真实芯片一致 */
function adcFeeder(series, state) {
  const samples = new Map(); let shift = 0;
  const send = (channel, value) => state.out.push(`C 0 ${channel} ${value >>> shift}`);
  return {
    set(pin, volts) {
      const channel = series.adc.channel(pin); const value = Math.round((Math.min(volts, series.adc.vref) / series.adc.vref) * series.adc.full);
      samples.set(channel, value); send(channel, value);
    },
    resolution(register) {
      shift = ((register >>> series.adc.resolution.shift) & 3) * 2;
      for (const [channel, value] of samples) send(channel, value);
    },
    replay() { shift = 0; for (const [channel, value] of samples) send(channel, value); },
  };
}

/** 端口能力：系列数据里有 ADC 才声明 adc；端口与 simCapabilities 共用这一处。 */
export const stm32Caps = (series) => ['gpio-out', 'gpio-in', 'edges', 'timed-read', 'pulses', ...(series.adc ? ['adc'] : []), 'i2c', 'spi', 'uart'];

/** Renode 会话的 McuPort（runRenodePort 用它）：引脚名按系列表的端口与板卡别名解析，芯片没有的引脚在装配电路时 SIM_PIN_UNKNOWN；导出给离线测试核对这一判定。 */
export function createPort({ series, state, adc, aliases }) {
  const spiPins = new Map();
  const hw = {
    nowUs: () => state.baseUs + state.virtualUs,
    input: (pin, level) => { const [p, n] = pinParts(series, pin); state.out.push(`G ${p} ${n} ${level ? 1 : 0}`); },
    adcPin: (pin) => series.adc?.channel(pin) !== undefined,
    analog: (pin, volts) => adc.set(pin, volts),
    boot: () => { state.boot(); },
    halt: () => { state.halt(); },
    idleTo: (us) => { state.baseUs = Math.max(state.baseUs, us); state.virtualUs = 0; },
    retarget: () => {},
    i2cIndex: (sda, scl) => busIndex(series.buses.i2c, sda, 'sda', scl, 'scl'),
    spiIndex: (sck, mosi) => {
      const idx = busIndex(series.buses.spi, mosi, 'mosi', sck, 'sck');
      if (idx >= 0) {
        let list = spiPins.get(idx);
        if (!list) { list = []; spiPins.set(idx, list); }
        list.push({ sck, mosi });
      }
      return idx;
    },
    uartIndex: (tx, rx) => busIndex(series.buses.uart, tx, 'tx', rx, 'rx'),
    console: (bytes) => state.console(bytes),
  };
  const port = new McuPort({
    engine: 'renode', caps: stm32Caps(series), resolve: pinResolver(series, aliases), hw,
    buses: { i2c: series.buses.i2c.length, spi: series.buses.spi.length, uart: series.buses.uart.length },
  });
  port._spiPins = spiPins;
  return port;
}

/* 寄存器写入 → 每只脚的驱动事实；模型不处理内部上下拉，由这里算出来交给 McuPort。寄存器含义归系列数据 */
const pinStateCode = (pin) => (pin.drives ? 4 : 0) | (pin.pull === null ? 0 : pin.pull + 1);

function gpioTracker(series, port, state) {
  const portCount = series.ports.length;
  const banks = new Array(portCount);
  const pinNames = Array.from({ length: portCount }, (_, p) => Array.from({ length: 16 }, (__, n) => `P${series.ports[p]}${n}`));
  const before = new Uint8Array(16);
  const bank = (p) => {
    let b = banks[p];
    if (!b) {
      b = Array.from({ length: 16 }, () => ({ drives: false, pull: null, level: 0 }));
      banks[p] = b;
    }
    return b;
  };
  const apply = (p, n, pin) => port.driver(pinNames[p][n], pin.drives ? pin.level : null, pin.drives ? null : pin.pull);
  return {
    register(address, value, companion) {
      const offset = address - series.gpioBase; const p = Math.floor(offset / series.gpioStep); const pins = bank(p);
      for (let n = 0; n < 16; n++) before[n] = pinStateCode(pins[n]);
      series.gpio.decode(pins, offset % series.gpioStep, value, companion);
      for (let n = 0; n < 16; n++) {
        const pin = pins[n];
        if (before[n] !== pinStateCode(pin)) apply(p, n, pin);
      }
      const filters = series.gpio.filters?.(pins);
      if (filters) {
        const base = series.gpioBase + p * series.gpioStep;
        for (let i = 0; i < filters.length; i++) state.out.push(`F ${hex(base + filters[i][0])} ${hex(filters[i][1])}`);
      }
    },
    edge(p, n, level) {
      const pin = bank(p)[n];
      pin.level = level;
      if (pin.drives) apply(p, n, pin);
    },
    reset() { banks.fill(undefined); },
  };
}

/* 桥只上报被监听的脚：有人监听“任意引脚”（MCU 引脚观测 observe: 'all'）时整组都要监听，否则没被点名的脚的变化永远到不了主机 */
function watchMasks(series, port) {
  const masks = new Array(series.ports.length).fill(port.anyPin.length ? 0xffff : 0);
  for (const [pin, record] of port.pins) {
    if (!record.listeners.length) continue;
    const [p, n] = pinParts(series, pin);
    masks[p] |= 1 << n;
  }
  return masks.flatMap((mask, p) => (mask ? [`M ${p} ${(mask >>> 0).toString(16)}`] : []));
}

/* 一路 I2C 事务：桥的控制器（IterbStm32I2c）逐字节问主机——A = 地址头（起始或重复起始，方向 W/R），回 1 应答 / 0 NACK；
   W = 一个写字节，同样回应答；R = 读 n 个字节；F = 停止。设备模型的 NACK 由控制器置 AF 交给固件，由 STM32 HAL 照真片报错 */
export function i2cSession(port) {
  const open = new Set();
  return (busIndexValue, address, kind, payload) => {
    const bus = port.i2c[busIndexValue];
    if (kind === 'F') { if (open.has(busIndexValue)) bus.stop(); open.delete(busIndexValue); return null; }
    if (kind === 'A') { bus.start(); open.add(busIndexValue); return bus.connect(address, payload === 'W') ? '1' : '0'; }
    if (kind === 'W') return bus.write(parseInt(payload, 16)) ? '1' : '0';
    const count = Number(payload); let hex = '';
    for (let i = 0; i < count; i++) hex += HEX_BYTE[bus.read(i < count - 1) & 0xff];
    return hex;
  };
}

/* 一路 SPI 双向事务：有 MISO 接线的总线走同步 S 帧（逐字节把设备返回的 MISO 交给固件），纯只写总线（如 SPI 屏）走异步批量 s 帧 */
export function spiSession(port) {
  return {
    duplex(busIndexValue, byteHex, modeText) {
      const bus = port.spi[busIndexValue];
      const mode = modeText !== undefined ? Number(modeText) : null;
      const miso = bus.transfer(parseInt(byteHex, 16), { duplex: true, mode });
      return HEX_BYTE[miso & 0xff];
    },
    batch(busIndexValue, hex, modeText) {
      const bus = port.spi[busIndexValue];
      const mode = modeText !== undefined ? Number(modeText) : null;
      const opts = mode === null ? undefined : { mode };
      for (let i = 0, len = hex.length; i + 1 < len; i += 2) {
        const hi = HEX_NIBBLE[hex.charCodeAt(i)];
        const lo = HEX_NIBBLE[hex.charCodeAt(i + 1)];
        if ((hi | lo) < 0) break;
        bus.transfer((hi << 4) | lo, opts);
      }
    },
  };
}

const spiNeedsDuplex = (bus) => bus.peers.some((p) => !p.bits || p.bits.miso() !== undefined);

/* 把协议消息翻译成 McuPort 上的事实；返回值非空表示要回 D。p 为完整切分数组 [op, virtualUs, ...args] */
function createDispatcher({ series, port, state, tracker, adc }) {
  const i2c = i2cSession(port);
  const spi = spiSession(port);
  const fromHex = (hex) => Buffer.from(hex, 'hex');
  /* Renode 的 USART 模型在固件写 DR 的那一刻就发出 CharReceived（桥带着那一刻的虚拟时间交来）：字节排进线路的发送队列，
   * 一帧接一帧在停止位结束时到达外设（world/bus.mjs 的约定）；桥不报固件的波特率与帧格式，帧长按本线的 byteUs（8N1） */
  const serial = (index, hex) => { port.uart[index].send(fromHex(hex)); state.activeUart = index; };
  return {
    E: (p) => tracker.edge(Number(p[2]), Number(p[3]), Number(p[4])),
    e: (p) => tracker.edge(Number(p[2]), Number(p[3]), Number(p[4])),
    P: (p) => {
      const address = parseInt(p[2], 16); const value = parseInt(p[3], 16);
      if (address === series.adc?.resolution?.address) adc.resolution(value);
      else tracker.register(address, value, p[4] === undefined ? 0 : parseInt(p[4], 16));
    },
    I: (p) => i2c(Number(p[2]), Number(p[3]), p[4], p[5]),
    S: (p) => spi.duplex(Number(p[2]), p[3], p[4]),
    s: (p) => spi.batch(Number(p[2]), p[3], p[4]),
    U: (p) => serial(Number(p[2]), p[3]),
    u: (p) => serial(Number(p[2]), p[3]),
    T: () => port.fireDue(),
    H: () => { state.helloed(); },
  };
}

const SYNC_OPS = new Set(['E', 'P', 'I', 'S', 'U', 'T', 'H']);

async function driveRenode({ exe, renodeDir, series, clocks, elf, durationMs, onSerial, signal, attach, realtime = false, gdb, aliases = new Map(), work, server, tcpPort, state, simtime = NO_SIMTIME }) {
  const adc = adcFeeder(series, state);
  const port = createPort({ series, state, adc, aliases });
  let serial = ''; let settle; const finished = new Promise((resolve) => { settle = resolve; });
  series.uarts.forEach((_, i) => {
    port.uart[i].onConsole((b) => { const s = String.fromCharCode(b); serial += s; onSerial?.(s); });
    port.uart[i].feed = (b) => { state.out.push(`W ${i} ${HEX_BYTE[b & 0xff]}`); return true; };
  });
  const tracker = gpioTracker(series, port, state);
  const world = attach?.(port);
  const dispatch = createDispatcher({ series, port, state, tracker, adc });
  const wallStart = performance.now();

  const armAlarm = () => {
    const due = port.nextDueUs();
    if (due === state.armed || !Number.isFinite(due)) return;
    state.armed = due;
    state.out.push(`A ${Math.ceil(due - state.baseUs)}`);
  };
  const flush = (socket, reply) => {
    armAlarm();
    if (reply !== null && reply !== undefined) state.out.push(`D ${reply}`);
    state.out.push('K');
    socket.write(`${state.out.join('\n')}\n`);
    state.out.length = 0;
  };
  const onLine = (socket, line) => {
    const now = performance.now();
    state.lastLine = now;
    const parts = line.split(' '); const op = parts[0];
    state.virtualUs = Number(parts[1]);
    const reply = dispatch[op]?.(parts);
    if (!SYNC_OPS.has(op)) return;
    if (realtime && op === 'T') {
      const lead = state.baseUs / 1000 + state.virtualUs / 1000 - (now - wallStart);
      if (lead > 1) { setTimeout(() => flush(socket, reply), lead); return; }
    }
    if (state.closed) return;
    flush(socket, reply);
  };

  state.helloed = () => {
    const uartMask = port.uart.reduce((mask, link, i) => (link.listeners.length ? mask | (1 << i) : mask), 0);
    const spiMask = port.spi.reduce((mask, bus, i) => (spiNeedsDuplex(bus) ? mask | (1 << i) : mask), 0);
    state.out.unshift(...quietFilters(series), ...watchMasks(series, port), `Y ${uartMask.toString(16)}`, `X ${spiMask.toString(16)}`);
    adc.replay();
  };
  state.console = (bytes) => { for (const b of bytes) state.out.push(`W ${state.activeUart} ${HEX_BYTE[b & 0xff]}`); };
  state.boot = () => {
    state.booting = (async () => {
      const devices = declaredDevices(port, series);
      const script = await writeScript({ renodeDir, work, series, clocks, tcpPort, devices, elf, gdb });
      state.closed = false; state.virtualUs = 0; state.armed = Infinity;
      const renode = await startRenode({ exe, renodeDir, script, server });
      state.renode = renode; state.lastLine = performance.now();
      renode.child.once('close', (code) => {
        if (state.renode === renode && !state.closed) settle({ error: fail('SIM_BRIDGE_FAILED', `Renode exited (${code}) during the simulation`, { exit: EXIT.ENV, details: { log: renode.log() } }) });
      });
      openChannel(renode.socket, (line) => onLine(renode.socket, line));
    })().catch((e) => settle({ error: e }));
  };
  state.halt = () => {
    state.closed = true;
    state.baseUs += state.virtualUs; state.virtualUs = 0;
    tracker.reset();
    if (state.renode) { state.renode.socket.destroy(); killTree(state.renode.child); state.renode = null; }
  };

  const tick = () => { world?.pump(); port.after(TICK_US, tick); };
  if (Number.isFinite(durationMs)) port.at(durationMs * 1000, () => settle({}));
  port.after(TICK_US, tick);
  signal?.addEventListener('abort', () => settle({}), { once: true });
  port.powerOn();
  /* 仿真时刻 = 同步行协议里 Renode 报来的虚拟时间（TICK_US 的世界节拍保证它持续上报） */
  const stopClock = simtime(() => port.nowUs() / 1000);
  /* 关电期间没有 Renode 替我们走时：这里按定时器推进，开电的刺激才等得到 */
  const idle = setInterval(() => { if (!port.powered) { port.idleTo(port.nextDueUs()); port.fireDue(); } }, 1);
  /* GDB 停在断点时虚拟时间本来就不走 */
  const watchdog = gdb ? null : setInterval(() => {
    if (state.renode && performance.now() - state.lastLine > STALL_MS) settle({ error: fail('SIM_TIMEOUT', `Renode made no progress for ${STALL_MS / 1000} s`, { exit: EXIT.ENV, details: { log: state.renode.log() } }) });
  }, 5000);
  try {
    const end = await finished;
    if (end.error) throw end.error;
    state.closed = true;
    port.fireDue();
    return { serial, pins: port.timeline, simulatedMs: Math.round(port.nowUs() / 1000) };
  } finally {
    clearInterval(idle); clearInterval(watchdog); stopClock();
  }
}

/* 工作目录、监听端口、Renode 进程的生命周期都在这里收尾：电路校验失败、进程崩溃走同一条路 */
export async function runRenodePort(req) {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-renode-'));
  const { server, tcpPort } = await listen();
  const state = { out: [], baseUs: 0, virtualUs: 0, activeUart: 0, armed: Infinity, renode: null };
  try {
    return await driveRenode({ ...req, work, server, tcpPort, state });
  } finally {
    if (state.renode) { state.renode.socket.destroy(); killTree(state.renode.child); }
    server.close();
    await fs.rm(work, { recursive: true, force: true });
  }
}

/** sim 的 STM32 入口：先读固件配置的时钟，再按它生成平台运行。不接电路时也走这里，时钟、DWT、DMA 的修正一样生效。 */
export async function runStm32({ ctx, series, elf, ...run }) {
  const { dir, exe } = await ensureRenode(ctx);
  const clocks = await probeClocks({ exe, renodeDir: dir, series, elf });
  const out = await runRenodePort({ exe, renodeDir: dir, series, clocks, elf, ...run });
  return { mcu: series.id, clocks, ...out, notes: [`Renode ${series.id} at ${clocks.coreHz / 1e6} MHz (read from the firmware); UART, I2C, SPI, ADC, GPIO and timers run on chip models, USB is not modelled`] };
}
