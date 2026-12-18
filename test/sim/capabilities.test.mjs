/**
 * [INPUT]: 公共 simCapabilities 与本地平台元数据夹具，src/sim/esp/port 的 createEspPort、src/sim/world 的 loadCircuit/createWorld；禁止网络与 SDK 下载。
 * [OUTPUT]: 各后端生命周期、存储事实、随机数种子能力（random）、深睡、浅睡（按芯片：C3 原生定时唤醒，S3/C5/C6/H2/P4 带实测事实）与固件重启能力（lifecycle.deepSleep / lightSleep / firmwareRestart）与旧能力字段兼容性的离线回归；
 *           ESP 芯片能力缺口在固件上电前以 SIM_DEVICE_UNSUPPORTED 失败（C6 接 ble-central、经典 ESP32 接 wifi-ap / wifi-client），有该能力的芯片照常装配。
 * [POS]: 板卡能力合同测试；固件行为由已有 models/contract 回归验证。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createContext, simCapabilities } from '../../src/index.mjs';
import { createEspPort } from '../../src/sim/esp/port.mjs';
import { CLOCKS } from '../../src/sim/index.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

async function board(t, arch, mcu, extra = '') {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-caps-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const dir = path.join(home, 'packages/fixture/hardware', arch, '1.0.0');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'iterb.json'), JSON.stringify({ entry: { version: '1.0.0', toolsDependencies: [] } }));
  await fs.writeFile(path.join(dir, 'boards.txt'), `test.name=Fixture\ntest.build.mcu=${mcu}\n${extra}`);
  await fs.writeFile(path.join(dir, 'platform.txt'), 'name=Fixture\n');
  const ctx = { env: { ITERB_HOME: home }, cfg: { reuseArduino: false }, log: {}, fetch: () => { throw new Error('capabilities must not fetch'); } };
  return simCapabilities(ctx, { fqbn: `fixture:${arch}:test` });
}

test('AVR lifecycle reports public power control and modeled EEPROM retention, with legacy fields intact', async (t) => {
  const c = await board(t, 'avr', 'atmega328p');
  assert.equal(c.schema, 'iterb.sim-capabilities/1');
  assert.deepEqual([c.engine, c.clock, c.circuit.supported, c.eeprom], ['avr8js', CLOCKS.avr8js, true, { size: 1024 }]);
  assert.ok(c.capabilities.includes('edges') && c.deviceTypes.includes('led'));
  assert.equal(c.lifecycle.reset.supported, false);
  assert.ok(c.lifecycle.reset.reason);
  assert.deepEqual(c.lifecycle.powerCycle, { supported: true, preservesStorage: true });
  assert.deepEqual(c.lifecycle.devicePower, { supported: true });
  assert.deepEqual(c.lifecycle.storage.eeprom, { size: 1024, preset: true, preservedOnPowerCycle: true });
  assert.equal(c.lifecycle.storage.flash.preservedOnPowerCycle, false);
});

/* 随机数种子：只有带固件替身的 ESP32 族受种子控制，且只在接电路时（替身才链进固件）；ESP32/C3/S3 均跑在受控时钟 esp-emu 上，序列与时序皆可复现 */
test('random: ESP32 boards take a run seed through the shim with reproducible timing on esp-emu; other engines say the seed does not apply', async (t) => {
  const seed = { supported: true, default: 0, requires: 'circuit', level: 'library', via: 'hal-shim', sources: ['esp_random', 'esp_fill_random', 'hal_random'] };
  const s3 = await board(t, 'esp32', 'esp32s3', 'test.build.chip=esp32s3\n');
  assert.deepEqual(s3.random, { seed, reproducible: { sequence: true, timing: true } });
  const classic = await board(t, 'esp32', 'esp32', 'test.build.chip=esp32\n');
  assert.deepEqual(classic.random, { seed, reproducible: { sequence: true, timing: true } });
  for (const [arch, mcu, extra, reason] of [
    ['avr', 'atmega328p', '', /^AVR has no hardware random number generator/],
    ['rp2040', 'cortex-m0plus', 'test.build.chip=rp2040\n', /^rp2040js does not seed/],
    ['stm32', 'cortex-m4', 'test.build.series=STM32F4\n', /^renode does not seed/],
    ['samd', 'cortex-m0plus', '', /^renode does not seed/],
    ['unknown', 'unknown', '', /^no simulator/],
  ]) {
    const c = await board(t, arch, mcu, extra);
    assert.deepEqual(Object.keys(c.random), ['seed'], `${arch}: nothing is claimed about reproducibility`);
    assert.deepEqual(Object.keys(c.random.seed), ['supported', 'reason']);
    assert.equal(c.random.seed.supported, false);
    assert.match(c.random.seed.reason, reason);
  }
});

test('the ESP32 family (esp-emu and QEMU) preserves Flash across public power cycles, other ports do not, and no port declares reset', async (t) => {
  for (const [arch, mcu, extra, engine] of [
    ['esp32', 'esp32c3', 'test.build.chip=esp32c3\n', 'esp-emu'],
    ['esp32', 'esp32s3', 'test.build.chip=esp32s3\n', 'esp-emu'],
    ['rp2040', 'cortex-m0plus', 'test.build.chip=rp2040\n', 'rp2040js'],
    ['stm32', 'cortex-m4', 'test.build.series=STM32F4\n', 'renode'],
    ['esp32', 'esp32', 'test.build.chip=esp32\n', 'esp-emu'],
  ]) {
    const c = await board(t, arch, mcu, extra);
    assert.equal(c.schema, 'iterb.sim-capabilities/1');
    assert.equal(c.engine, engine);
    assert.deepEqual(c.clock, CLOCKS[engine]);
    assert.equal(c.lifecycle.reset.supported, false);
    assert.equal(c.lifecycle.powerCycle.supported, true);
    const flash = engine === 'qemu' || engine === 'esp-emu';
    assert.equal(c.lifecycle.powerCycle.preservesStorage, flash);
    assert.equal(c.lifecycle.devicePower.supported, true);
    assert.equal(c.lifecycle.storage.eeprom, null);
    assert.equal(c.eeprom, null);
    assert.equal(c.lifecycle.storage.flash.preservedOnPowerCycle, flash);
    if (flash) assert.deepEqual(c.lifecycle.storage.flash, { preservedOnPowerCycle: true });
    else assert.ok(c.lifecycle.storage.flash.reason);
  }
});

test('no simulator and Renode without a device port report no public power control', async (t) => {
  for (const [arch, mcu, engine] of [['unknown', 'unknown', null], ['samd', 'cortex-m0plus', 'renode']]) {
    const c = await board(t, arch, mcu);
    assert.equal(c.schema, 'iterb.sim-capabilities/1');
    assert.equal(c.engine, engine);
    assert.equal(c.circuit.supported, false);
    assert.deepEqual(c.capabilities, []);
    assert.deepEqual(c.deviceTypes, []);
    assert.equal(c.lifecycle.reset.supported, false);
    assert.equal(c.lifecycle.powerCycle.supported, false);
    assert.equal(c.lifecycle.powerCycle.preservesStorage, false);
    assert.ok(c.lifecycle.powerCycle.reason);
    assert.equal(c.lifecycle.devicePower.supported, false);
    assert.ok(c.lifecycle.devicePower.reason);
    assert.equal(c.lifecycle.storage.eeprom, null);
    assert.equal(c.lifecycle.storage.flash.preservedOnPowerCycle, false);
  }
});

/* 深度睡眠与固件重启（HOST_CONTRACT §18）：只有 esp-emu 接电路时快进深睡，唤醒源随芯片；QEMU 不快进、看不到进程内重启；其余引擎如实不支持 */
test('deep sleep and firmware restarts are declared per engine and chip, never guessed from the engine name by the host', async (t) => {
  const c3 = await board(t, 'esp32', 'esp32c3', 'test.build.chip=esp32c3\n');
  assert.deepEqual([c3.lifecycle.deepSleep.supported, c3.lifecycle.deepSleep.fastForward, c3.lifecycle.deepSleep.requires], [true, true, 'circuit']);
  assert.deepEqual(c3.lifecycle.deepSleep.wakeSources, ['timer', 'gpio']);
  assert.deepEqual([c3.lifecycle.deepSleep.unmodelledSources, c3.lifecycle.deepSleep.inertSources], [[], []]);
  assert.deepEqual([c3.lifecycle.deepSleep.rtcMemoryPreserved, c3.lifecycle.deepSleep.wakeCause, c3.lifecycle.deepSleep.gpioWakeup], [true, true, true]);
  /* esp-emu 自己睡、自己叫醒 C3 的定时唤醒（1.2.0 起）与 GPIO 唤醒（1.3.0 起）；只有会返回的入口（esp_deep_sleep_try*）仍由替身接管（RTC 段搬运） */
  assert.deepEqual(c3.lifecycle.deepSleep.nativeSources, ['timer', 'gpio']);
  assert.match(c3.lifecycle.deepSleep.mitigation, /esp-emu sleeps and wakes this chip itself .*\(timer, gpio\).*rst:0x5 \(DSLEEP\).*With esp_deep_sleep_try\*, the firmware shim carries RTC memory/);
  const s3 = await board(t, 'esp32', 'esp32s3', 'test.build.chip=esp32s3\n');
  assert.deepEqual([s3.lifecycle.deepSleep.wakeSources, s3.lifecycle.deepSleep.inertSources, s3.lifecycle.deepSleep.unmodelledSources], [['timer', 'ext0', 'ext1'], ['touch'], ['ulp']]);
  /* S3 在 esp-emu 1.2.0 仍不能原生深睡（入睡时中断看门狗超时），全部唤醒源由替身接管 */
  assert.deepEqual(s3.lifecycle.deepSleep.nativeSources, []);
  assert.match(s3.lifecycle.deepSleep.mitigation, /esp-emu has no working deep-sleep reset on this chip \(probed on 1\.2\.0\): the firmware shim carries RTC memory/);
  assert.deepEqual(s3.lifecycle.firmwareRestart, { reported: true, panics: true, requires: 'circuit', level: 'library', via: 'hal-shim' });
  assert.deepEqual(s3.lifecycle.lightSleep.supported, false);
  const classic = await board(t, 'esp32', 'esp32', 'test.build.chip=esp32\n');
  assert.equal(classic.engine, 'esp-emu');
  assert.deepEqual([classic.lifecycle.deepSleep.supported, classic.lifecycle.deepSleep.fastForward], [true, true]);
  assert.deepEqual([classic.lifecycle.deepSleep.wakeSources, classic.lifecycle.deepSleep.inertSources, classic.lifecycle.deepSleep.unmodelledSources], [['timer', 'ext0', 'ext1'], ['touch'], ['ulp']]);
  assert.deepEqual([classic.lifecycle.firmwareRestart.reported, classic.lifecycle.firmwareRestart.panics], [true, true]);
  for (const [arch, mcu] of [['avr', 'atmega328p'], ['rp2040', 'cortex-m0plus']]) {
    const c = await board(t, arch, mcu, arch === 'rp2040' ? 'test.build.chip=rp2040\n' : '');
    assert.equal(c.lifecycle.deepSleep.supported, false);
    assert.ok(c.lifecycle.deepSleep.reason);
    assert.deepEqual([c.lifecycle.firmwareRestart.reported, c.lifecycle.firmwareRestart.panics], [false, false]);
  }
});

/* 浅睡（HOST_CONTRACT §18.5）：esp-emu 只在 C3 上从浅睡返回（1.2.0 实测 2026-11-26），只认定时唤醒（1.3.0 的 GPIO 唤醒醒来后 run_until 零前进，见 esp/sleep.mjs 的 FIXME）；其余芯片 / 唤醒源 / 还在跑的波形如实停在入睡时刻，能力里写明 */
test('light sleep is declared per chip: native with the timer wake on C3, unsupported with the probed fact on the other esp-emu chips, not recorded on QEMU or without a device port', async (t) => {
  const c3 = await board(t, 'esp32', 'esp32c3', 'test.build.chip=esp32c3\n');
  const l = c3.lifecycle.lightSleep;
  assert.deepEqual([l.supported, l.native, l.fastForward, l.requires, l.level, l.via], [true, true, true, 'circuit', 'library', 'hal-shim']);
  assert.deepEqual([l.wakeSources, l.unmodelledSources, l.waveformsInSleep, l.stoppedBy], [['timer'], ['gpio', 'uart', 'wifi', 'bt'], false, 'light-sleep-unsupported']);
  assert.deepEqual([l.ramPreserved, l.timeContinuous], [true, true]);
  for (const [mcu, fact] of [['esp32s3', /Interrupt wdt timeout on CPU1/], ['esp32c5', /CPU0/], ['esp32c6', /CPU0/], ['esp32h2', /CPU0/], ['esp32p4', /CHIP_LP_WDT_RESET/]]) {
    const c = await board(t, 'esp32', mcu, `test.build.chip=${mcu}\n`);
    assert.deepEqual([c.lifecycle.lightSleep.supported, c.lifecycle.lightSleep.fastForward, c.lifecycle.lightSleep.stoppedBy], [false, false, 'light-sleep-unsupported'], mcu);
    assert.match(c.lifecycle.lightSleep.reason, fact, mcu);
  }
  const classic = await board(t, 'esp32', 'esp32', 'test.build.chip=esp32\n');
  assert.equal(classic.lifecycle.lightSleep.supported, false);
  assert.match(classic.lifecycle.lightSleep.reason, /esp-emu 1\.3\.0 light sleep is not modeled on classic ESP32/);
  const uno = await board(t, 'avr', 'atmega328p', '');
  assert.equal(uno.lifecycle.lightSleep.supported, false);
  assert.ok(uno.lifecycle.lightSleep.reason);
});

/* 能力缺口与固件内容无关：simulate 在引擎建好端口时先装配世界（能力缺口，SIM_DEVICE_UNSUPPORTED），再执行链接审计（src/sim/index.mjs 的 worldBinder），
 * 两步都在固件上电之前。芯片的能力只来自 esp/port.mjs 的 CHIP_CAPS（simCapabilities 与端口共用 espCaps），这里用同一端口工厂与世界装配离线断言，不编译固件；
 * 原先的固件用例（boards / firmware / softap-client）为得到同一结论要先编译一次固件 */
test('ESP32 capability gaps fail before the firmware runs: BLE phone on C6, Wi-Fi AP and soft-AP phone on H2; chips that have the capability (including classic ESP32 on esp-emu) assemble', async (t) => {
  const hw = { nowUs: () => 0, input: () => {}, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const assemble = (engine, chip, circuit) => () => createWorld({ circuit, port: createEspPort({ engine, chip, hw, write: () => {}, onConsole: () => {} }).port });
  const phone = { id: 'phone', type: 'wifi-client', ssid: 'iterb-device', password: 'device-pass' };
  for (const [mcu, engine, device, needs, hostedOn] of [
    ['esp32c6', 'esp-emu', { id: 'phone', type: 'ble-central' }, 'ble', 'esp32c3'],
    ['esp32h2', 'esp-emu', { id: 'net', type: 'wifi-ap' }, 'wifi', 'esp32'],
    ['esp32h2', 'esp-emu', phone, 'wifi-softap-peer', 'esp32'],
  ]) {
    const c = await board(t, 'esp32', mcu, `test.build.chip=${mcu}
`);
    assert.equal(c.engine, engine, mcu);
    assert.ok(!c.capabilities.includes(needs), `${mcu} does not declare ${needs}`);
    assert.ok(!c.deviceTypes.includes(device.type), `${mcu} does not list ${device.type}`);
    const circuit = await loadCircuit({ devices: [device] });
    assert.throws(assemble(engine, mcu, circuit), (e) => e.code === 'SIM_DEVICE_UNSUPPORTED' && e.details.gaps[0].needs === needs
      && e.details.gaps[0].device === device.id && e.message.includes(needs), `${device.type} on ${mcu}`);
    const other = await board(t, 'esp32', hostedOn, `test.build.chip=${hostedOn}
`);
    assert.ok(other.capabilities.includes(needs) && other.deviceTypes.includes(device.type), `${hostedOn} hosts ${device.type}`);
    assert.doesNotThrow(assemble('esp-emu', hostedOn, circuit), `${device.type} on ${hostedOn}`);
  }
});

test('simCapabilities fails fast with PLATFORM_NOT_INSTALLED when platform or referenced core is missing, never fetching or installing', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-caps-missing-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  let fetched = 0;
  const ctx = await createContext({
    env: { ...process.env, ITERB_HOME: home, ITERB_REUSE_ARDUINO: '0' },
    quiet: true,
    fetch: () => {
      fetched += 1;
      throw new Error('simCapabilities must never call fetch');
    },
  });

  /* 1. 未装平台直接报 PLATFORM_NOT_INSTALLED（不查索引、不下归档、不创建下载或锁文件） */
  await assert.rejects(
    simCapabilities(ctx, { fqbn: 'rp2040:rp2040:rpipico' }),
    (e) => e.code === 'PLATFORM_NOT_INSTALLED' && e.exit === 3
      && e.details?.vendor === 'rp2040' && e.details?.arch === 'rp2040'
      && /iterb install rp2040:rp2040/.test(e.fix ?? ''),
  );
  assert.equal(fetched, 0);

  /* 2. 指定了未安装的 platformVersion 同样报 PLATFORM_NOT_INSTALLED（即使已装其他版本） */
  const avrDir = path.join(home, 'packages/arduino/hardware/avr/1.8.6');
  await fs.mkdir(avrDir, { recursive: true });
  await fs.writeFile(path.join(avrDir, 'iterb.json'), JSON.stringify({ entry: { version: '1.8.6', toolsDependencies: [] } }));
  await fs.writeFile(path.join(avrDir, 'boards.txt'), 'uno.name=Arduino Uno\nuno.build.mcu=atmega328p\n');
  await fs.writeFile(path.join(avrDir, 'platform.txt'), 'name=AVR\n');
  await assert.rejects(
    simCapabilities(ctx, { fqbn: 'arduino:avr:uno', platformVersion: '9.9.9' }),
    (e) => e.code === 'PLATFORM_NOT_INSTALLED' && e.details?.version === '9.9.9',
  );
  assert.equal(fetched, 0);

  /* 3. 已装第三方板卡引用了未装的跨厂商 core（vendor:core），同样报 PLATFORM_NOT_INSTALLED 不触发下载 */
  const customDir = path.join(home, 'packages/custom/hardware/avr/1.0.0');
  await fs.mkdir(customDir, { recursive: true });
  await fs.writeFile(path.join(customDir, 'iterb.json'), JSON.stringify({ entry: { version: '1.0.0', toolsDependencies: [] } }));
  await fs.writeFile(path.join(customDir, 'boards.txt'), 'b.name=Custom\nb.build.mcu=atmega328p\nb.build.core=missingvendor:arduino\n');
  await fs.writeFile(path.join(customDir, 'platform.txt'), 'name=Custom\n');
  await assert.rejects(
    simCapabilities(ctx, { fqbn: 'custom:avr:b' }),
    (e) => e.code === 'PLATFORM_NOT_INSTALLED' && e.details?.vendor === 'missingvendor' && e.details?.arch === 'avr',
  );
  assert.equal(fetched, 0);

  /* 4. 传入已中止的 signal 立即报 ABORTED */
  const ac = new AbortController();
  ac.abort('caller-timeout');
  await assert.rejects(
    simCapabilities(ctx, { fqbn: 'arduino:avr:uno', signal: ac.signal }),
    (e) => e.code === 'ABORTED' && e.details?.reason === 'caller-timeout',
  );
  assert.equal(fetched, 0);
});

test('ESP8266 capabilities declare esp8266-wasm with controlled clock, Wi-Fi/peripherals, flash retention, and seeded RNG', async (t) => {
  const c = await board(t, 'esp8266', 'esp8266', 'test.build.variant=nodemcu\n');
  assert.equal(c.schema, 'iterb.sim-capabilities/1');
  assert.equal(c.engine, 'esp8266-wasm');
  assert.deepEqual(c.clock, { controlled: true });
  assert.equal(c.circuit.supported, true);
  for (const cap of ['gpio-out', 'gpio-in', 'pulses', 'adc', 'i2c', 'spi', 'uart', 'wifi', 'wifi-softap-peer']) {
    assert.ok(c.capabilities.includes(cap), `missing cap ${cap}`);
  }
  for (const dev of ['led', 'button', 'analog', 'bmp280', 'w25qxx', 'wifi-ap', 'wifi-client']) {
    assert.ok(c.deviceTypes.includes(dev), `missing deviceType ${dev}`);
  }
  assert.deepEqual(c.lifecycle.powerCycle, { supported: true, preservesStorage: true });
  assert.deepEqual(c.lifecycle.storage.flash, { preservedOnPowerCycle: true });
  assert.equal(c.lifecycle.firmwareRestart.reported, true);
  assert.deepEqual(c.random, {
    seed: { supported: true, default: 0, requires: 'circuit', level: 'library', via: 'hal-shim', sources: ['os_random', 'os_get_random'] },
    reproducible: { sequence: true, timing: true },
  });
});
