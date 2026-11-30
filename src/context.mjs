/**
 * [INPUT]: 依赖 core/config 的 loadConfig，core/log 的 createLogger/eventLogger/silentLogger/completeLogger，core/ascii-home 的 resolveHome/hostPathMap/hostLogger。
 * [OUTPUT]: 对外提供 createContext({env, log, quiet, verbose, onEvent, fetch, node}) → {env, cfg, log, quiet, verbose, fetch, node, hostPaths?}。
 * [POS]: src 的运行上下文工厂；CLI 与 Node API 共用同一个上下文形状，模块之间只传 ctx，不读全局状态。
 *        也是 ITERB_HOME 的唯一解析点：Windows 上宿主给的 ITERB_HOME 含非 ASCII 时，ctx.env.ITERB_HOME 换成执行用的全 ASCII 目录
 *        （真实路径或共享 junction，见 core/ascii-home），之后所有模块、原生工具与缓存键只见它；ctx.hostPaths 记下两者的映射，
 *        日志在这里还原成宿主路径，结果与错误由 api 门面还原。宿主给的路径已是 ASCII 或非 Windows 时 env 原样不动、没有 hostPaths。
 *        宿主相关的两样东西由调用方注入：网络（fetch，桌面端可传 Electron net.fetch 以走系统代理）与
 *        运行替身脚本的 Node（node.execPath + node.env，Electron 里是自身加 ELECTRON_RUN_AS_NODE=1）。
 *        宿主自带的 log 按 core/log 的 LOGGER_METHODS 补全（没实现的方法是空操作），模块内部总能调用完整的日志接口。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { loadConfig } from './core/config.mjs';
import { completeLogger, createLogger, eventLogger, silentLogger } from './core/log.mjs';
import { hostLogger, hostPathMap, resolveHome } from './core/ascii-home.mjs';

/**
 * onEvent：结构化进度事件回调（step/info/progress/verbose/plan/phase/units/simtime，形状见 core/log），给它就不再输出人读日志。
 * log：宿主自己的日志对象（与 createLogger 同接口），缺的方法补成空操作。
 * fetch：全部下载与索引请求所用的 fetch，默认全局 fetch。
 * node：{execPath, env}，构建配方里的替身脚本用它运行进程内实现，默认当前 Node。
 */
export async function createContext({ env = process.env, log, quiet = false, verbose = false, onEvent, fetch, node } = {}) {
  const chosen = log ? completeLogger(log) : (onEvent ? eventLogger(onEvent, { verbose }) : quiet ? silentLogger : createLogger({ verbose }));
  const hostPaths = hostPathMap(await resolveHome(env));
  const runEnv = hostPaths ? { ...env, ITERB_HOME: hostPaths.exec } : env;
  /* 事件模式下 stderr 只能有 NDJSON：工具原始输出（如 avrdude 进度）不再直通 */
  return {
    env: runEnv, quiet: quiet || Boolean(onEvent), verbose, cfg: await loadConfig(runEnv), log: hostPaths ? hostLogger(chosen, hostPaths) : chosen,
    fetch: fetch ?? globalThis.fetch,
    node: { execPath: node?.execPath ?? process.execPath, env: node?.env ?? {} },
    ...(hostPaths ? { hostPaths } : {}),
  };
}
