/** Microchip MCP23017/MCP23S17 DS20001952C (2016), §§3.2–3.5.
 * BANK=0 IODIR/IPOL/GPIO/OLAT/GPPU, sequential addressing and reset.
 * BANK=1 and interrupt engine are explicitly unmodeled. This model follows revision C's 16 bidirectional ports. */
const bit = (r, n) => [r, ['shr', n], ['and', 1]];
const sample = (bank) => [0, ...Array.from({ length: 8 }, (_, n) => ['or', [`pin.gp${bank}${n}`, ['bool'], ['if', 1 << n, 0]]])];
const regs = { iocon: { reset: 0 } }; const pins = {}; const map = [];
const fields = [['iodir', 0xff], ['ipol', 0], ['gpinten', 0], ['defval', 0], ['intcon', 0], ['iocon', 0], ['gppu', 0], ['intf', 0], ['intcap', 0], ['gpio', 0], ['olat', 0]];
for (const [bank, offset] of [['a', 0], ['b', 1]]) {
  for (let n = 0; n < 8; n++) pins[`gp${bank}${n}`] = {
    kind: 'digital',
    drive: [bit(`r.iodir${bank}`, n), ['if', null, bit(`r.olat${bank}`, n)]],
    pull: [bit(`r.gppu${bank}`, n), ['if', 1, null]],
  };
  fields.forEach(([name, reset], i) => {
    const register = name === 'iocon' ? name : `${name === 'gpio' ? 'olat' : name}${bank}`;
    regs[register] = { reset };
    map.push({ at: i * 2 + offset, register, access: ['intf', 'intcap'].includes(name) ? 'r' : 'rw',
      ...(name === 'gpio' ? { read: [sample(bank), ['xor', [`r.ipol${bank}`, ['and', `r.iodir${bank}`]]]] } : {}),
      ...(name === 'iocon' ? { writable: 0xfe, onWrite: [{ if: ['v', ['and', 0xa0]], then: [{ unmodeled: 'MCP23017 BANK=1 or SEQOP=1 address mode is not modeled' }] }] } : {}),
      ...(name === 'gpinten' ? { onWrite: [{ if: 'v', then: [{ unmodeled: 'MCP23017 interrupt-on-change engine is not modeled' }] }] } : {}),
    });
  });
}
export default {
  type: 'mcp23017', title: 'Microchip MCP23017 16-bit I/O expander',
  chips: ['MCP23017'],
  datasheet: [{ name: 'Microchip MCP23017/MCP23S17', version: 'DS20001952C, 2016', sections: ['3.2 Serial Interface', 'Table 3-4 BANK=0 register map', '3.5 Configuration and Control Registers'] }],
  address: { default: 0x20, allowed: Array.from({ length: 8 }, (_, i) => 0x20 + i) },
  registers: regs, pins, resetPin: { pin: 'rst', active: 0, pull: 1 },
  protocol: 'register', pointer: { bytes: 1, wrap: 0x16 }, map,
  nack: { read: ['r.iocon', ['and', 0xa0]], write: ['r.iocon', ['and', 0xa0]] },
  state: { gpioA: sample('a'), gpioB: sample('b'), latchA: ['r.olata', ['add', 0]], latchB: ['r.olatb', ['add', 0]], directionA: ['r.iodira', ['add', 0]], directionB: ['r.iodirb', ['add', 0]], unmodeled: 'c.unmodeled' },
  published: { kind: 'output', fields: { gpioA: ['number', 'Sampled port A GPIO levels.'], gpioB: ['number', 'Sampled port B GPIO levels.'], latchA: ['number', 'Eight-bit output latch for port A.'], latchB: ['number', 'Eight-bit output latch for port B.'], directionA: ['number', 'Input direction mask A.'], directionB: ['number', 'Input direction mask B.'] } },
};
