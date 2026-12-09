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
  ram: new Uint8Array(32), writes: 0, commands: 0, unmodeled: 0,
});

const P_IDLE = 0; const P_ID = 1; const P_CMD = 2; const P_ADDR = 3; const P_WRITE = 4; const P_READ = 5;
const segmentCounts = new Uint8Array([0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4]);

export const ht1621b = {
  type: 'ht1621b', chips: ['HT1621', 'HT1621B', 'TM1621', 'TM1621B'],
  needs: ['gpio-out'], pins: ['cs', 'wr', 'data'], optionalPins: ['rd'],
  observations: observe({
    boolean: 'sysEn lcdOn on toneOn testMode irqEn', string: 'bias clockSource timerMode',
    number: 'commons toneHz timeBaseHz litSegments writes commands unmodeled', array: 'ram',
  }, { toneHz: 'Hz', timeBaseHz: 'Hz' }),
  create(io) {
    let chip = freshChip();
    const hasRd = io.has('rd');
    let phase = P_IDLE, mode = 0, count = 0, word = 0, address = 0;
    let wr = io.level('wr');
    let rd = hasRd ? io.level('rd') : null;

    function frame(selected) {
      if (phase === P_READ) io.drive('data', null);
      phase = selected ? P_ID : P_IDLE;
      count = 0;
      word = 0;
    }

    function unsupported(data) {
      chip.unmodeled++;
      io.emit('unmodeled', data);
    }

    function command(cmd) {
      chip.commands++;
      switch (cmd) {
        case 0x00: chip.sysEn = false; break;
        case 0x01: chip.sysEn = true; break;
        case 0x02: chip.lcdOn = false; break;
        case 0x03: chip.lcdOn = true; break;
        case 0x04: case 0x05: chip.timerMode = 'off'; break;
        case 0x06: chip.timerMode = 'timer'; break;
        case 0x07: chip.timerMode = 'wdt'; break;
        case 0x08: chip.toneOn = false; break;
        case 0x09: chip.toneOn = true; break;
        case 0x14: chip.clockSource = 'xtal-32k'; break;
        case 0x18: chip.clockSource = 'rc-256k'; break;
        case 0x1c: chip.clockSource = 'ext-256k'; break;
        case 0x40: chip.toneHz = 4096; break;
        case 0x60: chip.toneHz = 2048; break;
        case 0x80: chip.irqEn = false; break;
        case 0x88: chip.irqEn = true; break;
        case 0xe0: chip.testMode = false; break;
        case 0xe3: chip.testMode = true; break;
        default:
          if (cmd >= 0x20 && cmd <= 0x2b) {
            chip.bias = cmd & 1 ? '1/3' : '1/2';
            chip.commons = 2 + ((cmd >> 2) & 3);
          } else if (cmd >= 0xa0 && cmd <= 0xa7) {
            chip.timeBaseHz = 1 << (cmd & 7);
          } else if (cmd < 0x0c || cmd > 0x0f) {
            unsupported({ command: cmd });
          } // CLR TIMER / CLR WDT clear internal counters with no connected IRQ output.
      }
      io.mark();
    }

    io.onPin('cs', (level) => frame(level === 0));
    io.onPin('wr', (level) => {
      const rising = wr === 0 && level === 1;
      wr = level;
      if (!rising || phase === P_IDLE || phase === P_READ) return;
      const bit = io.level('data') === 1 ? 1 : 0;
      if (phase === P_WRITE) {
        word |= bit << count;
        if (++count < 4) return;
        chip.ram[address] = word;
        address = (address + 1) & 31;
        chip.writes++;
        io.mark();
        count = 0; word = 0;
        return;
      }
      word = (word << 1) | bit;
      count++;
      if (phase === P_ADDR) {
        if (count < 6) return;
        address = word & 31;
        phase = mode === 5 ? P_WRITE : P_READ;
      } else if (phase === P_ID) {
        if (count < 3) return;
        mode = word;
        if (mode === 4) phase = P_CMD;
        else if (mode === 5 || mode === 6) phase = P_ADDR;
        else { phase = P_IDLE; unsupported({ mode }); io.mark(); }
      } else { // P_CMD
        if (count < 9) return;
        command(word >> 1);
      }
      count = 0;
      word = 0;
    });

    if (hasRd) io.onPin('rd', (level) => {
      const falling = rd === 1 && level === 0;
      rd = level;
      if (!falling || phase !== P_READ) return;
      io.drive('data', (chip.ram[address] >> count) & 1);
      if (++count === 4) {
        count = 0;
        address = (address + 1) & 31;
      }
    });

    return {
      state: () => {
        let lit = 0;
        const ramArr = new Array(32);
        for (let i = 0; i < 32; i++) { const n = chip.ram[i]; ramArr[i] = n; lit += segmentCounts[n]; }
        return { ...chip, ram: ramArr, on: chip.sysEn && chip.lcdOn, litSegments: lit };
      },
      power() {
        frame(false);
        chip = freshChip();
        wr = io.level('wr');
        rd = hasRd ? io.level('rd') : null;
        io.mark();
      },
    };
  },
};

export default ht1621b;
