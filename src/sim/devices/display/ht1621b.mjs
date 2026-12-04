/**
 * [INPUT]: GPIO edges and Holtek “HT1621/1621G — RAM Mapping 32×4 LCD Controller for I/O MCU”,
 * Rev. 3.30, Functional Description, Interfacing, Timing Diagrams and Command Summary (pp. 7–14).
 * https://www.holtek.com/webapi/116711/HT1621v330.pdf
 * [OUTPUT]: ht1621b device definition, display RAM, controller settings and protocol counters.
 * [POS]: sim/devices/display, three-wire segment LCD controller with optional RD readback.
 * [PROTOCOL]: WR rising clocks ID, address and commands MSB first, RAM data COM0 first.
 * RD falling presents the next RAM bit. CS high terminates even an incomplete field.
 * The simulator contract assigns NORMAL to E0h and TEST to E3h (reversed in Rev. 3.30).
 */
import { observe } from '../define.mjs';

// Bias, duty, tone frequency and RAM have no specified power-on value in the command table.
const freshChip = () => ({
  sysEn: false, lcdOn: false, bias: '1/2', commons: 2, clockSource: 'rc-256k',
  toneOn: false, toneHz: 4096, testMode: false, timerMode: 'off', timeBaseHz: 128, irqEn: false,
  ram: Array(32).fill(0), writes: 0, commands: 0, unmodeled: 0,
});

const settings = {
  0x00: { sysEn: false }, 0x01: { sysEn: true },
  0x02: { lcdOn: false }, 0x03: { lcdOn: true },
  0x04: { timerMode: 'off' }, 0x05: { timerMode: 'off' },
  0x06: { timerMode: 'timer' }, 0x07: { timerMode: 'wdt' },
  0x08: { toneOn: false }, 0x09: { toneOn: true },
  0x14: { clockSource: 'xtal-32k' }, 0x18: { clockSource: 'rc-256k' }, 0x1c: { clockSource: 'ext-256k' },
  0x40: { toneHz: 4096 }, 0x60: { toneHz: 2048 },
  0x80: { irqEn: false }, 0x88: { irqEn: true },
  0xe0: { testMode: false }, 0xe3: { testMode: true },
};

const segmentCounts = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4];

export const ht1621b = {
  type: 'ht1621b', chips: ['HT1621', 'HT1621B', 'TM1621', 'TM1621B'],
  needs: ['gpio-out'], pins: ['cs', 'wr', 'data'], optionalPins: ['rd'],
  observations: observe({
    boolean: 'sysEn lcdOn on toneOn testMode irqEn', string: 'bias clockSource timerMode',
    number: 'commons toneHz timeBaseHz litSegments writes commands unmodeled', array: 'ram',
  }, { toneHz: 'Hz', timeBaseHz: 'Hz' }),
  create(io) {
    let chip = freshChip();
    let phase = 'idle', mode = 0, count = 0, word = 0, address = 0;
    let wr = io.level('wr');
    let rd = io.has('rd') ? io.level('rd') : null;

    function frame(selected) {
      if (phase === 'read') io.drive('data', null);
      phase = selected ? 'id' : 'idle';
      count = 0;
      word = 0;
    }

    function unsupported(data) {
      chip.unmodeled++;
      io.emit('unmodeled', data);
    }

    function command(cmd) {
      chip.commands++;
      if (settings[cmd]) Object.assign(chip, settings[cmd]);
      else if (cmd >= 0x20 && cmd <= 0x2b) {
        chip.bias = cmd & 1 ? '1/3' : '1/2';
        chip.commons = 2 + ((cmd >> 2) & 3);
      } else if (cmd >= 0xa0 && cmd <= 0xa7) {
        chip.timeBaseHz = 2 ** (cmd & 7);
      } else if (cmd < 0x0c || cmd > 0x0f) {
        unsupported({ command: cmd });
      } // CLR TIMER / CLR WDT clear internal counters with no connected IRQ output.
      io.mark();
    }

    io.onPin('cs', (level) => frame(level === 0));
    io.onPin('wr', (level) => {
      const rising = wr === 0 && level === 1;
      wr = level;
      if (!rising || phase === 'idle' || phase === 'read') return;
      const bit = io.level('data') === 1 ? 1 : 0;
      if (phase === 'write') word |= bit << count;
      else word = (word << 1) | bit;
      count++;
      switch (phase) {
        case 'id':
          if (count < 3) return;
          mode = word;
          if (mode === 4) phase = 'command';
          else if (mode === 5 || mode === 6) phase = 'address';
          else {
            phase = 'idle';
            unsupported({ mode });
            io.mark();
          }
          break;
        case 'command':
          if (count < 9) return;
          command(word >> 1);
          break;
        case 'address':
          if (count < 6) return;
          address = word & 31;
          phase = mode === 5 ? 'write' : 'read';
          break;
        case 'write':
          if (count < 4) return;
          chip.ram[address] = word;
          address = (address + 1) & 31;
          chip.writes++;
          io.mark();
          break;
      }
      count = 0;
      word = 0;
    });

    if (io.has('rd')) io.onPin('rd', (level) => {
      const falling = rd === 1 && level === 0;
      rd = level;
      if (!falling || phase !== 'read') return;
      io.drive('data', (chip.ram[address] >> count) & 1);
      if (++count === 4) {
        count = 0;
        address = (address + 1) & 31;
      }
    });

    return {
      state: () => ({
        ...chip, ram: chip.ram.slice(), on: chip.sysEn && chip.lcdOn,
        litSegments: chip.ram.reduce((sum, nibble) => sum + segmentCounts[nibble], 0),
      }),
      power() {
        frame(false);
        chip = freshChip();
        wr = io.level('wr');
        rd = io.has('rd') ? io.level('rd') : null;
        io.mark();
      },
    };
  },
};

export default ht1621b;
