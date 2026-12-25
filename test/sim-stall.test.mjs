/**
 * [INPUT]: 依赖 src/sim/engines 的 runEspEmu、runEsp8266（无头运行）；esp-emu 用离线假模块，ESP8266 用仓内 WASM 与原地循环的最小镜像；墙钟由测试拨快。
 * [OUTPUT]: 无头运行的卡死判断回归：虚拟时间在走就一直跑到要求的时长，跑得再慢也不掐断；虚拟时间 STALL_MS 不动才以 SIM_TIMEOUT 失败，并带已收到的串口。
 * [POS]: test 的引擎运行循环单测；不联网、不需要工具链。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { createContext } from '../src/context.mjs';
import { runEspEmu } from '../src/sim/engines/espemu.mjs';
import { runEsp8266 } from '../src/sim/engines/esp8266.mjs';

const MINUTE = 60_000;

async function temp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-stall-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

/* 每读一次墙钟就过去 stepMs：等价于一台慢得多的机器 */
function slowClock(t, stepMs) {
  let now = 0;
  t.mock.method(performance, 'now', () => (now += stepMs));
}

/* 顶替 esp_emu.js：每次 run_until 走 stride 个周期；stride 0 是反复请求重启、周期不动的死循环 */
async function espEmu(t, { stride, durationMs }) {
  const home = await temp(t);
  const pkg = path.join(home, 'packages', 'espressif', 'tools', 'esp-emu-wasm', '1.6.0', 'www', 'pkg');
  await fs.mkdir(pkg, { recursive: true });
  await fs.writeFile(path.join(pkg, 'esp_emu_bg.wasm'), Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
  await fs.writeFile(path.join(pkg, 'esp_emu.js'), `
export class WasmEmulator {
  constructor() { this.n = 0; this.said = false; }
  has_default_rom() { return true; }
  load_default_rom() {}
  set_boot_from_rom() {}
  load_firmware() {}
  cycles() { return this.n; }
  cycles_per_us() { return 16; }
  faulted() { return false; }
  needs_restart() { return ${stride === 0}; }
  restart() {}
  gpio_state() { return [0, 0]; }
  run_until(n) { this.n += Math.min(n, ${stride}); if (this.said) return ''; this.said = true; return 'boot\\n'; }
  free() {}
}
export default async function init() {}
`);
  const flashImage = path.join(home, 'flash.bin');
  await fs.writeFile(flashImage, Buffer.alloc(16));
  const ctx = await createContext({ env: { ITERB_HOME: home, ITERB_REUSE_ARDUINO: '0' }, quiet: true });
  return runEspEmu({ ctx, chip: 'esp32c3', flashImage, durationMs });
}

test('esp-emu headless: a slow run is not cut off while virtual time moves', async (t) => {
  slowClock(t, MINUTE);
  const r = await espEmu(t, { stride: 160, durationMs: 20 });
  assert.deepEqual([r.stoppedBy, r.simulatedMs, r.serial], [undefined, 20, 'boot\n']);
});

test('esp-emu headless: virtual time standing still is a hang, reported with the serial so far', async (t) => {
  slowClock(t, 1000);
  await assert.rejects(espEmu(t, { stride: 0, durationMs: 60 * MINUTE }), (e) => e.code === 'SIM_TIMEOUT' && /esp-emu made no progress for 120 s/.test(e.message)
    && e.details.serial === 'boot\n' && e.details.simulatedMs === 0);
});

/* 最小的可启动镜像：一段 4 字节代码放进 IRAM，入口就是 Xtensa 的 j .（原地跳转，06 FF FF）；头、段与校验和按乐鑫公开的固件镜像格式 */
function idleImage() {
  const code = [0x06, 0xff, 0xff, 0]; const at = 0x40100000;
  const image = Buffer.alloc(32);
  image.set([0xe9, 1, 2, 0x20]); image.writeUInt32LE(at, 4);
  image.writeUInt32LE(at, 8); image.writeUInt32LE(code.length, 12); image.set(code, 16);
  image[31] = code.reduce((sum, b) => sum ^ b, 0xef);
  return image;
}

test('ESP8266 headless: a slow run is not cut off while virtual time moves', async (t) => {
  const flashImage = path.join(await temp(t), 'flash.bin');
  await fs.writeFile(flashImage, idleImage());
  slowClock(t, MINUTE);
  const r = await runEsp8266({ flashImage, flashSize: 0x100000, durationMs: 200 });
  assert.deepEqual([r.stoppedBy, r.simulatedMs, r.fault], [undefined, 200, undefined]);
});
