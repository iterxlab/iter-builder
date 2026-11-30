/**
 * [INPUT]: 依赖 process.platform/arch。
 * [OUTPUT]: 对外提供 hostId()、pickSystem(systems, host?)。
 * [POS]: store 的宿主匹配层；把 package_index 里的 host 三元组（x86_64-linux-gnu、arm64-apple-darwin…）
 *        映射到当前机器，带 Rosetta/WoW64 式的有序回退，与 Arduino 生态约定一致。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* ------------------------------------------------------------------ *
 *  每个宿主一串候选正则，越靠前越优先；ANY 永远兜底
 * ------------------------------------------------------------------ */
const R = {
  linuxArm: /arm.*-linux-gnueabihf/,
  linuxArm64: /(aarch64|arm64)-linux-gnu/,
  linux64: /x86_64-.*linux-gnu/,
  linux32: /i[3456]86-.*linux-gnu/,
  win64: /(amd64|x86_64)-.*(mingw32|cygwin)/,
  win32: /i[3456]86-.*(mingw32|cygwin)/,
  winArm64: /(arm64|aarch64)-.*(mingw32|cygwin)/,
  mac64: /x86_64-apple-darwin.*/,
  mac32: /i[3456]86-apple-darwin.*/,
  macArm64: /arm64-apple-darwin.*/,
  any: /^(\*|all)$/,
};

const CHAINS = {
  'linux-x64': [R.linux64],
  'linux-arm64': [R.linuxArm64],
  'linux-arm': [R.linuxArm],
  'linux-ia32': [R.linux32],
  'win32-x64': [R.win64, R.win32],
  'win32-ia32': [R.win32],
  'win32-arm64': [R.winArm64, R.win64, R.win32],
  /* Arduino 生态把 64 位 Intel Mac 的包也标成 i386-apple-darwin11，故保留该回退；
   * 真正的 32 位程序在运行时报 EBADARCH，由 build/recipe 翻译为 HOST_UNSUPPORTED */
  'darwin-arm64': [R.macArm64, R.mac64, R.mac32],
  'darwin-x64': [R.mac64, R.mac32],
};

export function hostId(platform = process.platform, arch = process.arch) {
  return `${platform}-${arch}`;
}

/**
 * 从 tool.systems 里挑当前宿主的条目；没有可用条目返回 null（调用方负责诚实报错）。
 * @param {{host: string}[]} systems
 */
export function pickSystem(systems, host = hostId()) {
  for (const re of [...(CHAINS[host] ?? []), R.any]) {
    const hit = systems.find((s) => re.test(s.host));
    if (hit) return hit;
  }
  return null;
}
