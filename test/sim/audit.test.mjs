/**
 * [INPUT]: 依赖 src/sim/esp/link-audit 的 elfSymbols、judgeSymbols、driverBypasses、elfNeedsAppElf、needsAppElf 与 src/index 的 simDriverBypasses；ELF 夹具现场生成。
 * [OUTPUT]: 链接审计的离线回归：符号表解析（未定义引用不算）、卡死规则、绕开替身时报错与警告的分界、芯片之间互不串扰、Arduino_GFX HWSPI 的精确符号与 HAL transport 放行、IDF ADC 驱动绕开 analogRead 替身、射频用途（radioReach）、按需 load_app_elf 判定（elfNeedsAppElf / needsAppElf）、对外公布的绕开替身驱动表（simDriverBypasses / driverBypasses）。
 * [POS]: test/sim 的审计语义；符号来自真实固件的端到端证据在 boards.test.mjs，这里验证判定逻辑本身。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { driverBypasses, elfNeedsAppElf, elfSymbols, judgeSymbols, needsAppElf, radioReach } from '../../src/sim/esp/link-audit.mjs';
import { simDriverBypasses } from '../../src/index.mjs';

/* 最小 ELF32：节 0 空、节 1 symtab、节 2 strtab；entries 为 [名字, 是否已定义] */
function fakeElf(entries) {
  const strtab = Buffer.from(`\0${entries.map(([name]) => `${name}\0`).join('')}`, 'latin1');
  const symtab = Buffer.alloc(entries.length * 16);
  let nameAt = 1;
  entries.forEach(([name, defined], i) => {
    symtab.writeUInt32LE(nameAt, i * 16);
    symtab.writeUInt16LE(defined ? 1 : 0, i * 16 + 14);
    nameAt += name.length + 1;
  });
  const header = Buffer.alloc(52);
  header.writeUInt32BE(0x7f454c46, 0); header[4] = 1; header[5] = 1;
  const shoff = header.length + symtab.length + strtab.length;
  header.writeUInt32LE(shoff, 32); header.writeUInt16LE(40, 46); header.writeUInt16LE(3, 48);
  const shdr = Buffer.alloc(3 * 40);
  shdr.writeUInt32LE(2, 40 + 4); shdr.writeUInt32LE(header.length, 40 + 16); shdr.writeUInt32LE(symtab.length, 40 + 20); shdr.writeUInt32LE(2, 40 + 24);
  shdr.writeUInt32LE(3, 80 + 4); shdr.writeUInt32LE(header.length + symtab.length, 80 + 16); shdr.writeUInt32LE(strtab.length, 80 + 20);
  return Buffer.concat([header, symtab, strtab, shdr]);
}

const device = (id, type, needs) => ({ id, type, def: { needs } });
const circuit = (...devices) => ({ devices });

test('elfSymbols keeps defined symbols and ignores undefined references', () => {
  const names = elfSymbols(fakeElf([['setup', true], ['loop', true], ['missing', false]]));
  assert.deepEqual([...names].sort(), ['loop', 'setup']);
});

test('elfSymbols rejects anything that is not a 32-bit little-endian ELF', () => {
  assert.throws(() => elfSymbols(Buffer.from('not an elf')), (e) => e.code === 'SIM_IMAGE_MISSING');
});

test('a firmware that cannot run blocks whatever the circuit holds', () => {
  const cases = [['esp32c6', 'nimble_port_init'], ['esp32c5', 'nimble_port_init'], ['esp32h2', 'nimble_port_init']];
  for (const [mcu, symbol] of cases) {
    const { blocker } = judgeSymbols({ mcu, symbols: new Set([symbol]), circuit: circuit(device('led', 'led', ['gpio-out'])) });
    assert.equal(blocker?.code, 'SIM_FIRMWARE_UNSUPPORTED', mcu);
    assert.deepEqual(blocker.details.symbols, [symbol]);
  }
});

test('the same stack on a chip that runs it is not flagged', () => {
  for (const [mcu, symbol] of [['esp32c3', 'nimble_port_init'], ['esp32s3', 'nimble_port_init'], ['esp32', 'nimble_port_init'], ['esp32', 'esp_wifi_init'], ['esp32c3', 'esp_wifi_init'], ['esp32c6', 'esp_wifi_init']]) {
    assert.deepEqual(judgeSymbols({ mcu, symbols: new Set([symbol]), circuit: circuit() }), { blocker: null, stall: null, unsupported: [], warnings: [] }, `${mcu} ${symbol}`);
  }
});

test('a driver that bypasses the shim errors when a device depends on it', () => {
  const { blocker, warnings } = judgeSymbols({ mcu: 'esp32c6', symbols: new Set(['parlio_tx_unit_transmit']), circuit: circuit(device('strip', 'ws2812', ['pulses'])) });
  assert.equal(blocker?.code, 'SIM_DEVICE_UNSUPPORTED');
  assert.match(blocker.message, /strip \(ws2812\) would receive no data/);
  assert.deepEqual(blocker.details.devices, ['strip']);
  assert.deepEqual(warnings, []);
});

test('the same driver is only a warning when nothing in the circuit depends on it', () => {
  const { blocker, warnings } = judgeSymbols({ mcu: 'esp32c6', symbols: new Set(['parlio_tx_unit_transmit']), circuit: circuit(device('led', 'led', ['gpio-out'])) });
  assert.equal(blocker, null);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].driver, 'parlio');
});

test('capability victims follow what the device declares it needs', () => {
  const symbols = new Set(['spi_device_transmit']);
  const oled = device('oled', 'ssd1306', ['i2c']);
  const tft = device('tft', 'st7789', ['spi']);
  assert.equal(judgeSymbols({ mcu: 'esp32c3', symbols, circuit: circuit(oled) }).blocker, null);
  assert.equal(judgeSymbols({ mcu: 'esp32c3', symbols, circuit: circuit(oled, tft) }).blocker?.code, 'SIM_DEVICE_UNSUPPORTED');
});

/* 经典 ESP32（QEMU）上 IDF 的 ADC 驱动绕开 analogRead 替身：接了 analog 设备时报错，没有依赖它的设备时只是警告；
 * esp-emu 芯片上电压写在焊盘上（esp/pad-analog），IDF 驱动读得到，不报；只用 analogRead 的固件（接管后不链进 adc_oneshot_read）不受影响 */
test('the IDF ADC driver is an ADC bypass only on classic ESP32: esp-emu chips hold the wired voltage on the pad', () => {
  const pot = device('pot', 'analog', ['adc']);
  for (const symbol of ['adc_oneshot_read', 'adc_continuous_read']) {
    const { blocker, unsupported } = judgeSymbols({ mcu: 'esp32', symbols: new Set([symbol]), circuit: circuit(pot) });
    assert.equal(blocker?.code, 'SIM_DEVICE_UNSUPPORTED', symbol);
    assert.equal(blocker.details.driver, 'adc-idf');
    assert.match(blocker.message, /pot \(analog\) would receive no data on esp32: on classic ESP32/);
    assert.deepEqual(unsupported.map((u) => [u.device, u.code]), [['pot', 'DEVICE_DRIVER_BYPASSED']]);
    for (const mcu of ['esp32s3', 'esp32c3', 'esp32c6', 'esp32p4']) {
      const pad = judgeSymbols({ mcu, symbols: new Set([symbol]), circuit: circuit(pot) });
      assert.deepEqual([pad.blocker, pad.unsupported, pad.warnings.map((w) => w.driver)], [null, [], []], `${mcu} ${symbol}`);
    }
  }
  const quiet = judgeSymbols({ mcu: 'esp32', symbols: new Set(['adc_oneshot_read']), circuit: circuit(device('led', 'led', ['gpio-out'])) });
  assert.deepEqual([quiet.blocker, quiet.warnings.map((w) => w.driver)], [null, ['adc-idf']]);
  assert.equal(judgeSymbols({ mcu: 'esp32', symbols: new Set(['__wrap_analogRead', 'adc_oneshot_io_to_channel']), circuit: circuit(pot) }).blocker, null);
});

test('Arduino_GFX HWSPI direct GPIO is a scoped ESP SPI bypass', () => {
  const symbols=new Set(['_ZN13Arduino_HWSPI5beginEla']);
  const tft=device('panel','ili9488',['spi']);
  const oled=device('oled','ssd1306',['i2c']);
  const r=judgeSymbols({mcu:'esp32c3',symbols,circuit:circuit(tft,oled)});
  assert.equal(r.blocker?.code,'SIM_DEVICE_UNSUPPORTED');
  assert.equal(r.blocker.details.driver,'arduino-gfx-hwspi');
  assert.deepEqual(r.unsupported.map(x=>[x.device,x.code]),[['panel','DEVICE_DRIVER_BYPASSED']]);
  const warning=judgeSymbols({mcu:'esp32c3',symbols,circuit:circuit(oled)});
  assert.equal(warning.blocker,null);
  assert.equal(warning.warnings[0]?.driver,'arduino-gfx-hwspi');
  assert.equal(judgeSymbols({mcu:'atmega328p',symbols,circuit:circuit(tft)}).blocker,null);
});

test('Arduino_GFX ESP32SPI (ESP default bus) and SWSPI are ESP SPI bypasses by their exact begin symbols', () => {
  // Real C3 ELF evidence: GFX 1.6.9 Arduino_ESP32SPI / Arduino_SWSPI sketches link these begin() methods.
  const tft = device('panel', 'ili9488', ['spi']);
  for (const [symbol, driver] of [['_ZN16Arduino_ESP32SPI5beginEla', 'arduino-gfx-esp32spi'], ['_ZN13Arduino_SWSPI5beginEla', 'arduino-gfx-swspi']]) {
    for (const mcu of ['esp32c3', 'esp32s3', 'esp32']) {
      const r = judgeSymbols({ mcu, symbols: new Set([symbol]), circuit: circuit(tft) });
      assert.equal(r.blocker?.code, 'SIM_DEVICE_UNSUPPORTED', `${driver} on ${mcu}`);
      assert.equal(r.blocker.details.driver, driver);
      assert.deepEqual(r.unsupported.map((x) => [x.device, x.code]), [['panel', 'DEVICE_DRIVER_BYPASSED']]);
    }
    assert.equal(judgeSymbols({ mcu: 'atmega328p', symbols: new Set([symbol]), circuit: circuit(tft) }).blocker, null);
  }
  // The object file and its constructors are linked even when begin() is not (file initializer of the default bus): not a bypass.
  const linkedOnly = new Set(['Arduino_ESP32SPI.cpp', 'Arduino_SWSPI.cpp', '_ZN16Arduino_ESP32SPIC1Eaaaaahb']);
  assert.equal(judgeSymbols({ mcu: 'esp32c3', symbols: linkedOnly, circuit: circuit(tft) }).blocker, null);
});

test('LovyanGFX Bus_SPI on ESP32 is an SPI bypass by its init symbol', () => {
  // Real C3 ELF evidence (LovyanGFX 1.2.36, lgfx::Bus_SPI + Panel_GC9A01 on XIAO ESP32-C3): the ESP32 Bus_SPI writes SPI_CMD_REG/SPI_W0_REG
  // and GPIO out_w1ts/out_w1tc directly, so a GC9A01 on that bus received zero bytes and the screen stayed black with no finding.
  const panel = device('DISP1', 'gc9a01', ['spi']);
  const imu = device('ACC1', 'lis3dh', ['i2c']);
  const symbols = new Set(['_ZN4lgfx2v17Bus_SPI4initEv', '_ZN4lgfx2v17Bus_SPI10writeBytesEPKhmbb', '_ZNK4lgfx2v112Panel_GC9A0115getInitCommandsEh']);
  for (const mcu of ['esp32c3', 'esp32s3', 'esp32']) {
    const r = judgeSymbols({ mcu, symbols, circuit: circuit(panel, imu) });
    assert.equal(r.blocker?.code, 'SIM_DEVICE_UNSUPPORTED', mcu);
    assert.equal(r.blocker.details.driver, 'lovyangfx-spi');
    assert.deepEqual(r.blocker.details.symbols, ['_ZN4lgfx2v17Bus_SPI4initEv']);
    assert.match(r.blocker.message, /DISP1 \(gc9a01\) would receive no data/);
    assert.deepEqual(r.unsupported.map((x) => [x.device, x.code]), [['DISP1', 'DEVICE_DRIVER_BYPASSED']]);
  }
  const onlyI2c = judgeSymbols({ mcu: 'esp32c3', symbols, circuit: circuit(imu) });
  assert.equal(onlyI2c.blocker, null);
  assert.equal(onlyI2c.warnings[0]?.driver, 'lovyangfx-spi');
  assert.equal(judgeSymbols({ mcu: 'rp2040', symbols, circuit: circuit(panel) }).blocker, null);
});

test('simDriverBypasses publishes the non-stall RULES with the Arduino library each bypass belongs to', () => {
  const table = simDriverBypasses();
  assert.deepEqual(table, driverBypasses());
  assert.ok(!table.some((r) => r.driver === 'wifi' || r.driver === 'ble'), 'stalls are not bypasses');
  const byLibrary = (name) => table.filter((r) => r.library === name).map((r) => r.driver);
  assert.deepEqual(byLibrary('LovyanGFX'), ['lovyangfx-spi']);
  assert.deepEqual(byLibrary('TFT_eSPI'), ['tft-espi']);
  assert.deepEqual(byLibrary('GFX Library for Arduino'), ['arduino-gfx-hwspi', 'arduino-gfx-esp32spi', 'arduino-gfx-swspi']);
  // IDF APIs and chip-dependent backends cannot be pinned on one Arduino library.
  for (const driver of ['spi-device', 'parlio', 'i2c-idf', 'adc-idf']) assert.equal(table.find((r) => r.driver === driver)?.library, null, driver);
  // Each published row is the rule judgeSymbols applies: its victim and driver id match the finding.
  const lgfx = table.find((r) => r.driver === 'lovyangfx-spi');
  assert.deepEqual(lgfx.victim, { needs: 'spi' });
  const r = judgeSymbols({ mcu: lgfx.chips[0], symbols: new Set(['_ZN4lgfx2v17Bus_SPI4initEv']), circuit: circuit(device('DISP1', 'gc9a01', ['spi'])) });
  assert.equal(r.blocker.details.driver, lgfx.driver);
  table[0].chips.push('mutated');
  assert.ok(!simDriverBypasses()[0].chips.includes('mutated'), 'a copy, not the live table');
});

test('Arduino_GFX public HAL transport is not mistaken for the linked HWSPI object file', () => {
  // Real C3 HAL fixture ELF retains the file initializer, but GC removes HWSPI methods.
  const symbols=new Set(['Arduino_HWSPI.cpp','_GLOBAL__sub_I__ZN13Arduino_HWSPIC2EaaaaaP8SPIClassb',
    '_ZN9HalSpiBus5beginEla','_ZN9HalSpiBus12writeCommandEh']);
  const r=judgeSymbols({mcu:'esp32c3',symbols,circuit:circuit(device('panel','ili9488',['spi']))});
  assert.equal(r.blocker,null);
  assert.deepEqual(r.unsupported,[]);
  assert.deepEqual(r.warnings,[]);
});

test('a stall outranks a bypass so the reported cause is deterministic', () => {
  const symbols = new Set(['parlio_tx_unit_transmit', 'nimble_port_init']);
  const { blocker } = judgeSymbols({ mcu: 'esp32c6', symbols, circuit: circuit(device('strip', 'ws2812', ['pulses'])) });
  assert.equal(blocker.code, 'SIM_FIRMWARE_UNSUPPORTED');
});

/* 符号来自真实固件（arduino-esp32 3.3.12，ESP32-S3）：WiFi.begin + configTime 链进 esp_wifi_init 与 sntp_init；只开 WiFi.softAP 的固件多出 WiFiAPClass::softAP；
 * esp_now_init 只在调用了 ESP-NOW 的固件里；WiFiClientSecure 链进 mbedtls_ssl_handshake；不用蓝牙的固件只有 esp_bt_mem_release（核心启动时释放蓝牙内存），不算 BLE */
test('radio uses come from the symbols each API links in', () => {
  const sta = new Set(['esp_wifi_init', 'esp_wifi_connect', 'sntp_init', '_ZN12WiFiSTAClass5beginEPKcS1_lPKhb', 'esp_bt_mem_release']);
  assert.deepEqual(radioReach(sta).map((r) => r.use), ['wifi', 'sntp']);
  const ap = new Set(['esp_wifi_init', '_ZN11WiFiAPClass6softAPEPKcS1_iiib16wifi_auth_mode_t18wifi_cipher_type_t']);
  assert.deepEqual(radioReach(ap), [{ use: 'wifi', symbols: ['esp_wifi_init'] }, { use: 'wifi-softap', symbols: ['_ZN11WiFiAPClass6softAPEPKcS1_iiib16wifi_auth_mode_t18wifi_cipher_type_t'] }]);
  assert.deepEqual(radioReach(new Set(['esp_wifi_init', 'esp_now_init', 'nimble_port_init', 'mbedtls_ssl_handshake'])).map((r) => r.use), ['wifi', 'esp-now', 'ble', 'tls']);
  assert.deepEqual(radioReach(new Set(['setup', 'loop'])), []);
});

/* 两套 BLE 主机栈的真实符号：S3/C3 的 NimBLE（arduino-esp32 3.3.12）与经典 ESP32 的 Bluedroid（同版本、接电路的仿真变体：控制器被替身接管，
 * ELF 里只有 __wrap_esp_bt_controller_init，没有 esp_bt_controller_init）；Bluedroid 的 LE 以 GAP/GATT 注册为证据（esp_bluedroid_init 经典蓝牙同样经过）；
 * 没有主机栈、只初始化控制器是 bt-hci；不用蓝牙的固件只有核心启动时的 esp_bt_mem_release */
test('BLE is detected for both host stacks, including when the shim has taken over the controller', () => {
  const nimble = new Set(['nimble_port_init', '__wrap_esp_bt_controller_init', '_ZN9BLEDevice4initE6String']);
  assert.deepEqual(radioReach(nimble), [{ use: 'ble', symbols: ['nimble_port_init'] }]);
  const bluedroid = new Set(['esp_bluedroid_init', 'esp_bluedroid_init_with_cfg', 'esp_bluedroid_enable', '__wrap_esp_bt_controller_init', 'esp_ble_gap_register_callback', 'esp_ble_gatts_register_callback', '_ZN9BLEDevice4initE6String']);
  assert.deepEqual(radioReach(bluedroid), [{ use: 'ble', symbols: ['esp_ble_gap_register_callback', 'esp_ble_gatts_register_callback'] }]);
  assert.deepEqual(radioReach(new Set(['esp_bt_controller_init'])), [{ use: 'bt-hci', symbols: ['esp_bt_controller_init'] }], 'device build: the real controller init, no host stack');
  assert.deepEqual(radioReach(new Set(['esp_bt_mem_release', 'esp_bt_controller_rom_mem_release'])), []);
});

test('needsAppElf skips non-radio ELFs (including stock esp_bt_mem_release) and detects Wi-Fi / BLE / BT / ESP-NOW / 802.15.4 conservatively', async (t) => {
  assert.equal(elfNeedsAppElf(new Set(['setup', 'loop', 'esp_bt_mem_release', 'esp_bt_controller_rom_mem_release'])), false);
  for (const sym of [
    'esp_wifi_init', '__wrap_esp_wifi_set_config', '_ZN11WiFiAPClass6softAPEPKc',
    'esp_now_init', 'nimble_port_init', 'esp_ble_gap_register_callback', 'esp_spp_enhanced_init',
    '__wrap_esp_bt_controller_init', 'esp_ieee802154_enable', 'esp_openthread_init', 'esp_zb_init',
  ]) {
    assert.equal(elfNeedsAppElf(new Set(['setup', sym])), true, sym);
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-app-elf-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const blink = path.join(dir, 'blink.elf');
  await fs.writeFile(blink, fakeElf([['setup', true], ['loop', true], ['esp_bt_mem_release', true], ['esp_wifi_init', false]]));
  assert.equal(await needsAppElf(blink), false);
  const wifi = path.join(dir, 'wifi.elf');
  await fs.writeFile(wifi, fakeElf([['setup', true], ['esp_wifi_init', true]]));
  assert.equal(await needsAppElf(wifi), true);
  const thread = path.join(dir, 'thread.elf');
  await fs.writeFile(thread, fakeElf([['setup', true], ['esp_openthread_start', true]]));
  assert.equal(await needsAppElf(thread), true);
  assert.equal(await needsAppElf(path.join(dir, 'missing.elf')), true, 'unreadable ELF conservatively loads app ELF');
  const bad = path.join(dir, 'corrupt.elf');
  await fs.writeFile(bad, Buffer.from('not-an-elf'));
  assert.equal(await needsAppElf(bad), true, 'corrupt ELF conservatively loads app ELF');
  assert.equal(await needsAppElf(null), false);
});
