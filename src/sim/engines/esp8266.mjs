/**
 * [INPUT]: 依赖 ./esp8266/wasm/esp8266_emu_wasm.mjs（MIT 许可 LX106 纯文本 base64 WASM 内核）、../esp8266/port 的 createEsp8266Port 与 esp8266Caps、
 *          ../esp8266/wifi-bridge 的 createEsp8266WifiBridge、../world/port 的 PHASE 与 runPort、../simtime 的 NO_SIMTIME、../../core/errors。
 * [OUTPUT]: 对外提供 ESP8266_CHIPS、esp8266Caps、esp8266ProfileFor(board)、createEsp8266Runtime(...)、runEsp8266(...)（无头）、runEsp8266Port(...)（接电路）。
 * [POS]: sim 的 ESP8266 / ESP8285 受控虚拟时钟 WASM 引擎；进程内运行真实 Arduino-ESP8266 3.1.2 固件（NodeMCU / ESP-01S / ESP-01 ESP8285 / D1 Mini），
 *        GPIO0..16 边沿、FRC1/FRC2 PWM/Servo/Ticker、SPI0 Flash/EEPROM/LittleFS 与 HSPI 寄存器在内核原生建模，ADC/I2C/Wi-Fi STA+SoftAP 经专用 MMIO 桥接 McuPort。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import { EXIT, fail } from '../../core/errors.mjs';
import { createEsp8266Port, esp8266Caps, nonosResetToIdfCode } from '../esp8266/port.mjs';
import { createEsp8266WifiBridge } from '../esp8266/wifi-bridge.mjs';
import { NO_SIMTIME, stallError, stallWatch } from '../simtime.mjs';
import { PHASE, runPort } from '../world/port.mjs';
import createEsp8266Wasm from './esp8266/wasm/esp8266_emu_wasm.mjs';

export { esp8266Caps };
export const ESP8266_CHIPS = new Set(['esp8266']);

const TICKS_PER_US = 160;
const BATCH_US = 250;
const HEADLESS_BATCH_US = 2000;
const YIELD_MS = 8;
const tickOver = () => new Promise(setImmediate);

const RUN = { SLICE: 0, SOFT_RESET: 1, WDT_RESET: 2, HALT: 3 };
const OP = {
  BOOT_SETUP: 1,
  SEED_GET: 2,
  ADC_READ: 3,
  I2C_INIT: 10,
  I2C_WRITE: 11,
  I2C_READ: 12,
  WIFI_STA_CONFIG: 20,
  WIFI_STA_CONNECT: 21,
  WIFI_STA_DISCONN: 22,
  WIFI_STA_GOT_IP: 23,
  WIFI_AP_CONFIG: 24,
  WIFI_AP_START: 25,
  WIFI_AP_STOP: 26,
  NET_TX: 27,
  NET_RX_PEEK: 28,
  NET_RX_POP: 29,
  WIFI_EVT_POP: 30,
};

const GPIO_NAMES = Array.from({ length: 17 }, (_, i) => `GPIO${i}`);

function parseFlashSizeText(text) {
  const m = /^\s*(\d+)\s*([kmg])?b?\s*$/i.exec(String(text ?? ''));
  if (!m) return 0;
  const n = Number(m[1]);
  const unit = (m[2] ?? '').toLowerCase();
  if (unit === 'm') return n * 1024 * 1024;
  if (unit === 'k') return n * 1024;
  return n;
}

/** 从解析后的板卡属性提取 ESP8266/ESP8285 仿真档位（chip profile、Flash 容量、variant、SPI 模式）。 */
export function esp8266ProfileFor(board) {
  const boardId = String(board?.id?.board ?? '').toLowerCase();
  const variant = String(board?.props?.resolve?.('build.variant') ?? '');
  const flashMode = String(board?.props?.resolve?.('build.flash_mode') ?? 'dio').toLowerCase();
  const flashSizeText = board?.props?.resolve?.('build.flash_size') ?? '';
  const flashSize = parseFlashSizeText(flashSizeText);
  const is8285 = boardId === 'esp8285' || variant.toLowerCase() === 'esp8285';
  const profile = is8285 ? 'esp8285' : (boardId === 'nodemcuv2' ? 'esp12e' : 'esp8266');
  const spiffsStart = Number.parseInt(String(board?.props?.resolve?.('build.spiffs_start') ?? ''), 0);
  return {
    profile,
    flashSize: is8285 ? 0x100000 : flashSize,
    variant,
    flashMode,
    fsOffset: Number.isFinite(spiffsStart) && spiffsStart > 0 ? spiffsStart : null,
  };
}

function readU64Ticks(hi, lo) {
  return (hi >>> 0) * 4294967296 + (lo >>> 0);
}

function splitU64(n) {
  const v = Math.max(0, Math.floor(n));
  const lo = v >>> 0;
  const hi = Math.floor(v / 4294967296) >>> 0;
  return [lo, hi];
}

function detectFlashSize(bin, explicitSize, profile) {
  if (profile === 'esp8285') return 0x100000;
  if (profile === 'esp8285h16') return 0x200000;
  if (explicitSize && explicitSize >= 0x40000) return explicitSize;
  const code = (bin[3] ?? 0x40) >> 4;
  const map = { 0: 0x80000, 1: 0x40000, 2: 0x100000, 3: 0x200000, 4: 0x400000, 5: 0x200000, 6: 0x400000, 8: 0x800000, 9: 0x1000000 };
  return map[code] ?? 0x400000;
}

function buildInitialFlash(bin, flashSize, dataBuf = null, dataOffset = null) {
  const total = Math.max(flashSize, bin.length, dataBuf && dataOffset != null ? dataOffset + dataBuf.length : 0);
  const img = new Uint8Array(total);
  img.fill(0xff);
  img.set(bin, 0);
  if (dataBuf && dataOffset != null && dataOffset >= 0) img.set(dataBuf, dataOffset);
  return img;
}

function guestString(mod, guestAddr, len) {
  if (!guestAddr || !len) return '';
  const n = mod._emu_read_guest(guestAddr >>> 0, Math.min(len, mod._emu_scratch_cap()));
  const ptr = mod._emu_scratch_ptr();
  return Buffer.from(mod.HEAPU8.subarray(ptr, ptr + n)).toString('utf8');
}

function guestBytes(mod, guestAddr, len) {
  if (!guestAddr || !len) return Buffer.alloc(0);
  const n = mod._emu_read_guest(guestAddr >>> 0, Math.min(len, mod._emu_scratch_cap()));
  const ptr = mod._emu_scratch_ptr();
  return Buffer.from(mod.HEAPU8.subarray(ptr, ptr + n));
}

function writeGuestBytes(mod, guestAddr, bytes) {
  if (!guestAddr || !bytes.length) return 0;
  const cap = mod._emu_scratch_cap();
  const n = Math.min(bytes.length, cap);
  const ptr = mod._emu_scratch_ptr();
  mod.HEAPU8.set(bytes.subarray(0, n), ptr);
  return mod._emu_write_guest(guestAddr >>> 0, n);
}

/**
 * 创建带完整 McuPort 的 ESP8266/ESP8285 仿真端口。
 * 供 runEsp8266Port 与上层集成测试直接使用；断电保留 Flash 状态（EEPROM / LittleFS 跨电源循环持久化）。
 */
export async function createEsp8266Runtime({
  flashBytes,
  dataBytes = null,
  dataOffset = null,
  profile = 'esp8266',
  flashSize = 0,
  variant = '',
  aliases = new Map(),
  seed,
  emit = () => {},
  log = null,
}) {
  const resolvedFlashSize = detectFlashSize(flashBytes, flashSize, profile);
  const initialFlash = buildInitialFlash(flashBytes, resolvedFlashSize, dataBytes, dataOffset);
  let savedFlash = initialFlash;

  let mod = null;
  let baseUs = 0;
  let clockUs = 0;
  let epochTicks = 0;
  let stopUs = Infinity;
  let fault = null;
  let i2cSda = 'GPIO4';
  let i2cScl = 'GPIO5';
  const lastExt = new Int8Array(17).fill(-2);

  const syncExtInputs = () => {
    if (!mod) return;
    for (let n = 0; n <= 16; n++) {
      const r = port.pins.get(GPIO_NAMES[n]);
      const v = r ? (r.ext ?? r.wire ?? -1) : -1;
      if (v !== lastExt[n]) {
        lastExt[n] = v;
        mod._emu_gpio_set_input(n, v);
      }
    }
  };

  const flushUart = (u = 0) => {
    if (!mod) return;
    const idx = u & 1;
    const n = mod._emu_uart_tx_len(idx);
    if (!n) return;
    const ptr = mod._emu_uart_tx_ptr(idx);
    const bytes = Buffer.from(mod.HEAPU8.subarray(ptr, ptr + n));
    mod._emu_uart_tx_clear(idx);
    if (idx === 0) {
      emit(bytes.toString('utf8'));
    } else {
      for (const [pins, link] of port.uartLines.entries()) {
        if (pins.startsWith('GPIO2|')) {
          link.opened = true;
          link.send(bytes);
        }
      }
    }
  };

  const flushPins = () => {
    if (!mod) return;
    const cnt = mod._emu_pin_events_count();
    if (!cnt) return;
    const ptr = mod._emu_pin_events_ptr();
    const savedClock = clockUs;
    for (let i = 0; i < cnt; i++) {
      const base = ptr + i * 12;
      const t = readU64Ticks(mod.HEAPU32[(base + 4) >> 2], mod.HEAPU32[base >> 2]);
      const pin = mod.HEAPU8[base + 8];
      const out = mod.HEAP8[base + 9];
      const pull = mod.HEAP8[base + 10];
      if (pin <= 16) {
        const evUs = baseUs + Math.max(0, t - epochTicks) / TICKS_PER_US;
        if (evUs > clockUs) clockUs = evUs;
        port.driver(GPIO_NAMES[pin], out === -1 ? null : out, pull === -1 ? null : pull);
      }
    }
    if (savedClock > clockUs) clockUs = savedClock;
    mod._emu_pin_events_clear();
  };

  const syncClockFromWasm = () => {
    if (!mod) return;
    const t = readU64Ticks(mod._emu_tick_hi(), mod._emu_tick_lo());
    const u = baseUs + Math.max(0, t - epochTicks) / TICKS_PER_US;
    if (u > clockUs) clockUs = u;
  };

  const notifyGuest = () => {
    mod?._emu_notify_net();
  };

  const handleBridge = (op, a0, a1, a2, a3) => {
    flushPins();
    syncClockFromWasm();
    switch (op) {
      case OP.BOOT_SETUP: {
        const idfReason = nonosResetToIdfCode(a0);
        port.boot.setup(Buffer.from([idfReason]));
        return 0;
      }
      case OP.SEED_GET: {
        const bytes = port.random.bootSeedBytes();
        writeGuestBytes(mod, a0, bytes);
        return bytes.length;
      }
      case OP.ADC_READ:
        return port.adcRaw();
      case OP.I2C_INIT:
        if (a0 <= 16) i2cSda = GPIO_NAMES[a0];
        if (a1 <= 16) i2cScl = GPIO_NAMES[a1];
        port.i2cBus(i2cSda, i2cScl);
        return 0;
      case OP.I2C_WRITE: {
        const addr = a0 & 0x7f;
        const sendStop = Boolean((a0 >> 8) & 1);
        const data = guestBytes(mod, a1, a2);
        const bus = port.i2cBus(i2cSda, i2cScl);
        bus.start();
        if (!bus.connect(addr, true)) {
          if (sendStop) bus.stop();
          return 2; // address NACK
        }
        for (let i = 0; i < data.length; i++) {
          if (!bus.write(data[i])) {
            if (sendStop) bus.stop();
            return 3; // data NACK
          }
        }
        if (sendStop) bus.stop();
        return 0;
      }
      case OP.I2C_READ: {
        const addr = a0 & 0x7f;
        const sendStop = Boolean((a0 >> 8) & 1);
        const bus = port.i2cBus(i2cSda, i2cScl);
        bus.start();
        if (!bus.connect(addr, false)) {
          if (sendStop) bus.stop();
          return 2; // address NACK
        }
        const out = Buffer.allocUnsafe(a2);
        for (let i = 0; i < a2; i++) out[i] = bus.read(i < a2 - 1);
        if (sendStop) bus.stop();
        writeGuestBytes(mod, a1, out);
        return 0;
      }
      case OP.WIFI_STA_CONFIG: {
        const ssid = guestString(mod, a0, a1);
        const passLen = a3 & 0xff;
        const auth = (a3 >> 8) & 0xff;
        const pass = guestString(mod, a2, passLen);
        wifiBridge.onStaConfig(ssid, pass, auth);
        return 0;
      }
      case OP.WIFI_STA_CONNECT:
        wifiBridge.onStaConnect();
        return 0;
      case OP.WIFI_STA_DISCONN:
        wifiBridge.onStaDisconnect();
        return 0;
      case OP.WIFI_STA_GOT_IP:
        wifiBridge.onStaGotIp(a0 >>> 0);
        return 0;
      case OP.WIFI_AP_CONFIG: {
        const ssid = guestString(mod, a0, a1);
        const passLen = a3 & 0xff;
        const auth = (a3 >> 8) & 0xff;
        const pass = guestString(mod, a2, passLen);
        wifiBridge.onApConfig(ssid, pass, auth);
        return 0;
      }
      case OP.WIFI_AP_START:
        wifiBridge.onApStart();
        return 0;
      case OP.WIFI_AP_STOP:
        wifiBridge.onApStop();
        return 0;
      case OP.NET_TX: {
        const frame = guestBytes(mod, a1, a2);
        return wifiBridge.onTx(a0, frame) ? 1 : 0;
      }
      case OP.NET_RX_PEEK:
        return wifiBridge.peekRx();
      case OP.NET_RX_POP: {
        const item = wifiBridge.popRx();
        if (!item) return 0;
        const n = Math.min(item.frame.length, a1);
        writeGuestBytes(mod, a0, item.frame.subarray(0, n));
        return n;
      }
      case OP.WIFI_EVT_POP: {
        const ev = wifiBridge.popEvt();
        if (!ev) return 0;
        writeGuestBytes(mod, a0, ev.data);
        return ev.kind;
      }
      default:
        return 0;
    }
  };

  const handleSpi = (mode, duplex, ptr, len) => {
    flushPins();
    syncClockFromWasm();
    const bus = port.spiBus('GPIO14');
    const opts = { mode: mode & 3, duplex: Boolean(duplex), mosi: 'GPIO13' };
    for (let i = 0; i < len; i++) {
      const tx = mod.HEAPU8[ptr + i];
      const rx = bus.transfer(tx, opts) & 0xff;
      mod.HEAPU8[ptr + i] = rx;
    }
  };

  const bootWasm = async () => {
    mod = await createEsp8266Wasm();
    mod._onPinFlush = flushPins;
    mod._onUartFlush = flushUart;
    mod._onSpi = handleSpi;
    mod._onBridge = handleBridge;
    mod._onLog = (msg) => log?.verbose?.(`esp8266-wasm: ${msg}`);

    const pPtr = mod._malloc(32);
    mod.stringToUTF8(profile, pPtr, 32);
    const seed32 = Number(port.random.bootSeedBytes().readBigUInt64LE(0) & 0xffffffffn) || 0x9e3779b9;
    const rc = mod._emu_init(pPtr, resolvedFlashSize, seed32);
    mod._free(pPtr);
    if (rc !== 0) {
      const msg = mod.UTF8ToString(mod._emu_halt_reason());
      throw fail('SIM_ENGINE_BROKEN', `esp8266-wasm init failed: ${msg}`, { exit: EXIT.ENV });
    }
    const fPtr = mod._emu_flash_ptr();
    const fSize = mod._emu_flash_size();
    mod.HEAPU8.set(savedFlash.subarray(0, Math.min(savedFlash.length, fSize)), fPtr);
    const bootRc = mod._emu_boot(1, 0, seed32);
    baseUs = clockUs;
    epochTicks = readU64Ticks(mod._emu_epoch_hi(), mod._emu_epoch_lo());
    flushUart(0);
    flushPins();
    if (bootRc === RUN.HALT) {
      const reason = mod.UTF8ToString(mod._emu_halt_reason());
      fault = { at: Math.round(clockUs / 100) / 10, reason, pc: `0x${(mod._emu_cur_pc() >>> 0).toString(16).padStart(8, '0')}`, backtrace: [], report: reason };
      port.stop('fault');
    }
  };

  /* 预先实例化第一份 WASM，确保同步 hw.boot() 零延迟启动 */
  let preloaded = await createEsp8266Wasm();

  const startSync = () => {
    if (!preloaded) throw fail('SIM_ENGINE_BROKEN', 'esp8266-wasm module unavailable for synchronous boot', { exit: EXIT.ENV });
    mod = preloaded;
    preloaded = null;
    mod._onPinFlush = flushPins;
    mod._onUartFlush = flushUart;
    mod._onSpi = handleSpi;
    mod._onBridge = handleBridge;
    mod._onLog = (msg) => log?.verbose?.(`esp8266-wasm: ${msg}`);

    const pPtr = mod._malloc(32);
    mod.stringToUTF8(profile, pPtr, 32);
    const seed32 = Number(port.random.bootSeedBytes().readBigUInt64LE(0) & 0xffffffffn) || 0x9e3779b9;
    const rc = mod._emu_init(pPtr, resolvedFlashSize, seed32);
    mod._free(pPtr);
    if (rc !== 0) {
      const msg = mod.UTF8ToString(mod._emu_halt_reason());
      throw fail('SIM_ENGINE_BROKEN', `esp8266-wasm init failed: ${msg}`, { exit: EXIT.ENV });
    }
    const fPtr = mod._emu_flash_ptr();
    const fSize = mod._emu_flash_size();
    mod.HEAPU8.set(savedFlash.subarray(0, Math.min(savedFlash.length, fSize)), fPtr);
    const bootRc = mod._emu_boot(1, 0, seed32);
    baseUs = clockUs;
    epochTicks = readU64Ticks(mod._emu_epoch_hi(), mod._emu_epoch_lo());
    flushUart(0);
    flushPins();
    if (bootRc === RUN.HALT) {
      const reason = mod.UTF8ToString(mod._emu_halt_reason());
      fault = { at: Math.round(clockUs / 100) / 10, reason, pc: `0x${(mod._emu_cur_pc() >>> 0).toString(16).padStart(8, '0')}`, backtrace: [], report: reason };
      port.stop('fault');
    }
  };

  const hw = {
    nowUs: () => clockUs,
    halted: () => mod === null,
    observeAcross: true,
    input: (pin) => {
      if (!mod || !pin.startsWith('GPIO')) return;
      const n = Number(pin.slice(4));
      if (n < 0 || n > 16) return;
      const r = port.pins.get(pin);
      const v = r ? (r.ext ?? r.wire ?? -1) : -1;
      if (v !== lastExt[n]) {
        lastExt[n] = v;
        mod._emu_gpio_set_input(n, v);
      }
    },
    analog: () => {},
    boot() {
      wifiBridge.reset();
      lastExt.fill(-2);
      if (preloaded) {
        startSync();
        syncExtInputs();
        /* 后台预热下一份实例，便于运行中整机断电再上电同步重开 */
        createEsp8266Wasm().then((next) => { preloaded = next; }).catch(() => {});
      } else {
        /* 兜底：若连续快速重启，复用当前模块前先重置 */
        throw fail('SIM_ENGINE_BROKEN', 'esp8266-wasm instance pool not ready for immediate power-on', { exit: EXIT.ENV });
      }
    },
    halt() {
      if (!mod) return;
      flushUart(0);
      flushUart(1);
      flushPins();
      const fPtr = mod._emu_flash_ptr();
      const fSize = mod._emu_flash_size();
      savedFlash = Uint8Array.from(mod.HEAPU8.subarray(fPtr, fPtr + fSize));
      mod._emu_free();
      mod = null;
      wifiBridge.reset();
    },
    transitionPower(on, apply) {
      if (!on && mod) { flushUart(0); flushUart(1); flushPins(); }
      apply();
    },
    idleTo: (us) => { clockUs = Math.max(clockUs, us); },
    console: (bytes) => {
      if (!mod) return;
      const buf = Buffer.from(bytes);
      const ptr = mod._malloc(buf.length);
      mod.HEAPU8.set(buf, ptr);
      mod._emu_uart_rx(0, ptr, buf.length);
      mod._free(ptr);
    },
    retarget: (us, phase) => { if (phase === PHASE.input) stopUs = Math.min(stopUs, us); },
    step(targetUs) {
      stopUs = targetUs;
      while (clockUs < stopUs && mod && !port.stopped) {
        syncExtInputs();
        const remainUs = stopUs - clockUs;
        const stepUs = Math.min(BATCH_US, remainUs);
        const deltaTicks = Math.max(1, Math.floor(stepUs * TICKS_PER_US));
        const [dLo, dHi] = splitU64(deltaTicks);
        const rc = mod._emu_run_until(dLo, dHi);
        flushPins();
        syncClockFromWasm();
        flushUart(0);
        flushUart(1);
        if (rc === RUN.SOFT_RESET || rc === RUN.WDT_RESET) {
          port.boot.restart('firmware');
          wifiBridge.reset();
          lastExt.fill(-2);
          const nextSeed = Number(port.random.bootSeedBytes().readBigUInt64LE(0) & 0xffffffffn) || 0x9e3779b9;
          const reasonCode = rc === RUN.WDT_RESET ? 4 : 3;
          mod._emu_boot(reasonCode, 1, nextSeed);
          baseUs = clockUs;
          epochTicks = readU64Ticks(mod._emu_epoch_hi(), mod._emu_epoch_lo());
          port.replayInputs();
          syncExtInputs();
          flushUart(0);
          flushPins();
        } else if (rc === RUN.HALT) {
          const reason = mod.UTF8ToString(mod._emu_halt_reason());
          fault = { at: Math.round(clockUs / 100) / 10, reason, pc: `0x${(mod._emu_cur_pc() >>> 0).toString(16).padStart(8, '0')}`, backtrace: [], report: reason };
          port.stop('fault');
          break;
        }
        port.observeBefore(clockUs);
        if (clockUs >= stopUs - 0.001) { clockUs = stopUs; break; }
      }
    },
  };

  const { port } = createEsp8266Port({ aliases, variant, seed, hw });
  const wifiBridge = createEsp8266WifiBridge({ port, notifyGuest });

  return {
    port,
    flashState: () => {
      if (mod) {
        const fPtr = mod._emu_flash_ptr();
        const fSize = mod._emu_flash_size();
        return Uint8Array.from(mod.HEAPU8.subarray(fPtr, fPtr + fSize));
      }
      return savedFlash;
    },
    flush: () => { flushUart(0); flushUart(1); flushPins(); },
    free: () => {
      if (mod) { mod._emu_free(); mod = null; }
      preloaded = null;
    },
    fault: () => fault,
    bootWasm,
  };
}

/** 接电路仿真（带替身、McuPort、外设与虚拟 Wi-Fi）。 */
export async function runEsp8266Port({
  ctx,
  flashImage,
  dataImage = null,
  dataOffset = null,
  profile = 'esp8266',
  flashSize = 0,
  variant = '',
  durationMs,
  onSerial,
  signal,
  attach,
  realtime,
  aliases,
  seed,
  simtime = NO_SIMTIME,
}) {
  const [flashBytes, dataBytes] = await Promise.all([
    fs.readFile(flashImage),
    dataImage ? fs.readFile(dataImage) : null,
  ]);
  let serial = '';
  const rt = await createEsp8266Runtime({
    flashBytes, dataBytes, dataOffset, profile, flashSize, variant, aliases, seed,
    emit: (s) => { serial += s; onSerial?.(s); },
    log: ctx?.log,
  });
  const world = attach(rt.port);
  rt.port.powerOn();
  const stopClock = simtime(() => rt.port.nowUs() / 1000);
  try {
    await runPort({
      port: rt.port,
      durationUs: durationMs * 1000,
      signal,
      realtime,
      before: () => world.pump(),
      step: (us) => rt.port.hw.step(us),
    });
    rt.flush();
    rt.free();
    return {
      serial,
      pins: rt.port.timeline,
      simulatedMs: Math.round(rt.port.nowUs() / 1000),
      ...(rt.fault() ? { fault: rt.fault() } : {}),
    };
  } finally {
    stopClock();
    rt.free();
  }
}

/** 无头仿真（不接电路、无需替身；直接跑真实 .bin 镜像，输出串口与 GPIO 电平时间线）。 */
export async function runEsp8266({
  ctx,
  flashImage,
  dataImage = null,
  dataOffset = null,
  profile = 'esp8266',
  flashSize = 0,
  durationMs,
  onSerial,
  signal,
  seed = 0,
  simtime = NO_SIMTIME,
}) {
  const [flashBytes, dataBytes] = await Promise.all([
    fs.readFile(flashImage),
    dataImage ? fs.readFile(dataImage) : null,
  ]);
  const resolvedSize = detectFlashSize(flashBytes, flashSize, profile);
  const initialFlash = buildInitialFlash(flashBytes, resolvedSize, dataBytes, dataOffset);
  const mod = await createEsp8266Wasm();
  let serial = '';
  const pins = [];
  let fault = null;
  let stoppedBy;
  let epochTicks = 0;

  const flushUart = (u = 0) => {
    if ((u & 1) !== 0) { mod._emu_uart_tx_clear(1); return; }
    const n = mod._emu_uart_tx_len(0);
    if (!n) return;
    const ptr = mod._emu_uart_tx_ptr(0);
    const chunk = Buffer.from(mod.HEAPU8.subarray(ptr, ptr + n)).toString('utf8');
    mod._emu_uart_tx_clear(0);
    serial += chunk;
    onSerial?.(chunk);
  };

  const flushPins = () => {
    const cnt = mod._emu_pin_events_count();
    if (!cnt) return;
    const ptr = mod._emu_pin_events_ptr();
    for (let i = 0; i < cnt; i++) {
      const base = ptr + i * 12;
      const t = readU64Ticks(mod.HEAPU32[(base + 4) >> 2], mod.HEAPU32[base >> 2]);
      const pin = mod.HEAPU8[base + 8];
      const out = mod.HEAP8[base + 9];
      if (pin <= 16 && out !== -1 && pins.length <= 100_000) {
        const ms = Math.max(0, t - epochTicks) / (TICKS_PER_US * 1000);
        pins.push({ ms: Math.round(ms * 1000) / 1000, pin: GPIO_NAMES[pin], level: out });
      }
    }
    mod._emu_pin_events_clear();
  };

  mod._onUartFlush = flushUart;
  mod._onPinFlush = flushPins;
  mod._onLog = (msg) => ctx?.log?.verbose?.(`esp8266-wasm: ${msg}`);

  let stopClock = () => {};
  try {
    const pPtr = mod._malloc(32);
    mod.stringToUTF8(profile, pPtr, 32);
    const seed32 = (seed >>> 0) || 0x9e3779b9;
    mod._emu_init(pPtr, resolvedSize, seed32);
    mod._free(pPtr);
    mod.HEAPU8.set(initialFlash.subarray(0, mod._emu_flash_size()), mod._emu_flash_ptr());
    const bootRc = mod._emu_boot(1, 0, seed32);
    epochTicks = readU64Ticks(mod._emu_epoch_hi(), mod._emu_epoch_lo());
    flushUart(0);
    flushPins();
    if (bootRc === RUN.HALT) {
      const reason = mod.UTF8ToString(mod._emu_halt_reason());
      fault = { at: 0, reason, pc: `0x${(mod._emu_cur_pc() >>> 0).toString(16).padStart(8, '0')}`, backtrace: [], report: reason };
      return { serial, pins, simulatedMs: 0, stoppedBy: 'fault', fault };
    }

    const endTicks = Math.floor(durationMs * 1000 * TICKS_PER_US);
    let ranTicks = 0;
    const nowMs = () => ranTicks / (TICKS_PER_US * 1000);
    stopClock = simtime(nowMs);
    const wallStart = performance.now();
    const stalled = stallWatch(wallStart);
    let yieldedAt = wallStart;
    let iter = 0;

    while (ranTicks < endTicks && !signal?.aborted) {
      if ((iter++ & 7) === 0) {
        const nowWall = performance.now();
        if (nowWall - yieldedAt > YIELD_MS) { await tickOver(); yieldedAt = performance.now(); }
        if (stalled(nowMs(), nowWall)) throw stallError('The ESP8266 emulator', { serial, simulatedMs: Math.round(nowMs()) });
      }
      const before = readU64Ticks(mod._emu_tick_hi(), mod._emu_tick_lo());
      const stepTicks = Math.min(HEADLESS_BATCH_US * TICKS_PER_US, endTicks - ranTicks);
      const [dLo, dHi] = splitU64(stepTicks);
      const rc = mod._emu_run_until(dLo, dHi);
      const after = readU64Ticks(mod._emu_tick_hi(), mod._emu_tick_lo());
      ranTicks += Math.max(0, after - before);
      flushUart(0);
      flushPins();
      if (rc === RUN.SOFT_RESET || rc === RUN.WDT_RESET) {
        mod._emu_boot(rc === RUN.WDT_RESET ? 4 : 3, 1, seed32);
        epochTicks = readU64Ticks(mod._emu_epoch_hi(), mod._emu_epoch_lo());
      } else if (rc === RUN.HALT) {
        const reason = mod.UTF8ToString(mod._emu_halt_reason());
        fault = { at: Math.round(nowMs() * 10) / 10, reason, pc: `0x${(mod._emu_cur_pc() >>> 0).toString(16).padStart(8, '0')}`, backtrace: [], report: reason };
        stoppedBy = 'fault';
        break;
      }
      if (pins.length > 100_000) { stoppedBy = 'pin-limit'; break; }
    }
    return { serial, pins, simulatedMs: Math.round(nowMs()), ...(stoppedBy ? { stoppedBy } : {}), ...(fault ? { fault } : {}) };
  } finally {
    stopClock();
    mod._emu_free();
  }
}
