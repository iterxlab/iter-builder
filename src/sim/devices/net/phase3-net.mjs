/**
 * [INPUT]: 依赖 ./can-transceiver 的 canTransceiver 与 ./sx127x 的 sx127x。
 * [OUTPUT]: 对外提供 PHASE3_NET_DEVICES = [canTransceiver, sx127x] 以及具名导出 canTransceiver、sx127x。
 * [POS]: sim/devices/net 的 Phase 3B 网络与总线外设汇总出口，供注册表统一接入而避免并行分支合并冲突。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { canTransceiver } from './can-transceiver.mjs';
import { sx127x } from './sx127x.mjs';

export const PHASE3_NET_DEVICES = [canTransceiver, sx127x];
export { canTransceiver, sx127x };
export default PHASE3_NET_DEVICES;
