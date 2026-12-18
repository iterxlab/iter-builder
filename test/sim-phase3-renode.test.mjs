/**
 * [INPUT]: 依赖 src/sim/engines/renode（RENODE_PROFILES / renodeProfile / uartsOf / renodeScript）、
 *          src/sim/engines/renode/stm32（STM32_SERIES / seriesOf）、src/sim/engines/espemu（ESPEMU_CHIPS）、
 *          src/sim/engines/qemu（QEMU_CHIPS）、src/sim/clocks（CLOCKS）、src/arduino/properties（PropertyMap）与 src/index（simCapabilities）。
 * [OUTPUT]: Phase 3D Renode 多核/多板扩展与受控时钟边界离线回归：
 *           既有与新增全部 13 个 Renode 档案的匹配正例/反例（含 STM32 F1/F4 桥接优先级保护、nRF52840 常见板卡与 nRF52832/RP2040 反例、STM32 F072/F0/G0/F7/H7/L0 非桥接扩展）、
 *           uartsOf 递归解析（根相对/目录相对 using、去重、注释忽略、循环保护）与生成式 .repl 校验、
 *           renodeScript（定时 RunFor、init 注入、GDB 模式、Windows 路径规范化）以及 5 大引擎受控时钟与 simCapabilities 一致性验证。
 * [POS]: test/ 根下 Phase 3D Renode 与引擎时钟边界专项离线测试套件（npm test 自动发现运行；不下载 Renode，不联网）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PropertyMap } from '../src/arduino/properties.mjs';
import { simCapabilities } from '../src/index.mjs';
import { CLOCKS } from '../src/sim/clocks.mjs';
import { ESPEMU_CHIPS } from '../src/sim/engines/espemu.mjs';
import { QEMU_CHIPS } from '../src/sim/engines/qemu.mjs';
import { RENODE_PROFILES, renodeProfile, renodeScript, uartsOf } from '../src/sim/engines/renode.mjs';
import { STM32_SERIES, seriesOf } from '../src/sim/engines/renode/stm32.mjs';

function makeBoard(fqbn, props = {}, menus = {}) {
  const [vendor, arch, board] = fqbn.split(':');
  return { fqbn, id: { vendor, arch, board }, menus, props: new PropertyMap(Object.entries(props)) };
}

/* ================================================================== *
 *  1. RENODE_PROFILES 注册表完整性与结构契约
 * ================================================================== */

test('RENODE_PROFILES: unique ids, F4/F1 bridged profiles first, every headless profile has real .repl or render', () => {
  const ids = RENODE_PROFILES.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length, 'profile ids must be unique');
  assert.deepEqual(ids.slice(0, 2), ['stm32f4', 'stm32f103'], 'bridged STM32 F4/F1 profiles stay first');

  const bridged = RENODE_PROFILES.filter((p) => p.series);
  assert.deepEqual(bridged.map((p) => p.id), ['stm32f4', 'stm32f103']);
  assert.equal(bridged[0].series, STM32_SERIES.f4);
  assert.equal(bridged[1].series, STM32_SERIES.f1);

  const headless = RENODE_PROFILES.filter((p) => !p.series);
  assert.ok(headless.length >= 11, `expected >= 11 headless profiles, got ${headless.length}`);
  for (const p of headless) {
    assert.equal(typeof p.match, 'function', `${p.id}: match must be a function`);
    const hasRepl = typeof p.repl === 'string' && p.repl.startsWith('platforms/') && p.repl.endsWith('.repl');
    const hasRender = typeof p.render === 'function';
    assert.ok(hasRepl !== hasRender, `${p.id}: must define either stock repl path or render()`);
  }

  /* 新增档案全部显式映射已核实的 Renode 1.17.0 platforms/cpus/*.repl 并附带说明 */
  const expectedNew = {
    nrf52840: 'platforms/cpus/nrf52840.repl',
    stm32f072: 'platforms/cpus/stm32f072.repl',
    stm32f0: 'platforms/cpus/stm32f0.repl',
    stm32g0: 'platforms/cpus/stm32g0.repl',
    stm32f7: 'platforms/cpus/stm32f746.repl',
    stm32h7: 'platforms/cpus/stm32h7.repl',
    stm32l0: 'platforms/cpus/stm32l072.repl',
  };
  for (const [id, repl] of Object.entries(expectedNew)) {
    const p = RENODE_PROFILES.find((x) => x.id === id);
    assert.ok(p, `missing profile ${id}`);
    assert.equal(p.repl, repl, `${id} repl path`);
    assert.equal(p.series, undefined, `${id} must be non-bridged headless`);
    assert.ok(typeof p.note === 'string' && p.note.length > 0, `${id} must document UART / limitations`);
  }

  const nrf = RENODE_PROFILES.find((x) => x.id === 'nrf52840');
  assert.match(nrf.note, /uart0\/uart1/i);
  assert.match(nrf.note, /native-USB/i);
  assert.match(nrf.note, /BLE/i);

  assert.equal(renodeProfile(null), null);
  assert.equal(renodeProfile({}), null);
  assert.equal(renodeProfile({ id: { vendor: 'x', arch: 'y', board: 'z' } }), null);
});

/* ================================================================== *
 *  2. 既有档案匹配逻辑不被破坏（正例 / 反例）
 * ================================================================== */

test('renodeProfile: existing bridged STM32 F1/F4 and non-STM32 headless profiles remain intact', () => {
  const f4 = renodeProfile(makeBoard('STMicroelectronics:stm32:GenF4', { 'build.series': 'STM32F4xx', 'build.mcu': 'cortex-m4' }));
  assert.equal(f4?.id, 'stm32f4');
  assert.equal(f4?.series, STM32_SERIES.f4);

  const f1 = renodeProfile(makeBoard('STMicroelectronics:stm32:GenF1', { 'build.series': 'STM32F1xx', 'build.mcu': 'cortex-m3' }));
  assert.equal(f1?.id, 'stm32f103');
  assert.equal(f1?.series, STM32_SERIES.f1);

  for (const fqbn of ['arduino:samd:mkrzero', 'Seeeduino:samd:seeed_XIAO_m0', 'adafruit:samd:adafruit_feather_m0']) {
    const p = renodeProfile(makeBoard(fqbn, { 'build.mcu': 'cortex-m0plus' }));
    assert.equal(p?.id, 'samd21', fqbn);
    assert.equal(typeof p?.render, 'function');
  }
  assert.equal(renodeProfile(makeBoard('adafruit:samd:adafruit_feather_m4', { 'build.mcu': 'cortex-m4' })), null);

  const r4 = renodeProfile(makeBoard('arduino:renesas_uno:unor4wifi', { 'build.mcu': 'cortex-m4' }));
  assert.equal(r4?.id, 'ra4m1-wifi');
  assert.equal(r4?.repl, 'platforms/boards/arduino_uno_r4_minima.repl');
  for (const fqbn of [
    'arduino:renesas_uno:minima',
    'arduino:renesas_uno:nanor4',
    'Seeeduino:renesas_uno:XIAO_RA4M1',
  ]) {
    const ra = renodeProfile(makeBoard(fqbn, { 'build.mcu': 'cortex-m4' }));
    assert.equal(ra?.id, 'ra4m1', fqbn);
    assert.equal(ra?.repl, 'platforms/boards/arduino_uno_r4_minima.repl', fqbn);
    assert.equal(ra?.series, undefined, fqbn);
  }
  assert.equal(renodeProfile(makeBoard('arduino:renesas_portenta:portenta_c33', { 'build.mcu': 'cortex-m33' })), null);
  assert.equal(renodeProfile(makeBoard('arduino:renesas:unknown', { 'build.mcu': 'cortex-m4' })), null);

  const due = renodeProfile(makeBoard('arduino:sam:arduino_due_x', { 'build.mcu': 'cortex-m3' }));
  assert.equal(due?.id, 'sam3x8e');
  assert.equal(due?.init?.length, 2);
  assert.equal(renodeProfile(makeBoard('arduino:sam:unknown', { 'build.mcu': 'cortex-m4' })), null);

  const wio = renodeProfile(makeBoard('Seeeduino:samd:seeed_wio_terminal', { 'build.mcu': 'cortex-m4' }));
  assert.equal(wio?.id, 'samd51-wio');
  assert.equal(typeof wio?.render, 'function');
});

/* ================================================================== *
 *  3. nRF52840 匹配规则（正例 / 反例）
 * ================================================================== */

test('renodeProfile: nrf52840 matches Nano 33 BLE, XIAO nRF52840, Adafruit/RAK4631/Nordic boards and rejects non-52840 boards', () => {
  const positives = [
    ['arduino:mbed_nano:nano33ble', { 'build.mcu': 'cortex-m4', 'build.variant': 'ARDUINO_NANO33BLE' }],
    ['arduino:mbed:nano33ble', { 'build.mcu': 'cortex-m4' }],
    ['Seeeduino:mbed:xiaonRF52840', { 'build.mcu': 'cortex-m4', 'build.variant': 'SEEED_XIAO_NRF52840' }],
    ['Seeeduino:mbed:xiaonRF52840sense', { 'build.mcu': 'cortex-m4' }],
    ['Seeeduino:nrf52:xiaonRF52840', { 'build.mcu': 'cortex-m4', 'build.extra_flags': '-DNRF52840_XXAA' }],
    ['adafruit:nrf52:feather52840', { 'build.mcu': 'cortex-m4' }],
    ['adafruit:nrf52:feather52840sense', { 'build.mcu': 'cortex-m4' }],
    ['adafruit:nrf52:itsybitsy52840', { 'build.mcu': 'cortex-m4' }],
    ['adafruit:nrf52:pca10056', { 'build.mcu': 'cortex-m4' }],
    ['adafruit:nrf52:mdbt50qrx', { 'build.mcu': 'cortex-m4', 'build.extra_flags': '-DNRF52840_XXAA -DUSE_TINYUSB' }],
    ['rakwireless:nrf52:WisCoreRAK4631Board', { 'build.mcu': 'cortex-m4' }],
    ['rakwireless:nrf52:WisCoreRAK4631Board', { 'build.mcu': 'cortex-m4', 'build.extra_flags': '-DNRF52840_XXAA' }],
    ['nordic:nrf52:nrf52840dk', { 'build.mcu': 'cortex-m4' }],
    ['sandeepmistry:nRF5:Generic', { 'build.mcu': 'nrf52840' }],
    ['arduino:zephyr:nrf52840dk', { 'build.mcu': 'cortex-m4' }],
  ];
  for (const [fqbn, props] of positives) {
    const p = renodeProfile(makeBoard(fqbn, props));
    assert.equal(p?.id, 'nrf52840', `expected nrf52840 for ${fqbn}`);
    assert.equal(p?.repl, 'platforms/cpus/nrf52840.repl', fqbn);
    assert.equal(p?.series, undefined, `${fqbn} is headless`);
  }

  const negatives = [
    ['arduino:mbed_nano:nanorp2040connect', { 'build.mcu': 'cortex-m0plus', 'build.variant': 'NANO_RP2040_CONNECT' }],
    ['adafruit:nrf52:feather52832', { 'build.mcu': 'cortex-m4', 'build.extra_flags': '-DNRF52832_XXAA' }],
    ['sandeepmistry:nRF5:Generic', { 'build.mcu': 'nrf52832' }],
    ['adafruit:nrf52:generic_unknown', { 'build.mcu': 'cortex-m4' }],
    ['arduino:mbed_nicla:nicla_sense_me', { 'build.mcu': 'cortex-m4' }],
    ['arduino:mbed_giga:giga', { 'build.mcu': 'cortex-m7' }],
    ['arduino:mbed_portenta:envie_m7', { 'build.mcu': 'cortex-m7' }],
    ['arduino:zephyr:unoq', { 'build.mcu': 'cortex-m33' }],
    ['arduino:avr:uno', { 'build.mcu': 'atmega328p' }],
    ['esp32:esp32:esp32c3', { 'build.mcu': 'esp32c3' }],
    ['esp8266:esp8266:nodemcuv2', { 'build.mcu': 'esp8266' }],
  ];
  for (const [fqbn, props] of negatives) {
    assert.equal(renodeProfile(makeBoard(fqbn, props)), null, `must reject ${fqbn}`);
  }
});

/* ================================================================== *
 *  4. STM32 非桥接扩展系列（F072/F0/G0/F7/H7/L0）与 F1/F4 优先级保护
 * ================================================================== */

test('renodeProfile: STM32 non-bridged extended series map to verified .repl files without shadowing F1/F4', () => {
  const cases = [
    ['STMicroelectronics:stm32:Nucleo_64', { 'build.series': 'STM32F0xx', 'build.product_line': 'STM32F072xB' }, { pnum: 'NUCLEO_F072RB' }, 'stm32f072', 'platforms/cpus/stm32f072.repl'],
    ['STMicroelectronics:stm32:GenF0', { 'build.series': 'STM32F072' }, {}, 'stm32f072', 'platforms/cpus/stm32f072.repl'],
    ['STMicroelectronics:stm32:GenF0', { 'build.series': 'STM32F0xx' }, { pnum: 'GENERIC_F072C8TX' }, 'stm32f072', 'platforms/cpus/stm32f072.repl'],
    ['STMicroelectronics:stm32:GenF0', { 'build.series': 'STM32F0xx', 'build.product_line': 'STM32F030x8' }, {}, 'stm32f0', 'platforms/cpus/stm32f0.repl'],
    ['STMicroelectronics:stm32:GenF0', { 'build.series': 'STM32F0xx' }, {}, 'stm32f0', 'platforms/cpus/stm32f0.repl'],
    ['STMicroelectronics:stm32:Nucleo_64', { 'build.series': 'STM32G0xx', 'build.product_line': 'STM32G071xx' }, {}, 'stm32g0', 'platforms/cpus/stm32g0.repl'],
    ['STMicroelectronics:stm32:GenG0', { 'build.product_line': 'STM32G0B1xx' }, {}, 'stm32g0', 'platforms/cpus/stm32g0.repl'],
    ['STMicroelectronics:stm32:Nucleo_144', { 'build.series': 'STM32F7xx', 'build.product_line': 'STM32F746xx' }, {}, 'stm32f7', 'platforms/cpus/stm32f746.repl'],
    ['STMicroelectronics:stm32:Nucleo_144', { 'build.series': 'STM32H7xx', 'build.product_line': 'STM32H743xx' }, {}, 'stm32h7', 'platforms/cpus/stm32h7.repl'],
    ['STMicroelectronics:stm32:Nucleo_64', { 'build.series': 'STM32L0xx', 'build.product_line': 'STM32L072xx' }, {}, 'stm32l0', 'platforms/cpus/stm32l072.repl'],
  ];
  for (const [fqbn, props, menus, id, repl] of cases) {
    const p = renodeProfile(makeBoard(fqbn, props, menus));
    assert.equal(p?.id, id, `${fqbn} ${JSON.stringify(props)}`);
    assert.equal(p?.repl, repl, `${id} repl`);
    assert.equal(p?.series, undefined, `${id} must stay non-bridged`);
  }

  /* 优先级保护：即使 product_line / pnum 带干扰字样，STM32F4 / STM32F1 依然优先命中桥接档案 */
  const f4Priority = renodeProfile(makeBoard('STMicroelectronics:stm32:Nucleo_64', { 'build.series': 'STM32F4xx', 'build.product_line': 'STM32F072xB' }, { pnum: 'F072_TRAP' }));
  assert.equal(f4Priority?.id, 'stm32f4');
  assert.equal(f4Priority?.series, STM32_SERIES.f4);

  const f1Priority = renodeProfile(makeBoard('STMicroelectronics:stm32:GenF1', { 'build.series': 'STM32F1xx', 'build.product_line': 'STM32H743xx' }));
  assert.equal(f1Priority?.id, 'stm32f103');
  assert.equal(f1Priority?.series, STM32_SERIES.f1);

  /* 未核实 STM32 系列与非 stm32 架构必须诚实返回 null */
  for (const series of ['STM32F2xx', 'STM32F3xx', 'STM32L1xx', 'STM32L4xx', 'STM32G4xx', 'STM32U5xx', 'STM32WBxx', '']) {
    assert.equal(renodeProfile(makeBoard('STMicroelectronics:stm32:Generic', { 'build.series': series })), null, `unsupported series ${series}`);
  }
  assert.equal(renodeProfile(makeBoard('arduino:avr:uno', { 'build.series': 'STM32H7xx' })), null);

  /* CMake/桥接 seriesOf 仍只认 F1/F4，不把无头扩展系列误送进 C# 桥 */
  for (const chip of ['STM32F072RB', 'STM32G071RB', 'STM32F746ZG', 'STM32H743ZI', 'STM32L072CZ']) {
    assert.equal(seriesOf(chip), null, `seriesOf(${chip}) must stay null`);
  }
});

/* ================================================================== *
 *  5. uartsOf 递归解析与生成式平台描述检查
 * ================================================================== */

test('uartsOf: discovers UART/USART/SCI across root-relative and sibling-relative using chains, deduplicates and breaks cycles', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-renode-repl-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'platforms/cpus'), { recursive: true });
  await fs.mkdir(path.join(root, 'platforms/boards'), { recursive: true });

  await fs.writeFile(path.join(root, 'platforms/cpus/nrf52840.repl'), [
    'cpu: CPU.CortexM @ sysbus',
    'gpio0: GPIOPort.NRF52840_GPIO @ sysbus 0x50000000',
    '// uart2: UART.NRF52840_UART @ sysbus 0x40029000',
    'uart0: UART.NRF52840_UART @ sysbus 0x40002000',
    '    easyDMA: true',
    'uart1: UART.NRF52840_UART @ sysbus 0x40028000',
  ].join('\n'));
  assert.deepEqual(await uartsOf(root, 'platforms/cpus/nrf52840.repl'), ['uart0', 'uart1']);

  /* 目录相对 using ("./stm32f0.repl") 与根相对 using ("platforms/cpus/...") */
  await fs.writeFile(path.join(root, 'platforms/cpus/stm32f0.repl'), 'usart1: UART.STM32F7_USART @ sysbus 0x40013800\n');
  await fs.writeFile(path.join(root, 'platforms/cpus/stm32f072.repl'), 'using "./stm32f0.repl"\nusart2: UART.STM32F7_USART @ sysbus 0x40004400\n');
  await fs.writeFile(path.join(root, 'platforms/boards/combo.repl'), [
    'using "platforms/cpus/stm32f072.repl"',
    'usart1: UART.STM32F7_USART @ sysbus 0x40013800',
    'sci0: UART.RenesasRA_SCI @ sysbus 0x40070000',
    'lpuart1: UART.STM32_LPUart @ sysbus 0x40008000',
  ].join('\n'));
  assert.deepEqual(await uartsOf(root, 'platforms/cpus/stm32f072.repl'), ['usart1', 'usart2']);
  assert.deepEqual(await uartsOf(root, 'platforms/boards/combo.repl'), ['usart1', 'usart2', 'sci0', 'lpuart1']);

  /* 循环 using 不栈溢出 */
  await fs.writeFile(path.join(root, 'platforms/cpus/cycle_a.repl'), 'using "./cycle_b.repl"\nuartA: UART.Generic @ sysbus 0x1000\n');
  await fs.writeFile(path.join(root, 'platforms/cpus/cycle_b.repl'), 'using "platforms/cpus/cycle_a.repl"\nuartB: UART.Generic @ sysbus 0x2000\n');
  assert.deepEqual((await uartsOf(root, 'platforms/cpus/cycle_a.repl')).sort(), ['uartA', 'uartB']);

  /* 不存在的描述文件返回空数组 */
  assert.deepEqual(await uartsOf(root, 'platforms/cpus/missing.repl'), []);

  /* 生成式档案（samd21 / sam3x8e / samd51-wio）渲染内容与 UART 发现 */
  await fs.writeFile(path.join(root, 'platforms/cpus/atsamd21j17d-aft.repl'), 'sercom0: UART.SAMD5_UART @ sysbus 0x42000800\nsercom1: UART.SAMD5_UART @ sysbus 0x42000C00\nsercom3: UART.SAMD5_UART @ sysbus 0x42001400\n');
  await fs.writeFile(path.join(root, 'platforms/cpus/atsamd51g19a.repl'), 'sercom0: UART.SAMD5_UART @ sysbus 0x40003000\n');
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-renode-work-'));
  t.after(() => fs.rm(work, { recursive: true, force: true }));

  const samd21 = renodeProfile(makeBoard('Seeeduino:samd:seeed_XIAO_m0', { 'build.mcu': 'cortex-m0plus' }));
  const samd21File = path.join(work, 'samd21.repl');
  await fs.writeFile(samd21File, await samd21.render(work));
  assert.deepEqual(await uartsOf(root, samd21File), ['sercom0', 'sercom1', 'sercom3', 'sercom2', 'sercom4', 'sercom5']);

  const sam3x8e = renodeProfile(makeBoard('arduino:sam:arduino_due_x', { 'build.mcu': 'cortex-m3' }));
  const sam3x8eFile = path.join(work, 'sam3x8e.repl');
  await fs.writeFile(sam3x8eFile, await sam3x8e.render(work));
  assert.deepEqual(await uartsOf(root, sam3x8eFile), ['uart']);

  const wio = renodeProfile(makeBoard('Seeeduino:samd:seeed_wio_terminal', { 'build.mcu': 'cortex-m4' }));
  const wioFile = path.join(work, 'samd51-wio.repl');
  const wioRepl = await wio.render(work);
  await fs.writeFile(wioFile, wioRepl);
  assert.match(wioRepl, /using "platforms\/cpus\/atsamd51g19a\.repl"/);
  assert.deepEqual(await uartsOf(root, wioFile), ['sercom0', 'sercom4', 'sercom2']);
  for (const py of ['one.py', 'three.py', 'reg.py']) {
    const stat = await fs.stat(path.join(work, py));
    assert.ok(stat.isFile() && stat.size > 0, `wio python stub ${py} written`);
  }
});

/* ================================================================== *
 *  6. renodeScript 脚本生成辅助函数
 * ================================================================== */

test('renodeScript: generates timed RunFor, init register writes, GDB server mode and forward-slash paths', () => {
  const timed = renodeScript({
    repl: 'platforms/cpus/nrf52840.repl',
    elf: 'C:\\build\\firmware.elf',
    uarts: ['uart0', 'uart1'],
    work: 'C:\\tmp\\work',
    durationMs: 2500,
  });
  const lines = timed.split('\n');
  assert.deepEqual(lines, [
    'mach create "iterb"',
    'machine LoadPlatformDescription @platforms/cpus/nrf52840.repl',
    'sysbus LoadELF @C:/build/firmware.elf',
    'sysbus.uart0 CreateFileBackend @C:/tmp/work/uart0.txt true',
    'sysbus.uart1 CreateFileBackend @C:/tmp/work/uart1.txt true',
    'emulation RunFor "2.500"',
    'quit',
    '',
  ]);

  const withInit = renodeScript({
    repl: '/tmp/sam3x8e.repl',
    init: ['sysbus WriteDoubleWord 0x400e0668 0x0001004b', 'sysbus WriteDoubleWord 0x400ac804 0x00004000'],
    elf: '/tmp/due.elf',
    uarts: ['uart'],
    work: '/tmp/run',
    durationMs: 750,
  });
  assert.ok(withInit.indexOf('LoadPlatformDescription') < withInit.indexOf('WriteDoubleWord 0x400e0668'));
  assert.ok(withInit.indexOf('WriteDoubleWord 0x400ac804') < withInit.indexOf('LoadELF'));
  assert.match(withInit, /emulation RunFor "0\.750"\nquit\n$/);

  const debug = renodeScript({
    repl: 'platforms/cpus/stm32h7.repl',
    elf: '/tmp/h7.elf',
    uarts: ['usart3'],
    work: '/tmp/run',
    durationMs: Infinity,
    gdb: 3333,
  });
  assert.match(debug, /machine StartGdbServer 3333\nstart\n$/);
  assert.doesNotMatch(debug, /RunFor|quit/);
});

/* ================================================================== *
 *  7. 5 大引擎受控时钟边界与 simCapabilities 离线一致性
 * ================================================================== */

test('clock boundary & simCapabilities: esp-emu covers ESP32/C3/C5/C6/H2/P4/S3 on controlled clock, QEMU stays wall-clock (--gdb), new Renode profiles report controlled headless', async (t) => {
  /* 5 大引擎 CLOCKS 真相核对 */
  for (const engine of ['avr8js', 'rp2040js', 'esp-emu', 'renode']) {
    assert.deepEqual(CLOCKS[engine], { controlled: true }, `${engine} clock`);
  }
  assert.equal(CLOCKS.qemu.controlled, false);
  assert.match(CLOCKS.qemu.reason, /wall clock/);

  /* ESP32 路由边界：ESP32/C3/C5/C6/H2/P4/S3 默认走 esp-emu，经典 esp32 在 QEMU_CHIPS 中保留作 --gdb 回退 */
  assert.deepEqual([...ESPEMU_CHIPS].sort(), ['esp32', 'esp32c3', 'esp32c5', 'esp32c6', 'esp32h2', 'esp32p4', 'esp32s3']);
  assert.equal(ESPEMU_CHIPS.has('esp32'), true);
  assert.equal(QEMU_CHIPS.esp32, 'xtensa');

  /* simCapabilities 离线夹具验证新增 Renode 档案 */
  async function capsFor(fqbn, boardLines) {
    const [vendor, arch, boardId] = fqbn.split(':');
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-renode-caps-'));
    t.after(() => fs.rm(home, { recursive: true, force: true }));
    const dir = path.join(home, 'packages', vendor, 'hardware', arch, '1.0.0');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'iterb.json'), JSON.stringify({ entry: { version: '1.0.0', toolsDependencies: [] } }));
    await fs.writeFile(path.join(dir, 'boards.txt'), `${boardId}.name=Fixture\n${boardLines.map((l) => `${boardId}.${l}`).join('\n')}\n`);
    await fs.writeFile(path.join(dir, 'platform.txt'), 'name=Fixture\n');
    const ctx = { env: { ITERB_HOME: home }, cfg: { reuseArduino: false }, log: {}, fetch() { throw new Error('offline'); } };
    return simCapabilities(ctx, { fqbn });
  }

  for (const [fqbn, lines] of [
    ['arduino:mbed_nano:nano33ble', ['build.mcu=cortex-m4']],
    ['Seeeduino:mbed:xiaonRF52840', ['build.mcu=cortex-m4']],
    ['STMicroelectronics:stm32:GenF0', ['build.mcu=cortex-m0', 'build.series=STM32F0xx', 'build.product_line=STM32F072xB']],
    ['STMicroelectronics:stm32:Nucleo_144', ['build.mcu=cortex-m7', 'build.series=STM32H7xx']],
  ]) {
    const c = await capsFor(fqbn, lines);
    assert.equal(c.engine, 'renode', fqbn);
    assert.deepEqual(c.clock, CLOCKS.renode, fqbn);
    assert.equal(c.circuit.supported, false, `${fqbn} is headless`);
    assert.equal(c.circuit.code, 'ENGINE_NO_DEVICE_PORT', fqbn);
    assert.deepEqual(c.capabilities, [], fqbn);
  }

  /* 对照：STM32F4 仍走桥接路径且支持 --circuit */
  const f4 = await capsFor('STMicroelectronics:stm32:GenF4', ['build.mcu=cortex-m4', 'build.series=STM32F4xx']);
  assert.equal(f4.engine, 'renode');
  assert.deepEqual(f4.clock, CLOCKS.renode);
  assert.equal(f4.circuit.supported, true);
  assert.ok(f4.capabilities.includes('i2c') && f4.capabilities.includes('spi') && f4.capabilities.includes('uart'));

  /* 对照：Nano RP2040 Connect（mbed_nano）不被 nRF52840 误匹配 */
  const nanoRp = await capsFor('arduino:mbed_nano:nanorp2040connect', ['build.mcu=cortex-m0plus']);
  assert.equal(nanoRp.engine, null);
  assert.equal(nanoRp.circuit.code, 'SIM_UNSUPPORTED');
});
