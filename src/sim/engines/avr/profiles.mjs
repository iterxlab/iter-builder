/**
 * [INPUT]: 无依赖；定时器、引脚、向量依据各 ATmega 公开数据手册与 Arduino 公开引脚表，avr8js 只在调用时传入。
 * [OUTPUT]: 对外提供 AVR_MCUS（芯片档案，含 EEPROM 容量与就绪向量、时钟源与 RSTDISBL 熔丝位 clock）、timersFor(avr, profile)。
 * [POS]: sim/engines/avr 的芯片数据；UNO、Mega、Leonardo 的差异全在这里，运行代码没有芯片分支。向量是字地址（数据手册的 Program Address）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
const usartRegs = (base, rx) => ({ rxCompleteInterrupt: rx, dataRegisterEmptyInterrupt: rx + 2, txCompleteInterrupt: rx + 4, UCSRA: base, UCSRB: base + 1, UCSRC: base + 2, UBRRL: base + 4, UBRRH: base + 5, UDR: base + 6 });

/* ---------------- 定时器：比较输出脚因芯片而异，沿用 328P 的默认值会把 PWM 打到错误的引脚 ---------------- */
function comparePins(avr, pins) {
  const out = {};
  pins.forEach((pin, i) => {
    const unit = 'ABC'[i];
    out[`compPort${unit}`] = avr[`port${pin[0]}Config`].PORT;
    out[`compPin${unit}`] = Number(pin[1]);
  });
  return out;
}

const timer8 = (avr, base, vector, pins) => ({ ...avr[base], compAInterrupt: vector, compBInterrupt: vector + 2, ovfInterrupt: vector + 4, ...comparePins(avr, pins) });

/* 16 位定时器寄存器块：TCCRA 起依次 TCCRB、TCCRC、TCNT、ICR、OCRA、OCRB、OCRC */
const timer16 = (avr, base, tifr, timsk, capture, pins) => ({
  ...avr.timer1Config, TCCRA: base, TCCRB: base + 1, TCCRC: base + 2, TCNT: base + 4, ICR: base + 6, OCRA: base + 8, OCRB: base + 10, OCRC: base + 12, TIFR: tifr, TIMSK: timsk,
  captureInterrupt: capture, compAInterrupt: capture + 2, compBInterrupt: capture + 4, compCInterrupt: capture + 6, ovfInterrupt: capture + 8, ...comparePins(avr, pins),
});

const UNO_TIMERS = (avr) => [avr.timer0Config, avr.timer1Config, avr.timer2Config];
const MEGA_TIMERS = (avr) => [
  timer8(avr, 'timer0Config', 0x2a, ['B7', 'G5']),
  timer16(avr, 0x80, 0x36, 0x6f, 0x20, ['B5', 'B6', 'B7']),
  timer8(avr, 'timer2Config', 0x1a, ['B4', 'H6']),
  timer16(avr, 0x90, 0x38, 0x71, 0x3e, ['E3', 'E4', 'E5']),
  timer16(avr, 0xa0, 0x39, 0x72, 0x52, ['H3', 'H4', 'H5']),
  timer16(avr, 0x120, 0x3a, 0x73, 0x5c, ['L3', 'L4', 'L5']),
];
/* 32U4 没有 Timer2；Timer4 是 10 位高速定时器，avr8js 没有模型，D6/D13 的 analogWrite 不产生波形 */
const LEONARDO_TIMERS = (avr) => [
  timer8(avr, 'timer0Config', 0x2a, ['B7', 'D0']),
  timer16(avr, 0x80, 0x36, 0x6f, 0x20, ['B5', 'B6', 'B7']),
  timer16(avr, 0x90, 0x38, 0x71, 0x3e, ['C6']),
];

export const timersFor = (avr, profile) => profile.timers(avr);

/* ---------------- 外设引脚与中断向量 ---------------- */
/* ATmega2560/1280 ADC 多路选择器（Atmel 2549 Table 26-4）：MUX5（ADCSRB bit 3）选中 A8..A15，avr8js 将其映射到通道键 0x20..0x27；
 * 基准电压表（Table 26-3）：REFS1:0 = 00 AREF、01 AVCC、10 Internal 1.1V、11 Internal 2.56V（avr8js ADCReference 枚举值为 1, 0, 2, 3） */
const MEGA_ADC_CHANNELS = {
  ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [i, { type: 0, channel: i }])),
  ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [0x20 + i, { type: 0, channel: 8 + i }])),
  0x1e: { type: 2, voltage: 1.1 },
  0x1f: { type: 2, voltage: 0 },
};

const MEGA_VECTORS = {
  usart0: { rxCompleteInterrupt: 0x32, dataRegisterEmptyInterrupt: 0x34, txCompleteInterrupt: 0x36 },
  spi: { spiInterrupt: 0x30 }, twi: { twiInterrupt: 0x4e },
  adc: { adcInterrupt: 0x3a, numChannels: 16, muxInputMask: 0x3f, muxChannels: MEGA_ADC_CHANNELS, adcReferences: [1, 0, 2, 3] },
};
const LEONARDO_VECTORS = { spi: { spiInterrupt: 0x30 }, twi: { twiInterrupt: 0x48 }, adc: { adcInterrupt: 0x3a } };

const UNO_BUSES = {
  twi: { sda: 'A4', scl: 'A5' },
  spi: { mosi: 'D11', miso: 'D12', sck: 'D13' },
  adc: ['A0', 'A1', 'A2', 'A3', 'A4', 'A5'],
  usart: [{ tx: 'D1', rx: 'D0' }],
};
const MEGA_BUSES = {
  twi: { sda: 'D20', scl: 'D21' },
  spi: { mosi: 'D51', miso: 'D50', sck: 'D52' },
  adc: ['A0', 'A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'A10', 'A11', 'A12', 'A13', 'A14', 'A15'],
  usart: [
    { tx: 'D1', rx: 'D0' },
    { tx: 'D18', rx: 'D19', regs: usartRegs(0xc8, 0x48) },
    { tx: 'D16', rx: 'D17', regs: usartRegs(0xd0, 0x66) },
    { tx: 'D14', rx: 'D15', regs: usartRegs(0x130, 0x6c) },
  ],
};
/* adc 下标就是 ADC 通道号：32U4 的 A0 在通道 7；A6 起需要 MUX5，avr8js 不支持 */
const LEONARDO_BUSES = {
  twi: { sda: 'D2', scl: 'D3' },
  spi: { mosi: 'D16', miso: 'D14', sck: 'D15' },
  adc: ['A5', 'A4', null, null, 'A3', 'A2', 'A1', 'A0'],
  usart: [{ tx: 'D1', rx: 'D0', regs: usartRegs(0xc8, 0x32) }],
};

/* ---------------- Arduino 引脚名 → 芯片端口位 ---------------- */
const UNO_NAMES = { D0: 'PD0', D1: 'PD1', D2: 'PD2', D3: 'PD3', D4: 'PD4', D5: 'PD5', D6: 'PD6', D7: 'PD7', D8: 'PB0', D9: 'PB1', D10: 'PB2', D11: 'PB3', D12: 'PB4', D13: 'PB5', A0: 'PC0', A1: 'PC1', A2: 'PC2', A3: 'PC3', A4: 'PC4', A5: 'PC5' };
const MEGA_ORDER = 'E0 E1 E4 E5 G5 E3 H3 H4 H5 H6 B4 B5 B6 B7 J1 J0 H1 H0 D3 D2 D1 D0 A0 A1 A2 A3 A4 A5 A6 A7 C7 C6 C5 C4 C3 C2 C1 C0 D7 G2 G1 G0 L7 L6 L5 L4 L3 L2 L1 L0 B3 B2 B1 B0'.split(' ');
const MEGA_ANALOG = Array.from({ length: 16 }, (_, i) => [`A${i}`, `P${i < 8 ? 'F' : 'K'}${i % 8}`]);
const MEGA_NAMES = Object.fromEntries([...MEGA_ORDER.map((p, i) => [`D${i}`, `P${p}`]), ...MEGA_ANALOG]);
const LEONARDO_NAMES = { D0: 'PD2', D1: 'PD3', D2: 'PD1', D3: 'PD0', D4: 'PD4', D5: 'PC6', D6: 'PD7', D7: 'PE6', D8: 'PB4', D9: 'PB5', D10: 'PB6', D11: 'PB7', D12: 'PD6', D13: 'PC7', D14: 'PB3', D15: 'PB1', D16: 'PB2', D17: 'PB0', A0: 'PF7', A1: 'PF6', A2: 'PF5', A3: 'PF4', A4: 'PF1', A5: 'PF0' };

const UNO_PORTS = ['B', 'C', 'D'];
const MEGA_PORTS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'J', 'K', 'L'];
const UNO_FAMILY = { ports: UNO_PORTS, names: UNO_NAMES, buses: UNO_BUSES, timers: UNO_TIMERS, firstAnalog: 14 };
const MEGA_FAMILY = { sram: 0x2100, ports: MEGA_PORTS, vectors: MEGA_VECTORS, names: MEGA_NAMES, buses: MEGA_BUSES, timers: MEGA_TIMERS, firstAnalog: 54 };

/* ---------------- EEPROM：容量与 EE READY 向量（字地址）；EECR/EEDR/EEARL/EEARH 在这几颗芯片上都是 0x3F–0x42 ---------------- */
const eeprom = (bytes, readyVector) => ({ bytes, readyVector });

/* ---------------- 时钟源（“Device Clocking Options Select”表）与 RSTDISBL 熔丝位：./startup 按它们读熔丝 ----------------
 *  328P/328/168（DS40002061B §9 与 §28 熔丝表：RSTDISBL 是高熔丝 bit 7）、2560/1280（Atmel 2549 §10，没有 RSTDISBL）全部六种源；
 *  32U4（Atmel 7766 §6）没有满摆幅晶振与 128 kHz 内部振荡器（CKSEL 0111–0110、0011 保留），也没有 RSTDISBL */
const ALL_SOURCES = ['low-power-crystal', 'full-swing-crystal', 'low-frequency-crystal', 'internal-128khz', 'internal-rc', 'external-clock'];
const CLOCK_328 = { sources: ALL_SOURCES, rstdisbl: { fuse: 'high', bit: 7 } };
const CLOCK_2560 = { sources: ALL_SOURCES };
const CLOCK_32U4 = { sources: ['low-power-crystal', 'low-frequency-crystal', 'internal-rc', 'external-clock'] };

/* Flash 字节数；sram = RAMEND+1-0x100（avr8js 数据空间从 0x100 起算；2560 系扩展 IO 占到 0x1FF，RAMEND=0x21FF） */
export const AVR_MCUS = {
  atmega328p: { flash: 32768, sram: 2048, eeprom: eeprom(1024, 0x2c), clock: CLOCK_328, ...UNO_FAMILY },
  atmega328: { flash: 32768, sram: 2048, eeprom: eeprom(1024, 0x2c), clock: CLOCK_328, ...UNO_FAMILY },
  atmega168: { flash: 16384, sram: 1024, eeprom: eeprom(512, 0x2c), clock: CLOCK_328, ...UNO_FAMILY },
  atmega2560: { flash: 262144, eeprom: eeprom(4096, 0x3c), clock: CLOCK_2560, ...MEGA_FAMILY },
  atmega1280: { flash: 131072, eeprom: eeprom(4096, 0x3c), clock: CLOCK_2560, ...MEGA_FAMILY },
  atmega32u4: { flash: 32768, sram: 2560, eeprom: eeprom(1024, 0x3c), clock: CLOCK_32U4, ports: ['B', 'C', 'D', 'E', 'F'], usb: true, vectors: LEONARDO_VECTORS, names: LEONARDO_NAMES, buses: LEONARDO_BUSES, timers: LEONARDO_TIMERS, firstAnalog: 18 },
};


// ArduinoCore-avr's eightanaloginputs variant (Nano/Pro Mini) exposes the
// package's ADC6/7 without adding any digital PORT bits.
const ADC_ONLY_328_PINS = ['A6', 'A7'];
const EIGHT_ANALOG_BUSES = { ...UNO_BUSES, adc: [...UNO_BUSES.adc, ...ADC_ONLY_328_PINS] };

export function avrBoardProfile(mcu, variant) {
  const profile = AVR_MCUS[mcu];
  return profile?.buses === UNO_BUSES && variant === 'eightanaloginputs'
    ? { ...profile, buses: EIGHT_ANALOG_BUSES, adcOnly: ADC_ONLY_328_PINS }
    : profile;
}
