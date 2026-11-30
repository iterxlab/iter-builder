/**
 * [INPUT]: 依赖 ./api 的全部能力、./context 的 createContext、core/errors。
 * [OUTPUT]: 对外提供 Node API：createContext、update、search、install、list、remove、boards、build、upload、
 *           ports、monitor、prepareSimulation、simulate、simDevices、simPinObservations、simDescriptors、simDriverBypasses、simCapabilities、simulationBuildPlan、runtimeInfo、lib、doctor、gc、newSketch、mirror，以及 IterError/EXIT/VERSION。
 * [POS]: 包入口（package.json exports）；IDE、agent 与桌面端以库方式调用时只依赖这里。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
export * from './api.mjs';
export { createContext } from './context.mjs';
export { EXIT, IterError } from './core/errors.mjs';
export { VERSION } from './version.mjs';
