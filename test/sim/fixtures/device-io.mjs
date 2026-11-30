/**
 * [INPUT]: 设备定义与可选参数；不经过MCU执行引擎。
 * [OUTPUT]: 带手动时钟、引脚/总线回调与事件记录的设备模型夹具。
 * [POS]: test/sim/fixtures 的模型协议与成本检查共用辅助，不参与生产。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
export function deviceIo(definition, overrides = {}) {
  let now = 0; let peer; let read; let write;
  const pins = new Map(); const listeners = new Map(); const timers = new Set(); const events = [];
  const i2c = new Map(); const answers = new Map(); const uart = []; let receive;
  const io = {
    params: { ...Object.fromEntries(Object.entries(definition.params ?? {}).map(([k, v]) => [k, v.default])), ...overrides },
    preciseEdges: true, nowUs: () => now, has: () => false, level: (pin) => pins.get(pin) ?? 1,
    onPin: (pin, fn) => listeners.set(pin, fn), drive: () => {}, wirePull: () => {}, mark: () => {},
    emit: (kind, data) => events.push(structuredClone({ kind, data })),
    spi: (value) => { peer = value; },
    id: 'device', analog: () => {}, mcu: () => ({ out: null, pull: null }), onMcu: () => {},
    i2c: (address, value) => i2c.set(address, value), i2cBus: () => ({ attach: (address, value) => i2c.set(address, value) }),
    answer: (kind, pin, fn) => answers.set(`${kind}:${pin}`, fn),
    uart: (_baud, fn) => { receive = fn; return (bytes) => uart.push(...bytes); },
    i2sHub: () => ({ onRead: (fn) => { read = fn; }, onWrite: (fn) => { write = fn; } }),
    after(us, fn) { const timer = { due: now + us, fn }; timers.add(timer); return () => timers.delete(timer); },
  };
  const device = definition.create(io);
  return {
    io, device, events, pins, i2c, answers, uart, receive: (byte) => receive?.(byte), spi: () => peer,
    command(byte) { pins.set('dc', 0); peer.byte(byte); },
    data(bytes) { pins.set('dc', 1); for (const byte of bytes) peer.byte(byte); },
    edge(pin, level) { pins.set(pin, level); listeners.get(pin)?.(level, now); },
    read: (n) => read(n), write: (data) => write(data),
    advance(us) {
      const end = now + us;
      while (true) {
        const timer = [...timers].filter((t) => t.due <= end).sort((a, b) => a.due - b.due)[0];
        if (!timer) break;
        timers.delete(timer); now = timer.due; timer.fn();
      }
      now = end;
    },
  };
}
