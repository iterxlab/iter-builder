/**
 * [INPUT]: 已经串口从站校验的帧、总线应答回调与可取消的虚拟微秒时钟。
 * [OUTPUT]: 显式选型的继电器线圈状态、读写响应、短时脉冲及掉电复位。
 * [POS]: Modbus AP v1.1b3 §§6.1/6.5/6.11/7。扩展按两份供方资料隔离。
 *  DAM《Modbus继电器模块详细说明》p1–4、7–8（73788/73789）；
 *  91706–91711《MODBUS-RTU通讯协议汇总》工作表一第 9–52 行（SHA f67a172a0f0a）。
 *  不把光耦输入视为输出线圈，不模拟串行参数改写、断电记忆或触点机械负载。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
export function validRelay(config) {
  const r = config.relay;
  if (!r || config.holding !== undefined || config.input !== undefined) return false;
  if (!Number.isInteger(config.address) || config.address < 1 || config.address > 255) return false;
  return (r.profile === 'dam' && [1, 2].includes(r.channels)) ||
    (r.profile === 'rtu' && [4, 8].includes(r.channels));
}

export function createRelay({ channels, profile }, after, mark) {
  // 逻辑初态为释放。每一路命令只覆盖本路尚未到期的脉冲。
  const timers = new Map();
  let mask = 0;
  const set = (channel, on) => {
    const next = on ? mask | (1 << channel) : mask & ~(1 << channel);
    if (next !== mask) { mask = next; mark(); }
  };
  const write = (channel, on, ticks = 0) => {
    timers.get(channel)?.();
    timers.delete(channel);
    set(channel, on);
    if (!ticks) return;
    timers.set(channel, after(100000 * ticks, () => {
      timers.delete(channel);
      set(channel, !on);
    }));
  };

  function handle(f, reply, exception) {
    const fn = f[1];
    // 两组资料均将地址零用于专用配置命令，不把它当作线圈地址。
    if (f[0] === 0) return;
    if (f.length < 8) return exception(fn, 3);
    const start = f[2] * 256 + f[3];
    const word = f[4] * 256 + f[5];

    if (fn === 1 || fn === 15) {
      if (!word || (fn === 1 && f.length !== 8)) return exception(fn, 3);
      if (start + word > channels) return exception(fn, 2);
      if (fn === 1) return reply([1, 1, (mask >> start) & ((1 << word) - 1)]);
      if (f.length !== 10 || f[6] !== 1) return exception(fn, 3);
      for (let bit = 0; bit < word; bit++) write(start + bit, Boolean(f[7] & (1 << bit)));
      // 4/8 路供方表明确声明全开、全关回显原指令；DAM 回显起始和数量。
      return reply(f.slice(1, profile === 'rtu' ? 8 : 6));
    }

    if (fn === 5) {
      if (f.length !== 8) return exception(fn, 3);
      if (profile === 'rtu' && f[2] === 2) {
        if (f[3] >= channels) return exception(fn, 2);
        if (!f[4] || f[5]) return exception(fn, 3);
        write(f[3], true, f[4]);
      } else {
        if (start >= channels) return exception(fn, 2);
        if (word === 0 || word === 0xff00) write(start, word !== 0);
        else if (profile === 'rtu' && word === 0x5500) write(start, !(mask & (1 << start)));
        else if (profile === 'rtu' && word === 0x5a00 && start === 0) {
          for (let i = 0; i < channels; i++) write(i, !(mask & (1 << i)));
        } else return exception(fn, 3);
      }
      return reply(f.slice(1, 6));
    }

    if (fn === 16 && profile === 'dam') {
      const channel = (start - 3) / 5;
      if (!Number.isInteger(channel) || channel < 0 || channel >= channels) return exception(fn, 2);
      if (f.length !== 13 || word !== 2 || f[6] !== 4 || f[7] !== 0) return exception(fn, 3);
      const ticks = f[9] * 256 + f[10];
      if (!ticks || ![2, 4].includes(f[8])) return exception(fn, 3);
      write(channel, f[8] === 4, ticks);
      return reply(f.slice(1, 6));
    }
    return exception(fn, 1);
  }

  return {
    handle,
    get mask() { return mask; },
    cancel() {
      for (const cancel of timers.values()) cancel();
      timers.clear();
      if (mask) { mask = 0; mark(); }
    },
  };
}
