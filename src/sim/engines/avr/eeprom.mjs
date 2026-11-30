/**
 * [INPUT]: 依赖 core/errors 的 fail/EXIT，node:crypto。
 * [OUTPUT]: 对外提供 EEPROM_PHASE_MS、eepromImage(bytes, preset) → Uint8Array、eepromReport(memory) → {size, sha256, hex}。
 * [POS]: sim/engines/avr 的 EEPROM 数据层：把 simulate 的 eeprom 预置段落展开成芯片容量大小的初始内容（未写的字节是擦除态 0xFF），
 *        并把运行结束时的内容变成可比较、可传输的数据。外设本身由 avr8js 的 AVREEPROM 实现，内容数组由引擎在整个会话里持有，因此断电不丢。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { createHash } from 'node:crypto';
import { fail, EXIT } from '../../../core/errors.mjs';

/* ATmega328P/2560/32U4 数据手册 EEPROM 编程时间：擦除 + 写入（原子操作，EEPM=00）3.4 ms，按两段各 1.7 ms 计，由片内 RC 计时，与 CPU 主频无关 */
export const EEPROM_PHASE_MS = 1.7;

const invalid = (message) => fail('SIM_EEPROM_INVALID', message, {
  exit: EXIT.USAGE, fix: 'eeprom: [{ at: 0, data: [1, 2, 3] }, { at: 16, data: "deadbeef" }]  (data: byte array or hex string)',
});

function segmentBytes(data, i) {
  if (typeof data === 'string') {
    const hex = data.replace(/\s+/g, '');
    if (!/^([0-9a-fA-F]{2})*$/.test(hex)) throw invalid(`eeprom[${i}].data is not a hex string of whole bytes`);
    return Buffer.from(hex, 'hex');
  }
  if (data instanceof Uint8Array) return data;
  if (Array.isArray(data) && data.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) return Uint8Array.from(data);
  throw invalid(`eeprom[${i}].data must be a byte array (0..255) or a hex string`);
}

/** @param {number} bytes 芯片 EEPROM 容量 @param {Array<{at?: number, data: number[]|Uint8Array|string}>|undefined} preset */
export function eepromImage(bytes, preset) {
  const image = new Uint8Array(bytes).fill(0xff);
  if (preset === undefined || preset === null) return image;
  if (!Array.isArray(preset)) throw invalid('eeprom must be an array of segments');
  preset.forEach((seg, i) => {
    const at = seg?.at ?? 0;
    if (!Number.isInteger(at) || at < 0) throw invalid(`eeprom[${i}].at must be a non-negative integer`);
    const data = segmentBytes(seg?.data, i);
    if (at + data.length > bytes) throw invalid(`eeprom[${i}] ends at ${at + data.length}, past the ${bytes}-byte EEPROM of this chip`);
    image.set(data, at);
  });
  return image;
}

export const eepromReport = (memory) => ({
  size: memory.length,
  sha256: createHash('sha256').update(memory).digest('hex'),
  hex: Buffer.from(memory).toString('hex'),
});
