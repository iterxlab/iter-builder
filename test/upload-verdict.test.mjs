/**
 * [INPUT]: 依赖 ./fake-platform 的离线假平台（现场给它加三块只有上传配方的板），src/api.mjs 的 upload 门面，本机 Python（没有就跳过 upload.py 两项）。
 * [OUTPUT]: 上传结论的回归：upload.py 吞掉 esptool 异常、adafruit-nrfutil 失败仍退出 0 时都报 UPLOAD_FAILED 并带回原话；
 *           成功时完整输出进 stdout / stderr，旧字段不变。
 * [POS]: test 的烧录结论测试；upload.py 是同结构的短脚本（官方那份的 try/except/finally 写法），不联网、不接板。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as api from '../src/api.mjs';
import { fakeContext } from './fake-platform.mjs';

const PYTHON = ['python3', 'python'].find((p) => spawnSync(p, ['-c', 'import sys; sys.exit(sys.version_info[0] != 3)']).status === 0);
const NEEDS_PYTHON = { skip: PYTHON ? false : 'no Python 3 on this machine' };
const WRONG_CHIP = 'This chip is ESP32 not ESP8266. Wrong --chip argument?';
const NRF_REASON = 'Failed to upgrade target. Error is: No data received on serial port. Not able to proceed.';
const UNKNOWN_CHIP = "WARNING: This chip doesn't appear to be a ESP8266 (chip magic value 0x12345678). Probably it is unsupported by this version of esptool.";

/* esp8266 核心 3.1.0 – 3.1.2 的写法：except 只打印；except 之后 finally 里的 exc_info() 已经清空，退出码是 0 */
const UPLOAD_PY = `import os, sys
sys.argv.pop(0)
here = os.path.dirname(os.path.realpath(__file__))
sys.path.insert(0, os.path.join(here, "esptool"))
import esptool
args = []
while sys.argv:
    args.append(sys.argv.pop(0))
try:
    esptool.main(args)
except Exception as e:
    sys.stderr.write('\\nA fatal esptool.py error occurred: %s' % e)
finally:
    if any(sys.exc_info()):
        sys.exit(2)
`;
const ESPTOOL_PY = `import sys
class FatalError(RuntimeError):
    pass
def main(args):
    print('esptool.py v3.0')
    print('args: ' + ' '.join(args))
    port = args[args.index('--port') + 1]
    if port == 'WRONG':
        raise FatalError('${WRONG_CHIP}')
    if port == 'USAGE':
        sys.exit(2)
    if port == 'UNKNOWN':
        print("${UNKNOWN_CHIP}")
    print('x' * 20000)
    sys.stderr.write('note on stderr\\n')
    print('Hash of data verified.')
`;
const NRFUTIL = `
if (process.argv.includes('GONE')) { console.log(${JSON.stringify(NRF_REASON)}); console.log('Possible causes:'); process.exit(0); }
console.log('Device programmed.');
`;

async function setup(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-upload-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fakeContext(root);
  const dir = path.join(root, 'home', 'packages', 'fake', 'hardware', 'fake', '1.0.0');
  await fs.mkdir(path.join(dir, 'tools', 'esptool'), { recursive: true });
  const board = (id, tool) => `${id}.name=${id}\n${id}.build.core=arduino\n${id}.build.variant=std\n${id}.upload.tool=${tool}\n`;
  const node = `"${process.execPath.replace(/\\/g, '/')}"`;
  await Promise.all([
    fs.appendFile(path.join(dir, 'boards.txt'), board('esp', 'esptool') + board('nrf', 'nrfutil')),
    fs.appendFile(path.join(dir, 'platform.txt'), [
      '', `tools.esptool.upload.pattern="${PYTHON}" -I "{runtime.platform.path}/tools/upload.py" --port "{serial.port}" write_flash 0x0 "{build.path}/{build.project_name}.bin"`,
      `tools.nrfutil.upload.pattern=${node} "{runtime.platform.path}/tools/nrfutil.cjs" dfu serial -p {serial.port}`, '',
    ].join('\n')),
    fs.writeFile(path.join(dir, 'tools', 'upload.py'), UPLOAD_PY),
    fs.writeFile(path.join(dir, 'tools', 'esptool', 'esptool.py'), ESPTOOL_PY),
    fs.writeFile(path.join(dir, 'tools', 'nrfutil.cjs'), NRFUTIL),
  ]);
  const sketch = path.join(root, 'blink');
  await fs.mkdir(sketch);
  await fs.writeFile(path.join(sketch, 'blink.ino'), 'void setup() {}\nvoid loop() {}\n');
  await fs.writeFile(path.join(sketch, 'blink.ino.bin'), 'BIN');
  const ctx = await fakeContext(root);
  return (id, port) => api.upload(ctx, { sketch, inputDir: sketch, fqbn: `fake:fake:${id}`, platformVersion: '1.0.0', port });
}
const failure = (p) => p.then((r) => assert.fail(`reported success: ${JSON.stringify(r).slice(0, 300)}`), (e) => e);

test('esptool failing inside upload.py is UPLOAD_FAILED with its own words, although the script exits 0', NEEDS_PYTHON, async (t) => {
  const upload = await setup(t);
  const e = await failure(upload('esp', 'WRONG'));
  assert.equal(e.code, 'UPLOAD_FAILED');
  assert.ok(e.message.includes(WRONG_CHIP), e.message);
  assert.ok(e.details.firstError.includes(WRONG_CHIP));
  assert.ok(e.details.stderr.includes(`A fatal esptool.py error occurred: ${WRONG_CHIP}`));
  assert.match(e.details.command, /upload\.py" --port "WRONG" write_flash/, 'the command shown is the platform recipe');
  assert.ok((await fs.readFile(e.details.logPath, 'utf8')).includes(WRONG_CHIP));
  assert.equal((await failure(upload('esp', 'USAGE'))).code, 'UPLOAD_FAILED', 'an exit code the script does pass on still counts');
});

test('a successful upload returns the whole tool output next to the fields it always had', NEEDS_PYTHON, async (t) => {
  const upload = await setup(t);
  const r = await upload('esp', 'UNKNOWN');
  assert.deepEqual([r.port, r.tool], ['UNKNOWN', 'esptool']);
  assert.match(r.command, /upload\.py" --port "UNKNOWN" write_flash 0x0 ".*blink\.ino\.bin"$/);
  assert.ok(r.stdout.startsWith('esptool.py v3.0'), 'from the first line');
  assert.ok(r.stdout.includes(UNKNOWN_CHIP));
  assert.ok(r.stdout.length > 20_000 && r.stdout.trimEnd().endsWith('Hash of data verified.'), 'to the last');
  assert.equal(r.stderr.trim(), 'note on stderr');
  assert.match(r.stdout, /args: --port UNKNOWN write_flash 0x0 .*blink\.ino\.bin/, 'esptool gets the same arguments');
});

test('adafruit-nrfutil exits 0 after a failed DFU; its failure line decides', async (t) => {
  const upload = await setup(t);
  const e = await failure(upload('nrf', 'GONE'));
  assert.equal(e.code, 'UPLOAD_FAILED');
  assert.equal(e.details.firstError, NRF_REASON);
  assert.ok(e.message.includes(NRF_REASON), e.message);
  const r = await upload('nrf', 'COM7');
  assert.equal(r.stdout.trim(), 'Device programmed.');
});
