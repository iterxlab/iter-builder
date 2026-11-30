/**
 * [INPUT]: 公开 simulate API、test/sim/sketches/db_<name>/ 的 sketch。
 * [OUTPUT]: 对外提供 BOARDS（UNO 与 ESP32-C3 的 fqbn、平台版本、I2C/SPI 引脚）、runSketch(board, name, {devices, lockedLibraries, script, duration}) → {r, events, lines}
 *           与 numbers(lines, tag) → 该行的数值列表；sketch 约定：每行 "<tag> <数值>…"，以 "DP done" 结束，"ready<N>" 行之后宿主按 script 注入。
 * [POS]: scripts/descriptor-pipeline 第 3 步（真实库固件）共用的驱动器；没有用例（node --test 加载它没有副作用）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createContext, simulate } from '../../src/index.mjs';

export const BOARDS = {
  uno: { label: 'UNO', fqbn: 'arduino:avr:uno', platformVersion: '1.8.8', i2c: { sda: 'A4', scl: 'A5' }, spi: { mosi: 'D11', miso: 'D12', sck: 'D13', cs: 'D10' } },
  c3: { label: 'ESP32-C3', fqbn: 'esp32:esp32:esp32c3', platformVersion: '3.3.12', i2c: { sda: 'GPIO8', scl: 'GPIO9' }, spi: { mosi: 'GPIO6', miso: 'GPIO5', sck: 'GPIO4', cs: 'GPIO7' } },
};

/** 跑一个 sketch 到 "DP done"；script 是 [{match: RegExp, send: [刺激…]}]，按顺序在串口输出匹配时注入。 */
export async function runSketch(board, name, { devices, lockedLibraries, script = [], duration = '8s' }) {
  const ctx = await createContext({ quiet: true });
  const control = {}; const events = [];
  let output = ''; let next = 0;
  const sketch = fileURLToPath(new URL(`./sketches/db_${name}/`, import.meta.url));
  const r = await simulate(ctx, {
    sketch, fqbn: board.fqbn, platformVersion: board.platformVersion, lockedLibraries, duration, until: 'DP done', control,
    onSerial(chunk) {
      output += chunk;
      while (script[next]?.match.test(output)) for (const input of script[next++].send) control.send(input);
    },
    onDeviceEvent: (e) => events.push(e),
    circuit: { devices },
  });
  assert.equal(r.stoppedBy, 'until', r.serial);
  assert.equal(next, script.length, r.serial);
  return { r, events, lines: r.serial.split(/\r?\n/) };
}

/** "<tag> a b c" 行的数值；没有这一行时失败并带上全部串口输出。 */
export function numbers(lines, tag) {
  const line = lines.find((l) => l.startsWith(`${tag} `));
  assert.ok(line, `no "${tag}" line in\n${lines.join('\n')}`);
  return line.slice(tag.length + 1).trim().split(/\s+/).map(Number);
}
