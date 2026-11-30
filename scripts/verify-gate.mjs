#!/usr/bin/env node
/**
 * [INPUT]: 依赖 test/sim/firmware.test.mjs 里已有的真实固件端到端用例（首次运行会联网安装平台与库）。
 * [OUTPUT]: 合并门槛：按芯片家族各跑一条“编固件（ESP 带替身）+ 接电路仿真 + 断言”的端到端用例，任一失败退出码非 0。
 *           覆盖 AVR（avr8js）、ESP32-S3（Xtensa，esp-emu）、ESP32-C3（RISC-V，esp-emu）、经典 ESP32（QEMU）。
 * [POS]: scripts 的本机验收工具；改动仿真、替身、构建配方后合并 dev 之前必须跑通（AGENTS.md「开发」）。
 *        npm test 默认跳过联网端到端用例，61549ba 的替身在 RISC-V 上编不过就是这样漏过的；门槛只挑每个家族一条，几分钟内出结果。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* 每个芯片家族一条：用例名前缀与 test/sim/firmware.test.mjs 中的 test() 标题一致 */
export const GATE_CASES = [
  ['avr8js（AVR）', 'UNO: button through INPUT_PULLUP, hardware PWM duty, ADC reading'],
  ['esp-emu（ESP32-C3，RISC-V）', 'ESP32-C3 (esp-emu): real Wire/SPI/LEDC/RMT/ADC calls reach device models through the shim'],
  ['esp-emu（ESP32-S3，Xtensa）', 'ESP32-S3 (esp-emu): same firmware, same data'],
  ['QEMU（经典 ESP32）', 'ESP32 classic (QEMU): same firmware, same data'],
];

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const pattern = `^(${GATE_CASES.map(([, name]) => escape(name)).join('|')})$`;

const r = spawnSync(process.execPath, ['--test', '--test-concurrency=1', `--test-name-pattern=${pattern}`, 'test/sim/firmware.test.mjs'], {
  cwd: ROOT, stdio: 'inherit', env: { ...process.env, ITERB_E2E: '1' },
});
console.log(`\ngate: ${GATE_CASES.map(([family]) => family).join(' · ')} → ${r.status === 0 ? 'PASS' : 'FAIL'}`);
process.exit(r.status ?? 1);
