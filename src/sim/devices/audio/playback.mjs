/**
 * [INPUT]: 设备的 io（after、nowUs、drive、has、mark）。
 * [OUTPUT]: 对外提供 trackClock(io, {trackMs, busy, onEnd})：播放器共用的曲目进度与 BUSY 脚（播放 / 暂停 / 停止，剩余时长随暂停冻结），以及 busyLevels(active)。
 * [POS]: sim/devices/audio 的播放器公共部件，jq-dy-player、trigger-player 共用；声音本身不建模，只按曲目时长推进。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/** BUSY 脚的有效电平 'high' | 'low' → {playing, idle} 两个电平。 */
export const busyLevels = (active) => (active === 'high' ? { playing: 1, idle: 0 } : { playing: 0, idle: 1 });

/**
 * trackMs() 每次开始播放时取当前曲目时长；busy 是 busyLevels 的结果（没有 BUSY 脚时照样给，引脚不接就不驱动）；
 * onEnd(track) 在一首播到结尾时回调，由设备决定下一步（循环、下一首、停止）。
 */
export function trackClock(io, { trackMs, busy, onEnd }) {
  let status = 'stopped'; let track = 1; let remainingUs = 0; let startedUs = 0; let cancel = null;

  const drive = () => { if (io.has('busy')) io.drive('busy', status === 'playing' ? busy.playing : busy.idle); };
  const set = (next) => { status = next; drive(); io.mark(); };
  const freeze = () => {
    if (status === 'playing') remainingUs -= io.nowUs() - startedUs;
    cancel?.(); cancel = null;
  };
  const run = () => {
    startedUs = io.nowUs();
    cancel = io.after(Math.max(0, remainingUs), () => { cancel = null; remainingUs = 0; onEnd(track); });
  };
  return {
    get status() { return status; },
    get track() { return track; },
    /* 从头播第 n 首 */
    play(n) { freeze(); track = n; remainingUs = trackMs() * 1000; set('playing'); run(); io.emit('play', { track }); },
    pause() { if (status !== 'playing') return; freeze(); set('paused'); },
    /* 暂停中接着播；停止时不动（由设备决定是否从头播） */
    resume() { if (status !== 'paused' || remainingUs <= 0) return false; set('playing'); run(); return true; },
    stop() { freeze(); remainingUs = 0; set('stopped'); },
    /* 只改指针，不播放 */
    point(n) { track = n; io.mark(); },
    /* 断电：停掉计时，不驱动 BUSY */
    off() { cancel?.(); cancel = null; status = 'stopped'; remainingUs = 0; if (io.has('busy')) io.drive('busy', null); },
    idle() { drive(); },
  };
}
