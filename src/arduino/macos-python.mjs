/**
 * [INPUT]: 依赖平台属性、core/proc 的无 shell 执行、core/abort 与宿主 PATH。
 * [OUTPUT]: imagePythonTools 找出镜像步骤引用的 Python 工具，findPython 供体检探测，prepareMacPython 只绑定本次使用的工具路径。
 * [POS]: macOS 的宿主依赖检查。体检和构建使用同一探针，不改全局环境或用户平台文件。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { throwIfAborted } from '../core/abort.mjs';
import { EXIT, fail } from '../core/errors.mjs';
import { run } from '../core/proc.mjs';

const PYTHON = /^\s*(?:python3|"python3"|'python3')(?= |$)/;

/** 只看命令首词引用的工具。直接写在配方里的命令和已指定解释器的工具都照旧执行。 */
export function imagePythonTools(props, keys) {
  const tools = new Set();
  for (const key of keys) {
    if (!key.startsWith('recipe.objcopy.') || !key.endsWith('.pattern')) continue;
    const tool = /^\s*\{(tools\.[^{}]+\.cmd)\}(?= |$)/.exec(props.get(key))?.[1];
    if (tool && PYTHON.test(props.get(tool))) tools.add(tool);
  }
  return tools;
}

// Finder 启动的应用通常缺少独立安装的 Python 路径。保留已有搜索顺序，只补标准安装入口。
export async function findPython(signal) {
  const dirs = new Set([...(process.env.PATH ?? '/usr/bin:/bin').split(':'), '/opt/homebrew/bin', '/usr/local/bin']);
  const probe = async (cmd, args) => {
    throwIfAborted(signal, 'Python 3 check');
    const result = await run(cmd, args, { signal, timeoutMs: 5000 });
    throwIfAborted(signal, 'Python 3 check');
    return result;
  };
  for (const dir of dirs) {
    if (!path.isAbsolute(dir) || /["{}\r\n]/.test(dir)) continue;
    const exe = path.join(dir, 'python3');
    const real = await fs.realpath(exe).catch(() => null);
    if (!real) continue;
    // 无开发工具时系统占位程序会弹出安装框，不能用它是否存在来判断。
    if (real === '/usr/bin/python3' && (await probe('/usr/bin/xcode-select', ['-p'])).code !== 0) continue;
    const result = await probe(exe, ['--version']);
    if (result.code === 0 && /^Python 3\./.test(result.stdout.trim())) return exe;
  }
  throwIfAborted(signal, 'Python 3 check');
  throw fail('HOST_TOOL_MISSING', 'macOS: image generation needs a working python3', {
    exit: EXIT.ENV, fix: 'Install Python 3 or the Xcode Command Line Tools, then restart the app and retry.',
  });
}

export async function prepareMacPython(props, keys, signal) {
  const tools = imagePythonTools(props, keys);
  if (!tools.size) return;
  const exe = await findPython(signal);
  // 只替换解释器首词。脚本路径、其余占位符及参数继续由原配方展开。
  for (const tool of tools) props.set(tool, props.get(tool).replace(PYTHON, () => `"${exe}"`));
}
