/**
 * [INPUT]: 依赖 ../define 的 int、oneOf、observe；./tm1637 的 glyph（七段字形表）。协议依据 Titan Micro《Special circuit for LED drive control TM1650》V2.1（英文版）
 *          与《LED 驱动控制专用电路 TM1650》V2.2（中文版）：第五章通信时序、第五章 7 读键时序与键码表、第五章（指令说明）1–6 节。
 * [OUTPUT]: 对外提供 tm1650 设备定义（四位数码管驱动 + 4×7 键盘扫描，两线 CLK/DAT，类 I2C 应答，经主控的 I2C 总线访问）。
 * [POS]: sim/devices/display 的数码管驱动；TM1650 的“命令字节”就是 I2C 地址字节：写 48H（7 位 0x24）后跟系统参数，写 68H/6AH/6CH/6EH（0x34..0x37）后跟 DIG1..DIG4 显示数据，
 *        读 0100_1XX1（49H/4BH/4DH/4FH = 0x24..0x27 读）返回一字节键码（指令说明 1 节；第 7 节图 5 的读键时序）。每字节应答（第五章 2 节）。
 *        系统参数（指令说明 2 节）：B6..B4 亮度（000 = 8 级，001..111 = 1..7 级），B3 = 1 七段模式，B2 = 1 待机，B0 = 1 开显示；B7、B1 无定义。
 *        待机时芯片停止工作、显存不变（5 节）；开显示且非待机时 DIG1..4 扫描（6 节）。七段模式下 DP/KP 作按键标志：开显示时无键为高，有键按下为低，读键码（或关显示）后回高（4 节）。
 *        键码（第 7 节表）：P7 恒 0、P2 恒 1、P1P0 = 列（DIG1..4 → 00..11）、P5P4P3 = 行（KI1..KI7 → 000..110，KI1+KI2 组合 → 111）、P6 = 1 按下 / 0 松开；
 *        上电初值 0010_1110B（2EH）；松开后“通常”是同一键码去掉 P6（手册说也可能是其他小于 40H 的值，本模型取同一键码去掉 P6 的写法）。
 *        读键要求芯片在扫描（开显示）状态（第 7 节注）：关显示或待机时键盘不扫描，键码保持上一次的值。两次扫描一致才算有效（≥ 2 个键扫周期，典型 40 ms），
 *        本模型键在动作时刻立即生效，不建模去抖时长；同一 DIG 下 KI1+KI2 优先、多键同时取最小键码、不同时取先按的（键码表下注）只建模单键与 KI1+KI2 组合。
 *        不建模：写 0x25..0x27（4AH/4CH/4EH，手册没有定义的写命令）——照常应答并计 unmodeled；显示扫描与亮度的电流波形；按键唤醒待机（5 节 2）。
 *        显存与系统参数的上电值手册没写，按最少假设：显存全 0、系统参数 00H（显示关）。
 *        模块接线是参数：digits 用到的位数，points 是 DP 段的接法（decimal = 每位小数点，colon = DIG2 的 DP 接冒号，none = 不接）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { int, oneOf, observe } from '../define.mjs';
import { glyph } from './tm1637.mjs';

const DIGITS = 4;
const SYSTEM = 0x24; // 48H >> 1
const DISPLAY = 0x34; // 68H >> 1
const INITIAL_KEY = 0x2e;
const DP = 0x80;
const POINTS = {
  decimal: { lit: () => true, mark: '.' },
  colon: { lit: (i) => i === 1, mark: ':' },
  none: { lit: () => false, mark: '' },
};
const KI = ['1', '2', '3', '4', '5', '6', '7', '1+2'];

/* 键码：P6 按下标志、P5P4P3 行、P2 恒 1、P1P0 列 */
const keyCode = (dig, ki, pressed) => (pressed ? 0x40 : 0) | (KI.indexOf(String(ki)) << 3) | 0x04 | (dig - 1);

const keyProblem = (a) => {
  if (!Number.isInteger(a.dig) || a.dig < 1 || a.dig > 4) return `"dig" must be 1..4 (the DIG line the key connects to), got ${JSON.stringify(a.dig)}`;
  if (!KI.includes(String(a.ki))) return `"ki" must be one of ${KI.join(', ')} (the KI line; "1+2" is the KI1+KI2 combination), got ${JSON.stringify(a.ki)}`;
  return null;
};

const fresh = () => ({ ram: new Array(DIGITS).fill(0), system: 0, key: INITIAL_KEY, flag: false, writes: 0, keyReads: 0 });

export const tm1650 = {
  type: 'tm1650', chips: ['TM1650'], needs: ['i2c'], pins: ['sda', 'scl'], optionalPins: ['kp'],
  observations: observe({boolean: 'on standby sevenSegment keyFlag', number: 'brightness level key writes keyReads unmodeled', string: 'text', array: 'segments glyphs dots'}),
  params: { digits: int(1, DIGITS, 4), points: oneOf(Object.keys(POINTS), 'decimal') },
  actions: ['press', 'release'],
  validate: { press: keyProblem, release: keyProblem },
  create(io) {
    const { digits, points } = io.params;
    const wiring = POINTS[points];
    const hasKp = io.has('kp');
    let chip = fresh(); let unmodeled = 0; let first = true;
    const on = () => Boolean(chip.system & 1);
    const standby = () => Boolean(chip.system & 4);
    const scanning = () => on() && !standby();
    const seven = () => Boolean(chip.system & 8);
    /* 4 节：七段模式开显示时 DP/KP 是按键标志（低 = 有键），否则是段输出（不在此建模电平） */
    const driveFlag = () => { if (hasKp) io.drive('kp', seven() && scanning() ? (chip.flag ? 0 : 1) : null); };

    const attach = (address, which) => io.i2c(address, {
      begin: () => { first = true; },
      write(byte) {
        /* 手册只定义了“命令 + 一字节”：48H 之外的写命令、同一事务里第二个及以后的字节都没有定义 */
        const undefinedWrite = (which === 'system' && address !== SYSTEM) ? 'write command not defined by the datasheet' : !first ? 'more than one data byte after a command' : null;
        if (undefinedWrite) {
          unmodeled++; io.emit('unmodeled', { reason: `TM1650 ${undefinedWrite}`, command: address << 1 });
        } else if (which === 'system') {
          chip.system = byte; if (!scanning()) chip.flag = false; driveFlag();
        } else {
          chip.ram[address - DISPLAY] = byte; chip.writes++;
        }
        first = false;
        io.mark();
        return true;
      },
      read() {
        chip.keyReads++;
        const code = chip.key;
        if (chip.flag) { chip.flag = false; driveFlag(); }
        return code;
      },
    });
    for (let i = 0; i < 4; i++) attach(SYSTEM + i, 'system');
    for (let i = 0; i < DIGITS; i++) attach(DISPLAY + i, 'display');

    const view = () => {
      const ram = chip.ram;
      const isSeven = (chip.system & 8) !== 0;
      const segments = new Array(digits);
      const glyphs = new Array(digits);
      const marks = points === 'none' ? null : new Array(digits);
      const mark = wiring.mark;
      let text = '';
      for (let i = 0; i < digits; i++) {
        const s = ram[i];
        const g = glyph(s);
        const lit = !isSeven && wiring.lit(i) && (s & DP) !== 0;
        segments[i] = s;
        glyphs[i] = g;
        if (marks) marks[i] = lit;
        text += lit ? g + mark : g;
      }
      const level = (chip.system >> 4) & 7;
      const out = { on: (chip.system & 1) !== 0, standby: (chip.system & 4) !== 0, sevenSegment: isSeven, brightness: level, level: level === 0 ? 8 : level, segments, glyphs };
      if (marks) out.dots = marks;
      out.text = text;
      return out;
    };
    let hasPublished = false; let pubSys = -1;
    const pubRam = new Uint8Array(digits);
    const setKey = ({ dig, ki }, pressed) => {
      if (!scanning()) return;
      chip.key = keyCode(dig, ki, pressed);
      if (pressed) chip.flag = true;
      driveFlag();
      io.emit(pressed ? 'press' : 'release', { dig, ki: String(ki), key: chip.key });
    };
    return {
      state: () => ({ ...view(), key: chip.key, keyFlag: chip.flag, writes: chip.writes, keyReads: chip.keyReads, unmodeled }),
      publish() {
        const ram = chip.ram;
        const sys = chip.system & 0x7d;
        let changed = !hasPublished || sys !== pubSys;
        if (!changed) {
          for (let i = 0; i < digits; i++) if (ram[i] !== pubRam[i]) { changed = true; break; }
        }
        if (!changed) return null;
        hasPublished = true; pubSys = sys;
        for (let i = 0; i < digits; i++) pubRam[i] = ram[i];
        return { kind: 'segments', data: view() };
      },
      power: (powered) => { chip = fresh(); if (powered) driveFlag(); },
      actions: { press: (a) => setKey(a, true), release: (a) => setKey(a, false) },
    };
  },
};
