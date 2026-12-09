/**
 * [INPUT]: 依赖 ../define 的 flag、int、oneOf；协议依据 Titan Micro TM1637 公开数据手册 V2.4（英文版，Interface interpretation、Data / Address / Display control 命令表、Display register address 表）。
 * [OUTPUT]: 对外提供 tm1637 设备定义（四位数码管模块，两线 CLK/DIO）与 glyph（七段段型 → 字形，tm1650 共用）。
 * [POS]: sim/devices/display 的数码管驱动；只看两只脚的边沿次序，不量时长，所以有精确边沿的引擎（AVR）与经替身上报 pinMode 的 ESP 族走同一套逻辑。
 *        线协议（手册 Interface interpretation）：CLK 高时 DIO 由高变低 = 开始，由低变高 = 结束；数据在 CLK 上升沿采样、低位先行；
 *        第 8 个时钟下降沿芯片把 DIO 拉低应答（ACK），第 9 个时钟结束（下降沿）释放。每个字节都应答，读键字节也一样（手册读键时序图）。
 *        结束条件让通信回到初始，正在传的命令或数据作废，之前已传完的照常有效。
 *        开始后的第一个字节是命令，按 B7B6 分：01 数据命令（B1B0 = 00 写显存、10 读键，01/11 手册不许用、不改变设置；B2 固定地址；B3 测试模式），
 *        10 显示控制（B3 开关，B2..B0 选脉宽 1/16、2/16、4/16、10/16、11/16、12/16、13/16、14/16），11 地址命令（C0H..C5H 对应 GRID1..6）。
 *        地址命令之后的字节是显示数据：自动加一模式每字节后地址加一，固定地址模式写同一地址；地址 C6H 及以上的数据丢弃，直到重新设有效地址；上电地址 C0H。
 *        读键：芯片在读键字节里输出键码；本模型不建模按键，读键字节期间不驱动 DIO，上拉读出 1111_1111，正是手册说的“无键按下”。
 *        显存位 B0..B7 = SEG1..SEG8；模块把 SEG1..7 接 a..g、SEG8 接小数点或冒号、GRID1.. 从左到右接各位，这是模块接线，用参数描述：
 *        digits 是模块用到的位数（GRID1..digits），points 是 SEG8 的接法：colon = 只有 GRID2 的 SEG8 接到两位中间的冒号（常见四位时钟模块，avishorp TM1637Display 的 showNumberDecEx 冒号位 0b01000000 就是第二位），
 *        decimal = 每位的 SEG8 是该位右下的小数点，none = 不接。
 *        手册只给出上电地址 C0H；显存与显示开关的上电值未给出，本模型按显存全 0、显示关、写显存与自动加一、亮度 0 处理。
 *        pullups 是模块板载的 CLK、DIO 上拉（库靠 INPUT 释放 + 上拉给高电平），随模块供电通断。
 *        state：{on, brightness, pulse, segments, glyphs, colon?, dots?, text, mode, address, writes, acks}；segments 是各位显存原值，显示开关不改写它（与帧事件、hd44780 的 on 相同）；
 *        glyphs 是各位译出的字形（未知的段型放进私有区 U+E000 + 段型，与 hd44780 的未知字符同法），text 把各位与冒号 / 小数点按模块上的位置拼成一串。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { flag, int, oneOf, observe } from '../define.mjs';

const GRIDS = 6;
const SEG8 = 0x80;
const COLON_GRID = 1;
/* 显示控制 B2..B0 → 脉宽（十六分之几），手册 Display control 表 */
const PULSE_SIXTEENTHS = [1, 2, 4, 10, 11, 12, 13, 14];

/* 段型（B0 = a … B6 = g）→ 字形。数字与十六进制取 avishorp TM1637Display / Seeed Grove 共同的字模，其余是七段显示的通行写法；
   同一段型只对应一个字形（0 与 O、1 与 I、5 与 S 都按数字读） */
const GLYPHS = new Map([
  [0x3f, '0'], [0x06, '1'], [0x5b, '2'], [0x4f, '3'], [0x66, '4'], [0x6d, '5'], [0x7d, '6'], [0x07, '7'], [0x7f, '8'], [0x6f, '9'],
  [0x77, 'A'], [0x7c, 'b'], [0x39, 'C'], [0x5e, 'd'], [0x79, 'E'], [0x71, 'F'],
  [0x3d, 'G'], [0x76, 'H'], [0x74, 'h'], [0x1e, 'J'], [0x38, 'L'], [0x54, 'n'], [0x5c, 'o'], [0x73, 'P'], [0x50, 'r'], [0x78, 't'],
  [0x3e, 'U'], [0x1c, 'u'], [0x6e, 'y'], [0x58, 'c'], [0x63, '°'],
  [0x00, ' '], [0x40, '-'], [0x08, '_'], [0x01, '‾'], [0x48, '='],
]);
const GLYPH_LUT = Array.from({ length: 128 }, (_, i) => GLYPHS.get(i) ?? String.fromCharCode(0xe000 + i));
export const glyph = (pattern) => GLYPH_LUT[pattern & 0x7f];

/* SEG8 的模块接法：哪些位的 SEG8 有灯、在文字里写成什么 */
const POINTS = {
  colon: { lit: (i) => i === COLON_GRID, mark: ':' },
  decimal: { lit: () => true, mark: '.' },
  none: { lit: () => false, mark: '' },
};

const freshChip = () => ({ ram: new Array(GRIDS).fill(0), on: false, pulse: 0, read: false, fixed: false, test: false, address: 0, writes: 0, acks: 0 });

/* 一个事务（开始到结束）里第一个字节是命令；地址命令之后的字节是显示数据，数据命令的读键模式之后是读键字节 */
const COMMANDS = {
  1: (chip, b) => {
    if ((b & 3) === 1 || (b & 3) === 3) return null;
    chip.read = (b & 3) === 2; chip.fixed = Boolean(b & 4); chip.test = Boolean(b & 8);
    return null;
  },
  2: (chip, b) => { chip.on = Boolean(b & 8); chip.pulse = b & 7; return null; },
  3: (chip, b) => { chip.address = b & 0x3f; return chip.read ? null : 'data'; },
};

function writeData(chip, b) {
  if (chip.address < GRIDS) { chip.ram[chip.address] = b; chip.writes++; }
  if (!chip.fixed && chip.address < GRIDS) chip.address++;
}

export const tm1637 = {
  type: 'tm1637', needs: ['gpio-out', 'gpio-in'], pins: ['clk', 'dio'],
  observations: observe({boolean: 'on colon mode.write mode.autoIncrement mode.test', number: 'brightness address writes acks', string: 'pulse text', array: 'segments glyphs dots', object: 'mode'}),
  params: { digits: int(1, GRIDS, 4), points: oneOf(Object.keys(POINTS), 'colon'), pullups: flag(true) },
  create(io) {
    const { digits, points, pullups } = io.params;
    const wiring = POINTS[points];
    let chip = freshChip(); let powered = true;
    /* 线上状态：事务是否开着、本字节已收位数、字节值、是否在应答（第 8 个下降沿到第 9 个下降沿）、第 9 个时钟是否已升起、本事务第几个字节、命令之后跟的是什么 */
    let open = false; let bits = 0; let byte = 0; let acking = false; let ninth = false; let index = 0; let follows = null;
    let clkHigh = io.level('clk') === 1; let dioHigh = io.level('dio') === 1;

    const pull = () => { if (pullups) for (const key of ['clk', 'dio']) io.wirePull(key, powered ? 1 : null); };
    const release = () => { if (acking) io.drive('dio', null); acking = false; ninth = false; };
    const begin = () => { release(); open = true; bits = 0; byte = 0; index = 0; follows = null; };
    const end = () => { release(); open = false; bits = 0; follows = null; };

    const take = (b) => {
      if (index === 0) {
        follows = COMMANDS[b >> 6]?.(chip, b) ?? null;
      } else if (follows === 'data') {
        writeData(chip, b);
      }
      index++;
      io.mark();
    };

    io.onPin('clk', (level) => {
      const high = level === 1;
      if (high === clkHigh) return;
      clkHigh = high;
      if (!open) return;
      if (high) {
        if (acking) { ninth = true; return; }
        if (bits < 8) { byte |= (io.level('dio') === 1 ? 1 : 0) << bits; bits++; }
        return;
      }
      if (acking && ninth) { release(); bits = 0; byte = 0; return; }
      if (!acking && bits === 8) {
        take(byte);
        acking = true; ninth = false; chip.acks++;
        io.drive('dio', 0);
      }
    });
    io.onPin('dio', (level) => {
      const high = level === 1;
      if (high === dioHigh) return;
      dioHigh = high;
      if (!clkHigh) return;
      if (high) end(); else begin();
    });
    pull();

    const view = () => {
      const ram = chip.ram;
      const segments = new Array(digits);
      const glyphs = new Array(digits);
      const marks = points === 'decimal' ? new Array(digits) : null;
      const mark = wiring.mark;
      let text = '';
      for (let i = 0; i < digits; i++) {
        const s = ram[i];
        const g = GLYPH_LUT[s & 0x7f];
        const lit = wiring.lit(i) && (s & SEG8) !== 0;
        segments[i] = s;
        glyphs[i] = g;
        if (marks) marks[i] = lit;
        text += lit ? g + mark : g;
      }
      const out = { on: chip.on, brightness: chip.pulse, pulse: `${PULSE_SIXTEENTHS[chip.pulse]}/16`, segments, glyphs };
      if (points === 'colon') out.colon = digits > COLON_GRID && (ram[COLON_GRID] & SEG8) !== 0;
      else if (marks) out.dots = marks;
      out.text = text;
      return out;
    };
    let hasPublished = false; let pubOn = false; let pubPulse = -1;
    const pubRam = new Uint8Array(digits);
    return {
      state: () => ({
        ...view(),
        mode: { write: !chip.read, autoIncrement: !chip.fixed, test: chip.test },
        address: 0xc0 + chip.address, writes: chip.writes, acks: chip.acks,
      }),
      publish() {
        const ram = chip.ram;
        let changed = !hasPublished || chip.on !== pubOn || chip.pulse !== pubPulse;
        if (!changed) {
          for (let i = 0; i < digits; i++) if (ram[i] !== pubRam[i]) { changed = true; break; }
        }
        if (!changed) return null;
        hasPublished = true; pubOn = chip.on; pubPulse = chip.pulse;
        for (let i = 0; i < digits; i++) pubRam[i] = ram[i];
        return { kind: 'segments', data: view() };
      },
      power: (on) => {
        powered = on;
        chip = freshChip(); open = false; bits = 0; byte = 0; acking = false; ninth = false; index = 0; follows = null;
        pull();
        clkHigh = io.level('clk') === 1; dioHigh = io.level('dio') === 1;
      },
    };
  },
};
