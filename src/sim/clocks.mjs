/**
 * [INPUT]: 无依赖。
 * [OUTPUT]: 运行结果、板卡能力和设备目录共用的引擎时钟事实。
 * [POS]: sim/；时钟由所选运行引擎决定。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
const WALL_CLOCK = 'QEMU runs on the host wall clock: simulated time, stimulus and check times follow real time and shift with host load';

export const CLOCKS = {
  avr8js: { controlled: true }, 'esp-emu': { controlled: true }, 'esp8266-wasm': { controlled: true }, rp2040js: { controlled: true }, renode: { controlled: true },
  qemu: { controlled: false, reason: WALL_CLOCK },
};
