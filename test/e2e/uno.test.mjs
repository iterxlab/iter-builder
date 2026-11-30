/**
 * [INPUT]: 依赖 bin/iterb.mjs（子进程）、网络（Arduino 官方索引与 avr-gcc 下载）、可选依赖 avr8js。
 * [OUTPUT]: 端到端回归：空 ITERB_HOME → 安装 arduino:avr@1.8.8 → 编译 Blink → 固件 sha256 与 arduino-cli 产物逐字节一致 → 仿真串口输出
 *           → 虚拟烧录（真实 avrdude + STK500v1 虚拟芯片）逐字节一致且读回的 Flash 可运行。
 * [POS]: test/e2e 的跨平台可复现证据；本机 npm run test:e2e 运行（脚本设 ITERB_E2E=1），普通 npm test 时跳过。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'iterb.mjs');
/* arduino-cli 1.5.1 + arduino:avr@1.8.8 编译同一 Blink 得到的 HEX（macOS/Linux/Windows 三平台已核对一致） */
const GOLDEN_HEX = 'fca1d74f3e16ea45d3e7aaf7d3b89f0dabb462a645d241aa5cf74dce11fb84c3';
const enabled = process.env.ITERB_E2E === '1';
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'iterb-e2e-'));
const env = { ...process.env, ITERB_HOME: path.join(home, 'home'), ITERB_REUSE_ARDUINO: '0' };
const iterb = (...args) => {
  const r = spawnSync(process.execPath, [BIN, ...args, '--json'], { encoding: 'utf8', env, timeout: 20 * 60_000 });
  const out = JSON.parse(r.stdout || '{}');
  assert.equal(out.ok, true, `${args.join(' ')} failed: ${r.stdout}${r.stderr}`);
  return out.data;
};

function sketch(name, code) {
  const dir = path.join(home, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.ino`), code);
  return dir;
}

test('UNO Blink is byte-identical to arduino-cli on every host', { skip: !enabled }, () => {
  iterb('install', 'arduino:avr@1.8.8');
  const dir = sketch('Blink', 'void setup(){pinMode(13,OUTPUT);}\nvoid loop(){digitalWrite(13,HIGH);delay(500);digitalWrite(13,LOW);delay(500);}\n');
  const r = iterb('build', dir, '-b', 'arduino:avr:uno');
  const hex = r.artifacts.find((a) => a.name === 'Blink.ino.hex');
  assert.equal(hex.sha256, GOLDEN_HEX);
  assert.equal(createHash('sha256').update(fs.readFileSync(hex.path)).digest('hex'), GOLDEN_HEX);
  assert.equal(r.size.program, 924);
});

test('UNO simulation prints serial output and toggles D13', { skip: !enabled }, () => {
  const dir = sketch('Hello', 'void setup(){Serial.begin(9600);Serial.println("hello");pinMode(13,OUTPUT);}\nint n=0;\nvoid loop(){digitalWrite(13,n++&1);delay(100);}\n');
  const r = iterb('sim', dir, '-b', 'arduino:avr:uno', '--duration', '500ms');
  assert.match(r.serial, /hello/);
  assert.ok(r.pins.filter((p) => p.pin === 'D13').length >= 4);
});

test('UNO virtual upload: real avrdude over STK500v1, byte-identical flash, read-back runs', { skip: !enabled }, () => {
  const dir = sketch('Flash', 'void setup(){Serial.begin(9600);Serial.println("flashed");}\nvoid loop(){}\n');
  const r = iterb('upload', dir, '-b', 'uno', '--virtual');
  assert.equal(r.virtual.identical, true);
  assert.ok(r.virtual.covered > 0 && r.virtual.mismatched === 0);
  assert.match(r.virtual.readbackRun.serial, /flashed/);
});
