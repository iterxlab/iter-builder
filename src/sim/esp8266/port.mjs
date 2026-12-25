/**
 * [INPUT]: 依赖 ../world/port 的 McuPort、../world/bus 的 I2cBus/SpiBus/UartLink、../world/i2c-pins 的 watchI2cPins、../world/text 的 TextScreens、
 *          ../esp/boot 的 BootFacts、../esp/radio 的 RadioFacts、../esp/random 的 RandomFacts、../esp/softap-peer 的 SoftApPeer。
 * [OUTPUT]: 对外提供 ESP8266_CAPS、esp8266Caps()、esp8266AdcFullScale(variant)、esp8266PinResolver(aliases)、createEsp8266Port({aliases, variant, seed, hw})。
 * [POS]: sim/esp8266 的端口工厂；将 ESP8266/ESP8285 的 GPIO0..16、A0、I2C、HSPI、UART1、Wi-Fi STA/SoftAP 与启动/随机事实统一接到 McuPort 合同上。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { I2cBus, SpiBus, UartLink } from '../world/bus.mjs';
import { watchI2cPins } from '../world/i2c-pins.mjs';
import { McuPort } from '../world/port.mjs';
import { TextScreens } from '../world/text.mjs';
import { BootFacts } from '../esp/boot.mjs';
import { RadioFacts } from '../esp/radio.mjs';
import { RandomFacts } from '../esp/random.mjs';
import { SoftApPeer } from '../esp/softap-peer.mjs';

export const ESP8266_CAPS = Object.freeze([
  'gpio-out', 'gpio-in', 'pulses', 'adc', 'i2c', 'spi', 'uart', 'wifi', 'wifi-softap-peer',
]);

export const esp8266Caps = () => [...ESP8266_CAPS];

/* ESP8266 裸片 TOUT 引脚满量程 1.0 V；带板载 220k/100k 分压电阻的开发板（NodeMCU、D1 Mini 等）A0 口为 0..3.3 V */
const DIVIDER_VARIANTS = new Set(['nodemcu', 'd1_mini', 'd1', 'huzzah', 'thing', 'modwifi', 'wio']);
export function esp8266AdcFullScale(variant = '') {
  return DIVIDER_VARIANTS.has(String(variant).toLowerCase()) ? 3.3 : 1.0;
}

const FIXED_ALIASES = new Map([
  ['A0', 'A0'], ['ADC0', 'A0'], ['TOUT', 'A0'],
  ['TX', 'GPIO1'], ['TXD', 'GPIO1'], ['TXD0', 'GPIO1'],
  ['RX', 'GPIO3'], ['RXD', 'GPIO3'], ['RXD0', 'GPIO3'],
]);

/** 解析 ESP8266 引脚名：优先板卡 variant 丝印别名（NodeMCU D0..D8 / LED_BUILTIN / SDA / SCL），统一归约到 GPIO0..16 或 A0。 */
export function esp8266PinResolver(aliases = new Map()) {
  return (raw) => {
    const name = String(raw).trim();
    if (FIXED_ALIASES.has(name)) return FIXED_ALIASES.get(name);
    if (aliases.has(name)) {
      const n = aliases.get(name);
      if (n === 17) return 'A0';
      if (n >= 0 && n <= 16) return `GPIO${n}`;
    }
    const m = /^(?:GPIO|IO)?(\d+)$/i.exec(name);
    if (!m) return null;
    const n = Number(m[1]);
    if (n === 17) return 'A0';
    return n >= 0 && n <= 16 ? `GPIO${n}` : null;
  };
}

function dynamicBus(make, buses = new Map()) {
  return (a, b) => {
    const key = b === undefined ? String(a) : `${a}|${b}`;
    if (!buses.has(key)) buses.set(key, make());
    return buses.get(key);
  };
}

/* NonOS SDK rst_reason（user_interface.h: REASON_DEFAULT_RST=0 .. REASON_EXT_SYS_RST=6）→ ESP-IDF RESET_REASONS 下标映射 */
const NONOS_TO_IDF_RESET = {
  0: 1, /* DEFAULT_RST -> power-on */
  1: 7, /* WDT_RST -> wdt */
  2: 4, /* EXCEPTION_RST -> panic */
  3: 6, /* SOFT_WDT_RST -> task-wdt */
  4: 3, /* SOFT_RESTART -> sw */
  5: 8, /* DEEP_SLEEP_AWAKE -> deep-sleep */
  6: 2, /* EXT_SYS_RST -> external */
};

export function nonosResetToIdfCode(nonosReason) {
  return NONOS_TO_IDF_RESET[nonosReason] ?? 0;
}

export function createEsp8266Port({ aliases = new Map(), variant = '', seed, hw }) {
  const i2c = dynamicBus(() => new I2cBus());
  const spi = dynamicBus(() => new SpiBus());
  const uartLines = new Map();
  const adcFullScale = esp8266AdcFullScale(variant);

  const port = new McuPort({
    engine: 'esp8266-wasm',
    caps: esp8266Caps(),
    resolve: esp8266PinResolver(aliases),
    hw: {
      ...hw,
      digitalPin: (pin) => pin !== 'A0',
      adcPin: (pin) => pin === 'A0',
    },
  });

  port.capVia.i2c = 'hal-shim';
  port.capVia.adc = 'hal-shim';
  port.capVia.wifi = 'hal-shim';
  port.capVia['wifi-softap-peer'] = 'hal-shim';

  port.adcFullScale = adcFullScale;
  port.adcRaw = () => {
    const volts = port.analogs.get('A0') ?? 0;
    const clamped = Math.max(0, Math.min(adcFullScale, volts));
    return Math.round((clamped / adcFullScale) * 1023);
  };

  port.i2cBus = i2c;
  const watchedI2c = new Set();
  port.watchI2cPins = (sda, scl, bus) => {
    const key = `${sda}|${scl}`;
    if (watchedI2c.has(key)) return;
    watchedI2c.add(key);
    watchI2cPins(port, sda, scl, bus);
  };
  port.spiBus = (sck) => spi(sck);
  port.uartLink = dynamicBus(() => {
    const link = new UartLink((us, fn) => port.after(us, fn), port);
    link.rx = [];
    link.feed = (byte) => { link.rx.push(byte); return true; };
    return link;
  }, uartLines);
  /* 固件从 UART1 发出的字节：TX 固定在 GPIO2，接在这根脚上的线都听得到 */
  port.uart1Sent = (bytes) => {
    for (const [pins, link] of uartLines) if (pins.split('|')[0] === 'GPIO2') { link.opened = true; link.send(bytes); }
  };

  port.boot = new BootFacts({ nowUs: () => port.nowUs(), emit: (kind, data) => port.lifecycle(kind, data) });
  port.onBoot(() => port.boot.start());
  port.random = new RandomFacts({ seed, boots: () => port.boot.starts });
  port.text = new TextScreens({ nowUs: () => port.nowUs() });
  port.softAp = new SoftApPeer({ nowUs: () => port.nowUs() });
  port.onBoot(() => port.softAp.reset());
  port.radio = new RadioFacts({ nowUs: () => port.nowUs(), onSoftAp: (e) => port.softAp.radio(e) });
  port.runWarnings = () => [...port.boot.warnings()];

  return { port };
}
