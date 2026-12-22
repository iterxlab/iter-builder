/**
 * [UPDATE 2026-11-13]: 接线的 I2C 对同时监听 GPIO 位翻转，软件 I2C 写事务与 ACK 进入同一设备总线；按引脚对去重，硬件事务不重复投递。
 * [INPUT]: 依赖 ../world/port 的 McuPort，../world/bus 的 I2cBus/SpiBus/UartLink，../world/text 的 TextScreens，./hostlink 的 createHostlink，./i2s-hub，./ble-controller，./radio 的 RadioFacts，./boot 的 BootFacts，./random 的 RandomFacts。
 * [OUTPUT]: 对外提供 CAP_DIRECT_GPIO_INPUT / CAP_FAST_CLOCK_80MHZ（b 帧宿主能力位图）、espCaps(chip)（端口能力，与 simCapabilities 共用）、createEspPort({engine, chip, aliases, seed, hw, write, onConsole, window?, bootCaps?}) → {port, hostlink}（window：主机 → 固件字节流一段的上限，见 hostlink 的 hostInput；QEMU 给 UART 接收 FIFO 容量；bootCaps：b 帧回给替身的宿主能力位图）；port.runWarnings() 报告接了设备却没有固件串口打开的线路、固件最后一次启动后没进 setup()；port.boot 收集启动事实（结果的 boot：上电与固件重启各算一次启动，替身在 setup() 入口报到；不是上电的启动记进 boot.restarts，panic 记进 boot.panics，两者经 port.lifecycle 发成事件）；port.radio 收集固件的 Wi-Fi 凭据与连接结果（结果的 radio.wifi）；
 *           port.random 持有运行种子（seed，省略为固定默认值），按启动序号给替身派生每次启动的种子（结果的 random）。
 * [POS]: sim/esp 的端口工厂；port.softAp（./softap-peer）是固件软 AP 与虚拟手机之间的链路，能力 wifi-softap-peer 只在 esp-emu 上有 Wi-Fi 的芯片；esp-emu 与 QEMU 共用同一端口语义，差别只在 hw（时钟、启动、喂字节）。ESP 引脚经 GPIO 矩阵可任意映射，总线按固件声明的引脚对动态建立。
 *        外设一律经固件替身到达（port.via = 'hal-shim'：Arduino HAL 被接管，库代码照常运行），结果里设备的 via 由此而来。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { I2cBus, SpiBus, UartLink } from '../world/bus.mjs';
import { McuPort } from '../world/port.mjs';
import { watchI2cPins } from '../world/i2c-pins.mjs';
import { TextScreens } from '../world/text.mjs';
import { BleController } from './ble-controller.mjs';
import { createEspAdc } from './adc.mjs';
import { BootFacts } from './boot.mjs';
import { createHostlink } from './hostlink.mjs';
import { I2sHub } from './i2s-hub.mjs';
import { RadioFacts } from './radio.mjs';
import { RandomFacts } from './random.mjs';
import { SoftApPeer } from './softap-peer.mjs';

/* 引脚名：板卡 variant 声明的丝印名优先（XIAO ESP32-C3 的 D6 是 GPIO21），其余按 GPIO 号 */
const pinResolver = (aliases) => (name) => {
  if (aliases.has(name)) return `GPIO${aliases.get(name)}`;
  const m = /^(?:GPIO|IO|D)?(\d+)$/.exec(name);
  return m && Number(m[1]) <= 56 ? `GPIO${Number(m[1])}` : null;
};

/* 各芯片经这条路径实测接通的额外能力；Wi-Fi 只有 esp-emu 有模型，C5/C6/H2 的 BLE 走另一套传输层、尚未接通；timed-read 与 uart 走替身的逻辑层接管 */
const ESP32_LOGIC = ['timed-read', 'uart'];
const CHIP_CAPS = {
  esp32: ['i2s', 'ble', 'wifi', 'wifi-softap-peer', ...ESP32_LOGIC], esp32s3: ['i2s', 'ble', 'wifi', 'wifi-softap-peer', ...ESP32_LOGIC], esp32c3: ['i2s', 'ble', 'wifi', 'wifi-softap-peer', ...ESP32_LOGIC],
  esp32c5: ['i2s', 'wifi', 'wifi-softap-peer', ...ESP32_LOGIC], esp32c6: ['i2s', 'wifi', 'wifi-softap-peer', ...ESP32_LOGIC], esp32h2: ['i2s', ...ESP32_LOGIC], esp32p4: ['i2s', ...ESP32_LOGIC],
};
/* 墙钟引擎（QEMU）定时器有毫秒级延迟：线上的字节按绝对时刻排，迟到时在下一次触发里补上，波特率才对得上；落后太久（超过这个量）不补。
 * 两个方向都在字节的停止位结束时到达（替身的接收缓冲拿到就算收到），线空闲后的下一段从写出的时刻起算，不往过去补 */
const UART_MAX_LAG_US = 5000;

function hostUartLine(port) {
  const link = new UartLink((us, fn) => port.after(us, fn), port, { atStop: { maxLagUs: UART_MAX_LAG_US } });
  link.rx = [];
  link.feed = (byte) => { link.rx.push(byte); return true; };
  return link;
}

/* 设备接上了线路，固件却从没在这对引脚上打开过串口（UART0 被行协议占着，cam(&Serial) 就是这种）：设备一个字节也收不到，运行结束时如实写进 warnings */
function silentUartLines(lines) {
  return [...lines.entries()].filter(([, link]) => link.listeners.length && !link.opened).map(([pins]) => {
    const [tx, rx] = pins.split('|');
    return { driver: 'uart-silent', symbols: [], message: `the UART device on ${tx}/${rx} received nothing: no firmware UART opened those pins during this run; only Serial1/Serial2 reach devices, UART0 carries the simulation protocol` };
  });
}

/* 替身的 J 帧：gpio_install_isr_service 返回了错误（[IDF 错误码 u32, 调度器已启动 u8]）。之后 attachInterrupt 什么也没挂上，固件收不到这些脚的中断；
 * 调度器启动前装不上是双核芯片的真实行为（IDF 经 IPC 到目标核注册中断，IPC 要等调度器），实物同样如此，不是仿真缺口——结果如实写进 warnings，告诉宿主为什么计数一直是 0 */
const ESP_ERR_NAMES = { 0x101: 'ESP_ERR_NO_MEM', 0x102: 'ESP_ERR_INVALID_ARG', 0x103: 'ESP_ERR_INVALID_STATE', 0x105: 'ESP_ERR_NOT_FOUND' };
const espErrName = (code) => ESP_ERR_NAMES[code] ?? `0x${code.toString(16)}`;
function isrServiceWarnings(failures) {
  if (!failures.length) return [];
  const first = failures[0];
  const early = failures.some((f) => !f.schedulerStarted);
  return [{
    driver: 'gpio-isr', symbols: ['gpio_install_isr_service'],
    message: `the GPIO interrupt service failed to install ${failures.length} time(s), the first at ${first.at} ms (${espErrName(first.code)}): attachInterrupt() attached nothing and the firmware gets no pin interrupts from that call`
      + (early ? '; it was called before the FreeRTOS scheduler started (a C++ global constructor, e.g. a global Encoder object): on dual-core ESP32 chips IDF registers the interrupt '
        + 'through IPC to the target core, which only works once the scheduler runs, so real hardware fails the same way; attach interrupts in setup()' : ''),
  }];
}

function dynamicBus(make, buses = new Map()) {
  return (a, b) => {
    const key = `${a}|${b}`;
    if (!buses.has(key)) buses.set(key, make());
    return buses.get(key);
  };
}

/* b 帧宿主能力位图（与 esp32_shim.cpp iterb_lifecycle 约定）：
 * bit0 = esp-emu 直接将外部电平镜像到芯片输入寄存器，安全输入脚可直读硬件寄存器免 G 帧往返；
 * bit1 = 运行时快速 80 MHz 时钟档位（clockProfile === 'fast-80'，仅 esp-emu 的 esp32/esp32s3/esp32c3）。 */
export const CAP_DIRECT_GPIO_INPUT = 1;
export const CAP_FAST_CLOCK_80MHZ = 2;

/** 端口能力：所有 ESP 共有的 HAL 替身能力 + 本芯片实测接通的额外能力；端口与 simCapabilities 共用这一处。 */
export const espCaps = (chip) => ['gpio-out', 'gpio-in', 'pulses', 'adc', 'i2c', 'spi', ...(CHIP_CAPS[chip] ?? [])];

export function createEspPort({ engine, chip, aliases = new Map(), seed, hw, write, onConsole, window, bootCaps = 0 }) {
  const i2c = dynamicBus(() => new I2cBus());
  const spi = dynamicBus(() => new SpiBus());
  const adc = createEspAdc(chip);
  const port = new McuPort({ engine, via: 'hal-shim', caps: espCaps(chip), resolve: pinResolver(aliases), hw: { ...hw, adcPin: adc.accepts } });
  port.bootCaps = bootCaps & 0xff;
  port.adc = adc;
  port.i2cBus = i2c;
  /* 摄像头登记（ov2640 / ov5640 / ov3660 / gc2145 通过 io.answer('camera', 'sda', fn) 自动注册）：
   * esp-emu 联合仿真（S3/P4 硬件 SCCB + LCD_CAM DVP）与经典 ESP32 替身（esp_camera_*）共用同一套注册表，无需改动 world 层。 */
  port.cameras = [];
  const origAnswerRead = port.answerRead.bind(port);
  port.answerRead = (kind, pin, fn) => {
    origAnswerRead(kind, pin, fn);
    if (kind === 'camera') {
      const info = fn('describe');
      if (info && typeof info === 'object') port.cameras.push({ pin, info, call: fn });
    }
  };
  const watchedI2c = new Set();
  port.watchI2cPins = (sda, scl, bus) => {
    const key = `${sda}|${scl}`;
    if (watchedI2c.has(key)) return;
    watchedI2c.add(key);
    watchI2cPins(port, sda, scl, bus);
  };
  /* SPI 总线按 SCK 归属（固件的 MOSI 随每次传输给出），器件给的 mosi 不参与查找 */
  port.spiBus = (sck) => spi(sck);
  port.i2sHub = dynamicBus(() => new I2sHub());
  const uartLines = new Map();
  port.uartLink = dynamicBus(() => hostUartLine(port), uartLines);
  port.boot = new BootFacts({ nowUs: () => port.nowUs(), emit: (kind, data) => port.lifecycle(kind, data) });
  port.onBoot(() => port.boot.start());
  /* 硬件随机数的种子：替身在 setup() 入口来取，每次启动的种子由运行种子与这是第几次启动派生 */
  port.random = new RandomFacts({ seed, boots: () => port.boot.starts });
  const isrFailures = [];
  port.isrServiceFailed = (p) => isrFailures.push({ at: Math.round(port.nowUs() / 100) / 10, code: p.readUInt32LE(0), schedulerStarted: p[4] !== 0 });
  port.runWarnings = () => [...silentUartLines(uartLines), ...port.boot.warnings(), ...adc.warnings(), ...isrServiceWarnings(isrFailures)];
  /* 蓝牙控制器在芯片里：扫描窗口按端口的仿真时钟判断；每次冷启动控制器回到上电状态（连接、扫描、掩码清空，挂着的对端收到断链） */
  port.ble = new BleController({ nowUs: () => port.nowUs() });
  port.onBoot(() => port.ble.restart());
  port.text = new TextScreens({ nowUs: () => port.nowUs() });
  /* 固件软 AP 与虚拟手机（wifi-client）之间的链路：软 AP 的事实来自 V 帧，数据帧来自替身的 n / m 帧；冷启动时作废（固件重启与断电由 hostlink.reset 作废） */
  port.softAp = new SoftApPeer({ nowUs: () => port.nowUs() });
  port.onBoot(() => port.softAp.reset());
  port.radio = new RadioFacts({ nowUs: () => port.nowUs(), onSoftAp: (e) => port.softAp.radio(e) });
  const hostlink = createHostlink({ port, write, onConsole, window });
  return { port, hostlink };
}
