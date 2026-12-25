/**
 * [INPUT]: 无依赖；地址、外设引脚与中断依据 ST 公开参考手册（RM0090、RM0383、RM0008）和数据手册的复用功能表。
 * [OUTPUT]: 对外提供 STM32_SERIES（系列档案）、seriesOf(name)、renderPlatform(stockText, series, clocks)、clocksFromRegisters(series, coreHz, cfgr)、busIndex。
 * [POS]: sim/engines/renode 的 STM32 数据；系列差异全在这张表里，桥和端口层没有芯片分支。平台描述从 Renode 自带文件生成，只改时钟、补外设、连 DMA 请求线。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* 同一外设可以复用到多组引脚；固件接在哪组都算同一个实例 */
const F4_BUSES = {
  i2c: [
    { name: 'i2c1', sda: ['PB7', 'PB9'], scl: ['PB6', 'PB8'] },
    { name: 'i2c2', sda: ['PB3', 'PB9', 'PC12', 'PF0'], scl: ['PB10', 'PF1'] },
    { name: 'i2c3', sda: ['PC9', 'PB4', 'PB8'], scl: ['PA8'] },
  ],
  spi: [
    { name: 'spi1', base: 0x40013000, mosi: ['PA7', 'PB5'], sck: ['PA5', 'PB3'] },
    { name: 'spi2', base: 0x40003800, mosi: ['PB15', 'PC3'], sck: ['PB13', 'PB10', 'PD3'] },
    { name: 'spi3', base: 0x40003c00, mosi: ['PC12', 'PB5'], sck: ['PC10', 'PB3'] },
  ],
  uart: [
    { name: 'usart1', base: 0x40011000, tx: ['PA9', 'PB6'], rx: ['PA10', 'PB7'] },
    { name: 'usart2', base: 0x40004400, tx: ['PA2', 'PD5'], rx: ['PA3', 'PD6'] },
    { name: 'usart3', base: 0x40004800, tx: ['PB10', 'PC10', 'PD8'], rx: ['PB11', 'PC11', 'PD9'] },
    { name: 'uart4', base: 0x40004c00, tx: ['PA0', 'PC10'], rx: ['PA1', 'PC11'] },
    { name: 'uart5', base: 0x40005000, tx: ['PC12'], rx: ['PD2'] },
    { name: 'usart6', base: 0x40011400, tx: ['PC6', 'PA11'], rx: ['PC7', 'PA12'] },
  ],
};

const F4_ADC_EXTRA = 'adc1: Analog.STM32_ADC @ sysbus 0x40012000\n    IRQ -> nvic@18\n';
/* 串口接收 DMA 请求线：模型两端都有，自带描述没连。一个 UART 可用的数据流都接上，没启用的流模型会忽略 */
const F4_DMA_WIRES = [
  ['usart1', 'dma2@2 | dma2@5'], ['usart2', 'dma1@5'], ['usart3', 'dma1@1'], ['uart4', 'dma1@2'], ['uart5', 'dma1@0'], ['usart6', 'dma2@1 | dma2@2'],
];
const F4_USART6 = 'usart6: UART.STM32_UART @ sysbus <0x40011400, +0x100>\n    -> nvic@71\n';

/* GPIO 配置解码：把寄存器写入翻译成每只脚的 {drives, pull}；两代 GPIO 寄存器布局不同，差异只在这里 */
const F4_GPIO = {
  hooks: [{ offset: 0x00 }, { offset: 0x0c }],
  /* MODER 每只脚 2 位：01 输出、10 复用；PUPDR：01 上拉、10 下拉 */
  decode(pins, offset, value) {
    for (let n = 0; n < 16; n++) {
      const field = (value >>> (n * 2)) & 3;
      if (offset === 0x00) pins[n].drives = field === 1 || field === 2;
      else pins[n].pull = { 1: 1, 2: 0 }[field] ?? null;
    }
  },
};
const F1_GPIO = {
  /* CRL/CRH 每只脚 4 位 CNF:MODE；MODE≠0 是输出。CNF=2 的输入带上下拉，方向看 ODR 位，所以配置写入时要带上 ODR，之后的 ODR、BSRR、BRR 也要听 */
  hooks: [{ offset: 0x00, companion: 0x0c }, { offset: 0x04, companion: 0x0c }, { offset: 0x0c, quiet: true }, { offset: 0x10, quiet: true }, { offset: 0x14, quiet: true }],
  decode(pins, offset, value, companion) {
    const odr = (n, level) => { pins[n].odr = level; pins[n].pull = pins[n].inputPull ? level : null; };
    if (offset === 0x00 || offset === 0x04) {
      const first = offset === 0x00 ? 0 : 8;
      for (let i = 0; i < 8; i++) {
        const field = (value >>> (i * 4)) & 15; const n = first + i;
        pins[n].drives = (field & 3) !== 0;
        pins[n].inputPull = (field & 3) === 0 && (field >> 2) === 2;
        odr(n, (companion >>> n) & 1);
      }
      return;
    }
    for (let n = 0; n < 16; n++) {
      if (offset === 0x0c) odr(n, (value >>> n) & 1);
      if (offset === 0x10 && (value >>> n) & 1) odr(n, 1);
      if (offset === 0x10 && (value >>> (n + 16)) & 1) odr(n, 0);
      if (offset === 0x14 && (value >>> n) & 1) odr(n, 0);
    }
  },
  /* 只有带上下拉的输入脚才关心 ODR；其它写入不打断固件，digitalWrite 才不会每次都等主机 */
  filters(pins) {
    const mask = pins.reduce((bits, pin, n) => (pin.inputPull ? bits | (1 << n) : bits), 0);
    return [[0x0c, mask ? 0xffffffff : 0], [0x10, (mask | (mask << 16)) >>> 0], [0x14, mask]];
  },
};

const F1_BUSES = {
  i2c: [
    { name: 'i2c1', sda: ['PB7', 'PB9'], scl: ['PB6', 'PB8'] },
    { name: 'i2c2', sda: ['PB11'], scl: ['PB10'] },
  ],
  spi: [
    { name: 'spi1', base: 0x40013000, mosi: ['PA7', 'PB5'], sck: ['PA5', 'PB3'] },
    { name: 'spi2', base: 0x40003800, mosi: ['PB15'], sck: ['PB13'] },
    { name: 'spi3', base: 0x40003c00, mosi: ['PB5'], sck: ['PB3'] },
  ],
  uart: [
    { name: 'usart1', base: 0x40013800, tx: ['PA9', 'PB6'], rx: ['PA10', 'PB7'] },
    { name: 'usart2', base: 0x40004400, tx: ['PA2', 'PD5'], rx: ['PA3', 'PD6'] },
    { name: 'usart3', base: 0x40004800, tx: ['PB10', 'PC10', 'PD8'], rx: ['PB11', 'PC11', 'PD9'] },
    { name: 'usart4', base: 0x40004c00, tx: ['PC10'], rx: ['PC11'] },
    { name: 'usart5', base: 0x40005000, tx: ['PC12'], rx: ['PD2'] },
  ],
};

/* F103 自带描述只有 CPU、UART、I2C、定时器、DMA、GPIO；时钟、SPI、ADC、外设位带都要补，否则固件连时钟都配不完 */
const F1_EXTRA = `rcc: Miscellaneous.IterbF1Rcc @ sysbus 0x40021000

flashInterface: Memory.MappedMemory @ sysbus 0x40022000
    size: 0x400

peripheralBitBand: Miscellaneous.BitBanding @ sysbus <0x42000000, 0x43FFFFFF>
    peripheralBase: 0x40000000

spi1: SPI.STM32SPI @ sysbus 0x40013000
    series: STM32Series.F4
    IRQ -> nvic@35

spi2: SPI.STM32SPI @ sysbus 0x40003800
    series: STM32Series.F4
    IRQ -> nvic@36

spi3: SPI.STM32SPI @ sysbus 0x40003C00
    series: STM32Series.F4
    IRQ -> nvic@51

adc1: Miscellaneous.IterbF1Adc @ sysbus 0x40012400
`;

export const STM32_SERIES = {
  f4: {
    id: 'stm32f4', repl: 'platforms/cpus/stm32f4.repl', ports: 'ABCDEFGHI', gpioBase: 0x40020000, gpioStep: 0x400, cfgr: 0x40023808,
    /* PPRE1/PPRE2 在 RCC_CFGR 的位置（RM0090 §7.3.3） */
    ppre: { apb1: 10, apb2: 13 },
    apb2Timers: new Set([1, 8, 9, 10, 11]),
    gpio: F4_GPIO,
    buses: F4_BUSES,
    /* Renode 的 F4 ADC 不理会 CR1.RES，这里记下寄存器位置，由会话层按固件设的分辨率缩放 */
    adc: { name: 'adc1', channel: (pin) => ADC_CHANNELS.get(pin), full: 4095, vref: 3.3, resolution: { address: 0x40012004, shift: 24 } },
    extra: [F4_USART6, F4_ADC_EXTRA, ...F4_DMA_WIRES.map(([uart, streams]) => `${uart}:\n    DMARequest -> ${streams}\n`)].join('\n'),
    uarts: F4_BUSES.uart.map((u) => u.name),
    dma: 'dma1=40026000,dma2=40026400',
  },
  f1: {
    id: 'stm32f103', repl: 'platforms/cpus/stm32f103.repl', ports: 'ABCDEFG', gpioBase: 0x40010800, gpioStep: 0x400, cfgr: 0x40021004,
    /* PPRE1/PPRE2 在 RCC_CFGR 的位置（RM0008 §7.3.2） */
    ppre: { apb1: 8, apb2: 11 },
    apb2Timers: new Set([1, 8, 9, 10, 11]),
    gpio: F1_GPIO,
    buses: F1_BUSES,
    adc: { name: 'adc1', channel: (pin) => ADC_CHANNELS.get(pin), full: 4095, vref: 3.3 },
    extra: F1_EXTRA,
    dropInit: /"RCC_CR"/,
    uarts: F1_BUSES.uart.map((u) => u.name),
    dma: '',
    channelDma: 'dma1=40020000,dma2=40020400',
  },
};

/* ADC 通道：PA0..7 → 0..7，PB0..1 → 8..9，PC0..5 → 10..15 */
const ADC_CHANNELS = new Map([
  ...Array.from({ length: 8 }, (_, i) => [`PA${i}`, i]),
  ...Array.from({ length: 2 }, (_, i) => [`PB${i}`, 8 + i]),
  ...Array.from({ length: 6 }, (_, i) => [`PC${i}`, 10 + i]),
]);

/** STM32F407VETx、STM32F4xx、stm32f411 都归到 f4，STM32F103 归到 f1；不认识的系列返回 null，由调用方诚实拒绝。 */
export function seriesOf(name) {
  const m = /stm32\s*(f[0-9])/i.exec(String(name));
  return (m && STM32_SERIES[m[1].toLowerCase()]) || null;
}

/* APB 分频（RM0090）：0xx 不分频，1xx 分频 2/4/8/16；定时器时钟在 APB 分频不为 1 时翻倍 */
const apbDivider = (cfgr, shift) => { const v = (cfgr >>> shift) & 7; return v < 4 ? 1 : 2 ** (v - 3); };
const timerClock = (coreHz, divider) => (divider === 1 ? coreHz : (coreHz / divider) * 2);

export function clocksFromRegisters(series, coreHz, cfgr) {
  return { coreHz, apb1Timer: timerClock(coreHz, apbDivider(cfgr, series.ppre.apb1)), apb2Timer: timerClock(coreHz, apbDivider(cfgr, series.ppre.apb2)) };
}

/* 自带描述写死 72 MHz SysTick 与 10 MHz 定时器，固件按真实时钟算分频，PWM 和 tick 全错；这里换成固件实际配置的时钟 */
function rewriteClocks(text, series, clocks) {
  let current = 0;
  return text.split('\n').map((line) => {
    const timer = /^timer(\d+):/.exec(line);
    if (timer) current = Number(timer[1]);
    else if (/^\S/.test(line)) current = 0;
    if (/systickFrequency:/.test(line)) return line.replace(/\d+/, String(clocks.coreHz));
    if (current && /^\s+frequency:/.test(line)) return line.replace(/\d+/, String(series.apb2Timers.has(current) ? clocks.apb2Timer : clocks.apb1Timer));
    return line;
  }).join('\n');
}

/* 自带描述启动时联网下载 SVD（只给日志和未建模寄存器用），断网就起不来；F103 还把 RCC_CR 写死成一个定值，和补上的 RCC 冲突 */
function dropStockInit(text, series) {
  return text.replace(/^sysbus:\r?\n\s+init:\r?\n((?:[ \t]+\S.*\r?\n?)*)/m, (_, body) => {
    const keep = body.split(/\r?\n/).filter((line) => line.trim() && !/ApplySVD/.test(line) && !series.dropInit?.test(line));
    return keep.length ? `sysbus:\n    init:\n${keep.join('\n')}\n` : '';
  });
}

/* I2C 控制器换成桥里的 IterbStm32I2c（同一套寄存器与中断/DMA 接线，地址头与写数据由设备模型逐字节应答，见 bridge/IterbBridge.cs） */
const I2C_CONTROLLER = /\bI2C\.STM32F1_I2C\b/g;
export function renderPlatform(stockText, series, clocks) {
  return `${rewriteClocks(dropStockInit(stockText, series), series, clocks).replace(I2C_CONTROLLER, 'Miscellaneous.IterbStm32I2c')}\n${series.extra}\n`;
}

/** 这组引脚属于第几个外设实例；优先匹配主引脚（第 0 项，如 F103 PC10/PC11 优先归 usart4、PB3/PB5 优先归 spi3），其次匹配重映射；不在复用表里返回 -1。 */
/* 有一根不接（只用一个方向的 UART / 无 MOSI 的 SPI 外设）时只按另一根归属；两根都没给不属于任何一个 */
export function busIndex(table, a, keyA, b, keyB) {
  const wired = [[a, keyA], [b, keyB]].filter(([pin]) => pin !== undefined);
  if (!wired.length) return -1;
  const primary = table.findIndex((bus) => wired.every(([pin, key]) => bus[key][0] === pin));
  if (primary >= 0) return primary;
  return table.findIndex((bus) => wired.every(([pin, key]) => bus[key].includes(pin)));
}
