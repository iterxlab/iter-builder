// 批次 C（GPIO 输入、UART、射频、网络、I2S 输入）失败项的根因第一判断（人工复核）。
const hcsr04 = 'NewPing 1.9.7 在 ESP32 上不调用 pulseIn()：ping() 用 digitalRead(_echoPin) 忙等回波（NewPing.cpp 58–65、160–165 行）；ESP 族上 hcsr04 没有位级引脚时序，只有 pulseIn()/pulseInLong() 接管入口，链接审计判 DEVICE_TAKEOVER_MISSING，设备没实例化，读数 0。引擎边界（README 已声明），不是草图问题；修复方向是 ESP 替身给 hcsr04 提供随仿真时钟变化的 ECHO 电平（digitalRead 轮询也能看到），不是让用户换 pulseIn。';
const tcs = 'tcs3200 需要精确边沿（needs edges），esp-emu 替身没有这项能力，DEVICE_CAPABILITY_MISSING，设备没实例化（README 已标 ESP “no”）。核心 pulseIn 在 ESP 上本来是被接管的入口，修复方向是让 tcs3200 也走 pulseIn 接管（按当前选择线算出半周期应答），或给 esp-emu 引脚边沿能力。';
const mfrc522 = 'MFRC522 库 ReadAndWrite 示例的核心一步 PCD_Authenticate 写 CommandReg = 0x0E（MFAuthent），模型对 MFAuthent 不建模：发 unmodeled {command: 14}、命令不完成，库等 IRq 超时返回 STATUS_TIMEOUT(3)。UID / SAK / 版本 / 换卡都对。缺口在模型：MIFARE Classic Crypto1 认证与随后的块读写（MIFARE_Read/Write）未实现，DumpInfo、ReadAndWrite 这类最常见示例都会卡在这里。';
const pn532 = 'Adafruit PN532 readMifare 示例的 mifareclassic_AuthenticateBlock 发 InDataExchange（命令 0x40）带 MIFARE 认证 0x60；模型不建模 0x40：发 unmodeled {command: 64}、命令不应答，库读不到 ACK/应答返回 0。固件版本、SAMConfig、InListPassiveTarget（UID 4/7 字节）都对。缺口在模型：InDataExchange（MIFARE Classic 认证/读写、Ultralight 读页）未实现。';
const mhz19 = 'WifWaf MH-Z19 1.5.4 的 begin() 校验与缺省 getCO2()（BasicUsage 示例就这么写）都发 0x85“无限量程读数”，begin() 还发 0xA2 取上一次应答；模型严格按炜盛手册只认 0x86/0x87/0x88/0x79/0x99，未列命令一律不应答，库超时（errorCode 2）返回 0。手册内的 0x86（getCO2(false)）、0x79、0x99 都对（读数 800→1200、abc 关、量程 2000）。缺口在模型：实片对 0x85/0xA0/0xA2/0x9B 等驱动库常用的未公开命令有应答，模型没建，而且这些命令只记进 state.ignored，不计 unmodeled、不发 unmodeled 事件，宿主从 unmodeled 计数看不出库用了没建模的命令。';
export default {
  'mhz19|uno': mhz19,
  'mhz19|c3': mhz19,
  'mhz19|s3': mhz19,
  'hcsr04|c3': hcsr04,
  'hcsr04|s3': hcsr04,
  'tcs3200|c3': tcs,
  'tcs3200|s3': tcs,
  'tcs3200|uno': 'avr8js 上 pulseIn(OUT, LOW) 读到的低电平宽比手册换算值短：注入 red10/green20/red40/green5 → 期望 754.8/377.5/188.8/1508.7 µs，读到 749/372/189/1497（短 0.8–1.6%，短的绝对量 0–12 µs，不是常数偏移）。模型 state.hz 与手册公式一致（331.4 Hz），所以偏差在“模型边沿时刻 → avr8js 引脚 → 核心 countPulseASM 计数”这一段，第一判断是 avr8js 对外部边沿的生效时刻（按引擎步长落定、相对固件计数循环有延迟/提前）或 countPulseASM 在 avr8js 里的周期计数与实片不同；需要用已知方波单独标定 pulseIn 才能分清。容差按 pulseIn 量化 3 µs 不放宽。',
  'rotary-encoder|s3': 'S3 上 Encoder 1.4.4 的 attachInterrupt 失败：串口有两条 “E (35) gpio: esp_ipc_call_blocking failed (0x103)”——arduino-esp32 在双核 S3 上通过 esp_ipc_call_blocking 到另一个核安装 GPIO ISR 服务，esp-emu 的 S3 返回 ESP_ERR_INVALID_STATE，中断没装上，计数一直是 0。模型 state 正确（position 1、quadrature 4，A/B 边沿已驱动），C3（单核，不走 IPC）同一草图通过。更正（原判断“缺口在 esp-emu S3 的 IPC”有误，agent/s3-fixes c8677c2 查清）：Encoder 库在全局对象的构造函数里调 attachInterrupt，此时 FreeRTOS 调度器还没启动；双核芯片上 IDF 经 esp_ipc_call_blocking 到目标核注册 GPIO 中断，IPC 要等调度器运行，'
    + '所以实物 S3 同样装不上（arduino-esp32 #7343），不是模拟器缺口，也不影响在 setup() 里 attachInterrupt 的库。现在结果带 gpio-isr 警告说明这一点。',
  'mfrc522|uno': mfrc522,
  'mfrc522|c3': mfrc522,
  'mfrc522|s3': mfrc522,
  'pn532|uno': pn532,
  'pn532|c3': pn532,
  'pn532|s3': pn532,
};
