/**
 * [INPUT]: 无依赖（纯数据，可 JSON 序列化）。
 * [OUTPUT]: 对外提供 sgp40 描述文件（Sensirion SGP40 VOC 气体传感器，I2C），由 ./engine 的 describedDevice 变成设备定义。
 * [POS]: sim/devices/described 的“两字节命令 + 参数字 + 忙时整片 NACK”示例；依据 Sensirion《Datasheet SGP40》version 1.2（2022-02）：
 *        地址 0x59（4.3 节）；命令 16 位（表 8）：0x260F + 两个参数字（湿度、温度补偿值，各 2 字节 + CRC）测一次原始信号，30 ms 后返回 1 个字 + CRC；
 *        0x280E 自检 320 ms 后返回 0xD4xx 表示通过（表 13）；0x3615 关加热板回到空闲；0x3682 读序列号，返回 3 个字各带 CRC（表 16）。
 *        执行时间按规格书典型值（真片在典型值附近完成）：表 8（第 12 页，列 Measurement duration [ms] Typ. / Max.）sgp40_measure_raw_signal 25 / 30、
 *        sgp40_execute_self_test 300 / 320、sgp4x_turn_heater_off 0.1 / 1、sgp4x_get_serial_number 0.1 / 1，取 25 ms、300 ms、0.1 ms、0.1 ms；
 *        测量进行中“无法通信，传感器以 NACK 中止”（4.5 节）：读写地址头都 NACK；数据只能读一次，超出规定长度的读出是全 1（4.5 节）；上电到空闲按表 3 tPU 典型 0.4 ms（Typ. 0.4 / Max. 0.6 ms；3.5 节“after max. 0.6 ms”是上限）。
 *        CRC-8 多项式 0x31、初值 0xFF（表 7）；补偿参数换算（表 10）：RH ticks = RH / 100 × 65535，T ticks = (T + 45) / 175 × 65535，缺省 0x8000 / 0x6666 表示关闭补偿。
 *        物理量 sraw 是芯片报告的原始信号 SRAW_VOC（ticks，0..65535，与传感层电阻的对数成正比，表 1 注 3）；芯片的片上湿度补偿与 VOC 指数算法都在 sraw 之前/之后，不在模型里——
 *        宿主直接给出“芯片此刻会报告的 sraw”，固件写来的补偿参数按表 10 解码记在 state。
 *        手册外、真片有的命令 0x202F（get_feature_set，SGP30 家族的命令码；SGP40 手册 v1.0 / v1.2 都没列）：Adafruit SGP40 1.1.4 begin() 读它一个字（不比较值，但写头、读头被 NACK 或 CRC 错时 begin() 失败），
 *        依据（真机证据与范围）：Adafruit 维护者在实物 SGP40 上读到 0x3220（较早的模块）与 0x3240（较新的模块）（github.com/adafruit/Adafruit_CircuitPython_SGP40 issue #19，2023-06-29），
 *        Sensirion 自己的 embedded-sgp 驱动 sgp40/sgp40.c 定义了 SGP40_CMD_GET_FEATURESET 0x202f、1 个字、1000 µs（定义了但没调用）。所以建模为 1 ms 后回一个字 + CRC，
 *        字的值是参数 featureSet（缺省 0x3240 取较新模块的读数）；这个字的含义 Sensirion 没公开，模型不解释它。
 *        数据手册没写的按最少假设：收到的参数字 CRC 不校验（手册没写校验失败的行为）；自检结果第二字节取 0x00（手册“忽略 0xXX”）；
 *        sraw 缺省 30000 只是起始刺激，不是手册数值。
 *        不建模：General Call 软复位（0x00 0x06 发往广播地址，不归本设备）；加热板功耗与升温。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const CRC = { width: 8, poly: 0x31, init: 0xff };
/* 参数 6 字节 = RH 字、CRC、T 字、CRC（大端拼成 48 位数）：RH = arg / 2^32 取整，T = arg / 2^8 取整后的低 16 位 */
const ARG_RH = ['arg', ['div', 4294967296], ['floor']];
const ARG_T = ['arg', ['div', 256], ['floor'], ['sub', ['arg', ['div', 16777216], ['floor'], ['mul', 65536]]]];
/* 48 位序列号拆成三个字（位运算是 32 位语义，高位用除法取） */
const SERIAL_HI = ['p.serial', ['div', 4294967296], ['floor']];
const SERIAL_MID = ['p.serial', ['div', 65536], ['floor'], ['sub', [SERIAL_HI, ['mul', 65536]]]];
const SERIAL_LO = ['p.serial', ['sub', ['p.serial', ['div', 65536], ['floor'], ['mul', 65536]]]];

const run = (measure, frame, extra = []) => [{ slot: 'answer', clear: true }, ...extra, { start: 'meas', measure, repeat: 'once', done: frame ? [{ slot: 'answer', frame }] : [] }];

export default {
  type: 'sgp40',
  title: 'Sensirion SGP40 VOC sensor (I2C)',
  chips: ['SGP40'],
  datasheet: [{
    name: 'Sensirion Datasheet SGP40', version: 'version 1.2, February 2022',
    sections: ['Table 1 note 3 (SRAW_VOC ticks)', '3.1 (raw signal measurement)', '3.3 (self-test)', '3.4 (serial number)', 'Table 3 and 3.5 (start-up, typical 0.4 ms)', '4.3 (I2C address 0x59)',
      '4.5 (NACK while measuring, read once, high bits beyond length)', 'Table 7 (CRC-8)', 'Table 8 (commands, typical execution time)', 'Tables 9 and 10 (compensation parameters)',
      'Table 11 (measurement result)', 'Tables 12 and 13 (self-test result 0xD4xx)', 'Tables 14 to 16 (heater off, serial number)'],
  }, {
    name: 'get_feature_set 0x202F (not in the datasheet): real-chip readings 0x3220 / 0x3240', version: 'adafruit/Adafruit_CircuitPython_SGP40 issue #19 (2023-06-29); Sensirion embedded-sgp sgp40/sgp40.c (SGP40_CMD_GET_FEATURESET, 1000 us)',
    sections: ['issue #19 comment with readings from two breakouts', 'sgp40.c lines 45-48'],
  }],
  address: { default: 0x59, allowed: [0x59], hint: '0x59 (fixed)' },
  quantities: { sraw: { min: 0, max: 65535, default: 30000, unit: 'ticks', description: 'Raw VOC signal measured by the sensor.' } },
  params: { serial: { min: 0, max: 281474976710655, default: 0 }, featureSet: { min: 0, max: 65535, default: 0x3240 } },
  registers: { rh: { reset: 0x8000 }, t: { reset: 0x6666 }, heater: { reset: 0 } },
  powerUpUs: 400,
  nack: { read: 'run.meas', write: 'run.meas' },
  measurements: {
    raw: { timeUs: 25000, sample: 'end', fields: { sraw: ['q.sraw', ['round']] } },
    selfTest: { timeUs: 300000, sample: 'end', fields: {} },
    short: { timeUs: 100, sample: 'end', fields: {} },
    featureSet: { timeUs: 1000, sample: 'end', fields: {} },
  },
  frames: {
    raw: {
      fields: [{ name: 'raw', value: 'f.sraw', bytes: 2 }], crc: CRC,
      event: { kind: 'read', at: 'begin', data: { sraw: 'f.raw', reads: 'c.reads' } },
    },
    selfTest: { fields: [{ value: 0xd400, bytes: 2 }], crc: CRC },
    serial: { fields: [{ value: SERIAL_HI, bytes: 2 }, { value: SERIAL_MID, bytes: 2 }, { value: SERIAL_LO, bytes: 2 }], crc: CRC },
    featureSet: { fields: [{ value: 'p.featureSet', bytes: 2 }], crc: CRC },
  },
  protocol: 'command',
  command: { bytes: 2 },
  read: { idle: null },
  commands: [
    { code: 0x260f, args: 6, do: run('raw', 'raw', [{ reg: 'rh', set: ARG_RH }, { reg: 't', set: ARG_T }, { reg: 'heater', set: 1 }]) },
    /* 自检：空闲时调用做完回空闲，测量模式下调用加热板保持开（3.3 节）——加热板状态不变 */
    { code: 0x280e, do: run('selfTest', 'selfTest') },
    { code: 0x3615, do: run('short', null, [{ reg: 'heater', set: 0 }]) },
    { code: 0x3682, do: run('short', 'serial') },
    /* 手册外命令，依据见文件头 */
    { code: 0x202f, do: run('featureSet', 'featureSet') },
  ],
  state: {
    sraw: 'q.sraw', vocMode: ['r.heater', ['bool']], measuring: 'run.meas',
    /* 表 10 的正向换算：固件写来的补偿参数 */
    compensationRh: ['r.rh', ['mul', 100], ['div', 65535]], compensationT: ['r.t', ['mul', 175], ['div', 65535], ['sub', 45]],
    compensated: ['r.rh', ['ne', 0x8000], ['if', true, ['r.t', ['ne', 0x6666]]]],
    measurements: 'c.measurements', reads: 'c.reads', ignored: 'c.ignored',
  },
};
