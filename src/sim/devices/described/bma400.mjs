/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 bma400 描述文件（Bosch BMA400 超低功耗三轴加速度计，I2C），由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的寄存器指针型加速度计；依据 Bosch《BMA400 Data sheet》BST-BMA400-DS000-14 Revision 2.3（2025-07）：
 *        地址 0x14（SDO 接 GND）/ 0x15（SDO 接 VDDIO）；CHIPID（0x00）= 0x90；STATUS（0x03）：drdy_stat 位 7（数据转换完成置 1，读数据清零）、cmd_rdy 位 4（命令已处理）、
 *        power_mode_stat 位 2:1（0 睡眠、1 低功耗、2 正常）、int_active 位 0；ACC_X/Y/Z（0x04..0x09）12 位补码，低字节在前，acc = lsb + 256 × msb[3:0]，> 2047 减 4096；
 *        SENSOR_TIME（0x0A..0x0C）24 位、312.5 µs/LSB；ACC_CONFIG0（0x19，复位 0x00）：power_mode_conf 位 1:0（00 睡眠、01 低功耗、10 正常、11 视为睡眠），osr_lp 位 6:5，filt1_bw 位 7；
 *        ACC_CONFIG1（0x1A，复位 0x49）：acc_range 位 7:6（±2/4/8/16 g → 1024/512/256/128 LSB/g，电气特性表 S2g..S16g）、osr 位 5:4、acc_odr 位 3:0（5..11 = 12.5..800 Hz，其余保留）；
 *        ACC_CONFIG2（0x1B）：data_src_reg 位 3:2（0/3 = filt1 按 ODR，1/2 = 固定 100 Hz）；CMD（0x7E，读为 0）：0xB6 软复位（等同上电，配置回默认值），0xB0 清 FIFO、0xB1 清步数。
 *        低功耗模式数据转换固定 25 Hz（“In low power mode, data conversion runs with a fixed rate of 25Hz”）。
 *        码 = round(g × LSB/g)，钳在 −2048..2047。
 *        数据手册没写的按最少假设：进入正常 / 低功耗模式后第一组数据在一个数据周期之后（电气特性表“从睡眠到正常 1 ms”的上电时间不另加）；改 ODR / 数据源从下一周期起生效；
 *        软复位立即完成（手册只写“Following a delay”，Bosch API 等 5 ms）；SENSOR_TIME 从上电起计、不随模式停。
 *        中断使能 / 映射寄存器 0x1F..0x24 照存（复位 0x00，INT12_IO_CTRL 0x22），Bosch API 配置加速度参数时会顺带读写 INT 映射。
 *        不建模：中断引擎（0x0E..0x10 状态、0x1F/0x20 置使能位计 unmodeled、0x2F 起的唤醒 / 方向 / 通用中断 / 活动 / 敲击，寄存器表里没有的地址计 unmodeled）、FIFO（0x12..0x14、0x26..0x29；0xB0 计 unmodeled）、
 *        计步器（0x15..0x18；0xB1 计 unmodeled）、温度（0x11）、自检（0x7D）、自动低功耗 / 自动唤醒（0x2A..0x2D）、OSR 与滤波带宽对噪声的影响。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const MODE = ['r.cfg0', ['and', 3]];
const LSB_PER_G = ['r.cfg1', ['shr', 6], ['and', 3], ['table', { lit: [1024, 512, 256, 128] }]];
const ODR_HZ = ['r.cfg1', ['and', 0x0f], ['table', { lit: [0, 0, 0, 0, 0, 12.5, 25, 50, 100, 200, 400, 800, 0, 0, 0, 0] }]];
const SRC = ['r.cfg2', ['shr', 2], ['and', 3]];
/* 数据周期（µs）：低功耗 25 Hz；正常模式下数据源 1/2 固定 100 Hz，0/3 按 ODR */
const PERIOD = [MODE, ['eq', 1], ['if', 40000, [SRC, ['eq', 1], ['or', [SRC, ['eq', 2]]], ['if', 10000, [1000000, ['div', ODR_HZ]]]]]];
const axis = (q) => [q, ['mul', LSB_PER_G], ['round'], ['clamp', -2048, 2047], ['twos', 12]];
const FIELDS = { x: axis('q.x'), y: axis('q.y'), z: axis('q.z') };
const SAMPLE = [{ reg: 'ax', set: 'f.x' }, { reg: 'ay', set: 'f.y' }, { reg: 'az', set: 'f.z' }, { reg: 'drdy', set: 1 }];
const CLEAR = [{ reg: 'drdy', set: 0 }];
const lo = (reg) => ({ register: reg, access: 'r', read: [`r.${reg}`, ['and', 0xff]], onRead: CLEAR });
const hi = (reg) => ({ register: reg, access: 'r', read: [`r.${reg}`, ['shr', 8], ['and', 0x0f]], onRead: CLEAR });
const TIME = ['now', ['div', 312.5], ['floor'], ['and', 0xffffff]];
const POWER_STAT = [MODE, ['eq', 3], ['if', 0, MODE]];
const RESTART = [{ stop: 'acc' }, { if: [MODE, ['eq', 1], ['or', [MODE, ['eq', 2]]]], then: [{ program: 'run' }] }];

export default {
  type: 'bma400',
  title: 'Bosch BMA400 ultra-low-power 3-axis accelerometer (I2C)',
  chips: ['BMA400'],
  datasheet: [{
    name: 'Bosch Sensortec BMA400 Data sheet', version: 'BST-BMA400-DS000-14, Revision 2.3, July 2025',
    url: 'https://www.bosch-sensortec.com/media/boschsensortec/downloads/datasheets/bst-bma400-ds000.pdf',
    sections: ['Electrical characteristics (sensitivity S2g..S16g)', 'Low power mode (fixed 25 Hz conversion)', 'Soft-Reset', 'I2C address (SDO)', 'Register (0x00) CHIPID', 'Register (0x03) STATUS',
      'Registers (0x04)-(0x09) ACC data', 'Registers (0x0A)-(0x0C) SENSOR_TIME', 'Register (0x19) ACC_CONFIG0', 'Register (0x1A) ACC_CONFIG1', 'Register (0x1B) ACC_CONFIG2', 'Register (0x7E) CMD'],
  }],
  address: { default: 0x14, allowed: [0x14, 0x15], hint: '0x14 (SDO GND) | 0x15 (SDO VDDIO)' },
  quantities: {
    x: { min: -16, max: 16, default: 0, unit: 'g', description: 'Acceleration along X.' },
    y: { min: -16, max: 16, default: 0, unit: 'g', description: 'Acceleration along Y.' },
    z: { min: -16, max: 16, default: 1, unit: 'g', description: 'Acceleration along Z.' },
  },
  registers: {
    chipId: { reset: 0x90 }, ax: { reset: 0 }, ay: { reset: 0 }, az: { reset: 0 }, drdy: { reset: 0 },
    cfg0: { reset: 0x00 }, cfg1: { reset: 0x49 }, cfg2: { reset: 0x00 }, cmd: { reset: 0 }, scratch: { reset: 0 },
    intCfg0: { reset: 0 }, intCfg1: { reset: 0 }, int1Map: { reset: 0 }, int2Map: { reset: 0 }, int12Map: { reset: 0 }, intIo: { reset: 0x22 },
  },
  measurements: { sample: { timeUs: PERIOD, sample: 'end', fields: FIELDS } },
  programs: { run: { start: 'acc', measure: 'sample', repeat: 'continuous', done: SAMPLE } },
  protocol: 'register',
  pointer: { bytes: 1, increment: 'next' },
  map: [
    { at: 0x00, register: 'chipId', access: 'r' },
    { at: 0x03, register: 'scratch', access: 'r', read: ['r.drdy', ['shl', 7], ['or', 0x10], ['or', [POWER_STAT, ['shl', 1]]]] },
    { at: 0x04, ...lo('ax') }, { at: 0x05, ...hi('ax') }, { at: 0x06, ...lo('ay') }, { at: 0x07, ...hi('ay') }, { at: 0x08, ...lo('az') }, { at: 0x09, ...hi('az') },
    { at: 0x0a, register: 'scratch', access: 'r', read: [TIME, ['and', 0xff]] },
    { at: 0x0b, register: 'scratch', access: 'r', read: [TIME, ['shr', 8], ['and', 0xff]] },
    { at: 0x0c, register: 'scratch', access: 'r', read: [TIME, ['shr', 16], ['and', 0xff]] },
    { at: 0x19, register: 'cfg0', writable: 0xe3, onWrite: RESTART },
    { at: 0x1a, register: 'cfg1', onWrite: [{ if: [ODR_HZ, ['eq', 0], ['and', [MODE, ['eq', 2]]]], then: [{ unmodeled: 'reserved acc_odr value' }] }] },
    { at: 0x1b, register: 'cfg2', writable: 0x0c },
    /* 中断使能与映射寄存器（0x1F..0x24，复位 0x00 / 0x22）：读写照存；中断引擎不建模，置任何使能位计 unmodeled */
    { at: 0x1f, register: 'intCfg0', onWrite: [{ if: 'v', then: [{ unmodeled: 'interrupt engine is not modeled (INT_CONFIG0 enable bits)' }] }] },
    { at: 0x20, register: 'intCfg1', onWrite: [{ if: 'v', then: [{ unmodeled: 'interrupt engine is not modeled (INT_CONFIG1 enable bits)' }] }] },
    { at: 0x21, register: 'int1Map' }, { at: 0x22, register: 'int2Map' }, { at: 0x23, register: 'int12Map' }, { at: 0x24, register: 'intIo' },
    {
      at: 0x7e, register: 'cmd', read: 0,
      onWrite: [
        { if: ['v', ['eq', 0xb6]], then: [{ stop: 'acc' }, { reset: true }] },
        { if: ['v', ['eq', 0xb0], ['or', ['v', ['eq', 0xb1]]]], then: [{ unmodeled: 'FIFO / step counter commands are not modeled' }] },
      ],
    },
  ],
  state: {
    x: 'q.x', y: 'q.y', z: 'q.z', dataX: ['r.ax', ['signed', 12]], dataY: ['r.ay', ['signed', 12]], dataZ: ['r.az', ['signed', 12]],
    powerMode: POWER_STAT, config1: ['r.cfg1', ['add', 0]], drdy: ['r.drdy', ['bool']], measurements: 'c.measurements', unmodeled: 'c.unmodeled',
  },
};
