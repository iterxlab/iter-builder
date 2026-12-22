/**
 * [INPUT]: 依赖 node:fs 读 ELF，core/errors 的 fail、EXIT；电路规范化结果（devices[].id/type/def.needs）。ELF 布局依据 System V ABI gABI（Elf32_Ehdr、Elf32_Shdr、Elf32_Sym）。
 * [OUTPUT]: 对外提供 elfSymbols(buffer) → Set<string>（已定义符号）、elfFunctions(buffer) / elfFunctionsFromFile(elfFile) → [{addr, size, name}]（已定义函数符号，按地址排序，供 cpu-trace 把 PC 归到函数）、judgeSymbols({mcu, symbols, circuit}) → {blocker, stall, unsupported, warnings}、
 *           driverBypasses() → [{driver, library, chips, victim, why, fix}]（RULES 里绕开替身的条目，library 是能归到的 Arduino 库名或 null）、
 *           takeoverReach(mcu, type) → {level, via}|null、textReach(symbols, family = 'esp32' | 'rp2040') → {observable, libraries, blind, reason?}、
 *           radioReach(symbols) → [{use, symbols}]、linkedRadios({mcu, elfFile}) → {uses: [{use, symbols}], wifiObserved}|null（ESP32 族固件链进了哪些射频 / 网络用途：wifi、wifi-softap、esp-now、ble、bt-classic、bt-hci、sntp、tls），
 *           elfNeedsAppElf(symbols) / needsAppElf(elfFile) → boolean（按需判断是否须调用 esp-emu load_app_elf：仅链进 Wi-Fi / BLE / BT / ESP-NOW / 802.15.4 / Thread / Zigbee 时为真，出错时保守返回 true），
 *           classicBluetoothWarning(uses, refused?) → warnings 条目 | null（经典蓝牙没有建模的诚实缺口），
 *           auditFirmware({mcu, engine, elfFile, circuit}) → {enforce(policy), unsupported, warnings, reach(type), text}（engine 为 rp2040js 时只判文字可观测）。
 * [POS]: sim/esp 的链接审计；ESP 外设靠 --wrap 替身接到主机，固件若链进接不上的东西就会卡死或让设备收不到数据。这里在固件启动前按符号判定，把静默变成明确的结果。
 *        判定全部来自 RULES 与 TAKEOVER_PATHS 两张表，每条规则都有真实固件的链接证据（test/sim/boards.test.mjs、e3-closeout.firmware.test.mjs），判定逻辑的离线回归在 test/sim/audit.test.mjs；只在接电路时运行。
 *        LovyanGFX 的 ESP32 Bus_SPI（直写 GPSPI 与 GPIO 置位/清零寄存器）以 Bus_SPI::init 识别；
 *        Arduino_GFX 的 HWSPI（直写 CS/DC GPIO）、ESP32SPI（库在 ESP32 上的缺省总线，直写 GPSPI 与 GPIO 寄存器）、SWSPI（GPIO 置位/清零寄存器位翻转）三条 ESP 路径以确切 begin 方法识别；
 *        沿用 SPI needs 的保守库级归因，不推断运行时引脚。
 *        经典 ESP32（QEMU）上 IDF 的 ADC 驱动（adc_oneshot_read / adc_continuous_read 在 ELF 里：替身接管 analogRead 后核心不再链进它们）读不到接线电压（adc-idf）；esp-emu 芯片上电压在焊盘上，不报。
 *        stall（固件跑不下去）在任何策略下都抛错；设备级结论（DEVICE_DRIVER_BYPASSED / DEVICE_TAKEOVER_MISSING）在 unsupported='fail' 时抛错，'report' 时逐设备列入 unsupported。
 *        TAKEOVER_PATHS 同时给出接管路径的 level/via（结果里“查得有多真”），与放行判据同源。
 *        射频用途：RADIO_USES 一张表，符号在 ELF 里 = 固件链进了这条路径（--gc-sections 已去掉没被调用的；unless 里的符号在 ELF 里时该条不成立）；它说“链进了”，运行时真用没用、连谁、成没成看结果的 radio.wifi（替身上报）。
 *        经典蓝牙（bt-classic）没有模型：虚拟控制器只有 LE，链进了就由 classicBluetoothWarning 写一条警告，不让“永远等不到连接”被读成固件的问题。
 *        屏上文字：TEXT_HOOKS 的接管入口在 ELF 里才算可观测（level library），TEXT_BLIND 列出画字却不经这些入口的库（U8x8、GFXcanvas、TFT_eSprite、
 *        只经派生类构造的 TFT_eSPI；unless 里的符号在 ELF 里时该条不成立），写进 warnings 与结果的 text.blind。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import { fail, EXIT } from '../../core/errors.mjs';

/* ------------------------------------------------------------------ *
 *  ELF32 小端符号表：Xtensa 与 RISC-V 都是这个形状
 * ------------------------------------------------------------------ */
const SHT_SYMTAB = 2;
const SYM_BYTES = 16;
const ELF_HDR_BYTES = 52;

function sectionOf(elf, index, shoff = elf.readUInt32LE(32), shentsize = elf.readUInt16LE(46)) {
  const at = shoff + index * shentsize;
  return { type: elf.readUInt32LE(at + 4), offset: elf.readUInt32LE(at + 16), size: elf.readUInt32LE(at + 20), link: elf.readUInt32LE(at + 24) };
}

function collectDefined(elf, table, out, shoff, shentsize) {
  const strings = sectionOf(elf, table.link, shoff, shentsize);
  const strOff = strings.offset;
  const end = table.offset + table.size;
  for (let at = table.offset; at < end; at += SYM_BYTES) {
    if (elf.readUInt16LE(at + 14) === 0) continue; // st_shndx 为 0：未定义，引用不算链进来
    const name = strOff + elf.readUInt32LE(at);
    out.add(elf.toString('latin1', name, elf.indexOf(0, name)));
  }
}

function symtabsOf(elf) {
  const isElf32LE = elf.length >= ELF_HDR_BYTES && elf.readUInt32BE(0) === 0x7f454c46 && elf[4] === 1 && elf[5] === 1;
  if (!isElf32LE) throw fail('SIM_IMAGE_MISSING', 'firmware is not a 32-bit little-endian ELF, cannot audit it', { exit: EXIT.ENV });
  const shoff = elf.readUInt32LE(32);
  const shentsize = elf.readUInt16LE(46);
  const shnum = elf.readUInt16LE(48);
  const tables = [];
  for (let i = 0; i < shnum; i++) {
    const at = shoff + i * shentsize;
    if (elf.readUInt32LE(at + 4) === SHT_SYMTAB) {
      tables.push({ type: SHT_SYMTAB, offset: elf.readUInt32LE(at + 16), size: elf.readUInt32LE(at + 20), link: elf.readUInt32LE(at + 24) });
    }
  }
  return { tables, shoff, shentsize };
}

export function elfSymbols(elf) {
  const out = new Set();
  const { tables, shoff, shentsize } = symtabsOf(elf);
  for (const table of tables) collectDefined(elf, table, out, shoff, shentsize);
  return out;
}

/* 已定义的函数符号（STT_FUNC、有长度）按地址排序：CPU 采样把 PC 归到函数（cpu-trace.mjs） */
const STT_FUNC = 2;
export function elfFunctions(elf) {
  const out = [];
  const { tables, shoff, shentsize } = symtabsOf(elf);
  for (const table of tables) {
    const strings = sectionOf(elf, table.link, shoff, shentsize);
    const strOff = strings.offset;
    const end = table.offset + table.size;
    for (let at = table.offset; at < end; at += SYM_BYTES) {
      const size = elf.readUInt32LE(at + 8);
      if (elf.readUInt16LE(at + 14) === 0 || (elf[at + 12] & 0xf) !== STT_FUNC || size === 0) continue;
      const name = strOff + elf.readUInt32LE(at);
      out.push({ addr: elf.readUInt32LE(at + 4), size, name: elf.toString('latin1', name, elf.indexOf(0, name)) });
    }
  }
  return out.sort((a, b) => a.addr - b.addr);
}

/* 按需只读 ELF 头、节头表与 .symtab/.strtab（跳过十几 MB 的 .text/.debug_*），先在 .strtab 用单次编译正则反查目标符号/前缀偏移，
 * 再扫 .symtab 验证 st_shndx !== 0，免去对数万无关符号做 latin1 解码与 Set 分配。 */
const RE_ESCAPE = /[.*+?^${}()|[\]\\]/g;
function compileSymbolFilter(exactList, prefixList = []) {
  const alts = [
    ...[...new Set(exactList)].map((s) => s.replace(RE_ESCAPE, '\\$&')),
    ...[...new Set(prefixList)].map((p) => `${p.replace(RE_ESCAPE, '\\$&')}[^\\0]*`),
  ];
  return new RegExp(`\\0(${alts.join('|')})\\0`, 'g');
}

async function readExact(fh, size, position) {
  const buf = Buffer.allocUnsafe(size);
  let got = 0;
  while (got < size) {
    const { bytesRead } = await fh.read(buf, got, size - got, position + got);
    if (bytesRead === 0) break;
    got += bytesRead;
  }
  return got === size ? buf : buf.subarray(0, got);
}

async function readElfSymtabDescs(fh) {
  const hdr = await readExact(fh, ELF_HDR_BYTES, 0);
  const isElf32LE = hdr.length >= ELF_HDR_BYTES && hdr.readUInt32BE(0) === 0x7f454c46 && hdr[4] === 1 && hdr[5] === 1;
  if (!isElf32LE) throw fail('SIM_IMAGE_MISSING', 'firmware is not a 32-bit little-endian ELF, cannot audit it', { exit: EXIT.ENV });
  const shoff = hdr.readUInt32LE(32);
  const shentsize = hdr.readUInt16LE(46);
  const shnum = hdr.readUInt16LE(48);
  if (shnum === 0 || shentsize < 28) return [];
  const shbuf = await readExact(fh, shnum * shentsize, shoff);
  const tables = [];
  for (let i = 0; i < shnum; i++) {
    const at = i * shentsize;
    if (at + 28 > shbuf.length) break;
    if (shbuf.readUInt32LE(at + 4) === SHT_SYMTAB) {
      const link = shbuf.readUInt32LE(at + 24);
      const linkAt = link * shentsize;
      if (linkAt + 24 <= shbuf.length) {
        tables.push({
          symOff: shbuf.readUInt32LE(at + 16),
          symSize: shbuf.readUInt32LE(at + 20),
          strOff: shbuf.readUInt32LE(linkAt + 16),
          strSize: shbuf.readUInt32LE(linkAt + 20),
        });
      }
    }
  }
  return tables;
}

/** 按节只读 ELF32 文件里的 .symtab/.strtab（跳过 .text/.debug_*），返回按地址排序的已定义函数符号表。 */
export async function elfFunctionsFromFile(elfFile) {
  const fh = await fs.open(elfFile, 'r');
  try {
    const tables = await readElfSymtabDescs(fh);
    const out = [];
    for (const t of tables) {
      if (t.symSize === 0 || t.strSize === 0) continue;
      const [symtab, strtab] = await Promise.all([readExact(fh, t.symSize, t.symOff), readExact(fh, t.strSize, t.strOff)]);
      const str = strtab.toString('latin1');
      const limit = symtab.length - (symtab.length % SYM_BYTES);
      for (let at = 0; at < limit; at += SYM_BYTES) {
        if ((symtab[at + 14] | symtab[at + 15]) === 0 || (symtab[at + 12] & 0xf) !== STT_FUNC) continue;
        const size = (symtab[at + 8] | (symtab[at + 9] << 8) | (symtab[at + 10] << 16) | (symtab[at + 11] << 24)) >>> 0;
        if (size === 0) continue;
        const nameOff = (symtab[at] | (symtab[at + 1] << 8) | (symtab[at + 2] << 16) | (symtab[at + 3] << 24)) >>> 0;
        const end = str.indexOf('\0', nameOff);
        const addr = (symtab[at + 4] | (symtab[at + 5] << 8) | (symtab[at + 6] << 16) | (symtab[at + 7] << 24)) >>> 0;
        out.push({ addr, size, name: end >= 0 ? str.slice(nameOff, end) : str.slice(nameOff) });
      }
    }
    return out.sort((a, b) => a.addr - b.addr);
  } finally {
    await fh.close();
  }
}

async function readMatchingElfSymbols(elfFile, filterRe) {
  const fh = await fs.open(elfFile, 'r');
  try {
    const tables = await readElfSymtabDescs(fh);
    const out = new Set();
    for (const t of tables) {
      if (t.symSize === 0 || t.strSize === 0) continue;
      const strtab = await readExact(fh, t.strSize, t.strOff);
      const rawStr = strtab.toString('latin1');
      const padHead = rawStr.length > 0 && rawStr.charCodeAt(0) !== 0 ? 1 : 0;
      const padTail = rawStr.length > 0 && rawStr.charCodeAt(rawStr.length - 1) !== 0 ? 1 : 0;
      const hay = padHead || padTail ? `${padHead ? '\0' : ''}${rawStr}${padTail ? '\0' : ''}` : rawStr;
      const wantedOffsets = new Map();
      filterRe.lastIndex = 0;
      let m;
      while ((m = filterRe.exec(hay)) !== null) {
        wantedOffsets.set(m.index + 1 - padHead, m[1]);
        filterRe.lastIndex = m.index + m[0].length - 1;
      }
      if (wantedOffsets.size === 0) continue;
      const symtab = await readExact(fh, t.symSize, t.symOff);
      const limit = symtab.length - (symtab.length % SYM_BYTES);
      for (let at = 0; at < limit; at += SYM_BYTES) {
        if ((symtab[at + 14] | symtab[at + 15]) === 0) continue;
        const off = (symtab[at] | (symtab[at + 1] << 8) | (symtab[at + 2] << 16) | (symtab[at + 3] << 24)) >>> 0;
        const name = wantedOffsets.get(off);
        if (name !== undefined) out.add(name);
      }
    }
    return out;
  } finally {
    await fh.close();
  }
}

/* ------------------------------------------------------------------ *
 *  规则表：symbols 任一已定义即命中。stall 表示固件跑不下去；否则是绕开替身的驱动，victim 是收不到数据的设备
 *  library：绕开替身的就是这个 Arduino 库本身的总线代码时写它在 Arduino 库索引里的名字（driverBypasses() 对外公布，宿主据此标注库的仿真可达性）；
 *  IDF API（spi_device_*、i2c 新旧驱动等）与只在部分芯片上才选到绕路后端的库（FastLED 在 C5/C6/H2/P4 选 parlio）不写，库名说不准就不写
 *  符号只收“用户真的调用才会链进来”的那些：核心库靠 gc-sections 去掉没用到的驱动，
 *  例如 i2s_channel_init_pdm_tx_mode 会被 ESP_I2S 库无条件带进来，不能作判据
 * ------------------------------------------------------------------ */
const ESP32_CHIPS = ['esp32', 'esp32s3', 'esp32c3', 'esp32c5', 'esp32c6', 'esp32h2', 'esp32p4'];
/* 摄像头器件在 S3/P4 上由 esp-emu 硬件 I2C/DVP 联合仿真接管，在经典 ESP32 上由 esp_camera_* 替身接管，不受 i2c-idf 规则误杀 */
const COSIM_CAMERA_CHIPS = new Set(['esp32', 'esp32s3', 'esp32p4']);
const CAMERA_DEVICE_TYPES = new Set(['ov2640', 'ov5640', 'ov3660', 'gc2145']);

const RULES = [
  { id: 'ble', chips: ['esp32c5', 'esp32c6', 'esp32h2'], symbols: ['nimble_port_init'],
    stall: 'it uses BLE, and the NimBLE stack on this chip talks to the controller through memory pools the simulator does not model, so initialisation loops on "NimBLE: Received status 0"', fix: 'simulate BLE firmware on ESP32, ESP32-S3 or ESP32-C3' },
  { id: 'parlio', chips: ESP32_CHIPS, symbols: ['parlio_tx_unit_transmit'], victim: { type: 'ws2812' },
    why: 'the parallel-IO driver (FastLED picks it on C5/C6/H2/P4) writes peripheral registers the firmware shim does not see', fix: 'use Adafruit NeoPixel on this chip, or simulate FastLED on ESP32, ESP32-S3' },
  { id: 'rmt-legacy', chips: ESP32_CHIPS, symbols: ['rmt_driver_install'], victim: { type: 'ws2812' },
    why: 'the legacy driver/rmt.h API goes around the firmware shim', fix: 'use the Arduino rmtWrite() API or the driver/rmt_tx.h API' },
  { id: 'spi-device', chips: ESP32_CHIPS, symbols: ['spi_device_transmit', 'spi_device_polling_transmit', 'spi_device_queue_trans', 'spi_device_polling_start'], victim: { needs: 'spi' },
    why: 'spi_device_* talks to the IDF SPI master directly instead of the Arduino SPI HAL', fix: 'use the Arduino SPI library' },
  { id: 'tft-espi', library: 'TFT_eSPI', chips: ESP32_CHIPS, symbols: ['_ZN8TFT_eSPI4initEh'], victim: { needs: 'spi' },
    why: 'TFT_eSPI writes SPI peripheral registers directly instead of going through the Arduino SPI HAL', fix: 'use a display library built on the Arduino SPI class (Adafruit GFX drivers work)' },
  { id: 'arduino-gfx-hwspi', library: 'GFX Library for Arduino', chips: ESP32_CHIPS, symbols: ['_ZN13Arduino_HWSPI5beginEla'], victim: { needs: 'spi' },
    why: 'Arduino_GFX Arduino_HWSPI writes CS/DC GPIO registers directly instead of going through the Arduino GPIO HAL',
    fix: 'use a public Arduino_DataBus transport built on Arduino SPI and digitalWrite, or a display driver that uses the Arduino GPIO HAL' },
  /* Arduino_GFX 1.6.9 在 ESP32 族上的另外两条 SPI 总线（databus/Arduino_ESP32SPI.cpp、Arduino_SWSPI.cpp 的 ESP32 分支）：
   *  Arduino_ESP32SPI 是库在 ESP32 上的缺省总线，begin() 之后直接写 GPSPI 外设寄存器（_spi->dev->data_buf 等）与 CS/DC 的 GPIO 置位/清零寄存器；
   *  Arduino_SWSPI 用 GPIO_OUT_W1TS/W1TC 寄存器翻转 SCK/MOSI/CS/DC。真实 C3 ELF 的链接证据：_ZN16Arduino_ESP32SPI5beginEla、_ZN13Arduino_SWSPI5beginEla。
   *  ESP32SPIDMA / ESP32QSPI 走 spi_device_*（spi-device 规则已收录）；PAR8/PAR16/LCD8/LCD16/RGBPanel/DSIPanel 是并口/RGB/MIPI 面板总线，没有可接的设备模型，不列。 */
  { id: 'arduino-gfx-esp32spi', library: 'GFX Library for Arduino', chips: ESP32_CHIPS, symbols: ['_ZN16Arduino_ESP32SPI5beginEla'], victim: { needs: 'spi' },
    why: 'Arduino_GFX Arduino_ESP32SPI (the library default bus on ESP32) writes SPI peripheral and CS/DC GPIO registers directly instead of going through the Arduino SPI HAL',
    fix: 'use a public Arduino_DataBus transport built on Arduino SPI and digitalWrite, or a display driver built on the Arduino SPI class (Adafruit GFX drivers work)' },
  { id: 'arduino-gfx-swspi', library: 'GFX Library for Arduino', chips: ESP32_CHIPS, symbols: ['_ZN13Arduino_SWSPI5beginEla'], victim: { needs: 'spi' },
    why: 'Arduino_GFX Arduino_SWSPI toggles SCK/MOSI/CS/DC through GPIO set/clear registers instead of the Arduino GPIO HAL',
    fix: 'use a public Arduino_DataBus transport built on Arduino SPI and digitalWrite, or a display driver built on the Arduino SPI class (Adafruit GFX drivers work)' },
  /* LovyanGFX 1.2.36 在 ESP32 族上的 SPI 总线（src/lgfx/v1/platforms/esp32/Bus_SPI.inl）：init() 之后直接写 SPI_CMD_REG / SPI_W0_REG 等 GPSPI 外设寄存器，
   *  DC/CS 经 GPIO.out_w1ts / out_w1tc 置位清零（platforms/esp32/common.hpp），不经过 Arduino SPI 与 GPIO HAL。
   *  真实 C3 ELF 的链接证据（XIAO ESP32-C3 + Panel_GC9A01 + lgfx::Bus_SPI 的手表固件）：_ZN4lgfx2v17Bus_SPI4initEv；它是 Bus_SPI 的虚函数，构造了 Bus_SPI 对象就在 vtable 里。 */
  { id: 'lovyangfx-spi', library: 'LovyanGFX', chips: ESP32_CHIPS, symbols: ['_ZN4lgfx2v17Bus_SPI4initEv'], victim: { needs: 'spi' },
    why: 'LovyanGFX lgfx::Bus_SPI writes SPI peripheral registers and CS/DC GPIO set/clear registers directly instead of going through the Arduino SPI HAL',
    fix: 'use a display library built on the Arduino SPI class (Adafruit GFX drivers work, e.g. Adafruit GC9A01A for GC9A01)' },
  { id: 'i2c-idf', chips: ESP32_CHIPS, symbols: ['i2c_new_master_bus', 'i2c_driver_install'], victim: { needs: 'i2c' },
    why: 'the IDF I2C driver goes around the Arduino Wire HAL', fix: 'use the Arduino Wire library' },
  { id: 'i2s-legacy', chips: ESP32_CHIPS, symbols: ['i2s_driver_install'], victim: { needs: 'i2s' },
    why: 'the legacy driver/i2s.h API goes around the firmware shim', fix: 'use ESP_I2S or the driver/i2s_std.h API' },
  /* IDF 的 ADC 驱动（esp_adc/adc_oneshot.h、adc_continuous.h），只在经典 ESP32 上是绕开：esp-emu 1.3.0 未建模经典 ESP32 SAR ADC，接线电压经替身接管的 analogRead / analogReadMilliVolts 到达固件；
   *  接管后核心的 __analogRead 与它调用的 adc_oneshot_read 被 --gc-sections 去掉，所以 ELF 里有 adc_oneshot_read / adc_continuous_read 就是固件自己调了 IDF 驱动
   *  （2026-11-25 两份真实 S3 ELF 的链接证据：只用 analogRead 的没有，直接用 adc_oneshot 的有；Arduino 的 analogContinuous 也经 adc_continuous_read）。
   *  其他 esp-emu 芯片（C3/S3/C5/C6/H2/P4）上电压写在模拟器的焊盘上（esp/cosim.mjs），IDF 驱动与 analogRead 读到同一个值，不在这条规则里。 */
  { id: 'adc-idf', chips: ['esp32'], symbols: ['adc_oneshot_read', 'adc_continuous_read'], victim: { needs: 'adc' },
    why: 'on classic ESP32 the wired voltage reaches only the Arduino analogRead HAL; the IDF ADC driver (adc_oneshot / adc_continuous) reads the unmodelled SAR ADC instead',
    fix: 'read the pin with analogRead() or analogReadMilliVolts()' },
];

/**
 * 绕开替身的驱动（不含 stall）：{driver, library, chips, victim, why, fix} 的纯数据副本，与 judgeSymbols 判定用的是同一张 RULES 表。
 * library 为 null 时这条规则是 IDF API 或芯片相关的后端，不能归到一个 Arduino 库上。
 */
export const driverBypasses = () => RULES.filter((r) => !r.stall).map((r) => structuredClone({
  driver: r.id, library: r.library ?? null, chips: r.chips, victim: r.victim, why: r.why, fix: r.fix,
}));

/* 接管路径：这些器件在 ESP 上没有周期精确的引脚，只有固件确实走接管入口才接得上；替身的 __wrap_ 函数没被调用时会被 --gc-sections 去掉，所以它在不在 ELF 里就是证据。
 *  level/via 是这条路径在结果里的真实程度：pulseIn 接管时固件自己的测距代码照常运行（device）；OneWire 库被接管时 DallasTemperature 与固件的 1-Wire 命令照常运行、只有位时序换成逻辑时隙（device）；DHT 库的读取入口被接管，库的单总线通信代码没有运行（library） */
const TAKEOVER_PATHS = [
  { type: 'hcsr04', chips: ESP32_CHIPS, symbols: ['__wrap_pulseIn', '__wrap_pulseInLong'], level: 'device', via: 'pulsein-takeover',
    why: 'it has no bit-level timing on ESP here and the firmware never calls pulseIn(); hand-written timing loops and libraries that poll the pin cannot see the echo', fix: 'read the echo with pulseIn() or pulseInLong()' },
  { type: 'ds18b20', chips: ESP32_CHIPS, symbols: ['__wrap__ZN7OneWire5resetEv'], level: 'device', via: 'onewire-library-takeover',
    why: 'it has no bit-level timing on ESP here and the firmware does not talk 1-Wire through the OneWire library; hand-written bit timing cannot reach the sensor', fix: 'use the OneWire library (DallasTemperature works on top of it)' },
  { type: 'dht', chips: ESP32_CHIPS, symbols: ['__wrap__ZN3DHT4readEb', '__wrap__ZN3DHT15readTemperatureEbb', '__wrap__ZN3DHT12readHumidityEb'], level: 'library', via: 'dht-library-takeover',
    why: 'it has no bit-level timing on ESP here and the firmware does not read it through the Adafruit DHT sensor library; hand-written bit timing and other DHT libraries cannot see the sensor', fix: 'use the Adafruit "DHT sensor library"' },
];

/* 屏上文字：替身接管的绘制入口（在 ELF 里 = 固件真的调用了），以及会画字却不经这些入口的库（文字看不见，如实报告） */
const TEXT_HOOKS = [
  { library: 'adafruit-gfx', symbols: ['__wrap__ZN12Adafruit_GFX5writeEh'] },
  { library: 'u8g2', symbols: ['__wrap_u8g2_DrawGlyph', '__wrap_u8g2_DrawGlyphX2', '__wrap_u8g2_DrawStr', '__wrap_u8g2_DrawStrX2', '__wrap_u8g2_DrawUTF8', '__wrap_u8g2_DrawUTF8X2'] },
  /* TFT_eSPI 的接管点是 sketch 构造对象用的完整对象构造函数：它在 ELF 里，屏对象的画字虚函数就都经过替身 */
  { library: 'tft-espi', symbols: ['__wrap__ZN8TFT_eSPIC1Ess'] },
];
const TEXT_BLIND = [
  { library: 'tft-espi', symbols: ['_ZN8TFT_eSPI4initEh'], unless: ['__wrap__ZN8TFT_eSPIC1Ess'],
    why: 'TFT_eSPI is only constructed through a class derived from it (base-object constructor), which the shim does not take over' },
  { library: 'tft-espi-sprite', prefixes: ['_ZN11TFT_eSpriteC'],
    why: 'text printed into a TFT_eSprite is drawn into memory by the library itself (sprites are constructed inside TFT_eSPI, not through the constructor the shim takes over); pushing the sprite shows pixels, not text' },
  { library: 'u8x8', symbols: ['u8x8_DrawString', 'u8x8_DrawUTF8', 'u8x8_Draw2x2String', 'u8x8_Draw2x2UTF8', 'u8x8_Draw1x2String', 'u8x8_Draw1x2UTF8'], why: 'the U8x8 character API writes tiles, not through u8g2_DrawStr/DrawUTF8/DrawGlyph' },
  { library: 'gfx-canvas', prefixes: ['_ZN10GFXcanvas1C', '_ZN10GFXcanvas8C', '_ZN11GFXcanvas16C'], why: 'text printed into a GFXcanvas runs Adafruit_GFX::write inside the GFX library itself, where the shim cannot take it over' },
];

/* 射频 / 网络用途：每条的符号都只在固件真调用对应 API 时才链进来（真实固件的链接证据见 test/sim/audit.test.mjs 的说明）；
 *  Arduino 的 WiFiSTAClass::begin 会随 WiFi 库一起链进来（只开软 AP 的固件里也有），所以 STA 不单列，由运行时事实区分 */
const RADIO_USES = [
  { use: 'wifi', symbols: ['esp_wifi_init'] },
  { use: 'wifi-softap', prefixes: ['_ZN11WiFiAPClass6softAP'] },
  { use: 'esp-now', symbols: ['esp_now_init'] },
  /* BLE 认 LE 主机的入口：NimBLE（只有 LE；S3/C3/C5/C6/H2 上 Arduino BLE 库用它）与 Bluedroid 的 LE GAP/GATT 注册（经典 ESP32 上 Arduino BLE 库用它）。
   * esp_bluedroid_init 不算：经典蓝牙（BluetoothSerial）同样经过它，链进它不说明用了 LE */
  { use: 'ble', symbols: ['nimble_port_init', 'esp_ble_gap_register_callback', 'esp_ble_gatts_register_callback', 'esp_ble_gattc_register_callback'] },
  /* 经典蓝牙（BR/EDR）：Bluedroid 的 BR/EDR GAP 与各 profile 的初始化（BluetoothSerial 走 esp_bt_gap_register_callback + esp_spp_enhanced_init；A2DP、AVRCP、HFP、HID、L2CAP）。
   * 虚拟控制器只有 LE，这些用途没有虚拟对端：链进了就有一条 driver 'bt-classic' 的警告（classicBluetoothWarning） */
  { use: 'bt-classic', symbols: ['esp_bt_gap_register_callback', 'esp_spp_init', 'esp_spp_enhanced_init', 'esp_a2d_sink_init', 'esp_a2d_source_init', 'esp_avrc_ct_init', 'esp_avrc_tg_init',
    'esp_hf_client_init', 'esp_hf_ag_init', 'esp_bt_hid_device_init', 'esp_bt_hid_host_init', 'esp_bt_l2cap_init'] },
  /* 只初始化控制器、没有 Bluedroid / NimBLE 主机：固件自己经 VHCI 说 HCI。仿真变体里替身接管控制器，真的 esp_bt_controller_init 被 --gc-sections 去掉，
   * 只剩 __wrap_esp_bt_controller_init——它在 ELF 里同样说明固件调用了控制器初始化。有主机栈时这条不成立（主机自己初始化控制器） */
  { use: 'bt-hci', symbols: ['esp_bt_controller_init', '__wrap_esp_bt_controller_init'], unless: ['nimble_port_init', 'esp_bluedroid_init'] },
  { use: 'sntp', symbols: ['sntp_init', 'esp_sntp_init'] },
  { use: 'tls', symbols: ['mbedtls_ssl_handshake'] },
];

function matchedSymbols(entry, symbols) {
  if (entry.symbols) return entry.symbols.filter((s) => symbols.has(s));
  const out = [];
  for (const s of symbols) {
    for (let i = 0; i < entry.prefixes.length; i++) {
      if (s.startsWith(entry.prefixes[i])) { out.push(s); break; }
    }
  }
  return out;
}

/** 固件链进了哪些射频 / 网络用途；没有一条时是空表。 */
export const radioReach = (symbols) => RADIO_USES.filter((r) => !(r.unless ?? []).some((s) => symbols.has(s)))
  .map((r) => ({ use: r.use, symbols: matchedSymbols(r, symbols) })).filter((r) => r.symbols.length);

/**
 * 经典蓝牙（BR/EDR）的诚实缺口：固件链进了 bt-classic 时一条 warnings 条目 {driver: 'bt-classic', symbols, message}（不接电路也有）。
 * refused：这次运行里虚拟控制器拒绝的命令（BleController.refusedCommands()，只有接电路时有），写进 message，说明固件确实发了 BR/EDR 命令、得到的是 Unknown HCI Command。
 */
export function classicBluetoothWarning(uses, refused = null) {
  const classic = uses.find((u) => u.use === 'bt-classic');
  if (!classic) return null;
  const named = (refused ?? []).filter((c) => c.name);
  const seen = refused === null ? "the controller's answers were not observed (no circuit, so the firmware shim and virtual controller were not linked)"
    : named.length ? `the virtual controller answered Unknown HCI Command to ${named.map((c) => `${c.name} (${c.opcode})×${c.count}`).join(', ')}`
      : 'the firmware sent no BR/EDR command to the virtual controller in this run';
  return {
    driver: 'bt-classic', symbols: classic.symbols,
    message: `the firmware uses classic Bluetooth (BR/EDR: SPP / BluetoothSerial, A2DP, AVRCP, HFP or HID), which is not modeled: the virtual Bluetooth controller is LE-only and there is no BR/EDR peer, `
      + `so discovery, pairing, connections and SPP/A2DP data cannot be verified (a sketch waiting for a client never gets one); ${seen}`,
  };
}

/* 替身的 Wi-Fi 观察入口：只在固件用了 Arduino WiFi 库时编进来，被调用才留在 ELF 里 */
const WIFI_OBSERVER = '__wrap_esp_wifi_set_config';

const RADIO_FILTER = compileSymbolFilter(
  [WIFI_OBSERVER, ...RADIO_USES.flatMap((r) => [...(r.symbols ?? []), ...(r.unless ?? [])])],
  RADIO_USES.flatMap((r) => r.prefixes ?? []),
);

/**
 * ESP32 族（规则表覆盖的芯片）读 ELF：{uses: 射频用途, wifiObserved: 替身的 Wi-Fi 观察入口在不在}；其余芯片没有这张表，返回 null。不接电路也能用。
 */
export async function linkedRadios({ mcu, elfFile }) {
  if (!familyAudited(mcu)) return null;
  const symbols = await readMatchingElfSymbols(elfFile, RADIO_FILTER);
  return { uses: radioReach(symbols), wifiObserved: symbols.has(WIFI_OBSERVER) };
}

/* esp-emu load_app_elf 仅在无线协议栈（Wi-Fi / BLE / BT / ESP-NOW / IEEE 802.15.4 / OpenThread / Zigbee）符号补丁时需要；
 * 显式避开所有 Arduino-ESP32 固件都会链进的 esp_bt_mem_release / esp_bt_controller_rom_mem_release，避免误判非射频固件。 */
const APP_ELF_EXACT = [
  'esp_wifi_init', 'esp_wifi_init_internal', 'esp_wifi_start', 'esp_wifi_set_mode', 'esp_wifi_connect', WIFI_OBSERVER,
  'esp_now_init',
  'nimble_port_init', 'esp_bluedroid_init', 'esp_bluedroid_init_with_cfg',
  'esp_ble_gap_register_callback', 'esp_ble_gatts_register_callback', 'esp_ble_gattc_register_callback',
  'esp_bt_gap_register_callback', 'esp_spp_init', 'esp_spp_enhanced_init',
  'esp_a2d_sink_init', 'esp_a2d_source_init', 'esp_avrc_ct_init', 'esp_avrc_tg_init',
  'esp_hf_client_init', 'esp_hf_ag_init', 'esp_bt_hid_device_init', 'esp_bt_hid_host_init', 'esp_bt_l2cap_init',
  'esp_bt_controller_init', '__wrap_esp_bt_controller_init', 'esp_bt_controller_enable', '__wrap_esp_bt_controller_enable',
  'esp_ieee802154_enable', 'ieee802154_init', 'esp_openthread_init', 'otInstanceInitSingle', 'esp_zb_init',
];
const APP_ELF_PREFIXES = ['_ZN11WiFiAPClass6softAP', 'esp_ieee802154_', 'esp_openthread_', 'esp_zb_'];
const APP_ELF_EXACT_SET = new Set(APP_ELF_EXACT);
const APP_ELF_FILTER = compileSymbolFilter(APP_ELF_EXACT, APP_ELF_PREFIXES);

/** 纯判定：给定已定义符号集合是否需要 esp-emu 的 load_app_elf（无线控制器符号补丁）。 */
export function elfNeedsAppElf(symbols) {
  for (const s of symbols) {
    if (APP_ELF_EXACT_SET.has(s)) return true;
    for (let i = 0; i < APP_ELF_PREFIXES.length; i++) {
      if (s.startsWith(APP_ELF_PREFIXES[i])) return true;
    }
  }
  return false;
}

/** 按需只读 ELF 的 .symtab/.strtab 判断是否须调用 esp-emu load_app_elf；读取或解析失败时保守返回 true。 */
export async function needsAppElf(elfFile) {
  if (!elfFile) return false;
  try {
    const symbols = await readMatchingElfSymbols(elfFile, APP_ELF_FILTER);
    return symbols.size > 0;
  } catch {
    return true;
  }
}

/* RP2040 替身只接管 Adafruit GFX / SSD1306 与 U8g2（sim/rp2040/variant）；TFT_eSPI 的画字在那里看不见 */
const RP2040_TEXT_BLIND = [
  { library: 'tft-espi', symbols: ['_ZN8TFT_eSPI4initEh'], why: 'the RP2040 firmware shim takes over Adafruit GFX and U8g2 text only, not TFT_eSPI' },
  ...TEXT_BLIND.filter((b) => b.library === 'u8x8' || b.library === 'gfx-canvas'),
];

/* 各家族替身接管了哪些文字入口；reason 里列的入口与之一致 */
const TEXT_FAMILIES = {
  esp32: { hooks: TEXT_HOOKS, blind: TEXT_BLIND, entries: 'Adafruit_GFX::write, u8g2_DrawGlyph/DrawStr/DrawUTF8, TFT_eSPI constructed by the sketch' },
  rp2040: { hooks: TEXT_HOOKS.filter((h) => h.library !== 'tft-espi'), blind: RP2040_TEXT_BLIND, entries: 'Adafruit_GFX::write, u8g2_DrawGlyph/DrawStr/DrawUTF8' },
};

/** 文字可观测性：至少一个被接管的入口在 ELF 里才 observable；blind 是画字却看不见的库（两者可以同时出现）。family 选替身家族（esp32 / rp2040）。 */
export function textReach(symbols, family = 'esp32') {
  const { hooks, blind: blindRules, entries } = TEXT_FAMILIES[family];
  const libraries = hooks.filter((h) => h.symbols.some((s) => symbols.has(s))).map((h) => h.library);
  const blind = blindRules.filter((b) => !(b.unless ?? []).some((s) => symbols.has(s)))
    .map((b) => ({ ...b, found: matchedSymbols(b, symbols) }))
    .filter((b) => b.found.length).map((b) => ({ library: b.library, symbols: b.found, reason: b.why }));
  const blindNote = blind.length ? `; ${blind.map((b) => `${b.library}: ${b.reason}`).join('; ')}` : '';
  return libraries.length
    ? { observable: true, libraries, blind }
    : { observable: false, libraries, blind, reason: `this firmware calls none of the text entries the shim takes over (${entries})${blindNote}` };
}

const textWarnings = (text) => text.blind.map((b) => ({ driver: 'text-unobservable', symbols: b.symbols, message: `text drawn through ${b.library} is not observable: ${b.reason}` }));

/** 该芯片上这类器件经接管入口到达时的 level/via；不走接管的器件返回 null。 */
export function takeoverReach(mcu, type) {
  const path = TAKEOVER_PATHS.find((p) => p.type === type && p.chips.includes(mcu));
  return path ? { level: path.level, via: path.via } : null;
}

const entry = (device, code, reason, fix) => ({ device: device.id, type: device.type, code, reason: `${device.id} (${device.type}) ${reason}`, fix });

/* 设备级结论：error 是 unsupported='fail' 时整次失败的错误（同一条规则的受害设备合成一条），entries 是 'report' 时逐设备的条目 */
function missingTakeovers({ mcu, symbols, circuit }) {
  const miss = TAKEOVER_PATHS.filter((p) => p.chips.includes(mcu) && !p.symbols.some((s) => symbols.has(s)));
  return miss.map((path) => ({ path, victims: circuit.devices.filter((d) => d.type === path.type) })).filter((m) => m.victims.length).map(({ path, victims }) => ({
    error: fail('SIM_DEVICE_UNSUPPORTED', `${victims.map((d) => `${d.id} (${d.type})`).join(', ')} cannot be simulated on ${mcu}: ${path.why}`, {
      exit: EXIT.ENV, fix: path.fix, details: { mcu, driver: `${path.type}-takeover`, devices: victims.map((d) => d.id) },
    }),
    entries: victims.map((d) => entry(d, 'DEVICE_TAKEOVER_MISSING', `cannot be simulated on ${mcu}: ${path.why}`, path.fix)),
  }));
}

const hitsVictim = (victim, device) => (victim.type ? device.type === victim.type : device.def.needs.includes(victim.needs));

function bypassFinding(rule, found, circuit, mcu) {
  const cameraI2cBridged = rule.id === 'i2c-idf' && COSIM_CAMERA_CHIPS.has(mcu);
  const victims = circuit.devices.filter((d) => hitsVictim(rule.victim, d) && !(cameraI2cBridged && CAMERA_DEVICE_TYPES.has(d.type)));
  if (!victims.length) {
    if (cameraI2cBridged && circuit.devices.some((d) => CAMERA_DEVICE_TYPES.has(d.type))) return {};
    return { warning: { driver: rule.id, symbols: found, message: `firmware on ${mcu}: ${rule.why}; nothing in this circuit depends on it, but such a device would receive no data` } };
  }
  const names = victims.map((d) => `${d.id} (${d.type})`).join(', ');
  return {
    error: fail('SIM_DEVICE_UNSUPPORTED', `${names} would receive no data on ${mcu}: ${rule.why}`, {
      exit: EXIT.ENV, fix: rule.fix, details: { mcu, driver: rule.id, symbols: found, devices: victims.map((d) => d.id) },
    }),
    entries: victims.map((d) => entry(d, 'DEVICE_DRIVER_BYPASSED', `would receive no data on ${mcu}: ${rule.why}`, rule.fix)),
  };
}

const stallOf = (rule, found, mcu) => fail('SIM_FIRMWARE_UNSUPPORTED', `this firmware cannot run on simulated ${mcu}: ${rule.stall}`, {
  exit: EXIT.ENV, fix: rule.fix, details: { mcu, driver: rule.id, symbols: found },
});

/**
 * 纯判定：同一份符号集，stall 优先于绕开替身，绕开替身优先于缺接管入口，确定性地给出第一条阻断原因（blocker）。
 * unsupported 是逐设备的结论（同一设备只记第一条），供 'report' 策略使用；stall 永远是固件级阻断。
 */
export function judgeSymbols({ mcu, symbols, circuit }) {
  const rules = RULES.filter((r) => r.chips.includes(mcu));
  const hits = rules.map((rule) => ({ rule, found: rule.symbols.filter((s) => symbols.has(s)) })).filter((h) => h.found.length);
  const stallHit = hits.find((h) => h.rule.stall);
  const stall = stallHit ? stallOf(stallHit.rule, stallHit.found, mcu) : null;
  const bypasses = hits.filter((h) => !h.rule.stall).map((h) => bypassFinding(h.rule, h.found, circuit, mcu));
  const deviceFindings = [...bypasses.filter((f) => f.error), ...missingTakeovers({ mcu, symbols, circuit })];
  const seen = new Set();
  const unsupported = deviceFindings.flatMap((f) => f.entries).filter((u) => !seen.has(u.device) && seen.add(u.device));
  return { blocker: stall ?? deviceFindings[0]?.error ?? null, stall, unsupported, warnings: bypasses.filter((f) => f.warning).map((f) => f.warning) };
}

const familyAudited = (mcu) => RULES.some((r) => r.chips.includes(mcu));

/* 每种策略下哪个结论是致命的：'fail' 任何阻断都抛；'report' 只有固件级的 stall 抛，设备级结论进 unsupported */
const FATAL = { fail: (j) => j.blocker, report: (j) => j.stall };

const AUDIT_FILTER_RP2040 = compileSymbolFilter(
  [
    ...TEXT_FAMILIES.rp2040.hooks.flatMap((h) => h.symbols ?? []),
    ...TEXT_FAMILIES.rp2040.blind.flatMap((b) => [...(b.symbols ?? []), ...(b.unless ?? [])]),
  ],
  TEXT_FAMILIES.rp2040.blind.flatMap((b) => b.prefixes ?? []),
);

const AUDIT_FILTER_ESP32 = compileSymbolFilter(
  [
    ...RULES.flatMap((r) => r.symbols ?? []),
    ...TAKEOVER_PATHS.flatMap((p) => p.symbols ?? []),
    ...TEXT_FAMILIES.esp32.hooks.flatMap((h) => h.symbols ?? []),
    ...TEXT_FAMILIES.esp32.blind.flatMap((b) => [...(b.symbols ?? []), ...(b.unless ?? [])]),
  ],
  TEXT_FAMILIES.esp32.blind.flatMap((b) => b.prefixes ?? []),
);

/** 没有规则的芯片不读 ELF（RP2040 只读文字入口）；阻断延后到 enforce(policy)，让引擎能力缺口这类更具体的结论先说话。 */
export async function auditFirmware({ mcu, engine, elfFile, circuit }) {
  const reach = (type) => takeoverReach(mcu, type);
  if (engine === 'rp2040js') {
    const text = textReach(await readMatchingElfSymbols(elfFile, AUDIT_FILTER_RP2040), 'rp2040');
    return { warnings: textWarnings(text), unsupported: [], reach, text, enforce() {} };
  }
  if (!familyAudited(mcu)) return { warnings: [], unsupported: [], reach, text: null, enforce() {} };
  const symbols = await readMatchingElfSymbols(elfFile, AUDIT_FILTER_ESP32);
  const judged = judgeSymbols({ mcu, symbols, circuit });
  const text = textReach(symbols);
  return {
    warnings: [...judged.warnings, ...textWarnings(text)], unsupported: judged.unsupported, reach, text,
    enforce(policy) { const fatal = FATAL[policy](judged); if (fatal) throw fatal; },
  };
}
