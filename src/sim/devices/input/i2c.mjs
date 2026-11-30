/**
 * [INPUT]: 依赖 ../define 的 address、int、any。
 * [OUTPUT]: 对外提供 i2cRegs（通用寄存器器件）、i2cMonitor（总线事务记录）设备定义。
 * [POS]: sim/devices/input 的 I2C 通用件；寄存器表是数据，任何“写指针 + 读写寄存器”的传感器都能用它表达；监视器把总线事务变成可断言的数据，只看接口（level 上限 interface，与 spi.mjs 的 spi-monitor 对等）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { address, any, int, inputs, observe } from '../define.mjs';

const toInt = (v) => (typeof v === 'string' ? parseInt(v, 16) : Number(v));

/* 地址字节数 = width（大端）；之后读写从指针开始并自动递增 */
const REGISTER_MAX = { 1: 0xff, 2: 0xffff };
const REGISTER_FIELDS = { register: int(0, REGISTER_MAX[2]), value: int(0, 0xff) };

export const i2cRegs = {
  type: 'i2c-regs', needs: ['i2c'], pins: ['sda', 'scl'], actions: ['set'],
  observations: observe({object: 'registers', number: 'writes reads'}),
  setParams: inputs(REGISTER_FIELDS, {
    register: [null, 'Register address to write; bounded by configured pointer width.', { maxBy: { param: 'width', values: REGISTER_MAX }, encoding: 'hex' }],
    value: [null, 'Byte written to the specified register.', { encoding: 'hex' }],
  }),
  params: { address: address(), width: int(1, 2, 1), fill: int(0, 255, 0xff), registers: any({}) },
  create(io) {
    const { width, fill } = io.params;
    const regs = new Map(Object.entries(io.params.registers).map(([k, v]) => [toInt(k), toInt(v)]));
    let pointer = 0; let got = 0; let writes = 0; let reads = 0;
    io.i2c(io.params.address, {
      begin: (write) => { if (write) got = 0; },
      write(byte) {
        if (got < width) { pointer = got ? (pointer << 8) | byte : byte; got++; return true; }
        regs.set(pointer++, byte); writes++;
        io.emit('write', { register: pointer - 1, value: byte });
        return true;
      },
      read() { reads++; return regs.get(pointer++) ?? fill; },
    });
    return {
      state: () => ({ registers: Object.fromEntries(regs), writes, reads }),
      actions: { set: ({ register, value }) => regs.set(register, value) },
    };
  },
};

export const i2cMonitor = {
  type: 'i2c-monitor', level: 'interface', needs: ['i2c'], pins: ['sda', 'scl'], params: { keep: int(1, 4096, 64) },
  observations: observe({number: 'transactions', object: 'addresses', array: 'recent'}),
  create(io) {
    const recent = []; const addresses = {}; let transactions = 0;
    io.i2cBus().tap((txn) => {
      transactions++;
      const key = `0x${txn.address.toString(16).padStart(2, '0')}`;
      addresses[key] ??= { acked: 0, nacked: 0, bytes: 0 };
      addresses[key][txn.ack ? 'acked' : 'nacked']++;
      addresses[key].bytes += txn.bytes.length;
      recent.push(txn);
      if (recent.length > io.params.keep) recent.shift();
      io.emit('transaction', txn);
    });
    return { state: () => ({ transactions, addresses, recent }) };
  },
};
