/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 ina3221 描述文件（TI INA3221 三通道分流/总线电压监视器，I2C），由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的寄存器指针型多通道示例；依据 TI《INA3221 Triple-Channel, High-Side Measurement, Shunt and Bus Voltage Monitor》SBOS576C：
 *        地址由 A0 接 GND/VS/SDA/SCL 决定 0x40..0x43（表 7-1）；寄存器 16 位、先高后低，读事务读最近一次写入的指针所指寄存器（7.5.2 节）。
 *        配置 00h 复位 7127h（表 8-4）：RST、CH1en..CH3en、AVG（1/4/16/64/128/256/512/1024）、VBUSCT/VSHCT（140/204/332/588/1100/2116/4156/8244 µs）、
 *        MODE（000/100 掉电，001/010/011 单次分流/总线/两者，101/110/111 连续）；写配置会中止进行中的转换并按新配置重新开始（8.2.1 节）；RST 等同上电复位（7.3.3 节）。每通道先分流后总线，依次转过启用的通道（7.3.1 节）。
 *        分流电压 01h/03h/05h：40 µV/LSB，补码，数据在 bit14..3（满量程 ±163.84 mV）；总线电压 02h/04h/06h：8 mV/LSB，bit14..3（8.2.2–8.2.7 节）。
 *        平均（7.4.1 节、图 7-5）：每次新采样与输出寄存器之差除以 AVG 再加回输出寄存器——是一阶递推滤波，不是分块平均；AVG = 1 时输出即采样。
 *        一轮时间 = 启用通道数 × (分流 CT + 总线 CT)（7.4.2.1 节），只测分流或只测总线时只算对应的 CT。
 *        临界限值 07h/09h/0Bh 与单次转换的分流电压比较，警告限值 08h/0Ah/0Ch 与平均后的比较（7.3.2.1–7.3.2.2 节），复位 7FF8h（8.2.8–8.2.13 节）；
 *        分流和 0Dh = SCC 选中通道的单次分流电压之和（bit14..1，40 µV/LSB），和限值 0Eh 复位 7FFEh（8.2.14–8.2.15 节）。
 *        Mask/Enable 0Fh 复位 0002h（8.2.16 节）：SCC1..3、WEN、CEN 可写；CF1..3、SF、WF1..3 越限置位、读该寄存器清除；
 *        CVRF 一轮转换全部完成置位，写配置（掉电模式除外）或读该寄存器清除；TCF 复位为 1。PV 上下限 10h/11h 复位 2710h/2328h；厂商 ID FEh = 5449h、芯片 ID FFh = 3220h。
 *        物理量：每通道总线电压 volts1..3（0..26 V，手册最大输入）与电流 amps1..3；常量参数 ohms1..3 是分流电阻，分流电压 = 电流 × 电阻。
 *        数据手册没写的按最少假设：一轮里各信号在这一轮结束时一起更新（不分先后），采样取结束时刻的输入；递推平均的中间值不舍入，输出寄存器按 LSB 四舍五入；
 *        码值按 LSB 四舍五入后钳进满量程；单次模式做一轮；没有启用通道或掉电时不转换。
 *        不建模：Critical/Warning/PV/TC 引脚本身、PVF（总线电压是否在 PV 窗口）、告警锁存（WEN/CEN 只照存）、SMBus Alert、General Call。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const CT = { lit: [140, 204, 332, 588, 1100, 2116, 4156, 8244] };
const AVG = ['w.cfg', ['shr', 9], ['and', 7], ['table', { lit: [1, 4, 16, 64, 128, 256, 512, 1024] }]];
const SHUNT_ON = ['w.cfg', ['and', 1]];
const BUS_ON = ['w.cfg', ['shr', 1], ['and', 1]];
const enabled = (k) => ['w.cfg', ['shr', 15 - k], ['and', 1]];
const CHANNELS = ['r.config', ['shr', 12], ['and', 1], ['add', ['r.config', ['shr', 13], ['and', 1]]], ['add', ['r.config', ['shr', 14], ['and', 1]]]];
/* 能转换：MODE 不是掉电，且至少一个通道启用 */
const CAN_RUN = ['r.config', ['and', 3], ['ne', 0], ['if', [CHANNELS, ['ne', 0]], false]];
const CONTINUOUS = ['r.config', ['and', 4], ['bool']];
const signed16 = (e) => [e, ['signed', 16]];
/* 码值 → 寄存器：bit14..3，补码 */
const reg13 = (code) => [code, ['round'], ['mul', 8], ['twos', 16]];

const fields = {};
const done = [];
for (const k of [1, 2, 3]) {
  /* 单次采样（码值）：分流 40 µV/LSB 钳在 ±4096 内，总线 8 mV/LSB 钳在 0..4095 */
  fields[`shunt${k}`] = [`q.amps${k}`, ['mul', `p.ohms${k}`], ['div', 0.00004], ['round'], ['clamp', -4096, 4095]];
  fields[`bus${k}`] = [`q.volts${k}`, ['div', 0.008], ['round'], ['clamp', 0, 4095]];
  const on = (sel) => [enabled(k), ['and', sel], ['bool']];
  done.push(
    /* 图 7-5 的递推平均：输出 += (新采样 − 输出) / AVG */
    { if: on(SHUNT_ON), then: [
      { reg: `avgShunt${k}`, set: [`r.avgShunt${k}`, ['add', [`f.shunt${k}`, ['sub', `r.avgShunt${k}`], ['div', AVG]]]] },
      { reg: `shunt${k}`, set: reg13([`r.avgShunt${k}`, ['round'], ['clamp', -4096, 4095]]) },
      /* 临界：单次转换超过限值；警告：平均值超过限值（bit9..7 CF1..3，bit5..3 WF1..3） */
      { if: [`f.shunt${k}`, ['mul', 8], ['gt', signed16(`r.crit${k}`)]], then: [{ reg: 'mask', set: ['r.mask', ['or', 1 << (10 - k)]] }] },
      { if: [signed16(`r.shunt${k}`), ['gt', signed16(`r.warn${k}`)]], then: [{ reg: 'mask', set: ['r.mask', ['or', 1 << (6 - k)]] }] },
    ] },
    { if: on(BUS_ON), then: [
      { reg: `avgBus${k}`, set: [`r.avgBus${k}`, ['add', [`f.bus${k}`, ['sub', `r.avgBus${k}`], ['div', AVG]]]] },
      { reg: `bus${k}`, set: reg13([`r.avgBus${k}`, ['round'], ['clamp', 0, 4095]]) },
    ] },
  );
}
/* 分流和：SCC1..3（Mask/Enable bit14..12）选中的、本轮测过分流的通道的单次采样之和，bit14..1 */
const term = (k) => ['r.mask', ['shr', 15 - k], ['and', enabled(k)], ['and', SHUNT_ON], ['bool'], ['if', `f.shunt${k}`, 0]];
const SUM = [term(1), ['add', term(2)], ['add', term(3)], ['clamp', -16384, 16383]];
done.push(
  { if: ['r.mask', ['and', 0x7000], ['bool']], then: [
    { reg: 'sum', set: [SUM, ['mul', 2], ['twos', 16]] },
    { if: [signed16('r.sum'), ['gt', signed16('r.sumLimit')]], then: [{ reg: 'mask', set: ['r.mask', ['or', 0x0040]] }] },
  ] },
  { reg: 'mask', set: ['r.mask', ['or', 1]] },
);

const CYCLE_TIME = [CHANNELS, ['mul', [
  ['r.config', ['and', 1], ['bool'], ['if', ['r.config', ['shr', 3], ['and', 7], ['table', CT]], 0]],
  ['add', ['r.config', ['and', 2], ['bool'], ['if', ['r.config', ['shr', 6], ['and', 7], ['table', CT]], 0]]],
]]];

const registers = {
  config: { reset: 0x7127 }, sum: { reset: 0 }, sumLimit: { reset: 0x7ffe }, mask: { reset: 0x0002 },
  pvUpper: { reset: 0x2710 }, pvLower: { reset: 0x2328 }, manufacturer: { reset: 0x5449 }, die: { reset: 0x3220 },
};
for (const k of [1, 2, 3]) {
  Object.assign(registers, {
    [`shunt${k}`]: { reset: 0 }, [`bus${k}`]: { reset: 0 }, [`avgShunt${k}`]: { reset: 0 }, [`avgBus${k}`]: { reset: 0 },
    [`crit${k}`]: { reset: 0x7ff8 }, [`warn${k}`]: { reset: 0x7ff8 },
  });
}

const map = [{
  at: 0x00, register: 'config', bytes: 2, access: 'rw', writable: 0x7fff,
  onWrite: [{
    if: ['v', ['and', 0x8000]],
    /* RST：等同上电复位，复位后按默认配置（连续、三通道）开始 */
    then: [{ reset: true }, { program: 'cycle' }],
    else: [
      { stop: 'adc' },
      { if: ['r.config', ['and', 3], ['ne', 0]], then: [{ reg: 'mask', set: ['r.mask', ['andNot', 1]] }] },
      { if: CAN_RUN, then: [{ program: 'cycle' }] },
    ],
  }],
}];
for (const k of [1, 2, 3]) {
  const base = 2 * k - 1;
  map.push(
    { at: base, register: `shunt${k}`, bytes: 2, access: 'r' },
    { at: base + 1, register: `bus${k}`, bytes: 2, access: 'r' },
    { at: 0x05 + 2 * k, register: `crit${k}`, bytes: 2, access: 'rw', writable: 0xfff8 },
    { at: 0x06 + 2 * k, register: `warn${k}`, bytes: 2, access: 'rw', writable: 0xfff8 },
  );
}
map.push(
  { at: 0x0d, register: 'sum', bytes: 2, access: 'r' },
  { at: 0x0e, register: 'sumLimit', bytes: 2, access: 'rw', writable: 0xfffe },
  /* 读 Mask/Enable 清 CF1..3、SF、WF1..3 与 CVRF */
  { at: 0x0f, register: 'mask', bytes: 2, access: 'rw', writable: 0x7c00, onRead: [{ reg: 'mask', set: ['r.mask', ['andNot', 0x03f9]] }] },
  { at: 0x10, register: 'pvUpper', bytes: 2, access: 'rw', writable: 0xfff8 },
  { at: 0x11, register: 'pvLower', bytes: 2, access: 'rw', writable: 0xfff8 },
  { at: 0xfe, register: 'manufacturer', bytes: 2, access: 'r' },
  { at: 0xff, register: 'die', bytes: 2, access: 'r' },
);

const quantities = {};
const params = {};
for (const k of [1, 2, 3]) {
  quantities[`volts${k}`] = { min: 0, max: 26, default: 0, unit: 'V', description: `Bus voltage on channel ${k}.` };
  quantities[`amps${k}`] = { min: -1000, max: 1000, default: 0, unit: 'A', description: `Current through the shunt on channel ${k}.` };
  params[`ohms${k}`] = { min: 0.000001, max: 10000, default: 0.1 };
}

export default {
  type: 'ina3221',
  title: 'TI INA3221 triple-channel shunt and bus voltage monitor (I2C)',
  chips: ['INA3221', 'INA3221AIRGVR', 'INA3221AIRGVRG4'],
  datasheet: [{
    name: 'TI INA3221 Triple-Channel, High-Side Measurement, Shunt and Bus Voltage Monitor', version: 'SBOS576C',
    sections: ['Table 7-1 (address)', '7.4.1 and Figure 7-5 (averaging)', '7.4.2.1 (channel configuration, cycle time)', '7.3.1 (shunt then bus per channel, single-shot, CVRF, power-down)', '7.3.2.1–7.3.2.2 (critical on single conversions, summation, warning on averages)', '7.3.3 (software reset)', '7.5.2 (register pointer)',
      '8.2.1 and Table 8-4 (configuration, reset 7127h)', '8.2.2–8.2.7 (shunt 40 µV/LSB, bus 8 mV/LSB)', '8.2.8–8.2.13 (critical and warning limits)', '8.2.14–8.2.15 (shunt-voltage sum and limit)',
      '8.2.16 and Table 8-34 (mask/enable, flags)', '8.2.17–8.2.18 (power-valid limits)', '8.2.19–8.2.20 (manufacturer and die ID)', 'Package Option Addendum (orderable part numbers)'],
  }],
  address: { default: 0x40, allowed: [0x40, 0x41, 0x42, 0x43], hint: '0x40 (A0 GND) | 0x41 (VS) | 0x42 (SDA) | 0x43 (SCL)' },
  quantities, params, registers,
  measurements: { cycle: { timeUs: CYCLE_TIME, sample: 'end', capture: { cfg: 'r.config' }, fields } },
  programs: {
    cycle: { start: 'adc', measure: 'cycle', repeat: 'once', done, then: [{ if: [CONTINUOUS, ['if', CAN_RUN, false]], then: [{ program: 'cycle' }] }] },
  },
  powerUp: [{ program: 'cycle' }],
  protocol: 'register',
  pointer: { bytes: 1, increment: 'none' },
  map,
  state: {
    volts1: 'q.volts1', amps1: 'q.amps1', volts2: 'q.volts2', amps2: 'q.amps2', volts3: 'q.volts3', amps3: 'q.amps3',
    shunt1: 'r.shunt1', bus1: 'r.bus1', shunt2: 'r.shunt2', bus2: 'r.bus2', shunt3: 'r.shunt3', bus3: 'r.bus3',
    config: 'r.config', mask: 'r.mask', sum: 'r.sum', converting: 'run.adc', measurements: 'c.measurements', writes: 'c.writes',
  },
};
