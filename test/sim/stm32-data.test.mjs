/**
 * [INPUT]: 依赖 src/sim/engines/renode/stm32 的系列数据与平台生成、renode/session 的 i2cSession/spiSession 与 createPort、renode 的 renodePath/renodePackageFor，src/sim/world 的 loadCircuit/createWorld，src/arduino/variant-pins 的 STM32duino 解析。
 * [OUTPUT]: STM32 纯数据层的离线回归：时钟换算、寄存器解码、平台描述改写（含 I2C 控制器换成 IterbStm32I2c、F103 SPI3）、主机侧 I2C 逐字节应答与双向 SPI MISO 传输、引脚名表、F103 全系端口（A-G）与总线（usart4/5, spi3）映射、Windows 路径转义与 win32-arm64 映射、非法引脚在装配电路时 SIM_PIN_UNKNOWN，不需要 Renode。
 * [POS]: test/sim 的离线单测，npm test 就跑；真实固件的证据在 stm32.test.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { parseStm32Pins } from '../../src/arduino/variant-pins.mjs';
import { STM32_SERIES, busIndex, clocksFromRegisters, renderPlatform, seriesOf } from '../../src/sim/engines/renode/stm32.mjs';

const CLOCKS = { coreHz: 168_000_000, apb1Timer: 84_000_000, apb2Timer: 168_000_000 };
const freshPins = () => Array.from({ length: 16 }, () => ({ drives: false, pull: null, level: 0 }));

test('chip names resolve to a series, unknown ones to null', () => {
  assert.equal(seriesOf('STM32F407V(E-G)Tx'), STM32_SERIES.f4);
  assert.equal(seriesOf('stm32f411'), STM32_SERIES.f4);
  assert.equal(seriesOf('STM32F103C8'), STM32_SERIES.f1);
  assert.equal(seriesOf('STM32H743'), null);
  assert.equal(seriesOf(null), null);
});

test('timer clocks follow the APB prescalers: F4 at 168 MHz, F1 at 72 MHz', () => {
  /* F4：PPRE1=/4（101），PPRE2=/2（100） */
  assert.deepEqual(clocksFromRegisters(STM32_SERIES.f4, 168_000_000, (0b101 << 10) | (0b100 << 13)), CLOCKS);
  /* F1：PPRE1=/2（100），PPRE2=/1 */
  assert.deepEqual(clocksFromRegisters(STM32_SERIES.f1, 72_000_000, 0b100 << 8), { coreHz: 72_000_000, apb1Timer: 72_000_000, apb2Timer: 72_000_000 });
});

test('the platform uses the firmware clocks and never downloads anything at boot', () => {
  const stock = ['nvic: IRQControllers.NVIC @ sysbus 0xE000E000', '    systickFrequency: 72000000', '',
    'timer1: Timers.STM32_Timer @ sysbus 0x40010000', '    frequency: 10000000', '',
    'timer2: Timers.STM32_Timer @ sysbus 0x40000000', '    frequency: 10000000', '',
    'sysbus:', '    init:', '        ApplySVD @https://example.invalid/chip.svd.gz', '        Tag <0x40021000, 0x40021003> "RCC_CR" 0x0A020083', ''].join('\n');
  const f4 = renderPlatform(stock, STM32_SERIES.f4, CLOCKS);
  assert.match(f4, /systickFrequency: 168000000/);
  assert.match(f4, /timer1:[^\n]*\n\s+frequency: 168000000/);
  assert.match(f4, /timer2:[^\n]*\n\s+frequency: 84000000/);
  assert.doesNotMatch(f4, /ApplySVD/);
  assert.match(f4, /"RCC_CR"/);
  const f1 = renderPlatform(stock, STM32_SERIES.f1, CLOCKS);
  assert.doesNotMatch(f1, /ApplySVD|"RCC_CR"|^sysbus:/m);
  assert.match(f1, /rcc: Miscellaneous\.IterbF1Rcc/);
  assert.match(f1, /spi3: SPI\.STM32SPI @ sysbus 0x40003C00\n\s+series: STM32Series\.F4\n\s+IRQ -> nvic@51/);
});

test('F4 GPIO: MODER says who drives, PUPDR says the pull', () => {
  const pins = freshPins(); const { decode } = STM32_SERIES.f4.gpio;
  decode(pins, 0x00, (0b01 << 26) | (0b10 << 0));
  assert.equal(pins[13].drives, true, 'output');
  assert.equal(pins[0].drives, true, 'alternate function');
  assert.equal(pins[1].drives, false, 'input');
  decode(pins, 0x0c, (0b01 << 2) | (0b10 << 4));
  assert.equal(pins[1].pull, 1);
  assert.equal(pins[2].pull, 0);
  assert.equal(pins[3].pull, null);
});

test('F1 GPIO: CNF=2 input pulls towards ODR, whichever order the firmware writes them', () => {
  const pins = freshPins(); const { decode, filters } = STM32_SERIES.f1.gpio;
  /* HAL：先 BSRR 再 CRL，配置写入带着 ODR 的当前值 */
  decode(pins, 0x00, 0x8 << 0, 1 << 0);
  assert.equal(pins[0].pull, 1);
  /* 寄存器写法：先 CRL 后 ODR */
  decode(pins, 0x04, 0x8 << 0, 0);
  assert.equal(pins[8].pull, 0);
  decode(pins, 0x10, 1 << 8);
  assert.equal(pins[8].pull, 1);
  decode(pins, 0x14, 1 << 8);
  assert.equal(pins[8].pull, 0);
  /* CNF=1 是浮空输入，MODE≠0 是输出 */
  decode(pins, 0x00, (0x4 << 4) | (0x2 << 8), 0xffff);
  assert.equal(pins[1].pull, null);
  assert.equal(pins[2].drives, true);
  assert.equal(pins[2].pull, null);
});

test('F1 GPIO: only writes touching pulled inputs reach the host', () => {
  const pins = freshPins(); const { decode, filters } = STM32_SERIES.f1.gpio;
  assert.deepEqual(filters(pins), [[0x0c, 0], [0x10, 0], [0x14, 0]]);
  decode(pins, 0x00, 0x8 << 12, 0);
  assert.deepEqual(filters(pins), [[0x0c, 0xffffffff], [0x10, (1 << 3) | (1 << 19)], [0x14, 1 << 3]]);
});

test('peripheral instance comes from the pin pair, on either series', () => {
  assert.equal(busIndex(STM32_SERIES.f4.buses.i2c, 'PB7', 'sda', 'PB6', 'scl'), 0);
  assert.equal(busIndex(STM32_SERIES.f1.buses.i2c, 'PB11', 'sda', 'PB10', 'scl'), 1);
  assert.equal(busIndex(STM32_SERIES.f1.buses.spi, 'PA7', 'mosi', 'PA5', 'sck'), 0);
  assert.equal(busIndex(STM32_SERIES.f1.buses.spi, 'PB15', 'mosi', 'PB13', 'sck'), 1);
  assert.equal(busIndex(STM32_SERIES.f1.buses.spi, 'PB5', 'mosi', 'PB3', 'sck'), 2, 'PB3/PB5 prefers SPI3 primary');
  assert.equal(busIndex(STM32_SERIES.f1.buses.uart, 'PB10', 'tx', 'PB11', 'rx'), 2, 'USART3 primary');
  assert.equal(busIndex(STM32_SERIES.f1.buses.uart, 'PC10', 'tx', 'PC11', 'rx'), 3, 'PC10/PC11 prefers UART4 primary');
  assert.equal(busIndex(STM32_SERIES.f1.buses.uart, 'PC12', 'tx', 'PD2', 'rx'), 4, 'UART5');
  assert.equal(busIndex(STM32_SERIES.f1.buses.uart, 'PA0', 'tx', 'PA1', 'rx'), -1);
});

test('STM32duino variant headers give the board pin names', () => {
  const pins = parseStm32Pins(`
#define PA3   PIN_A13
#define PA2   PIN_A14
#define PA10  2
#define PB3   3   // comment
#define PA5   PIN_A5
#define PA0_ALT1 (PA0 | ALT1)
#define LED_GREEN   PA5
#ifndef LED_BUILTIN
  #define LED_BUILTIN LED_GREEN
#endif
#define PIN_WIRE_SDA  PB3
#define PIN_SPI_SCK   2
`);
  assert.equal(pins.get('D0'), 'PA3');
  assert.equal(pins.get('A13'), 'PA3');
  assert.equal(pins.get('D1'), 'PA2');
  assert.equal(pins.get('D2'), 'PA10');
  assert.equal(pins.get('D3'), 'PB3');
  assert.equal(pins.get('D4'), 'PA5');
  assert.equal(pins.get('A5'), 'PA5');
  assert.equal(pins.get('LED_BUILTIN'), 'PA5');
  assert.equal(pins.get('SDA'), 'PB3');
  assert.equal(pins.get('SCK'), 'PA10');
  assert.equal(pins.has('D5'), false);
});

/* I2C 控制器换成桥里的 IterbStm32I2c，中断与 DMA 接线原样保留；主机侧按地址头 / 写字节逐个回设备模型的应答 */
test('I2C controllers become IterbStm32I2c with their interrupt and DMA lines kept', () => {
  const stock = ['i2c1: I2C.STM32F1_I2C @ sysbus 0x40005400', '    EventInterrupt -> nvic@31', '    ErrorInterrupt -> nvic@32', '    TxDMARequest -> dma1@6', ''].join('\n');
  const out = renderPlatform(stock, STM32_SERIES.f1, CLOCKS);
  assert.match(out, /i2c1: Miscellaneous\.IterbStm32I2c @ sysbus 0x40005400\n {4}EventInterrupt -> nvic@31\n {4}ErrorInterrupt -> nvic@32\n {4}TxDMARequest -> dma1@6/);
  assert.doesNotMatch(out, /STM32F1_I2C/);
});

test('the host answers the address header and each written byte with the device model ACK', async () => {
  const { i2cSession } = await import('../../src/sim/engines/renode/session.mjs');
  const calls = [];
  const bus = {
    start: () => calls.push('start'), stop: () => calls.push('stop'),
    connect: (address, write) => { calls.push(`connect ${address} ${write}`); return address === 0x62; },
    write: (byte) => { calls.push(`write ${byte}`); return byte !== 0x1d; },
    read: () => 0x80,
  };
  const i2c = i2cSession({ i2c: [bus] });
  assert.equal(i2c(0, 0x63, 'A', 'W'), '0');
  assert.equal(i2c(0, 0x63, 'F', '-'), null);
  assert.equal(i2c(0, 0x62, 'A', 'W'), '1');
  assert.equal(i2c(0, 0x62, 'W', '24'), '1');
  assert.equal(i2c(0, 0x62, 'W', '1d'), '0', 'the device NACKs the second command byte');
  assert.equal(i2c(0, 0x62, 'F', '-'), null);
  assert.equal(i2c(0, 0x62, 'A', 'R'), '1');
  assert.equal(i2c(0, 0x62, 'R', '2'), '8080');
  assert.deepEqual(calls, ['start', 'connect 99 true', 'stop', 'start', 'connect 98 true', 'write 36', 'write 29', 'stop', 'start', 'connect 98 false']);
});

/* 芯片没有的引脚在固件运行前失败（stm32.test.mjs 原先要先编译、启动 Renode 读时钟才报出来）：引脚存在性只取决于系列表的端口，
 * 会话的端口（createPort）在世界装配时解析引脚名，F103 覆盖 144 脚 ZET6（A..G 口，没有 PH/PZ），F4 有 A..I 口 */
test('a pin the chip does not have fails up front with SIM_PIN_UNKNOWN; the ports come from the series table', async () => {
  const { createPort } = await import('../../src/sim/engines/renode/session.mjs');
  const { loadCircuit } = await import('../../src/sim/world/circuit.mjs');
  const { createWorld } = await import('../../src/sim/world/world.mjs');
  const port = (series) => createPort({ series, state: {}, adc: null, aliases: new Map() });
  const led = (pin) => loadCircuit({ devices: [{ id: 'led', type: 'led', pins: { pin } }] });
  const unknown = (pin) => (e) => e.code === 'SIM_PIN_UNKNOWN' && e.message.includes(pin);
  const circuit = await led('PZ3');
  assert.throws(() => createWorld({ circuit, port: port(STM32_SERIES.f1) }), unknown('PZ3'));
  for (const pin of ['PZ3', 'PH3', 'PA16']) assert.throws(() => port(STM32_SERIES.f1).pinName(pin), unknown(pin));
  for (const pin of ['PC13', 'PE5', 'PF3', 'PG15']) assert.equal(port(STM32_SERIES.f1).pinName(pin), pin);
  assert.equal(port(STM32_SERIES.f4).pinName('PH3'), 'PH3');
  assert.throws(() => port(STM32_SERIES.f4).pinName('PZ3'), unknown('PZ3'));
});

test('spiSession returns real MISO bytes in duplex mode and passes SPI mode in both duplex and batch modes', async () => {
  const { spiSession } = await import('../../src/sim/engines/renode/session.mjs');
  const seen = [];
  const replies = [0xef, 0x40, 0x15];
  const bus = {
    transfer(byte, opts) {
      seen.push({ byte, opts });
      return replies.shift() ?? 0xff;
    },
  };
  const spi = spiSession({ spi: [bus] });
  assert.equal(spi.duplex(0, '9f', '0'), 'ef');
  assert.equal(spi.duplex(0, '00', '3'), '40');
  assert.equal(spi.duplex(0, '00'), '15');
  spi.batch(0, 'a1b2', '2');
  assert.deepEqual(seen, [
    { byte: 0x9f, opts: { duplex: true, mode: 0 } },
    { byte: 0x00, opts: { duplex: true, mode: 3 } },
    { byte: 0x00, opts: { duplex: true, mode: null } },
    { byte: 0xa1, opts: { mode: 2 } },
    { byte: 0xb2, opts: { mode: 2 } },
  ]);
});

test('renodePath escapes spaces/delimiters for Windows paths and renodePackageFor maps win32-arm64 to win32-x64', async () => {
  const { renodePath, renodePackageFor } = await import('../../src/sim/engines/renode.mjs');
  assert.equal(renodePath('C:\\build\\firmware.elf'), '@C:/build/firmware.elf');
  assert.equal(renodePath('C:\\Program Files (x86)\\IterxAI\\bridge.cs'), '@C:/Program\\ Files\\ (x86)/IterxAI/bridge.cs');
  assert.equal(renodePath('/tmp/a;b #c/f.resc'), '@/tmp/a\\;b\\ \\#c/f.resc');
  assert.deepEqual(renodePackageFor('win32-arm64'), renodePackageFor('win32-x64'));
  assert.equal(renodePackageFor('darwin-x64'), null);
});
