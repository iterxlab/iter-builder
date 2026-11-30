/**
 * [INPUT]: src/sim/devices/reply.mjs 的 replyPort，一个手搓的 io（时钟、定时器、uart 写入与 hostSending）。
 * [OUTPUT]: 应答时刻规则的单元回归：请求最后一个字节之后安静一个字符时间才应答；主机正在发字节时等它收完；本端回显发完后再等一个字符时间；
 *           墙钟式时钟（每次读时钟都往前走一点）下多个应答仍按调用顺序上线；cancel 丢掉还没发出的应答；afterSent 在应答发完时回调。
 * [POS]: test/sim 中无需工具链的规则测试；规则依据见 src/sim/devices/reply.mjs 文件头。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { replyPort } from '../../src/sim/devices/reply.mjs';

/* steps：之后每次读时钟依次往前走的微秒数（模拟 QEMU 墙钟：两次登记定时器之间的耗时不一样）；定时器按到期时刻、同刻按登记顺序执行 */
function harness({ baud = 9600 } = {}) {
  let now = 0; let timers = []; let seq = 0; let receive = null; let sending = false; let steps = [];
  const out = [];
  const io = {
    nowUs: () => (now += steps.shift() ?? 0),
    after: (us, fn) => { timers.push({ at: io.nowUs() + us, fn, n: seq++ }); },
    uart: (b, fn) => { receive = fn; const w = (bytes) => out.push({ at: now, bytes: [...bytes] }); w.setBaud = () => {}; w.hostSending = () => sending; return w; },
  };
  const later = (us, fn) => io.after(us, fn);
  const wire = replyPort(io, baud, (byte) => {}, later);
  const runUntil = (t) => {
    for (;;) {
      timers.sort((a, b) => a.at - b.at || a.n - b.n);
      if (!timers.length || timers[0].at > t) break;
      const { at, fn } = timers.shift();
      now = Math.max(now, at); fn();
    }
    now = Math.max(now, t);
  };
  return { wire, out, wallSteps: (list) => { steps = [...list]; }, rx: (byte) => receive(byte), at: (t) => { now = t; }, runUntil, setSending: (v) => { sending = v; }, charUs: 1e7 / baud };
}

test('a reply starts one character time after the last request byte', () => {
  const h = harness();
  h.at(5000); h.rx(0x56);
  h.wire.whenQuiet(() => h.wire([0x76]));
  h.runUntil(5000 + h.charUs - 1);
  assert.equal(h.out.length, 0);
  h.runUntil(5000 + h.charUs);
  assert.deepEqual(h.out.map((o) => [o.at, o.bytes]), [[5000 + h.charUs, [0x76]]]);
});

test('a host byte on the line holds the reply until it has been received, then one more character time', () => {
  const h = harness();
  h.at(0); h.rx(0x0d);
  h.wire.whenQuiet(() => h.wire([0x4f]));
  h.setSending(true);
  h.runUntil(3 * h.charUs);
  assert.equal(h.out.length, 0, 'the LF is still on the line');
  h.at(3 * h.charUs); h.setSending(false); h.rx(0x0a);
  h.runUntil(4 * h.charUs + 1);
  assert.equal(h.out.length, 1);
  assert.ok(h.out[0].at >= 4 * h.charUs);
});

test('the module echo counts: the reply waits until the echo is out plus one character time', () => {
  const h = harness();
  h.at(0); h.rx(0x0d); h.wire([0x0d]);
  h.wire.whenQuiet(() => h.wire([0x4f]));
  h.runUntil(10 * h.charUs);
  assert.equal(h.out[1].at, 2 * h.charUs);
});

test('replies go out in call order even when the clock moves between timer registrations (wall clock)', () => {
  const h = harness();
  h.rx(0x26);
  /* 第一次登记比第二次多耗 100 µs：按相对时长排的两个定时器会颠倒 */
  h.wallSteps([1, 100, 1, 1, 1, 1]);
  h.wire.whenQuiet(() => h.wire([1, 2, 3, 4, 5]));
  h.wire.whenQuiet(() => h.wire([...Buffer.from('Init end\r\n')]));
  h.runUntil(1e6);
  assert.deepEqual(h.out.map((o) => o.bytes[0]), [1, 0x49]);
});

test('cancel drops replies not yet sent; afterSent calls back when the reply has left', () => {
  const h = harness();
  h.at(0); h.rx(1);
  h.wire.whenQuiet(() => h.wire([9]));
  h.wire.cancel();
  h.runUntil(1e6);
  assert.equal(h.out.length, 0);
  let doneAt = null;
  h.rx(2);
  h.wire.afterSent([7, 7], () => { doneAt = h.out.length; });
  h.runUntil(2e6);
  assert.equal(doneAt, 1);
});
