/**
 * [INPUT]: 依赖 Intl 时区与 LANG（判断是否在中国大陆）、ITERB_MIRROR / ITERB_MIRRORS 环境变量。
 * [OUTPUT]: 对外提供 mirrorMode(env) → 'cn'|'off'、candidates(url, {env, algo, hex, fileName}) → 有序候选 URL 列表、
 *           teamMirrors(env) → ITERB_MIRRORS 基址列表、indexCandidates(url, key, env) → 索引快照候选（团队镜像 → 上游）。
 * [POS]: core 的下载源选择；镜像只决定“先去哪取”，字节仍按索引里的校验和验证，失败自动回退官方源，所以镜像永远不可能注入错误内容。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* ------------------------------------------------------------------ *
 *  国内规则：官方维护的镜像（内容与上游逐字节相同）
 * ------------------------------------------------------------------ */
const CN_RULES = [
  ['https://github.com/espressif/', 'https://dl.espressif.cn/github_assets/espressif/'],
];

const CN_ZONES = new Set(['Asia/Shanghai', 'Asia/Chongqing', 'Asia/Chungking', 'Asia/Harbin', 'Asia/Urumqi', 'PRC']);

/** auto（默认）：时区或语言在中国大陆则启用 cn；也可显式 cn / off。 */
export function mirrorMode(env = process.env) {
  const v = String(env.ITERB_MIRROR ?? 'auto').toLowerCase();
  if (v === 'cn' || v === 'off') return v;
  let zone = '';
  try { zone = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch { /* 无 Intl 时区数据 */ }
  return CN_ZONES.has(zone) || /^zh_CN/i.test(env.LANG ?? '') ? 'cn' : 'off';
}

/**
 * 组织自建镜像的基址（ITERB_MIRRORS，逗号分隔，去掉末尾斜杠）。
 */
export function teamMirrors(env = process.env) {
  return String(env.ITERB_MIRRORS ?? '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
}

/**
 * 候选顺序：组织自建的内容寻址镜像（ITERB_MIRRORS，按 sha256 取）→ 国内规则改写 → 官方原地址。
 * @param {string} url
 * @param {{env?: object, algo?: string, hex?: string, fileName?: string}} o
 */
export function candidates(url, o = {}) {
  const env = o.env ?? process.env;
  const out = [];
  if (o.algo === 'sha256' && o.hex && o.fileName) {
    for (const base of teamMirrors(env)) out.push(`${base}/sha256/${o.hex}/${encodeURIComponent(o.fileName)}`);
  }
  if (mirrorMode(env) === 'cn') {
    for (const [from, to] of CN_RULES) if (url.startsWith(from)) out.push(to + url.slice(from.length));
  }
  out.push(url);
  return [...new Set(out)];
}

/**
 * 索引候选：团队镜像里 `iterb mirror export` 导出的快照（<base>/indexes/<key>，与本机缓存同名同形）→ 上游原地址。
 * 索引本身没有校验和（上游也没有），快照只来自团队自己配置的镜像；钉住的版本都在快照里，归档字节照常按校验和验证。
 * @returns {{url: string, snapshot: boolean}[]}
 */
export function indexCandidates(url, key, env = process.env) {
  return [...teamMirrors(env).map((base) => ({ url: `${base}/indexes/${key}`, snapshot: true })), { url, snapshot: false }];
}
