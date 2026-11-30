/** Microchip MCP4725 DS20002039E (2022), §§5.1, 5.6, 6.1–6.2 and Table 5-3.
 * Factory midscale; VOUT = VDD * code / 4096. Fast and DAC-register commands.
 * EEPROM programming and general call are not modeled; attempted EEPROM writes emit unmodeled and do not claim persistence. */
const volts = ['r.powerDown', ['if', 0, ['r.code', ['mul', 'p.vdd'], ['div', 4096]]]];
/* 地址 1100 A2 A1 A0：A2 A1 由订货的地址选项出厂烧定（A0 = 00 缺省、A1 = 01、A2 = 10、A3 = 11），A0 位取 A0 脚（7.2 节、Product Identification System）；
 * 每个地址列出基本型号 MCP4725 与对应的地址选项型号（MCP4725A0..A3；订货号 MCP4725AxT-E/CH 是它加卷带、温度与封装后缀） */
const OPTIONS = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`0x${(0x60 + i).toString(16)}`, ['MCP4725', `MCP4725A${i >> 1}`]]));

export default {
  type: 'mcp4725', title: 'Microchip MCP4725 12-bit DAC',
  chips: [...new Set(Object.values(OPTIONS).flat())],
  chipsBy: { param: 'address', values: OPTIONS },
  datasheet: [{ name: 'Microchip MCP4725', version: 'DS20002039E, 2022', sections: ['5.1 DAC', '5.6 EEPROM / Table 5-3', '6.1 Write Commands', '6.2 Read Commands', '7.2 / Figure 7-1 (address bits: A2 A1 factory-programmed, A0 pin)', 'Product Identification System (address options A0..A3)'] }],
  address: { default: 0x62, allowed: Array.from({ length: 8 }, (_, i) => 0x60 + i) },
  params: { vdd: { min: 2.7, max: 5.5, default: 3.3, unit: 'V' } },
  registers: { code: { reset: 2048 }, powerDown: { reset: 0 } },
  pins: { out: { kind: 'analog', volts } },
  protocol: 'command', command: { bytes: 1, repeat: true },
  commands: [
    { mask: 0xc0, match: 0, args: 1, do: [{ reg: 'code', set: ['cmd', ['and', 15], ['shl', 8], ['or', 'arg']] }, { reg: 'powerDown', set: ['cmd', ['shr', 4], ['and', 3]] }] },
    { mask: 0xe0, match: 0x40, args: 2, do: [{ reg: 'code', set: ['arg', ['shr', 4], ['and', 4095]] }, { reg: 'powerDown', set: ['cmd', ['shr', 1], ['and', 3]] }] },
    { mask: 0xe0, match: 0x60, args: 2, do: [{ unmodeled: 'MCP4725 EEPROM programming is not modeled' }] },
  ],
  read: { idle: 'status' },
  frames: { status: { fields: [{ value: ['r.powerDown', ['shl', 1], ['or', 0xc0]] }, { value: ['r.code', ['shl', 4]], bytes: 2 }, { value: 0x0800, bytes: 2 }] } },
  state: { code: ['r.code', ['add', 0]], volts: 'pin.out', powerDown: ['r.powerDown', ['add', 0]], unmodeled: 'c.unmodeled', ignored: 'c.ignored' },
  published: { kind: 'output', fields: { code: ['number', '12-bit DAC input code.'], volts: ['number', 'Ideal DAC output voltage; unloaded power-down output is grounded.', 'V'], powerDown: ['number', 'Power-down resistor selection (0 = normal).'] } },
};
