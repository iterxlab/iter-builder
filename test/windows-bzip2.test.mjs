/**
 * [INPUT]: 依赖 extractArchive、readBzip2、临时目录及 Python tarfile/bz2 生成的离线夹具。
 * [OUTPUT]: 验证 Windows 缺少 bzip2 过滤器时的 STM32 安装、跨块解码、校验、取消和暂存回滚。
 * [POS]: store 解包的 Windows 宿主回归；只模拟旧版系统 tar 的报错，不接触真实工具链。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import child from 'node:child_process';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readBzip2 } from '../src/store/bzip2.mjs';
import { extractArchive } from '../src/store/extract.mjs';

const platform = Buffer.from('QlpoMTFBWSZTWTL7o+4AAHV/gMqQAIBAA/+CAEIMAGMH3kAICCAAdQ1Jp6g0NAGQ9TRpoaCSiNMk2oP1BMhkBpm36Y9CCNKEI4/WkNZXFAhwM8dKHqHNwmi8IDUoDCLBShJlqLmlU1yTG+xgnm9iYG+MO5fPoxJ20+iSDcXckU4UJAy+6PuA', 'base64');

async function temporaryDirectory(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'iterb-bzip2-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

test('Windows: STM32 tar.bz2 installs without the system bzip2 filter', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = await temporaryDirectory(t);
  const archive = path.join(dir, 'STM32-3.1.0.tar.bz2');
  const dest = path.join(dir, 'stm32');
  await fs.writeFile(archive, platform);
  const spawn = child.spawn;
  t.mock.method(child, 'spawn', (bin, args, opts) => {
    if (path.basename(bin) !== 'tar.exe') return spawn(bin, args, opts);
    if (args[0] === '--version') return spawn(process.execPath, ['-e', 'console.log("bsdtar - libarchive zlib")'], opts);
    const error = "tar.exe: Error opening archive: Can't initialize filter; unable to run program bzip2 -d";
    return spawn(process.execPath, ['-e', `console.error(${JSON.stringify(error)}); process.exitCode=1`], opts);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  await extractArchive(archive, dest);
  assert.equal(await fs.readFile(path.join(dest, 'platform.txt'), 'utf8'), 'name=STM32\n');

  // tar 已经结束，但流校验不完整时仍须失败，原安装保留。
  await fs.writeFile(path.join(dest, 'keep'), 'old');
  await fs.writeFile(archive, platform.subarray(0, -2));
  await assert.rejects(extractArchive(archive, dest), { code: 'ARCHIVE_INVALID' });
  assert.equal(await fs.readFile(path.join(dest, 'keep'), 'utf8'), 'old');
  const escape = Buffer.from('QlpoMTFBWSZTWdyEs4cAAFtbgMmAYAH9gACAagBeQAgIIABUNIBGmEbU0zSYSSj1BoZDEAfVyLEIPXBCIt1tia5wvQIYGIyJOJ2EGsguvgORveofIiYQZ07X8SIgNi7kinChIbkJZw4=', 'base64');
  await fs.writeFile(archive, escape);
  await assert.rejects(extractArchive(archive, dest), { code: 'ARCHIVE_UNSAFE' });
  // 合法 bzip2 包裹空包、非 tar 数据、损坏的 tar 头或声明 1 GiB 的 PAX 头都不能替换安装。
  for (const encoded of [
    'QlpoOTFBWSZTWXT1rfcAAARAAMAAAAggADCAKmlFrDi7kinChIOnrW+4',
    'QlpoOTFBWSZTWWSMu3MAAAABADgAIAAhmBmEYXckU4UJBkjLtzA=',
    'QlpoOTFBWSZTWR/Uv6EAAD+BADwAIAAwzTQKkyYBwCgMA8XckU4UJAf1L+hA',
    'QlpoOTFBWSZTWdUHAJsAAB7bgMmAQAB1gAAEYIWeQAgAIABUU0aANAD1Bpopp6TTNQaeoR67BN83euyu6EAkISEEKLkMYraNKMonP0z0ACfxdyRThQkNUHAJsA==',
    'QlpoOTFBWSZTWeFdqz4AACTbgMmAQABtgAAEYIWeQAgIIABUUAAAGagxKHog2p6gGke0V8SUjn3tULSrgoBIm7MCJYhomkS7swPyyIgADVFPxdyRThQkOFdqz4A=',
  ]) {
    await fs.writeFile(archive, Buffer.from(encoded, 'base64'));
    await assert.rejects(extractArchive(archive, dest), { code: 'ARCHIVE_INVALID' });
    assert.equal(await fs.readFile(path.join(dest, 'keep'), 'utf8'), 'old');
  }
  assert.deepEqual((await fs.readdir(dir)).sort(), [path.basename(archive), 'stm32']);
});

test('Windows: native bz2lib extraction errors are not retried as missing filters', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = await temporaryDirectory(t);
  const archive = path.join(dir, 'STM32.tbz2');
  await fs.writeFile(archive, platform);
  const spawn = child.spawn;
  t.mock.method(child, 'spawn', (bin, args, opts) => {
    if (path.basename(bin) !== 'tar.exe') return spawn(bin, args, opts);
    const script = args[0] === '--version' ? 'console.log("bsdtar - libarchive bz2lib/1.0.8")' : 'console.error("tar.exe: permission denied"); process.exitCode=1';
    return spawn(process.execPath, ['-e', script], opts);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  await assert.rejects(extractArchive(archive, path.join(dir, 'dest')), { code: 'EXTRACT_FAILED', message: /permission denied/ });
});

const multiblock = Buffer.from('QlpoMTFBWSZTWQ2D+9wAJw4IAH/gIABwQAwClUMJnFQVHioKj2qCo+VBUYVBUZVBUaVBUbVBUfqgqOKgqOmKCskymsrJmbhwAdSoQAP/AQADggBgFKoYTOKgqPFQVHqoKj6qCowqCoyqCo0qCo2qCo/VBUcVBUdMUFZJlNZB/bw6QBOHAgAf+AgAHBADAKVQwmcVBUeKgqPVQVHyoKjFUFRlUFRpUFRtUFR+qCo4qCo6YoKyTKaz5r9ibAAfVRAA/8BAAOCAGAmqhNDORIMJIMpINJIM+JINxIPYkH0SD+JByJB0XckU4UJD0YVI9A==', 'base64');

test('bzip2: multiple blocks, concatenated streams and long runs preserve exact bytes', async (t) => {
  const file = path.join(await temporaryDirectory(t), 'blocks.bz2');
  const run = Buffer.from('QlpoOTFBWSZTWUq1GxIABiKIgIACAEAACCAAMMwFKacaBC2IELxdyRThQkEq1GxI', 'base64');
  await fs.writeFile(file, Buffer.concat([multiblock, run]));
  const chunks = [];
  for await (const chunk of readBzip2(file)) {
    assert.ok(chunk.length <= 65536);
    chunks.push(chunk);
  }
  assert.deepEqual(Buffer.concat(chunks), Buffer.concat([Buffer.from('1234567890'.repeat(32000)), Buffer.alloc(800000, 'x')]));
});

test('bzip2: rejects truncation, damaged CRCs and runs larger than the declared block', async (t) => {
  const file = path.join(await temporaryDirectory(t), 'bad.bz2');
  const damagedBlock = Buffer.from(platform);
  damagedBlock[10] ^= 1;
  const damagedStream = Buffer.from(platform);
  damagedStream[damagedStream.length - 2] ^= 1;
  // 单块 320000 字节，改成 BZh1 后最多容纳 100000 字节。
  const overflow = Buffer.from('QlpoOTFBWSZTWb+ITj0AfP+IAH/gIACREAMApVDCZwAlV4ASq9AJVfAEqsAEqsgEqtAEqtgEqvwCVXACVTF3JFOFCQv4hOPQ', 'base64');
  overflow[3] = 0x31;
  for (const [data, message] of [
    [multiblock.subarray(0, -5), /truncated/],
    [damagedBlock, /block CRC/],
    [damagedStream, /stream CRC/],
    [overflow, /block size/],
  ]) {
    await fs.writeFile(file, data);
    await assert.rejects(async () => {
      for await (const _ of readBzip2(file)) { /* 验证完整压缩流 */ }
    }, { code: 'ARCHIVE_INVALID', message });
  }
});

test('bzip2: cancellation after a chunk closes the input', async (t) => {
  const file = path.join(await temporaryDirectory(t), 'cancel.bz2');
  await fs.writeFile(file, multiblock);
  const controller = new AbortController();
  const stream = readBzip2(file, controller.signal);
  assert.equal((await stream.next()).done, false);
  controller.abort();
  await assert.rejects(stream.next(), { code: 'ABORTED' });
  await fs.unlink(file);
});
