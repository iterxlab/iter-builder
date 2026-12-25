/**
 * [INPUT]: 依赖 core/errors 的 fail/EXIT，../define 的 chipsByParam/oneOf/observe/tiedParam/tiedProblem/tiedAndWired，../../world/frame 的 EdgeMeter。
 * [OUTPUT]: 对外提供 stepperDriver（stepper-driver 设备定义）与 STEPPER_CHIPS（芯片数据表）。
 * [POS]: sim/devices/output 的步进电机驱动（STEP/DIR 接口）；只建逻辑：STEP 上升沿在使能、未睡眠、未复位时前进一个微步，
 *        DIR 决定方向，MS 脚的电平按芯片表决定细分。位置、步数与步频都按 STEP 边沿计量；线圈电流、失步与负载不建模。
 *        芯片差异全部是数据（STEPPER_CHIPS），各条注明数据手册；接线键名统一：mode 脚 ms1..ms3（DRV8825 MODE0..2、TB67S109 DMODE0..2、TB6560 M1/M2、TB6600 M1..M3、LV8729 MD1..MD3、TMC MS1/MS2），
 *        en（ENABLE / ENN / EN / OE）、sleep（SLEEP / STDBY / SLP / ST）、reset（RESET / RST）。
 *        控制脚各有“起作用的电平”（enableOn / sleepOn / resetOn）；脚不接时按载板常见接法视为使能、唤醒、不复位；接了但悬空时取片内上下拉给出的电平（controlFloating），
 *        片内没有上下拉的（TMC220x 的 ENN）悬空同样按载板接法。
 *        tied（与 h-bridge 同一参数，define.mjs）声明没接 MCU、接在电源轨上的控制脚与 mode 脚（载板跳线，如 CNC 扩展板的 MS1..MS3 跳帽、EN 接 GND），
 *        覆盖不接时的载板接法与 mode 脚的片内上下拉；只能是该芯片有的脚，同一脚不能既接线又 tied。
 *        direction 'forward' 是数据手册的正方向（forwardDir 是此时 DIR 的电平）：A4988/DRV8825 沿用 DIR 高；TMC220x“DIR 低时微步计数增加”；
 *        TB67S109 CW/CCW 高 = CW；TB6560、TB6600 CW/CCW 低 = CW（手册只写 CW/CCW，把 CW 记作 forward 是本模型的约定）。电机实际转向取决于接线，模型不声明。
 *        脚的电平按谁算：tb67s109、tb6560、tb6600 是芯片脚的电平，小板或光耦驱动盒在中间反相的，由接线方先换算；a3967 是 EasyDriver 小板的脚（板上不反相）；
 *        lv8729 是 A4988 脚位小板的脚，没有公开资料能核对的脚写在芯片表的 unverified 里，用到时随 state.unverified 报出。
 *        细分表里的 0 表示待机（TB67S109 DMODE = LLL）：不计步、enabled 与 standby 标出。插值（TMC 的 256 细分插值、ATD5833 的“插值”档）不改变每个 STEP 的微步数，不建模。
 *        STEP 双边沿（TMC CHOPCONF.dedge）只能经 UART 设置，独立 STEP/DIR 模式下为单边沿；UART 寄存器接口不建模。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { EdgeMeter } from '../../world/frame.mjs';
import { fail, EXIT } from '../../../core/errors.mjs';
import { chipsByParam, oneOf, observe, tiedAndWired, tiedParam, tiedProblem } from '../define.mjs';

/* 芯片数据：chips 是覆盖的芯片型号；mode 是参与细分选择的脚（按键名顺序拼键），floating 是这些脚悬空时的电平（'z' = 片内同时上下拉的第三态），
   microsteps 是电平串 → 每整步微步数（0 = 待机，表外 = 数据手册未定义）；enableOn / sleepOn / resetOn 是控制脚起作用的电平（null = 没有这只脚的功能）；
   controlFloating 是控制脚悬空时的电平（缺省或 null = 无片内上下拉，按载板接法）；forwardDir 是正方向时 DIR 的电平；
   unverified 是没有公开资料核对的脚 → 说明 */
const A4988_LIKE = { mode: ['ms1', 'ms2', 'ms3'], floating: { ms1: 0, ms2: 0, ms3: 0 }, enableOn: 0, sleepOn: 0, resetOn: 0, controlFloating: {}, forwardDir: 1 };
const TMC = { mode: ['ms1', 'ms2'], floating: { ms1: 0, ms2: 0 }, enableOn: 0, sleepOn: null, resetOn: null, controlFloating: {}, forwardDir: 0 };
export const STEPPER_CHIPS = {
  /* Allegro A4988 Table 1：MS1 MS2 MS3 = L L L 全步、H L L 1/2、L H L 1/4、H H L 1/8、H H H 1/16，其余组合未定义；MS1/MS3 片内 100 kΩ、MS2 50 kΩ 下拉；
     ENABLE、SLEEP、RESET 低有效。禾润 HR4988（HR4988-S402-V1.2，2020.03）同一细分表、同样的 100/50/100 kΩ 下拉与低有效控制脚 */
  a4988: { chips: ['A4988', 'HR4988'], ...A4988_LIKE, microsteps: { '000': 1, '100': 2, '010': 4, '110': 8, '111': 16 } },
  /* TI DRV8825 Table 1：MODE2 MODE1 MODE0 = 000 全步、001 1/2、010 1/4、011 1/8、100 1/16、101/110/111 1/32（这里按 MODE0 MODE1 MODE2 的顺序写键）；片内 100 kΩ 下拉 */
  drv8825: { chips: ['DRV8825'], ...A4988_LIKE, microsteps: { '000': 1, '100': 2, '010': 4, '110': 8, '001': 16, '101': 32, '011': 32, '111': 32 } },
  /* ADI/Trinamic TMC2202/TMC2208/TMC2224 数据手册 Rev 1.14（2023-02-16）独立 STEP/DIR 模式：MS2,MS1 = 00 1/8、01 1/2、10 1/4、11 1/16（键按 MS1 MS2 写），
     MS1/MS2 片内约 166 kΩ 下拉（悬空 1/8）；ENN 高关断功率级、无片内上下拉；没有 SLEEP/RESET 脚 */
  tmc2208: { chips: ['TMC2208', 'TMC2202'], ...TMC, microsteps: { '00': 8, '10': 2, '01': 4, '11': 16 } },
  /* 同一手册的 TMC2224 与 TMC2225 数据手册 Rev 1.14（2022-05-25）：00 1/4、01 1/8、10 1/16、11 1/32（悬空 1/4） */
  tmc2224: { chips: ['TMC2224', 'TMC2225'], ...TMC, microsteps: { '00': 4, '10': 8, '01': 16, '11': 32 } },
  /* TMC2209 数据手册 Rev 1.09（2023-02-16）：MS2,MS1 = 00 1/8、01 1/32、10 1/64、11 1/16（手册标“与 TMC2208 不同”）；TMC2226 同表（Rev 1.10）；
     STDBY 高进入低功耗待机（片内下拉）。MS1/MS2 兼作 UART 地址，UART 不建模 */
  tmc2209: { chips: ['TMC2209', 'TMC2226'], ...TMC, sleepOn: 1, controlFloating: { sleep: 0 }, microsteps: { '00': 8, '10': 32, '01': 64, '11': 16 } },
  /* 杭州中科微 ATD5833（ATD5833-S402-V1.0，2020.05，与 TMC2208 同引脚）：MS1/MS2 片内同时上下拉，三态；MS2\MS1 = GND 行 1、2、2（悬空，插值），VCC 行 4、16、4，悬空行 16、4、16；
     悬空默认 16 细分插值；EN 低使能、高关断、悬空使能（半流保持）；SLP 高待机（下拉）；手册没写 DIR 的方向，forward 记 DIR 高 */
  atd5833: { chips: ['ATD5833'], mode: ['ms1', 'ms2'], floating: { ms1: 'z', ms2: 'z' }, enableOn: 0, sleepOn: 1, resetOn: null, controlFloating: { en: 0, sleep: 0 }, forwardDir: 1,
    microsteps: { '00': 1, '10': 2, 'z0': 2, '01': 4, '11': 16, 'z1': 4, '0z': 16, '1z': 4, 'zz': 16 } },
  /* 东芝 TB67S109AFTG 数据手册（2014-04-07）：DMODE0,1,2 = LLL 待机、LLH 全步、LHL 1/2(A)、LHH 1/4、HLL 1/2(B)、HLH 1/8、HHL 1/16、HHH 1/32；输入片内约 100 kΩ 下拉（悬空 = 待机）；
     ENABLE 高 = 输出开、低 = 高阻；RESET 高 = 电角回初始（高有效）；CLK 上升沿走一步；CW/CCW 高 = CW */
  tb67s109: { chips: ['TB67S109AFTG', 'TB67S109'], mode: ['ms1', 'ms2', 'ms3'], floating: { ms1: 0, ms2: 0, ms3: 0 }, enableOn: 1, sleepOn: null, resetOn: 1,
    controlFloating: { en: 0, reset: 0 }, forwardDir: 1, microsteps: { '000': 0, '001': 1, '010': 2, '011': 4, '100': 2, '101': 8, '110': 16, '111': 32 } },
  /* 东芝 TB6560AHQ 数据手册（2014-10-01）：M2 M1 = LL 两相（全步）、LH 1-2 相（1/2）、HH 2W1-2（1/8）、HL 4W1-2（1/16）（键按 M1 M2 写）；全部控制输入片内下拉（约 90 kΩ，手册写默认两相）；
     ENABLE 高使能、低全部输出关；RESET 低 = 初始态；CLK 上升沿；CW/CCW 低 = CW。光耦隔离的 TB6560 驱动板输入极性取决于板上光耦接法，不由芯片决定 */
  tb6560: { chips: ['TB6560AHQ', 'TB6560'], mode: ['ms1', 'ms2'], floating: { ms1: 0, ms2: 0 }, enableOn: 1, sleepOn: null, resetOn: 0,
    controlFloating: { en: 0, reset: 0 }, forwardDir: 0, microsteps: { '00': 1, '10': 2, '11': 8, '01': 16 } },
  /* Allegro A3967 数据手册第 3 页 Table 1：MS1 MS2 = LL 全步、HL 1/2、LH 1/4、HH 1/8；第 5、6 页：RESET、ENABLE、SLEEP 低有效；第 9 页起各步序图以 DIR = H 为准，记作 forward。
     手册没写片内上下拉；EasyDriver v4.5 原理图（Brian Schmalz / SparkFun，2014-12-18）上 MS1、MS2、SLEEP、RESET 各经 10 kΩ 上拉、ENABLE 下拉，所以不接就是 1/8、使能 */
  a3967: { chips: ['A3967', 'A3967SLB'], mode: ['ms1', 'ms2'], floating: { ms1: 1, ms2: 1 }, enableOn: 0, sleepOn: 0, resetOn: 0,
    controlFloating: {}, forwardDir: 1, microsteps: { '00': 1, '10': 2, '01': 4, '11': 8 } },
  /* 东芝 TB6600HG 数据手册（2014-01-30）第 5 页：M1 M2 M3 = LLL 待机、LLH 全步、LHL 1/2(A)、LHH 1/2(B)、HLL 1/4、HLH 1/8、HHL 1/16、HHH 待机；
     第 1、2 页：输入脚片内 100 kΩ 下拉，ENABLE 高使能、低全部输出关，RESET 低 = 初始态，CW/CCW 低 = CW */
  tb6600: { chips: ['TB6600', 'TB6600HG'], mode: ['ms1', 'ms2', 'ms3'], floating: { ms1: 0, ms2: 0, ms3: 0 }, enableOn: 1, sleepOn: null, resetOn: 0,
    controlFloating: { en: 0, reset: 0 }, forwardDir: 0, microsteps: { '000': 0, '001': 1, '010': 2, '011': 2, '100': 4, '101': 8, '110': 16, '111': 0 } },
  /* onsemi LV8729V 数据手册（ENA1702D，2014-06）第 10 页：MD1 MD2 MD3 = LLL 两相（全步）、HLL 1/2、LHL 1/4、HHL 1/8、LLH 1/16、HLH 1/32、LHH 1/64、HHH 1/128，ST 低 = 待机；
     第 1 页：输入脚片内下拉；第 11 页：RST 低 = 初始位置。
     芯片脚是 OE 高 = 输出开（第 11 页）、FR 低 = CW（第 12 页），小板的 EN、DIR 有没有反相没有找到原理图。同一脚位的 MKS TB67S109 V1.0 原理图（makerbase-mks/MKS-StepStick-Driver）
     用三极管把 EN 反相成低使能，所以 en、dir 先按 A4988 脚位的惯例算，并用 unverified 说明 */
  lv8729: { chips: ['LV8729', 'LV8729V'], ...A4988_LIKE,
    unverified: {
      en: 'EN is modelled as low = outputs on, as on A4988-pinout carriers; no schematic of an LV8729 carrier was found to confirm it (the chip itself has OE high = on)',
      dir: 'DIR high = forward follows A4988-pinout carriers; not confirmed for an LV8729 carrier (the chip itself has FR low = CW)',
    },
    microsteps: { '000': 1, '100': 2, '010': 4, '110': 8, '001': 16, '101': 32, '011': 64, '111': 128 } },
};

const MODE_PINS = ['ms1', 'ms2', 'ms3'];
/* 可以 tied 的输入：这颗芯片参与细分选择的 mode 脚与它有功能的控制脚 */
const tiedInputs = (chip) => [...chip.mode, 'en', ...(chip.sleepOn !== null ? ['sleep'] : []), ...(chip.resetOn !== null ? ['reset'] : [])];

export const stepperDriver = {
  type: 'stepper-driver', needs: ['gpio-out'], pins: ['step', 'dir'], optionalPins: ['en', 'sleep', 'reset', ...MODE_PINS],
  ...chipsByParam('chip', STEPPER_CHIPS),
  params: {
    chip: oneOf(Object.keys(STEPPER_CHIPS)),
    tied: tiedParam('control or mode inputs strapped to a rail instead of an MCU pin, {pin: 0 | 1} (board jumpers such as MS1..MS3); overrides the unwired default'),
  },
  checkParams: ({ chip, tied }) => tiedProblem(tied, tiedInputs(STEPPER_CHIPS[chip]), chip),
  observations: [
    ...observe(
      { boolean: 'enabled standby', number: 'position steps microsteps stepRateHz lastStepAtMs', string: 'direction' },
      { stepRateHz: 'Hz', lastStepAtMs: 'ms' },
    ),
    { path: 'fullSteps', type: 'number', unit: null },
    { path: 'undefinedMode', type: 'mixed', unit: null },
    { path: 'unverified', type: 'mixed', unit: null },
  ],
  create(io) {
    const chip = STEPPER_CHIPS[io.params.chip];
    const { tied } = io.params;
    const doubled = tiedAndWired(io);
    if (doubled.length) throw fail('SIM_CIRCUIT_INVALID', `device "${io.id}" (stepper-driver ${io.params.chip}): ${doubled.join(', ')} is both wired and tied to a rail`, { exit: EXIT.USAGE });
    const unverified = Object.entries(chip.unverified ?? {}).filter(([key]) => io.has(key) || key in tied).map(([, note]) => note).join('; ') || null;
    let on = true; let position = 0; let steps = 0; let lastStepUs = null; let published = null;
    const meter = new EdgeMeter();

    /* 控制脚此刻的电平：不接时取 tied，没有 tied 为 null（按载板接法）；悬空取片内上下拉（没有上下拉同样按载板接法） */
    const hasEn = io.has('en');
    const hasSleep = io.has('sleep');
    const hasReset = io.has('reset');
    const control = (key, wired) => { if (!wired) return tied[key] ?? null; const level = io.level(key); return level === null ? chip.controlFloating[key] ?? null : level; };
    const active = (key, wired, onLvl) => onLvl !== null && control(key, wired) === onLvl;
    const enableOff = 1 - chip.enableOn;
    const resetHeld = () => active('reset', hasReset, chip.resetOn);
    /* MS/MODE：不接时取 tied，没有 tied 或悬空取片内上下拉 floating */
    const modeKeys = chip.mode;
    const modeWired = modeKeys.map((key) => io.has(key));
    const modeTied = modeKeys.map((key) => tied[key] ?? null);
    const modeFloat = modeKeys.map((key) => chip.floating[key]);
    const modeKey = () => {
      let s = '';
      for (let i = 0; i < modeKeys.length; i++) {
        const level = modeWired[i] ? io.level(modeKeys[i]) : modeTied[i];
        s += level === null ? modeFloat[i] : level;
      }
      return s;
    };
    let cachedTable = chip.microsteps[modeKey()];
    const refreshMode = () => { cachedTable = chip.microsteps[modeKey()]; };
    const table = () => cachedTable;
    const standby = () => cachedTable === 0;
    const microsteps = () => (cachedTable === undefined || cachedTable === 0 ? null : cachedTable);
    const controlsReady = () => on && !active('en', hasEn, enableOff) && !active('sleep', hasSleep, chip.sleepOn) && !resetHeld();
    let ready = controlsReady();
    let dirStep = io.level('dir') === chip.forwardDir ? 1 : -1;
    const refreshReady = () => { ready = controlsReady(); };
    const enabled = () => ready && !standby();
    const direction = () => (dirStep === 1 ? 'forward' : 'reverse');

    let high = io.level('step') === 1;
    io.onPin('step', (level, us) => {
      const was = high; high = level === 1;
      meter.edge(high ? 1 : 0, us);
      if (!high || was || !ready) return;
      const resolution = cachedTable;
      if (resolution === undefined || resolution === 0) return;
      position += dirStep;
      steps++;
      lastStepUs = us;
      io.mark();
    });
    if (hasReset && chip.resetOn !== null) io.onPin('reset', () => { refreshReady(); if (resetHeld()) { position = 0; io.mark(); } });
    io.onPin('dir', (level) => { dirStep = level === chip.forwardDir ? 1 : -1; io.mark(); });
    if (hasEn) io.onPin('en', () => { refreshReady(); io.mark(); });
    if (hasSleep) io.onPin('sleep', () => { refreshReady(); io.mark(); });
    for (const key of MODE_PINS) if (io.has(key)) io.onPin(key, () => { refreshMode(); io.mark(); });

    const state = () => {
      const now = io.nowUs();
      const resolution = microsteps();
      return {
        enabled: enabled(), direction: direction(), microsteps: resolution,
        position, fullSteps: resolution ? position / resolution : null, steps,
        stepRateHz: meter.frequencyHz(now), lastStepAtMs: lastStepUs === null ? null : lastStepUs / 1000,
        standby: standby(), undefinedMode: resolution === null && !standby() ? modeKey() : null, unverified,
      };
    };
    return {
      state,
      publish() {
        const s = state();
        if (meter.active(io.nowUs())) io.mark();
        const key = `${s.enabled}|${s.direction}|${s.microsteps}|${s.position}|${Math.round(s.stepRateHz)}`;
        if (key === published) return null;
        published = key;
        return { kind: 'stepper', data: { enabled: s.enabled, direction: s.direction, microsteps: s.microsteps, position: s.position, stepRateHz: s.stepRateHz } };
      },
      power(power) {
        on = power;
        /* 断电：译码器回到上电初始态，计数从这次上电重新起算（位置是“本次上电以来的微步”，不是机械角度） */
        if (!power) { position = 0; meter.reset(); }
        high = io.level('step') === 1;
        dirStep = io.level('dir') === chip.forwardDir ? 1 : -1;
        refreshReady();
        io.mark();
      },
    };
  },
};
