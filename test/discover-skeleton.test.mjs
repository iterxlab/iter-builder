/**
 * [INPUT]: 依赖 build/discover 的 preprocessorSkeleton、resolutionSkeleton，build/directives 的 includeLookups。
 * [OUTPUT]: 依赖发现缓存键的回归：只改普通代码行时骨架不变（复用发现结果），改动任何可能影响头文件解析的内容时骨架变化或退回全文键；
 *           解析骨架只去掉最后一条其他指令之后的 #define/#undef 与非指令行；词法扫描：原始字符串（含前缀）、字符串、注释里的 # 与 /* 不进骨架，
 *           指令行的块注释不退回全文、跨行块注释延续指令，#define 字符串内容计入；__LINE__/__COUNTER__/_Pragma 只在作为真记号时退回全文；
 *           includeLookups 列出字面查找名（死分支、#define 体里的也算，注释与字符串里的不算），宏算出的名字返回 null，#define __has_include(x) 不算查找。
 * [POS]: test 的离线单元测试。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { preprocessorSkeleton, resolutionSkeleton } from '../src/build/discover.mjs';
import { includeLookups } from '../src/build/directives.mjs';

const SRC = ['#include <Arduino.h>', '#line 1 "/x/blink.ino"', '#define LED 5', 'void setup() { pinMode(LED, OUTPUT); }', '#if LED > 3', '#include <Wire.h>', '#endif', 'void loop() {}'].join('\n');

test('editing ordinary code keeps the skeleton, so discovery is reused', () => {
  const edited = SRC.replace('void loop() {}', 'void loop() { delay(10); }\nint extra = 1;');
  assert.equal(preprocessorSkeleton(edited), preprocessorSkeleton(SRC));
});

test('#line markers move when lines are added; they do not change the skeleton', () => {
  assert.equal(preprocessorSkeleton(SRC.replace('#line 1 ', '#line 7 ')), preprocessorSkeleton(SRC));
  assert.equal(preprocessorSkeleton(`${SRC}\n# 12 "/x/blink.ino" 2`), preprocessorSkeleton(SRC));
});

test('include, define and conditional edits change the skeleton', () => {
  const base = preprocessorSkeleton(SRC);
  assert.notEqual(preprocessorSkeleton(SRC.replace('<Wire.h>', '<SPI.h>')), base);
  assert.notEqual(preprocessorSkeleton(SRC.replace('#define LED 5', '#define LED 2')), base);
  assert.notEqual(preprocessorSkeleton(SRC.replace('#if LED > 3', '#if LED > 9')), base);
  assert.notEqual(preprocessorSkeleton(`${SRC}\n%:include <SD.h>`), base, 'digraph directives count');
  assert.notEqual(preprocessorSkeleton(SRC.replace('#define LED 5', '#define LED \\n 7')), base, 'continued directives are joined');
});

test('only real __LINE__/__COUNTER__/_Pragma tokens and unresolvable lexing fall back to the full text', () => {
  assert.equal(preprocessorSkeleton(`${SRC}\n#if __LINE__ > 5\n#endif`), null);
  assert.equal(preprocessorSkeleton(`${SRC}\nint c = __COUNTER__;`), null, '__COUNTER__ in code');
  assert.equal(preprocessorSkeleton(`${SRC}\n_Pragma("push_macro(\\"LED\\")")`), null, '_Pragma can change macros outside directives');
  assert.equal(preprocessorSkeleton(`${SRC}\nconst char *p = R"x(never closed`), null, 'unterminated raw string');
  assert.equal(preprocessorSkeleton(`${SRC}\n/* never closed`), null, 'unterminated block comment');
  assert.equal(preprocessorSkeleton(`${SRC}\n// uses __COUNTER__ and __LINE__\n/* __COUNTER__ */`), preprocessorSkeleton(SRC), 'in comments: no fallback');
  assert.equal(preprocessorSkeleton(`${SRC}\nconst char *s = "__LINE__";`), preprocessorSkeleton(SRC), 'in a string: no fallback');
});

/* 内嵌网页（ESP32 WebServer 常见写法）：原始字符串里的 CSS #id、颜色值、/* 注释、// 都不是指令或注释 */
const PAGE = (css) => [
  '#include <WiFi.h>',
  'const char index_html[] PROGMEM = R"rawliteral(',
  '<style>',
  `#stop{background:${css}}`,
  '/* not a comment',
  '# not a directive',
  '</style>',
  ')rawliteral";',
  '#include <WebServer.h>',
  'void setup() {}',
].join('\n');

test('a raw string with # and /* lines gives the same skeleton as without it, and its CSS edits keep the key', () => {
  const without = ['#include <WiFi.h>', 'const char index_html[] PROGMEM = "";', '#include <WebServer.h>', 'void setup() {}'].join('\n');
  assert.equal(preprocessorSkeleton(PAGE('#7a2530')), preprocessorSkeleton(without));
  assert.equal(preprocessorSkeleton(PAGE('#7a2530')), '#include <WiFi.h>\n#include <WebServer.h>');
  assert.equal(preprocessorSkeleton(PAGE('#00ff00')), preprocessorSkeleton(PAGE('#7a2530')));
  for (const prefix of ['u8R', 'uR', 'UR', 'LR']) {
    assert.equal(preprocessorSkeleton(`${prefix}"d(\n#x\n)d";\n#include <A.h>`), '#include <A.h>', `${prefix} raw strings`);
  }
  assert.equal(preprocessorSkeleton('auto s = R"d()" #x )d";\n#include <A.h>'), '#include <A.h>', 'only )delim" ends a raw string');
});

test('comments and literals inside directives', () => {
  assert.equal(preprocessorSkeleton('#include <X.h> /* c */'), '#include <X.h>', 'a block comment on an #include line does not fall back');
  assert.equal(preprocessorSkeleton('#include <X.h> // c'), '#include <X.h>');
  assert.notEqual(preprocessorSkeleton('#define S "#x"'), preprocessorSkeleton('#define S "#y"'), 'string contents in a #define count');
  assert.equal(preprocessorSkeleton('# /* split\n*/ include <SD.h>'), '# include <SD.h>', 'a multi-line comment continues the directive');
  assert.equal(preprocessorSkeleton('#define A 1 /* a\nb */ + 2\nint x;'), '#define A 1 + 2');
  assert.equal(preprocessorSkeleton('#define LONG a \\\n  b'), '#define LONG a b', 'continuations are spliced');
  assert.equal(preprocessorSkeleton("#error don't do this\n#include <A.h>"), "#error don't do this\n#include <A.h>", 'an unclosed quote ends with its line');
  assert.equal(preprocessorSkeleton("int big = 1'000'000;\n#include <A.h>"), '#include <A.h>', 'digit separators are not character literals');
  assert.equal(preprocessorSkeleton('x = 1; # not a directive\n  #  include <A.h>'), '# include <A.h>', 'only a first token # starts a directive');
  assert.equal(preprocessorSkeleton('#if __has_include(<X.h>)\n#ifdef A\n#elif defined(B)\n#endif\n#endif'),
    '#if __has_include(<X.h>)\n#ifdef A\n#elif defined(B)\n#endif\n#endif', 'conditionals are kept');
});

test('resolution skeleton drops only the trailing #define/#undef run after the last other directive', () => {
  const sk = (t) => resolutionSkeleton(preprocessorSkeleton(t));
  const tail = ['#include <Wire.h>', '#define A 1', 'int x = 0; // #', '#undef B', '%:define C 3'].join('\n');
  assert.equal(sk(tail), '#include <Wire.h>');
  assert.equal(sk(tail.replace('#define A 1', '#define A 2')), sk(tail), 'trailing define edits keep the key');
  assert.notEqual(sk('#define A 1\n#include <Wire.h>'), sk('#define A 2\n#include <Wire.h>'), 'a define before an #include stays');
  assert.notEqual(sk('#include <Wire.h>\n#define A 1\n#if A\n#endif'), sk('#include <Wire.h>\n#define A 2\n#if A\n#endif'), 'a define before a conditional stays');
  assert.notEqual(sk('#include <Wire.h>\n#define A 1\n#error x'), sk('#include <Wire.h>\n#define A 2\n#error x'), 'any other directive ends the run');
  assert.equal(sk('#define ONLY 1'), '');
});

test('includeLookups lists every literal lookup, and gives up on names that need macro expansion', () => {
  const text = [
    '#include <a.h>', '# include "dir/b.h" // c', '#if 0', '#include_next <dead.h>', '#endif', '/* #include <comment.h> */', 'const char *s = "#include <string.h>";',
    '#if defined(__has_include) && __has_include(<opt.h>)', '#endif', '#define HAVE_E __has_include( "e.h" )', '_Pragma("once") int line = __LINE__;',
    '#ifndef __has_include', '#define __has_include(x) 0', '#endif',
  ].join('\n');
  assert.deepEqual(includeLookups(text).sort(), ['a.h', 'dead.h', 'dir/b.h', 'e.h', 'opt.h']);
  assert.equal(includeLookups('#include CONFIG_H\n'), null, 'a computed #include cannot be listed');
  assert.equal(includeLookups('#define HAS(h) __has_include(h)\n'), null, 'a computed __has_include cannot be listed');
  assert.equal(includeLookups('/* unterminated'), null);
});
