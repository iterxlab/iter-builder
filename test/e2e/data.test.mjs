/**
 * [INPUT]: 依赖 bin/iterb.mjs（子进程）、网络（ESP32 / ESP8266 索引、工具链与 mklittlefs 按需下载）、esp-emu / Espressif QEMU。
 * [OUTPUT]: data/ → 文件系统镜像的端到端证据：ESP32-C3 编译 + LittleFS 镜像（mklittlefs 解包回同样的文件，与直接对源目录运行 mklittlefs 列表一致）、
 *           esp-emu 里固件 LittleFS.begin() 读出 data/ 的文件、经典 ESP32 在 QEMU 里同样读出、SPIFFS 镜像、ESP8266 按 boards.txt 布局出镜像、
 *           超容量与超长名字的结构化错误、上传配方把镜像写到分区偏移（不存在的端口，看命令形状）。
 * [POS]: test/e2e 的数据镜像证据；ITERB_E2E=1 时运行。ITERB_HOME 给了就复用（已装的 ESP32 平台省下载），否则用临时目录。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'iterb.mjs');
const enabled = process.env.ITERB_E2E === '1';
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'iterb-data-e2e-'));
const home = process.env.ITERB_HOME || path.join(work, 'home');
const env = { ...process.env, ITERB_HOME: home, ITERB_REUSE_ARDUINO: '0' };
const exe = (name) => (process.platform === 'win32' ? `${name}.exe` : name);

function iterbRaw(...args) {
  const r = spawnSync(process.execPath, [BIN, ...args, '--json'], { encoding: 'utf8', env, timeout: 30 * 60_000 });
  return JSON.parse(r.stdout || '{}');
}
function iterb(...args) {
  const out = iterbRaw(...args);
  assert.equal(out.ok, true, `${args.join(' ')} failed: ${JSON.stringify(out.error ?? out).slice(0, 4000)}`);
  return out.data;
}

const READER = `#include <LittleFS.h>
void setup(){
  Serial.begin(115200);
#ifdef ESP8266
  if(!LittleFS.begin()){Serial.println("MOUNT FAIL");return;}
#else
  if(!LittleFS.begin(false)){Serial.println("MOUNT FAIL");return;}
#endif
  File f=LittleFS.open("/hello.txt","r");
  if(!f){Serial.println("OPEN FAIL");return;}
  Serial.print("DATA:");Serial.println(f.readString());
  f.close();
  File g=LittleFS.open("/web/index.html","r");
  if(g){Serial.print("SUB:");Serial.println(g.readString());g.close();}
}
void loop(){delay(100);}
`;

function sketch(name, code = READER) {
  const dir = path.join(work, name);
  fs.mkdirSync(path.join(dir, 'data', 'web'), { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.ino`), code);
  fs.writeFileSync(path.join(dir, 'data', 'hello.txt'), 'hello from littlefs');
  fs.writeFileSync(path.join(dir, 'data', 'web', 'index.html'), '<h1>iterb</h1>');
  fs.writeFileSync(path.join(dir, 'data', 'blob.bin'), Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 7) & 0xff)));
  return dir;
}

const files = (root) => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter((d) => d.isFile())
  .map((d) => path.relative(root, path.join(d.parentPath ?? d.path, d.name)).split(path.sep).join('/')).sort();
const toolExe = (tool) => { const [packager, rest] = tool.split(':'); const [name, version] = rest.split('@'); return path.join(home, 'packages', packager, 'tools', name, version, exe(name)); };

const C3 = 'esp32:esp32:esp32c3';
let c3;

test('ESP32-C3: build --data yields a LittleFS image that mklittlefs unpacks back to the same files', { skip: !enabled }, () => {
  c3 = sketch('FsC3');
  const r = iterb('build', c3, '-b', C3, '--data', path.join(c3, 'data'));
  assert.equal(r.data.filesystem, 'littlefs');
  assert.deepEqual(r.data.partition, { offset: 0x290000, size: 0x160000, label: 'spiffs', source: 'partition-table' });
  assert.deepEqual(r.data.geometry, { page: 256, block: 4096 });
  assert.equal(r.data.files, 3);
  assert.equal(r.data.bytes, 19 + 14 + 5000);
  const art = r.artifacts.find((a) => a.name === 'data.littlefs.bin');
  assert.equal(art.sha256, r.data.imageSha256);
  assert.equal(fs.statSync(art.path).size, 0x160000);
  const mk = toolExe(r.data.tool);
  const out = path.join(work, 'unpacked');
  /* mklittlefs 把 -u 的目标拼在 ./ 之后：给相对路径并在 work 下运行 */
  const u = spawnSync(mk, ['-u', 'unpacked', '-p', '256', '-b', '4096', '-s', String(0x160000), art.path], { encoding: 'utf8', cwd: work });
  assert.equal(u.status, 0, u.stderr);
  assert.deepEqual(files(out), ['blob.bin', 'hello.txt', 'web/index.html']);
  for (const f of files(out)) assert.deepEqual(fs.readFileSync(path.join(out, f)), fs.readFileSync(path.join(c3, 'data', f)), f);
  /* 与 Arduino IDE 的 LittleFS 上传插件同参数直接对源目录运行 mklittlefs：文件、大小、时间戳列表一致
   * （mklittlefs 4.x 另写入一个以秒计的创建时间，所以两次运行的镜像只在同一秒内逐字节相同） */
  const direct = path.join(work, 'direct.bin');
  const d = spawnSync(mk, ['-c', path.join(c3, 'data'), '-p', '256', '-b', '4096', '-s', String(0x160000), direct], { encoding: 'utf8' });
  assert.equal(d.status, 0, d.stderr);
  const list = (img) => spawnSync(mk, ['-l', img], { encoding: 'utf8' }).stdout.split('\n').filter((l) => /\t\//.test(l) && !/<dir>/.test(l)).sort();
  assert.deepEqual(list(art.path), list(direct));
});

test('ESP32-C3: esp-emu boots the firmware with the image in flash and LittleFS reads data/', { skip: !enabled }, () => {
  const r = iterb('sim', c3, '-b', C3, '--data', path.join(c3, 'data'), '--duration', '3s', '--until', 'SUB:.*\\n', '--expect', 'DATA:hello from littlefs', '--expect', 'SUB:<h1>iterb</h1>');
  assert.equal(r.engine, 'esp-emu');
  assert.equal(r.data.files, 3);
  assert.match(r.firmware.image.path, /flash\.bin$/);
  const plain = iterb('sim', c3, '-b', C3, '--duration', '1s', '--until', 'FAIL');
  assert.match(plain.serial, /MOUNT FAIL/);
});

test('ESP32-C3: SPIFFS images use the same partition; data errors are structured', { skip: !enabled }, () => {
  const r = iterb('build', c3, '-b', C3, '--data', path.join(c3, 'data'), '--filesystem', 'spiffs');
  assert.equal(r.data.filesystem, 'spiffs');
  assert.equal(r.data.partition.offset, 0x290000);
  assert.ok(r.artifacts.some((a) => a.name === 'data.spiffs.bin'));
  /* SPIFFS 名字空间是扁平的整条路径：/web/index.html 在 32 字节缓冲之内；超过的在编译前就失败 */
  const long = path.join(work, 'long'); fs.mkdirSync(long); fs.writeFileSync(path.join(long, `${'x'.repeat(31)}.txt`), '1');
  const e1 = iterbRaw('build', c3, '-b', C3, '--data', long, '--filesystem', 'spiffs');
  assert.equal(e1.error.code, 'DATA_PATH_TOO_LONG');
  assert.deepEqual([e1.error.details.bytes, e1.error.details.limit], [36, 31]);
  const big = path.join(work, 'big'); fs.mkdirSync(big); fs.writeFileSync(path.join(big, 'big.bin'), Buffer.alloc(0x170000));
  const e2 = iterbRaw('build', c3, '-b', C3, '--data', big);
  assert.equal(e2.error.code, 'DATA_IMAGE_TOO_LARGE');
  assert.deepEqual([e2.error.details.bytes, e2.error.details.partitionSize], [0x170000, 0x160000]);
  const e3 = iterbRaw('build', c3, '-b', C3, '--data', path.join(work, 'none'));
  assert.equal(e3.error.code, 'DATA_DIR_MISSING');
  const e4 = iterbRaw('build', c3, '-b', 'arduino:avr:uno', '--data', path.join(c3, 'data'));
  assert.equal(e4.error.code, 'DATA_STORAGE_UNSUPPORTED');
});

test('ESP32-C3: upload writes the image at the partition offset through the platform recipe', { skip: !enabled }, () => {
  const e = iterbRaw('upload', c3, '-b', C3, '-p', process.platform === 'win32' ? 'COM250' : '/dev/ttyITERB0', '--data', path.join(c3, 'data'), '--data-only');
  assert.equal(e.error.code, 'UPLOAD_FAILED');
  assert.match(e.error.details.command, /write-flash .*-z --flash-mode keep --flash-freq keep --flash-size keep 0x290000 .*data\.littlefs\.bin/);
  assert.doesNotMatch(e.error.details.command, /0x10000 /);
});

test('classic ESP32: QEMU merged flash carries the image and LittleFS reads data/', { skip: !enabled }, () => {
  const dir = sketch('FsEsp32');
  const r = iterb('sim', dir, '-b', 'esp32:esp32:esp32', '--data', path.join(dir, 'data'), '--duration', '30s', '--until', 'SUB:.*\\n', '--expect', 'DATA:hello from littlefs', '--expect', 'SUB:<h1>iterb</h1>');
  assert.equal(r.engine, 'qemu');
});

test('ESP8266: the filesystem area comes from boards.txt (eesz menu); FS:none is a clear error', { skip: !enabled }, () => {
  const dir = sketch('Fs8266');
  const r = iterb('build', dir, '-b', 'esp8266:esp8266:nodemcuv2:eesz=4M2M', '--data', path.join(dir, 'data'));
  assert.deepEqual(r.data.partition, { offset: 0x200000, size: 0x3fa000 - 0x200000, label: null, source: 'boards.txt' });
  assert.deepEqual(r.data.geometry, { page: 256, block: 8192 });
  const mk = toolExe(r.data.tool);
  const out = path.join(work, 'unpacked8266');
  assert.equal(spawnSync(mk, ['-u', 'unpacked8266', '-p', '256', '-b', '8192', '-s', String(r.data.partition.size), r.data.image], { cwd: work }).status, 0);
  assert.deepEqual(files(out), ['blob.bin', 'hello.txt', 'web/index.html']);
  const e = iterbRaw('build', dir, '-b', 'esp8266:esp8266:nodemcuv2:eesz=4M', '--data', path.join(dir, 'data'));
  assert.equal(e.error.code, 'DATA_PARTITION_MISSING');
});
