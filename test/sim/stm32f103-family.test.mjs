/**
 * [INPUT]: 依赖 src/index 的 build/simulate/createContext，src/sim/engines/renode/stm32 的 STM32_SERIES，STMicroelectronics:stm32 3.1.0 与 Renode 1.17.0。
 * [OUTPUT]: STM32F103 全系真机固件编译与 Renode 仿真回归：
 *           1) C8T6 Blue Pill：PC13 LED / PB0 按键 / PA0 PWM / PA1 ADC / PB6-7 I2C / PA5-7 SPI1 双向 W25Q16 MISO 读写 / PA2-3 UART2；
 *           2) C6T6 (32K/10K 低密)：PC13 LED / PA1 ADC / USART1；
 *           3) RCT6 (256K/48K 高密)：PC7/PA8 LED + PC6 按键 + UART4 (PC10/PC11) 双向收发 + SPI2 (PB13-15) W25Q16 双向 MISO；
 *           4) VET6 (512K/64K 100 脚)：PE3/PE4 按键 → PE5/PE6 LED + UART5 (PC12/PD2) 双向收发；
 *           5) ZET6 (512K/64K 144 脚)：PF6 按键 / PF9-10 / PG15 LED + SPI3 (PB3-5, 0x40003C00) 与 SPI1 (PA5-7) 双总线并发双向 W25Qxx MISO；
 *           6) Windows 含空格/括号/中文路径（Program Files (x86) 测试）下 build ELF + Renode 桥接正常启动与仿真。
 * [POS]: test/sim 的 STM32F103 全家族回归套件；设置 ITERB_E2E=1 运行，默认 npm test 跳过。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { build, createContext, simulate } from '../../src/index.mjs';
import { runStm32 } from '../../src/sim/engines/renode/session.mjs';
import { STM32_SERIES } from '../../src/sim/engines/renode/stm32.mjs';

const enabled = process.env.ITERB_E2E === '1';

async function tempSketch(t, name, code) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `iterb-f103-${name}-`));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, `${name}.ino`), code);
  return dir;
}

const W25Q_HELPERS = `
static void w25qReadJedec(SPIClass &bus, uint32_t cs, uint8_t out[3]) {
  bus.beginTransaction(SPISettings(4000000, MSBFIRST, SPI_MODE0));
  digitalWrite(cs, LOW);
  bus.transfer(0x9F);
  out[0] = bus.transfer(0x00);
  out[1] = bus.transfer(0x00);
  out[2] = bus.transfer(0x00);
  digitalWrite(cs, HIGH);
  bus.endTransaction();
}

static void w25qReadBytes(SPIClass &bus, uint32_t cs, uint32_t addr, uint8_t *buf, size_t len) {
  bus.beginTransaction(SPISettings(4000000, MSBFIRST, SPI_MODE0));
  digitalWrite(cs, LOW);
  bus.transfer(0x03);
  bus.transfer((addr >> 16) & 0xFF);
  bus.transfer((addr >> 8) & 0xFF);
  bus.transfer(addr & 0xFF);
  for (size_t i = 0; i < len; i++) buf[i] = bus.transfer(0x00);
  digitalWrite(cs, HIGH);
  bus.endTransaction();
}

static void w25qProgramBytes(SPIClass &bus, uint32_t cs, uint32_t addr, const uint8_t *buf, size_t len) {
  bus.beginTransaction(SPISettings(4000000, MSBFIRST, SPI_MODE0));
  digitalWrite(cs, LOW);
  bus.transfer(0x06); // WREN
  digitalWrite(cs, HIGH);
  digitalWrite(cs, LOW);
  bus.transfer(0x02); // Page Program
  bus.transfer((addr >> 16) & 0xFF);
  bus.transfer((addr >> 8) & 0xFF);
  bus.transfer(addr & 0xFF);
  for (size_t i = 0; i < len; i++) bus.transfer(buf[i]);
  digitalWrite(cs, HIGH);
  for (int tries = 0; tries < 50; tries++) {
    digitalWrite(cs, LOW);
    bus.transfer(0x05); // RDSR
    uint8_t sr = bus.transfer(0x00);
    digitalWrite(cs, HIGH);
    if ((sr & 0x01) == 0) break;
    delay(1);
  }
  bus.endTransaction();
}
`;

test('STM32F103C8T6 Blue Pill: PC13 LED, GPIO, PWM, ADC, I2C, duplex SPI1 W25Q16 MISO, and UART2', { skip: !enabled }, async (t) => {
  const sketch = await tempSketch(t, 'f103_c8_full', `
#include <Wire.h>
#include <SPI.h>

Uart Link2(PA3, PA2);
${W25Q_HELPERS}

void setup() {
  Serial.begin(115200);
  Link2.begin(115200);
  pinMode(PC13, OUTPUT);
  pinMode(PB0, INPUT_PULLUP);
  pinMode(PA4, OUTPUT);
  digitalWrite(PA4, HIGH);
  analogWrite(PA0, 64);

  Wire.begin();
  Wire.beginTransmission(0x68);
  Wire.write(0x75);
  uint8_t ack = Wire.endTransmission(false);
  Wire.requestFrom(0x68, 1);
  uint8_t who = Wire.read();

  SPI.begin();
  uint8_t jedec[3] = {0, 0, 0};
  w25qReadJedec(SPI, PA4, jedec);
  uint8_t pre[2] = {0, 0};
  w25qReadBytes(SPI, PA4, 0x000010, pre, 2);
  const uint8_t payload[2] = {0xCA, 0xFE};
  w25qProgramBytes(SPI, PA4, 0x000100, payload, 2);
  uint8_t post[2] = {0, 0};
  w25qReadBytes(SPI, PA4, 0x000100, post, 2);

  Serial.print("i2c="); Serial.print(ack); Serial.print(":"); Serial.println(who, HEX);
  Serial.print("jedec="); Serial.print(jedec[0], HEX); Serial.print(","); Serial.print(jedec[1], HEX); Serial.print(","); Serial.println(jedec[2], HEX);
  Serial.print("pre="); Serial.print(pre[0], HEX); Serial.print(","); Serial.println(pre[1], HEX);
  Serial.print("post="); Serial.print(post[0], HEX); Serial.print(","); Serial.println(post[1], HEX);
  Link2.println("PING_U2");
}

void loop() {
  static uint32_t lastAdc = 0;
  static String line;
  digitalWrite(PC13, digitalRead(PB0) == LOW ? HIGH : LOW);
  while (Link2.available()) {
    char c = (char)Link2.read();
    if (c == '\\n') { Serial.print("u2rx="); Serial.println(line); line = ""; }
    else if (c != '\\r') line += c;
  }
  if (millis() - lastAdc >= 200) {
    lastAdc = millis();
    Serial.print("adc="); Serial.println(analogRead(PA1));
  }
}
`);
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, {
    sketch,
    fqbn: 'STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C8',
    duration: '800ms',
    circuit: {
      devices: [
        { id: 'btn', type: 'button', pins: { pin: 'PB0' } },
        { id: 'led', type: 'led', pins: { pin: 'PC13' } },
        { id: 'pwm', type: 'led', pins: { pin: 'PA0' } },
        { id: 'pot', type: 'analog', pins: { pin: 'PA1' }, volts: 1.65 },
        { id: 'imu', type: 'i2c-regs', pins: { sda: 'PB7', scl: 'PB6' }, address: '0x68', registers: { '0x75': '0x71' } },
        { id: 'flash', type: 'w25qxx', model: 'w25q16', pins: { mosi: 'PA7', miso: 'PA6', sck: 'PA5', cs: 'PA4' }, data: { '0x000010': '0xA5', '0x000011': '0x5A' } },
        { id: 'peer2', type: 'uart-peer', pins: { tx: 'PA2', rx: 'PA3' }, baud: 115200 },
      ],
      stimuli: [
        { at: '200ms', device: 'peer2', action: 'send', text: 'PONG_U2\n' },
        { at: '300ms', device: 'btn', action: 'hold', ms: 120 },
        { at: '500ms', device: 'pot', action: 'set', volts: 3.3 },
      ],
      expect: [
        { at: '200ms', device: 'led', path: 'on', equals: false },
        { at: '360ms', device: 'led', path: 'on', equals: true },
        { at: '480ms', device: 'led', path: 'on', equals: false },
        { device: 'pwm', path: 'dutyPct', near: [25, 1] },
      ],
    },
  });
  assert.match(r.serial, /i2c=0:71/, r.serial);
  assert.match(r.serial, /jedec=EF,40,15/, `bidirectional SPI1 MISO must return W25Q16 JEDEC ID: ${r.serial}`);
  assert.match(r.serial, /pre=A5,5A/, r.serial);
  assert.match(r.serial, /post=CA,FE/, r.serial);
  assert.match(r.serial, /u2rx=PONG_U2/, r.serial);
  assert.deepEqual(r.devices.peer2.state.lines, ['PING_U2']);
  assert.ok(r.devices.flash.state.reads >= 2 && r.devices.flash.state.writes >= 1, JSON.stringify(r.devices.flash.state));
  const adc = [...r.serial.matchAll(/adc=(\d+)/g)].map((m) => Number(m[1]));
  assert.ok(adc.length >= 2 && Math.abs(adc[0] - 512) <= 3 && adc.at(-1) >= 1020, `adc=${adc}`);
  assert.ok(r.clocks.coreHz > 60_000_000, `coreHz=${r.clocks.coreHz}`);
});

test('STM32F103C6T6 (32K/10K low-density): compiles, boots on Renode, drives PC13 LED and reads PA1 ADC', { skip: !enabled }, async (t) => {
  const sketch = await tempSketch(t, 'f103_c6', `
void setup() {
  Serial.begin(115200);
  pinMode(PC13, OUTPUT);
  digitalWrite(PC13, HIGH);
  Serial.print("c6_adc=");
  Serial.println(analogRead(PA1));
}
void loop() { delay(50); }
`);
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, {
    sketch,
    fqbn: 'STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C6',
    duration: '200ms',
    circuit: {
      devices: [
        { id: 'led', type: 'led', pins: { pin: 'PC13' } },
        { id: 'pot', type: 'analog', pins: { pin: 'PA1' }, volts: 2.0 },
      ],
      expect: [{ at: '150ms', device: 'led', path: 'on', equals: true }],
    },
  });
  const m = /c6_adc=(\d+)/.exec(r.serial);
  assert.ok(m && Math.abs(Number(m[1]) - Math.round((2.0 / 3.3) * 1023)) <= 3, r.serial);
  assert.ok(r.clocks.coreHz > 60_000_000, `coreHz=${r.clocks.coreHz}`);
});

test('STM32F103RCT6 (256K/48K): PC7/PA8 LEDs, PC6 button, UART4 (PC10/PC11) duplex, and SPI2 (PB13-15) W25Q16 MISO', { skip: !enabled }, async (t) => {
  const sketch = await tempSketch(t, 'f103_rc', `
#include <SPI.h>

Uart Link4(PC11, PC10);
SPIClass Spi2(PB15, PB14, PB13);
${W25Q_HELPERS}

void setup() {
  Serial.begin(115200);
  Link4.begin(115200);
  pinMode(PC7, OUTPUT);
  pinMode(PA8, OUTPUT);
  pinMode(PC6, INPUT_PULLUP);
  pinMode(PB12, OUTPUT);
  digitalWrite(PB12, HIGH);
  digitalWrite(PA8, HIGH);

  Spi2.begin();
  uint8_t jedec[3] = {0, 0, 0};
  w25qReadJedec(Spi2, PB12, jedec);
  Serial.print("rc_spi2="); Serial.print(jedec[0], HEX); Serial.print(","); Serial.print(jedec[1], HEX); Serial.print(","); Serial.println(jedec[2], HEX);
  Link4.println("HI_UART4");
}

void loop() {
  static String line;
  digitalWrite(PC7, digitalRead(PC6) == LOW ? HIGH : LOW);
  while (Link4.available()) {
    char c = (char)Link4.read();
    if (c == '\\n') { Serial.print("u4rx="); Serial.println(line); line = ""; }
    else if (c != '\\r') line += c;
  }
}
`);
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, {
    sketch,
    fqbn: 'STMicroelectronics:stm32:GenF1:pnum=GENERIC_F103RCTX',
    duration: '500ms',
    circuit: {
      devices: [
        { id: 'key', type: 'button', pins: { pin: 'PC6' } },
        { id: 'ledC7', type: 'led', pins: { pin: 'PC7' } },
        { id: 'ledA8', type: 'led', pins: { pin: 'PA8' } },
        { id: 'peer4', type: 'uart-peer', pins: { tx: 'PC10', rx: 'PC11' }, baud: 115200 },
        { id: 'flash2', type: 'w25qxx', model: 'w25q16', pins: { mosi: 'PB15', miso: 'PB14', sck: 'PB13', cs: 'PB12' } },
      ],
      stimuli: [
        { at: '150ms', device: 'peer4', action: 'send', text: 'ACK_UART4\n' },
        { at: '200ms', device: 'key', action: 'hold', ms: 100 },
      ],
      expect: [
        { at: '150ms', device: 'ledA8', path: 'on', equals: true },
        { at: '150ms', device: 'ledC7', path: 'on', equals: false },
        { at: '250ms', device: 'ledC7', path: 'on', equals: true },
        { at: '350ms', device: 'ledC7', path: 'on', equals: false },
      ],
    },
  });
  assert.match(r.serial, /rc_spi2=EF,40,15/, r.serial);
  assert.match(r.serial, /u4rx=ACK_UART4/, r.serial);
  assert.deepEqual(r.devices.peer4.state.lines, ['HI_UART4']);
});

test('STM32F103VET6 (512K/64K 100-pin): PE port inputs/outputs and UART5 (PC12/PD2) duplex', { skip: !enabled }, async (t) => {
  const sketch = await tempSketch(t, 'f103_ve', `
Uart Link5(PD2, PC12);

void setup() {
  Serial.begin(115200);
  Link5.begin(115200);
  pinMode(PE3, INPUT_PULLUP);
  pinMode(PE4, INPUT_PULLUP);
  pinMode(PE5, OUTPUT);
  pinMode(PE6, OUTPUT);
  digitalWrite(PE6, HIGH);
  Link5.println("HI_UART5");
}

void loop() {
  static String line;
  digitalWrite(PE5, digitalRead(PE3) == LOW ? HIGH : LOW);
  while (Link5.available()) {
    char c = (char)Link5.read();
    if (c == '\\n') { Serial.print("u5rx="); Serial.println(line); line = ""; }
    else if (c != '\\r') line += c;
  }
}
`);
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, {
    sketch,
    fqbn: 'STMicroelectronics:stm32:GenF1:pnum=GENERIC_F103VETX',
    duration: '400ms',
    circuit: {
      devices: [
        { id: 'k1', type: 'button', pins: { pin: 'PE3' } },
        { id: 'ledE5', type: 'led', pins: { pin: 'PE5' } },
        { id: 'ledE6', type: 'led', pins: { pin: 'PE6' } },
        { id: 'peer5', type: 'uart-peer', pins: { tx: 'PC12', rx: 'PD2' }, baud: 115200 },
      ],
      stimuli: [
        { at: '120ms', device: 'peer5', action: 'send', text: 'ACK_UART5\n' },
        { at: '160ms', device: 'k1', action: 'hold', ms: 100 },
      ],
      expect: [
        { at: '120ms', device: 'ledE6', path: 'on', equals: true },
        { at: '120ms', device: 'ledE5', path: 'on', equals: false },
        { at: '210ms', device: 'ledE5', path: 'on', equals: true },
        { at: '310ms', device: 'ledE5', path: 'on', equals: false },
      ],
    },
  });
  assert.match(r.serial, /u5rx=ACK_UART5/, r.serial);
  assert.deepEqual(r.devices.peer5.state.lines, ['HI_UART5']);
});

test('STM32F103ZET6 (512K/64K 144-pin): PF/PG ports plus concurrent hardware SPI3 (PB3-5) and SPI1 (PA5-7) duplex MISO', { skip: !enabled }, async (t) => {
  const sketch = await tempSketch(t, 'f103_ze', `
#include <SPI.h>

SPIClass Spi3;
${W25Q_HELPERS}

void setup() {
  Serial.begin(115200);
  pinMode(PF6, INPUT_PULLUP);
  pinMode(PF9, OUTPUT);
  pinMode(PG15, OUTPUT);
  digitalWrite(PF9, HIGH);

  pinMode(PA4, OUTPUT);
  digitalWrite(PA4, HIGH);
  pinMode(PA15, OUTPUT);
  digitalWrite(PA15, HIGH);

  SPI.begin();
  Spi3.setMOSI(PB_5_ALT1);
  Spi3.setMISO(PB_4_ALT1);
  Spi3.setSCLK(PB_3_ALT1);
  Spi3.begin();

  uint8_t j1[3] = {0, 0, 0};
  uint8_t j3[3] = {0, 0, 0};
  uint8_t d3[2] = {0, 0};
  w25qReadJedec(SPI, PA4, j1);
  w25qReadJedec(Spi3, PA15, j3);
  w25qReadBytes(Spi3, PA15, 0x000000, d3, 2);

  Serial.print("spi3_en="); Serial.println((SPI3->CR1 & SPI_CR1_MSTR) ? 1 : 0);
  Serial.print("j1="); Serial.print(j1[0], HEX); Serial.print(","); Serial.print(j1[1], HEX); Serial.print(","); Serial.println(j1[2], HEX);
  Serial.print("j3="); Serial.print(j3[0], HEX); Serial.print(","); Serial.print(j3[1], HEX); Serial.print(","); Serial.println(j3[2], HEX);
  Serial.print("d3="); Serial.print(d3[0], HEX); Serial.print(","); Serial.println(d3[1], HEX);
}

void loop() {
  digitalWrite(PG15, digitalRead(PF6) == LOW ? HIGH : LOW);
}
`);
  const ctx = await createContext({ quiet: true });
  const r = await simulate(ctx, {
    sketch,
    fqbn: 'STMicroelectronics:stm32:GenF1:pnum=GENERIC_F103ZETX',
    duration: '400ms',
    circuit: {
      devices: [
        { id: 'keyF6', type: 'button', pins: { pin: 'PF6' } },
        { id: 'ledF9', type: 'led', pins: { pin: 'PF9' } },
        { id: 'ledG15', type: 'led', pins: { pin: 'PG15' } },
        { id: 'flash1', type: 'w25qxx', model: 'w25q64', pins: { mosi: 'PA7', miso: 'PA6', sck: 'PA5', cs: 'PA4' } },
        { id: 'flash3', type: 'w25qxx', model: 'w25q32', pins: { mosi: 'PB5', miso: 'PB4', sck: 'PB3', cs: 'PA15' }, data: { '0x000000': '0x42', '0x000001': '0x99' } },
      ],
      stimuli: [{ at: '150ms', device: 'keyF6', action: 'hold', ms: 100 }],
      expect: [
        { at: '100ms', device: 'ledF9', path: 'on', equals: true },
        { at: '100ms', device: 'ledG15', path: 'on', equals: false },
        { at: '200ms', device: 'ledG15', path: 'on', equals: true },
        { at: '300ms', device: 'ledG15', path: 'on', equals: false },
      ],
    },
  });
  assert.match(r.serial, /spi3_en=1/, `SPI3 peripheral at 0x40003C00 must be enabled: ${r.serial}`);
  assert.match(r.serial, /j1=EF,40,17/, `SPI1 W25Q64 JEDEC ID: ${r.serial}`);
  assert.match(r.serial, /j3=EF,40,16/, `SPI3 W25Q32 JEDEC ID: ${r.serial}`);
  assert.match(r.serial, /d3=42,99/, `SPI3 W25Q32 data readback: ${r.serial}`);
});

test('Windows paths with spaces, parentheses and non-ASCII characters launch Renode and run STM32F103 cleanly', { skip: !enabled }, async (t) => {
  const sketch = await tempSketch(t, 'f103_space', `
void setup() {
  Serial.begin(115200);
  pinMode(PC13, OUTPUT);
  digitalWrite(PC13, HIGH);
  Serial.println("SPACE_PATH_OK");
}
void loop() { delay(50); }
`);
  const ctx = await createContext({ quiet: true });
  const built = await build(ctx, { sketch, fqbn: 'STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C8' });
  const elfArt = built.artifacts.find((a) => a.name.endsWith('.elf'));
  assert.ok(elfArt, 'built ELF artifact');

  const spaceBase = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-space-'));
  t.after(() => fs.rm(spaceBase, { recursive: true, force: true }));
  const elfDir = path.join(spaceBase, 'Program Files (x86) 测试');
  const tmpDir = path.join(spaceBase, 'temp dir (x86) 路径');
  await fs.mkdir(elfDir, { recursive: true });
  await fs.mkdir(tmpDir, { recursive: true });
  const spaceElf = path.join(elfDir, 'blue pill firmware.elf');
  await fs.copyFile(elfArt.path, spaceElf);

  /* 同时把进程 TMP/TEMP 切到含空格/括号/中文的目录，验证 work、bridge.cs、run.resc、ELF 全链路 @path 转义 */
  const prevTemp = process.env.TEMP;
  const prevTmp = process.env.TMP;
  const prevTmpdir = process.env.TMPDIR;
  process.env.TEMP = tmpDir;
  process.env.TMP = tmpDir;
  process.env.TMPDIR = tmpDir;
  try {
    const r = await runStm32({ ctx, series: STM32_SERIES.f1, elf: spaceElf, durationMs: 200 });
    assert.match(r.serial, /SPACE_PATH_OK/, r.serial);
    assert.ok(r.clocks.coreHz > 60_000_000, `coreHz=${r.clocks.coreHz}`);
  } finally {
    if (prevTemp === undefined) delete process.env.TEMP; else process.env.TEMP = prevTemp;
    if (prevTmp === undefined) delete process.env.TMP; else process.env.TMP = prevTmp;
    if (prevTmpdir === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prevTmpdir;
  }
});
