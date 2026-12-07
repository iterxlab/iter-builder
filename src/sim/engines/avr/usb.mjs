/**
 * [INPUT]: 依赖 avr8js 的 CPU（读写钩子、中断、时钟事件）；寄存器依据 ATmega32U4 公开数据手册，请求依据 USB 2.0 与 CDC 规范。
 * [OUTPUT]: 对外提供 attachUsb(cpu, {fCpu, onData}) → {write(bytes)}。
 * [POS]: sim/engines/avr 的 32U4 USB 设备控制器；固件的 Serial 就是 USB CDC，这里扮演一台插着线的电脑：总线复位、配置设备、打开串口，之后端点字节进出 serial。
 *        只回答 Arduino USB 协议栈需要的部分，不模拟枚举描述符。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
const REG = { PLLCSR: 0x49, UDINT: 0xe1, UDIEN: 0xe2, UEINTX: 0xe8, UENUM: 0xe9, UEIENX: 0xf0, UEDATX: 0xf1, UEBCLX: 0xf2 };
const BIT = { PLOCK: 1, PLLE: 2, EORST: 1 << 3, RXSTP: 1 << 3, RXOUT: 1 << 2, TXIN: 1, RWAL: 1 << 5 };
const VECTOR = { GENERAL: 0x14, ENDPOINT: 0x16 };
const EP = { CONTROL: 0, CDC_OUT: 2, CDC_IN: 3 };
const FIFO_BYTES = 64;
const RESET_DELAY_MS = 10;
const SETUP_GAP_MS = 1;

/* 电脑打开串口的三步：选配置、设线路参数（115200 8N1）、拉起 DTR/RTS（Serial 的 bool 判断等的就是它） */
const HOST_SETUPS = [
  { setup: [0x00, 0x09, 1, 0, 0, 0, 0, 0] },
  { setup: [0x21, 0x20, 0, 0, 0, 0, 7, 0], out: [0x00, 0xc2, 0x01, 0x00, 0, 0, 8] },
  { setup: [0x21, 0x22, 3, 0, 0, 0, 0, 0] },
];

export function attachUsb(cpu, { fCpu, onData }) {
  const msCycles = fCpu / 1000;
  let rx = []; let rxHead = 0;
  let control = []; let controlHead = 0; let pendingOut = null; let step = 0; let resetArmed = false;
  const general = { address: VECTOR.GENERAL, flagRegister: REG.UDINT, flagMask: BIT.EORST, enableRegister: REG.UDIEN, enableMask: BIT.EORST, constant: true };
  const endpoint = { address: VECTOR.ENDPOINT, flagRegister: REG.UEINTX, flagMask: BIT.RXSTP, enableRegister: REG.UEIENX, enableMask: BIT.RXSTP, constant: true };
  const current = () => cpu.data[REG.UENUM] & 7;

  const nextSetup = () => {
    const item = HOST_SETUPS[step++];
    if (!item) return;
    control = item.setup; controlHead = 0; pendingOut = item.out ?? null;
    cpu.setInterruptFlag(endpoint);
  };
  const scheduleSetup = () => cpu.addClockEvent(nextSetup, SETUP_GAP_MS * msCycles);

  cpu.readHooks[REG.PLLCSR] = () => (cpu.data[REG.PLLCSR] & BIT.PLLE ? cpu.data[REG.PLLCSR] | BIT.PLOCK : cpu.data[REG.PLLCSR]);
  cpu.readHooks[REG.UEINTX] = () => (current() === EP.CONTROL ? cpu.data[REG.UEINTX] | BIT.TXIN | BIT.RWAL : BIT.RWAL);
  cpu.readHooks[REG.UEBCLX] = () => {
    if (current() !== EP.CDC_OUT) return 0;
    const avail = rx.length - rxHead;
    return avail < FIFO_BYTES ? avail : FIFO_BYTES;
  };
  cpu.readHooks[REG.UEDATX] = () => {
    if (current() === EP.CONTROL) return controlHead < control.length ? control[controlHead++] : 0;
    if (rxHead >= rx.length) return 0;
    const b = rx[rxHead++];
    if (rxHead === rx.length) { rx.length = 0; rxHead = 0; }
    else if (rxHead >= 256 && rxHead * 2 >= rx.length) { rx = rx.slice(rxHead); rxHead = 0; }
    return b;
  };

  cpu.writeHooks[REG.UEDATX] = (value) => { if (current() === EP.CDC_IN) onData(value); return true; };
  cpu.writeHooks[REG.UDIEN] = (value) => {
    cpu.updateInterruptEnable(general, value);
    if (!resetArmed && value & BIT.EORST) { resetArmed = true; cpu.addClockEvent(() => cpu.setInterruptFlag(general), RESET_DELAY_MS * msCycles); }
  };
  cpu.writeHooks[REG.UDINT] = (value) => { if (!(value & BIT.EORST)) cpu.clearInterrupt(general); };
  cpu.writeHooks[REG.UEIENX] = (value) => {
    cpu.updateInterruptEnable(endpoint, value);
    if (value & BIT.RXSTP && step === 0) scheduleSetup();
  };
  /* 写 0 清标志、写 1 无效；SETUP 收完才有数据阶段，整个请求结束才发下一个 */
  cpu.writeHooks[REG.UEINTX] = (value) => {
    if (current() !== EP.CONTROL) return true;
    const before = cpu.data[REG.UEINTX]; const after = before & value;
    cpu.data[REG.UEINTX] = after;
    if (before & BIT.RXSTP && !(after & BIT.RXSTP)) {
      cpu.clearInterrupt(endpoint, false);
      if (pendingOut) { control = pendingOut; controlHead = 0; pendingOut = null; cpu.data[REG.UEINTX] |= BIT.RXOUT; } else scheduleSetup();
    } else if (before & BIT.RXOUT && !(after & BIT.RXOUT)) scheduleSetup();
    return true;
  };
  return { write(bytes) { for (let i = 0; i < bytes.length; i++) rx.push(bytes[i]); } };
}
