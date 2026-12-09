/**
 * [INPUT]: avr8js 的 CPU（addClockEvent、setInterruptFlag、writeHooks）与一个 AVRUSART 实例（cyclesPerChar、txEnable、UDRE/TXC 中断描述、config.UDR）。
 * [OUTPUT]: 对外提供 attachUsartTx(cpu, usart, deliver)：接管 UDR 的写入，按 USART 发送器的双缓冲时序把每个字节在它停止位结束的那个周期交给 deliver(byte)。
 * [POS]: sim/engines/avr 的 USART 发送器。avr8js 0.21.1 在固件写 UDR 的那一刻就调 onByteTransmit，并把 UDRE 清零一整个字符时间：
 *        外设早一个字符收到字节（违背 world/bus.mjs 的“停止位结束时到达”），发送缓冲也只有一级。这里按 ATmega48A/PA/88A/PA/168A/PA/328/P 数据手册（DS40002061B，ATmega2560/32U4 的 USART 是同一设计）§20.6 Data Transmission 改写：
 *        - 帧长取 avr8js 按 UBRR、U2X、UCSZ（数据位）、UPM（校验位）、USBS（停止位）算出的 cyclesPerChar（起始位 + 数据位 + 校验位 + 停止位）；
 *        - 发送移位寄存器空闲时，写入 UDR 的字节立即装进移位寄存器开始一帧，UDR 随即又空（UDRE 置位）；移位寄存器忙时字节留在 UDR（UDRE 清零），
 *          在上一帧最后一个停止位发完的同一时刻装入（§20.6.1：“immediately after the last stop bit of the previous frame is transmitted”），UDRE 再置位；
 *        - UDRE 为 0 时写入的字节被发送器忽略（§20.11.1：“Data written to UDRn when the UDREn Flag is not set, will be ignored”）；TXEN 为 0 时发送器不工作，写入不发出（§20.6.5）；
 *        - 5–7 位数据帧只发出低位（§20.11.1：多余的高位被发送器忽略），9 位帧的第 9 位（TXB8）不进 8 位的设备字节；
 *        - TXC 在一帧发完且 UDR 里没有新数据时置位（§20.6.3），写 UDR 不清 TXC（§20.6.3：由 TXC 中断执行或写 1 清除）；
 *        - 每个字节在自己那一帧的停止位结束时交给 deliver，也就是写入（或装入）时刻 + cyclesPerChar 个 CPU 周期，背靠背的字节一帧接一帧。
 *        UDRE 是电平（§20.6.3：“executed as long as UDREn is set”）：avr8js 在进入非常驻中断时清掉标志，这里在 UDR 变空的每个时刻重新置位，开着 UDRIE 的固件照样得到下一次中断。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */

/* UCSRnA 位（§20.11.2） */
const RXC = 0x80; const TXC = 0x40; const UDRE = 0x20; const FE = 0x10; const DOR = 0x08; const UPE = 0x04; const U2X = 0x02; const MPCM = 0x01;
const STATUS_BITS = RXC | UDRE | FE | DOR | UPE;
const WRITABLE_BITS = U2X | MPCM;

export function attachUsartTx(cpu, usart, deliver) {
  let shifting = false; let pending = null; let current = 0;
  const { UDR, UCSRA } = usart.config;
  const udre = usart.UDRE; const txc = usart.TXC;
  const onShiftDone = () => {
    deliver(current);
    if (pending !== null) { const next = pending; pending = null; start(next); return; }
    shifting = false;
    cpu.setInterruptFlag(txc);
  };
  const start = (value) => {
    shifting = true;
    const bits = usart.bitsPerChar;
    current = bits >= 8 ? value & 0xff : value & ((1 << bits) - 1);
    cpu.setInterruptFlag(udre);
    cpu.addClockEvent(onShiftDone, usart.cyclesPerChar);
  };
  cpu.writeHooks[UDR] = (value) => {
    if (!usart.txEnable) return true;
    if (!shifting) { start(value); return true; }
    if (pending !== null) return true;
    pending = value;
    cpu.clearInterrupt(udre);
    return true;
  };
  /* UCSRA：RXC、UDRE、FE、DOR、UPE 是只读状态位，写入不改变它们；TXC 写 1 清零；U2X、MPCM 可写（§20.11.2）。
   * avr8js 0.21.1 把写入值与 U2X|MPCM 相与后整个存回，固件每次写 UCSRA（HardwareSerial::write 写 UDR 后用写 1 清 TXC）都会抹掉 UDRE，
   * 发送器空着而 UDRE 读成 0，开 UDRIE 的固件就再也等不到中断 */
  cpu.writeHooks[UCSRA] = (value, oldValue) => {
    const kept = oldValue & (STATUS_BITS | (value & TXC ? 0 : TXC));
    cpu.data[UCSRA] = kept | (value & WRITABLE_BITS);
    if (value & TXC) cpu.clearInterruptByFlag(txc, value);
    if ((value ^ oldValue) & U2X) usart.onConfigurationChange?.();
    return true;
  };
  /* 观测与测试用：移位寄存器是否在发、UDR 里是否有等着的字节 */
  return { get shifting() { return shifting; }, get pending() { return pending; } };
}
