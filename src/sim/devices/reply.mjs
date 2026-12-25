/**
 * [INPUT]: 设备的 io（uart、nowUs）与设备自己的 later(us, fn)（断电时由设备取消）。
 * [OUTPUT]: 对外提供 replyPort(io, baud, onByte, later, wire?)（wire 是单线半双工的引脚键）→ write(bytes)（字节立即上线，记下本端发完的时刻）、write.setBaud(rate)、write.charUs()、
 *           write.whenQuiet(fn)（端口安静一个字符时间后按排队顺序执行 fn）、write.afterSent(bytes, fn)（等安静后发出 bytes，发完再执行 fn）、write.cancel()（断电时丢掉还没发出的应答）。
 * [POS]: sim/devices 里请求-应答型 UART 器件（AT 模组、透传模组配置态、雷达、气体传感器、语音/播放模组、串口相机）共用的“应答何时开始”规则，只写在这一处。
 *        各器件的手册都只给出最大响应时间或什么都不给（SIM800 系列 AT 手册的 Max Response Time、LD2410/MH-Z19/DFPlayer 等协议文档没有时延），
 *        没有可引用的最小时延，所以不取任何“处理时间”常数，只用由线上事实推出的规则：
 *        应答在端口安静一个字符时间（10 位，8N1）之后开始——MCU 没有正在发的字节、最近一个字符时间里没收到字节、本端已发出的字节（回显）发完也已过一个字符时间。
 *        - 一个字符时间的空闲是 UART 判定一段报文结束的标准判据（空闲帧，如 STM32 USART 的 IDLE 标志），定长帧的请求在最后一个字节之后这样结束；
 *        - AT 命令行：ITU-T V.250 §5.6.1 明写主机会在终止符 S3 之后追加 LF 等控制字符；只能收发半双工的主机（SoftwareSerial 发送字节时关中断）
 *          要先收完 CR 的回显才发 LF，所以 LF 的起始位在回显发完之后才出现。两个方向都安静一个字符时间才算命令行的终止序列结束，应答不会压在主机还在发的 LF 上。
 *        主机正在发的字节由世界层的 io.uart(...).hostSending() 给出（位级采样从起始位下降沿到停止位结束、排期发送的字节在线上）；每条来路的字节都在停止位结束时交到这里，“最近收到”从那一刻算；给不出的引擎（字节到达即开始）恒为 false。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

const BITS_PER_CHAR = 10;

export function replyPort(io, baud, onByte, later, wire) {
  let charUs = (BITS_PER_CHAR * 1e6) / baud;
  let lastRxUs = -Infinity; let txEndUs = -Infinity;
  const raw = io.uart(baud, (byte) => { lastRxUs = io.nowUs(); onByte(byte); }, wire);
  const write = (bytes) => {
    if (!bytes.length) return;
    txEndUs = Math.max(io.nowUs(), txEndUs) + bytes.length * charUs;
    raw(bytes);
  };
  write.setBaud = (rate) => { charUs = (BITS_PER_CHAR * 1e6) / rate; raw.setBaud(rate); };
  write.charUs = () => charUs;
  /* 等着发的应答排成一队、只有一个定时器：墙钟引擎（QEMU）上两个相对时长的定时器即使目标时刻相同也可能颠倒先后，应答顺序只由这条队列决定 */
  let pending = []; let armed = 0;
  const arm = (us) => { const token = ++armed; later(us, () => { if (token === armed) { armed = 0; check(); } }); };
  const check = () => {
    while (pending.length) {
      if (raw.hostSending?.()) { arm(charUs); return; }
      const due = Math.max(lastRxUs, txEndUs) + charUs - io.nowUs();
      if (due > 0) { arm(due); return; }
      pending.shift()();
    }
  };
  write.whenQuiet = (fn) => { pending.push(fn); if (!armed) check(); };
  /* 断电、模块重启：还没发出的应答作废（设备取消自己的定时器时一起调） */
  write.cancel = () => { pending = []; armed = 0; };
  write.afterSent = (bytes, fn) => write.whenQuiet(() => { write(bytes); if (fn) later(bytes.length * charUs, fn); });
  return write;
}
