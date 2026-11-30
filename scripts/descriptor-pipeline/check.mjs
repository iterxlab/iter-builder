#!/usr/bin/env node
/**
 * [INPUT]: ledger.json（逐芯片的状态、库、固件结果、拒绝理由）与 src/sim/devices/described 的 DESCRIPTORS、设备目录 describeDevices()；
 *          命令行 [--desktop <out.json>] [--json]。
 * [OUTPUT]: audit() → {rows, problems}：每个 done / wip 条目的描述文件能编译、写了 chips 与数据手册（名称、版本、URL、章节）、有单元测试组、固件用例与 sketch；
 *           done 必须 UNO 固件通过（第 3 步）；rejected 必须写理由；同一型号不能已被别的设备的 chips 覆盖。
 *           CLI 打印状态表，有问题退出码 1；--desktop 写宿主芯片对照行（芯片 → type、总线、地址、出处），由目录事实派生；chipsBy 按地址分时 I2C 行只留该型号的地址。
 * [POS]: scripts/descriptor-pipeline 的检查点；test/sim/descriptor-pipeline.test.mjs 在 npm test 里调用 audit()，账本与仓库不一致就失败。
 * [PROTOCOL]: 变更时更新此头部，然后检查 README.md
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { addressKey, compileDescriptor } from '../../src/sim/devices/described/engine.mjs';
import { DESCRIPTORS } from '../../src/sim/devices/described/index.mjs';
import { describeDevices } from '../../src/sim/devices/index.mjs';

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const root = (p) => here(`../../${p}`);
export const LEDGER = here('./ledger.json');
/* 单元测试 test/sim/db-<族>.test.mjs、固件用例 test/sim/db-<族>.firmware.test.mjs（每个文件一组芯片） */
const testFiles = (firmware) => readdirSync(root('test/sim')).filter((f) => /^db-[a-z0-9-]+(?:\.firmware)?\.test\.mjs$/.test(f) && f.endsWith('.firmware.test.mjs') === firmware)
  .map((f) => ({ file: `test/sim/${f}`, text: readFileSync(root(`test/sim/${f}`), 'utf8') }));
const STATUSES = ['done', 'wip', 'rejected'];

export function audit(ledger = JSON.parse(readFileSync(LEDGER, 'utf8'))) {
  const problems = []; const rows = [];
  const unit = testFiles(false); const firmware = testFiles(true);
  const catalog = describeDevices();
  const claimed = new Map();
  for (const d of catalog) for (const chip of d.chips) if (!claimed.has(chip)) claimed.set(chip, d.type);
  for (const e of ledger.chips) {
    const where = e.type ?? e.chip;
    if (!STATUSES.includes(e.status)) { problems.push(`${where}: status must be ${STATUSES.join(' | ')}`); continue; }
    if (e.status === 'rejected') {
      if (!e.chip || !e.reason || !e.goesTo) problems.push(`${where}: a rejected chip needs chip, reason and goesTo (hand-written model / engine capability / not modelled)`);
      rows.push({ type: '-', chips: e.chip, status: 'rejected', library: e.library ?? '-', uno: '-', c3: '-', note: e.reason });
      continue;
    }
    const d = DESCRIPTORS[e.type];
    if (!d) { problems.push(`${where}: no descriptor registered in src/sim/devices/described/index.mjs`); continue; }
    const { problems: compile } = compileDescriptor(d);
    problems.push(...compile.map((p) => `${where}: ${p}`));
    if (!d.chips?.length) problems.push(`${where}: descriptor declares no chips`);
    for (const chip of d.chips ?? []) if (claimed.get(chip) !== e.type && !(claimed.get(chip) ?? '').startsWith(`${e.type}-`)) problems.push(`${where}: ${chip} is already covered by ${claimed.get(chip)}`);
    for (const sheet of d.datasheet ?? []) if (!/^https?:\/\//.test(sheet.url ?? '') || !sheet.version) problems.push(`${where}: datasheet "${sheet.name}" needs url and version (revision)`);
    if (!unit.some((f) => f.text.includes(`'${e.type}: `))) problems.push(`${where}: no unit tests named '${e.type}: …' in test/sim/db-*.test.mjs`);
    if (!firmware.some((f) => f.text.includes(`skip('${e.type}')`))) problems.push(`${where}: no firmware case skip('${e.type}') in test/sim/db-*.firmware.test.mjs`);
    if (!existsSync(root(`test/sim/sketches/db_${e.sketch ?? e.type}`))) problems.push(`${where}: no sketch test/sim/sketches/db_${e.sketch ?? e.type}/`);
    if (!e.library) problems.push(`${where}: no Arduino library recorded`);
    if (e.status === 'done' && e.firmware?.uno !== 'pass') problems.push(`${where}: "done" needs the UNO firmware run to pass (step 3)`);
    rows.push({ type: e.type, chips: (d.chips ?? []).join(' '), status: e.status, library: e.library ?? '-', uno: e.firmware?.uno ?? '-', c3: e.firmware?.c3 ?? '-', note: e.note ?? '' });
  }
  return { rows, problems };
}

/** 桌面端对照行：done 的描述文件，每个型号一行；地址来自描述文件 address.allowed，出处是数据手册名称与版本。 */
export function desktopRows(ledger = JSON.parse(readFileSync(LEDGER, 'utf8'))) {
  return ledger.chips.filter((e) => e.status === 'done').flatMap((e) => {
    const d = DESCRIPTORS[e.type];
    const addresses = d.address ? (d.address.allowed ?? [d.address.default]).map((a) => (typeof a === 'string' ? parseInt(a, 16) : a)) : [];
    const source = d.datasheet.map((s) => `${s.name} ${s.version}`).join('; ');
    const buses = [...(d.address ? [{ type: e.type, bus: 'i2c', addresses }] : []), ...(d.spi ? [{ type: d.address ? `${e.type}-spi` : e.type, bus: 'spi', addresses: [] }] : [])];
    /* chipsBy 按地址分（订货型号定地址）：I2C 行只留这个型号覆盖的地址 */
    const only = (chip, b) => (b.bus === 'i2c' && d.chipsBy?.param === 'address'
      ? { ...b, addresses: b.addresses.filter((a) => d.chipsBy.values[addressKey(a)]?.includes(chip)) } : b);
    return d.chips.flatMap((chip) => buses.map((b) => ({ chip, ...only(chip, b), source })));
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const args = process.argv.slice(2);
  const { rows, problems } = audit();
  if (args.includes('--json')) console.log(JSON.stringify({ rows, problems }, null, 2));
  else {
    const cols = ['type', 'chips', 'status', 'library', 'uno', 'c3'];
    console.log(cols.join(' | '));
    for (const r of rows) console.log(cols.map((c) => r[c]).join(' | ') + (r.status === 'rejected' ? `  (${r.note})` : ''));
    const count = (s) => rows.filter((r) => r.status === s).length;
    console.log(`\ndone ${count('done')} · wip ${count('wip')} · rejected ${count('rejected')}`);
    for (const p of problems) console.log(`PROBLEM ${p}`);
  }
  const out = args.indexOf('--desktop');
  if (out >= 0) writeFileSync(args[out + 1], JSON.stringify(desktopRows(), null, 2) + '\n');
  process.exitCode = problems.length ? 1 : 0;
}
