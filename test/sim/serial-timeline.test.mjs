/**
 * [INPUT]: 依赖 src/sim/world/serial-timeline.mjs。
 * [OUTPUT]: 串口时间线的离线回归：按行切段、段时刻取首字符到达的固件时刻、跨批次的半行接上、拼接与原文逐字相同、段数上限记 truncated。
 * [POS]: test/sim 的串口时间线证据，npm test 必跑；整次仿真结果里的 serialTimeline 由固件级用例覆盖。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { serialTimeline } from '../../src/sim/world/serial-timeline.mjs';

test('segments are lines stamped with the firmware time of their first character', () => {
  const t = serialTimeline();
  t.push('boot\nOK SE', 1000);
  t.push('T\r\nERR\n', 2500.4);
  t.push('tail', 9000);
  const { segments, truncated } = t.report();
  assert.deepEqual(segments, [
    { us: 1000, text: 'boot\n' },
    { us: 1000, text: 'OK SET\r\n' },
    { us: 2500, text: 'ERR\n' },
    { us: 9000, text: 'tail' },
  ]);
  assert.equal(segments.map((s) => s.text).join(''), 'boot\nOK SET\r\nERR\ntail');
  assert.equal(truncated, false);
});

test('the segment cap keeps the earliest lines and says it truncated', () => {
  const t = serialTimeline({ cap: 2 });
  t.push('a\nb\nc\n', 0);
  assert.deepEqual(t.report(), { segments: [{ us: 0, text: 'a\n' }, { us: 0, text: 'b\n' }], truncated: true });
});
