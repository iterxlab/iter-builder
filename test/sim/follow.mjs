/**
 * [INPUT]: 无依赖；接 simulate 的 control / signal / onSerial / onDeviceEvent（或引擎层的同名钩子）。
 * [OUTPUT]: 对外提供 followFirmware(steps) → {control, signal, onSerial, onDeviceEvent, trace, done()}。
 *           step：{name, serial?: RegExp | event?: (e) => boolean, send?: stimulus[]}；最后一步满足即 abort('followed')。
 * [POS]: test/sim 的墙钟引擎驱动器。clock.controlled=false 的引擎（QEMU）时间线含模拟器启动开销、随宿主负载漂移，
 *        绝对时刻的刺激与断言会与启动赛跑（HOST_CONTRACT §4 clock）；这里让刺激跟着固件的可观察进度走：
 *        上一步被观察到之后才注入下一批刺激，每次观察最多推进一步，因此 trace 的顺序本身就是因果证据。
 *        受控时钟引擎上同样可用：在 iterb 应用注入时的回调里发出的下一批是同刻追加（HOST_CONTRACT §5.2），如断电事件里立即上电。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
export function followFirmware(steps) {
  const control = {}; const ac = new AbortController(); const trace = [];
  let index = 0; let serial = ''; let since = 0;
  const advance = (us) => {
    const step = steps[index++];
    trace.push({ step: step.name, us });
    since = serial.length;
    for (const s of step.send ?? []) control.send(s);
    if (index === steps.length) ac.abort('followed');
  };
  return {
    control, signal: ac.signal, trace,
    done: () => index === steps.length,
    /* 只看当前一步激活之后到达的串口文本：之前的输出不能替后面的步骤作证 */
    onSerial(chunk) {
      serial += chunk;
      if (steps[index]?.serial?.test(serial.slice(since))) advance(null);
    },
    onDeviceEvent(e) {
      if (steps[index]?.event?.(e)) advance(e.us);
    },
  };
}
