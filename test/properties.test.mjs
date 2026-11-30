/**
 * [INPUT]: 依赖 src/arduino/properties.mjs、src/arduino/platform.mjs。
 * [OUTPUT]: 属性解析、宿主覆盖、菜单、占位符展开、命令切分、配方排序、FQBN 与 USB 识别的回归。
 * [POS]: test 的语义地基测试；这些规则决定能否与 Arduino 生态逐字节一致。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { EXIT } from '../src/core/errors.mjs';
import { COMMON_BOARDS, expandBoard, formatFqbn, matchBoardsByUsb, parseFqbn } from '../src/arduino/platform.mjs';
import {
  PropertyMap, applyHost, boardIds, boardProperties, defaultMenus, parseProperties, recipeKeys, splitQuoted,
} from '../src/arduino/properties.mjs';

const BOARDS = parseProperties(`
menu.cpu=Processor
uno.name=Arduino Uno
uno.vid.0=0x2341
uno.pid.0=0x0043
uno.build.mcu=atmega328p
nano.name=Arduino Nano
nano.upload_port.0.vid=0x1A86
nano.upload_port.0.pid=0x7523
nano.menu.cpu.atmega328=ATmega328P
nano.menu.cpu.atmega328.build.mcu=atmega328p
nano.menu.cpu.atmega328.upload.speed=115200
nano.menu.cpu.atmega328old=ATmega328P (Old Bootloader)
nano.menu.cpu.atmega328old.upload.speed=57600
nano.menu.cpu.atmega328old.build.mcu=atmega328p
`);

test('parseProperties keeps order, trims, ignores comments', () => {
  const m = parseProperties('# c\n a = 1 \nb=x=y\n\n');
  assert.deepEqual([...m], [['a', '1'], ['b', 'x=y']]);
});

test('applyHost overrides only the current host suffix', () => {
  const m = applyHost(new Map([['tool', 'a'], ['tool.windows', 'w'], ['tool.macosx', 'm']]), 'windows');
  assert.equal(m.get('tool'), 'w');
});

test('boards: ids, default menus, menu-selected properties', () => {
  assert.deepEqual(boardIds(BOARDS), ['uno', 'nano']);
  assert.deepEqual(defaultMenus(BOARDS, 'nano'), { cpu: 'atmega328' });
  const old = boardProperties(BOARDS, 'nano', { cpu: 'atmega328old' });
  assert.equal(old.get('upload.speed'), '57600');
  assert.equal(old.get('name'), 'Arduino Nano');
});

test('expand resolves nested placeholders inside-out and leaves unknown keys', () => {
  const p = new PropertyMap([['chip', 'esp32'], ['runtime.tools.esp32-libs.path', '/t'], ['sdk', '{runtime.tools.{chip}-libs.path}/x'], ['u', '{nope}']]);
  assert.equal(p.resolve('sdk'), '/t/x');
  assert.equal(p.resolve('u'), '{nope}');
});

test('splitQuoted matches Arduino tokenisation', () => {
  assert.deepEqual(splitQuoted('"/a b/gcc" -c "-I/x y" file.c'), ['/a b/gcc', '-c', '-I/x y', 'file.c']);
  assert.deepEqual(splitQuoted('bash -c "[ -f "/p"/x ] || cp a b"'), ['bash', '-c', '[ -f "/p"/x ] || cp a b']);
  assert.deepEqual(splitQuoted('"" sh "{x}"'), ['sh', '{x}'], 'empty quoted args are dropped');
  assert.throws(() => splitQuoted('"unterminated'));
});

test('splitQuoted quoting edge cases', () => {
  const quoting = (e) => e.code === 'RECIPE_QUOTING' && e.exit === EXIT.ENV && /"/.test(e.message) && Boolean(e.fix);
  assert.throws(() => splitQuoted('gcc " -c'), quoting, 'a lone quote word opens but never closes');
  assert.throws(() => splitQuoted('"'), quoting);
  assert.deepEqual(splitQuoted(`'a "b' c`), ['a "b', 'c'], 'inner other-quote kept verbatim');
  assert.deepEqual(splitQuoted('  gcc   -c  x.c '), ['gcc', '-c', 'x.c'], 'consecutive spaces dropped');
  assert.deepEqual(splitQuoted('gcc "a b" -o "c d" e'), ['gcc', 'a b', '-o', 'c d', 'e']);
  assert.deepEqual(splitQuoted(`sh "-c echo 'hi there'"`), ['sh', "-c echo 'hi there'"], 'other quote inside quoted word');
  assert.deepEqual(splitQuoted('a "" b'), ['a', 'b'], 'empty quoted arg dropped');
  assert.deepEqual(splitQuoted('"abc" x'), ['abc', 'x'], 'self-closing quoted word');
});

test('recipeKeys sorts lexicographically and skips empty values', () => {
  const p = new PropertyMap([['recipe.hooks.prebuild.2.pattern', 'b'], ['recipe.hooks.prebuild.10.pattern', 'c'],
    ['recipe.hooks.prebuild.1.pattern', 'a'], ['recipe.hooks.prebuild.3.pattern', ''], ['recipe.hooks.prebuild.1.pattern_args', 'x']]);
  assert.deepEqual(recipeKeys(p, 'recipe.hooks.prebuild.'), ['recipe.hooks.prebuild.1.pattern', 'recipe.hooks.prebuild.10.pattern', 'recipe.hooks.prebuild.2.pattern']);
});

test('FQBN parse/format round-trip and validation', () => {
  const id = parseFqbn('arduino:avr:nano:cpu=atmega328old');
  assert.deepEqual(id, { vendor: 'arduino', arch: 'avr', board: 'nano', options: { cpu: 'atmega328old' } });
  assert.equal(formatFqbn(id), 'arduino:avr:nano:cpu=atmega328old');
  assert.throws(() => parseFqbn('uno'), { code: 'FQBN_INVALID' });
  assert.throws(() => parseFqbn('a:b:c:bad'), { code: 'FQBN_INVALID' });
});

test('USB VID/PID identifies boards in both boards.txt styles', () => {
  assert.deepEqual(matchBoardsByUsb('arduino:avr', BOARDS, '0x2341', '0x0043'), ['arduino:avr:uno']);
  assert.deepEqual(matchBoardsByUsb('arduino:avr', BOARDS, '1a86', '7523'), ['arduino:avr:nano']);
});

test('board short names expand to FQBNs; options append; unknown names suggest', () => {
  assert.equal(expandBoard('uno'), 'arduino:avr:uno');
  assert.equal(expandBoard('arduino:avr:mega'), 'arduino:avr:mega');
  assert.equal(expandBoard('esp32-s3:PSRAM=opi'), 'esp32:esp32:esp32s3:PSRAM=opi');
  assert.equal(expandBoard('bluepill:upload_method=dfuMethod'), 'STMicroelectronics:stm32:GenF1:pnum=BLUEPILL_F103C8,upload_method=dfuMethod');
  assert.throws(() => expandBoard('esp3'), (e) => e.code === 'BOARD_ALIAS_UNKNOWN' && /esp32/.test(e.fix));
  for (const [k, v] of Object.entries(COMMON_BOARDS)) assert.doesNotThrow(() => parseFqbn(v.fqbn), k);
});
