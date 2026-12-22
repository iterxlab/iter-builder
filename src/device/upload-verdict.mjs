/**
 * [INPUT]: 依赖 node:fs / node:path。
 * [OUTPUT]: 对外提供 withRealExit(cmd)（esp8266 的 upload.py 换成由 WRAPPER 执行，esptool 抛过异常就以非零退出；其余命令原样返回）、
 *           statedFailure(toolName, r)（退出码恒为 0 的工具自己写明的失败句，没有则 null）。
 * [POS]: device 的“到底烧进去没有”；只收退出码不可信的两个工具，其余平台的上传以退出码为准（device/upload 经 build/recipe 的 runCommand）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { existsSync } from 'node:fs';
import path from 'node:path';

/* ------------------------------------------------------------------ *
 *  esp8266 核心的 tools/upload.py（3.1.0 – 3.1.2，至今的最新发布版）：
 *      try: esptool.main(…)   except Exception as e: 打印   finally: if any(sys.exc_info()): sys.exit(2)
 *  except 结束后 exc_info() 已经清空，所以接错芯片、端口打不开、写到一半断开，退出码都是 0。
 *  上游 2025-05 已改（esp8266/Arduino#9186），还没有发布。
 *  WRAPPER 先按 upload.py 自己的查找顺序载入同一个 esptool，记下 main 抛过的异常，再原样执行 upload.py：
 *  参数翻译、输出、它自己的非零退出都不变，只有“抛过异常却正常结束”改成退出 2。对修好的新版没有影响。
 *  经 -c 传入，不依赖包内的 .py 文件能否被外部 Python 读到（宿主可能把包打进归档）。
 * ------------------------------------------------------------------ */
const WRAPPER = `
import os, sys
sys.argv = sys.argv[1:]
script = sys.argv[0]
here = os.path.dirname(os.path.realpath(script))
raised = []
for name in ('pyserial', 'esptool'):
    sys.path.insert(0, os.path.join(here, name))
try:
    import esptool
except Exception:
    pass  # upload.py reports a broken install itself
else:
    real = esptool.main
    def main(*args, **kwargs):
        try:
            return real(*args, **kwargs)
        except Exception as e:
            raised.append(e)
            raise
    esptool.main = main
with open(script, 'rb') as f:
    code = compile(f.read(), script, 'exec')
exec(code, {'__name__': '__main__', '__file__': script})
if raised:
    sys.exit(2)
`;

export function withRealExit(cmd) {
  const at = cmd.argv.findIndex((a, i) => i > 0 && path.basename(a) === 'upload.py');
  if (at < 0 || !existsSync(path.join(path.dirname(cmd.argv[at]), 'esptool'))) return cmd;
  return { ...cmd, argv: [...cmd.argv.slice(0, at), '-c', WRAPPER, ...cmd.argv.slice(at)] };
}

/* adafruit-nrfutil（nRF52 板；PyPI 的 0.5.3.post16 与核心自带的 post17）：dfu serial 失败时打印这一句再 return False，退出码仍是 0。
 * 它是打包好的可执行文件，拿不到异常；这句是源码里失败分支唯一的开头，原因跟在后面 */
const NRFUTIL_FAILED = /^Failed to upgrade target\. Error is: .*$/m;

export function statedFailure(toolName, r) {
  return /nrfutil$/.test(toolName) ? NRFUTIL_FAILED.exec(r.stdout)?.[0].trim() ?? null : null;
}
