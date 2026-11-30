/**
 * [INPUT]: ESP32-C3 / S3 的真实 Arduino Preferences 库（与经典 ESP32 用例同一份草图）、esp-emu 电路端口、公共 simulate / simCapabilities。
 * [OUTPUT]: 验证固件已提交的 Flash 写入跨同一次运行里的两次整机掉电保留，下一次运行仍从构建产物的初始镜像开始，构建产物不被改写，simCapabilities 如实声明保留；
 *           另验证跟着固件进度的电源循环：看到提交那一行就断电，断电回调里立即上电（HOST_CONTRACT §5.2 同刻追加），上电与断电在同一仿真时刻、计数照样递增。
 * [POS]: 固件回归；ITERB_E2E=1 开启。esp-emu 掉电释放模拟器实例，上电用掉电那一刻的 Flash 内容（flash_state）冷启动。
 *        esp-emu 是受控时钟（HOST_CONTRACT §4），第一组用例把断电 / 上电写成 circuit.stimuli 的确定时刻（固件约 21 ms 时提交，每段供电留足余量）；
 *        第二组用 ./follow 的 followFirmware 经 control.send 注入。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, prepareSimulation, simulate, simCapabilities } from '../../src/index.mjs';
import { followFirmware } from './follow.mjs';

const sketch = fileURLToPath(new URL('./sketches/qemu_preferences', import.meta.url));
const committed = /PREFS (\d+) -> (\d+)\r?\n/g;
const counts = (serial) => [...serial.matchAll(committed)].map((m) => m.slice(1).map(Number));
const sha256 = async (file) => createHash('sha256').update(await readFile(file)).digest('hex');

for (const fqbn of ['esp32:esp32:esp32c3', 'esp32:esp32:esp32s3']) {
  test(`${fqbn} (esp-emu): Preferences commits survive power cycles without leaking into another run`, { skip: process.env.ITERB_E2E !== '1' }, async () => {
    const ctx = await createContext({ quiet: true });
    const caps = await simCapabilities(ctx, { fqbn });
    assert.deepEqual(caps.lifecycle.storage.flash, { preservedOnPowerCycle: true });
    assert.equal(caps.lifecycle.powerCycle.preservesStorage, true);
    const artifact = await prepareSimulation(ctx, { sketch, fqbn, wired: true });
    const initial = artifact.artifacts.find((a) => a.name.endsWith('.merged.bin'));
    assert.ok(initial, 'the wired artifact has a complete initial flash image');
    const imageBefore = await sha256(initial.path);
    const run = async (stimuli) => {
      const power = [];
      const r = await simulate(ctx, {
        artifact, circuit: { devices: [], stimuli }, duration: '500ms',
        onDeviceEvent: (e) => { if (e.kind === 'power' && e.device === null) power.push([e.us, e.data.on]); },
      });
      assert.equal(r.stoppedBy, 'duration', r.serial);
      assert.equal(r.engine, 'esp-emu');
      assert.equal(r.clock.controlled, true);
      return { ...r, power };
    };
    const cycled = await run([
      { at: '100ms', power: false }, { at: '150ms', power: true },
      { at: '250ms', power: false }, { at: '300ms', power: true },
    ]);
    const fresh = await run([]);
    assert.deepEqual(cycled.power, [[100_000, false], [150_000, true], [250_000, false], [300_000, true]]);
    assert.deepEqual(counts(cycled.serial), [[0, 1], [1, 2], [2, 3]], cycled.serial);
    assert.deepEqual([cycled.boot.starts, cycled.boot.setupEntries], [3, 3]);
    assert.deepEqual(counts(fresh.serial), [[0, 1]], fresh.serial);
    assert.deepEqual([fresh.boot.starts, fresh.boot.setupEntries], [1, 1]);
    assert.equal(await sha256(initial.path), imageBefore, 'a run must not rewrite the build artifact');
    assert.equal(cycled.firmware.image.sha256, imageBefore, 'the run reports the initial image it started from');
  });
}

/* 根因回归：断电回调里 control.send({power: true}) 曾不生效——这条上电是在 world.pump() 应用断电时压进收件箱的，
 * 关电后 CPU 不执行，运行循环一步走到终点，下一次 pump 永远没来；实测断电停在约 21 ms，之后再没有上电 */
for (const fqbn of ['esp32:esp32:esp32c3', 'esp32:esp32:esp32s3']) {
  test(`${fqbn} (esp-emu): following the firmware, a power-on sent from the power-off callback boots it again at the same instant`, { skip: process.env.ITERB_E2E !== '1' }, async () => {
    const ctx = await createContext({ quiet: true });
    const artifact = await prepareSimulation(ctx, { sketch, fqbn, wired: true });
    const off = (e) => e.device === null && e.kind === 'power' && !e.data.on;
    const follow = followFirmware([
      { name: 'commit 1', serial: /PREFS 0 -> 1\r?\n/, send: [{ power: false }] },
      { name: 'off 1', event: off, send: [{ power: true }] },
      { name: 'commit 2', serial: /PREFS 1 -> 2\r?\n/, send: [{ power: false }] },
      { name: 'off 2', event: off, send: [{ power: true }] },
      { name: 'commit 3', serial: /PREFS 2 -> 3\r?\n/ },
    ]);
    const power = [];
    const r = await simulate(ctx, {
      artifact, circuit: { devices: [] }, duration: '20s', control: follow.control, signal: follow.signal, onSerial: follow.onSerial,
      onDeviceEvent: (e) => { if (e.kind === 'power' && e.device === null) power.push([e.us, e.data.on]); follow.onDeviceEvent(e); },
    });
    assert.equal(r.clock.controlled, true);
    assert.deepEqual(follow.trace.map((t) => t.step), ['commit 1', 'off 1', 'commit 2', 'off 2', 'commit 3'], r.serial);
    assert.equal(r.stoppedBy, 'followed');
    assert.deepEqual(counts(r.serial), [[0, 1], [1, 2], [2, 3]], r.serial);
    assert.deepEqual([r.boot.starts, r.boot.setupEntries], [3, 3]);
    assert.equal(power.length, 4, JSON.stringify(power));
    assert.deepEqual(power.map(([, on]) => on), [false, true, false, true]);
    assert.equal(power[0][0], power[1][0], 'the first power-on takes effect at its power-off instant');
    assert.equal(power[2][0], power[3][0], 'the second power-on takes effect at its power-off instant');
    assert.ok(power[2][0] > power[1][0], 'the firmware ran between the two power cycles');
  });
}
