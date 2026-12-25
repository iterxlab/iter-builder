/**
 * [INPUT]: 依赖 core/errors 的 fail/EXIT，../../world/frame 的 EdgeMeter，../define 的 chipsByParam/oneOf/observe/tiedParam/tiedProblem/tiedAndWired。
 * [OUTPUT]: 对外提供 hBridge（h-bridge 设备定义，chips 是全部变体覆盖的芯片型号，variants 列出每个变体的接线与型号）与 H_BRIDGE_CHIPS（芯片数据表）。
 * [POS]: sim/devices/output 的电机驱动；芯片差异全部是数据：引脚名、内部下拉、未接引脚的接法、真值表。真值表依据
 *        Toshiba TB6612FNG、ST L298、TI DRV8833/DRV8837/L293D、Allegro A4950、Infineon BTS7960（IBT-2 半桥对）、RZ TA6586、HGSEMI/UMW L9110S、
 *        杭州中科微 AT8236、富满 TC1508A/TC1508S、MX1919、海歌 HG7881C、ST L6201、屹晶微 EG2104
 *        公开数据手册；discrete-* 是没有驱动芯片的分立 MOS 板，依据商品页真值表。没有拿到真值表的板（BTN7971B 双半桥板、带输入反相器的 EG2104 板、单路两输入分立板）不收。l298p-dir-pwm 和 l293dd-dir-pwm 是双通道芯片加板上反相器的 DIR/PWM 接法。每路输出由输入电平查表得到
 *        forward（OUT1 高 OUT2 低）/ reverse / brake（两端接同一电源轨，短路制动）/ coast（高阻），占空比与频率由“驱动态”的边沿计量得出，
 *        因此 EN 上的 PWM、TB6612 的 PWM 脚、DRV8833 的 IN1 PWM（快衰减）与 IN2 PWM（慢衰减）都用同一套计算。
 *        输出脚可选接：按同一真值表逐边沿驱动逻辑电平，forward = (1, 0)、reverse = (0, 1)、brake = 两端在同一轨、coast = 高阻；
 *        边沿带输入的理想时刻，接虚拟网再接 dc-motor。
 *        只建逻辑：输出电压、电流、死区与续流不建模。
 *        真值表的角色是数据（in1/in2/en、dir/pwm、en1/en2 与整片的 enable），在模块加载时编成“角色序号 + 电平”的平铺数组，
 *        边沿路径只按序号比较、不分配；仍按原行序取首个匹配项。半桥各自使能（BTS7960）时一端高阻、一端驱动的行如实输出单端电平，方向记 coast。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fail, EXIT } from '../../../core/errors.mjs';
import { EdgeMeter } from '../../world/frame.mjs';
import { chipsByParam, oneOf, observe, tiedAndWired, tiedParam, tiedProblem } from '../define.mjs';

/*
 * chips：逐条对照规格书后由该变体覆盖的芯片型号（宿主按 identity.chip 映射；同一型号有多个变体时按板上的控制针区分，见 l298p-dir-pwm）；
 * channels：每一路的角色 → 引脚名（角色名就是 table 的列名）；enable：整片使能脚（table 的 enable 列）；optional：可不接的引脚及其固定电平（模块上的接法）；
 * pulldown：输入脚有片内下拉（悬空读作 0）；unverified：没有公开资料核对的那部分行为，随 variants 导出；table：从上到下第一条匹配的行生效，行里没写的角色不参与比较，都不匹配时输出高阻。
 */
const COAST_WHEN_BOTH_LOW = [
  { in1: 0, in2: 0, out: 'coast' },
  { in1: 0, in2: 1, out: 'reverse' },
  { in1: 1, in2: 0, out: 'forward' },
  { in1: 1, in2: 1, out: 'brake' },
];

/* 两个半桥各跟随自己的输入，使能低时全部关断 */
const ENABLED_HALF_BRIDGES = [
  { en: 0, out: 'coast' },
  { en: 1, in1: 0, in2: 0, out: 'brake' },
  { en: 1, in1: 0, in2: 1, out: 'reverse' },
  { en: 1, in1: 1, in2: 0, out: 'forward' },
  { en: 1, in1: 1, in2: 1, out: 'brakeHigh' },
];

/* 双路、每路两输入的小板：in1/in2 → out1/out2，in3/in4 → out3/out4 */
const FOUR_INPUT = {
  channels: { a: { in1: 'in1', in2: 'in2' }, b: { in1: 'in3', in2: 'in4' } },
  outputs: { a: ['out1', 'out2'], b: ['out3', 'out4'] }, optional: {},
};

// 方向控制板的反相器给两只桥臂互补信号，PWM 接使能脚。
// L298P (HW-172) 与 L293DD (NodeMCU) 仅共用这套逻辑，不共享芯片或供电数据。
const directionEnable = (chip) => ({
  chips: [chip],
  channels: { a: { dir: 'dira', pwm: 'pwma' }, b: { dir: 'dirb', pwm: 'pwmb' } },
  outputs: { a: ['out1', 'out2'], b: ['out3', 'out4'] },
  optional: {}, pulldown: false,
  table: [
    { pwm: 0, out: 'coast' },
    { pwm: 1, dir: 1, out: 'forward' },
    { pwm: 1, dir: 0, out: 'reverse' },
  ],
});

export const H_BRIDGE_CHIPS = {
  /* TB6612FNG：IN1/IN2/PWM + STBY；PWM 低电平时短路制动；STBY 低为待机（输出关断）；输入有 200 kΩ 下拉。STBY 不接视为接 VCC */
  tb6612fng: {
    chips: ['TB6612FNG'],
    channels: { a: { in1: 'ain1', in2: 'ain2', en: 'pwma' }, b: { in1: 'bin1', in2: 'bin2', en: 'pwmb' } },
    outputs: { a: ['ao1', 'ao2'], b: ['bo1', 'bo2'] },
    enable: 'stby', optional: { stby: 1 }, pulldown: true,
    table: [
      { enable: 0, out: 'coast' },
      { in1: 1, in2: 1, out: 'brake' },
      { in1: 0, in2: 1, en: 1, out: 'reverse' },
      { in1: 0, in2: 1, en: 0, out: 'brake' },
      { in1: 1, in2: 0, en: 1, out: 'forward' },
      { in1: 1, in2: 0, en: 0, out: 'brake' },
      { in1: 0, in2: 0, out: 'coast' },
    ],
  },
  /* L298N / L298P（ST L298 数据手册：Multiwatt15 与 PowerSO20 两种封装，同一逻辑）：Ven=L 自由停转；Ven=H 时 C=H D=L 正转、C=L D=H 反转、C=D 快速制动。模块上 ENA/ENB 有跳线帽接 5 V，不接视为高；输入没有片内上下拉 */
  l298n: {
    chips: ['L298N', 'L298P'],
    channels: { a: { in1: 'in1', in2: 'in2', en: 'ena' }, b: { in1: 'in3', in2: 'in4', en: 'enb' } },
    outputs: { a: ['out1', 'out2'], b: ['out3', 'out4'] },
    optional: { ena: 1, enb: 1 }, pulldown: false,
    table: [
      { en: 0, out: 'coast' },
      { en: 1, in1: 1, in2: 0, out: 'forward' },
      { en: 1, in1: 0, in2: 1, out: 'reverse' },
      { en: 1, in1: 1, in2: 1, out: 'brake' },
      { en: 1, in1: 0, in2: 0, out: 'brake' },
    ],
  },
  /* DRV8833：00 高阻（快衰减）、01 反转、10 正转、11 制动（慢衰减）；nSLEEP 低为睡眠。输入有片内下拉；常见模块把 nSLEEP 上拉，不接视为高 */
  drv8833: {
    chips: ['DRV8833'],
    channels: { a: { in1: 'ain1', in2: 'ain2' }, b: { in1: 'bin1', in2: 'bin2' } },
    outputs: { a: ['aout1', 'aout2'], b: ['bout1', 'bout2'] },
    enable: 'nsleep', optional: { nsleep: 1 }, pulldown: true,
    table: [
      { enable: 0, out: 'coast' },
      { in1: 0, in2: 0, out: 'coast' },
      { in1: 0, in2: 1, out: 'reverse' },
      { in1: 1, in2: 0, out: 'forward' },
      { in1: 1, in2: 1, out: 'brake' },
    ],
  },
  /* RZ TA6586 (2011.7, p. 1): a single bridge, with two package pins per output. */
  ta6586: {
    chips: ['TA6586'],
    channels: { a: { in1: 'fi', in2: 'bi' } },
    outputs: { a: ['fo', 'bo'] },
    optional: {}, pulldown: false,
    table: COAST_WHEN_BOTH_LOW,
  },
  /* TI L293D (SLRS008D §5 and §8.4): EN low releases its pair; EN high passes each input to its output. */
  l293d: {
    chips: ['L293D'],
    channels: { a: { in1: '1a', in2: '2a', en: '12en' }, b: { in1: '3a', in2: '4a', en: '34en' } },
    outputs: { a: ['1y', '2y'], b: ['3y', '4y'] },
    optional: {}, pulldown: false,
    table: [
      { en: 0, out: 'coast' },
      { en: 1, in1: 0, in2: 0, out: 'brake' },
      { en: 1, in1: 0, in2: 1, out: 'reverse' },
      { en: 1, in1: 1, in2: 0, out: 'forward' },
      { en: 1, in1: 1, in2: 1, out: 'brakeHigh' },
    ],
  },
  /* HGSEMI L9110S (p. 3) and UMW L9110S (p. 3) share pin names, not stop states. */
  'l9110s-hgsemi': {
    chips: ['L9110S'],
    channels: { a: { in1: 'ia', in2: 'ib' } },
    outputs: { a: ['oa', 'ob'] },
    optional: {}, pulldown: false,
    table: COAST_WHEN_BOTH_LOW,
  },
  'l9110s-umw': {
    chips: ['L9110S'],
    channels: { a: { in1: 'ia', in2: 'ib' } },
    outputs: { a: ['oa', 'ob'] },
    optional: {}, pulldown: false,
    table: [
      { in1: 0, in2: 0, out: 'brake' },
      { in1: 0, in2: 1, out: 'reverse' },
      { in1: 1, in2: 0, out: 'forward' },
      { in1: 1, in2: 1, out: 'brakeHigh' },
    ],
  },
  /* TI DRV8837 (SLVSBA4F, Table 7-1): nSLEEP=0 -> Z/Z coast; 00 coast, 01 reverse, 10 forward, 11 brake (L/L).
     Section 5 Pin Functions: IN1, IN2 and nSLEEP have internal pulldowns, so an nSLEEP left unconnected keeps the bridge asleep (coast). */
  drv8837: {
    chips: ['DRV8837'],
    channels: { a: { in1: 'in1', in2: 'in2' } },
    outputs: { a: ['out1', 'out2'] },
    enable: 'nsleep', optional: { nsleep: 0 }, pulldown: true,
    table: [
      { enable: 0, out: 'coast' },
      ...COAST_WHEN_BOTH_LOW,
    ],
  },
  /* Allegro A4950 (A4950-DS Rev. 7, PWM Control Truth Table, load current below the VREF trip): 01 reverse, 10 forward,
     11 brake (slow decay, L/L), 00 coast (Z/Z; low-power standby after 1 ms). Logic inputs have pull-down resistance R_LOGIC(PD).
     The current-limit chop (10 x VS > VREF rows) is not modelled. */
  a4950: {
    chips: ['A4950'],
    channels: { a: { in1: 'ain1', in2: 'ain2' }, b: { in1: 'bin1', in2: 'bin2' } },
    outputs: { a: ['aout1', 'aout2'], b: ['bout1', 'bout2'] },
    optional: {}, pulldown: true,
    table: COAST_WHEN_BOTH_LOW,
  },
  /* IBT-2 board: two Infineon BTS7960 / BTN7960 half bridges (BTS 7960 Data Sheet Rev. 1.1, 4.4.1 and the 4.4.5 truth table, normal
     operation: INH=0 -> both switches off, output tri-state; INH=1, IN=0 -> low side on; INH=1, IN=1 -> high side on). RPWM/R_EN drive the
     M+ half, LPWM/L_EN the M- half (Handson Technology IBT-2 user guide pin table). The guide wires R_EN and L_EN to 5 V, so a pin not wired
     to the MCU is tied high. With one half disabled the motor has no current path (coast) while the enabled half still drives its terminal. */
  btn7960: {
    chips: ['BTN7960', 'BTS7960'],
    channels: { a: { in1: 'rpwm', in2: 'lpwm', en1: 'r_en', en2: 'l_en' } },
    outputs: { a: ['mplus', 'mminus'] },
    optional: { r_en: 1, l_en: 1 }, pulldown: false,
    table: [
      { en1: 1, en2: 1, in1: 1, in2: 0, out: 'forward' },
      { en1: 1, en2: 1, in1: 0, in2: 1, out: 'reverse' },
      { en1: 1, en2: 1, in1: 0, in2: 0, out: 'brake' },
      { en1: 1, en2: 1, in1: 1, in2: 1, out: 'brakeHigh' },
      { en1: 1, en2: 0, in1: 1, out: 'onlyFirstHigh' },
      { en1: 1, en2: 0, in1: 0, out: 'onlyFirstLow' },
      { en1: 0, en2: 1, in2: 1, out: 'onlySecondHigh' },
      { en1: 0, en2: 1, in2: 0, out: 'onlySecondLow' },
      { en1: 0, en2: 0, out: 'coast' },
    ],
  },
  /* 杭州中科微 AT8236（AT8236-S409-V1.1）第 5 页 H-bridge Control Logic Table：00 Z/Z、IN1 高 OUT1 高、IN2 高 OUT2 高、11 L/L；第 2 页 IN1/IN2 片内下拉。
     单桥芯片，双路小板用两颗，分 a、b。同页把 IN1 = 1 叫 Reverse，第 2 页又以 OUT1 → OUT2 为正向电流；这里与其余芯片一致，forward = OUT1 高。
     睡眠（00 超过 1 ms，唤醒约 1 ms，第 6 页）、VREF 限流与 AT8236N 的 nFAULT 不建模 */
  at8236: {
    chips: ['AT8236'],
    channels: { a: { in1: 'ain1', in2: 'ain2' }, b: { in1: 'bin1', in2: 'bin2' } },
    outputs: { a: ['aout1', 'aout2'], b: ['bout1', 'bout2'] },
    optional: {}, pulldown: true, table: COAST_WHEN_BOTH_LOW,
  },
  /* 富满 TC1508A（S&CIC2159 Version 1.0）与 TC1508S（S&CIC1061）第 2 页“输入/输出逻辑表”与下拉电阻 1.5 MΩ：INA/INB/INC/IND = in1..in4，OUTA..OUTD = out1..out4 */
  tc1508a: { chips: ['TC1508A', 'TC1508S'], ...FOUR_INPUT, pulldown: true, table: COAST_WHEN_BOTH_LOW },
  /* MX1919 数据手册 Rev1.0（2016-03-30）第 3 页真值表，第 2 页输入下拉 */
  mx1919: { chips: ['MX1919'], ...FOUR_INPUT, pulldown: true, table: COAST_WHEN_BOTH_LOW },
  /* 东莞海歌 HG7881C Ver 1.0 第 1 页 Input truth table：FI/BI → FO/BO，LL 开路、HH 制动（引脚图印 HG7881）。一颗一路，小板用两颗，in1/in2 = FI/BI；手册没写输入下拉 */
  hg7881: { chips: ['HG7881', 'HG7881C'], ...FOUR_INPUT, pulldown: false, table: COAST_WHEN_BOTH_LOW },
  /* ST L6201/L6202/L6203 数据手册第 10 页 Table 1：VEN = H 时两路输入各选本侧的 Source / Sink；VEN = L 四管全关。第 3 页只说 ENABLE 高有效，没有悬空时的取值，所以必须接线或 tied */
  l6201p: {
    chips: ['L6201', 'L6201PS'],
    channels: { a: { in1: 'in1', in2: 'in2', en: 'en' } }, outputs: { a: ['out1', 'out2'] },
    optional: {}, pulldown: false, table: ENABLED_HALF_BRIDGES,
  },
  /* 屹晶微 EG2104 数据手册 V1.1 第 10 页逻辑图与真值表：SD = 1 时 IN 高开上管、低开下管；SD = 0 上下管全关。第 6 页 IN、SD 片内 200 kΩ 下拉，SD 不接就是关断。
     一颗驱动一个半桥，板上两颗共用 SD；死区与自举电容充电不建模 */
  eg2104: {
    chips: ['EG2104'],
    channels: { a: { in1: 'in1', in2: 'in2', en: 'sd' } }, outputs: { a: ['out1', 'out2'] },
    optional: { sd: 0 }, pulldown: true, table: ENABLED_HALF_BRIDGES,
  },
  /* 双路四输入分立 MOS 板（3–18 V、10 A）：依据同规格商品页（sharingwin.com “10A DC Motor Driver Module”）的 Motor Driver Logic Truth Table；未接信号默认 0。没有芯片手册 */
  'discrete-hbridge-2ch': {
    chips: [], ...FOUR_INPUT, pulldown: true, table: COAST_WHEN_BOTH_LOW,
    unverified: 'IN = 0 0 is documented as "Stop", separate from "Brake"; modelled as coast, output state not verified',
  },
  /* 双路带使能分立 MOS 板 XY-160D（6.5–27 V、7 A / 160 W）：依据商品页（qqtrading.com.my “7 Amp / 160W”）的 Control signal logic：00 制动、11 浮空，与 ENA 无关；悬空为高。
     DFRobot DRI0041 手册第 2 页是同一张表，但把没有 PWM 的 ENA 记作低；这里按 XY-160D */
  'discrete-hbridge-en-2ch': {
    chips: [],
    channels: { a: { in1: 'in1', in2: 'in2', en: 'ena1' }, b: { in1: 'in3', in2: 'in4', en: 'ena2' } },
    outputs: { a: ['out1', 'out2'], b: ['out3', 'out4'] },
    optional: { ena1: 1, ena2: 1 }, pulldown: false,
    table: [
      { in1: 0, in2: 0, out: 'brake' },
      { in1: 1, in2: 1, out: 'coast' },
      { in1: 1, in2: 0, en: 1, out: 'forward' },
      { in1: 0, in2: 1, en: 1, out: 'reverse' },
    ],
    unverified: 'the table has no row for ENA = 0 with IN1 and IN2 different (the PWM off phase); modelled as coast',
  },
  'l298p-dir-pwm': directionEnable('L298P'),
  'l293dd-dir-pwm': directionEnable('L293DD'),
};

const ALL_PINS = [...new Set(Object.values(H_BRIDGE_CHIPS).flatMap((c) => [...Object.values(c.channels).flatMap(Object.values), ...(c.enable ? [c.enable] : []), ...Object.values(c.outputs).flat()]))];
/* The external direction is still brake for either shorted rail; only the driven pin levels differ. */
const OUTPUTS = {
  forward: { direction: 'forward', levels: [1, 0] },
  reverse: { direction: 'reverse', levels: [0, 1] },
  brake: { direction: 'brake', levels: [0, 0] },
  brakeHigh: { direction: 'brake', levels: [1, 1] },
  coast: { direction: 'coast', levels: [null, null] },
  /* One half bridge enabled, the other released: no current path through the motor, one terminal still driven. */
  onlyFirstHigh: { direction: 'coast', levels: [1, null] },
  onlyFirstLow: { direction: 'coast', levels: [0, null] },
  onlySecondHigh: { direction: 'coast', levels: [null, 1] },
  onlySecondLow: { direction: 'coast', levels: [null, 0] },
};

/* 模块加载时把每颗芯片的真值表编成平铺数组：roles 是本芯片出现过的全部角色（enable 是整片使能），
   每行 = 角色序号表 + 对应电平表；表里引用了未声明的角色或未知输出是数据错误，加载即失败 */
function compileTable(name, chip) {
  const roles = [...new Set([...Object.values(chip.channels).flatMap(Object.keys), ...(chip.enable ? ['enable'] : [])])];
  const rows = chip.table.map((row) => {
    const terms = Object.entries(row).filter(([key]) => key !== 'out');
    for (const [key] of terms) if (!roles.includes(key)) throw new Error(`h-bridge ${name}: table column "${key}" is not a role of this chip`);
    if (!OUTPUTS[row.out]) throw new Error(`h-bridge ${name}: unknown output "${row.out}"`);
    return { index: terms.map(([key]) => roles.indexOf(key)), value: terms.map(([, v]) => v), out: row.out };
  });
  const lut = new Array(1 << roles.length);
  for (let mask = 0; mask < lut.length; mask++) {
    let winner = 'coast';
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      const idx = row.index;
      const val = row.value;
      let match = true;
      for (let k = 0; k < idx.length; k++) if (((mask >> idx[k]) & 1) !== val[k]) { match = false; break; }
      if (match) { winner = row.out; break; }
    }
    lut[mask] = winner;
  }
  return { roles, rows, lut };
}
const COMPILED = Object.fromEntries(Object.entries(H_BRIDGE_CHIPS).map(([name, chip]) => [name, compileTable(name, chip)]));
const DRIVING = new Set(['forward', 'reverse']);
const invalid = (message, fix) => fail('SIM_CIRCUIT_INVALID', message, { exit: EXIT.USAGE, fix });

/* 一路至少要接一个输入才算用到；用到的路上，除了数据表声明可不接的引脚，都必须接 */
/* 控制输入（各路角色 + 整片使能）：tied 只能接这些脚 */
const inputPins = (chip) => [...Object.values(chip.channels).flatMap(Object.values), ...(chip.enable ? [chip.enable] : [])];

/* tied（define.mjs 的共用参数）：覆盖 optional 的模块默认接法 */
const tiedConflict = ({ chip: name, tied }) => tiedProblem(tied, inputPins(H_BRIDGE_CHIPS[name]), name);

function wiredChannels(io, chip) {
  const { tied } = io.params;
  const doubled = tiedAndWired(io);
  if (doubled.length) throw invalid(`device "${io.id}" (h-bridge ${io.params.chip}): ${doubled.join(', ')} is both wired and tied to a rail`);
  const allowed = new Set([...Object.values(chip.channels).flatMap(Object.values), ...(chip.enable ? [chip.enable] : []), ...Object.values(chip.outputs).flat()]);
  const stray = Object.keys(io.pins).filter((k) => !allowed.has(k));
  if (stray.length) throw invalid(`device "${io.id}" (h-bridge ${io.params.chip}): pin ${stray.join(', ')} does not exist on this chip`, `pins: ${[...allowed].join(', ')}`);
  const used = Object.entries(chip.channels).filter(([, roles]) => Object.values(roles).some((pin) => io.has(pin)));
  if (!used.length) throw invalid(`device "${io.id}" (h-bridge ${io.params.chip}): no channel is wired`, `wire ${Object.values(chip.channels.a).join(', ')}`);
  for (const [name, roles] of used) {
    const missing = Object.values(roles).filter((pin) => !io.has(pin) && tied[pin] === undefined && chip.optional[pin] === undefined);
    if (missing.length) throw invalid(`device "${io.id}" (h-bridge ${io.params.chip}): channel ${name} needs ${missing.join(', ')}`);
  }
  for (const [name, pins] of Object.entries(chip.outputs)) {
    if (pins.some((pin) => io.has(pin)) && !used.some(([u]) => u === name)) throw invalid(`device "${io.id}" (h-bridge ${io.params.chip}): output ${pins.filter((pin) => io.has(pin)).join(', ')} is wired but channel ${name} has no inputs`);
  }
  return used;
}

/* 目录里给每颗芯片列出各路引脚与可不接的引脚，接线方不必读源码 */
const VARIANTS = Object.fromEntries(Object.entries(H_BRIDGE_CHIPS).map(([name, c]) => [name, {
  channels: Object.fromEntries(Object.entries(c.channels).map(([ch, roles]) => [ch, Object.values(roles)])),
  outputs: c.outputs,
  ...(c.enable ? { enable: c.enable } : {}), optional: c.optional,
  ...(c.unverified ? { unverified: c.unverified } : {}),
}]));

export const hBridge = {
  type: 'h-bridge', ...chipsByParam('chip', H_BRIDGE_CHIPS),
  needs: ['gpio-out'], pins: [], optionalPins: ALL_PINS, variants: { by: 'chip', pins: VARIANTS },
  observations: [...new Set(Object.values(H_BRIDGE_CHIPS).flatMap((chip) => Object.keys(chip.channels)))].flatMap((channel) =>
    observe({ object: channel, string: `${channel}.direction`, number: `${channel}.dutyPct ${channel}.frequencyHz` },
      { [`${channel}.dutyPct`]: '%', [`${channel}.frequencyHz`]: 'Hz' })),
  params: {
    chip: oneOf(Object.keys(H_BRIDGE_CHIPS), 'tb6612fng'),
    tied: tiedParam('control inputs strapped to a rail instead of an MCU pin, {pin: 0 | 1}; overrides the variant\'s optional default'),
  },
  checkParams: tiedConflict,
  create(io) {
    const chip = H_BRIDGE_CHIPS[io.params.chip];
    const used = wiredChannels(io, chip);
    let powered = true; let published = null;
    const { tied } = io.params;
    const { roles: chipRoles, rows, lut } = COMPILED[io.params.chip];
    /* 每一路：预计算各角色是否接 MCU 引脚与固定电平，以及输出引脚序号；全部电平为 0/1 时 O(1) 查 lut，悬空才退回逐行匹配 */
    const evaluate = (ch) => {
      const { pins, wired, fixed, levels } = ch;
      let mask = 0;
      let allBinary = true;
      for (let i = 0; i < pins.length; i++) {
        const lv = wired[i] ? io.level(pins[i]) : fixed[i];
        levels[i] = lv;
        if (lv === 0 || lv === 1) mask |= lv << i;
        else allBinary = false;
      }
      if (allBinary) return lut[mask];
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        const idx = row.index;
        const val = row.value;
        let match = true;
        for (let k = 0; k < idx.length; k++) if (levels[idx[k]] !== val[k]) { match = false; break; }
        if (match) return row.out;
      }
      return 'coast';
    };
    const channels = used.map(([name, roles]) => {
      const pins = chipRoles.map((role) => (role === 'enable' ? chip.enable : roles[role]));
      const wired = pins.map((pin) => pin !== undefined && io.has(pin));
      const fixed = pins.map((pin) => (pin === undefined ? undefined : tied[pin] ?? chip.optional[pin]));
      const allOut = chip.outputs[name];
      const outputs = [];
      for (let i = 0; i < allOut.length; i++) if (io.has(allOut[i])) outputs.push({ pin: allOut[i], idx: i });
      return { name, pins, wired, fixed, levels: new Array(chipRoles.length), outputs, out: null, meter: new EdgeMeter(), driving: false, lastDrive: null };
    });
    const outputPins = new Set(Object.values(chip.outputs).flat());
    const driveOutputs = (ch, out, us) => {
      const outs = ch.outputs;
      if (!outs.length || out === ch.out) return;
      ch.out = out;
      const { levels } = OUTPUTS[out];
      for (let i = 0; i < outs.length; i++) io.drive(outs[i].pin, levels[outs[i].idx], us);
    };

    const updateChannels = (list, us) => {
      for (let i = 0; i < list.length; i++) {
        const ch = list[i];
        const out = evaluate(ch);
        driveOutputs(ch, out, us);
        const isDriving = out === 'forward' || out === 'reverse';
        if (isDriving) ch.lastDrive = out;
        if (isDriving !== ch.driving) { ch.driving = isDriving; ch.meter.edge(isDriving ? 1 : 0, us); }
      }
      io.mark();
    };
    for (const pin of Object.keys(io.pins)) {
      if (outputPins.has(pin)) continue;
      if (chip.pulldown) io.wirePull(pin, 0);
      const affected = channels.filter((ch) => ch.pins.includes(pin));
      if (affected.length) io.onPin(pin, (_, us) => updateChannels(affected, us));
    }
    for (const ch of channels) driveOutputs(ch, evaluate(ch), io.nowUs());

    /* 驱动态在 PWM：方向取最近的驱动方向，占空比是驱动态的时间占比；稳态：100 或 0，频率 0 */
    const output = (ch) => {
      if (!powered) return { direction: 'coast', dutyPct: 0, frequencyHz: 0 };
      const now = io.nowUs();
      if (ch.meter.active(now)) return { direction: ch.lastDrive, dutyPct: ch.meter.dutyPct(now), frequencyHz: ch.meter.frequencyHz(now) };
      const out = evaluate(ch);
      return { direction: OUTPUTS[out].direction, dutyPct: DRIVING.has(out) ? 100 : 0, frequencyHz: 0 };
    };
    const state = () => Object.fromEntries(channels.map((ch) => [ch.name, output(ch)]));

    return {
      state,
      publish() {
        const s = state();
        const key = channels.map((ch) => `${s[ch.name].direction}|${Math.round(s[ch.name].dutyPct)}|${Math.round(s[ch.name].frequencyHz)}`).join(',');
        if (key === published) return null;
        published = key;
        return { kind: 'motor', data: s };
      },
      power(on) {
        powered = on;
        for (const ch of channels) { ch.meter.reset(); ch.driving = false; ch.lastDrive = null; ch.out = null; if (on) driveOutputs(ch, evaluate(ch), io.nowUs()); }
        io.mark();
      },
    };
  },
};
