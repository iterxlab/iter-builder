/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 xl9535、xl9555 两份描述文件（XINLUDA 信路达 16 位 I2C I/O 扩展器），同一 family() 生成，由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的成对寄存器 I/O 扩展器；依据《XL9535, XL9555 Product datasheet》Rev 2.3（2018，www.xinluda.com）：
 *        地址 0100 A2 A1 A0 → 0x20..0x27（9.1 节、表 3/4），不响应广播呼叫；命令字节只在写事务里发送，低三位 B2..B0 选寄存器（9.2.1 节、表 5/6），
 *        读事务从最近一次写入的命令字节开始，之后一直访问同一寄存器直到发新命令字节。
 *        八个寄存器组成四对（输入、输出、极性反转、配置）：写或读完一对里的一个字节，下一个字节落到这一对的另一个寄存器（9.6.1、9.6.2 节，
 *        “先写输出口 1（寄存器 3），下一字节存进输出口 0（寄存器 2）”），一次事务的字节数不限。
 *        复位值（表 9–14）：输出口 FFh、极性反转 00h、配置 FFh（16 脚全为输入）；输入口读的是引脚实际电平，与方向无关（9.2.2 节），写输入口无效；
 *        输出口读回的是输出触发器，不是引脚（9.2.3 节）；极性反转只改输入口读出的数据（9.2.4 节）；配置位 1 = 输入（高阻），0 = 输出（9.2.5 节）。
 *        I/O 结构（9.4 节、图 13、表 2 注 [1]）：图腾柱推挽输出；作输入时 XL9535 为高阻（低电平输入漏电流 −1 µA，6.x 静态特性），
 *        XL9555 每脚内接约 100 kΩ 上拉到 VCC（低电平输入漏电流 −100 µA）。
 *        INT（9.5 节）：开漏、低有效；任一作输入的脚与输入口寄存器（上一次读到的）状态不同即拉低；引脚回到原状态或读了产生中断的那个 8 位口即复位，
 *        两个口各自独立（读口 1 不清口 0 的中断）；作输出的脚不产生中断。
 *        上电复位（9.3 节）：所有寄存器回到默认值。
 *        不建模：tiv/tirst 4 µs 的中断建立与复位延时（6.6 节动态特性）、驱动能力与电流限制；
 *        数据手册没写明的细节按最少假设：9.2.5 节一句“复位后端口为带上拉的输入”与 9.4 节和图 13（上拉只在 XL9555）矛盾，按 9.4 节与漏电流规格取 XL9535 无上拉；
 *        “输入口寄存器状态”取读口那一刻的引脚原始电平（极性反转之前）；上电时以当时的引脚电平作为该状态（不因上电本身报中断）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const bit = (r, n) => [r, ['shr', n], ['and', 1]];
/* 9.2.2 节：输入口读的是引脚电平，与方向无关 */
const port = (p) => [0, ...Array.from({ length: 8 }, (_, n) => ['or', [`pin.p${p}${n}`, ['bool'], ['if', 1 << n, 0]]])];
/* 9.5 节：作输入的脚（配置位 1）与上次读到的口状态不同 → 中断 */
const pending = (p) => [port(p), ['xor', `r.seen${p}`], ['and', `r.config${p}`], ['bool']];
const INTERRUPT = [pending(0), ['or', pending(1)], ['bool']];

function family({ type, chip, chips, pull, leakage }) {
  const pins = { int: { kind: 'digital', drive: [INTERRUPT, ['if', 0, null]] } };
  for (const p of [0, 1]) for (let n = 0; n < 8; n++) {
    pins[`p${p}${n}`] = {
      kind: 'digital',
      /* 9.2.5 / 9.4 节：配置位 0 → 推挽输出，跟随输出触发器；1 → 输入（XL9535 高阻，XL9555 弱上拉） */
      drive: [bit(`r.config${p}`, n), ['if', null, bit(`r.output${p}`, n)]],
      pull: [bit(`r.config${p}`, n), ['if', pull, null]],
    };
  }
  /* 9.6.1 / 9.6.2 节：每对寄存器里，一个字节之后落到另一个 */
  const pair = (at) => ({ next: at ^ 1 });
  return {
    type,
    title: `XINLUDA ${chip} 16-bit I2C I/O expander${pull ? ' (I/O pull-ups)' : ''}`,
    chips,
    datasheet: [{
      name: 'XINLUDA XL9535, XL9555 Product datasheet: 16-bit I2C-bus and SMBus I/O port Expander With Interrupt Output and Configuration Registers',
      version: 'Rev 2.3, 2018', url: 'https://atta.szlcsc.com/upload/public/pdf/source/20221111/F6A27DC517C60CF7BC3ED74C539C74FA.pdf',
      sections: ['Table 1 (ordering information)', 'Table 2 and note [1] (pin functions, totem-pole I/O, XL9555 pull-up)', `Static characteristics (low-level input leakage ${leakage})`,
        '9.1 and Tables 3/4 (device address 0x20..0x27)', '9.2.1 and Tables 5/6 (command byte)', '9.2.2 to 9.2.5 and Tables 7-14 (registers and defaults)',
        '9.3 (power-on reset)', '9.4 and Figure 13 (I/O port)', '9.5 (interrupt output)', '9.6.1 and 9.6.2 (register pairs on write and read)'],
    }],
    address: { default: 0x20, allowed: Array.from({ length: 8 }, (_, i) => 0x20 + i), hint: '0x20 + A2A1A0' },
    registers: {
      output0: { reset: 0xff }, output1: { reset: 0xff }, polarity0: { reset: 0 }, polarity1: { reset: 0 }, config0: { reset: 0xff }, config1: { reset: 0xff },
      /* 中断比较用的“输入口寄存器状态”：上一次读口时的引脚原始电平 */
      seen0: { reset: 0 }, seen1: { reset: 0 },
    },
    pins,
    protocol: 'register',
    pointer: { bytes: 1, wrap: 8 },
    map: [
      { at: 0, register: 'seen0', access: 'r', read: [port(0), ['xor', 'r.polarity0']], onRead: [{ reg: 'seen0', set: port(0) }], ...pair(0) },
      { at: 1, register: 'seen1', access: 'r', read: [port(1), ['xor', 'r.polarity1']], onRead: [{ reg: 'seen1', set: port(1) }], ...pair(1) },
      { at: 2, register: 'output0', ...pair(2) }, { at: 3, register: 'output1', ...pair(3) },
      { at: 4, register: 'polarity0', ...pair(4) }, { at: 5, register: 'polarity1', ...pair(5) },
      { at: 6, register: 'config0', ...pair(6) }, { at: 7, register: 'config1', ...pair(7) },
    ],
    powerUp: [{ reg: 'seen0', set: port(0) }, { reg: 'seen1', set: port(1) }],
    state: {
      port0: port(0), port1: port(1), output0: ['r.output0', ['add', 0]], output1: ['r.output1', ['add', 0]],
      config0: ['r.config0', ['add', 0]], config1: ['r.config1', ['add', 0]], polarity0: ['r.polarity0', ['add', 0]], polarity1: ['r.polarity1', ['add', 0]],
      interrupt: INTERRUPT, writes: 'c.writes', reads: 'c.reads', unmodeled: 'c.unmodeled',
    },
    published: {
      kind: 'output', fields: {
        port0: ['number', 'Sampled P07..P00 pin levels.'], port1: ['number', 'Sampled P17..P10 pin levels.'],
        output0: ['number', 'Output Port 0 flip-flops.'], output1: ['number', 'Output Port 1 flip-flops.'],
        config0: ['number', 'Configuration Port 0 (1 = input).'], config1: ['number', 'Configuration Port 1 (1 = input).'],
        interrupt: ['boolean', 'Active-low INT asserted.'],
      },
    },
  };
}

export const xl9535 = family({ type: 'xl9535', chip: 'XL9535', chips: ['XL9535', 'XL9535D', 'XL9535SS', 'XL9535QF24'], pull: null, leakage: 'XL9535 -1 uA' });
export const xl9555 = family({ type: 'xl9555', chip: 'XL9555', chips: ['XL9555', 'XL9555D', 'XL9555SS', 'XL9555QF24'], pull: 1, leakage: 'XL9555 -100 uA' });
