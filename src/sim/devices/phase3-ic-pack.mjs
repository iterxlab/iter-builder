/**
 * [INPUT]: 依赖 ./input/{tca9548a,hc165,mcp3008,pcf8591,hlw8012}.mjs、./display/ht16k33.mjs、./uart/described-engine.mjs（describedUartDevice）与 ./uart/described/bl0942.mjs。
 * [OUTPUT]: 对外提供 PHASE3_IC_PACK_DEVICES（7 颗 Phase 3C 目录高频芯片数组：[tca9548a, hc165, mcp3008, pcf8591, hlw8012, bl0942, ht16k33]）以及各具名设备与 bl0942Descriptor。
 * [POS]: sim/devices 的 Phase 3C 汇总出口；协调器在 src/sim/devices/index.mjs 展开 ...PHASE3_IC_PACK_DEVICES 即可统一完成注册，避免多分支并行合并冲突。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { ht16k33 } from './display/ht16k33.mjs';
import { hc165 } from './input/hc165.mjs';
import { hlw8012 } from './input/hlw8012.mjs';
import { mcp3008 } from './input/mcp3008.mjs';
import { pcf8591 } from './input/pcf8591.mjs';
import { tca9548a } from './input/tca9548a.mjs';
import { describedUartDevice } from './uart/described-engine.mjs';
import bl0942Descriptor from './uart/described/bl0942.mjs';

export const bl0942 = describedUartDevice(bl0942Descriptor);

export const PHASE3_IC_PACK_DEVICES = [
  tca9548a,
  hc165,
  mcp3008,
  pcf8591,
  hlw8012,
  bl0942,
  ht16k33,
];

export {
  bl0942Descriptor,
  hc165,
  hlw8012,
  ht16k33,
  mcp3008,
  pcf8591,
  tca9548a,
};
