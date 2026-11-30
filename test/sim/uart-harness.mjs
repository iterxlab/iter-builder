/**
 * [INPUT]: 真实 McuPort、电路合同与外设世界。
 * [OUTPUT]: uartWorld(devices, {stimuli?, before?(port), caps?（额外的端口能力，如 pulses）}) → { advance(us), send(bytes|string), take(), text(), act(stimulus), events, state(id), port, world, now() }：
 *           测试自己推进时钟、自己当 MCU 往一路硬件串口写字节；外设写回的字节收在 out 里。
 * [POS]: test/sim 中 UART 协议模型离线测试的共用夹具（at-modem、uart-bridge、uart-event、fingerprint）；node --test 加载它时没有用例、没有副作用。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */
import { loadCircuit } from '../../src/sim/world/circuit.mjs';
import { McuPort } from '../../src/sim/world/port.mjs';
import { createWorld } from '../../src/sim/world/world.mjs';

export const MS = 1000;

export async function uartWorld(devices, { stimuli = [], before, caps = [] } = {}) {
  let t = 0;
  const port = new McuPort({ engine: 'fake', caps: ['uart', 'gpio-in', 'gpio-out', ...caps], resolve: (pin) => pin,
    hw: { nowUs: () => t, input() {}, uartIndex: () => 0, boot() {}, halt() {}, idleTo() {} }, buses: { uart: 1 } });
  port.powered = true;
  const link = port.uart[0]; const out = [];
  link.feed = (byte) => { out.push(byte); return true; };
  const events = [];
  /* before(port)：上电前 MCU 已经驱动的引脚（如 HC-05 的 KEY） */
  before?.(port);
  const world = createWorld({ circuit: await loadCircuit({ devices, stimuli }), port, onEvent: (e) => events.push(e) });
  const advance = (us) => { const end = t + us; while (port.nextDueUs() <= end) { t = port.nextDueUs(); port.fireDue(); } t = end; };
  const send = (data) => { for (const byte of typeof data === 'string' ? Buffer.from(data, 'latin1') : data) link.fromMcu(byte); };
  const take = () => { const bytes = out.splice(0); return bytes; };
  const text = () => Buffer.from(take()).toString('latin1');
  /* 运行中注入一条刺激（与宿主 onDeviceEvent 里注入的路径相同：规范化校验 → 调度） */
  const act = (raw) => { world.send({ at: t / MS, ...raw }); world.pump(); };
  return { advance, send, take, text, act, events, port, world, state: (id) => world.report()[id].state, now: () => t };
}
