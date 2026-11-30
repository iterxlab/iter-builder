/**
 * [INPUT]: 无依赖。
 * [OUTPUT]: 对外提供 IterError、fail、EXIT 退出码表。
 * [POS]: core 的错误语义根；所有模块抛 IterError，CLI 统一翻译成 {ok:false,error} 信封与退出码。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* ------------------------------------------------------------------ *
 *  退出码：0 成功 · 1 业务失败 · 2 用法错误 · 3 环境缺失 · 4 校验不通过
 * ------------------------------------------------------------------ */
export const EXIT = Object.freeze({ OK: 0, ERROR: 1, USAGE: 2, ENV: 3, VERIFY: 4 });

export class IterError extends Error {
  /**
   * @param {string} code    稳定的机器可读错误码（SCREAMING_SNAKE）
   * @param {string} message 人读描述
   * @param {{fix?: string, exit?: number, details?: object, cause?: unknown}} [extra]
   */
  constructor(code, message, extra = {}) {
    super(message, extra.cause === undefined ? undefined : { cause: extra.cause });
    this.code = code;
    this.fix = extra.fix;
    this.exit = extra.exit ?? EXIT.ERROR;
    this.details = extra.details;
  }
}

/** 抛出 IterError 的便捷写法：throw fail(...) 让控制流在调用点一眼可见。 */
export function fail(code, message, extra) {
  return new IterError(code, message, extra);
}
