/**
 * [INPUT]: 依赖 ../define 的 num、observe；../output/ook 的 createRcDecoder、rcWaveform（rc-switch 2.6.4 RCSwitch::send 的电平规则）；可选 io.rfAir（同频 OOK 闭环空口）。
 * [OUTPUT]: 对外提供 rfReceiver（315/433 MHz OOK 超再生 / 超外差接收模块连同发码的遥控器：XD-RF-5V、RXB6；支持 freqMhz 参数与 port.rfAir.ook 实时闭环接收）设备定义。
 * [POS]: sim/devices/input 的射频接收：设备代表“遥控器按 rc-switch 规则发码、接收模块解调后的 DATA 波形”，固件看到的只有 DATA 脚的电平；同电路存在同频供电的 rf-transmitter 时经 io.rfAir.ook 实时接收载波波形并解码更新遥测。
 *        动作 send {code, bits = 24, protocol = 1（1..12，rc-switch 协议表）, repeats = 10（RCSwitch 缺省 nRepeatTransmit）, pulse?（µs，不给取协议脉宽）}：
 *        每遍从最高位起 bits 位 + 同步，反相协议先低后高，发完回到低电平；上一组没发完时新的一组排在它后面。
 *        理想解调：DATA 的电平与发射端完全一致。不建模超再生接收头没有信号时 AGC 放大出来的噪声（真模块空闲时 DATA 上有随机跳变），也不建模距离与干扰。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { num, observe } from '../define.mjs';
import { createRcDecoder, rcWaveform } from '../output/ook.mjs';

const OOK_SEPARATION_US = 4300;
const OOK_SAME_GAP_US = 200;

export const rfReceiver = {
  type: 'rf-receiver', chips: ['XD-RF-5V', 'RXB6'], needs: ['gpio-in'], pins: ['data'], actions: ['send'],
  params: { freqMhz: { ...num(300, 928, 433), unit: 'MHz', hint: 'OOK receiver frequency in MHz (commonly 433 or 315)' } },
  observations: observe({ number: 'sends', boolean: 'busy', object: 'last' }),
  validate: { send: (args) => { const w = rcWaveform(args); return Array.isArray(w) ? null : w; } },
  create(io) {
    let sends = 0; let last = null; let queueEndUs = 0;
    let queue = []; let qHead = 0; let activeCancel = null;
    let airCarrier = 0; let airOpen = null; let airIdleTimer = null; let airIdleDue = 0; let airIdleArmedDue = 0;
    const onAirIdle = () => {
      airIdleTimer = null;
      if (airIdleDue > airIdleArmedDue) { armAirIdle(airIdleDue); return; }
      airDecoder.idle();
      airOpen = null;
      io.mark();
    };
    const armAirIdle = (due) => {
      airIdleDue = due;
      if (airIdleTimer && due >= airIdleArmedDue) return;
      if (airIdleTimer) airIdleTimer();
      airIdleArmedDue = due;
      airIdleTimer = io.at(due, onAirIdle);
    };
    const airDecoder = createRcDecoder((f) => {
      if (!f) return;
      if (airOpen && airOpen.protocol === f.protocol && airOpen.code === f.code && airOpen.bits === f.bits) {
        airOpen.frames++;
        last = { ...airOpen };
        io.mark();
        return;
      }
      sends++;
      airOpen = { protocol: f.protocol, code: f.code, bits: f.bits, pulseUs: f.pulseUs, frames: 1, startedAtMs: Math.round(io.nowUs()) / 1000 };
      last = { ...airOpen };
      io.emit('rf', last);
      io.mark();
    });
    const ookRx = io.rfAir?.ook?.rx(io.params.freqMhz ?? 433, (level, us) => {
      const t = us ?? io.nowUs();
      airCarrier = level;
      if (activeCancel === null && qHead >= queue.length) io.drive('data', level, t);
      airDecoder.edge(t);
      armAirIdle(io.nowUs() + (airDecoder.gap() ?? OOK_SEPARATION_US) + OOK_SAME_GAP_US + 1);
    });
    const startNext = () => {
      if (qHead >= queue.length) { activeCancel = null; return; }
      const { first, steps, args } = queue[qHead];
      queue[qHead++] = undefined;
      if (qHead === queue.length) { queue.length = 0; qHead = 0; }
      else if (qHead >= 32 && qHead * 2 >= queue.length) { queue = queue.slice(qHead); qHead = 0; }
      let at = first;
      let i = 0;
      const step = () => {
        if (i < steps.length) {
          const [level, us] = steps[i++];
          io.drive('data', level);
          at += us;
          activeCancel = io.at(at, step);
        } else {
          sends++;
          last = { protocol: args.protocol ?? 1, code: args.code, bits: args.bits ?? 24, repeats: args.repeats ?? 10, startedAtMs: first / 1000 };
          io.emit('rf', last); io.mark();
          startNext();
        }
      };
      activeCancel = io.at(first, step);
    };
    io.drive('data', 0);
    return {
      state: () => ({ sends, busy: activeCancel !== null || qHead < queue.length || airCarrier === 1 || airIdleTimer !== null, last }),
      power(on) {
        if (activeCancel) { activeCancel(); activeCancel = null; }
        queue.length = 0; qHead = 0; queueEndUs = 0;
        if (airIdleTimer) { airIdleTimer(); airIdleTimer = null; }
        airIdleDue = 0; airIdleArmedDue = 0;
        airDecoder.reset(); airOpen = null; airCarrier = 0;
        ookRx?.reset();
        if (on) io.drive('data', 0);
      },
      actions: {
        send(args) {
          const steps = rcWaveform(args);
          const first = Math.max(io.nowUs(), queueEndUs);
          let total = 0;
          for (let i = 0; i < steps.length; i++) total += steps[i][1];
          queueEndUs = first + total;
          queue.push({ first, steps, args });
          if (activeCancel === null) startNext();
        },
      },
    };
  },
};
