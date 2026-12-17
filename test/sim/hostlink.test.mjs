/**
 * [INPUT]: 依赖 src/sim/esp 的端口工厂与行协议、pulses，src/sim/world 的电路合同与世界；手动时钟，不需要固件与工具链。
 * [OUTPUT]: 替身逻辑层接管的离线回归：I2C 写事务的数据字节 NACK（中止、回 [2, n]）、重复 PWM 写入保持波形相位、P 帧切回输入停下正在跑的 PWM 波形（含 gpio_hold_en 保持期间推迟至解除）、IDF RMT 字节编码帧、同引脚帧排队、RMT 结束帧的确认位（QEMU：放完才回复，复位作废）、pulseIn 与 DHT 的逻辑读取、第二路串口的收发与节拍、UART0 引脚拒绝、关电清空、SPI 重复帧（F）与逐字写等价及畸形帧失败、多硬件 SPI 总线经 S 帧切换路由、每次引擎冷启动的 runtime-started 事件、启动事实（Z 帧 = 进了 setup()，没有它运行结束时警告 driver 'boot'）、随机数种子（r 帧：本次启动的 64 位种子小端回复，按运行种子与启动序号派生，对照 SplitMix64 公开参考输出）；第二路串口两个方向都按波特率：固件写出的字节逐个在停止位结束时到达设备，设备的回复同样在停止位结束时进固件缓冲、空闲线不提前补到过去，关电切断线上的字节；
 *           屏上文字帧（[ ] C Y E K X）：实心矩形按覆盖面积使文字失效；GFX 逐字拼段、换行与自动换行、覆盖重画、缓冲面刷新、括号归属、U8g2 参考点与字号、TFT_eSPI 字形与颜色、text 断言目标与不可观测、链接审计的可观测判定；RP2040 的 BKPT 通道（r0/r1 指向固件内存里的同一套帧）与 RP2040 家族的审计（不接管 TFT_eSPI）。
 * [POS]: test/sim 的行协议语义，npm test 必跑；真实固件走这些操作码的证据在 boards.test.mjs。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { shimBreak } from '../../src/sim/engines/rp2040.mjs';
import { textReach } from '../../src/sim/esp/link-audit.mjs';
import { UART_RX_FIFO_BYTES, hostInput } from '../../src/sim/esp/hostlink.mjs';
import { createEspPort } from '../../src/sim/esp/port.mjs';
import { bytesToSymbols } from '../../src/sim/esp/pulses.mjs';
import { DEFAULT_SEED, bootSeed } from '../../src/sim/esp/random.mjs';
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { textFrameOps } from '../../src/sim/world/text-frames.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

function espBench({ aliases, seed } = {}) {
  let t = 0; const written = [];
  const hw = { nowUs: () => t, input: () => {}, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const { port, hostlink } = createEspPort({ engine: 'fake-esp', chip: 'esp32c3', aliases, seed, hw, write: (b) => written.push(Buffer.from(b).toString()), onConsole: () => {} });
  port.powered = true;
  const line = (op, payload) => `\x1e${op}${Buffer.from(payload).toString('hex')}\n`;
  return { port, hostlink, written, line, setNow: (v) => { t = v; }, send: (op, payload) => hostlink.feed(line(op, payload)), reply: () => Buffer.from(written.at(-1).slice(1).trim(), 'hex') };
}

const u32 = (v) => { const b = Buffer.alloc(4); b.writeUInt32LE(v >>> 0); return b; };
const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };

test('repeated unchanged PWM writes preserve frequency, duty and phase', () => {
  const e = espBench();
  const edges = [];
  e.port.onPin('GPIO12', (level, us) => edges.push([level, us]));
  const advanceTo = (end) => {
    while (e.port.nextDueUs() <= end) {
      e.setNow(e.port.nextDueUs()); e.port.fireDue();
    }
    e.setNow(end);
  };
  const frame = Buffer.concat([Buffer.from([12]), u32(20000), u32(160), Buffer.from([8])]);
  e.send('W', frame);
  // 四轮小车的 loop 重复写入同一速度；8 位 160/256 对应 31.25 us 高电平和 50 us 周期。
  for (let us = 7; us < 300; us += 7) { advanceTo(us); e.send('W', frame); }
  advanceTo(300);
  assert.deepEqual(edges.slice(0, 6), [[1, 0], [0, 31.25], [1, 50], [0, 81.25], [1, 100], [0, 131.25]]);
});

test('switching a PWM pin back to INPUT or INPUT_PULLUP stops its PWM train, deferring while held', () => {
  const e = espBench();
  const edges = [];
  e.port.onPin('GPIO12', (level, us) => edges.push([level, us]));
  const advanceTo = (end) => {
    while (e.port.nextDueUs() <= end) {
      e.setNow(e.port.nextDueUs()); e.port.fireDue();
    }
    e.setNow(end);
  };
  const pwmFrame = Buffer.concat([Buffer.from([12]), u32(1000), u32(128), Buffer.from([8])]);
  e.send('W', pwmFrame);
  assert.deepEqual(e.hostlink.waveforms(), ['GPIO12']);
  advanceTo(1200);
  const countBeforeInput = edges.length;
  assert.ok(countBeforeInput >= 3, 'PWM train produced edges before switching to INPUT');

  // Switch to INPUT (0x01): PWM stops immediately and pin goes high-Z.
  e.send('P', [12, 0x01]);
  assert.deepEqual(e.hostlink.waveforms(), []);
  assert.equal(e.port.level('GPIO12'), null);
  advanceTo(5000);
  assert.equal(edges.length, countBeforeInput + 1, 'no further PWM edges after switching to INPUT');
  assert.deepEqual(edges.at(-1), [null, 1200]);

  // Restart PWM, then switch to INPUT_PULLUP (0x05): PWM stops and pull-up drives weak HIGH.
  e.send('W', pwmFrame);
  advanceTo(6200);
  e.send('P', [12, 0x05]);
  assert.deepEqual(e.hostlink.waveforms(), []);
  assert.equal(e.port.level('GPIO12'), 1);
  const countAfterPullup = edges.length;
  advanceTo(9000);
  assert.equal(edges.length, countAfterPullup, 'no further PWM edges after switching to INPUT_PULLUP');

  // While gpio_hold_en (k=1) is active, P(INPUT) defers stopping PWM until gpio_hold_dis (k=0).
  e.send('W', pwmFrame);
  advanceTo(9200);
  e.send('k', [12, 1]);
  e.send('P', [12, 0x01]);
  assert.deepEqual(e.hostlink.waveforms(), ['GPIO12']);
  e.send('k', [12, 0]);
  assert.deepEqual(e.hostlink.waveforms(), []);
  assert.equal(e.port.level('GPIO12'), null);
  const countAfterRelease = edges.length;
  advanceTo(12000);
  assert.equal(edges.length, countAfterRelease, 'no PWM edges resume after hold release into INPUT');

  // W -> k(1) -> P(INPUT) -> P(OUTPUT) -> k(0): deferred PWM stop still fires on hold release even if mode returned to OUTPUT.
  e.send('W', pwmFrame);
  advanceTo(12200);
  e.send('k', [12, 1]);
  e.send('P', [12, 0x01]);
  e.send('P', [12, 0x03]);
  assert.deepEqual(e.hostlink.waveforms(), ['GPIO12']);
  e.send('k', [12, 0]);
  assert.deepEqual(e.hostlink.waveforms(), []);
  assert.equal(e.port.level('GPIO12'), 0);
  const countAfterOutputRelease = edges.length;
  advanceTo(15000);
  assert.equal(edges.length, countAfterOutputRelease, 'stale PWM train stays stopped when hold releases into OUTPUT after INPUT');

  // A fresh W frame after P(INPUT) during hold supersedes the deferred stop.
  e.send('W', pwmFrame);
  advanceTo(15200);
  e.send('k', [12, 1]);
  e.send('P', [12, 0x01]);
  e.send('W', pwmFrame);
  e.send('P', [12, 0x03]);
  e.send('k', [12, 0]);
  assert.deepEqual(e.hostlink.waveforms(), ['GPIO12']);
  const countBeforeFresh = edges.length;
  advanceTo(17500);
  assert.ok(edges.length > countBeforeFresh, 'fresh PWM attached after P(INPUT) keeps running after hold release');
});

/* WS2812 位型，10 MHz tick：0 = 高 4 低 8，1 = 高 8 低 4 */
const BIT0 = (4 | (1 << 15) | (8 << 16)) >>> 0;
const BIT1 = (8 | (1 << 15) | (4 << 16)) >>> 0;
const bytesFrame = (pin, data) => Buffer.concat([Buffer.from([pin]), u32(BIT0), u32(BIT1), Buffer.from([1]), Buffer.from(data)]);
const endFrame = (pin) => Buffer.concat([Buffer.from([pin]), u32(10_000_000), Buffer.from([1])]);

test('bytesToSymbols follows the bit order and the two bit patterns', () => {
  const msb = bytesToSymbols(BIT0, BIT1, true, Buffer.from([0x80]));
  assert.equal(msb.readUInt32LE(0), BIT1);
  assert.equal(msb.readUInt32LE(4), BIT0);
  const lsb = bytesToSymbols(BIT0, BIT1, false, Buffer.from([0x80]));
  assert.equal(lsb.readUInt32LE(0), BIT0);
  assert.equal(lsb.readUInt32LE(28), BIT1);
});

test('byte-encoder frames plus an end frame play one waveform that ws2812 decodes', async () => {
  const e = espBench();
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 's', type: 'ws2812', pins: { din: 'GPIO4' }, count: 1 }] }), port: e.port });
  e.send('B', bytesFrame(4, [0x11, 0x22]));
  e.send('B', bytesFrame(4, [0x33]));
  e.send('R', endFrame(4));
  e.setNow(1000); e.port.fireDue();
  assert.deepEqual(w.report().s.state.pixels, [[0x22, 0x11, 0x33]]);
});

test('frames that arrive in one batch queue on the same pin instead of overlapping', async () => {
  const e = espBench();
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 's', type: 'ws2812', pins: { din: 'GPIO4' }, count: 1 }] }), port: e.port });
  const reset = Buffer.concat([Buffer.from([4]), u32(10_000_000), Buffer.from([0]), u32(1000)]);
  for (const g of [0x01, 0x02]) {
    e.send('B', bytesFrame(4, [g, 0, 0]));
    e.send('R', reset);
    e.send('R', endFrame(4));
  }
  e.setNow(1000); e.port.fireDue();
  const { pixels, frames, errors } = w.report().s.state;
  assert.deepEqual({ pixels, frames, errors }, { pixels: [[0, 2, 0]], frames: 2, errors: 0 });
});

const rmtPulse = (pin, highUs, lowUs) => Buffer.concat([Buffer.from([pin]), u32(1_000_000), Buffer.from([1]), u32(0x8000 | highUs | (lowUs << 16))]);

test('RMT edges affect actuators and probes only when their wave reaches simulation time', async () => {
  const e = espBench();
  const w = createWorld({ port: e.port, circuit: await loadCircuit({
    devices: [
      { id: 'led', type: 'led', activeLow: true, pins: { pin: 'GPIO4' } },
      { id: 'relay', type: 'switch-actuator', kind: 'relay', activeLevel: 'high', minPulseUs: 250, pins: { pin: 'GPIO4' } },
    ],
    expect: [{ device: 'relay', path: 'totalOnMs', from: 0, to: 1, mode: 'ever', min: 0.8 }],
    probes: [{ pin: 'GPIO4', path: 'totalHighMs' }],
  }) });
  e.port.fireDue();
  e.setNow(500);
  e.send('R', rmtPulse(4, 800, 200));
  e.port.fireDue();
  assert.equal(w.report().led.state.onMs, 0);
  assert.equal(w.report().relay.state.lastOnMs, null);
  assert.equal(w.probes()[0].values[0].value, 0);
  for (const us of [750, 1000]) { e.setNow(us); e.port.fireDue(); }
  assert.equal(w.checks()[0].ok, false, 'the window ends before the pulse reaches 0.8 ms');
  e.setNow(1300); e.port.fireDue();
  assert.equal(w.report().relay.state.lastOnMs, 0.8);
  assert.equal(w.probes()[0].values[0].value, 0.8);
});

/* 墙钟引擎（QEMU）：主机在收到结束帧时才开始放波形，串口批量到达时两帧与其后的输出可能同一批到。替身带确认位（p[5] bit1）时等回复，
 * 回复只在这一帧最后一个边沿到了主机时间之后才写出：固件看见回复之后的输出不会跑到灯带前面（until 停在 sketch 的“shown”上时最后一帧已放完） */
test('an RMT end frame with the ack bit is answered only once its wave has played on the host clock; reset drops the pending ack', () => {
  const e = espBench();
  const edges = [];
  e.port.onPin('GPIO4', (level, us) => edges.push([level, us]));
  const acked = (frame) => { const f = Buffer.from(frame); f[5] = 3; return f; };
  e.send('R', acked(rmtPulse(4, 800, 200)));
  e.send('R', acked(rmtPulse(4, 200, 100)));
  e.port.fireDue();
  assert.deepEqual(e.written, [], 'no reply while the first frame is still on the wire');
  e.setNow(999); e.port.fireDue();
  assert.deepEqual(e.written, []);
  e.setNow(1000); e.port.fireDue();
  assert.deepEqual(e.written, ['\x1e01\n'], 'the first frame ends at 1000 us');
  assert.deepEqual(edges.slice(0, 2), [[1, 0], [0, 800]], 'the reply follows the whole waveform: high 800 us, then the 200 us low it ends with');
  e.setNow(1300); e.port.fireDue();
  assert.deepEqual(e.written, ['\x1e01\n', '\x1e01\n'], 'the queued frame is answered at its own end, 1300 us');
  assert.deepEqual(edges.slice(2), [[1, 1000], [0, 1200]], 'the queued frame starts when the first one ends');

  e.send('R', rmtPulse(4, 100, 100));
  e.setNow(5000); e.port.fireDue();
  assert.equal(e.written.length, 2, 'without the ack bit (esp-emu: the firmware waits in its own time) nothing is written');

  e.send('R', acked(rmtPulse(4, 800, 200)));
  e.setNow(5400); e.hostlink.reset();
  e.setNow(9000); e.port.fireDue();
  assert.equal(e.written.length, 2, 'a reset drops the pending ack, so no stale reply reaches the next boot');
});

test('reset cancels the unplayed remainder of both active and queued RMT frames', () => {
  const e = espBench();
  const edges = [];
  e.port.onPin('GPIO4', (level, us) => edges.push([level, us]));
  e.send('R', rmtPulse(4, 800, 200));
  e.send('R', rmtPulse(4, 200, 100));
  e.port.fireDue();
  assert.deepEqual(edges, [[1, 0]]);
  e.setNow(400);
  e.hostlink.reset();
  assert.equal(e.port.level('GPIO4'), null);
  e.setNow(2000); e.port.fireDue();
  assert.deepEqual(edges, [[1, 0], [null, 400]]);
});

/* 两条规则同时成立：固件复位释放正在发波的脚（上一条）；gpio_hold_en 锁住的脚固件复位不解除（IDF：软件复位、看门狗不解除保持）。
 * 同一次复位里，被保持的脚停在复位那一刻的电平、不再有边沿；没被保持的脚照样释放——按脚释放不能把释放放宽成“都不放” */
test('a firmware reset during RMT keeps a held pin at its level and still releases the pin that is not held', () => {
  const e = espBench();
  const edges = { GPIO4: [], GPIO5: [] };
  for (const pin of Object.keys(edges)) e.port.onPin(pin, (level, us) => edges[pin].push([level, us]));
  e.send('k', [4, 1]);
  e.send('R', rmtPulse(4, 800, 200));
  e.send('R', rmtPulse(5, 800, 200));
  e.port.fireDue();
  assert.deepEqual([e.port.level('GPIO4'), e.port.level('GPIO5')], [1, 1]);
  e.setNow(400);
  e.hostlink.reset();
  assert.equal(e.port.level('GPIO4'), 1, 'held pin keeps the level it had when the firmware reset');
  assert.equal(e.port.level('GPIO5'), null, 'pin that is not held is released');
  e.setNow(2000); e.port.fireDue();
  assert.deepEqual(edges.GPIO4, [[1, 0]], 'the held pin plays no more of the cancelled frame');
  assert.deepEqual(edges.GPIO5, [[1, 0], [null, 400]]);
});

const pulseAsk = (pin, level, timeoutUs) => Buffer.concat([Buffer.from([pin, level]), u32(timeoutUs)]);

test('pulseIn gets one echo per trigger from hcsr04, and a timeout shorter than the echo reads 0', async () => {
  const e = espBench();
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'sonar', type: 'hcsr04', pins: { trig: 'GPIO5', echo: 'GPIO7' }, cm: 50 } ] }), port: e.port });
  const trigger = () => { e.send('P', [5, 3]); e.send('L', [5, 1]); e.send('L', [5, 0]); };
  const ask = (timeoutUs) => { e.send('p', pulseAsk(7, 1, timeoutUs)); return e.reply(); };
  assert.deepEqual([...ask(60000)], [1, 0, 0, 0, 0], 'no echo before any trigger');
  trigger();
  assert.equal(w.report().sonar.state.pings, 1, 'a same-batch high-to-low still counts without precise edges');
  const echo = ask(60000);
  assert.deepEqual([echo[0], echo.readUInt32LE(1)], [1, 2900]);
  assert.deepEqual([...ask(60000)], [1, 0, 0, 0, 0], 'one trigger, one echo');
  trigger();
  assert.deepEqual([...ask(100)], [1, 0, 0, 0, 0], 'timeout shorter than the echo');
  e.setNow(500); e.port.fireDue();
  assert.equal(e.port.level('GPIO7'), 1, 'the echo pin still shows the real pulse');
  e.setNow(4000); e.port.fireDue();
  assert.equal(e.port.level('GPIO7'), 0);
});

test('pulseIn on a pin no device models says so, and the low level of hcsr04 has no model', async () => {
  const e = espBench();
  createWorld({ circuit: await loadCircuit({ devices: [{ id: 'sonar', type: 'hcsr04', pins: { trig: 'GPIO5', echo: 'GPIO7' } }] }), port: e.port });
  e.send('p', pulseAsk(9, 1, 1000));
  assert.equal(e.reply()[0], 0);
  e.send('p', pulseAsk(7, 0, 1000));
  assert.equal(e.reply()[0], 0);
});

test('a DHT read returns the data frame with its checksum; no sensor on the pin reads as nothing', async () => {
  const e = espBench();
  const w = createWorld({ circuit: await loadCircuit({ devices: [{ id: 'air', type: 'dht', pins: { data: 'GPIO4' }, temperature: -12.3, humidity: 45.6 }, { id: 'old', type: 'dht', pins: { data: 'GPIO6' }, model: 'dht11', temperature: 21, humidity: 40 }] }), port: e.port });
  e.send('D', [4]);
  assert.deepEqual([...e.reply()], [0x01, 0xc8, 0x80, 0x7b, (0x01 + 0xc8 + 0x80 + 0x7b) & 0xff]);
  assert.equal(w.report().air.state.reads, 1);
  e.send('D', [6]);
  assert.deepEqual([...e.reply()], [40, 0, 21, 0, 61]);
  e.send('D', [8]);
  assert.equal(e.reply().length, 0);
});

const uartConfig = (nr, rx, tx, baud) => Buffer.concat([Buffer.from([nr, rx, tx]), u32(baud)]);

test('Serial1 reaches the device wired to the same pins; replies queue at the baud rate for polling', async () => {
  const e = espBench();
  createWorld({ circuit: await loadCircuit({ devices: [{ id: 'cam', type: 'vc0706', pins: { tx: 'GPIO17', rx: 'GPIO16' } }] }), port: e.port });
  e.send('U', uartConfig(1, 16, 17, 38400));
  e.send('u', [1, 0x56, 0x00, 0x11, 0x00]);
  e.send('a', [1, ...u16(64)]);
  assert.equal(e.reply().length, 0, 'the module takes about 1 ms to answer');
  e.setNow(1500); e.port.fireDue();
  e.send('a', [1, ...u16(4)]);
  assert.ok(e.reply().length <= 4, 'poll honours the room the firmware has');
  /* 受控时钟：每个定时器在它自己的时刻触发（模块的回复从它写出的时刻起上线） */
  while (e.port.nextDueUs() <= 20_000) { e.setNow(e.port.nextDueUs()); e.port.fireDue(); }
  e.setNow(20_000);
  let got = '';
  for (let i = 0; i < 8; i++) { e.send('a', [1, ...u16(64)]); got += e.reply().toString('latin1'); }
  assert.match(got, /VC0703 1\.00/);
});

/* 固件写出的字节在线上按波特率逐个走完（一个字节 10 位：起始 + 8 数据 + 停止）：9600 波特下 DFPlayer 的 10 字节帧要 10.4 ms 才全部到达，
 * 设备在每个字节的停止位结束时收到它；替身一次交来整帧，主机曾在同一时刻全部广播给设备 */
test('Serial1 bytes reach the device one byte time apart at the configured baud rate, back to back across writes', () => {
  const e = espBench();
  e.send('U', uartConfig(1, 16, 17, 9600));
  const line = e.port.uartLink('GPIO17', 'GPIO16');
  const got = [];
  line.onByte((byte) => got.push([byte, Math.round(e.port.nowUs())]));
  const advanceTo = (end) => { while (e.port.nextDueUs() <= end) { e.setNow(e.port.nextDueUs()); e.port.fireDue(); } e.setNow(end); };
  e.send('u', [1, 0x7e, 0xff, 0x06]);
  advanceTo(1100);
  e.send('u', [1, 0xef]);
  assert.deepEqual(got, [[0x7e, 1042]], 'nothing arrives before its stop bit; the second write waits behind the first');
  advanceTo(10_000);
  assert.deepEqual(got, [[0x7e, 1042], [0xff, 2083], [0x06, 3125], [0xef, 4167]]);
  advanceTo(20_000);
  e.send('u', [1, 0x01]);
  advanceTo(30_000);
  assert.deepEqual(got.at(-1), [0x01, 21_042], 'an idle line starts the next byte when it is written');
});

/* 设备 → 固件同样按线上时刻：字节在它的停止位结束时才进固件的接收缓冲；线空了一阵之后的下一段回复从写出的时刻起算，不提前补到过去 */
test('device bytes reach the firmware at the end of each stop bit, and an idle line does not deliver a reply early', () => {
  const e = espBench();
  e.send('U', uartConfig(1, 16, 17, 9600));
  const line = e.port.uartLink('GPIO17', 'GPIO16');
  const arrivals = [];
  const advanceTo = (end) => {
    while (e.port.nextDueUs() <= end) { e.setNow(e.port.nextDueUs()); const before = line.rx.length; e.port.fireDue(); for (let i = before; i < line.rx.length; i++) arrivals.push([line.rx[i], Math.round(e.port.nowUs())]); }
    e.setNow(end);
  };
  line.write([0x7e]);
  advanceTo(50_000);
  e.setNow(100_000);
  line.write([0x7e, 0xff, 0x06]);
  advanceTo(200_000);
  assert.deepEqual(arrivals, [[0x7e, 1042], [0x7e, 101_042], [0xff, 102_083], [0x06, 103_125]]);
});

/* Serial1.flush(false)：固件丢掉已收到、还没读走的字节（uart_flush_input），之后还在线上的字节照常到达 */
test('a q frame drops the received bytes the firmware has not read, not the ones still on the wire', () => {
  const e = espBench();
  e.send('U', uartConfig(1, 16, 17, 9600));
  const line = e.port.uartLink('GPIO17', 'GPIO16');
  line.write([1, 2, 3]);
  const advanceTo = (end) => { while (e.port.nextDueUs() <= end) { e.setNow(e.port.nextDueUs()); e.port.fireDue(); } e.setNow(end); };
  advanceTo(2500);
  assert.deepEqual(line.rx, [1, 2]);
  e.send('q', [1]);
  advanceTo(10_000);
  e.send('a', [1, ...u16(8)]);
  assert.deepEqual([...e.reply()], [3]);
});

test('power off cuts the line: bytes still waiting to go out never reach the device', () => {
  const e = espBench();
  e.send('U', uartConfig(1, 16, 17, 9600));
  const line = e.port.uartLink('GPIO17', 'GPIO16');
  const got = [];
  line.onByte((byte) => got.push(byte));
  e.send('u', [1, 1, 2, 3]);
  e.setNow(1100); e.port.fireDue();
  e.hostlink.reset();
  for (let now = 2000; now <= 10_000; now += 1000) { e.setNow(now); e.port.fireDue(); }
  assert.deepEqual(got, [1]);
});

test('uart pins given as -1 keep what the firmware set before, and a firmware line without a device is silent', () => {
  const e = espBench();
  e.send('U', uartConfig(1, 16, 17, 0));
  e.send('U', uartConfig(1, 0xff, 0xff, 9600));
  const line = e.port.uartLink('GPIO17', 'GPIO16');
  assert.equal(line.byteUs, 1e7 / 9600);
  e.send('u', [1, 0x41]);
  e.send('a', [1, ...u16(8)]);
  assert.equal(e.reply().length, 0);
  e.send('a', [2, ...u16(8)]);
  assert.equal(e.reply().length, 0, 'an unconfigured UART reads nothing');
});

/* 墙钟引擎的定时器迟到：一次迟到的触发按绝对时刻补上这段时间里本该到达的字节（最多补 5 ms），不会一次触发只给一个字节，也不会早于字节写出的时刻 */
test('a late wall clock still delivers bytes at the baud rate instead of one per timer tick', async () => {
  const e = espBench();
  e.send('U', uartConfig(1, 16, 17, 38400));
  const line = e.port.uartLink('GPIO17', 'GPIO16');
  const byteUs = 1e7 / 38400;
  e.setNow(50_000);
  line.write(new Array(100).fill(0x55));
  e.setNow(51_000); e.port.fireDue();
  assert.equal(line.rx.length, Math.floor(1000 / byteUs), 'written at 50 ms: by 51 ms exactly the bytes whose stop bit has passed');
  e.setNow(61_000); e.port.fireDue();
  /* 迟到 10 ms：只补最近 5 ms（56–61 ms）里的字节，更早的那段不再补 */
  assert.equal(line.rx.length, Math.floor(1000 / byteUs) + Math.floor(5000 / byteUs) + 1);
  for (let now = 63_000; now <= 101_000; now += 2000) { e.setNow(now); e.port.fireDue(); }
  assert.equal(line.rx.length, 100);
});

test('a UART device whose pins no firmware UART opened is reported at the end of the run', async () => {
  const e = espBench();
  createWorld({ circuit: await loadCircuit({ devices: [{ id: 'cam', type: 'vc0706', pins: { tx: 'GPIO21', rx: 'GPIO20' } }] }), port: e.port });
  assert.equal(e.port.runWarnings()[0].driver, 'uart-silent');
  assert.match(e.port.runWarnings()[0].message, /GPIO21\/GPIO20/);
  e.send('U', uartConfig(1, 20, 21, 38400));
  assert.deepEqual(e.port.runWarnings(), [], 'Serial1 on the silk-screen TX/RX pins is fine (XIAO boards do this)');
});

test('power off clears the second UART: queued replies do not survive a cold boot', () => {
  const e = espBench();
  e.send('U', uartConfig(1, 16, 17, 38400));
  const line = e.port.uartLink('GPIO17', 'GPIO16');
  line.rx.push(1, 2, 3); line.write([4, 5]);
  e.hostlink.reset();
  assert.deepEqual([line.rx.length, line.queue.length], [0, 0]);
  e.send('a', [1, ...u16(8)]);
  assert.equal(e.reply().length, 0);
});

test('offline audit input: both timed devices need the takeover path on ESP32 family only', async () => {
  const { judgeSymbols } = await import('../../src/sim/esp/link-audit.mjs');
  const circuit = { devices: [{ id: 'air', type: 'dht', def: { needs: ['gpio-in', 'timed-read'] } }] };
  assert.equal(judgeSymbols({ mcu: 'esp32c3', symbols: new Set(), circuit }).blocker?.code, 'SIM_DEVICE_UNSUPPORTED');
  assert.equal(judgeSymbols({ mcu: 'esp32c3', symbols: new Set(['__wrap__ZN3DHT15readTemperatureEbb']), circuit }).blocker, null);
  const sonar = { devices: [{ id: 'sonar', type: 'hcsr04', def: { needs: ['gpio-in', 'timed-read'] } }] };
  assert.match(judgeSymbols({ mcu: 'esp32', symbols: new Set(), circuit: sonar }).blocker.message, /pulseIn/);
  assert.equal(judgeSymbols({ mcu: 'esp32', symbols: new Set(['__wrap_pulseInLong']), circuit: sonar }).blocker, null);
});

test('an SPI repeat frame replays the same word on the bus, in wire order, as the equivalent write frames', () => {
  const run = (frames) => {
    const e = espBench(); const got = [];
    e.port.spiBus = () => ({ transfer: (b) => { got.push(b); return 0xff; } });
    e.send('S', [23, 0xff, 18, 0]);
    for (const [op, payload] of frames) e.send(op, payload);
    return got;
  };
  const word = [0xf8, 0x00];
  const repeated = run([['s', [0x2c]], ['F', Buffer.concat([Buffer.from([2]), u16(3), Buffer.from(word)])], ['s', [0x00]]]);
  const plain = run([['s', [0x2c]], ['s', [...word, ...word, ...word]], ['s', [0x00]]]);
  assert.deepEqual(repeated, plain);
  assert.deepEqual(repeated, [0x2c, 0xf8, 0x00, 0xf8, 0x00, 0xf8, 0x00, 0x00]);
});

test('a malformed SPI repeat frame fails instead of guessing the word width', () => {
  const e = espBench();
  e.port.spiBus = () => ({ transfer: () => 0xff });
  e.send('S', [23, 0xff, 18, 0]);
  assert.throws(() => e.send('F', Buffer.concat([Buffer.from([2]), u16(3), Buffer.from([0xf8])])), /invalid SPI repeat frame/);
  assert.throws(() => e.send('F', Buffer.concat([Buffer.from([5]), u16(1), Buffer.alloc(5)])), /invalid SPI repeat frame/);
});

test('every engine cold boot is reported as runtime-started, even when the firmware stays silent', async () => {
  const e = espBench(); const events = [];
  e.port.powered = false;
  const w = createWorld({ circuit: await loadCircuit({ devices: [] }), port: e.port, onEvent: (ev) => events.push(ev) });
  e.setNow(5); e.port.powerOn();
  w.setPower(false); e.setNow(9); w.setPower(true);
  assert.deepEqual(events.map((ev) => [ev.us, ev.kind]), [[5, 'runtime-started'], [5, 'power'], [9, 'runtime-started'], [9, 'power']]);
  assert.deepEqual(events.map((ev) => ev.data), [{}, { on: false }, {}, { on: true }]);
});

/* 启动事实：固件卡在启动 / 全局构造函数里时，结果要明说“没进 setup()”，不能让宿主读成“屏没亮” */
test('a start without the setup() report (Z) is "never reached setup"; every start needs its own report', async () => {
  const e = espBench();
  e.port.powered = false;
  createWorld({ circuit: await loadCircuit({ devices: [] }), port: e.port });
  e.setNow(1000); e.port.powerOn();
  e.setNow(3_000_000);
  assert.deepEqual(e.port.boot.report(), { level: 'library', via: 'hal-shim', setup: false, setupAt: null, starts: 1, setupEntries: 0, restarts: [], panics: [] });
  const [warning] = e.port.runWarnings();
  assert.equal(warning.driver, 'boot');
  assert.match(warning.message, /never reached setup\(\): it started at 1 ms .* run ended at 3000 ms/);

  e.setNow(3_012_345); e.send('Z', []);
  assert.deepEqual(e.port.boot.report(), { level: 'library', via: 'hal-shim', setup: true, setupAt: 3012.3, starts: 1, setupEntries: 1, restarts: [], panics: [] });
  assert.deepEqual(e.port.runWarnings(), []);

  /* 关电再开电（或固件自己重启）是新的一次启动：上一次的 setup() 不算数 */
  e.port.powerOff(); e.setNow(4_000_000); e.port.powerOn();
  assert.equal(e.port.boot.report().setup, false);
  assert.equal(e.port.boot.report().starts, 2);
  assert.equal(e.port.runWarnings()[0].driver, 'boot');
});

/* 硬件随机数的种子（r 帧）：替身在 setup() 入口取本次启动的种子，回复是 64 位小端。每次启动的种子 = 以运行种子为初始状态的 SplitMix64 的第 n 个输出（n = 第几次启动）。
 * 期望值是公开的 SplitMix64 参考输出，不由被测代码算出：种子 1234567 的前三个（Rosetta Code “Pseudo-random numbers/Splitmix64”），种子 0 的前两个（xoshiro 系列播种的常用测试向量） */
const SPLITMIX_1234567 = [6457827717110365317n, 3203168211198807973n, 9817491932198370423n];
const SPLITMIX_0 = [0xe220a8397b1dcdafn, 0x6e789e6aa1b965f4n];

test('bootSeed is the n-th SplitMix64 output of the run seed', () => {
  assert.deepEqual([1, 2, 3].map((boot) => bootSeed(1234567, boot)), SPLITMIX_1234567);
  assert.deepEqual([1, 2].map((boot) => bootSeed(0, boot)), SPLITMIX_0);
  assert.equal(bootSeed(Number.MAX_SAFE_INTEGER, 1) >> 64n, 0n, 'stays within 64 bits');
});

test('the boot seed request (r) is answered with the 64-bit seed of this start in little-endian hex; every start derives its own from the run seed', async () => {
  const e = espBench({ seed: 1234567 });
  e.port.powered = false;
  createWorld({ circuit: await loadCircuit({ devices: [] }), port: e.port });
  e.port.powerOn();
  e.send('Z', []); e.send('r', []);
  assert.equal(e.written.at(-1), '\x1e85fc08fb17d09e59\n', '6457827717110365317 = 0x599ed017fb08fc85, low byte first');
  assert.equal(e.reply().readBigUInt64LE(), SPLITMIX_1234567[0]);

  /* 关电再开电是第 2 次启动：种子不同；同一次启动里再问一遍，答案不变（种子只由运行种子与启动序号决定，不随请求次数走） */
  e.port.powerOff(); e.port.powerOn();
  e.send('Z', []); e.send('r', []);
  assert.equal(e.reply().readBigUInt64LE(), SPLITMIX_1234567[1]);
  e.send('r', []);
  assert.equal(e.reply().readBigUInt64LE(), SPLITMIX_1234567[1]);
  assert.equal(e.written.length, 3, 'one reply per request, nothing else on the wire');
  assert.deepEqual(e.port.random.report(), { level: 'library', via: 'hal-shim', seed: 1234567 });
});

test('a port created without a seed uses the fixed default seed, so two runs hand out the same boot seeds', () => {
  const first = (bench) => { bench.port.boot.start(); bench.send('r', []); return bench.reply().readBigUInt64LE(); };
  const a = espBench(); const b = espBench(); const explicit = espBench({ seed: DEFAULT_SEED });
  assert.equal(DEFAULT_SEED, 0);
  assert.deepEqual([first(a), first(b), first(explicit)], [SPLITMIX_0[0], SPLITMIX_0[0], SPLITMIX_0[0]]);
  assert.deepEqual(a.port.random.report(), { level: 'library', via: 'hal-shim', seed: DEFAULT_SEED });
  assert.notEqual(first(espBench({ seed: 1 })), SPLITMIX_0[0], 'another run seed, another boot seed');
});

/* ================================ 主机 → 固件字节流的限流（QEMU 的 Windows 标准输入在 UART 接收 FIFO 满时丢字节） ================================ */
/* 固件一侧的 FIFO：自上一次请求 / '+' 之后最多装得下 UART_RX_FIFO_BYTES 个字节而不必有人读；段尾的 '+' 说明“读完这一段了” */
function fifoAudit(window) {
  const writes = []; let outstanding = 0; let peak = 0;
  return {
    writes,
    peak: () => peak,
    write(b) { writes.push(Buffer.from(b)); outstanding += b.length; peak = Math.max(peak, outstanding); if (b.at(-1) === 0x2b || b.at(-1) === 0x0a) outstanding = 0; },
    window,
  };
}

test('host input: a reply longer than the window goes out in FIFO-sized parts, each next part only after the firmware\'s "+" credit', () => {
  const audit = fifoAudit(UART_RX_FIFO_BYTES);
  const input = hostInput((b) => audit.write(b), UART_RX_FIFO_BYTES);
  const line = Buffer.from(`\x1e${'ab'.repeat(255)}\n`, 'ascii');
  input.line(line);
  assert.equal(audit.writes.length, 1, 'the second part waits for the credit');
  assert.equal(audit.writes[0].length, UART_RX_FIFO_BYTES);
  assert.equal(audit.writes[0].at(-1), '+'.charCodeAt(0));
  input.raw(Buffer.from('typed'));
  for (let i = 0; i < 8 && audit.writes.at(-1).at(-1) === 0x2b; i++) input.credit();
  const sent = Buffer.concat(audit.writes);
  assert.equal(sent.subarray(0, -'typed'.length).toString().replaceAll('+', ''), line.toString(), 'the parts join into the reply line, PAUSE marks removed');
  assert.equal(sent.subarray(-'typed'.length).toString(), 'typed', 'console bytes typed meanwhile come after the reply line, never inside it');
  assert.ok(audit.peak() <= UART_RX_FIFO_BYTES, `never more than the FIFO outstanding (${audit.peak()})`);
  assert.equal(UART_RX_FIFO_BYTES, 128);
});

test('host input: replies that fit the window, and every reply without a window (esp-emu), are one write as before', () => {
  const short = Buffer.from(`\x1e${'cd'.repeat(63)}\n`, 'ascii');
  assert.equal(short.length, UART_RX_FIFO_BYTES);
  const writes = []; const paced = hostInput((b) => writes.push(Buffer.from(b)), UART_RX_FIFO_BYTES);
  paced.line(short);
  assert.deepEqual(writes, [short]);
  const free = []; const unpaced = hostInput((b) => free.push(Buffer.from(b)));
  const long = Buffer.from(`\x1e${'ef'.repeat(400)}\n`, 'ascii');
  unpaced.line(long);
  assert.deepEqual(free, [long]);
  const reset = []; const r = hostInput((b) => reset.push(Buffer.from(b)), UART_RX_FIFO_BYTES);
  r.line(long); r.reset(); r.credit();
  assert.equal(reset.length, 1, 'power off drops what was still waiting for a credit');
});

/* 虚拟控制器只有 LE，没有能回 255 字节事件的命令（Read Local Name 是 BR/EDR 命令，如实 Unknown HCI Command）；最长的 H4 包是对端发来的整帧 ACL */
test('host input: through the port, a 255-byte HCI packet reaches a FIFO-limited firmware intact, part by part', () => {
  const audit = fifoAudit(UART_RX_FIFO_BYTES);
  const hw = { nowUs: () => 0, input: () => {}, analog: () => {}, boot: () => {}, halt: () => {}, idleTo: () => {} };
  const { port, hostlink } = createEspPort({ engine: 'fake-qemu', chip: 'esp32', hw, write: (b) => audit.write(b), onConsole: () => {}, window: UART_RX_FIFO_BYTES });
  port.powered = true;
  const frame = (op, payload) => hostlink.feed(`\x1e${op}${Buffer.from(payload).toString('hex')}\n`);
  const link = port.ble.attachPeer({});
  link.connect([1, 2, 3, 4, 5, 6]);
  const l2cap = Buffer.concat([Buffer.from([246, 0, 4, 0]), Buffer.alloc(246, 0x5a)]);
  link.sendAcl(l2cap);
  frame('h', [0]);
  while (audit.writes.at(-1).at(-1) === 0x2b) frame('+', []);
  const text = Buffer.concat(audit.writes).toString('latin1').replaceAll('+', '');
  const packet = Buffer.from(text.slice(1, -1), 'hex');
  assert.deepEqual([...packet.subarray(0, 5)], [2, 0x40, 0x20, 250, 0], 'ACL on handle 0x0040, first fragment, 250 bytes');
  assert.equal(packet.length, 255);
  assert.deepEqual(packet.subarray(5), l2cap);
  assert.ok(audit.writes.length > 1 && audit.peak() <= UART_RX_FIFO_BYTES, `${audit.writes.length} parts, peak ${audit.peak()}`);
});

/* ================================ 屏上文字（[ ] C Y E K 帧） ================================ */
const i16 = (v) => { const b = Buffer.alloc(2); b.writeInt16LE(v); return b; };
const OLED = 0x3fc90010; const OTHER = 0x3fc90200;
const NL = String.fromCharCode(10);
/* Adafruit_GFX::write 之后的 C 帧：对象、字符、写前/写后光标、放大倍数、行高、是否自定义字体、文字颜色 */
const gfxChar = (obj, ch, [x0, y0], [x1, y1], size = 1, lineHeight = 8, custom = 0, color = 0xffff) => Buffer.concat([
  u32(obj), Buffer.from([ch.charCodeAt(0)]), i16(x0), i16(y0), i16(x1), i16(y1), Buffer.from([size, size, lineHeight, custom]), u16(color),
]);
/* U8g2 的 Y 帧：对象、种类（0 字形 / 1 latin1 / 2 UTF-8）、倍数、x、y、宽、最大字高、ascent、descent、锚点、方向、绘制颜色、数据 */
const u8g2Frame = (obj, kind, x, y, width, data, { scale = 1, height = 10, ascent = 7, descent = -2, anchor = 0, color = 1 } = {}) => Buffer.concat([
  u32(obj), Buffer.from([kind, scale]), i16(x), i16(y), u16(width), Buffer.from([height, ascent & 0xff, descent & 0xff, anchor, 0, color]), Buffer.from(data),
]);
/* TFT_eSPI 的 E 帧：对象、码点、屏幕坐标、宽、高（已乘倍数）、倍数、锚点（0 左上 / 1 基线）、颜色 */
const tftChar = (obj, code, x, y, width, height, { scale = 1, anchor = 0, color = 0xffff } = {}) => Buffer.concat([
  u32(obj), u16(code), i16(x), i16(y), u16(width), u16(height), Buffer.from([scale, anchor]), u16(color),
]);
/* 一次 I2C 写事务（w 帧）：总线号、地址、读长度 0、数据 */
const i2cWrite = (address, data) => Buffer.concat([Buffer.from([0]), u16(address), u16(0), Buffer.from(data)]);
const bracketEnd = (obj, kind, lib) => Buffer.concat([u32(obj), Buffer.from([kind, lib])]);

async function textBench(text = { observable: true, libraries: ['adafruit-gfx', 'u8g2'], blind: [] }, expect = []) {
  const e = espBench();
  const events = [];
  const circuit = await loadCircuit({
    devices: [
      { id: 'oled', type: 'ssd1306', pins: { sda: 'GPIO8', scl: 'GPIO9' } },
      { id: 'u8', type: 'ssd1306', pins: { sda: 'GPIO8', scl: 'GPIO9' }, address: '0x3d' },
    ],
    expect,
  });
  const w = createWorld({ circuit, port: e.port, onEvent: (ev) => events.push(ev), text });
  e.send('I', [0, 8, 9]);
  const print = (obj, s, at, size = 1) => {
    let [x, y] = at;
    for (const ch of s) { e.send('[', u32(obj)); e.send('C', gfxChar(obj, ch, [x, y], [x + 6 * size, y], size)); x += 6 * size; }
  };
  return { ...e, w, events, print, view: (sel = null) => e.port.text.view(sel) };
}

test('text: GFX characters join into one run with position and size; begin/display brackets bind the surface to the screen that got the traffic', async () => {
  const b = await textBench();
  b.send('[', u32(OLED));
  b.send('w', i2cWrite(0x3c, [0x00, 0xae, 0xaf]));
  b.send(']', bracketEnd(OLED, 2, 0));
  b.print(OLED, 'GAME OVER', [10, 20], 2);
  assert.equal(b.view('oled').surfaces[0].shown.length, 0, 'buffered: nothing shown before display()');
  b.send('[', u32(OLED));
  b.send('w', i2cWrite(0x3c, [0x40, 0xff]));
  b.send(']', bracketEnd(OLED, 1, 0));
  const v = b.view('oled');
  assert.equal(v.text, 'GAME OVER');
  assert.deepEqual(v.surfaces[0].devices, ['oled']);
  const run = v.shown[0];
  assert.deepEqual([run.text, run.x, run.y, run.width, run.height, run.scale, run.anchor, run.color, run.library, run.surface], ['GAME OVER', 10, 20, 108, 16, [2, 2], 'top-left', 0xffff, 'adafruit-gfx', 'adafruit-gfx#1']);
  assert.equal(b.view('u8').surfaces.length, 0, 'the other screen saw no traffic in the brackets');
  const kinds = b.events.filter((ev) => ev.device === null).map((ev) => ev.kind);
  assert.deepEqual(kinds, ['text', 'text-shown']);
  assert.equal(b.events.find((ev) => ev.kind === 'text').data.text, 'GAME OVER');
});

test('text: wrapping and newlines start new runs; redrawing on top replaces the old run; clear empties the drawn layer', async () => {
  const b = await textBench();
  b.print(OLED, 'ab', [114, 0]);
  /* 'c' 越过右边界：GFX 把光标放回行首下一行再画，写后光标 (6, 8) */
  b.send('[', u32(OLED)); b.send('C', gfxChar(OLED, 'c', [126, 0], [6, 8]));
  b.send('[', u32(OLED)); b.send('C', gfxChar(OLED, NL, [6, 8], [0, 16]));
  assert.deepEqual(b.view().shown.map((r) => [r.text, r.x, r.y]), [['ab', 114, 0], ['c', 0, 8]]);
  b.print(OLED, 'Score: 0', [0, 30]);
  b.send('[', u32(OLED)); b.send('C', gfxChar(OLED, NL, [48, 30], [0, 38]));
  b.print(OLED, 'Score: 1', [0, 30]);
  assert.deepEqual(b.view().shown.map((r) => r.text), ['ab', 'c', 'Score: 1']);
  b.send('K', Buffer.concat([u32(OLED), Buffer.from([0])]));
  assert.deepEqual(b.view().shown, [], 'a direct surface shows what is drawn');
  assert.equal(b.view().draws, 4);
});

const eraseFrame = (obj, lib, [x, y, w, h], color = 0) => {
  const b = Buffer.alloc(15);
  b.writeUInt32LE(obj); b[4] = lib; b.writeInt16LE(x, 5); b.writeInt16LE(y, 7); b.writeInt16LE(w, 9); b.writeInt16LE(h, 11); b.writeUInt16LE(color, 13);
  return b;
};

test('text: solid rectangles drop a run only once its whole box is covered; inverse/XOR fills and partial covers keep it', async () => {
  const b = await textBench();
  b.print(OLED, 'COUNT', [0, 0], 2);
  b.send('[', u32(OLED)); b.send('C', gfxChar(OLED, NL, [60, 0], [0, 16]));
  b.print(OLED, '3', [0, 24], 2);
  b.send('X', eraseFrame(OLED, 0, [0, 24, 6, 16]));
  assert.deepEqual(b.view().shown.map((r) => r.text), ['COUNT', '3'], 'half of the glyph is still visible');
  b.send('X', eraseFrame(OLED, 0, [6, 24, 8, 16]));
  assert.deepEqual(b.view().shown.map((r) => r.text), ['COUNT'], 'two rectangles together cover the run');
  /* 缓冲面（SSD1306）的颜色 2 是 INVERSE：字被反色仍可辨 */
  b.send('[', u32(OLED)); b.send('w', i2cWrite(0x3c, [0x00, 0xae])); b.send(']', bracketEnd(OLED, 2, 0));
  b.send('X', eraseFrame(OLED, 0, [0, 0, 60, 16], 2));
  b.send('[', u32(OLED)); b.send('w', i2cWrite(0x3c, [0x40, 0xff])); b.send(']', bracketEnd(OLED, 1, 0));
  assert.deepEqual(b.view('oled').shown.map((r) => r.text), ['COUNT']);
  /* U8g2 基线锚点：盖住基线及上方即可，下伸空白不必盖 */
  b.send('[', u32(OTHER)); b.send('Y', u8g2Frame(OTHER, 1, 0, 30, 24, '25.0'));
  b.send('X', eraseFrame(OTHER, 1, [0, 20, 30, 12], 0));
  assert.equal(b.view().shown.some((r) => r.text === '25.0'), false);
});

test('text: U8g2 glyphs and strings keep the library reference point, font height and ascent; flush shows the buffer', async () => {
  const b = await textBench();
  b.send('[', u32(OTHER)); b.send('Y', u8g2Frame(OTHER, 1, 0, 10, 60, 'Hello U8g2'));
  for (const [i, ch] of ['T', '=', '2', '1'].entries()) { b.send('[', u32(OTHER)); b.send('Y', u8g2Frame(OTHER, 0, 6 * i, 30, 6, u16(ch.charCodeAt(0)))); }
  b.send('[', u32(OTHER)); b.send('Y', u8g2Frame(OTHER, 2, 0, 50, 12, Buffer.from('°C', 'utf8'), { scale: 2 }));
  b.send('[', u32(OTHER));
  b.send('w', i2cWrite(0x3d, [0x40, 0x00]));
  b.send(']', bracketEnd(OTHER, 1, 1));
  const v = b.view('u8');
  assert.equal(v.text, ['Hello U8g2', 'T=21', '°C'].join(NL));
  const [hello, t, deg] = v.shown;
  assert.deepEqual([hello.x, hello.y, hello.width, hello.height, hello.ascent, hello.anchor, hello.color, hello.library], [0, 10, 60, 10, 7, 'baseline', 1, 'u8g2']);
  assert.deepEqual([t.text, t.width], ['T=21', 24]);
  assert.deepEqual([deg.height, deg.scale], [20, [2, 2]]);
  b.send('K', Buffer.concat([u32(OTHER), Buffer.from([1])]));
  assert.equal(b.view('u8').text, ['Hello U8g2', 'T=21', '°C'].join(NL), 'clearBuffer does not change the panel until the next flush');
  b.send('[', u32(OTHER)); b.send(']', bracketEnd(OTHER, 1, 1));
  assert.equal(b.view('u8').text, '');
  assert.deepEqual(b.view('u8').surfaces[0].devices, ['u8'], 'an empty bracket keeps the binding');
});

test('text: TFT_eSPI glyphs join by position, size and colour; a colour change starts a new run; no bus traffic leaves the surface unbound', async () => {
  const TFT = 0x3fc90400;
  const b = await textBench({ observable: true, libraries: ['tft-espi'], blind: [] });
  const glyphs = (s, x, y, w, h, opts) => { for (const [i, ch] of [...s].entries()) { b.send('[', u32(TFT)); b.send('E', tftChar(TFT, ch.codePointAt(0), x + i * w, y, w, h, opts)); } };
  glyphs('Score: 3', 0, 0, 12, 16, { scale: 2 });
  glyphs('OK', 96, 0, 12, 16, { scale: 2, color: 0x07e0 });
  glyphs('Free', 10, 163, 9, 22, { anchor: 1, color: 0xffe0 });
  b.send('[', u32(TFT)); b.send('E', tftChar(TFT, 0x00b0, 46, 163, 7, 22, { anchor: 1, color: 0xffe0 }));
  const v = b.view();
  assert.deepEqual(v.shown.map((r) => [r.text, r.x, r.y, r.width, r.height, r.scale, r.anchor, r.color, r.library]), [
    ['Score: 3', 0, 0, 96, 16, [2, 2], 'top-left', 0xffff, 'tft-espi'],
    ['OK', 96, 0, 24, 16, [2, 2], 'top-left', 0x07e0, 'tft-espi'],
    ['Free°', 10, 163, 43, 22, [1, 1], 'baseline', 0xffe0, 'tft-espi'],
  ]);
  assert.equal(v.text, ['Score: 3 OK', 'Free°'].join(NL));
  assert.deepEqual(v.surfaces.map((s) => [s.surface, s.devices, s.buffered]), [['tft-espi#1', [], false]], 'TFT_eSPI writes SPI registers itself: the brackets see no traffic');
  assert.equal(b.view('oled').surfaces.length, 0);
  b.send('K', Buffer.concat([u32(TFT), Buffer.from([2])]));
  assert.equal(b.view().text, '', 'fillScreen clears a direct surface');
});

test('text: expect and probes read the text target at library level; without a takeover they are unverifiable', async () => {
  const expect = [{ text: 'oled', path: 'text', matches: 'GAME OVER' }, { text: '*', path: 'draws', min: 1 }];
  const b = await textBench(undefined, expect);
  b.send('[', u32(OLED)); b.send('w', i2cWrite(0x3c, [0x00, 0xaf])); b.send(']', bracketEnd(OLED, 2, 0));
  b.print(OLED, 'GAME OVER', [0, 0]);
  b.send('[', u32(OLED)); b.send('w', i2cWrite(0x3c, [0x40, 0])); b.send(']', bracketEnd(OLED, 1, 0));
  b.w.finish();
  assert.deepEqual(b.w.checks().map((c) => [c.ok, c.level]), [[true, 'library'], [true, 'library']]);
  assert.deepEqual([b.w.text().level, b.w.text().via, b.w.text().surfaces[0].text], ['library', 'text-takeover', 'GAME OVER']);
  const blindText = { observable: false, libraries: [], blind: [{ library: 'tft-espi', symbols: ['_ZN8TFT_eSPI4initEh'], reason: 'r' }], reason: 'no takeover' };
  const blind = await textBench(blindText, expect);
  blind.w.finish();
  assert.deepEqual(blind.w.checks().map((c) => [c.ok, c.level, c.code]), [[null, 'unverifiable', 'TEXT_UNOBSERVABLE'], [null, 'unverifiable', 'TEXT_UNOBSERVABLE']]);
  assert.deepEqual(blind.w.text(), { level: 'unverifiable', code: 'TEXT_UNOBSERVABLE', reason: 'no takeover', blind: blindText.blind });
});

test('text: a text target must be "*" or a device of the circuit, and only one target kind per entry', async () => {
  const devices = [{ id: 'oled', type: 'ssd1306', pins: { sda: 'A4', scl: 'A5' } }];
  await assert.rejects(loadCircuit({ devices, expect: [{ text: 'lcd', path: 'text', matches: 'x' }] }), (err) => err.code === 'SIM_CIRCUIT_INVALID' && /neither "\*" nor a device/.test(err.message));
  await assert.rejects(loadCircuit({ devices, probes: [{ text: '*', device: 'oled', path: 'text' }] }), /exactly one of "device", "pin" or "text"/);
});

test('text: the link audit calls text observable only when a takeover entry is linked, and names the libraries it cannot see', () => {
  const gfx = textReach(new Set(['__wrap__ZN12Adafruit_GFX5writeEh', '_ZN10GFXcanvas1C2Ett']));
  assert.deepEqual([gfx.observable, gfx.libraries, gfx.blind.map((x) => x.library)], [true, ['adafruit-gfx'], ['gfx-canvas']]);
  const tft = textReach(new Set(['_ZN8TFT_eSPI4initEh', '__wrap__ZN8TFT_eSPIC1Ess', '_ZN11TFT_eSpriteC1EP8TFT_eSPI']));
  assert.deepEqual([tft.observable, tft.libraries, tft.blind.map((x) => x.library)], [true, ['tft-espi'], ['tft-espi-sprite']], 'a sketch-constructed TFT_eSPI is taken over; its sprites are not');
  const derived = textReach(new Set(['_ZN8TFT_eSPI4initEh']));
  assert.equal(derived.observable, false);
  assert.match(derived.reason, /none of the text entries.*tft-espi: TFT_eSPI is only constructed through a class derived from it/);
  assert.deepEqual(textReach(new Set(['__wrap_u8g2_DrawStr'])).libraries, ['u8g2']);
});

/* RP2040 替身：帧（操作码 + 载荷）放在固件内存里，BKPT 0x5A 时 r0 = 地址、r1 = 长度；与 ESP 行协议还原后的字节相同 */
function fakeRp2040(memoryBase = 0x20001000) {
  const memory = Buffer.alloc(1024); const registers = new Uint32Array(16);
  return {
    core: { registers },
    readUint8: (address) => memory[address - memoryBase],
    place(op, payload, at = 0x40) {
      const frame = Buffer.concat([Buffer.from(op), Buffer.from(payload)]);
      frame.copy(memory, at);
      registers[0] = memoryBase + at; registers[1] = frame.length;
    },
  };
}

test('text: an RP2040 BKPT frame read from firmware memory lands on the text layer exactly like the ESP line frame', async () => {
  const esp = await textBench(); const rp = await textBench();
  const ops = textFrameOps(rp.port); const mcu = fakeRp2040();
  const both = (op, payload) => { esp.send(op, payload); mcu.place(op, payload); shimBreak(mcu, ops); };
  both('[', u32(OLED)); esp.send('w', i2cWrite(0x3c, [0x00, 0xae])); rp.send('w', i2cWrite(0x3c, [0x00, 0xae])); both(']', bracketEnd(OLED, 2, 0));
  let x = 0;
  for (const ch of 'Hi') { both('[', u32(OLED)); both('C', gfxChar(OLED, ch, [x, 0], [x + 6, 0])); x += 6; }
  both('[', u32(OLED)); esp.send('w', i2cWrite(0x3c, [0x40, 0xff])); rp.send('w', i2cWrite(0x3c, [0x40, 0xff])); both(']', bracketEnd(OLED, 1, 0));
  both('Y', u8g2Frame(OTHER, 1, 0, 10, 24, 'T=21'));
  const strip = (v) => v.shown.map(({ us, ...run }) => run);
  assert.equal(rp.view('oled').text, 'Hi');
  assert.deepEqual(strip(rp.view(null)), strip(esp.view(null)));
  mcu.core.registers[1] = 0; shimBreak(mcu, ops);
  mcu.core.registers[1] = 4096; shimBreak(mcu, ops);
  assert.deepEqual(strip(rp.view(null)), strip(esp.view(null)), 'an empty or oversized register pair is not a shim frame and is ignored');
});

test('text: the RP2040 audit sees Adafruit GFX and U8g2 takeovers and reports TFT_eSPI as not observable there', () => {
  const both = textReach(new Set(['__wrap__ZN12Adafruit_GFX5writeEh', '__wrap_u8g2_DrawStr']), 'rp2040');
  assert.deepEqual([both.observable, both.libraries, both.blind], [true, ['adafruit-gfx', 'u8g2'], []]);
  const tft = textReach(new Set(['_ZN8TFT_eSPI4initEh', '__wrap__ZN8TFT_eSPIC1Ess']), 'rp2040');
  assert.equal(tft.observable, false);
  assert.match(tft.reason, /none of the text entries the shim takes over \(Adafruit_GFX::write, u8g2_DrawGlyph\/DrawStr\/DrawUTF8\); tft-espi: the RP2040 firmware shim takes over Adafruit GFX and U8g2 text only/);
  assert.deepEqual(textReach(new Set(['u8x8_DrawString']), 'rp2040').blind.map((b) => b.library), ['u8x8']);
});

/* I2C 写事务的数据字节 NACK：IDF i2c_master（disable_ack_check = 0）中止事务并报错，替身据回复让 endTransmission 失败 */
test('i2c: a NACKed data byte aborts the write and replies [2, n] (n bytes on the wire); address NACK stays [1]; acked writes reply [0]', async () => {
  const e = espBench();
  const events = [];
  createWorld({ circuit: await loadCircuit({ devices: [{ id: 'co2', type: 'scd41', pins: { sda: 'GPIO8', scl: 'GPIO9' } }] }), port: e.port, onEvent: (ev) => events.push(ev) });
  e.send('I', [0, 8, 9]);
  e.send('w', i2cWrite(0x62, [0x3f, 0x86]));        // stop_periodic_measurement: accepted
  assert.deepEqual([...e.reply()], [0]);
  e.setNow(20_000);
  e.send('w', i2cWrite(0x62, [0x21, 0xb1, 0x55]));  // start_periodic_measurement 20 ms later: inside stop's stated 500 ms, second byte NACKed
  assert.deepEqual([...e.reply()], [2, 2, 0], 'aborted at the second data byte; the third never went on the wire');
  assert.deepEqual(events.filter((ev) => ev.kind === 'rejected').map((ev) => ev.data), [{ command: '0x21b1', reason: 'busy' }]);
  e.send('w', i2cWrite(0x63, [0x00]));
  assert.deepEqual([...e.reply()], [1], 'nobody at 0x63');
});

test('spi: switching between two independent hardware SPI buses via S frames routes writes and duplex reads to the selected SCK bus', async () => {
  const e = espBench();
  const w = createWorld({
    port: e.port,
    circuit: await loadCircuit({
      devices: [
        { id: 'disp', type: 'max7219', pins: { sck: 'GPIO16', mosi: 'GPIO17', cs: 'GPIO18' }, count: 1 },
        { id: 'sd', type: 'sd-card', pins: { sck: 'GPIO12', mosi: 'GPIO11', miso: 'GPIO13', cs: 'GPIO10' }, format: 'fat32' },
      ],
    }),
  });
  const setCs = (pin, level) => {
    e.send('P', [pin, 2]);
    e.send('L', [pin, level]);
  };
  // Select bus 1 (GPIO16 SCK -> max7219): exit shutdown, scanLimit=7, digit0=0x5A
  setCs(18, 1); setCs(10, 1);
  e.send('S', [17, 255, 16, 0]);
  for (const pair of [[0x0c, 0x01], [0x0b, 0x07], [0x01, 0x5a]]) {
    setCs(18, 0);
    e.send('s', pair);
    setCs(18, 1);
  }
  // Switch to bus 2 (GPIO12 SCK -> sd-card): send CMD0 and read R1 = 0x01
  e.send('S', [11, 13, 12, 0]);
  setCs(10, 0);
  e.send('s', [0x40, 0x00, 0x00, 0x00, 0x00, 0x95]);
  e.send('t', [0xff]);
  assert.deepEqual([...e.reply()], [0x01]);
  setCs(10, 1);
  // Switch back to bus 1 (GPIO16 SCK -> max7219) with identical SPI_MODE0: write digit1=0xA5
  e.send('S', [17, 255, 16, 0]);
  setCs(18, 0);
  e.send('s', [0x02, 0xa5]);
  setCs(18, 1);
  assert.equal(w.report().sd.state.lastCmd, 0);
  assert.deepEqual(w.report().disp.state.modules[0].segments.slice(0, 2), [0x5a, 0xa5]);
});
