/** TI PCF8574 SCPS068K (September 2024), §§7.2–7.3, Figures 7-2–7-5.
 * Quasi-bidirectional ports: a zero sinks, a one releases with a weak pull-up.
 * Byte transactions sample pins directly; INT is open drain, cleared by a port read/write or return to the baseline.
 * Analog drive strength, the short accelerator pulse and interrupt propagation delay are not modeled. */
const bit = (r, n) => [r, ['shr', n], ['and', 1]];
const port = [0, ...Array.from({ length: 8 }, (_, n) => ['or', [`pin.p${n}`, ['bool'], ['if', 1 << n, 0]]])];
const interrupt = [port, ['xor', 'r.baseline'], ['and', 'r.latch'], ['bool']];
export default {
  type: 'pcf8574', title: 'TI PCF8574 quasi-bidirectional I/O expander',
  chips: ['PCF8574', 'PCF8574N', 'PCF8574NE4', 'PCF8574DW', 'PCF8574DWR', 'PCF8574DWR1G4', 'PCF8574DWRG4', 'PCF8574PWR', 'PCF8574PWRG4', 'PCF8574DGVR', 'PCF8574RGTR', 'PCF8574RGTRG4', 'PCF8574RGYR', 'PCF8574RGYRG4', 'PCF8574P', 'PCF8574T', 'PCF8574TS'],
  datasheet: [{ name: 'TI PCF8574', version: 'SCPS068K, September 2024', sections: ['7.2 Functional Block Diagram', '7.3.1 Quasi-bidirectional I/Os', '7.3.2 Interrupt Output', 'Figures 7-3 and 7-4', 'Package Option Addendum (orderable part numbers)'] },
    /* NXP 的 PCF8574 与 TI 同一器件（地址 0100 A2 A1 A0、准双向口、开漏 INT）；PCF8574A（0111 A2 A1 A0）是另一地址族，不在此列 */
    { name: 'NXP PCF8574; PCF8574A Remote 8-bit I/O expander for I2C-bus with interrupt', version: 'Rev. 5, 27 May 2013',
      url: 'https://www.nxp.com/docs/en/data-sheet/PCF8574_PCF8574A.pdf', sections: ['Table 1 (ordering information: PCF8574P DIP16, PCF8574T SO16, PCF8574TS SSOP20)', 'Figure 10 (slave address 0100 A2 A1 A0)'] }],
  address: { default: 0x20, allowed: Array.from({ length: 8 }, (_, i) => 0x20 + i) },
  registers: { latch: { reset: 255 }, baseline: { reset: 255 } },
  pins: {
    ...Object.fromEntries(Array.from({ length: 8 }, (_, n) => [`p${n}`, { kind: 'digital', drive: [bit('r.latch', n), ['if', null, 0]], pull: 1 }])),
    int: { kind: 'digital', drive: [interrupt, ['if', 0, null]] },
  },
  protocol: 'stream',
  stream: { read: port, onWrite: [{ reg: 'latch', set: 'v' }, { reg: 'baseline', set: port }], onRead: [{ reg: 'baseline', set: 'v' }] },
  powerUp: [{ reg: 'baseline', set: port }],
  state: { latch: ['r.latch', ['add', 0]], port, interrupt: ['pin.int', ['eq', 0]], writes: 'c.writes', reads: 'c.reads' },
  published: { kind: 'output', fields: { latch: ['number', 'Eight output latch bits.'], port: ['number', 'Eight sampled input/output port levels.'], interrupt: ['boolean', 'Active-low interrupt asserted.'] } },
};
