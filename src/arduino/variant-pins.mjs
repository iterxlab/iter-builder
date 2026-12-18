/**
 * [INPUT]: 依赖 node:fs、node:path；读取板卡 variant 目录下的 pins_arduino.h 及其引用的本地头文件。
 * [OUTPUT]: 对外提供 readBoardPins(board) → Map(引脚名 → GPIO 号，STM32 是芯片引脚名)、readVariantPins(variantDir)、parseVariantPins(text)、parseStm32Pins(text)。
 * [POS]: arduino 的引脚名数据源；丝印名与 GPIO 号的对应是板卡数据（NodeMCU 的 D1 是 GPIO5，XIAO RP2040 的 D6 是 GP0），不能写进引擎。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';

const PIN_NAME = /^(D\d+|A\d+|SDA|SCL|MOSI|MISO|SCK|SS|TX|RX|LED_BUILTIN)$/;
const CONSTANT = /static\s+const\s+uint8_t\s+(\w+)\s*=\s*\(?\s*(\w+?)u?\s*\)?\s*;/g;
const DEFINE = /^\s*#define\s+(\w+)\s+\(?\s*(\w+?)u?\s*\)?\s*$/gm;
const INCLUDE = /^\s*#include\s+(?:"([^"]+)"|<(\.\.?\/[^>]+)>)/gm;
const MAX_INDIRECTION = 4;

/* 值可以是数字，也可以指向另一个名字（SDA = PIN_WIRE_SDA） */
function resolveValue(table, name) {
  let value = table.get(name);
  for (let i = 0; i < MAX_INDIRECTION && value !== undefined && !/^\d+$/.test(value); i++) value = table.get(value);
  return value !== undefined && /^\d+$/.test(value) ? Number(value) : null;
}

export function parseVariantPins(text) {
  const table = new Map();
  for (const pattern of [DEFINE, CONSTANT]) {
    for (const [, name, value] of text.matchAll(pattern)) if (!table.has(name) || pattern === CONSTANT) table.set(name, value);
  }
  const pins = new Map();
  for (const name of table.keys()) {
    const gpio = PIN_NAME.test(name) ? resolveValue(table, name) : null;
    if (gpio !== null) pins.set(name, gpio);
  }
  return pins;
}

async function readWithIncludes(file, seen) {
  if (seen.has(file)) return '';
  seen.add(file);
  const text = await fs.readFile(file, 'utf8').catch(() => '');
  const nested = await Promise.all([...text.matchAll(INCLUDE)].map((m) => readWithIncludes(path.resolve(path.dirname(file), m[1] ?? m[2]), seen)));
  return [...nested, text].join('\n');
}

export async function readVariantPins(variantDir) {
  if (!variantDir) return new Map();
  return parseVariantPins(await readWithIncludes(path.join(variantDir, 'pins_arduino.h'), new Set()));
}

/* STM32duino 的 variant 头文件换了写法：#define PA5 13 表示 D13 是 PA5，#define PA0 PIN_A0 表示 A0 是 PA0，列表顺序就是数字引脚号 */
const STM32_PIN = /^\s*#define\s+(P[A-Z]\d+)\s+(\d+|PIN_A\d+)\s*(?:\/\/.*)?$/gm;
const STM32_DEFINE = /^\s*#define\s+(\w+)\s+(\w+)\s*(?:\/\/.*)?$/gm;
const STM32_ROLES = { SDA: 'PIN_WIRE_SDA', SCL: 'PIN_WIRE_SCL', MOSI: 'PIN_SPI_MOSI', MISO: 'PIN_SPI_MISO', SCK: 'PIN_SPI_SCK', SS: 'PIN_SPI_SS', TX: 'PIN_SERIAL_TX', RX: 'PIN_SERIAL_RX', LED_BUILTIN: 'LED_BUILTIN' };

export function parseStm32Pins(text) {
  const pins = new Map();
  [...text.matchAll(STM32_PIN)].forEach(([, chipPin, value], position) => {
    const analog = /^PIN_A(\d+)$/.exec(value);
    if (analog) pins.set(`A${analog[1]}`, chipPin);
    pins.set(`D${analog ? position : value}`, chipPin);
  });
  const defines = new Map();
  for (const [, name, value] of text.matchAll(STM32_DEFINE)) if (!defines.has(name)) defines.set(name, value);
  const chipPinOf = (value) => (/^P[A-Z]\d+$/.test(value) ? value : pins.get(/^\d+$/.test(value) ? `D${value}` : value.replace(/^PIN_/, '')));
  for (const [role, macro] of Object.entries(STM32_ROLES)) {
    let value = defines.get(macro);
    for (let i = 0; i < MAX_INDIRECTION && value !== undefined && !chipPinOf(value); i++) value = defines.get(value);
    if (value !== undefined && chipPinOf(value)) pins.set(role, chipPinOf(value));
  }
  return pins;
}

/** 这块板的引脚名表：丝印名 → 引擎认识的引脚。板卡声明了 variant_h 的是 STM32duino 写法。 */
export async function readBoardPins(board) {
  const variantDir = board.props.get('build.variant.path');
  const header = board.props.get('build.variant_h');
  if (!header) return readVariantPins(variantDir);
  return parseStm32Pins(await fs.readFile(path.join(variantDir, board.props.resolve('build.variant_h')), 'utf8').catch(() => ''));
}
