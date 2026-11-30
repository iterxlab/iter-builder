/**
 * [INPUT]: 依赖 ../define 的 observe；../output/ook 的 rcWaveform（rc-switch 2.6.4 RCSwitch::send 的电平规则）。
 * [OUTPUT]: 对外提供 rfReceiver（315/433 MHz OOK 超再生 / 超外差接收模块连同发码的遥控器：XD-RF-5V、RXB6）设备定义。
 * [POS]: sim/devices/input 的射频接收：设备代表“遥控器按 rc-switch 规则发码、接收模块解调后的 DATA 波形”，固件看到的只有 DATA 脚的电平。
 *        动作 send {code, bits = 24, protocol = 1（1..12，rc-switch 协议表）, repeats = 10（RCSwitch 缺省 nRepeatTransmit）, pulse?（µs，不给取协议脉宽）}：
 *        每遍从最高位起 bits 位 + 同步，反相协议先低后高，发完回到低电平；上一组没发完时新的一组排在它后面。
 *        理想解调：DATA 的电平与发射端完全一致。不建模超再生接收头没有信号时 AGC 放大出来的噪声（真模块空闲时 DATA 上有随机跳变），也不建模距离与干扰。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { observe } from '../define.mjs';
import { rcWaveform } from '../output/ook.mjs';

export const rfReceiver = {
  type: 'rf-receiver', chips: ['XD-RF-5V', 'RXB6'], needs: ['gpio-in'], pins: ['data'], actions: ['send'],
  observations: observe({ number: 'sends', boolean: 'busy', object: 'last' }),
  validate: { send: (args) => { const w = rcWaveform(args); return Array.isArray(w) ? null : w; } },
  create(io) {
    let sends = 0; let last = null; let queueEndUs = 0; let pending = new Set();
    io.drive('data', 0);
    return {
      state: () => ({ sends, busy: pending.size > 0, last }),
      power(on) { for (const c of [...pending]) c(); pending = new Set(); queueEndUs = 0; if (on) io.drive('data', 0); },
      actions: {
        send(args) {
          const steps = rcWaveform(args);
          let at = Math.max(io.nowUs(), queueEndUs); const first = at;
          for (const [level, us] of steps) {
            const cancel = io.at(at, () => { pending.delete(cancel); io.drive('data', level); });
            pending.add(cancel);
            at += us;
          }
          const done = io.at(at, () => {
            pending.delete(done); sends++;
            last = { protocol: args.protocol ?? 1, code: args.code, bits: args.bits ?? 24, repeats: args.repeats ?? 10, startedAtMs: first / 1000 };
            io.emit('rf', last); io.mark();
          });
          pending.add(done);
          queueEndUs = at;
        },
      },
    };
  },
};
