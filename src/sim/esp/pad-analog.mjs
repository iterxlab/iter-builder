/**
 * [INPUT]: 依赖 ./cosim 的 createEspCosim。
 * [OUTPUT]: 对外兼容导出 createPadAnalog({chip, version}) → {bind(emu), drive(gpio, volts), drain()}。
 * [POS]: sim/esp 的 ADC 焊盘兼容入口；实际联合仿真协议实现已统一收口至 ./cosim.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { createEspCosim } from './cosim.mjs';

export function createPadAnalog({ chip, version }) {
  const cosim = createEspCosim({ chip, version });
  return {
    bind: (emu) => cosim.bind(emu),
    drive: (gpio, volts) => cosim.driveAnalog(gpio, volts),
    drain: () => cosim.drain(),
  };
}
