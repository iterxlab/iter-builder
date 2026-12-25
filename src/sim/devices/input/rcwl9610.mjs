/**
 * [INPUT]: 依赖 ../define。协议依据：无锡日晨物联《RCWL-9610》超声波测距芯片资料 V3.0（版本取自文件名，正文未印）：
 *          p.4 盲区 2–3 cm、UART / IIC 测量周期 120 ms；p.6 UART 9600 N 1、命令 0xA0、应答三字节、距离 mm = 24 位值 / 1000；
 *          p.7 IIC 地址 0x57（写 0xAE、读 0xAF）、写 0x01 开始测距、等 120 ms 后直接读三字节，公式同 UART。
 * [OUTPUT]: 对外提供 hcsr04Uart（hcsr04-uart）与 hcsr04I2c（hcsr04-i2c）设备定义。
 * [POS]: sim/devices/input 的多模式超声测距模块（HC-SR04+ 一类，模式由板上电阻选定）；Trig / Echo 模式在 sensors.mjs 的 hcsr04。
 *        未核实：没有模块原理图，HC-SR04+ 用这颗芯片只由供电范围与四种模式相符推得。
 *        不建模：0xF1（公司与版本信息，资料没给内容）、测量中再来的命令、没测完就读——都计 unmodeled；1-WIRE 模式没有设备类型；没有回波与超量程的输出资料未写，场景只给有效距离。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { address, inputs, int, num, observe } from '../define.mjs';

const CYCLE_US = 120_000;
const UART_BAUD = 9600;
const UART_RANGE = 0xa0;
const I2C_ADDRESS = 0x57;
const I2C_RANGE = 0x01;
const UM_PER_CM = 10_000;

const SCENE = { cm: num(2, 400, 100) };
const SET = inputs(SCENE, { cm: ['cm', 'Distance to the reflecting target, latched when a measurement completes.', {
  required: true, settleMs: CYCLE_US / 1000, settleDescription: 'One documented measurement cycle after the firmware requests it.',
}] });
const only = (spec, value, hint) => ({ ...spec, check: (v) => v === value, hint });

/* 24 位微米数，高字节在前 */
const threeBytes = (cm) => { const um = Math.round(cm * UM_PER_CM); return [um >> 16, (um >> 8) & 0xff, um & 0xff]; };

/* 两种接口共用的测量：start 开始一个周期，done(bytes) 在周期末交出结果 */
function ranger(io, done) {
  let { cm } = io.params; let pings = 0; let unmodeled = 0; let cancel = null;
  const note = (reason, data = {}) => { unmodeled++; io.emit('unmodeled', { reason, ...data }); };
  return {
    note,
    start(command) {
      if (cancel) { note('command during a measurement: the data sheet does not say what happens', { command }); return; }
      pings++;
      cancel = io.after(CYCLE_US, () => { cancel = null; done(threeBytes(cm)); });
    },
    stop() { cancel?.(); cancel = null; },
    set: (args) => { cm = args.cm; },
    state: () => ({ cm, pings, unmodeled }),
  };
}

export const hcsr04Uart = {
  type: 'hcsr04-uart', needs: ['uart'], pins: ['tx', 'rx'], actions: ['set'],
  params: { baud: only(int(UART_BAUD, UART_BAUD, UART_BAUD), UART_BAUD, '9600 (the only documented rate)'), ...SCENE },
  setParams: SET,
  observations: observe({ number: 'cm pings baud unmodeled' }, { cm: 'cm', baud: 'baud' }),
  create(io) {
    const { baud } = io.params;
    const sonar = ranger(io, (bytes) => write(bytes));
    const write = io.uart(baud, (byte) => {
      if (byte === UART_RANGE) sonar.start(byte);
      else sonar.note('command without a documented response', { command: byte });
    });
    return {
      state: () => { const { cm, pings, unmodeled } = sonar.state(); return { cm, baud, pings, unmodeled }; },
      power: () => sonar.stop(),
      actions: { set: sonar.set },
    };
  },
};

export const hcsr04I2c = {
  type: 'hcsr04-i2c', needs: ['i2c'], pins: ['sda', 'scl'], actions: ['set'],
  params: { address: only(address(I2C_ADDRESS), I2C_ADDRESS, '0x57 (the only documented address)'), ...SCENE },
  setParams: SET,
  observations: observe({ number: 'cm pings reads unmodeled' }, { cm: 'cm' }),
  create(io) {
    let result = null; let index = 0; let reads = 0;
    const sonar = ranger(io, (bytes) => { result = bytes; });
    io.i2c(io.params.address, {
      begin(write) {
        if (write) return;
        index = 0;
        if (result) reads++; else sonar.note('read before a measurement completed');
      },
      write(byte) {
        if (byte !== I2C_RANGE) sonar.note('command not in the data sheet', { command: byte });
        else { result = null; sonar.start(byte); }
        return true;
      },
      read: () => result?.[index++] ?? 0xff,
    });
    return {
      state: () => { const { cm, pings, unmodeled } = sonar.state(); return { cm, pings, reads, unmodeled }; },
      power: () => { sonar.stop(); result = null; },
      actions: { set: sonar.set },
    };
  },
};
