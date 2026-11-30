/**
 * [INPUT]: 依赖 node:os、node:path、./fsx.mjs 的 readJson。
 * [OUTPUT]: 对外提供 homeDir、dirs、DEFAULT_INDEXES、DEFAULT_CACHE_LIMIT、parseSize、loadConfig（含 jobs：显式并发数或 null；cacheLimit：全局目标文件 + 依赖发现缓存 + 缺省位置构建目录的容量上限）、arduinoDataRoots、sketchbookLibraryRoots。
 * [POS]: core 的位置与配置真相源；ITERB_HOME 布局与 Arduino data 目录同构，可只读复用已有 Arduino15。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import os from 'node:os';
import path from 'node:path';
import { EXIT, fail } from './errors.mjs';
import { readJson } from './fsx.mjs';

/* ------------------------------------------------------------------ *
 *  默认板卡索引：Arduino Boards Manager 生态里维护活跃的官方/大厂索引
 *  任意第三方索引可经 ITERB_INDEXES（逗号分隔）或 config.json 追加
 * ------------------------------------------------------------------ */
export const DEFAULT_INDEXES = Object.freeze([
  'https://downloads.arduino.cc/packages/package_index.json',
  'https://espressif.github.io/arduino-esp32/package_esp32_index.json',
  'https://arduino.esp8266.com/stable/package_esp8266com_index.json',
  'https://github.com/earlephilhower/arduino-pico/releases/download/global/package_rp2040_index.json',
  'https://github.com/stm32duino/BoardManagerFiles/raw/main/package_stmicroelectronics_index.json',
  'https://adafruit.github.io/arduino-board-index/package_adafruit_index.json',
  'https://files.seeedstudio.com/arduino/package_seeeduino_boards_index.json',
  'https://raw.githubusercontent.com/sparkfun/Arduino_Boards/main/IDE_Board_Manager/package_sparkfun_index.json',
  'https://www.pjrc.com/teensy/package_teensy_index.json',
  'https://mcudude.github.io/MiniCore/package_MCUdude_MiniCore_index.json',
  'https://mcudude.github.io/MegaCore/package_MCUdude_MegaCore_index.json',
  'https://mcudude.github.io/MightyCore/package_MCUdude_MightyCore_index.json',
  'http://drazzy.com/package_drazzy.com_index.json',
  'https://github.com/openwch/board_manager_files/raw/main/package_ch32v_index.json',
  'https://raw.githubusercontent.com/DeqingSun/ch55xduino/ch55xduino/package_ch55xduino_mcs51_index.json',
  'https://raw.githubusercontent.com/dbuezas/lgt8fx/master/package_lgt8fx_index.json',
  'https://static-cdn.m5stack.com/resource/arduino/package_m5stack_index.json',
  'https://resource.heltec.cn/download/package_heltec_esp32_index.json',
  'https://raw.githubusercontent.com/RAKWireless/RAKwireless-Arduino-BSP-Index/main/package_rakwireless_index.json',
  'https://siliconlabs.github.io/arduino/package_arduinosilabs_index.json',
  'https://github.com/ambiot/ambd_arduino/raw/master/Arduino_package/package_realtek_amebad_index.json',
  'https://raw.githubusercontent.com/CommunityGD32Cores/GD32Core/main/package_gd32_index.json',
  'https://raw.githubusercontent.com/digistump/arduino-boards-index/master/package_digistump_index.json',
]);

export function homeDir(env = process.env) {
  return path.resolve(env.ITERB_HOME || path.join(os.homedir(), '.iterb'));
}

/** ITERB_HOME 布局：packages/ 与 Arduino data 目录完全同构，便于互操作。 */
export function dirs(env = process.env) {
  const home = homeDir(env);
  return {
    home,
    packages: path.join(home, 'packages'),
    downloads: path.join(home, 'downloads'),
    indexes: path.join(home, 'indexes'),
    cache: path.join(home, 'cache'),
    libraries: path.join(home, 'libraries'),
    config: path.join(home, 'config.json'),
  };
}

/* 全局目标文件缓存（cache/objects）与依赖发现缓存（cache/discovery）合计的缺省上限 */
export const DEFAULT_CACHE_LIMIT = 2 * 1024 ** 3;

/** 容量写法：字节数，或带 K/M/G（1024 进制，可带 B / iB）的数，0 = 不设上限。其他写法报 USAGE。 */
export function parseSize(value, what = 'size') {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([kmg]?)(?:i?b)?\s*$/i.exec(String(value));
  if (!m) throw fail('USAGE', `invalid ${what} "${value}"`, { exit: EXIT.USAGE, fix: `use bytes or a number with K, M or G, e.g. ${what}=2G (0 = no limit)` });
  return Math.round(Number(m[1]) * 1024 ** ' kmg'.indexOf(m[2].toLowerCase() || ' '));
}

export async function loadConfig(env = process.env) {
  const file = await readJson(dirs(env).config, {});
  const extra = String(env.ITERB_INDEXES ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const indexes = [...new Set([...DEFAULT_INDEXES, ...(file.indexes ?? []), ...extra])];
  return {
    indexes,
    reuseArduino: env.ITERB_REUSE_ARDUINO ? env.ITERB_REUSE_ARDUINO !== '0' : file.reuseArduino ?? true,
    /* 显式的并发数（ITERB_JOBS / config.json 的 jobs）；没给为 null，由构建开始时的 core/jobs 的 buildJobs 按核数与空闲内存定 */
    jobs: Number(env.ITERB_JOBS || file.jobs || 0) || null,
    cacheLimit: parseSize(env.ITERB_CACHE_LIMIT ?? file.cacheLimit ?? DEFAULT_CACHE_LIMIT, 'ITERB_CACHE_LIMIT'),
  };
}

/** 已有 Arduino IDE/CLI 数据目录：只读复用，已装的工具链不再重复下载。 */
export function arduinoDataRoots(env = process.env) {
  const home = os.homedir();
  const roots = {
    darwin: [path.join(home, 'Library', 'Arduino15')],
    win32: [path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Arduino15')],
  }[process.platform] ?? [path.join(home, '.arduino15')];
  if (env.ARDUINO_DATA_DIR) roots.unshift(env.ARDUINO_DATA_DIR);
  return roots;
}

export function sketchbookLibraryRoots(env = process.env) {
  const home = os.homedir();
  const book = env.ARDUINO_SKETCHBOOK_DIR
    || (process.platform === 'linux' ? path.join(home, 'Arduino') : path.join(home, 'Documents', 'Arduino'));
  return [path.join(book, 'libraries')];
}
