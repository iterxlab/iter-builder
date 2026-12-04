/**
 * [INPUT]: 依赖 ./output/opto-coupler.mjs（optoCoupler、OPTO_COUPLER_CHIPS）与 ./input/analog-conditioner.mjs（analogConditioner、ANALOG_CONDITIONER_CHIPS）。
 * [OUTPUT]: 对外提供 PHASE3_PHYSICAL_DEVICES = [optoCoupler, analogConditioner] 以及具名导出。
 * [POS]: sim/devices 的 Phase 3A 物理隔离与模拟调理设备聚合出口；供协调器接入注册表 index.mjs 与离线单测复用。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { ANALOG_CONDITIONER_CHIPS, analogConditioner } from './input/analog-conditioner.mjs';
import { OPTO_COUPLER_CHIPS, optoCoupler } from './output/opto-coupler.mjs';

export { optoCoupler, OPTO_COUPLER_CHIPS, analogConditioner, ANALOG_CONDITIONER_CHIPS };
export const PHASE3_PHYSICAL_DEVICES = [optoCoupler, analogConditioner];
