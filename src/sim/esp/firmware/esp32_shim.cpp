/**
 * [INPUT]: 依赖 Arduino-ESP32 核心的公开 HAL 接口形状（esp32-hal-*.h）、ESP-IDF 的 uart 驱动、driver/rmt_tx.h 与 driver/rmt_encoder.h 的公开接口（Apache-2.0）、Adafruit DHT sensor library 与 OneWire 库（Paul Stoffregen）的公开方法（MIT）、Maxim AN187 的 1-Wire 搜索算法、
 *          Adafruit GFX Library 与 Adafruit SSD1306 的公开头文件（BSD）、U8g2 的 C 接口 clib/u8g2.h（BSD-2-Clause）、TFT_eSPI 的公开头文件 TFT_eSPI.h（FreeBSD/MIT 混合许可）、
 *          Itanium C++ ABI 的构造函数修饰名（C1）、hal/uart_ll.h 的 UART0 发送 / 接收 FIFO 与 FIFO 满中断、esp_intr_alloc.h 的中断向量分配、RISC-V WFI（riscv/rv_utils.h）、ESP-IDF esp_wifi.h / esp_event.h / esp_netif_types.h 的公开类型与事件编号（Apache-2.0）、
 *          ESP-IDF esp_random.h 的 esp_random / esp_fill_random 函数形状（Apache-2.0）、SplitMix64 的公开说明（Sebastiano Vigna，公有领域 / CC0，https://prng.di.unimi.it/splitmix64.c）。
 * [OUTPUT]: 仅在 SDK 提供旧版 MCPWM 时接管其调用。对外提供一组 __wrap_* 符号，在 setup() 入口报到（Z 帧，启动事实），由 --wrap 链接参数接管 GPIO（按 GPIO_IS_VALID_GPIO / GPIO_IS_VALID_OUTPUT_GPIO 守卫输出与上下拉，切回输入释放 LEDC 通道；主机在 b 帧声明 CAP_DIRECT_GPIO_INPUT 时对同步完成且非输出/保持/外设占用的数字输入脚直读 __real_gpio_get_level，任一改脚帧与 txMux 线性化标脏）/CPU 频率（主机在 b 帧声明 CAP_FAST_CLOCK_80MHZ 时拦截启动期 app_main 的默认 setCpuFrequencyMhz 切至 80 MHz，setup/loop 内用户显式调用原样穿透）/LEDC（按芯片 SOC_LEDC_* 通道数、定时器数、最大位宽与通道冲突规则管理，analogWriteFrequency/Resolution 按引脚独立）/RMT（Arduino 与 IDF 两层）/ADC（非经典 ESP32 补齐 __wrap_analogSetWidth）/I2C/SPI/I2S/UART1-2 的调用、pulseIn、DHT 读取、OneWire 库的 1-Wire 时隙（o 帧）与 BLE 的 VHCI 层；
 *           新版 I2S 只在这里提供实现（iterb_i2s_*），IDF 入口的 __wrap_ 在按需链接单元 esp32_shim_i2s.cpp；
 *           并在 Adafruit_GFX::write、SSD1306 begin/display/clearDisplay、U8g2 DrawGlyph/DrawStr/DrawUTF8/刷新入口执行后上报屏上文字（[ ] C Y K X 帧，接管代码在与 RP2040 共用的 ../../firmware/iterb_text_hooks.h，帧经本文件的 Frame 送出）；
 *           TFT_eSPI 经构造函数接管：对象换成同布局子类，三个画字虚函数（drawChar ×2、drawGlyph）执行后上报（E 帧），fillScreen 清屏（K 帧）；
 *           上报射频事实（V 帧）：esp_wifi_set_config 收到的凭据，默认事件循环建好后挂上的 WIFI_EVENT / IP_EVENT 观察者（调用本身原样穿透）；
 *           硬件随机数（esp_random、esp_fill_random，以及 Wi-Fi MAC 库直接读随机数寄存器的 hal_random）换成只由种子决定的 SplitMix64 序列：上电用固定常量，setup() 入口向主机取本次启动的种子（r 帧）；
 *           生命周期：深度睡眠的入口（esp_deep_sleep_start 等）与唤醒源配置、RTC 段上传（y 帧）与睡眠请求（z 帧）、每次启动在 IDF CORE 阶段问是不是深睡唤醒并解析可选能力位（b 帧：[0, caps?] 或 [1, cause, ext1, gpio, caps?]）及按块取回 RTC 段（j 帧），
 *           唤醒原因 / 复位原因入口按主机事实返回（浅睡返回之后唤醒原因转给 IDF）；浅睡入口 esp_light_sleep_start（l 帧请求、主机回 0 才真的浅睡，返回后 e 帧）与浅睡专用唤醒源配置；引脚保持（k 帧）；Arduino 核心 panic 钩子上报 panic（! 帧，PC 取异常帧）；GPIO 中断服务装不上时上报（J 帧）；Z 帧带本次启动的 esp_reset_reason()；
 *           UART0 中断源的分配（esp_intr_alloc / esp_intr_free 的 __wrap_）：驱动的向量换成替身的分发函数，驱动的处理函数由它转调；
 * [POS]: sim/esp/firmware 的 ESP32 族替身；只在 iterb sim --circuit 的仿真变体里链接，设备构建不受影响。独立翻译单元，用户宏与类型进不来。等回复从不阻塞任务（直接读接收 FIFO），调度器未运行时（全局构造函数里）同样成立；阻塞会让 FreeRTOS 死循环、固件到不了 setup()。
 *        模拟器没有的外设由这里完全接管（不引用原驱动），事实经 UART0 上的行协议交给主机（直接写 UART0 FIFO，不随用户选的控制台走），设备模型只在主机一侧。
 *        需要回复的调用（Call）期间关掉 UART0 驱动的接收中断（驱动由 sketch 的 Serial.begin() 安装，替身不装）、直接从接收 FIFO 取回复；FIFO 空着时 RISC-V 芯片停在 WFI，
 *        由 FIFO 满中断（阈值 1）在回复到达时唤醒，模拟器把等待快进过去；Xtensa、多核芯片装了 UART0 驱动、在中断里、关着中断或调度器启动前原地查（理由见 readRxByte 上方）。一次往返只占到主机的下一个网格点；
 *        主机分段的长回复（QEMU：输入在 FIFO 满时会丢字节）段尾有暂停符 '+'，读到就回一个 + 帧，主机再写下一段；
 *        I2C 事务按 Wire 设的总线时钟占用线上时长（SCL 周期数 / 频率），读写状态与读回数据仍来自主机；占线期间能让出 CPU 就睡（一次性 esp_timer 唤醒，到点前醒来再原地等到点），不能让出时全程原地等。
 *        SPI：事务内连续相同的字合并成一个 F 帧（宽度 + 次数 + 字），其他协议操作、事务边界与读时间/延时调用前先冲出，线序不变；S 帧带引脚与 SPI 模式（spiAttachSCK/MISO/MOSI、spiSetDataMode、多硬件 SPI 总线切换时上报，同总线同模式不重复报）。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
#include <Arduino.h>
#include <driver/gpio.h>
#include <driver/uart.h>
#include <esp_adc/adc_oneshot.h>
#if CONFIG_IDF_TARGET_ESP32
#include <esp_private/adc_share_hw_ctrl.h>
#endif
#include <hal/uart_ll.h>
#include <hal/uart_hal.h>
#include <esp_intr_alloc.h>
#include <esp_cpu.h>
#include <soc/interrupts.h>
#if !__XTENSA__
#include <riscv/rv_utils.h>
#endif
#include <esp_timer.h>
#include <freertos/FreeRTOS.h>
#include <freertos/semphr.h>
#include <freertos/task.h>
#include <driver/i2s_std.h>
#include <driver/rmt_encoder.h>
#include <driver/rmt_tx.h>
#include <soc/soc_caps.h>
#include <esp_idf_version.h>
#include <esp_sleep.h>
#if ESP_IDF_VERSION_MAJOR < 6 || (SOC_UART_HP_NUM > 2 && !SOC_PM_RTC_NOT_SUPPORT_UART2_WAKEUP)
#define ITERB_SIM_UART2_WAKE 1
#endif
#include <esp_system.h>
#include <esp_private/startup_internal.h>
#include <esp_private/panic_internal.h>
#if SOC_RTCIO_PIN_COUNT > 0
#include <driver/rtc_io.h>
#endif
#if SOC_MCPWM_SUPPORTED && __has_include(<driver/mcpwm.h>)
#define ITERB_SIM_LEGACY_MCPWM 1
/* 旧版 MCPWM 只取类型（mcpwm_config_t、占空模式枚举）；接管见下方 MCPWM 段，原驱动不会被调用 */
#define MCPWM_SUPPRESS_DEPRECATE_WARN 1
#include <driver/mcpwm.h>
#endif
#if __has_include(<esp_bt.h>)
#include <esp_bt.h>
#define ITERB_SIM_HAS_BT 1
#endif
/* 图形库的文字入口（Adafruit GFX、SSD1306、U8g2）在家族无关的 ../../firmware/iterb_text_hooks.h 里检测；TFT_eSPI 的接管留在本替身 */
#if __has_include(<TFT_eSPI.h>)
#include <new>
#include <TFT_eSPI.h>
#define ITERB_SIM_TFT_ESPI 1
#endif
/* 只有这三款的协议栈走 VHCI；C5/C6/H2 的 NimBLE 直连控制器内存池，这里不接管，蓝牙初始化走原路径 */
#if defined(ITERB_SIM_HAS_BT) && (CONFIG_IDF_TARGET_ESP32 || CONFIG_IDF_TARGET_ESP32S3 || CONFIG_IDF_TARGET_ESP32C3)
#define ITERB_SIM_VHCI 1
#endif

// The simulator protocol belongs to UART0, never the selected or mirrored console.
static void protocolTx(uint8_t c) {
  auto *uart = UART_LL_GET_HW(UART_NUM_0);
  while (uart_ll_get_txfifo_len(uart) == 0) {}
  uart_ll_write_txfifo(uart, &c, 1);
}

/* ------------------------------------------------------------------ *
 *  行协议：0x1E + 操作码 + 十六进制载荷 + '\n'；回复：0x1E + 十六进制 + '\n'
 *  十六进制让帧穿过任何只认文本的串口通道；主机把帧从串口流里摘掉，其余才是用户串口输出
 * ------------------------------------------------------------------ */
static const uint8_t FRAME_MARK = 0x1e;
static const size_t CHUNK_BYTES = 200;
static const size_t CARRY_BYTES = 256;
static const size_t SIM_UARTS = 3;
static const size_t SIM_UART_RX = 512;
static const char HEX_DIGITS[] = "0123456789abcdef";

static portMUX_TYPE txMux = portMUX_INITIALIZER_UNLOCKED;
static SemaphoreHandle_t callLock = nullptr;

/* 主机在 b 帧回复尾部给出的可选能力位（旧主机不发此字节，默认全 0）：
 * - bit 0（CAP_DIRECT_GPIO_INPUT）：esp-emu 主机已通过 gpio_set_input 同步外部电平，输入脚在无未同步改脚帧时可直读 __real_gpio_get_level；
 * - bit 1（CAP_FAST_CLOCK_80MHZ）：运行期将 Arduino 启动默认的 CPU 频率重定向至 80 MHz（APB 保持 80 MHz，定时器/FreeRTOS/Wi-Fi 准确，用户 setup/loop 显式调用穿透）。 */
static constexpr uint8_t CAP_DIRECT_GPIO_INPUT = 1u << 0;
static constexpr uint8_t CAP_FAST_CLOCK_80MHZ = 1u << 1;
static bool directGpioInput = false;
static bool fastClock80Mhz = false;
static bool bootFastClockApplied = false;
static bool setupEntered = false;

/* 引脚直读守卫状态：
 * - outPinMask / periphPinMask / holdPinMask 拆成两个 32 位字，32 位双核芯片单条原子加载不撕裂；
 * - pinSyncGen / hostPinSyncPending 与 UART0 发送 FIFO 写入在 txMux 临界区内线性化：
 *   任何可能影响主机引脚/设备的帧在释放 txMux 之前递增 pinSyncGen 并以 SEQ_CST 置 hostPinSyncPending = true；
 *   gpio_get_level 慢路径在同一 txMux 临界区内写出 G 帧并快照 seenGen = pinSyncGen，收到回复后再在 txMux 内仅当 pinSyncGen == seenGen 时清零，
 *   确保另一核在 G 帧在途期间发出的 P/L/k/W/R/B/s/F/u 永远不会被后续快路径跳过。 */
static uint32_t outPinMask[2] = {0, 0};
static uint32_t periphPinMask[2] = {0, 0};
static uint32_t holdPinMask[2] = {0, 0};
static uint32_t pinSyncGen = 0;
static volatile bool hostPinSyncPending = true;

static inline void pinMaskSet(uint32_t mask[2], uint32_t pin) {
  if (pin < 64) __atomic_store_n(&mask[pin >> 5], mask[pin >> 5] | (1u << (pin & 31)), __ATOMIC_RELEASE);
}
static inline void pinMaskClear(uint32_t mask[2], uint32_t pin) {
  if (pin < 64) __atomic_store_n(&mask[pin >> 5], mask[pin >> 5] & ~(1u << (pin & 31)), __ATOMIC_RELEASE);
}
static inline void markPinSyncDirtyLocked() {
  pinSyncGen++;
  __atomic_store_n(&hostPinSyncPending, true, __ATOMIC_SEQ_CST);
}
static inline bool isPinMutatingOp(char op) {
  return op == 'P' || op == 'L' || op == 'k' || op == 'W' || op == 'R' || op == 'B' || op == 's' || op == 'F' || op == 'u';
}

static inline void txByte(uint8_t b) {
  protocolTx(HEX_DIGITS[b >> 4]);
  protocolTx(HEX_DIGITS[b & 15]);
}

// Only consecutive identical words within a transaction are compressed.
// Every other protocol operation and transaction/time boundary flushes their exact wire order.
static void *spiBatchBus = nullptr;
static uint8_t spiBatchWord[4];
static size_t spiBatchWidth = 0;
static uint16_t spiBatchCount = 0;
static __attribute__((noinline)) void flushSpiWritesSlow();
/* 每个协议帧、每次读时间 / 延时都先冲一次，绝大多数时候什么都没攒：强制内联快速判零（unlikely 跳慢路径），
 * 让零 SPI 紧循环里的 millis() / micros() / delay() 零函数调用开支，直接尾调 __real_*；
 * 调用者已持 txMux（Frame、SPI 事务边界）时这一眼就是锁内的读，结果与加锁相同；没持锁时读到 0 等价于排在并发写之前，线序不变。 */
static inline __attribute__((always_inline)) void flushSpiWrites() {
  if (__builtin_expect(__atomic_load_n(&spiBatchCount, __ATOMIC_RELAXED) != 0, 0)) {
    flushSpiWritesSlow();
  }
}
class ProtocolGuard {
  bool isr;
public:
  ProtocolGuard() : isr(xPortInIsrContext()) {
    /* 两个宏在 RISC-V（C3/C5/C6/H2/P4）上展开成语句块，不加花括号时 else 失配，编译失败 */
    if (isr) { portENTER_CRITICAL_ISR(&txMux); } else { portENTER_CRITICAL(&txMux); }
  }
  ~ProtocolGuard() {
    if (isr) { portEXIT_CRITICAL_ISR(&txMux); } else { portEXIT_CRITICAL(&txMux); }
  }
};
/* UART0 的发送 FIFO 只有一把锁：协议帧持 txMux 整帧写入，别的写者也必须持它，否则另一个核上的字节会落进帧中间（帧残缺，主机收不到这次请求，固件等满 5 s 超时；
 * 经典 ESP32 上 BLE 用例约六次挂一次就是 VHCI 的 H 帧这样丢的——2026-11-29 实测 esp_uart0_share：核 1 的 Serial.println 与核 0 的读引脚并发，串口里出现 "…xyz04\n0123…"，
 * 即 G 帧的尾巴落在用户行里）。用户字节的写者：
 * - IDF UART 驱动（uart_write_bytes、uart_tx_chars、驱动的发送中断，Arduino 的 Serial 经它写）：都经 uart_hal_write_txfifo（hal 的 uart_hal_iram.c，驱动 uart.c 跨目标文件调用，--wrap 换得到）；
 * - ROM 的 putc1（ets_printf、Arduino 的 log_x 经 uart_install_putc 装的 uart0_write_char、esp_rom_printf）：经 ets_install_putc1 装进来的函数。
 * 两条都在这里持 txMux 写；调用者已在中断里时 ProtocolGuard 用 ISR 版本。同一个核重入同一把自旋锁在 IDF 里是允许的（帧内不会调到它们，这里只是不怕）。
 * 驱动写 FIFO 时持着驱动自己的自旋锁再来拿 txMux：锁的次序总是 驱动 → txMux，持 txMux 的代码（帧、下面两个写者）从不去拿驱动的锁，不会死锁 */
extern "C" void __real_uart_hal_write_txfifo(uart_hal_context_t *hal, const uint8_t *buf, uint32_t data_size, uint32_t *write_size);
extern "C" void IRAM_ATTR __wrap_uart_hal_write_txfifo(uart_hal_context_t *hal, const uint8_t *buf, uint32_t data_size, uint32_t *write_size) {
  if (hal->dev != UART_LL_GET_HW(UART_NUM_0)) { __real_uart_hal_write_txfifo(hal, buf, data_size, write_size); return; }
  ProtocolGuard guard;
  __real_uart_hal_write_txfifo(hal, buf, data_size, write_size);
}
static void (*romPutc1)(char) = nullptr;
static void IRAM_ATTR lockedPutc1(char c) {
  ProtocolGuard guard;
  if (romPutc1) romPutc1(c);
}
extern "C" void __real_ets_install_putc1(void (*p)(char));
extern "C" void __wrap_ets_install_putc1(void (*p)(char)) {
  romPutc1 = p;
  __real_ets_install_putc1(p ? lockedPutc1 : nullptr);
}

class Frame {
  ProtocolGuard guard;
  bool dirty;
public:
  explicit Frame(char op) : dirty(isPinMutatingOp(op)) {
    if (op != 'F') flushSpiWrites();
    protocolTx(FRAME_MARK);
    protocolTx(op);
  }
  ~Frame() {
    protocolTx('\n');
    if (dirty) markPinSyncDirtyLocked();
  }
  Frame &u8(uint8_t v) { txByte(v); return *this; }
  Frame &u16(uint16_t v) { txByte(v); txByte(v >> 8); return *this; }
  Frame &u32(uint32_t v) { u16(v); u16(v >> 16); return *this; }
  Frame &bytes(const void *data, size_t n) {
    const uint8_t *p = static_cast<const uint8_t *>(data);
    for (size_t i = 0; i < n; i++) txByte(p[i]);
    return *this;
  }
};

static __attribute__((noinline)) void flushSpiWritesSlow() {
  ProtocolGuard guard;
  if (!spiBatchCount) return;
  uint16_t count = spiBatchCount;
  spiBatchCount = 0;
  Frame('F').u8(spiBatchWidth).u16(count).bytes(spiBatchWord, spiBatchWidth);
}

static int hexValue(uint8_t c) {
  if (c >= '0' && c <= '9') return c - '0';
  if (c >= 'a' && c <= 'f') return c - 'a' + 10;
  return -1;
}

/* 主机调用的互斥量，第一次调用时建。等回复只读 UART0 的接收 FIFO（见下，唤醒用的中断向量没装驱动时替身自己分配），用不着 UART0 驱动，所以不替 sketch 安装它：
 * 替身在 Serial.begin() 之前装了驱动的话，Arduino 核心发现驱动已在而参数不同，只能卸掉重装。这一装一卸一装占固件时间（setup() 的起点晚 0.1 ms 以上），
 * 而且 UART0 驱动被重装过之后，esp-emu 里崩溃时的 panic 文字会成两份逐段交错（PPanianic hac handlndler …；sketch 自己 Serial.end() 再 begin() 也是这样），崩溃日志读不出来 */
static void ensureCallLock() {
  if (!callLock) callLock = xSemaphoreCreateRecursiveMutex();
}

/* 回复直接从 UART0 接收 FIFO 读取（主机在固件发完请求之后的下一个网格点写入），不经驱动的接收中断，也从不阻塞任务：
 * 驱动要等 FIFO 满阈值或接收超时（若干字符时间）才搬运字节、再唤醒等待的任务，这段等待会原样计入固件时间（实测每次往返 0.25~1 ms，与传输字节数无关）；
 * 阻塞读还要求调度器在运行：C++ 全局构造函数（例如 RotaryEncoder 构造时 digitalRead）在调度器启动前执行，那时阻塞会把还没运行的任务挂进延时链表，
 * FreeRTOS 在 vListInsert 里原地死循环（list.c 注释列出的“调度器启动前使用队列”），固件永远到不了 setup()。等待期间 Call 关掉驱动的接收中断，FIFO 只有这里在读；超时按字节 5 s（esp_timer 计时）。
 *
 * FIFO 空着时能停就停在等中断（RISC-V WFI），模拟器的 run_until 把这段等待直接快进到下一个中断，不必逐条执行“读计时器、查 FIFO”的忙等循环
 * （以前接电路的固件醒着的时间九成在这里）：回复字节进 FIFO 时由 UART0 的 FIFO 满中断（阈值 1 字节，替身的“唤醒”，只在停下等的那一段开着）唤醒。
 * 打开唤醒、查 FIFO、WFI、醒来后关掉唤醒全程关着全局中断：WFI 在全局中断关着时遇到挂起且已使能的中断照样返回（RISC-V 特权架构规范），
 * 唤醒在重新打开全局中断之前就关掉，回复的中断不进处理函数；回复恰在查 FIFO 与 WFI 之间到达时，挂起的中断让 WFI 立刻返回，不会错过唤醒。
 * 别的中断（tick、esp_timer……）唤醒时循环重查 FIFO 与超时再接着等。
 *
 * 唤醒用的中断：UART0 的中断源在每个核上至多接一个非共享向量（IDF intr_alloc 的 find_desc_for_source），sketch 的 Serial.begin() 装驱动时驱动自己分配它。
 * 所以替身接管 esp_intr_alloc / esp_intr_alloc_intrstatus / esp_intr_free 里 UART0 这一个中断源：驱动的向量换成替身的分发函数 uart0Isr、驱动的处理函数由它转调，
 * 没装驱动的核由替身在第一次停下等时自己分配。中断矩阵同一时刻只把 UART0 接到一个核：平时是驱动的核，等待时是等待的那个核（双核芯片上临时改接，Call 退出时接回）。
 *
 * 能停下等的条件（canSleepForReply）：在 Call 里（驱动的接收中断此时已关，FIFO 归替身）、不在中断里、没关中断（xPortCanYield：临界区或 noInterrupts() 里中断进不来，停下就醒不了）、
 * 调度器已启动——超时靠本核的 FreeRTOS tick 保证醒得来：调度器启动后每个核每个 tick 都有中断（调度器被挂起时 tick 中断照常），离超时不到一个 tick 时改回原地查，
 * 失败时刻与原地等相同；调度器启动前（全局构造函数、IDF CORE 阶段）没有 tick，主机不回复时没有中断会来，所以那时照旧原地查。
 * 另外，停下等不能让一次主机调用在固件里变长（回复到达到返回调用者的周期数，替身以前的忙等每读一个字节读一次计时器，现在只在 FIFO 空着时读）：
 * - Xtensa（S3、经典 ESP32）不停：WAITI 只被它会接受的中断唤醒，醒来就进了中断处理——IDF 1 级中断的入口与出口约 270 周期（S3 实测），
 *   比原地查出回复的全部开销还多（S3 装了驱动时实测：原地查 838 周期，停下等的实现 1317 周期）。醒来即进入中断处理是 WAITI 的语义，替身绕不开。
 * - 多核芯片装了 UART0 驱动时不停：FIFO 满中断的使能与阈值是读改写的寄存器，别的核上的驱动（发送时开关 TX 中断）随时在改，开关唤醒只能经驱动的自旋锁，
 *   回复到达后要关唤醒、还原阈值两次加锁，同样比原地查长。单核芯片上驱动的改动都在关着本核中断的临界区里，替身关着中断直接写就与它互斥；没装驱动时没有别人改它们。 */
static const int64_t REPLY_TIMEOUT_US = 5000000;
/* 原地查时每查这么多次 FIFO 才读一次计时器（只为判超时）：esp_timer_get_time 在 S3 上是系统计时器的触发-等待-读两半再换算微秒（软件 64 位除法），
 * 一次约是查一次 FIFO 的十几倍，S3 忙型固件原地查的周期里约八成花在它上面（模拟器按周期执行，这部分不省周期，只省模拟器的执行开销：S3 贪吃蛇墙钟约少一成）。
 * 回复到达后照样在下一次查 FIFO 时读到（不晚于以前）；超时最多晚 64 次查询（S3 约 1 µs），5 s 的超时不受影响。停下等（RISC-V）每次醒来照旧读计时器 */
static const uint32_t REPLY_POLLS_PER_CLOCK = 64;
static const int64_t TICK_US = 1000000 / configTICK_RATE_HZ;
/* FIFO 满中断：接收 FIFO 里的字节数达到阈值时置位。阈值 1 = 一个字节就唤醒（IDF uart_set_rx_full_threshold 只收 > 0 的阈值，Arduino 用 1 表示“每个字节”）；
 * 主机一次写入整行回复（标记 + 十六进制 + 行尾，至少 3 字节），所以按“多于阈值”还是“不少于阈值”计数都在第一批字节到达时唤醒 */
static const uint32_t REPLY_WAKE = UART_INTR_RXFIFO_FULL;
static const uint16_t REPLY_WAKE_BYTES = 1;
#if __XTENSA__
static constexpr bool REPLY_CAN_SLEEP = false;
#else
static constexpr bool REPLY_CAN_SLEEP = true;
#endif
static uint32_t callDepth = 0, callRxIntr = 0;

/* UART0 中断源在每个核上的向量（处理函数都是 uart0Isr）与它在中断矩阵上开没开；驱动的处理函数、参数与它所在的核；中断矩阵此刻把 UART0 接到哪个核（-1：哪个都不接） */
static intr_handle_t uart0Vector[portNUM_PROCESSORS];
static bool uart0VectorOn[portNUM_PROCESSORS];
static intr_handler_t uart0DriverIsr = nullptr;
static void *uart0DriverArg = nullptr;
static int uart0DriverCore = -1;
static int uart0Receiver = -1;
/* replyArmed：这次 Call 把 FIFO 满阈值改成了 1（replyThr 是原来的，退出时恢复）；replyWakeOn：唤醒此刻开着 */
static bool replyArmed = false;
static volatile bool replyWakeOn = false;
static uint32_t replyThr = 0;

/* 唤醒的开关（只在 canSleepForReply 成立时用：单核芯片，或没装驱动）。中断使能是读改写的寄存器，关着本核中断改：单核上驱动的改动都在关着中断的临界区里，与它互斥。
 * 先记“唤醒开着”再开、先关再记“关了”：Call 里第一次打开唤醒时全局中断开着，回复若已在 FIFO 里，中断立刻进来，uart0Isr 必须认得出这是唤醒并关掉它，
 * 否则它既不关唤醒也不转调驱动，电平一直在，处理函数反复进入（esp-emu C3 实测：固件停在这里） */
#if !__XTENSA__
static void replyWakeEnable(uart_dev_t *uart) {
  replyWakeOn = true;
  const uint32_t irq = RV_CLEAR_CSR(mstatus, MSTATUS_MIE) & MSTATUS_MIE;
  uart_ll_clr_intsts_mask(uart, REPLY_WAKE);
  uart_ll_ena_intr_mask(uart, REPLY_WAKE);
  if (irq) RV_SET_CSR(mstatus, MSTATUS_MIE);
}
static void IRAM_ATTR replyWakeDisable(uart_dev_t *uart) {
  const uint32_t irq = RV_CLEAR_CSR(mstatus, MSTATUS_MIE) & MSTATUS_MIE;
  uart_ll_disable_intr_mask(uart, REPLY_WAKE);
  if (irq) RV_SET_CSR(mstatus, MSTATUS_MIE);
  replyWakeOn = false;
}
#endif

/* 唤醒开着而回复到了（只有回复恰在 Call 第一次打开唤醒、还没关全局中断时到达才走到这里）：关掉唤醒，FIFO 留给等待者读，
 * 不转调驱动——它会把回复当成用户字节读进环形缓冲。其余时候 UART0 的中断照常交给驱动 */
static void IRAM_ATTR uart0Isr(void *) {
#if !__XTENSA__
  auto *uart = UART_LL_GET_HW(UART_NUM_0);
  if (replyWakeOn && (uart_ll_get_intsts_mask(uart) & REPLY_WAKE)) { replyWakeDisable(uart); return; }
#endif
  if (uart0DriverIsr) uart0DriverIsr(uart0DriverArg);
}

extern "C" esp_err_t __real_esp_intr_alloc(int source, int flags, intr_handler_t handler, void *arg, intr_handle_t *ret);
extern "C" esp_err_t __real_esp_intr_alloc_intrstatus(int source, int flags, uint32_t reg, uint32_t mask, intr_handler_t handler, void *arg, intr_handle_t *ret);
extern "C" esp_err_t __real_esp_intr_free(intr_handle_t handle);
/* 中断矩阵把 UART0 只接到 core 的向量上（core 为 -1：全部摘掉）：两个核同时收，驱动的处理函数会在两个核上同时跑。
 * esp_intr_enable / disable 改的是中断矩阵的路由，可以改别的核的向量，也可以在关着中断时调用 */
static void uart0RouteTo(int core) {
  for (int c = 0; c < portNUM_PROCESSORS; c++) {
    const bool on = c == core;
    if (!uart0Vector[c] || uart0VectorOn[c] == on) continue;
    if (on) esp_intr_enable(uart0Vector[c]); else esp_intr_disable(uart0Vector[c]);
    uart0VectorOn[c] = on;
  }
  uart0Receiver = core >= 0 && uart0Vector[core] ? core : -1;
}

/* UART0 中断源的分配（uart_driver_install 经 esp_intr_alloc_intrstatus、uart_driver_delete 经 esp_intr_free 调用；esp_intr_alloc 也接，同一条路径）：
 * 驱动的向量换成 uart0Isr，驱动的处理函数由它转调；本核上替身自己的向量先让出（同一核同一中断源只能有一个非共享向量），
 * 别的核上替身的向量从中断矩阵上摘掉（平时只有驱动的核收 UART0 的中断）。其余中断源原样穿透；替身从不停下等的架构（Xtensa）上 UART0 也原样穿透。
 * 持 callLock：与等待中的路由切换、Call 退出的还原互斥 */
static esp_err_t uart0DriverAlloc(int flags, uint32_t reg, uint32_t mask, intr_handler_t handler, void *arg, intr_handle_t *ret) {
  ensureCallLock(); xSemaphoreTakeRecursive(callLock, portMAX_DELAY);
  const int core = esp_cpu_get_core_id();
  if (uart0Vector[core] && core != uart0DriverCore) { __real_esp_intr_free(uart0Vector[core]); uart0Vector[core] = nullptr; uart0VectorOn[core] = false; }
  intr_handle_t created = nullptr;
  const esp_err_t err = __real_esp_intr_alloc_intrstatus(ETS_UART0_INTR_SOURCE, flags, reg, mask, uart0Isr, nullptr, &created);
  if (err == ESP_OK) {
    uart0Vector[core] = created; uart0VectorOn[core] = !(flags & ESP_INTR_FLAG_INTRDISABLED);
    uart0DriverIsr = handler; uart0DriverArg = arg; uart0DriverCore = core;
    for (int c = 0; c < portNUM_PROCESSORS; c++) if (c != core && uart0Vector[c] && uart0VectorOn[c]) { esp_intr_disable(uart0Vector[c]); uart0VectorOn[c] = false; }
    uart0Receiver = uart0VectorOn[core] ? core : -1;
    if (ret) *ret = created;
  }
  xSemaphoreGiveRecursive(callLock);
  return err;
}
extern "C" esp_err_t __wrap_esp_intr_alloc_intrstatus(int source, int flags, uint32_t reg, uint32_t mask, intr_handler_t handler, void *arg, intr_handle_t *ret) {
  if (!REPLY_CAN_SLEEP || source != ETS_UART0_INTR_SOURCE) return __real_esp_intr_alloc_intrstatus(source, flags, reg, mask, handler, arg, ret);
  return uart0DriverAlloc(flags, reg, mask, handler, arg, ret);
}
extern "C" esp_err_t __wrap_esp_intr_alloc(int source, int flags, intr_handler_t handler, void *arg, intr_handle_t *ret) {
  if (!REPLY_CAN_SLEEP || source != ETS_UART0_INTR_SOURCE) return __real_esp_intr_alloc(source, flags, handler, arg, ret);
  return uart0DriverAlloc(flags, 0, 0, handler, arg, ret);
}
extern "C" esp_err_t __wrap_esp_intr_free(intr_handle_t handle) {
  int core = -1;
  for (int c = 0; c < portNUM_PROCESSORS; c++) if (handle && handle == uart0Vector[c]) core = c;
  if (core < 0) return __real_esp_intr_free(handle);
  ensureCallLock(); xSemaphoreTakeRecursive(callLock, portMAX_DELAY);
  const esp_err_t err = __real_esp_intr_free(handle);
  if (err == ESP_OK) {
    uart0Vector[core] = nullptr; uart0VectorOn[core] = false;
    if (uart0Receiver == core) uart0Receiver = -1;
    if (core == uart0DriverCore) { uart0DriverIsr = nullptr; uart0DriverArg = nullptr; uart0DriverCore = -1; }
  }
  xSemaphoreGiveRecursive(callLock);
  return err;
}

#if !__XTENSA__
static bool canSleepForReply() {
  return callDepth && (portNUM_PROCESSORS == 1 || !uart0DriverIsr) &&
         !xPortInIsrContext() && xPortCanYield() && xTaskGetSchedulerState() != taskSCHEDULER_NOT_STARTED;
}
/* 本核的 UART0 向量；没有就建一个替身自己的（在中断矩阵上关着建）。只在 Call 里调用（持 callLock） */
static bool uart0VectorFor(int core) {
  if (uart0Vector[core]) return true;
  intr_handle_t created = nullptr;
  if (__real_esp_intr_alloc(ETS_UART0_INTR_SOURCE, ESP_INTR_FLAG_INTRDISABLED, uart0Isr, nullptr, &created) != ESP_OK) return false;
  uart0Vector[core] = created; uart0VectorOn[core] = false;
  return true;
}
/* 一次 Call 里第一次要停下等时：FIFO 满阈值改成 1（关着本核中断改，理由同唤醒的开关） */
static void replyWakeArm(uart_dev_t *uart) {
  if (replyArmed) return;
  replyThr = uart->conf1.rxfifo_full_thrhd;
  replyWakeEnable(uart);
  const uint32_t irq = RV_CLEAR_CSR(mstatus, MSTATUS_MIE) & MSTATUS_MIE;
  uart_ll_set_rxfifo_full_thr(uart, REPLY_WAKE_BYTES);
  if (irq) RV_SET_CSR(mstatus, MSTATUS_MIE);
  replyArmed = true;
}
/* 停在 WFI，直到有中断（回复字节、tick 或别的）；见上方的说明 */
static void sleepForReply(uart_dev_t *uart) {
  const int core = esp_cpu_get_core_id();
  if (!uart0VectorFor(core)) return;
  rv_utils_intr_global_disable();
  /* 分配向量与关中断之间任务可能被换到了别的核：这一轮不等，下一轮在新的核上重来 */
  if (esp_cpu_get_core_id() == core) {
    if (uart0Receiver != core) uart0RouteTo(core);
    if (!replyWakeOn) replyWakeEnable(uart);
    if (!uart_ll_get_rxfifo_len(uart)) rv_utils_wait_for_intr();
    if (replyWakeOn && uart_ll_get_rxfifo_len(uart)) replyWakeDisable(uart);
  }
  rv_utils_intr_global_enable();
}
#endif
/* Call 退出（最外层）：唤醒关掉、回复留下的置位清掉、阈值还原；装了驱动时 UART0 的中断接回驱动的核。
 * 在恢复驱动的接收中断之前做完：驱动重新看到的是它自己的阈值 */
static void replyWakeRelease(uart_dev_t *uart) {
#if !__XTENSA__
  if (replyWakeOn) replyWakeDisable(uart);
  const uint32_t irq = RV_CLEAR_CSR(mstatus, MSTATUS_MIE) & MSTATUS_MIE;
  uart_ll_clr_intsts_mask(uart, REPLY_WAKE);
  uart_ll_set_rxfifo_full_thr(uart, replyThr);
  if (irq) RV_SET_CSR(mstatus, MSTATUS_MIE);
  replyArmed = false;
  if (uart0DriverCore >= 0 && uart0Receiver != uart0DriverCore) uart0RouteTo(uart0DriverCore);
#endif
}

/* FIFO 空着时等到有字节或超时（false）。只在等的时候才走到这里：回复一行的其余字节到达时已在 FIFO 里，由 readRxByte 的快路径直接读，
 * 不再为每个字节付这段等待代码的入口与出口（保存 / 恢复八个寄存器，C3 每字节约 20 周期）。
 * 第一次判超时用算截止时用的那次读数（以前紧接着再读一次计时器，C3 约 46 周期）：两次之间只隔几十个周期，截止仍是“进来时 + 5 s”，第一轮的判断不变 */
static __attribute__((noinline)) bool waitRxByte(uart_dev_t *uart) {
  int64_t now = esp_timer_get_time();
  const int64_t deadline = now + REPLY_TIMEOUT_US;
#if !__XTENSA__
  const bool sleep = canSleepForReply();
  if (sleep) replyWakeArm(uart);
#endif
#if __XTENSA__
  constexpr bool sleep = false;
#endif
  for (uint32_t polls = 0; !uart_ll_get_rxfifo_len(uart); polls++) {
    if (!sleep && polls % REPLY_POLLS_PER_CLOCK) continue;
    if (polls) now = esp_timer_get_time();
    if (now > deadline) return false;
#if !__XTENSA__
    if (sleep && deadline - now > TICK_US) sleepForReply(uart);
#endif
  }
  return true;
}
static inline bool readRxByte(uint8_t *c) {
  auto *uart = UART_LL_GET_HW(UART_NUM_0);
  if (!uart_ll_get_rxfifo_len(uart) && !waitRxByte(uart)) return false;
  uart_ll_read_rxfifo(uart, c, 1);
  return true;
}

/* 回复之前读到的字节属于用户串口：存进 carry，由下面接管的 uartAvailable/Peek/ReadBytes 优先交还用户，字节不丢、顺序不变 */
static uint8_t carry[CARRY_BYTES];
static size_t carryHead = 0, carryCount = 0;
static portMUX_TYPE carryMux = portMUX_INITIALIZER_UNLOCKED;
static void *userUart = nullptr;

static void carryPush(uint8_t c) {
  portENTER_CRITICAL(&carryMux);
  if (carryCount < CARRY_BYTES) carry[(carryHead + carryCount++) % CARRY_BYTES] = c;
  portEXIT_CRITICAL(&carryMux);
}

static size_t carryTake(uint8_t *out, size_t n) {
  portENTER_CRITICAL(&carryMux);
  size_t taken = 0;
  while (taken < n && carryCount) { out[taken++] = carry[carryHead]; carryHead = (carryHead + 1) % CARRY_BYTES; carryCount--; }
  portEXIT_CRITICAL(&carryMux);
  return taken;
}

/* 主机分段：接收 FIFO 满时到达的字节，有的输入通道会直接丢掉（QEMU 的 Windows 标准输入），所以主机给这类引擎写回复时一段最多一个 FIFO（hostlink.mjs 的 hostInput），
 * 长回复每段末尾放 REPLY_PAUSE：读到它说明这一段已全部读走、FIFO 已空，回一个 '+' 帧，主机才写下一段。没有分段的引擎（esp-emu）回复里不会出现它 */
static const uint8_t REPLY_PAUSE = '+';
static_assert(SOC_UART_FIFO_LEN >= 128, "the host paces replies to a 128-byte UART RX FIFO (UART_RX_FIFO_BYTES in src/sim/esp/hostlink.mjs)");

/* 一行回复按字节流读：先把帧标记之前的用户字节移进 carry，之后逐字节解十六进制，读到行尾（或超时）为止；长度事先不知道的回复（唤醒事实）边读边用 */
class ReplyStream {
  int high = -1; bool open = true;
public:
  ReplyStream() {
    uint8_t c = 0;
    while ((open = readRxByte(&c)) && c != FRAME_MARK) carryPush(c);
  }
  bool next(uint8_t *out) {
    uint8_t c = 0;
    while (open && (open = readRxByte(&c)) && (open = c != '\n')) {
      if (c == REPLY_PAUSE) { Frame('+'); continue; }
      int v = hexValue(c);
      if (v < 0) continue;
      if (high < 0) { high = v; continue; }
      *out = (high << 4) | v;
      high = -1;
      return true;
    }
    return false;
  }
  void drain() { uint8_t b; while (next(&b)) {} }
};

static size_t awaitReply(uint8_t *out, size_t cap) {
  ReplyStream reply; size_t got = 0; uint8_t b;
  while (reply.next(&b)) if (got < cap) out[got++] = b;
  return got;
}

/* 一次主机调用：持锁；最外层进入时关掉 UART0 驱动的接收中断，把驱动环形缓冲里已有的用户字节按序移进 carry
 * （它们都早于回复到达，原先的逐字节读取同样会把它们读进 carry），之后 FIFO 只由 readRxByte 读；退出时恢复原来的中断使能。
 * 驱动在环形缓冲满时会关接收中断、读走字节后再打开，所以使能状态在搬运之后再记一次。
 * sketch 还没 Serial.begin() 时驱动没装：没有驱动中断会读 FIFO，也没有环形缓冲可搬，什么都不用关，早到的字节留在 FIFO 里由 awaitReply 读进 carry；
 * 这时也不能调 uart_disable_intr_mask：它访问的驱动上下文要到 uart_driver_install 才建好，没装驱动时调用会崩（esp-emu C3 实测） */
static const uint32_t RX_INTR = UART_INTR_RXFIFO_FULL | UART_INTR_RXFIFO_TOUT;
static void drainDriverRx() {
  uint8_t chunk[64]; size_t buffered = 0;
  while (uart_get_buffered_data_len(UART_NUM_0, &buffered) == ESP_OK && buffered) {
    int n = uart_read_bytes(UART_NUM_0, chunk, min(buffered, sizeof(chunk)), 0);
    if (n <= 0) return;
    for (int i = 0; i < n; i++) carryPush(chunk[i]);
  }
}
class Call {
public:
  Call() {
    ensureCallLock(); xSemaphoreTakeRecursive(callLock, portMAX_DELAY);
    if (callDepth++) return;
    callRxIntr = 0;
    if (!uart_is_driver_installed(UART_NUM_0)) return;
    auto *uart = UART_LL_GET_HW(UART_NUM_0);
    callRxIntr = uart_ll_get_intr_ena_status(uart) & RX_INTR;
    uart_disable_intr_mask(UART_NUM_0, RX_INTR);
    drainDriverRx();
    callRxIntr |= uart_ll_get_intr_ena_status(uart) & RX_INTR;
    uart_disable_intr_mask(UART_NUM_0, RX_INTR);
  }
  ~Call() {
    if (!--callDepth) {
      if (replyArmed) replyWakeRelease(UART_LL_GET_HW(UART_NUM_0));
      if (callRxIntr) uart_enable_intr_mask(UART_NUM_0, callRxIntr);
    }
    xSemaphoreGiveRecursive(callLock);
  }
};

/* 让调用者占满到 until（固件时钟）：能让出 CPU 时睡到 until 之前 HOLD_WAKE_LEAD_US，醒来后原地等到点；不能让出时全程原地等。
 * 原地等的每条指令模拟器都要执行，睡眠时处理器停在等中断、模拟器直接走到下一个中断：常见事务只有 0.1~0.8 ms，全程原地等时，
 * 不停读传感器的固件（MAX30102 + SSD1306）批末 PC 采样九成落在这里的读计时器上。真驱动同样把任务挂起等中断，事务期间别的任务照常运行。
 * 睡眠由一次性 esp_timer 唤醒（微秒级，不依赖 tick）。不留提前量时，从定时器任务给信号量到等待者恢复运行会让事务比线上时长多出约 21 us
 * （C3、S3 实测），提前量取它的约两倍；余下的原地等保证事务不早于 until 结束，也不把唤醒延迟计入事务时长。
 * 能让出 = 调度器在运行、不在中断里、没关中断（xPortCanYield：临界区或 noInterrupts() 里阻塞会原地挂死）；
 * 全局构造函数里（调度器启动前）的 I2C 事务与 readRxByte 同理只能原地等。
 * 定时器只有一个：两条总线同时有事务时，先到的任务睡，后到的原地等，各自的时长不变。 */
static const int64_t HOLD_WAKE_LEAD_US = 40;
/* 能睡的时间短于这个数就不睡：不值得两次任务切换 */
static const int64_t HOLD_SLEEP_MIN_US = 40;
static SemaphoreHandle_t holdOwner = nullptr, holdWake = nullptr;
static esp_timer_handle_t holdTimer = nullptr;
static void holdFired(void *) { xSemaphoreGive(holdWake); }
/* 首次睡眠时建（调度器已在运行，esp_timer 已初始化）；callLock 此前已由本次事务的 Call 建好。建不出来（内存不足）就一直原地等 */
static bool holdReady() {
  if (holdTimer) return true;
  xSemaphoreTakeRecursive(callLock, portMAX_DELAY);
  if (!holdTimer) {
    if (!holdOwner) holdOwner = xSemaphoreCreateMutex();
    if (!holdWake) holdWake = xSemaphoreCreateBinary();
    esp_timer_create_args_t args = {};
    args.callback = holdFired; args.name = "iterb-hold";
    esp_timer_handle_t created = nullptr;
    if (holdOwner && holdWake && esp_timer_create(&args, &created) == ESP_OK) holdTimer = created;
  }
  xSemaphoreGiveRecursive(callLock);
  return holdTimer != nullptr;
}
static bool canYield() { return xPortCanYield() && !xPortInIsrContext() && xTaskGetSchedulerState() == taskSCHEDULER_RUNNING; }
static void holdUntil(int64_t until) {
  const int64_t wake = until - HOLD_WAKE_LEAD_US;
  if (wake - esp_timer_get_time() > HOLD_SLEEP_MIN_US && canYield() && holdReady() && xSemaphoreTake(holdOwner, 0) == pdTRUE) {
    /* 上一次等待超时之后才到的唤醒先清掉。等待有上限（应醒时刻后 2 个 tick）：定时器任务被更高优先级的任务占住时也回得来 */
    xSemaphoreTake(holdWake, 0);
    const int64_t wait = wake - esp_timer_get_time();
    if (wait > 0 && esp_timer_start_once(holdTimer, wait) == ESP_OK) {
      xSemaphoreTake(holdWake, pdMS_TO_TICKS(wait / 1000) + 2);
      esp_timer_stop(holdTimer);
    }
    xSemaphoreGive(holdOwner);
  }
  while (esp_timer_get_time() < until) {}
}

extern "C" {
void __real_delay(uint32_t ms);
void __real_delayMicroseconds(uint32_t us);
unsigned long __real_millis();
unsigned long __real_micros();
void __real_vTaskDelay(TickType_t ticks);
void __wrap_delay(uint32_t ms) { flushSpiWrites(); __real_delay(ms); }
void __wrap_delayMicroseconds(uint32_t us) { flushSpiWrites(); __real_delayMicroseconds(us); }
unsigned long __wrap_millis() { flushSpiWrites(); return __real_millis(); }
unsigned long __wrap_micros() { flushSpiWrites(); return __real_micros(); }
void __wrap_vTaskDelay(TickType_t ticks) { flushSpiWrites(); __real_vTaskDelay(ticks); }

/* ---------------- 第二路串口（UART1/2）：驱动照常安装，配置与引脚走真代码；数据面换成行协议，发送上报、接收轮询主机 ---------------- */
/* 发送侧的线上时刻在固件这边按同一个虚拟时钟推算（主机的 UartLink 按同样的波特率逐字节送达设备，只是从收到 u 帧起算，晚不到一批）：
 * txEndNs 是最后一个已写出字节的停止位结束时刻（esp_timer 纳秒）；txCap 是还没上线也能先收下的字节数（硬件 FIFO + 驱动发送环形缓冲） */
struct SimUart { void *handle; uint8_t rx[SIM_UART_RX]; size_t head; size_t count; uint32_t baud; size_t txCap; int64_t txEndNs; };
static SimUart simUarts[SIM_UARTS];

static SimUart *simUartOf(void *uart) {
  for (size_t i = 1; uart && i < SIM_UARTS; i++) if (simUarts[i].handle == uart) return &simUarts[i];
  return nullptr;
}
static void reportUart(uint8_t nr, int8_t rx, int8_t tx, uint32_t baud) { if (nr && nr < SIM_UARTS) Frame('U').u8(nr).u8(rx).u8(tx).u32(baud); }

static void simUartPoll(SimUart *u) {
  size_t room = min(SIM_UART_RX - u->count, CHUNK_BYTES); uint8_t chunk[CHUNK_BYTES];
  if (!room) return;
  Call call;
  Frame('a').u8(u - simUarts).u16(room);
  size_t n = awaitReply(chunk, room);
  for (size_t i = 0; i < n; i++) u->rx[(u->head + u->count++) % SIM_UART_RX] = chunk[i];
}
static size_t simUartTake(SimUart *u, uint8_t *out, size_t n) {
  size_t taken = 0;
  while (taken < n && u->count) { out[taken++] = u->rx[u->head]; u->head = (u->head + 1) % SIM_UART_RX; u->count--; }
  return taken;
}
static size_t simUartRead(SimUart *u, uint8_t *out, size_t n, uint32_t timeoutMs) {
  uint32_t start = millis(); size_t got = 0;
  for (;;) {
    simUartPoll(u);
    got += simUartTake(u, out + got, n - got);
    if (got == n || millis() - start >= timeoutMs) return got;
    vTaskDelay(1);
  }
}
/* 一个 8N1 字节在线上的时间（起始 + 8 数据 + 停止 = 10 位），与主机 UartLink 的 byteUs 同一算式 */
static int64_t simUartByteNs(const SimUart *u) { return (10LL * 1000000000LL + u->baud / 2) / u->baud; }
/* 写出：字节交给主机上线，本地推进线上时刻；IDF 的 uart_write_bytes 在全部字节进了 FIFO / 发送环形缓冲才返回，
 * 也就是线上未发完的字节不超过 txCap 时——之前任务让出等待（与驱动等 FIFO 空位的信号量一样） */
static void simUartSend(SimUart *u, const uint8_t *data, size_t n) {
  for (size_t at = 0; at < n; at += CHUNK_BYTES) Frame('u').u8(u - simUarts).bytes(data + at, min(CHUNK_BYTES, n - at));
  const int64_t byteNs = simUartByteNs(u);
  const int64_t nowNs = esp_timer_get_time() * 1000;
  u->txEndNs = max(u->txEndNs, nowNs) + (int64_t)n * byteNs;
  const int64_t releaseNs = u->txEndNs - (int64_t)u->txCap * byteNs;
  if (releaseNs > nowNs) holdUntil((releaseNs + 999) / 1000);
}
/* flush：uartFlushTxOnly 忙等到发送空闲（最后一个停止位走完）；txOnly 为假时再丢掉已收到、还没读走的字节（uart_flush_input） */
static void simUartFlush(SimUart *u, bool txOnly) {
  const int64_t untilUs = (u->txEndNs + 999) / 1000;
  while (esp_timer_get_time() < untilUs) {}
  if (txOnly) return;
  u->head = 0; u->count = 0;
  Frame('q').u8(u - simUarts);
}

/* ---------------- 串口 HAL：UART0 先给 carry 再给驱动环形缓冲，UART1/2 走上面的行协议 ---------------- */
void *__real_uartBegin(uint8_t nr, uint32_t baud, uint32_t config, int8_t rx, int8_t tx, uint32_t rxSize, uint32_t txSize, bool inverted, uint8_t full);
void *__wrap_uartBegin(uint8_t nr, uint32_t baud, uint32_t config, int8_t rx, int8_t tx, uint32_t rxSize, uint32_t txSize, bool inverted, uint8_t full) {
  /* UART0 的配置（驱动安装、阈值、中断使能）与主机调用互斥：等回复时替身直接改 UART0 的中断使能与 FIFO 满阈值（见 readRxByte 上方） */
  if (nr == 0) { ensureCallLock(); xSemaphoreTakeRecursive(callLock, portMAX_DELAY); }
  void *uart = __real_uartBegin(nr, baud, config, rx, tx, rxSize, txSize, inverted, full);
  if (nr == 0) { userUart = uart; xSemaphoreGiveRecursive(callLock); return uart; }
  if (nr < SIM_UARTS) { SimUart &u = simUarts[nr]; u.handle = uart; u.baud = baud; u.txCap = SOC_UART_FIFO_LEN + txSize; u.txEndNs = 0; reportUart(nr, rx, tx, baud); }
  return uart;
}
uint32_t __real_uartAvailable(void *uart);
uint32_t __wrap_uartAvailable(void *uart) {
  SimUart *u = simUartOf(uart);
  if (!u) return __real_uartAvailable(uart) + (uart == userUart ? carryCount : 0);
  simUartPoll(u);
  return u->count;
}
uint8_t __real_uartPeek(void *uart);
uint8_t __wrap_uartPeek(void *uart) {
  SimUart *u = simUartOf(uart);
  if (!u) return uart == userUart && carryCount ? carry[carryHead] : __real_uartPeek(uart);
  if (!u->count) simUartPoll(u);
  return u->count ? u->rx[u->head] : 0;
}
size_t __real_uartReadBytes(void *uart, uint8_t *buffer, size_t size, uint32_t timeout);
size_t __wrap_uartReadBytes(void *uart, uint8_t *buffer, size_t size, uint32_t timeout) {
  SimUart *u = simUartOf(uart);
  if (u) return simUartRead(u, buffer, size, timeout);
  size_t got = uart == userUart ? carryTake(buffer, size) : 0;
  return got == size ? got : got + __real_uartReadBytes(uart, buffer + got, size - got, got ? 0 : timeout);
}
void __real_uartWrite(void *uart, uint8_t c);
void __wrap_uartWrite(void *uart, uint8_t c) {
  SimUart *u = simUartOf(uart);
  if (u) simUartSend(u, &c, 1); else __real_uartWrite(uart, c);
}
void __real_uartWriteBuf(void *uart, const uint8_t *data, size_t n);
void __wrap_uartWriteBuf(void *uart, const uint8_t *data, size_t n) {
  SimUart *u = simUartOf(uart);
  if (u) simUartSend(u, data, n); else __real_uartWriteBuf(uart, data, n);
}
void __real_uartFlushTxOnly(void *uart, bool txOnly);
void __wrap_uartFlushTxOnly(void *uart, bool txOnly) {
  SimUart *u = simUartOf(uart);
  if (u) simUartFlush(u, txOnly); else __real_uartFlushTxOnly(uart, txOnly);
}
void __real_uartFlush(void *uart);
void __wrap_uartFlush(void *uart) {
  SimUart *u = simUartOf(uart);
  if (u) simUartFlush(u, true); else __real_uartFlush(uart);
}
bool __real_uartSetPins(uint8_t nr, int8_t rx, int8_t tx, int8_t cts, int8_t rts);
bool __wrap_uartSetPins(uint8_t nr, int8_t rx, int8_t tx, int8_t cts, int8_t rts) {
  reportUart(nr, rx, tx, 0);
  return __real_uartSetPins(nr, rx, tx, cts, rts);
}
bool __real_uartSetBaudRate(void *uart, uint32_t baud);
bool __wrap_uartSetBaudRate(void *uart, uint32_t baud) {
  SimUart *u = simUartOf(uart);
  if (u) { u->baud = baud; reportUart(u - simUarts, -1, -1, baud); }
  return __real_uartSetBaudRate(uart, baud);
}

/* ---------------- 硬件随机数：换成只由种子决定的序列 ----------------
 * 模拟器的随机数寄存器不受宿主控制（esp-emu 的状态跨模拟器实例延续，QEMU 上两次运行读到的也不同），同一固件每次运行读到的 esp_random() 都不同；
 * 未设种子的 Arduino random()、randomSeed(analogRead(未接脚))（读到 0，而 arduino-esp32 的 randomSeed(0) 不生效）也都走它。
 * 宿主把同一固件跑两次比较输出时，差异就不是输入造成的。这里接管 esp_random 与 esp_fill_random：IDF 里后者与前者在同一翻译单元，
 * 内部调用 --wrap 换不到，所以两个入口都接管；Wi-Fi MAC 库（libpp）另有一个直接读随机数寄存器的 hal_random，它的调用者都在别的目标文件里，一并接管。
 * 生成器是 SplitMix64（Sebastiano Vigna，公有领域 / CC0，https://prng.di.unimi.it/splitmix64.c），按其公开说明自己写：
 * 64 位状态每取一次加 0x9E3779B97F4A7C15，再经两轮“异或右移 + 乘法”与一次异或右移混合；一次取数用输出的高 32 位。
 * 状态上电时是下面的常量：setup() 之前（IDF 启动、栈保护初值、全局构造函数）取的数由它决定，每次启动相同。setup() 入口向主机取本次启动的种子
 * （r 帧，回复 64 位小端）后重设状态；主机按“运行种子 + 第几次启动”派生它（../random.mjs），所以关电再开电、固件重启之后序列不同，整次运行仍可复现。
 * 状态用自旋锁保护，临界区里只有那一次加法，按 ISR / 任务分别进入（同 ProtocolGuard）：调度器启动前、中断里、双核并发取数都成立。
 * IDF 的 esp_random 放在 IRAM（关着 Flash 缓存的中断里也能调用），这里保持：取数路径整段内联进 IRAM 里的入口，状态在 DRAM ---------------- */
static const uint64_t RANDOM_POWER_ON_STATE = 0x6974657262726e67ULL;  /* ASCII "iterbrng"，只是一个固定的非零常量 */
static portMUX_TYPE randomMux = portMUX_INITIALIZER_UNLOCKED;
static uint64_t randomState = RANDOM_POWER_ON_STATE;

static inline __attribute__((always_inline)) uint32_t randomWord() {
  const bool isr = xPortInIsrContext();
  if (isr) { portENTER_CRITICAL_ISR(&randomMux); } else { portENTER_CRITICAL(&randomMux); }
  randomState += 0x9e3779b97f4a7c15ULL;
  uint64_t z = randomState;
  if (isr) { portEXIT_CRITICAL_ISR(&randomMux); } else { portEXIT_CRITICAL(&randomMux); }
  z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
  z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
  z ^= z >> 31;
  return (uint32_t)(z >> 32);
}
uint32_t IRAM_ATTR __wrap_esp_random(void) { return randomWord(); }
/* 每 4 字节取一次数，低字节在前；末尾不足 4 字节时多出的高位丢弃 */
void __wrap_esp_fill_random(void *buf, size_t len) {
  uint8_t *out = static_cast<uint8_t *>(buf);
  while (len) {
    uint32_t word = randomWord();
    for (size_t i = 0; i < 4 && len; i++, len--) { *out++ = word & 0xff; word >>= 8; }
  }
}
uint32_t IRAM_ATTR __wrap_hal_random(void) { return randomWord(); }

/* 在 setup() 入口调用（loopTask 里，调度器已在运行）。回复不足 8 字节 = 没有主机在听（等到超时），状态保持上电序列 */
static void seedRandomFromHost() {
  uint8_t reply[8]; size_t got = 0;
  {
    Call call;
    Frame('r');
    got = awaitReply(reply, sizeof(reply));
  }
  if (got != sizeof(reply)) return;
  uint64_t seed = 0;
  for (int i = 7; i >= 0; i--) seed = (seed << 8) | reply[i];
  portENTER_CRITICAL(&randomMux);
  randomState = seed;
  portEXIT_CRITICAL(&randomMux);
}

/* ------------------------------------------------------------------ *
 *  生命周期：深度睡眠、引脚保持、崩溃与重启原因
 *
 *  深度睡眠：替身接管睡眠入口，唤醒源由下面的 enable/disable 包装记下（先调原函数，ESP_OK 才记，IDF 自己的配置照常写好）；进入时把 RTC 段（链接脚本公开的
 *  _rtc_{force_fast,data,bss,noinit,force_slow}_{start,end}）分块交给主机（y 帧），再发睡眠帧（z 帧：定时、各唤醒源的引脚与电平、睡眠中保持的脚、唤醒后仍保持的脚、入口会不会返回），然后等回复。
 *  主机回 [0]：不接管，这里走 IDF 原实现真的入睡——不接管睡眠的主机（QEMU）总是这样；esp-emu 自己能睡、能叫醒的情况（ESP32-C3、只配了定时 / GPIO 唤醒（GPIO 1.3.0 起）、入口是不返回的
 *  esp_deep_sleep_start / esp_deep_sleep，判定在 ../sleep.mjs 的 ESPEMU_NATIVE_WAKE）也这样：模拟器按 RTC 定时器或唤醒电平唤醒、深睡复位（rst:0x5 DSLEEP），RTC 内存与唤醒原因都在模拟的硬件里，
 *  下面的 b 帧得到“不是主机唤醒”，包装全部转给 IDF。主机不回复：它接管这次睡眠，让 CPU 停在这里、按事件把虚拟时钟推到唤醒时刻，再软件复位固件。
 *  主机接管时唤醒后的启动在 IDF 启动的 CORE 阶段（全局构造函数之前，见下方 ESP_SYSTEM_INIT_FN）问主机这是不是一次深睡唤醒（b 帧）：是则按块取回 RTC 段写回原地址（j 帧），记下唤醒原因，
 *  之后 esp_sleep_get_wakeup_cause / _causes / _ext1_wakeup_status / _gpio_wakeup_status 与 esp_reset_reason 按真机深睡唤醒的语义返回。
 *  FIXME(上游缺口，临时缓解)：主机接管时的 RTC 段搬运与唤醒事实包装本应由模拟器给出（深睡复位：复位原因 DEEPSLEEP_RESET、RTC 域不复位、唤醒状态寄存器置位，引导程序据此不重装 RTC 段）。
 *  esp-emu：C3 的定时唤醒（1.2.0）与 GPIO 唤醒（1.3.0，2026-11-29 实测）已原生（上面）；S3 的 esp_deep_sleep_start 仍中断看门狗超时、反复重启（1.2.0 实测）；
 *  C5/C6/H2/P4 的原生路径没有验证。触发条件：S3、C5、C6、H2、P4 上的任何深睡入口；C3 上入口是 esp_deep_sleep_try / esp_deep_sleep_try_to_start
 *  （睡眠被拒绝时返回、固件接着执行，主机接管时 CPU 停住，不会出现“被拒绝”）。
 *  正确修法：esp-emu 为 S3 实现 RTC_CNTL 深睡（或给 WASM 宿主一个 deep_sleep_reset(wake_cause) 入口），之后把对应芯片 / 唤醒源加进 ESPEMU_NATIVE_WAKE，全部原生后删掉这里的 RTC 段搬运与唤醒事实包装，只保留进入睡眠的通知。
 *  主机接管的那次唤醒 ROM 打印的复位行因此是软件复位（C3 rst:0x3 RTC_SW_SYS_RST），不是真机的 rst:0x5 (DEEPSLEEP_RESET)；gettimeofday() 的 RTC 计时跨睡眠不连续；自定义唤醒桩 esp_wake_deep_sleep 不运行；
 *  esp_deep_sleep_register_hook 注册的回调不运行（它们在 IDF 的 sleep_modes.c 里是静态表）。
 *
 *  引脚保持：gpio_hold_en / gpio_hold_dis（与 S3 上它调用的 rtc_gpio_hold_en / _dis）报给主机（k 帧），主机在保持期间不让 pinMode / digitalWrite 改变这只脚；
 *  深睡中哪些脚保持按 IDF gpio.h 的说明：有单脚深睡保持的芯片（SOC_GPIO_SUPPORT_HOLD_SINGLE_IO_IN_DSLP：C5/C6/H2/P4）gpio_hold_en 即可，并且唤醒后仍保持；
 *  ESP32/S3/C3 上数字脚要另调 gpio_deep_sleep_hold_en 才在深睡中保持、唤醒时复位成默认状态，RTC 脚（S3 的 0-21）的保持跨睡眠、唤醒后仍在，直到 gpio_hold_dis。
 *
 *  崩溃：Arduino 核心把 esp_panic_handler 包了一层，给 set_arduino_panic_handler 一个钩子（esp32-hal.h，公开接口）；替身在同一个 CORE 阶段初始化函数里挂上自己的钩子报 panic（! 帧：核、PC、调度器是否已启动、原因文字），
 *  sketch 自己设的钩子照样被调用（set/get 被接管，替身转调它）。PC 取 IDF 记下的异常帧（g_exc_frames[核] + panic_get_address，esp_private/panic_internal.h），与 IDF 寄存器转储的 PC 行相同：
 *  钩子拿到的 info->pc 是 IDF 的 panic_info_t.addr，伪异常（Xtensa 的 Coprocessor exception、Debug exception（含 abort()）、中断看门狗、Cache error 等，panic_soc_fill_info）不填它，一直是 0。
 *  调度器是否已启动（xTaskGetSchedulerState，只读变量、不取锁）让主机区分“全局构造函数 / IDF 启动阶段的崩溃”与之后的崩溃（esp-emu 的 Xtensa 协处理器缺口只在前者出现，见 ../../engines/espemu.mjs）。panic 里只在 300 万周期内拿得到协议锁时发帧：另一个核正卡在发帧中途时 panic 处理把它停住了，等下去会让 panic 本身挂死。
 * ------------------------------------------------------------------ */
extern uint8_t _rtc_force_fast_start[], _rtc_force_fast_end[], _rtc_data_start[], _rtc_data_end[], _rtc_bss_start[], _rtc_bss_end[];
extern uint8_t _rtc_noinit_start[], _rtc_noinit_end[], _rtc_force_slow_start[], _rtc_force_slow_end[];
struct RtcRegion { uint8_t *start, *end; };
static const RtcRegion RTC_REGIONS[] = {
  { _rtc_force_fast_start, _rtc_force_fast_end }, { _rtc_data_start, _rtc_data_end }, { _rtc_bss_start, _rtc_bss_end },
  { _rtc_noinit_start, _rtc_noinit_end }, { _rtc_force_slow_start, _rtc_force_slow_end },
};

/* 唤醒源的种类（z 帧里的 kind，与 ../sleep.mjs 的 WAKE_KINDS 同序）；code 是固件自己的 esp_sleep_source_t 取值，主机唤醒时原样交回 */
enum : uint8_t { WAKE_TIMER = 0, WAKE_EXT0 = 1, WAKE_EXT1 = 2, WAKE_GPIO = 3, WAKE_TOUCH = 4, WAKE_ULP = 5, WAKE_UART = 6, WAKE_WIFI = 7, WAKE_BT = 8, WAKE_USB = 9, WAKE_NONE = 0xff };
static const uint64_t NO_TIMER = UINT64_MAX;
static uint64_t sleepTimerUs = NO_TIMER;
static int8_t ext0Pin = -1; static uint8_t ext0Level = 0;
static uint64_t ext1High = 0, ext1Low = 0;
static uint64_t gpioWakeHigh = 0, gpioWakeLow = 0;
static bool touchWake = false, ulpWake = false;
/* 只在浅睡里起作用的唤醒源（IDF esp_sleep.h：light sleep only）：esp_sleep_enable_gpio_wakeup、UART（按端口号）、Wi-Fi（含 beacon）、BT、USB */
static bool lightGpioWake = false, wifiWake = false, wifiBeaconWake = false, btWake = false, usbWake = false;
static uint32_t uartWakeMask = 0;
static uint64_t holdMask = 0; static bool deepSleepHoldAll = false;
static RTC_DATA_ATTR uint64_t retainedHoldMask = 0;
static inline void syncHoldPinMaskLocked() {
  __atomic_store_n(&holdPinMask[0], (uint32_t)holdMask, __ATOMIC_RELEASE);
  __atomic_store_n(&holdPinMask[1], (uint32_t)(holdMask >> 32), __ATOMIC_RELEASE);
}

/* 本次启动是不是深睡唤醒（b 帧的回复）；不是时下面的包装全部转给 IDF */
struct WakeFacts { bool wake; uint8_t cause; uint32_t causes; uint64_t ext1; uint64_t gpio; };
static WakeFacts wakeFacts = {};
/* 这次启动里浅睡返回过：之后的唤醒原因属于那次浅睡（IDF 照实给出），主机接管的深睡唤醒事实只剩复位原因 */
static bool lightSlept = false;
static bool hostWakeCause() { return wakeFacts.wake && !lightSlept; }

static bool rtcHoldPin(int pin) {
#if SOC_RTCIO_PIN_COUNT > 0 && SOC_RTCIO_HOLD_SUPPORTED
  return rtc_gpio_is_valid_gpio((gpio_num_t)pin);
#else
  (void)pin; return false;
#endif
}
/* 深睡中保持的脚、唤醒复位之后仍保持的脚（IDF gpio.h 对 gpio_hold_en 与 gpio_deep_sleep_hold_en 的说明） */
static void heldMasks(uint64_t *sleeping, uint64_t *afterWake) {
  *sleeping = 0; *afterWake = 0;
  for (int pin = 0; pin < 64; pin++) {
    if (!((holdMask >> pin) & 1)) continue;
#if SOC_GPIO_SUPPORT_HOLD_SINGLE_IO_IN_DSLP
    *sleeping |= 1ULL << pin; *afterWake |= 1ULL << pin;
#else
    if (rtcHoldPin(pin)) { *sleeping |= 1ULL << pin; *afterWake |= 1ULL << pin; }
    else if (deepSleepHoldAll) *sleeping |= 1ULL << pin;
#endif
  }
}

static Frame &u64(Frame &f, uint64_t v) { return f.u32((uint32_t)v).u32((uint32_t)(v >> 32)); }
static void sleepSource(Frame &f, uint8_t kind, uint8_t code, uint64_t high, uint64_t low, bool all) {
  u64(u64(f.u8(kind).u8(code), high), low).u8(all ? 1 : 0);
}

/* 进入深睡：RTC 段分块（y 帧：地址 + 不超过 CHUNK_BYTES 的内容），再发睡眠帧，等回复。主机接管时不回复（CPU 就停在这里，唤醒是一次复位）；回 0 = 主机不接管，调用方走 IDF 原实现。
 * mayReturn：入口在睡眠被拒绝时会返回（esp_deep_sleep_try*），主机据此决定能不能交给模拟器自己睡 */
esp_err_t __real_esp_deep_sleep_try_to_start(void);
static void deepSleepNow(bool mayReturn) {
  uint8_t handled = 0;
  uint64_t sleeping = 0, afterWake = 0;
  heldMasks(&sleeping, &afterWake);
  const uint64_t prevRetained = retainedHoldMask;
  retainedHoldMask = afterWake;
  {
    Call call;
    for (const RtcRegion &r : RTC_REGIONS) {
      for (uint8_t *at = r.start; at < r.end; at += CHUNK_BYTES) {
        size_t n = min((size_t)(r.end - at), CHUNK_BYTES);
        Frame('y').u32((uint32_t)(uintptr_t)at).bytes(at, n);
      }
    }
    uint8_t count = (sleepTimerUs != NO_TIMER) + (ext0Pin >= 0) + ((ext1High | ext1Low) != 0) + ((gpioWakeHigh | gpioWakeLow) != 0) + touchWake + ulpWake;
    {
      Frame f('z');
      u64(f, sleepTimerUs); u64(f, sleeping); u64(f, afterWake); f.u8(count);
      if (sleepTimerUs != NO_TIMER) sleepSource(f, WAKE_TIMER, ESP_SLEEP_WAKEUP_TIMER, 0, 0, false);
      if (ext0Pin >= 0) sleepSource(f, WAKE_EXT0, ESP_SLEEP_WAKEUP_EXT0, ext0Level ? 1ULL << ext0Pin : 0, ext0Level ? 0 : 1ULL << ext0Pin, false);
#if CONFIG_IDF_TARGET_ESP32
      /* 经典 ESP32 的 ALL_LOW：所有选中的脚都为低才唤醒 */
      if (ext1High | ext1Low) sleepSource(f, WAKE_EXT1, ESP_SLEEP_WAKEUP_EXT1, ext1High, ext1Low, ext1Low != 0);
#else
      if (ext1High | ext1Low) sleepSource(f, WAKE_EXT1, ESP_SLEEP_WAKEUP_EXT1, ext1High, ext1Low, false);
#endif
      if (gpioWakeHigh | gpioWakeLow) sleepSource(f, WAKE_GPIO, ESP_SLEEP_WAKEUP_GPIO, gpioWakeHigh, gpioWakeLow, false);
      if (touchWake) sleepSource(f, WAKE_TOUCH, ESP_SLEEP_WAKEUP_TOUCHPAD, 0, 0, false);
      if (ulpWake) sleepSource(f, WAKE_ULP, ESP_SLEEP_WAKEUP_ULP, 0, 0, false);
      f.u8(mayReturn ? 1 : 0);
    }
    awaitReply(&handled, 1);
  }
  if (mayReturn) retainedHoldMask = prevRetained;
}

void __real_esp_deep_sleep_start(void);
void __wrap_esp_deep_sleep_start(void) {
  deepSleepNow(false);
  __real_esp_deep_sleep_start();
}
esp_err_t __wrap_esp_deep_sleep_try_to_start(void) {
  deepSleepNow(true);
  return __real_esp_deep_sleep_try_to_start();
}
/* esp_deep_sleep(us) 在 IDF 里与 enable_timer、deep_sleep_start 同一翻译单元，内部调用换不到：整个入口接管，经过下面的定时包装 */
esp_err_t __wrap_esp_sleep_enable_timer_wakeup(uint64_t us);
void __real_esp_deep_sleep(uint64_t us);
void __wrap_esp_deep_sleep(uint64_t us) {
  __wrap_esp_sleep_enable_timer_wakeup(us);
  deepSleepNow(false);
  __real_esp_deep_sleep(us);
}
esp_err_t __real_esp_deep_sleep_try(uint64_t us);
esp_err_t __wrap_esp_deep_sleep_try(uint64_t us) {
  __wrap_esp_sleep_enable_timer_wakeup(us);
  deepSleepNow(true);
  return __real_esp_deep_sleep_try(us);
}

esp_err_t __real_esp_sleep_enable_timer_wakeup(uint64_t us);
esp_err_t __wrap_esp_sleep_enable_timer_wakeup(uint64_t us) {
  esp_err_t err = __real_esp_sleep_enable_timer_wakeup(us);
  if (err == ESP_OK) sleepTimerUs = us;
  return err;
}
esp_err_t __real_esp_sleep_disable_wakeup_source(esp_sleep_source_t source);
esp_err_t __wrap_esp_sleep_disable_wakeup_source(esp_sleep_source_t source) {
  esp_err_t err = __real_esp_sleep_disable_wakeup_source(source);
  if (err != ESP_OK) return err;
  const bool all = source == ESP_SLEEP_WAKEUP_ALL;
  if (all || source == ESP_SLEEP_WAKEUP_TIMER) sleepTimerUs = NO_TIMER;
  if (all || source == ESP_SLEEP_WAKEUP_EXT0) ext0Pin = -1;
  if (all || source == ESP_SLEEP_WAKEUP_EXT1) ext1High = ext1Low = 0;
  if (all || source == ESP_SLEEP_WAKEUP_GPIO) { gpioWakeHigh = gpioWakeLow = 0; lightGpioWake = false; }
  if (all || source == ESP_SLEEP_WAKEUP_UART) uartWakeMask &= ~1u;
  if (all || source == ESP_SLEEP_WAKEUP_UART1) uartWakeMask &= ~2u;
#ifdef ITERB_SIM_UART2_WAKE
  if (all || source == ESP_SLEEP_WAKEUP_UART2) uartWakeMask &= ~4u;
#endif
  if (all || source == ESP_SLEEP_WAKEUP_WIFI) wifiWake = wifiBeaconWake = false;
  if (all || source == ESP_SLEEP_WAKEUP_BT) btWake = false;
  if (all || source == ESP_SLEEP_WAKEUP_USB) usbWake = false;
  if (all || source == ESP_SLEEP_WAKEUP_TOUCHPAD) touchWake = false;
  if (all || source == ESP_SLEEP_WAKEUP_ULP) ulpWake = false;
  return err;
}
esp_err_t __real_esp_sleep_enable_ulp_wakeup(void);
esp_err_t __wrap_esp_sleep_enable_ulp_wakeup(void) {
  esp_err_t err = __real_esp_sleep_enable_ulp_wakeup();
  if (err == ESP_OK) ulpWake = true;
  return err;
}
#if SOC_PM_SUPPORT_TOUCH_SENSOR_WAKEUP
esp_err_t __real_esp_sleep_enable_touchpad_wakeup(void);
esp_err_t __wrap_esp_sleep_enable_touchpad_wakeup(void) {
  esp_err_t err = __real_esp_sleep_enable_touchpad_wakeup();
  if (err == ESP_OK) touchWake = true;
  return err;
}
#endif
#if SOC_PM_SUPPORT_EXT0_WAKEUP
esp_err_t __real_esp_sleep_enable_ext0_wakeup(gpio_num_t pin, int level);
esp_err_t __wrap_esp_sleep_enable_ext0_wakeup(gpio_num_t pin, int level) {
  esp_err_t err = __real_esp_sleep_enable_ext0_wakeup(pin, level);
  if (err == ESP_OK) { ext0Pin = pin; ext0Level = level ? 1 : 0; }
  return err;
}
#endif
#if SOC_PM_SUPPORT_EXT1_WAKEUP
/* 每只脚要的电平；没有逐脚模式的芯片（ESP32、S3）整组共用最后一次成功调用的模式 */
static void ext1Add(uint64_t mask, bool high) {
#if !SOC_PM_SUPPORT_EXT1_WAKEUP_MODE_PER_PIN
  mask |= ext1High | ext1Low;
#endif
  if (high) { ext1High |= mask; ext1Low &= ~mask; } else { ext1Low |= mask; ext1High &= ~mask; }
}
esp_err_t __real_esp_sleep_enable_ext1_wakeup(uint64_t mask, esp_sleep_ext1_wakeup_mode_t mode);
esp_err_t __wrap_esp_sleep_enable_ext1_wakeup(uint64_t mask, esp_sleep_ext1_wakeup_mode_t mode) {
  esp_err_t err = __real_esp_sleep_enable_ext1_wakeup(mask, mode);
  if (err == ESP_OK) { ext1High = ext1Low = 0; ext1Add(mask, mode == ESP_EXT1_WAKEUP_ANY_HIGH); }
  return err;
}
esp_err_t __real_esp_sleep_enable_ext1_wakeup_io(uint64_t mask, esp_sleep_ext1_wakeup_mode_t mode);
esp_err_t __wrap_esp_sleep_enable_ext1_wakeup_io(uint64_t mask, esp_sleep_ext1_wakeup_mode_t mode) {
  esp_err_t err = __real_esp_sleep_enable_ext1_wakeup_io(mask, mode);
  if (err == ESP_OK) ext1Add(mask, mode == ESP_EXT1_WAKEUP_ANY_HIGH);
  return err;
}
esp_err_t __real_esp_sleep_disable_ext1_wakeup_io(uint64_t mask);
esp_err_t __wrap_esp_sleep_disable_ext1_wakeup_io(uint64_t mask) {
  esp_err_t err = __real_esp_sleep_disable_ext1_wakeup_io(mask);
  if (err == ESP_OK) { if (mask) { ext1High &= ~mask; ext1Low &= ~mask; } else { ext1High = ext1Low = 0; } }
  return err;
}
uint64_t __real_esp_sleep_get_ext1_wakeup_status(void);
uint64_t __wrap_esp_sleep_get_ext1_wakeup_status(void) { return hostWakeCause() ? wakeFacts.ext1 : __real_esp_sleep_get_ext1_wakeup_status(); }
#endif
#if SOC_GPIO_SUPPORT_HP_PERIPH_PD_SLEEP_WAKEUP || SOC_GPIO_SUPPORT_DEEPSLEEP_WAKEUP
// IDF 6 更名 GPIO 唤醒入口。高低电平保留原记录，边沿模式不可当成低电平。
#if ESP_IDF_VERSION_MAJOR >= 6
esp_err_t __real_esp_sleep_enable_gpio_wakeup_on_hp_periph_powerdown(uint64_t mask, esp_sleep_gpio_wake_up_mode_t mode);
esp_err_t __wrap_esp_sleep_enable_gpio_wakeup_on_hp_periph_powerdown(uint64_t mask, esp_sleep_gpio_wake_up_mode_t mode) {
  esp_err_t err = __real_esp_sleep_enable_gpio_wakeup_on_hp_periph_powerdown(mask, mode);
#else
esp_err_t __real_esp_deep_sleep_enable_gpio_wakeup(uint64_t mask, esp_deepsleep_gpio_wake_up_mode_t mode);
esp_err_t __wrap_esp_deep_sleep_enable_gpio_wakeup(uint64_t mask, esp_deepsleep_gpio_wake_up_mode_t mode) {
  esp_err_t err = __real_esp_deep_sleep_enable_gpio_wakeup(mask, mode);
#endif
  if (err == ESP_OK) {
    if (mode == ESP_GPIO_WAKEUP_GPIO_HIGH) { gpioWakeHigh |= mask; gpioWakeLow &= ~mask; }
    else if (mode == ESP_GPIO_WAKEUP_GPIO_LOW) { gpioWakeLow |= mask; gpioWakeHigh &= ~mask; }
  }
  return err;
}
uint64_t __real_esp_sleep_get_gpio_wakeup_status(void);
uint64_t __wrap_esp_sleep_get_gpio_wakeup_status(void) { return hostWakeCause() ? wakeFacts.gpio : __real_esp_sleep_get_gpio_wakeup_status(); }
#endif

esp_sleep_wakeup_cause_t __real_esp_sleep_get_wakeup_cause(void);
esp_sleep_wakeup_cause_t __wrap_esp_sleep_get_wakeup_cause(void) { return hostWakeCause() ? (esp_sleep_wakeup_cause_t)wakeFacts.cause : __real_esp_sleep_get_wakeup_cause(); }
uint32_t __real_esp_sleep_get_wakeup_causes(void);
uint32_t __wrap_esp_sleep_get_wakeup_causes(void) { return hostWakeCause() ? wakeFacts.causes : __real_esp_sleep_get_wakeup_causes(); }
esp_reset_reason_t __real_esp_reset_reason(void);
esp_reset_reason_t __wrap_esp_reset_reason(void) { return wakeFacts.wake ? ESP_RST_DEEPSLEEP : __real_esp_reset_reason(); }

/* ---------------- 浅睡 ----------------
 *  浅睡不复位：CPU 停住、RAM 与外设状态保留，esp_light_sleep_start 在唤醒后返回。替身不替它睡，只报事实：入口发 l 帧（定时、配好的全部唤醒源，含浅睡专用的），等主机回复；
 *  回 [0] 就调用 IDF 原实现真的浅睡（esp-emu 1.2.0 的 C3 只配定时唤醒时：模拟器自己睡、按 RTC 定时器叫醒，见 ../sleep.mjs 的 ESPEMU_NATIVE_LIGHT_WAKE；不接管睡眠的主机 QEMU 也总回 [0]），返回后发 e 帧（返回值、唤醒原因）。
 *  主机不回复：这次浅睡在这块芯片 / 这组唤醒源上不能如实仿真，运行就停在这一刻（stoppedBy 'light-sleep-unsupported'），这里等到超时也不会再有人看。
 *  FIXME(上游缺口)：esp-emu 只在 C3 上从浅睡返回；1.2.0 只有 RTC 定时器能叫醒芯片（2026-11-26 实测），1.3.0 的 GPIO 唤醒能叫醒、但醒来后的下一次 run_until 零前进（2026-11-29 实测，见 ../sleep.mjs 的 FIXME）；S3 入睡后 CPU1 中断看门狗超时，C5/C6/H2 CPU0 中断看门狗超时，P4 LP 看门狗复位。
 *  触发条件：S3、C5、C6、H2、P4 上的任何 esp_light_sleep_start；C3 上浅睡前配了定时器以外的唤醒源（esp_sleep_enable_gpio_wakeup / esp_deep_sleep_enable_gpio_wakeup、UART、Wi-Fi、BT），或主机合成的 LEDC / RMT 波形还在跑（主机的波形没有浅睡状态）。
 *  这些情况不由主机假装浅睡（停住 CPU、按事件推进再“返回”需要模拟器停住外设时钟并补偿 esp_timer，WASM 宿主没有这些入口），如实停下。
 *  正确修法：esp-emu 为 C3 建模浅睡的 GPIO / UART 唤醒，为 S3/C5/C6/H2/P4 实现浅睡（RTC_CNTL / PMU 的睡眠状态机、定时唤醒后 CPU 接着执行），之后把对应芯片 / 唤醒源加进 ESPEMU_NATIVE_LIGHT_WAKE；
 *  波形一条按 IDF 的 LEDC sleep_mode（缺省 NO_ALIVE_NO_PD：浅睡中没有输出）给主机的 PWM 模型加上浅睡状态、并用实物确认睡眠中焊盘的电平后放行。 */
esp_err_t __real_esp_sleep_enable_gpio_wakeup(void);
esp_err_t __wrap_esp_sleep_enable_gpio_wakeup(void) {
  esp_err_t err = __real_esp_sleep_enable_gpio_wakeup();
  if (err == ESP_OK) lightGpioWake = true;
  return err;
}
esp_err_t __real_esp_sleep_enable_uart_wakeup(int uart_num);
esp_err_t __wrap_esp_sleep_enable_uart_wakeup(int uart_num) {
  esp_err_t err = __real_esp_sleep_enable_uart_wakeup(uart_num);
  if (err == ESP_OK && uart_num >= 0 && uart_num < 32) uartWakeMask |= 1u << uart_num;
  return err;
}
esp_err_t __real_esp_sleep_enable_wifi_wakeup(void);
esp_err_t __wrap_esp_sleep_enable_wifi_wakeup(void) { esp_err_t err = __real_esp_sleep_enable_wifi_wakeup(); if (err == ESP_OK) wifiWake = true; return err; }
esp_err_t __real_esp_sleep_disable_wifi_wakeup(void);
esp_err_t __wrap_esp_sleep_disable_wifi_wakeup(void) { esp_err_t err = __real_esp_sleep_disable_wifi_wakeup(); if (err == ESP_OK) wifiWake = false; return err; }
esp_err_t __real_esp_sleep_enable_wifi_beacon_wakeup(void);
esp_err_t __wrap_esp_sleep_enable_wifi_beacon_wakeup(void) { esp_err_t err = __real_esp_sleep_enable_wifi_beacon_wakeup(); if (err == ESP_OK) wifiBeaconWake = true; return err; }
esp_err_t __real_esp_sleep_disable_wifi_beacon_wakeup(void);
esp_err_t __wrap_esp_sleep_disable_wifi_beacon_wakeup(void) { esp_err_t err = __real_esp_sleep_disable_wifi_beacon_wakeup(); if (err == ESP_OK) wifiBeaconWake = false; return err; }
esp_err_t __real_esp_sleep_enable_bt_wakeup(void);
esp_err_t __wrap_esp_sleep_enable_bt_wakeup(void) { esp_err_t err = __real_esp_sleep_enable_bt_wakeup(); if (err == ESP_OK) btWake = true; return err; }
esp_err_t __real_esp_sleep_disable_bt_wakeup(void);
esp_err_t __wrap_esp_sleep_disable_bt_wakeup(void) { esp_err_t err = __real_esp_sleep_disable_bt_wakeup(); if (err == ESP_OK) btWake = false; return err; }
esp_err_t __real_esp_sleep_enable_usb_wakeup(void);
esp_err_t __wrap_esp_sleep_enable_usb_wakeup(void) { esp_err_t err = __real_esp_sleep_enable_usb_wakeup(); if (err == ESP_OK) usbWake = true; return err; }
esp_err_t __real_esp_sleep_disable_usb_wakeup(void);
esp_err_t __wrap_esp_sleep_disable_usb_wakeup(void) { esp_err_t err = __real_esp_sleep_disable_usb_wakeup(); if (err == ESP_OK) usbWake = false; return err; }

/* 唤醒原因 → 种类（WAKE_*，主机不认 IDF 的枚举值） */
static uint8_t wakeKindOf(esp_sleep_wakeup_cause_t cause) {
  switch (cause) {
    case ESP_SLEEP_WAKEUP_TIMER: return WAKE_TIMER;
    case ESP_SLEEP_WAKEUP_EXT0: return WAKE_EXT0;
    case ESP_SLEEP_WAKEUP_EXT1: return WAKE_EXT1;
    case ESP_SLEEP_WAKEUP_GPIO: return WAKE_GPIO;
    case ESP_SLEEP_WAKEUP_TOUCHPAD: return WAKE_TOUCH;
    case ESP_SLEEP_WAKEUP_ULP: return WAKE_ULP;
#ifdef ITERB_SIM_UART2_WAKE
    case ESP_SLEEP_WAKEUP_UART2:
#endif
    case ESP_SLEEP_WAKEUP_UART: case ESP_SLEEP_WAKEUP_UART1: return WAKE_UART;
    case ESP_SLEEP_WAKEUP_WIFI: return WAKE_WIFI;
    case ESP_SLEEP_WAKEUP_BT: return WAKE_BT;
    case ESP_SLEEP_WAKEUP_USB: return WAKE_USB;
    default: return WAKE_NONE;
  }
}
esp_err_t __real_esp_light_sleep_start(void);
esp_err_t __wrap_esp_light_sleep_start(void) {
  {
    Call call;
    const bool gpio = (gpioWakeHigh | gpioWakeLow) != 0 || lightGpioWake;
    uint8_t count = (sleepTimerUs != NO_TIMER) + (ext0Pin >= 0) + ((ext1High | ext1Low) != 0) + gpio + touchWake + ulpWake
      + (uartWakeMask != 0) + (wifiWake || wifiBeaconWake) + btWake + usbWake;
    {
      Frame f('l');
      u64(f, sleepTimerUs); f.u8(count);
      if (sleepTimerUs != NO_TIMER) sleepSource(f, WAKE_TIMER, ESP_SLEEP_WAKEUP_TIMER, 0, 0, false);
      if (ext0Pin >= 0) sleepSource(f, WAKE_EXT0, ESP_SLEEP_WAKEUP_EXT0, ext0Level ? 1ULL << ext0Pin : 0, ext0Level ? 0 : 1ULL << ext0Pin, false);
      if (ext1High | ext1Low) sleepSource(f, WAKE_EXT1, ESP_SLEEP_WAKEUP_EXT1, ext1High, ext1Low, false);
      if (gpio) sleepSource(f, WAKE_GPIO, ESP_SLEEP_WAKEUP_GPIO, gpioWakeHigh, gpioWakeLow, false);
      if (touchWake) sleepSource(f, WAKE_TOUCH, ESP_SLEEP_WAKEUP_TOUCHPAD, 0, 0, false);
      if (ulpWake) sleepSource(f, WAKE_ULP, ESP_SLEEP_WAKEUP_ULP, 0, 0, false);
      if (uartWakeMask) sleepSource(f, WAKE_UART, ESP_SLEEP_WAKEUP_UART, 0, 0, false);
      if (wifiWake || wifiBeaconWake) sleepSource(f, WAKE_WIFI, ESP_SLEEP_WAKEUP_WIFI, 0, 0, false);
      if (btWake) sleepSource(f, WAKE_BT, ESP_SLEEP_WAKEUP_BT, 0, 0, false);
      if (usbWake) sleepSource(f, WAKE_USB, ESP_SLEEP_WAKEUP_USB, 0, 0, false);
    }
    uint8_t answer = 0;
    awaitReply(&answer, 1);
  }
  esp_err_t err = __real_esp_light_sleep_start();
  lightSlept = true;
  Frame('e').u32((uint32_t)err).u8(wakeKindOf(__real_esp_sleep_get_wakeup_cause()));
  return err;
}

/* ---------------- 引脚保持 ---------------- */
static void reportHold(gpio_num_t pin, bool on) {
  if (pin < 0 || pin >= 64) return;
  ProtocolGuard guard;
  if (on) {
    holdMask |= 1ULL << pin;
    retainedHoldMask = holdMask;
    syncHoldPinMaskLocked();
    Frame('k').u8(pin).u8(1);
  } else {
    { Frame('k').u8(pin).u8(0); }
    holdMask &= ~(1ULL << pin);
    retainedHoldMask = holdMask;
    syncHoldPinMaskLocked();
  }
}
esp_err_t __real_gpio_hold_en(gpio_num_t pin);
esp_err_t __wrap_gpio_hold_en(gpio_num_t pin) {
  esp_err_t err = __real_gpio_hold_en(pin);
  if (err == ESP_OK) reportHold(pin, true);
  return err;
}
esp_err_t __real_gpio_hold_dis(gpio_num_t pin);
esp_err_t __wrap_gpio_hold_dis(gpio_num_t pin) {
  esp_err_t err = __real_gpio_hold_dis(pin);
  if (err == ESP_OK) reportHold(pin, false);
  return err;
}
#if SOC_RTCIO_PIN_COUNT > 0 && SOC_RTCIO_HOLD_SUPPORTED
esp_err_t __real_rtc_gpio_hold_en(gpio_num_t pin);
esp_err_t __wrap_rtc_gpio_hold_en(gpio_num_t pin) {
  esp_err_t err = __real_rtc_gpio_hold_en(pin);
  if (err == ESP_OK) reportHold(pin, true);
  return err;
}
esp_err_t __real_rtc_gpio_hold_dis(gpio_num_t pin);
esp_err_t __wrap_rtc_gpio_hold_dis(gpio_num_t pin) {
  esp_err_t err = __real_rtc_gpio_hold_dis(pin);
  if (err == ESP_OK) reportHold(pin, false);
  return err;
}
#endif
#if !SOC_GPIO_SUPPORT_HOLD_SINGLE_IO_IN_DSLP
void __real_gpio_deep_sleep_hold_en(void);
void __wrap_gpio_deep_sleep_hold_en(void) { __real_gpio_deep_sleep_hold_en(); deepSleepHoldAll = true; }
void __real_gpio_deep_sleep_hold_dis(void);
void __wrap_gpio_deep_sleep_hold_dis(void) { __real_gpio_deep_sleep_hold_dis(); deepSleepHoldAll = false; }
#endif

/* ---------------- 崩溃：Arduino 核心的 panic 钩子 ---------------- */
static const uint32_t PANIC_LOCK_CYCLES = 3000000;
static const size_t PANIC_REASON_BYTES = 96;
static arduino_panic_handler_t sketchPanic = nullptr; static void *sketchPanicArg = nullptr;
/* 一次启动只报第一次进入：再次进入是 panic 处理本身失败（IDF 打印 "Panic handler entered multiple times"），不是新的崩溃。
 * esp-emu 1.0.0 带 ELF 时的 panic 拦截关不掉，每次崩溃都这样进两次；1.1.0 起主机关掉拦截（engines/espemu.mjs），固件的处理只进一次 */
static bool panicReported = false;
/* 出错指令的地址：IDF 的 panic_handler 在调用 esp_panic_handler（Arduino 的包装、再到这个钩子）之前把本核的异常帧记进 g_exc_frames，
 * panic_get_address 按架构取帧里的 PC（Xtensa 的 pc、RISC-V 的 mepc）；没有帧（不经异常进入 panic 的路径）才用钩子给的地址 */
static uint32_t panicPc(const arduino_panic_info_t *info) {
  const void *frame = (info->core >= 0 && info->core < SOC_CPU_CORES_NUM) ? g_exc_frames[info->core] : nullptr;
  return frame ? panic_get_address(frame) : (uint32_t)(uintptr_t)info->pc;
}
static void shimPanic(arduino_panic_info_t *info, void *) {
  if (!panicReported && portTRY_ENTER_CRITICAL_SAFE(&txMux, PANIC_LOCK_CYCLES) == pdPASS) {
    panicReported = true;
    const char *reason = info->reason ? info->reason : "";
    size_t n = strnlen(reason, PANIC_REASON_BYTES);
    protocolTx(FRAME_MARK); protocolTx('!');
    txByte(info->core); uint32_t pc = panicPc(info);
    for (int i = 0; i < 4; i++) txByte(pc >> (8 * i));
    txByte(xTaskGetSchedulerState() == taskSCHEDULER_NOT_STARTED ? 0 : 1);
    for (size_t i = 0; i < n; i++) txByte(reason[i]);
    protocolTx('\n');
    portEXIT_CRITICAL_SAFE(&txMux);
  }
  if (sketchPanic) sketchPanic(info, sketchPanicArg);
}
void __real_set_arduino_panic_handler(arduino_panic_handler_t handler, void *arg);
void __wrap_set_arduino_panic_handler(arduino_panic_handler_t handler, void *arg) { sketchPanic = handler; sketchPanicArg = arg; }
arduino_panic_handler_t __wrap_get_arduino_panic_handler(void) { return sketchPanic; }
void *__wrap_get_arduino_panic_handler_arg(void) { return sketchPanicArg; }

/* ---------------- 每次启动、全局构造函数之前：挂上 panic 钩子；问主机这是不是深睡唤醒，是则取回 RTC 段与唤醒原因（b 帧，j 帧按块取） ---------------- */
static uint64_t readU64(ReplyStream &r) {
  uint64_t v = 0; uint8_t b = 0;
  for (int i = 0; i < 8 && r.next(&b); i++) v |= (uint64_t)b << (8 * i);
  return v;
}
static void restoreRtcRegion(const RtcRegion &r) {
  for (uint8_t *at = r.start; at < r.end; at += CHUNK_BYTES) {
    uint16_t n = min((size_t)(r.end - at), CHUNK_BYTES);
    Frame('j').u32((uint32_t)(uintptr_t)at).u16(n);
    ReplyStream chunk; uint8_t b = 0;
    for (uint16_t i = 0; i < n && chunk.next(&b); i++) at[i] = b;
    chunk.drain();
  }
}
/* IDF 启动的 CORE 阶段（esp_private/startup_internal.h 的 ESP_SYSTEM_INIT_FN），优先级排在已知的 CORE 初始化之后：堆、esp_timer 已就绪，全局构造函数还没开始。
 * 不用 C++ 构造优先级：Xtensa（S3）的链接脚本把 .ctors.* 只在每个目标文件内部排序、IDF 倒序执行整张表，替身排在最前，构造优先级 101 反而最后执行（S3 实测 sketch 的构造函数先读到冷启动值） */
static void applyHostCaps(uint8_t caps) {
  directGpioInput = (caps & CAP_DIRECT_GPIO_INPUT) != 0;
  fastClock80Mhz = (caps & CAP_FAST_CLOCK_80MHZ) != 0;
}
#define LIFECYCLE_INIT_PRIORITY 199  /* CORE 阶段的最后（IDF 自己的 CORE 初始化在 100~140：堆 100、esp_timer 101、newlib 102、VFS 110~115、eFuse 140；SECONDARY 从 200 起） */
ESP_SYSTEM_INIT_FN(iterb_lifecycle, CORE, BIT(0), LIFECYCLE_INIT_PRIORITY) {
  __real_set_arduino_panic_handler(shimPanic, nullptr);
  Call call;
  Frame('b');
  ReplyStream reply; uint8_t wake = 0;
  if (!reply.next(&wake)) { reply.drain(); return ESP_OK; }
  if (!wake) {
    uint8_t caps = 0;
    if (reply.next(&caps)) applyHostCaps(caps);
    reply.drain();
    if (__real_esp_reset_reason() == ESP_RST_POWERON) {
      holdMask = 0; retainedHoldMask = 0;
    } else {
      holdMask = retainedHoldMask;
    }
    syncHoldPinMaskLocked();
    return ESP_OK;
  }
  uint8_t cause = 0; reply.next(&cause);
  uint64_t ext1 = readU64(reply); uint64_t gpio = readU64(reply);
  uint8_t caps = 0;
  if (reply.next(&caps)) applyHostCaps(caps);
  reply.drain();
  for (const RtcRegion &r : RTC_REGIONS) restoreRtcRegion(r);
  wakeFacts = { true, cause, cause ? 1u << cause : 0u, ext1, gpio };
  holdMask = retainedHoldMask;
  syncHoldPinMaskLocked();
  return ESP_OK;
}

/* ---------------- 运行期 80 MHz 快速时钟（CAP_FAST_CLOCK_80MHZ）：拦截 Arduino 启动期 app_main 的默认 setCpuFrequencyMhz(F_CPU/1e6) 切至 80 MHz；
 *  在 FreeRTOS 调度器启动且 _xt_tick_divisor_init() 已跑完之后、initArduino() 与 setup() 之前切换，不改构建期 F_CPU（保留 100% Arduino Core 缓存复用）；
 *  setup() / loop() 内用户显式调用 setCpuFrequencyMhz(...) 原样穿透。 ---------------- */
bool __real_setCpuFrequencyMhz(uint32_t cpu_freq_mhz);
bool __wrap_setCpuFrequencyMhz(uint32_t cpu_freq_mhz) {
  if (fastClock80Mhz && !setupEntered && !bootFastClockApplied
      && xTaskGetSchedulerState() != taskSCHEDULER_NOT_STARTED) {
    bootFastClockApplied = true;
    if (__real_setCpuFrequencyMhz(80)) return true;
  }
  return __real_setCpuFrequencyMhz(cpu_freq_mhz);
}

/* ---------------- 启动事实：Arduino 核心的 loopTask 调用 setup()（_Z5setupv）时报到（带本次启动的 esp_reset_reason()），主机据此区分“固件卡在启动 / 全局构造函数”与“setup 跑了但屏没亮”，
 *  并给上一次重启补上 IDF 记下的原因；报到之后取本次启动的随机数种子，再进 sketch 的 setup() ---------------- */
void __real__Z5setupv();
void __wrap__Z5setupv() {
  if (fastClock80Mhz && !bootFastClockApplied) {
    bootFastClockApplied = true;
    setCpuFrequencyMhz(80);
  }
  setupEntered = true;
  Frame('Z').u8(__wrap_esp_reset_reason());
  seedRandomFromHost();
  __real__Z5setupv();
}

/* ---------------- GPIO：输出与方向只上报，输入在满足直读守卫时直读硬件寄存器，否则问主机 ---------------- */
static void ledcReleasePinSilent(uint8_t pin);

void __real_pinMode(uint8_t pin, uint8_t mode);
void __wrap_pinMode(uint8_t pin, uint8_t mode) {
  const bool valid = GPIO_IS_VALID_GPIO((int)pin);
  uint8_t reported = mode;
  bool realRejected = false;
  if (valid && !GPIO_IS_VALID_OUTPUT_GPIO((int)pin)) {
    realRejected = (mode & (0x02 | PULLUP | PULLDOWN | OPEN_DRAIN)) != 0;
    reported &= ~(uint8_t)(0x02 | PULLUP | PULLDOWN | OPEN_DRAIN);
  }
  const bool slowRead = !valid || pin >= 64 || realRejected || reported >= 0x20
                        || !(reported & INPUT) || ((reported & (0x02 | OPEN_DRAIN)) != 0);
  if (valid && slowRead) {
    ProtocolGuard guard;
    pinMaskSet(outPinMask, pin);
    markPinSyncDirtyLocked();
  }
  __real_pinMode(pin, mode);
  if (!valid) return;
  if (!(reported & 0x02)) ledcReleasePinSilent(pin);
  {
    ProtocolGuard guard;
    { Frame('P').u8(pin).u8(reported); }
    if (slowRead) {
      pinMaskSet(outPinMask, pin);
    } else {
      pinMaskClear(outPinMask, pin);
      pinMaskClear(periphPinMask, pin);
    }
  }
}

esp_err_t __real_gpio_set_level(gpio_num_t pin, uint32_t level);
esp_err_t __wrap_gpio_set_level(gpio_num_t pin, uint32_t level) {
  if (!GPIO_IS_VALID_OUTPUT_GPIO((int)pin)) return __real_gpio_set_level(pin, level);
  esp_err_t err = __real_gpio_set_level(pin, level);
  if (err == ESP_OK) {
    ProtocolGuard guard;
    { Frame('L').u8(pin).u8(level ? 1 : 0); }
    if (pin >= 0 && pin < 64) pinMaskClear(periphPinMask, (uint32_t)pin);
  }
  return err;
}

/* GPIO 中断服务（attachInterrupt 第一次调用时由 Arduino 核心安装）：结果原样返回，装不上时上报（J 帧：IDF 错误码 u32、调度器是否已启动 u8），主机写进 warnings。
 * 双核芯片（ESP32、S3、P4）上 IDF 的 gpio_isr_register 经 esp_ipc_call_blocking 到目标核注册中断，调度器启动前 IPC 不可用、返回 ESP_ERR_INVALID_STATE，
 * 安装失败（ESP_ERR_NOT_FOUND），这次 attachInterrupt 什么也没挂上——实物同样如此（C++ 全局构造函数里 attachInterrupt，如 PJRC Encoder 的全局对象）；
 * Arduino 核心只记日志（DebugLevel none 时连日志都没有），固件静默收不到中断。ESP_ERR_INVALID_STATE 是“已经装好了”，Arduino 当作成功，不报 */
esp_err_t __real_gpio_install_isr_service(int flags);
esp_err_t __wrap_gpio_install_isr_service(int flags) {
  esp_err_t err = __real_gpio_install_isr_service(flags);
  if (err != ESP_OK && err != ESP_ERR_INVALID_STATE) Frame('J').u32((uint32_t)err).u8(xTaskGetSchedulerState() == taskSCHEDULER_NOT_STARTED ? 0 : 1);
  return err;
}

int __real_gpio_get_level(gpio_num_t pin);
int __wrap_gpio_get_level(gpio_num_t pin) {
  if (xPortInIsrContext()) return __real_gpio_get_level(pin);
  if (directGpioInput) {
    const uint32_t p = (uint32_t)pin;
    if (p < 64) {
      const uint32_t w = p >> 5;
      const uint32_t bit = 1u << (p & 31);
      const uint32_t blocked = __atomic_load_n(&outPinMask[w], __ATOMIC_ACQUIRE)
                             | __atomic_load_n(&holdPinMask[w], __ATOMIC_ACQUIRE)
                             | __atomic_load_n(&periphPinMask[w], __ATOMIC_ACQUIRE);
      if (!(blocked & bit) && !__atomic_load_n(&hostPinSyncPending, __ATOMIC_ACQUIRE)) {
        return __real_gpio_get_level(pin);
      }
    }
  }
  Call call; uint8_t level = 0; uint32_t seenGen = 0;
  {
    ProtocolGuard guard;
    { Frame('G').u8(pin); }
    seenGen = pinSyncGen;
  }
  const size_t got = awaitReply(&level, 1);
  if (got == 1) {
    ProtocolGuard guard;
    if (pinSyncGen == seenGen) {
      __atomic_store_n(&hostPinSyncPending, false, __ATOMIC_RELEASE);
    }
  }
  return level;
}

/* ---------------- pulseIn：这条路径量不出微秒级边沿，脉宽问主机的设备模型；主机没有模型的引脚才退回真实实现（轮询电平） ---------------- */
static void waitMicros(uint64_t us) {
  if (us >= 1000) vTaskDelay(pdMS_TO_TICKS(us / 1000));
  else delayMicroseconds(us);
}
/* 回复：[有模型, 脉宽 u32]；0 表示超时，和真实 pulseIn 一样要占满等待时间 */
static bool askPulse(uint8_t pin, uint8_t state, unsigned long timeout, unsigned long *us) {
  uint8_t r[5] = {0, 0, 0, 0, 0};
  {
    Call call;
    Frame('p').u8(pin).u8(state).u32(timeout);
    awaitReply(r, 5);
  }
  if (!r[0]) return false;
  *us = r[1] | (r[2] << 8) | (r[3] << 16) | ((uint32_t)r[4] << 24);
  waitMicros(*us ? *us : timeout);
  return true;
}
unsigned long __real_pulseIn(uint8_t pin, uint8_t state, unsigned long timeout);
unsigned long __wrap_pulseIn(uint8_t pin, uint8_t state, unsigned long timeout) {
  unsigned long us = 0;
  return askPulse(pin, state, timeout, &us) ? us : __real_pulseIn(pin, state, timeout);
}
unsigned long __real_pulseInLong(uint8_t pin, uint8_t state, unsigned long timeout);
unsigned long __wrap_pulseInLong(uint8_t pin, uint8_t state, unsigned long timeout) {
  unsigned long us = 0;
  return askPulse(pin, state, timeout, &us) ? us : __real_pulseInLong(pin, state, timeout);
}

/* ---------------- Adafruit DHT 库：单总线位时序做不到，公开的读取入口改问主机要 5 字节，换算按手册；
 *  库内部 readTemperature 调 read 是同一翻译单元，--wrap 截不到，所以每个读取入口都接管。--gc-sections 下没用这个库时这一段不进固件 ---------------- */
struct DhtUnit { void *self; uint8_t pin; uint8_t type; uint8_t bytes[5]; uint32_t lastMs; bool everRead; bool ok; };
static const size_t DHT_UNITS = 8;
static const uint32_t DHT_MIN_INTERVAL_MS = 2000;
static DhtUnit dhtUnits[DHT_UNITS];

static DhtUnit *dhtUnit(void *self) {
  for (size_t i = 0; i < DHT_UNITS; i++) if (dhtUnits[i].self == self) return &dhtUnits[i];
  return nullptr;
}
static bool dhtFetch(void *self, bool force) {
  DhtUnit *u = dhtUnit(self);
  if (!u) return false;
  if (!force && u->everRead && millis() - u->lastMs < DHT_MIN_INTERVAL_MS) return u->ok;
  u->everRead = true; u->lastMs = millis();
  Call call;
  Frame('D').u8(u->pin);
  u->ok = awaitReply(u->bytes, 5) == 5;
  return u->ok;
}
static bool dhtSplitBytes(uint8_t type) { return type == 11 || type == 12; }
static float dhtCelsius(const DhtUnit *u) {
  const uint8_t *d = u->bytes;
  if (!dhtSplitBytes(u->type)) { float f = (((d[2] & 0x7f) << 8) | d[3]) * 0.1f; return d[2] & 0x80 ? -f : f; }
  float f = (d[2] & 0x7f) + (d[3] & 0x0f) * 0.1f;
  return d[u->type == 11 ? 3 : 2] & 0x80 ? -f : f;
}
static float dhtPercent(const DhtUnit *u) {
  const uint8_t *d = u->bytes;
  return dhtSplitBytes(u->type) ? d[0] + d[1] * 0.1f : ((d[0] << 8) | d[1]) * 0.1f;
}
void __real__ZN3DHTC1Ehhh(void *self, uint8_t pin, uint8_t type, uint8_t count);
void __wrap__ZN3DHTC1Ehhh(void *self, uint8_t pin, uint8_t type, uint8_t count) {
  __real__ZN3DHTC1Ehhh(self, pin, type, count);
  DhtUnit *free = dhtUnit(nullptr);
  if (free) { free->self = self; free->pin = pin; free->type = type; }
}
bool __wrap__ZN3DHT4readEb(void *self, bool force) { return dhtFetch(self, force); }
float __wrap__ZN3DHT15readTemperatureEbb(void *self, bool fahrenheit, bool force) {
  if (!dhtFetch(self, force)) return NAN;
  float c = dhtCelsius(dhtUnit(self));
  return fahrenheit ? c * 1.8f + 32 : c;
}
float __wrap__ZN3DHT12readHumidityEb(void *self, bool force) { return dhtFetch(self, force) ? dhtPercent(dhtUnit(self)) : NAN; }
float _ZN3DHT16computeHeatIndexEffb(void *self, float temperature, float humidity, bool fahrenheit);
float __wrap__ZN3DHT16computeHeatIndexEb(void *self, bool fahrenheit) {
  return _ZN3DHT16computeHeatIndexEffb(self, __wrap__ZN3DHT15readTemperatureEbb(self, fahrenheit, false), __wrap__ZN3DHT12readHumidityEb(self, false), fahrenheit);
}

/* ---------------- OneWire 库（DallasTemperature 等都建在它上面）：1-Wire 位时序在这里做不到，公开方法改成主机上的逻辑时隙（o 帧）；
 *  主机有 ds18b20 模型的引脚走逻辑时隙，没有模型的引脚退回真实实现。库内部的互相调用（search 调 reset、select 调 write）是同一翻译单元，--wrap 截不到，
 *  所以每个公开入口都接管，search 按 Maxim AN187 在这里重写、用接管后的时隙。时隙的固件耗时按手册典型值补足（复位 960 µs、时隙 70 µs）。
 *  模型一旦答过，这条线就当作有模型：传感器断电时复位无应答、读到 1（总线上拉），不退回真实实现。--gc-sections 下没用这个库时这一段不进固件 ---------------- */
struct OwUnit { void *self; uint8_t pin; bool modeled; uint8_t rom[8]; int lastDiscrepancy; int lastFamilyDiscrepancy; bool lastDevice; };
static const size_t OW_UNITS = 8;
static OwUnit owUnits[OW_UNITS];
static const uint32_t OW_RESET_US = 960;
static const uint32_t OW_SLOT_US = 70;

static OwUnit *owUnit(void *self) {
  for (size_t i = 0; i < OW_UNITS; i++) if (owUnits[i].self == self) return &owUnits[i];
  for (size_t i = 0; i < OW_UNITS; i++) if (!owUnits[i].self) { owUnits[i] = OwUnit{}; owUnits[i].self = self; return &owUnits[i]; }
  return nullptr;
}
/* 回复：[有模型, 结果] */
static bool owAsk(OwUnit *u, uint8_t op, uint8_t value, uint8_t *result) {
  uint8_t r[2] = {0, 0};
  {
    Call call;
    Frame('o').u8(u->pin).u8(op).u8(value);
    awaitReply(r, 2);
  }
  if (r[0]) u->modeled = true;
  *result = r[0] ? r[1] : (op == 0 ? 0 : op == 2 ? 0 : 0xff);
  return u->modeled;
}
static bool owModeled(void *self) { OwUnit *u = owUnit(self); return u && u->modeled; }
static uint8_t owSlot(OwUnit *u, uint8_t bit) { uint8_t v; owAsk(u, 1, bit, &v); waitMicros(OW_SLOT_US); return v & 1; }
static void owWriteByte(OwUnit *u, uint8_t byte) { uint8_t v; owAsk(u, 2, byte, &v); waitMicros(8 * OW_SLOT_US); }
static uint8_t owReadByte(OwUnit *u) { uint8_t v; owAsk(u, 3, 0, &v); waitMicros(8 * OW_SLOT_US); return v; }

void __real__ZN7OneWire5beginEh(void *self, uint8_t pin);
void __wrap__ZN7OneWire5beginEh(void *self, uint8_t pin) {
  __real__ZN7OneWire5beginEh(self, pin);
  OwUnit *u = owUnit(self);
  if (u) { u->pin = pin; u->modeled = false; u->lastDiscrepancy = 0; u->lastFamilyDiscrepancy = 0; u->lastDevice = false; }
}
uint8_t __real__ZN7OneWire5resetEv(void *self);
uint8_t __wrap__ZN7OneWire5resetEv(void *self) {
  OwUnit *u = owUnit(self);
  if (!u) return __real__ZN7OneWire5resetEv(self);
  uint8_t present;
  if (!owAsk(u, 0, 0, &present)) return __real__ZN7OneWire5resetEv(self);
  waitMicros(OW_RESET_US);
  return present;
}
void __real__ZN7OneWire9write_bitEh(void *self, uint8_t v);
void __wrap__ZN7OneWire9write_bitEh(void *self, uint8_t v) {
  if (!owModeled(self)) return __real__ZN7OneWire9write_bitEh(self, v);
  owSlot(owUnit(self), v & 1);
}
uint8_t __real__ZN7OneWire8read_bitEv(void *self);
uint8_t __wrap__ZN7OneWire8read_bitEv(void *self) {
  if (!owModeled(self)) return __real__ZN7OneWire8read_bitEv(self);
  return owSlot(owUnit(self), 1);
}
void __real__ZN7OneWire5writeEhh(void *self, uint8_t v, uint8_t power);
void __wrap__ZN7OneWire5writeEhh(void *self, uint8_t v, uint8_t power) {
  if (!owModeled(self)) return __real__ZN7OneWire5writeEhh(self, v, power);
  owWriteByte(owUnit(self), v);
}
void __real__ZN7OneWire11write_bytesEPKhtb(void *self, const uint8_t *buf, uint16_t count, bool power);
void __wrap__ZN7OneWire11write_bytesEPKhtb(void *self, const uint8_t *buf, uint16_t count, bool power) {
  if (!owModeled(self)) return __real__ZN7OneWire11write_bytesEPKhtb(self, buf, count, power);
  for (uint16_t i = 0; i < count; i++) owWriteByte(owUnit(self), buf[i]);
}
uint8_t __real__ZN7OneWire4readEv(void *self);
uint8_t __wrap__ZN7OneWire4readEv(void *self) {
  if (!owModeled(self)) return __real__ZN7OneWire4readEv(self);
  return owReadByte(owUnit(self));
}
void __real__ZN7OneWire10read_bytesEPht(void *self, uint8_t *buf, uint16_t count);
void __wrap__ZN7OneWire10read_bytesEPht(void *self, uint8_t *buf, uint16_t count) {
  if (!owModeled(self)) return __real__ZN7OneWire10read_bytesEPht(self, buf, count);
  for (uint16_t i = 0; i < count; i++) buf[i] = owReadByte(owUnit(self));
}
void __real__ZN7OneWire6selectEPKh(void *self, const uint8_t *rom);
void __wrap__ZN7OneWire6selectEPKh(void *self, const uint8_t *rom) {
  if (!owModeled(self)) return __real__ZN7OneWire6selectEPKh(self, rom);
  owWriteByte(owUnit(self), 0x55);
  for (int i = 0; i < 8; i++) owWriteByte(owUnit(self), rom[i]);
}
void __real__ZN7OneWire4skipEv(void *self);
void __wrap__ZN7OneWire4skipEv(void *self) {
  if (!owModeled(self)) return __real__ZN7OneWire4skipEv(self);
  owWriteByte(owUnit(self), 0xcc);
}
void __real__ZN7OneWire7depowerEv(void *self);
void __wrap__ZN7OneWire7depowerEv(void *self) { if (!owModeled(self)) __real__ZN7OneWire7depowerEv(self); }
void __real__ZN7OneWire12reset_searchEv(void *self);
void __wrap__ZN7OneWire12reset_searchEv(void *self) {
  __real__ZN7OneWire12reset_searchEv(self);
  OwUnit *u = owUnit(self);
  if (u) { u->lastDiscrepancy = 0; u->lastFamilyDiscrepancy = 0; u->lastDevice = false; memset(u->rom, 0, 8); }
}
void __real__ZN7OneWire13target_searchEh(void *self, uint8_t family);
void __wrap__ZN7OneWire13target_searchEh(void *self, uint8_t family) {
  __real__ZN7OneWire13target_searchEh(self, family);
  OwUnit *u = owUnit(self);
  if (u) { memset(u->rom, 0, 8); u->rom[0] = family; u->lastDiscrepancy = 64; u->lastFamilyDiscrepancy = 0; u->lastDevice = false; }
}
/* Maxim AN187 的搜索：每位读原码、反码，按冲突位与上次的分歧点选方向再写回；search_mode=false 用 ALARM SEARCH（ECh） */
bool __real__ZN7OneWire6searchEPhb(void *self, uint8_t *newAddr, bool search_mode);
bool __wrap__ZN7OneWire6searchEPhb(void *self, uint8_t *newAddr, bool search_mode) {
  OwUnit *u = owUnit(self);
  if (!u) return __real__ZN7OneWire6searchEPhb(self, newAddr, search_mode);
  if (u->lastDevice) { u->lastDiscrepancy = 0; u->lastFamilyDiscrepancy = 0; u->lastDevice = false; return false; }
  if (!__wrap__ZN7OneWire5resetEv(self)) {
    if (!u->modeled) return __real__ZN7OneWire6searchEPhb(self, newAddr, search_mode);
    u->lastDiscrepancy = 0; u->lastFamilyDiscrepancy = 0; u->lastDevice = false; return false;
  }
  if (!u->modeled) return __real__ZN7OneWire6searchEPhb(self, newAddr, search_mode);
  owWriteByte(u, search_mode ? 0xf0 : 0xec);
  int lastZero = 0;
  for (int bit = 1; bit <= 64; bit++) {
    uint8_t idBit = owSlot(u, 1); uint8_t cmpBit = owSlot(u, 1);
    if (idBit && cmpBit) { u->lastDiscrepancy = 0; u->lastFamilyDiscrepancy = 0; u->lastDevice = false; return false; }
    uint8_t mask = 1 << ((bit - 1) & 7); uint8_t &byte = u->rom[(bit - 1) >> 3];
    uint8_t dir;
    if (idBit != cmpBit) dir = idBit;
    else {
      dir = bit < u->lastDiscrepancy ? ((byte & mask) ? 1 : 0) : (bit == u->lastDiscrepancy ? 1 : 0);
      if (!dir) { lastZero = bit; if (lastZero < 9) u->lastFamilyDiscrepancy = lastZero; }
    }
    if (dir) byte |= mask; else byte &= ~mask;
    owSlot(u, dir);
  }
  u->lastDiscrepancy = lastZero;
  if (!lastZero) u->lastDevice = true;
  if (!u->rom[0]) { u->lastDiscrepancy = 0; u->lastFamilyDiscrepancy = 0; u->lastDevice = false; return false; }
  memcpy(newAddr, u->rom, 8);
  return true;
}

/* ---------------- ADC ----------------
 * esp-emu（C3/C5/C6/H2/P4/S3）：电路给的电压由主机写在模拟器的焊盘上（sim/esp/pad-analog.mjs，联合仿真 AnalogDrive），
 * 模拟器建模了 ADC（esp-emu 1.2.0：C3/C5/C6/H2 oneshot，S3/P4 oneshot 与 continuous），Arduino 核心与 IDF 驱动原样读它——
 * analogRead 的 raw 来自真实的衰减、位宽与校准曲线，固件直接调 adc_oneshot_read / adc_continuous 读到同一个值；这里原样转调，不接管。
 * 经典 ESP32 跑在 QEMU 上，没有可写的焊盘：毫伏来自主机（A 帧），分辨率换算在这里。 */
#if CONFIG_IDF_TARGET_ESP32
static uint8_t adcBits = 12;

// These status bytes report why the fixed SDK would not produce a sample.
// Arduino's analogRead starts its output at zero and returns it on an invalid
// pin, failed initialization, or the ADC2 lock timing out before writing the
// output. analogReadMilliVolts also returns zero on these failures.
enum class AdcRejection : uint8_t { NotAnalog = 1, Adc2Busy = 3 };
static uint32_t rejectAdc(uint8_t pin, AdcRejection reason) {
  Frame('A').u8(pin).u8(static_cast<uint8_t>(reason));
  return 0;
}

static uint32_t askMillivolts(uint8_t pin) {
  adc_unit_t unit;
  adc_channel_t channel;
  if (adc_oneshot_io_to_channel(pin, &unit, &channel) != ESP_OK)
    return rejectAdc(pin, AdcRejection::NotAnalog);
  Call call;
  // Wi-Fi on classic ESP32 takes this actual SDK lock, not a radio-mode flag.
  const bool adc2 = unit == ADC_UNIT_2;
  if (adc2 && adc_lock_try_acquire(unit) != ESP_OK) return rejectAdc(pin, AdcRejection::Adc2Busy);
  uint8_t r[4] = {0, 0, 0, 0};
  Frame('A').u8(pin);
  awaitReply(r, 4);
  if (adc2) ESP_ERROR_CHECK(adc_lock_release(unit));
  return r[0] | (r[1] << 8) | (r[2] << 16) | ((uint32_t)r[3] << 24);
}
uint32_t __wrap_analogReadMilliVolts(uint8_t pin) { return askMillivolts(pin); }
uint16_t __wrap_analogRead(uint8_t pin) {
  uint32_t mv = askMillivolts(pin); uint32_t full = (1u << adcBits) - 1;
  return mv >= 3300 ? full : (mv * full) / 3300;
}
void __wrap_analogReadResolution(uint8_t bits) { adcBits = bits; }
void __wrap_analogSetWidth(uint8_t bits) { adcBits = bits; }
void __wrap_analogSetAttenuation(int) {}
void __wrap_analogSetPinAttenuation(uint8_t, int) {}

#else
extern "C" uint16_t __real_analogRead(uint8_t pin);
extern "C" uint32_t __real_analogReadMilliVolts(uint8_t pin);
extern "C" void __real_analogReadResolution(uint8_t bits);
extern "C" void __real_analogSetAttenuation(adc_attenuation_t attenuation);
extern "C" void __real_analogSetPinAttenuation(uint8_t pin, adc_attenuation_t attenuation);
uint32_t __wrap_analogReadMilliVolts(uint8_t pin) { return __real_analogReadMilliVolts(pin); }
uint16_t __wrap_analogRead(uint8_t pin) { return __real_analogRead(pin); }
void __wrap_analogReadResolution(uint8_t bits) { __real_analogReadResolution(bits); }
void __wrap_analogSetAttenuation(adc_attenuation_t attenuation) { __real_analogSetAttenuation(attenuation); }
void __wrap_analogSetPinAttenuation(uint8_t pin, adc_attenuation_t attenuation) { __real_analogSetPinAttenuation(pin, attenuation); }
void __wrap_analogSetWidth(uint8_t) {}
#endif

/* ---------------- LEDC / analogWrite：按芯片 SOC_LEDC_* 硬件合同管通道与定时器，波形由主机按参数合成 ---------------- */
struct Pwm { uint32_t freq; uint32_t duty; uint8_t res; };
static const size_t PWM_PINS = 64;
static Pwm pwm[PWM_PINS];

#ifdef SOC_LEDC_SUPPORT_HS_MODE
static const uint8_t LEDC_GROUPS = 2;
#else
static const uint8_t LEDC_GROUPS = 1;
#endif
#ifdef SOC_LEDC_CHANNEL_NUM
static const uint8_t LEDC_CH_PER_GROUP = SOC_LEDC_CHANNEL_NUM;
#else
static const uint8_t LEDC_CH_PER_GROUP = 8;
#endif
#ifdef SOC_LEDC_TIMER_NUM
static const uint8_t LEDC_TIMERS_PER_GROUP = SOC_LEDC_TIMER_NUM;
#else
static const uint8_t LEDC_TIMERS_PER_GROUP = 4;
#endif
#ifdef SOC_LEDC_TIMER_BIT_WIDTH
static const uint8_t LEDC_MAX_RES = SOC_LEDC_TIMER_BIT_WIDTH;
#else
static const uint8_t LEDC_MAX_RES = 14;
#endif
static const uint8_t LEDC_TOTAL_CHANNELS = LEDC_GROUPS * LEDC_CH_PER_GROUP;
static const uint32_t ANALOG_DEFAULT_FREQ = 1000;
static const uint8_t ANALOG_DEFAULT_RES = 8;

struct LedcTimer { uint32_t freq; uint8_t res; uint8_t refCount; };
struct LedcChannel { bool used; uint8_t pin; uint8_t group; uint8_t timer; };
static portMUX_TYPE ledcMux = portMUX_INITIALIZER_UNLOCKED;
static LedcTimer ledcTimers[LEDC_GROUPS][LEDC_TIMERS_PER_GROUP];
static LedcChannel ledcChannels[LEDC_TOTAL_CHANNELS];
/* 0 = 未绑定；ch + 1 = 绑定到 LEDC 通道 ch */
static uint8_t pinLedcCh[PWM_PINS];
/* 按引脚记录的 analogWrite 配置；0 表示沿用默认值（1000 Hz / 8 位） */
static uint32_t analogPinFreq[PWM_PINS];
static uint8_t analogPinRes[PWM_PINS];

class LedcGuard {
  bool isr;
public:
  LedcGuard() : isr(xPortInIsrContext()) {
    if (isr) { portENTER_CRITICAL_ISR(&ledcMux); } else { portENTER_CRITICAL(&ledcMux); }
  }
  ~LedcGuard() {
    if (isr) { portEXIT_CRITICAL_ISR(&ledcMux); } else { portEXIT_CRITICAL(&ledcMux); }
  }
};

static void emitPwm(uint8_t pin, const Pwm &p) {
  if (pin >= PWM_PINS) return;
  ProtocolGuard guard;
  if (p.freq > 0) {
    pinMaskSet(periphPinMask, pin);
    Frame('W').u8(pin).u32(p.freq).u32(p.duty).u8(p.res);
  } else {
    { Frame('W').u8(pin).u32(p.freq).u32(p.duty).u8(p.res); }
    pinMaskClear(periphPinMask, pin);
  }
}
static bool ledcPinValid(uint8_t pin) {
  return pin < PWM_PINS && GPIO_IS_VALID_OUTPUT_GPIO((int)pin);
}
static bool ledcParamsValid(uint32_t freq, uint8_t res) {
  return freq > 0 && res >= 1 && res <= LEDC_MAX_RES;
}
/* 同组内优先复用 (freq, res) 相同的定时器，没有则分配空闲定时器；全满返回 -1 */
static int ledcFindTimerLocked(uint8_t group, uint32_t freq, uint8_t res) {
  int freeIdx = -1;
  for (uint8_t t = 0; t < LEDC_TIMERS_PER_GROUP; t++) {
    const LedcTimer &tm = ledcTimers[group][t];
    if (tm.refCount > 0) {
      if (tm.freq == freq && tm.res == res) return t;
    } else if (freeIdx < 0) {
      freeIdx = t;
    }
  }
  return freeIdx;
}
static void ledcReleaseChannelLocked(uint8_t ch) {
  LedcChannel &c = ledcChannels[ch];
  if (!c.used) return;
  LedcTimer &tm = ledcTimers[c.group][c.timer];
  if (tm.refCount > 0) {
    tm.refCount--;
    if (tm.refCount == 0) { tm.freq = 0; tm.res = 0; }
  }
  if (c.pin < PWM_PINS && pinLedcCh[c.pin] == ch + 1) pinLedcCh[c.pin] = 0;
  c = {false, 0, 0, 0};
}
static void ledcReleasePinSilent(uint8_t pin) {
  if (pin >= PWM_PINS) return;
  LedcGuard guard;
  if (!pinLedcCh[pin]) return;
  ledcReleaseChannelLocked(pinLedcCh[pin] - 1);
  pwm[pin] = {0, 0, 0};
}
static bool ledcBindChannel(uint8_t pin, uint32_t freq, uint8_t res, uint8_t channel, uint32_t initialDuty) {
  if (!ledcPinValid(pin) || !ledcParamsValid(freq, res) || channel >= LEDC_TOTAL_CHANNELS) return false;
  Pwm snapshot = {freq, initialDuty, res};
  {
    LedcGuard guard;
    if (ledcChannels[channel].used && ledcChannels[channel].pin != pin) return false;
    const uint8_t prev = pinLedcCh[pin];
    const bool hadPrev = prev > 0;
    const uint8_t prevCh = hadPrev ? (uint8_t)(prev - 1) : 0;
    LedcChannel savedCh = {};
    LedcTimer savedTm = {};
    if (hadPrev) {
      savedCh = ledcChannels[prevCh];
      savedTm = ledcTimers[savedCh.group][savedCh.timer];
      ledcReleaseChannelLocked(prevCh);
    }
    const uint8_t group = channel / LEDC_CH_PER_GROUP;
    const int timer = ledcFindTimerLocked(group, freq, res);
    if (timer < 0) {
      if (hadPrev) {
        ledcChannels[prevCh] = savedCh;
        ledcTimers[savedCh.group][savedCh.timer] = savedTm;
        pinLedcCh[pin] = prevCh + 1;
      }
      return false;
    }
    LedcTimer &tm = ledcTimers[group][timer];
    if (tm.refCount == 0) { tm.freq = freq; tm.res = res; }
    tm.refCount++;
    ledcChannels[channel] = {true, pin, group, (uint8_t)timer};
    pinLedcCh[pin] = channel + 1;
    pwm[pin] = snapshot;
  }
  emitPwm(pin, snapshot);
  return true;
}
static bool ledcAttachAutoLocked(uint8_t pin, uint32_t freq, uint8_t res, uint32_t initialDuty, Pwm *out) {
  const uint8_t prev = pinLedcCh[pin];
  const bool hadPrev = prev > 0;
  const uint8_t prevCh = hadPrev ? (uint8_t)(prev - 1) : 0;
  LedcChannel savedCh = {};
  LedcTimer savedTm = {};
  if (hadPrev) {
    savedCh = ledcChannels[prevCh];
    savedTm = ledcTimers[savedCh.group][savedCh.timer];
    ledcReleaseChannelLocked(prevCh);
  }
  int pickedCh = -1;
  int pickedTimer = -1;
  uint8_t pickedGroup = 0;
  for (uint8_t g = 0; g < LEDC_GROUPS; g++) {
    int freeCh = -1;
    const uint8_t base = g * LEDC_CH_PER_GROUP;
    for (uint8_t offset = 0; offset < LEDC_CH_PER_GROUP; offset++) {
      if (!ledcChannels[base + offset].used) { freeCh = base + offset; break; }
    }
    if (freeCh < 0) continue;
    int timer = ledcFindTimerLocked(g, freq, res);
    if (timer < 0) continue;
    pickedCh = freeCh;
    pickedTimer = timer;
    pickedGroup = g;
    break;
  }
  if (pickedCh < 0) {
    if (hadPrev) {
      ledcChannels[prevCh] = savedCh;
      ledcTimers[savedCh.group][savedCh.timer] = savedTm;
      pinLedcCh[pin] = prevCh + 1;
    }
    return false;
  }
  LedcTimer &tm = ledcTimers[pickedGroup][pickedTimer];
  if (tm.refCount == 0) { tm.freq = freq; tm.res = res; }
  tm.refCount++;
  ledcChannels[pickedCh] = {true, pin, pickedGroup, (uint8_t)pickedTimer};
  pinLedcCh[pin] = (uint8_t)pickedCh + 1;
  Pwm snapshot = {freq, initialDuty, res};
  pwm[pin] = snapshot;
  if (out) *out = snapshot;
  return true;
}
static bool ledcAttachAuto(uint8_t pin, uint32_t freq, uint8_t res, uint32_t initialDuty) {
  if (!ledcPinValid(pin) || !ledcParamsValid(freq, res)) return false;
  Pwm snapshot = {};
  bool ok = false;
  {
    LedcGuard guard;
    ok = ledcAttachAutoLocked(pin, freq, res, initialDuty, &snapshot);
  }
  if (ok) emitPwm(pin, snapshot);
  return ok;
}
static uint32_t ledcUpdateTimer(uint8_t pin, uint32_t freq, uint8_t res, bool setDuty, uint32_t duty) {
  if (pin >= PWM_PINS || !ledcParamsValid(freq, res)) return 0;
  struct PwmEmit { uint8_t pin; Pwm p; } emits[LEDC_TOTAL_CHANNELS];
  size_t emitCount = 0;
  {
    LedcGuard guard;
    if (!pinLedcCh[pin]) return 0;
    const LedcChannel &c = ledcChannels[pinLedcCh[pin] - 1];
    ledcTimers[c.group][c.timer].freq = freq;
    ledcTimers[c.group][c.timer].res = res;
    for (uint8_t i = 0; i < LEDC_TOTAL_CHANNELS; i++) {
      if (ledcChannels[i].used && ledcChannels[i].group == c.group && ledcChannels[i].timer == c.timer) {
        uint8_t p = ledcChannels[i].pin;
        pwm[p].freq = freq;
        pwm[p].res = res;
        if (setDuty && p == pin) pwm[p].duty = duty;
        emits[emitCount++] = {p, pwm[p]};
      }
    }
  }
  for (size_t i = 0; i < emitCount; i++) emitPwm(emits[i].pin, emits[i].p);
  return freq;
}

bool __wrap_ledcAttach(uint8_t pin, uint32_t freq, uint8_t res) {
  return ledcAttachAuto(pin, freq, res, 0);
}
bool __wrap_ledcAttachChannel(uint8_t pin, uint32_t freq, uint8_t res, uint8_t channel) {
  return ledcBindChannel(pin, freq, res, channel, 0);
}
bool __wrap_ledcWrite(uint8_t pin, uint32_t duty) {
  if (pin >= PWM_PINS) return false;
  Pwm snapshot = {};
  {
    LedcGuard guard;
    if (!pinLedcCh[pin]) return false;
    pwm[pin].duty = duty;
    snapshot = pwm[pin];
  }
  emitPwm(pin, snapshot);
  return true;
}
bool __wrap_ledcWriteChannel(uint8_t channel, uint32_t duty) {
  if (channel >= LEDC_TOTAL_CHANNELS) return false;
  uint8_t pin = 0;
  Pwm snapshot = {};
  {
    LedcGuard guard;
    if (!ledcChannels[channel].used) return false;
    pin = ledcChannels[channel].pin;
    if (pin >= PWM_PINS || pinLedcCh[pin] != channel + 1) return false;
    pwm[pin].duty = duty;
    snapshot = pwm[pin];
  }
  emitPwm(pin, snapshot);
  return true;
}
uint32_t __wrap_ledcWriteTone(uint8_t pin, uint32_t freq) {
  if (pin >= PWM_PINS) return 0;
  if (!freq) {
    Pwm snapshot = {};
    {
      LedcGuard guard;
      if (!pinLedcCh[pin]) return 0;
      pwm[pin].duty = 0;
      snapshot = pwm[pin];
    }
    emitPwm(pin, snapshot);
    return 0;
  }
  return ledcUpdateTimer(pin, freq, 10, true, 512);
}
uint32_t __wrap_ledcWriteNote(uint8_t pin, int note, uint8_t octave) {
  static const uint16_t base[] = {4186, 4435, 4699, 4978, 5274, 5588, 5920, 6272, 6645, 7040, 7459, 7902};
  if (octave > 8 || note < 0 || note >= 12) return 0;
  return __wrap_ledcWriteTone(pin, base[note] / (1 << (8 - octave)));
}
uint32_t __wrap_ledcRead(uint8_t pin) {
  if (pin >= PWM_PINS) return 0;
  LedcGuard guard;
  return pinLedcCh[pin] ? pwm[pin].duty : 0;
}
uint32_t __wrap_ledcReadFreq(uint8_t pin) {
  if (pin >= PWM_PINS) return 0;
  LedcGuard guard;
  return pinLedcCh[pin] ? pwm[pin].freq : 0;
}
bool __wrap_ledcDetach(uint8_t pin) {
  if (pin >= PWM_PINS) return false;
  {
    LedcGuard guard;
    if (!pinLedcCh[pin]) return false;
    ledcReleaseChannelLocked(pinLedcCh[pin] - 1);
    pwm[pin] = {0, 0, 0};
  }
  emitPwm(pin, {0, 0, 0});
  return true;
}
uint32_t __wrap_ledcChangeFrequency(uint8_t pin, uint32_t freq, uint8_t res) {
  return ledcUpdateTimer(pin, freq, res, false, 0);
}
void __wrap_analogWrite(uint8_t pin, int value) {
  if (!ledcPinValid(pin)) return;
  const uint32_t duty = value < 0 ? 0u : (uint32_t)value;
  bool emit = false;
  Pwm snapshot = {};
  {
    LedcGuard guard;
    if (pinLedcCh[pin]) {
      pwm[pin].duty = duty;
      snapshot = pwm[pin];
      emit = true;
    } else {
      const uint32_t freq = analogPinFreq[pin] ? analogPinFreq[pin] : ANALOG_DEFAULT_FREQ;
      const uint8_t res = analogPinRes[pin] ? analogPinRes[pin] : ANALOG_DEFAULT_RES;
      if (ledcParamsValid(freq, res)) {
        emit = ledcAttachAutoLocked(pin, freq, res, duty, &snapshot);
      }
    }
  }
  if (emit) emitPwm(pin, snapshot);
}
void __wrap_analogWriteFrequency(uint8_t pin, uint32_t freq) {
  if (!ledcPinValid(pin) || freq == 0) return;
  bool emit = false;
  Pwm snapshot = {};
  {
    LedcGuard guard;
    if (!pinLedcCh[pin]) {
      analogPinFreq[pin] = freq;
    } else {
      const uint8_t res = analogPinRes[pin] ? analogPinRes[pin] : (pwm[pin].res ? pwm[pin].res : ANALOG_DEFAULT_RES);
      if (ledcParamsValid(freq, res) && ledcAttachAutoLocked(pin, freq, res, pwm[pin].duty, &snapshot)) {
        analogPinFreq[pin] = freq;
        emit = true;
      }
    }
  }
  if (emit) emitPwm(pin, snapshot);
}
void __wrap_analogWriteResolution(uint8_t pin, uint8_t bits) {
  if (!ledcPinValid(pin) || bits < 1 || bits > LEDC_MAX_RES) return;
  bool emit = false;
  Pwm snapshot = {};
  {
    LedcGuard guard;
    if (!pinLedcCh[pin]) {
      analogPinRes[pin] = bits;
    } else {
      const uint32_t freq = analogPinFreq[pin] ? analogPinFreq[pin] : (pwm[pin].freq ? pwm[pin].freq : ANALOG_DEFAULT_FREQ);
      if (ledcParamsValid(freq, bits) && ledcAttachAutoLocked(pin, freq, bits, pwm[pin].duty, &snapshot)) {
        analogPinRes[pin] = bits;
        emit = true;
      }
    }
  }
  if (emit) emitPwm(pin, snapshot);
}

/* ---------------- MCPWM（ESP-IDF 旧版 driver/mcpwm.h）：只记参数并按 LEDC 同一 W 帧上报，波形由主机合成 ----------------
 * ESP32Servo 3.x 在 ESP32-S3 上优先走 MCPWM（mcpwm_gpio_init / mcpwm_init / mcpwm_set_duty…）。模拟器没有 MCPWM 外设，
 * 原驱动写寄存器后得不到任何引脚波形，舵机永远收不到脉冲（固件在 attach 处也可能卡住）。这里按硬件语义接管：
 * 输出信号 MCPWMnA/B 是本单元第 n 个操作器（旧接口里与定时器 n 一一对应）的发生器 A/B；占空比按 duty_mode 0（高有效）/1（低有效）计。 */
#ifdef ITERB_SIM_LEGACY_MCPWM
static const int MCPWM_UNITS = 2, MCPWM_TIMERS = 3;
struct McpwmGen { int8_t pin; float duty; bool low; };
struct McpwmTimer { uint32_t freq; bool running; McpwmGen gen[2]; };
static McpwmTimer mcpwm[MCPWM_UNITS][MCPWM_TIMERS];
static bool mcpwmOk(int unit, int timer) { return unit >= 0 && unit < MCPWM_UNITS && timer >= 0 && timer < MCPWM_TIMERS; }
static void mcpwmReport(int unit, int timer, int g) {
  const McpwmTimer &t = mcpwm[unit][timer]; const McpwmGen &gen = t.gen[g];
  if (!gen.pin) return;
  uint8_t pin = gen.pin - 1;
  float high = gen.low ? 100.0f - gen.duty : gen.duty;
  if (high < 0) high = 0; if (high > 100) high = 100;
  pwm[pin] = {t.running ? t.freq : 0, (uint32_t)(high * 65535.0f / 100.0f + 0.5f), 16};
  emitPwm(pin, pwm[pin]);
}
static void mcpwmReportTimer(int unit, int timer) { mcpwmReport(unit, timer, 0); mcpwmReport(unit, timer, 1); }
esp_err_t __wrap_mcpwm_gpio_init(int unit, int signal, int gpio) {
  if (unit < 0 || unit >= MCPWM_UNITS || signal < 0 || signal > 5 || gpio < 0 || gpio >= (int)PWM_PINS || !GPIO_IS_VALID_OUTPUT_GPIO(gpio)) return ESP_ERR_INVALID_ARG;
  mcpwm[unit][signal / 2].gen[signal % 2].pin = gpio + 1;
  mcpwmReport(unit, signal / 2, signal % 2);
  return ESP_OK;
}
esp_err_t __wrap_mcpwm_init(int unit, int timer, const mcpwm_config_t *config) {
  if (!mcpwmOk(unit, timer) || !config) return ESP_ERR_INVALID_ARG;
  McpwmTimer &t = mcpwm[unit][timer];
  t.freq = config->frequency; t.running = true;
  t.gen[0].duty = config->cmpr_a; t.gen[1].duty = config->cmpr_b;
  t.gen[0].low = t.gen[1].low = config->duty_mode == MCPWM_DUTY_MODE_1;
  mcpwmReportTimer(unit, timer);
  return ESP_OK;
}
esp_err_t __wrap_mcpwm_set_frequency(int unit, int timer, uint32_t freq) {
  if (!mcpwmOk(unit, timer)) return ESP_ERR_INVALID_ARG;
  mcpwm[unit][timer].freq = freq;
  mcpwmReportTimer(unit, timer);
  return ESP_OK;
}
esp_err_t __wrap_mcpwm_set_duty(int unit, int timer, int gen, float duty) {
  if (!mcpwmOk(unit, timer) || gen < 0 || gen > 1) return ESP_ERR_INVALID_ARG;
  mcpwm[unit][timer].gen[gen].duty = duty;
  mcpwmReport(unit, timer, gen);
  return ESP_OK;
}
esp_err_t __wrap_mcpwm_set_duty_in_us(int unit, int timer, int gen, uint32_t us) {
  if (!mcpwmOk(unit, timer) || gen < 0 || gen > 1) return ESP_ERR_INVALID_ARG;
  return __wrap_mcpwm_set_duty(unit, timer, gen, (float)us * mcpwm[unit][timer].freq / 10000.0f);
}
esp_err_t __wrap_mcpwm_set_duty_type(int unit, int timer, int gen, int type) {
  if (!mcpwmOk(unit, timer) || gen < 0 || gen > 1) return ESP_ERR_INVALID_ARG;
  mcpwm[unit][timer].gen[gen].low = type == MCPWM_DUTY_MODE_1;
  mcpwmReport(unit, timer, gen);
  return ESP_OK;
}
esp_err_t __wrap_mcpwm_start(int unit, int timer) {
  if (!mcpwmOk(unit, timer)) return ESP_ERR_INVALID_ARG;
  mcpwm[unit][timer].running = true;
  mcpwmReportTimer(unit, timer);
  return ESP_OK;
}
esp_err_t __wrap_mcpwm_stop(int unit, int timer) {
  if (!mcpwmOk(unit, timer)) return ESP_ERR_INVALID_ARG;
  mcpwm[unit][timer].running = false;
  mcpwmReportTimer(unit, timer);
  return ESP_OK;
}
#endif

/* ---------------- RMT 发送：符号原样交主机展开成边沿（灯带走这里）；接收不支持，诚实返回失败 ---------------- */
static uint32_t rmtTick[PWM_PINS];
bool __wrap_rmtInit(int pin, int dir, int, uint32_t hz) {
  if (pin < 0 || pin >= (int)PWM_PINS || dir != RMT_TX_MODE) return false;
  rmtTick[pin] = hz;
  return true;
}
bool __wrap_rmtDeinit(int pin) {
  if (pin >= 0 && pin < (int)PWM_PINS) {
    ProtocolGuard guard;
    markPinSyncDirtyLocked();
    pinMaskClear(periphPinMask, (uint32_t)pin);
  }
  return true;
}
bool __wrap_rmtSetEOT(int, uint8_t) { return true; }
bool __wrap_rmtSetCarrier(int, bool, bool, uint32_t, float) { return true; }
bool __wrap_rmtTransmitCompleted(int) { return true; }
bool __wrap_rmtWrite(int pin, const uint32_t *data, size_t symbols, uint32_t) {
  if (pin < 0 || pin >= (int)PWM_PINS) return false;
  { ProtocolGuard guard; pinMaskSet(periphPinMask, (uint32_t)pin); }
  const size_t perFrame = CHUNK_BYTES / 4;
  for (size_t at = 0; at < symbols; at += perFrame) {
    size_t n = min(perFrame, symbols - at);
    Frame('R').u8(pin).u32(rmtTick[pin]).u8(at + n >= symbols ? 1 : 0).bytes(data + at, n * 4);
  }
  return true;
}
bool __wrap_rmtWriteAsync(int pin, const uint32_t *data, size_t symbols) { return __wrap_rmtWrite(pin, data, symbols, 0); }

/* ---------------- IDF RMT 发送（driver/rmt_tx.h，FastLED 走这里）：通道与编码器都是替身自己的对象，不碰外设；
 *  用户的组合编码器照常运行，叶子编码器把符号交给主机，字节编码器只传位型与原始字节，线上省 32 倍 ---------------- */
struct SimRmtChannel { int pin; uint32_t hz; rmt_tx_done_callback_t done; void *user; uint64_t ticks; size_t symbols; };
struct SimBytesEncoder { rmt_encoder_t base; rmt_symbol_word_t bit0; rmt_symbol_word_t bit1; bool msb; };

static SimRmtChannel *simChannel(rmt_channel_handle_t handle) { return reinterpret_cast<SimRmtChannel *>(handle); }
static inline uint32_t symbolTicks(rmt_symbol_word_t s) { return s.duration0 + s.duration1; }

static void accountBytes(SimRmtChannel *ch, const SimBytesEncoder *enc, const uint8_t *data, size_t n) {
  uint32_t ones = 0;
  for (size_t i = 0; i < n; i++) ones += __builtin_popcount(data[i]);
  ch->ticks += (uint64_t)ones * symbolTicks(enc->bit1) + (uint64_t)(n * 8 - ones) * symbolTicks(enc->bit0);
  ch->symbols += n * 8;
}

static size_t encodeBytes(rmt_encoder_t *encoder, rmt_channel_handle_t handle, const void *data, size_t size, rmt_encode_state_t *state) {
  SimBytesEncoder *enc = reinterpret_cast<SimBytesEncoder *>(encoder); SimRmtChannel *ch = simChannel(handle);
  const uint8_t *p = static_cast<const uint8_t *>(data);
  accountBytes(ch, enc, p, size);
  for (size_t at = 0; at < size; at += CHUNK_BYTES) {
    Frame('B').u8(ch->pin).u32(enc->bit0.val).u32(enc->bit1.val).u8(enc->msb).bytes(p + at, min(CHUNK_BYTES, size - at));
  }
  *state = RMT_ENCODING_COMPLETE;
  return size * 8;
}

static size_t encodeCopy(rmt_encoder_t *, rmt_channel_handle_t handle, const void *data, size_t size, rmt_encode_state_t *state) {
  SimRmtChannel *ch = simChannel(handle); const rmt_symbol_word_t *symbols = static_cast<const rmt_symbol_word_t *>(data);
  size_t count = size / sizeof(rmt_symbol_word_t); const size_t perFrame = CHUNK_BYTES / sizeof(rmt_symbol_word_t);
  for (size_t i = 0; i < count; i++) ch->ticks += symbolTicks(symbols[i]);
  ch->symbols += count;
  for (size_t at = 0; at < count; at += perFrame) {
    Frame('R').u8(ch->pin).u32(ch->hz).u8(0).bytes(symbols + at, min(perFrame, count - at) * sizeof(rmt_symbol_word_t));
  }
  *state = RMT_ENCODING_COMPLETE;
  return count;
}

static esp_err_t encoderReset(rmt_encoder_t *) { return ESP_OK; }
static esp_err_t encoderDelete(rmt_encoder_t *encoder) { free(encoder); return ESP_OK; }

esp_err_t __wrap_rmt_new_tx_channel(const rmt_tx_channel_config_t *cfg, rmt_channel_handle_t *ret) {
  if (cfg->flags.invert_out) return ESP_ERR_NOT_SUPPORTED;
  SimRmtChannel *ch = static_cast<SimRmtChannel *>(calloc(1, sizeof(SimRmtChannel)));
  if (!ch) return ESP_ERR_NO_MEM;
  ch->pin = cfg->gpio_num; ch->hz = cfg->resolution_hz;
  *ret = reinterpret_cast<rmt_channel_handle_t>(ch);
  return ESP_OK;
}
esp_err_t __wrap_rmt_del_channel(rmt_channel_handle_t handle) {
  SimRmtChannel *ch = simChannel(handle);
  if (ch && ch->pin >= 0 && ch->pin < (int)PWM_PINS) {
    ProtocolGuard guard;
    markPinSyncDirtyLocked();
    pinMaskClear(periphPinMask, (uint32_t)ch->pin);
  }
  free(ch);
  return ESP_OK;
}
esp_err_t __wrap_rmt_enable(rmt_channel_handle_t) { return ESP_OK; }
esp_err_t __wrap_rmt_disable(rmt_channel_handle_t) { return ESP_OK; }
esp_err_t __wrap_rmt_tx_register_event_callbacks(rmt_channel_handle_t handle, const rmt_tx_event_callbacks_t *cbs, void *user) {
  simChannel(handle)->done = cbs->on_trans_done; simChannel(handle)->user = user;
  return ESP_OK;
}
esp_err_t __wrap_rmt_new_bytes_encoder(const rmt_bytes_encoder_config_t *cfg, rmt_encoder_handle_t *ret) {
  SimBytesEncoder *enc = static_cast<SimBytesEncoder *>(calloc(1, sizeof(SimBytesEncoder)));
  if (!enc) return ESP_ERR_NO_MEM;
  enc->base.encode = encodeBytes; enc->base.reset = encoderReset; enc->base.del = encoderDelete;
  enc->bit0 = cfg->bit0; enc->bit1 = cfg->bit1; enc->msb = cfg->flags.msb_first;
  *ret = &enc->base;
  return ESP_OK;
}
esp_err_t __wrap_rmt_bytes_encoder_update_config(rmt_encoder_handle_t handle, const rmt_bytes_encoder_config_t *cfg) {
  SimBytesEncoder *enc = reinterpret_cast<SimBytesEncoder *>(handle);
  enc->bit0 = cfg->bit0; enc->bit1 = cfg->bit1; enc->msb = cfg->flags.msb_first;
  return ESP_OK;
}
esp_err_t __wrap_rmt_new_copy_encoder(const rmt_copy_encoder_config_t *, rmt_encoder_handle_t *ret) {
  rmt_encoder_t *enc = static_cast<rmt_encoder_t *>(calloc(1, sizeof(rmt_encoder_t)));
  if (!enc) return ESP_ERR_NO_MEM;
  enc->encode = encodeCopy; enc->reset = encoderReset; enc->del = encoderDelete;
  *ret = enc;
  return ESP_OK;
}
esp_err_t __wrap_rmt_del_encoder(rmt_encoder_handle_t enc) { return enc->del(enc); }
esp_err_t __wrap_rmt_encoder_reset(rmt_encoder_handle_t enc) { return enc->reset(enc); }

/* 一次发送：循环调用户编码器直到 COMPLETE，再发结束帧；按波形时长真实占用时间，固件不会比灯带快；结束回调在调用者任务里触发。
 * 经典 ESP32 已迁入受控时钟 esp-emu，与 C3/S3 相同按固件虚拟时间 waitMicros 等待波形放完，不再需要墙钟主机确认（RMT_END_ACK）。 */
static const bool RMT_HOST_PACED = false;
static const uint8_t RMT_END = 1, RMT_END_ACK = 2;
esp_err_t __wrap_rmt_transmit(rmt_channel_handle_t handle, rmt_encoder_handle_t enc, const void *payload, size_t size, const rmt_transmit_config_t *cfg) {
  if (cfg->loop_count) return ESP_ERR_NOT_SUPPORTED;
  SimRmtChannel *ch = simChannel(handle);
  if (ch->pin >= 0 && ch->pin < (int)PWM_PINS) { ProtocolGuard guard; pinMaskSet(periphPinMask, (uint32_t)ch->pin); }
  {
    Call call; rmt_encode_state_t state = RMT_ENCODING_RESET;
    ch->ticks = 0; ch->symbols = 0;
    for (size_t step = 0; !(state & RMT_ENCODING_COMPLETE); step++) {
      enc->encode(enc, handle, payload, size, &state);
      if (step > size + 4) return ESP_ERR_INVALID_STATE;
    }
    enc->reset(enc);
    Frame('R').u8(ch->pin).u32(ch->hz).u8(RMT_HOST_PACED ? RMT_END | RMT_END_ACK : RMT_END);
    if (RMT_HOST_PACED) { uint8_t ended = 0; awaitReply(&ended, 1); }
  }
  if (!RMT_HOST_PACED) waitMicros(ch->ticks * 1000000ULL / ch->hz);
  rmt_tx_done_event_data_t done = {ch->symbols};
  if (ch->done) ch->done(handle, &done, ch->user);
  return ESP_OK;
}
esp_err_t __wrap_rmt_tx_wait_all_done(rmt_channel_handle_t, int) { return ESP_OK; }

/* ---------------- I2C 主机：事务级交给主机总线，状态与读回数据都是主机设备模型给的 ---------------- */
/* NACK 时真 HAL 的返回值（IDF 5.5 esp_driver_i2c/i2c_master.c）：只发地址的探测（i2cWrite 长度 0 → i2c_master_probe）
 * 收到 NACK 返回 ESP_ERR_NOT_FOUND（Wire.endTransmission 报 2）；带数据的写、读、写后读（i2c_master_transmit / receive /
 * transmit_receive）地址头或数据字节 NACK 都是状态不为 DONE → ESP_ERR_INVALID_STATE（endTransmission 报 4，requestFrom 读回 0 字节） */
static const esp_err_t I2C_PROBE_NACK = ESP_ERR_NOT_FOUND;
static const esp_err_t I2C_TRANSFER_NACK = ESP_ERR_INVALID_STATE;
static bool i2cReady[4];
/* 总线时钟：i2cInit 给的频率（0 = 标准模式 100 kHz，与真 HAL 相同），Wire.setClock 改它；事务按它占用固件时间 */
static const uint32_t I2C_DEFAULT_HZ = 100000;
static uint32_t i2cHz[4] = {I2C_DEFAULT_HZ, I2C_DEFAULT_HZ, I2C_DEFAULT_HZ, I2C_DEFAULT_HZ};
esp_err_t __wrap_i2cInit(uint8_t num, int8_t sda, int8_t scl, uint32_t hz) {
  if (num < 4) { i2cReady[num] = true; i2cHz[num] = hz ? hz : I2C_DEFAULT_HZ; }
  Frame('I').u8(num).u8(sda).u8(scl);
  return ESP_OK;
}
esp_err_t __wrap_i2cDeinit(uint8_t num) { if (num < 4) i2cReady[num] = false; return ESP_OK; }
bool __wrap_i2cIsInit(uint8_t num) { return num < 4 && i2cReady[num]; }
esp_err_t __wrap_i2cSetClock(uint8_t num, uint32_t hz) { if (num < 4 && hz) i2cHz[num] = hz; return ESP_OK; }
esp_err_t __wrap_i2cGetClock(uint8_t num, uint32_t *hz) { *hz = num < 4 ? i2cHz[num] : I2C_DEFAULT_HZ; return ESP_OK; }
esp_err_t __wrap_i2cFlush(uint8_t) { return ESP_OK; }

/* 一次事务在线上的 SCL 周期数：起始 1 + 每个字节 9（8 位 + 应答位）+ 停止 1；写后读多一次重复起始与地址头。
 * 地址头无应答时事务到此为止（按第一个地址头算）；数据字节无应答时到那个字节为止（sent = 已上线的数据字节数） */
static uint32_t i2cClocks(size_t wn, size_t rn, bool acked, size_t sent) {
  if (!acked) return 1 + 9 * (1 + sent) + 1;
  uint32_t clocks = 1 + 9 * (1 + wn) + 1;
  if (rn) clocks += wn ? 1 + 9 * (1 + rn) : 9 * rn;
  return clocks;
}

/* 事务交给主机总线（状态与读回数据都来自主机设备模型），固件时间按总线时钟占用这次事务在线上的时长：
 * 主机往返本身只到模拟器的下一个网格点（readRxByte），短于线上时长时补足到线上时长，与真 Wire 阻塞到事务结束一致 */
static esp_err_t i2cExchange(char op, uint8_t num, uint16_t addr, const uint8_t *w, size_t wn, uint8_t *r, size_t rn, size_t *got) {
  int64_t start = esp_timer_get_time();
  bool acked; size_t sent = 0;
  {
    Call call; static uint8_t reply[CHUNK_BYTES + 1];
    { Frame f(op); f.u8(num).u16(addr).u16(rn).bytes(w, wn); }
    /* 回复：[0, 读回…] 成功；[1] 地址头无应答；[2, n 低, n 高] 第 n 个数据字节无应答、事务中止 */
    size_t n = awaitReply(reply, rn + 1 > 3 ? rn + 1 : 3);
    acked = n != 0 && reply[0] == 0;
    if (n >= 3 && reply[0] == 2) sent = reply[1] | (reply[2] << 8);
    if (acked && r) memcpy(r, reply + 1, n - 1);
    if (acked && got) *got = n - 1;
  }
  /* 占用线上时长时不持主机调用锁：别的任务的 GPIO 读取等调用照常进行（真 Wire 只占自己的总线锁，调用者此刻仍持有它） */
  uint32_t hz = num < 4 ? i2cHz[num] : I2C_DEFAULT_HZ;
  holdUntil(start + ((uint64_t)i2cClocks(wn, rn, acked, sent) * 1000000ULL + hz - 1) / hz);
  return acked ? ESP_OK : (op == 'w' && wn == 0 ? I2C_PROBE_NACK : I2C_TRANSFER_NACK);
}
esp_err_t __wrap_i2cWrite(uint8_t num, uint16_t addr, const uint8_t *data, size_t n, uint32_t) { return i2cExchange('w', num, addr, data, n, nullptr, 0, nullptr); }
esp_err_t __wrap_i2cRead(uint8_t num, uint16_t addr, uint8_t *data, size_t n, uint32_t, size_t *got) { return i2cExchange('x', num, addr, nullptr, 0, data, n, got); }
esp_err_t __wrap_i2cWriteReadNonStop(uint8_t num, uint16_t addr, const uint8_t *w, size_t wn, uint8_t *r, size_t rn, uint32_t, size_t *got) { return i2cExchange('x', num, addr, w, wn, r, rn, got); }

/* ---------------- SPI 主机：总线对象只是占位，只写流式上报，读写同步等主机 ---------------- */
struct SpiState { int8_t mosi; int8_t miso; int8_t sck; bool lsb; uint8_t mode; };
static SpiState spiState[4];
static SpiState *spiActive = nullptr;
static SpiState *spiOf(void *spi) { return static_cast<SpiState *>(spi); }
/* 引脚与 SPI 模式（SPI_MODE0..3）整组上报；切到另一条 SPI 总线或模式变化时立即上报，单总线逐事务 beginTransaction 不多发帧 */
static void reportSpiPins(SpiState *s) {
  ProtocolGuard guard;
  Frame('S').u8(s->mosi).u8(s->miso).u8(s->sck).u8(s->mode);
  spiActive = s;
}
static void ensureSpiActive(SpiState *s) {
  if (spiActive != s) reportSpiPins(s);
}
static void setSpiMode(SpiState *s, uint8_t mode) {
  mode &= 3;
  if (s->mode == mode && spiActive == s) { return; }
  s->mode = mode;
  reportSpiPins(s);
}
static uint8_t reverse8(uint8_t b) { b = (b >> 4) | (b << 4); b = ((b & 0xcc) >> 2) | ((b & 0x33) << 2); return ((b & 0xaa) >> 1) | ((b & 0x55) << 1); }

static void spiSend(void *spi, const uint8_t *data, size_t n) {
  SpiState *s = spiOf(spi);
  ensureSpiActive(s);
  bool lsb = s->lsb;
  if (n && n <= sizeof(spiBatchWord)) {
    ProtocolGuard guard;
    if (spiBatchBus == spi) {
      uint8_t word[4];
      for (size_t i = 0; i < n; i++) word[i] = lsb ? reverse8(data[i]) : data[i];
      if (spiBatchCount && (spiBatchWidth != n || memcmp(spiBatchWord, word, n))) flushSpiWrites();
      memcpy(spiBatchWord, word, n); spiBatchWidth = n;
      if (++spiBatchCount == UINT16_MAX) flushSpiWritesSlow();
      else markPinSyncDirtyLocked();
      return;
    }
  }
  while (n) {
    size_t take = min(CHUNK_BYTES, n);
    Frame f('s');
    for (size_t i = 0; i < take; i++) f.u8(lsb ? reverse8(data[i]) : data[i]);
    data += take; n -= take;
  }
}

static void spiExchange(void *spi, const uint8_t *in, uint8_t *out, size_t n) {
  SpiState *s = spiOf(spi);
  ensureSpiActive(s);
  // No MISO is attached: writes still reach devices, reads have the same floating 0xff result.
  // Do not round-trip through the UART/RTOS for every write-only pixel.
  if (s->miso < 0) {
    if (in) spiSend(spi, in, n);
    else {
      uint8_t ones[CHUNK_BYTES]; memset(ones, 0xff, sizeof(ones));
      for (size_t left = n; left; ) {
        size_t take = min(left, CHUNK_BYTES);
        spiSend(spi, ones, take); left -= take;
      }
    }
    if (out) memset(out, 0xff, n);
    return;
  }
  Call call; bool lsb = spiOf(spi)->lsb;
  while (n) {
    size_t take = min(CHUNK_BYTES, n); uint8_t reply[CHUNK_BYTES];
    {
      Frame f('t');
      for (size_t i = 0; i < take; i++) { uint8_t b = in ? in[i] : 0xff; f.u8(lsb ? reverse8(b) : b); }
    }
    size_t got = awaitReply(reply, take);
    if (out) for (size_t i = 0; i < take; i++) { uint8_t b = i < got ? reply[i] : 0xff; out[i] = lsb ? reverse8(b) : b; }
    if (in) in += take;
    if (out) out += take;
    n -= take;
  }
}
static uint32_t spiValue(void *spi, uint32_t value, size_t width) {
  uint8_t b[4]; uint32_t r = 0;
  for (size_t i = 0; i < width; i++) b[i] = value >> (8 * (width - 1 - i));
  spiExchange(spi, b, b, width);
  for (size_t i = 0; i < width; i++) r = (r << 8) | b[i];
  return r;
}
static void spiPut(void *spi, uint32_t value, size_t width) {
  uint8_t b[4];
  for (size_t i = 0; i < width; i++) b[i] = value >> (8 * (width - 1 - i));
  spiSend(spi, b, width);
}

void *__wrap_spiStartBus(uint8_t num, uint32_t, uint8_t mode, uint8_t order) {
  SpiState *s = &spiState[num & 3];
  if (spiActive == s) spiActive = nullptr;
  s->mosi = s->miso = s->sck = -1; s->lsb = order == 0; s->mode = mode & 3;
  return s;
}
void __wrap_spiStopBus(void *) {}
bool __wrap_spiAttachSCK(void *spi, int8_t pin) { spiOf(spi)->sck = pin; reportSpiPins(spiOf(spi)); return true; }
bool __wrap_spiAttachMISO(void *spi, int8_t pin) { spiOf(spi)->miso = pin; reportSpiPins(spiOf(spi)); return true; }
bool __wrap_spiAttachMOSI(void *spi, int8_t pin) { spiOf(spi)->mosi = pin; reportSpiPins(spiOf(spi)); return true; }
bool __wrap_spiDetachSCK(void *) { return true; }
bool __wrap_spiDetachMISO(void *) { return true; }
bool __wrap_spiDetachMOSI(void *) { return true; }
bool __wrap_spiAttachSS(void *, uint8_t, int8_t) { return true; }
bool __wrap_spiDetachSS(void *, int8_t) { return true; }
void __wrap_spiSSEnable(void *) {}
void __wrap_spiSSDisable(void *) {}
void __wrap_spiSSInvert(void *, bool) {}
void __wrap_spiSetClockDiv(void *, uint32_t) {}
uint32_t __wrap_spiGetClockDiv(void *) { return 0; }
void __wrap_spiSetDataMode(void *spi, uint8_t mode) { setSpiMode(spiOf(spi), mode); }
void __wrap_spiSetBitOrder(void *spi, uint8_t order) { spiOf(spi)->lsb = order == 0; }
void __wrap_spiTransaction(void *spi, uint32_t, uint8_t mode, uint8_t order) { ProtocolGuard guard; flushSpiWrites(); setSpiMode(spiOf(spi), mode); spiOf(spi)->lsb = order == 0; spiBatchBus = spi; }
void __wrap_spiSimpleTransaction(void *spi) { ProtocolGuard guard; flushSpiWrites(); ensureSpiActive(spiOf(spi)); spiBatchBus = spi; }
void __wrap_spiEndTransaction(void *spi) { ProtocolGuard guard; flushSpiWrites(); if (spiBatchBus == spi) spiBatchBus = nullptr; }
void __wrap_spiWriteByte(void *spi, uint8_t v) { spiPut(spi, v, 1); }
void __wrap_spiWriteByteNL(void *spi, uint8_t v) { spiPut(spi, v, 1); }
void __wrap_spiWriteWord(void *spi, uint16_t v) { spiPut(spi, v, 2); }
void __wrap_spiWriteShortNL(void *spi, uint16_t v) { spiPut(spi, v, 2); }
void __wrap_spiWriteLong(void *spi, uint32_t v) { spiPut(spi, v, 4); }
void __wrap_spiWriteLongNL(void *spi, uint32_t v) { spiPut(spi, v, 4); }
void __wrap_spiWriteNL(void *spi, const void *data, uint32_t n) { spiSend(spi, static_cast<const uint8_t *>(data), n); }
/* 像素数组是小端 uint16，线上高字节先走 */
void __wrap_spiWritePixelsNL(void *spi, const void *data, uint32_t n) {
  const uint8_t *p = static_cast<const uint8_t *>(data); uint8_t swapped[2];
  for (uint32_t i = 0; i + 1 < n; i += 2) { swapped[0] = p[i + 1]; swapped[1] = p[i]; spiSend(spi, swapped, 2); }
}
uint8_t __wrap_spiTransferByte(void *spi, uint8_t v) { return spiValue(spi, v, 1); }
uint8_t __wrap_spiTransferByteNL(void *spi, uint8_t v) { return spiValue(spi, v, 1); }
uint16_t __wrap_spiTransferWord(void *spi, uint16_t v) { return spiValue(spi, v, 2); }
uint16_t __wrap_spiTransferShortNL(void *spi, uint16_t v) { return spiValue(spi, v, 2); }
uint32_t __wrap_spiTransferLong(void *spi, uint32_t v) { return spiValue(spi, v, 4); }
uint32_t __wrap_spiTransferLongNL(void *spi, uint32_t v) { return spiValue(spi, v, 4); }
void __wrap_spiTransferBytes(void *spi, const uint8_t *in, uint8_t *out, uint32_t n) { spiExchange(spi, in, out, n); }
void __wrap_spiTransferBytesNL(void *spi, const void *in, uint8_t *out, uint32_t n) { spiExchange(spi, static_cast<const uint8_t *>(in), out, n); }
void __wrap_spiTransferBits(void *spi, uint32_t in, uint32_t *out, uint8_t bits) { uint32_t r = spiValue(spi, in, (bits + 7) / 8); if (out) *out = r; }
void __wrap_spiTransferBitsNL(void *spi, uint32_t in, uint32_t *out, uint8_t bits) { uint32_t r = spiValue(spi, in, (bits + 7) / 8); if (out) *out = r; }

/* ---------------- I2S 标准模式：通道只是占位，配置上报，样本走行协议；按采样率真实节拍，固件不会写得比功放快 ----------------
 *  这里是实现；IDF 入口的 __wrap_ 在按需链接单元 esp32_shim_i2s.cpp 里，只在固件引用了新版 I2S 驱动时才链进来（理由见那个文件）。
 *  没链进来时这些函数没人引用，--gc-sections 去掉它们；通道状态留在本文件。
 *  节拍按 IDF 的通道状态机：enable 起 DMA 按采样率不停地搬数（BCLK/WS 从此有时钟，M 帧告诉主机），disable 停；
 *  读第 n 个字节要等到它被时钟送进来的时刻 start + n / 字节率（字节率 = 采样率 × 每帧字节），读晚了 DMA 环里最多存 dma_desc_num × dma_frame_num 帧，更早的被覆盖；
 *  写同样按字节在线上的时刻排，写完的数据要放完才返回（主机在写入时就收到样本，不另建 DMA 环的提前量）。
 *  以前每次调用按 bytes×1000/字节率 取整毫秒等待，单个采样的读写取整成 0，800 个 8 kHz 采样 20 ms 就读完（实物 100 ms）；enable 不记时刻、BCLK 不报，主机看不到时钟在不在。 */
struct I2sChannel {
  bool tx; bool ready; bool running; uint32_t rate; uint32_t bytesPerFrame; uint32_t ringFrames; int8_t bclk; int8_t ws;
  int64_t startUs; uint64_t bytes;
};
static I2sChannel i2sChannels[2];

static void i2sNew(I2sChannel *ch, bool tx, const i2s_chan_config_t *cfg) {
  *ch = {}; ch->tx = tx; ch->ringFrames = cfg ? cfg->dma_desc_num * cfg->dma_frame_num : 0;
}
esp_err_t iterb_i2s_new_channel(const i2s_chan_config_t *cfg, i2s_chan_handle_t *tx, i2s_chan_handle_t *rx) {
  if (tx) { i2sNew(&i2sChannels[0], true, cfg); *tx = reinterpret_cast<i2s_chan_handle_t>(&i2sChannels[0]); }
  if (rx) { i2sNew(&i2sChannels[1], false, cfg); *rx = reinterpret_cast<i2s_chan_handle_t>(&i2sChannels[1]); }
  return ESP_OK;
}
esp_err_t iterb_i2s_channel_init_std_mode(i2s_chan_handle_t handle, const i2s_std_config_t *cfg) {
  I2sChannel *ch = reinterpret_cast<I2sChannel *>(handle);
  if (ch->running) return ESP_ERR_INVALID_STATE;
  uint32_t bits = cfg->slot_cfg.data_bit_width; uint32_t channels = cfg->slot_cfg.slot_mode == I2S_SLOT_MODE_MONO ? 1 : 2;
  /* 标准模式一帧总是两个声道槽（单声道只是只存一路）；槽宽 AUTO = 数据位宽 */
  uint32_t slotBits = cfg->slot_cfg.slot_bit_width == I2S_SLOT_BIT_WIDTH_AUTO ? bits : (uint32_t)cfg->slot_cfg.slot_bit_width;
  ch->rate = cfg->clk_cfg.sample_rate_hz; ch->bytesPerFrame = (bits / 8) * channels; ch->bclk = cfg->gpio_cfg.bclk; ch->ws = cfg->gpio_cfg.ws; ch->ready = true;
  Frame('N').u8(ch->tx).u8(ch->bclk).u8(ch->ws).u32(ch->rate).u8(bits).u8(channels).u8(slotBits);
  return ESP_OK;
}
esp_err_t iterb_i2s_channel_enable(i2s_chan_handle_t handle) {
  I2sChannel *ch = reinterpret_cast<I2sChannel *>(handle);
  if (!ch->ready || ch->running) return ESP_ERR_INVALID_STATE;
  ch->running = true; ch->startUs = esp_timer_get_time(); ch->bytes = 0;
  Frame('M').u8(ch->tx).u8(ch->bclk).u8(ch->ws).u8(1);
  return ESP_OK;
}
esp_err_t iterb_i2s_channel_disable(i2s_chan_handle_t handle) {
  I2sChannel *ch = reinterpret_cast<I2sChannel *>(handle);
  if (!ch->running) return ESP_ERR_INVALID_STATE;
  ch->running = false;
  Frame('M').u8(ch->tx).u8(ch->bclk).u8(ch->ws).u8(0);
  return ESP_OK;
}
esp_err_t iterb_i2s_del_channel(i2s_chan_handle_t handle) {
  I2sChannel *ch = reinterpret_cast<I2sChannel *>(handle);
  if (ch->running) return ESP_ERR_INVALID_STATE;
  ch->ready = false;
  return ESP_OK;
}

/* 第 n 个字节被时钟搬完的时刻；n 字节在 t 时刻以前已搬完的字节数 */
static int64_t i2sByteUs(const I2sChannel *ch, uint64_t n) { return ch->startUs + (int64_t)((n * 1000000ULL + (uint64_t)ch->rate * ch->bytesPerFrame - 1) / ((uint64_t)ch->rate * ch->bytesPerFrame)); }
static uint64_t i2sClocked(const I2sChannel *ch, int64_t us) { return us <= ch->startUs ? 0 : ((uint64_t)(us - ch->startUs) * ch->rate * ch->bytesPerFrame) / 1000000ULL; }
/* 等到 n 字节搬完；超时（timeout_ms，portMAX_DELAY 为不限）先到就停在超时处，返回这时已搬完的字节数 */
static uint64_t i2sAwait(const I2sChannel *ch, uint64_t n, uint32_t timeoutMs) {
  const int64_t due = i2sByteUs(ch, n);
  if (timeoutMs != portMAX_DELAY) {
    const int64_t limit = esp_timer_get_time() + (int64_t)timeoutMs * 1000;
    if (due > limit) { holdUntil(limit); return i2sClocked(ch, limit); }
  }
  holdUntil(due);
  return n;
}

esp_err_t iterb_i2s_channel_write(i2s_chan_handle_t handle, const void *src, size_t size, size_t *written, uint32_t timeoutMs) {
  I2sChannel *ch = reinterpret_cast<I2sChannel *>(handle); const uint8_t *p = static_cast<const uint8_t *>(src);
  if (written) *written = 0;
  if (!ch->tx || !ch->running || !ch->rate || !ch->bytesPerFrame) return ESP_ERR_INVALID_STATE;
  /* 线上空着（固件写晚了）时从现在接着放 */
  const uint64_t now = i2sClocked(ch, esp_timer_get_time());
  if (ch->bytes < now) ch->bytes = now;
  size_t left = size;
  while (left) {
    size_t take = min(CHUNK_BYTES, left);
    Frame('O').u8(ch->bclk).u8(ch->ws).bytes(p, take);
    p += take; left -= take;
  }
  ch->bytes += size;
  const uint64_t done = i2sAwait(ch, ch->bytes, timeoutMs);
  /* 超时：没放完的字节算没写进去 */
  if (written) *written = ch->bytes - done >= size ? 0 : size - (size_t)(ch->bytes - done);
  return done < ch->bytes ? ESP_ERR_TIMEOUT : ESP_OK;
}
esp_err_t iterb_i2s_channel_read(i2s_chan_handle_t handle, void *dest, size_t size, size_t *got, uint32_t timeoutMs) {
  I2sChannel *ch = reinterpret_cast<I2sChannel *>(handle); uint8_t *p = static_cast<uint8_t *>(dest);
  if (got) *got = 0;
  if (ch->tx || !ch->running || !ch->rate || !ch->bytesPerFrame) return ESP_ERR_INVALID_STATE;
  /* 读晚了：DMA 环只留最近 ringFrames 帧，更早的已被覆盖 */
  const uint64_t ring = (uint64_t)ch->ringFrames * ch->bytesPerFrame; const uint64_t clocked = i2sClocked(ch, esp_timer_get_time());
  if (clocked > ring && ch->bytes < clocked - ring) ch->bytes = clocked - ring;
  const uint64_t done = i2sAwait(ch, ch->bytes + size, timeoutMs);
  const size_t n = done - ch->bytes >= size ? size : (size_t)(done - ch->bytes);
  ch->bytes += n;
  size_t left = n;
  while (left) {
    Call call; size_t take = min(CHUNK_BYTES, left);
    Frame('Q').u8(ch->bclk).u8(ch->ws).u16(take);
    size_t r = awaitReply(p, take);
    if (r < take) memset(p + r, 0, take - r);
    p += take; left -= take;
  }
  if (got) *got = n;
  return n < size ? ESP_ERR_TIMEOUT : ESP_OK;
}

#ifdef ITERB_SIM_VHCI
/* ---------------- BLE 控制器：协议栈保持真实，VHCI 这一层的 H4 包交给主机虚拟控制器；任务轮询主机取回事件 ---------------- */
static const esp_vhci_host_callback_t *vhciCallback = nullptr;
static esp_bt_controller_status_t btStatus = ESP_BT_CONTROLLER_STATUS_IDLE;
static const size_t HCI_MAX = 1024;

static void vhciPump(void *) {
  static uint8_t packet[HCI_MAX];
  for (;;) {
    size_t n;
    { Call call; Frame('h').u8(0); n = awaitReply(packet, HCI_MAX); }
    if (n && vhciCallback) { vhciCallback->notify_host_recv(packet, n); continue; }
    vTaskDelay(1);
  }
}
esp_err_t __wrap_esp_bt_controller_init(void *) { btStatus = ESP_BT_CONTROLLER_STATUS_INITED; return ESP_OK; }
esp_err_t __wrap_esp_bt_controller_deinit(void) { btStatus = ESP_BT_CONTROLLER_STATUS_IDLE; return ESP_OK; }
esp_err_t __wrap_esp_bt_controller_enable(int) { btStatus = ESP_BT_CONTROLLER_STATUS_ENABLED; return ESP_OK; }
esp_err_t __wrap_esp_bt_controller_disable(void) { btStatus = ESP_BT_CONTROLLER_STATUS_INITED; return ESP_OK; }
esp_bt_controller_status_t __wrap_esp_bt_controller_get_status(void) { return btStatus; }
bool __wrap_esp_vhci_host_check_send_available(void) { return true; }
void __wrap_esp_vhci_host_send_packet(uint8_t *data, uint16_t len) {
  size_t at = 0;
  while (at < len) {
    size_t take = min((size_t)CHUNK_BYTES, (size_t)(len - at));
    Frame('H').u8(at + take >= len ? 1 : 0).bytes(data + at, take);
    at += take;
  }
  if (vhciCallback && vhciCallback->notify_host_send_available) vhciCallback->notify_host_send_available();
}
esp_err_t __wrap_esp_vhci_host_register_callback(const esp_vhci_host_callback_t *callback) {
  bool first = !vhciCallback;
  vhciCallback = callback;
  if (first) xTaskCreate(vhciPump, "iterb-vhci", 4096, nullptr, 19, nullptr);
  return ESP_OK;
}
#elif defined(ITERB_SIM_HAS_BT)
/* ---------------- 没接通的芯片：控制器调用原样穿透；VHCI 符号这些芯片的协议栈不用，留空实现满足链接 ---------------- */
esp_err_t __real_esp_bt_controller_init(esp_bt_controller_config_t *cfg);
esp_err_t __real_esp_bt_controller_deinit(void);
esp_err_t __real_esp_bt_controller_enable(esp_bt_mode_t mode);
esp_err_t __real_esp_bt_controller_disable(void);
esp_bt_controller_status_t __real_esp_bt_controller_get_status(void);
esp_err_t __wrap_esp_bt_controller_init(esp_bt_controller_config_t *cfg) { return __real_esp_bt_controller_init(cfg); }
esp_err_t __wrap_esp_bt_controller_deinit(void) { return __real_esp_bt_controller_deinit(); }
esp_err_t __wrap_esp_bt_controller_enable(esp_bt_mode_t mode) { return __real_esp_bt_controller_enable(mode); }
esp_err_t __wrap_esp_bt_controller_disable(void) { return __real_esp_bt_controller_disable(); }
esp_bt_controller_status_t __wrap_esp_bt_controller_get_status(void) { return __real_esp_bt_controller_get_status(); }
bool __wrap_esp_vhci_host_check_send_available(void) { return false; }
void __wrap_esp_vhci_host_send_packet(uint8_t *, uint16_t) {}
esp_err_t __wrap_esp_vhci_host_register_callback(const void *) { return ESP_OK; }
#endif  // ITERB_SIM_VHCI

}  // extern "C"

/* ---------------- 屏上文字：Adafruit GFX / SSD1306 / U8g2 的接管与 RP2040 替身共用（帧经本替身的 UART0 行协议送达） ---------------- */
#include "../../firmware/iterb_text_hooks.h"

/* ---------------- 屏上文字：TFT_eSPI ----------------
 *  print/println/printf、drawString、drawCentreString/drawRightString、drawNumber、drawFloat 最终都经三个虚函数画字：
 *  drawChar(uniCode, x, y, font)（内置字库 1/2/4/6/7/8，字库 1 设了自由字体时画自由字体）、drawChar(x, y, c, color, bg, size)（GLCD 与自由字体的字形）、
 *  drawGlyph(code)（平滑字体）。这些虚调用和 TFT_eSPI 的虚表都在 TFT_eSPI.cpp 同一个翻译单元里，--wrap 换不到。
 *  因此接管构造函数：sketch 构造 TFT_eSPI 时引用的是完整对象构造函数 C1（_ZN8TFT_eSPIC1Ess，未定义引用，--wrap 换得到），
 *  替身在原位构造同布局的子类 IterbTftText（只覆写这三个虚函数、不加成员；基类构造用的是 C2，与 C1 同体），库内部的虚调用于是都先经过这里，
 *  照常调用库的原函数后上报。嵌套（drawChar 内部再调另一个 drawChar）只报最外层。
 *  看不见的：TFT_eSprite 在库内部构造（不经 C1），画进 sprite 的字不报（链接审计 tft-espi-sprite）；派生自 TFT_eSPI 的用户类走 C2，同样不报。
 *  坐标加上视口原点（_xDatum/_yDatum），即屏幕坐标。TFT_eSPI 直接写 SPI 寄存器，括号里没有总线流量，文字归不到具体的屏（devices 为空）。 */
#if defined(ITERB_SIM_TFT_ESPI)
static const uint8_t TFT_ANCHOR_TOP_LEFT = 0, TFT_ANCHOR_BASELINE = 1;
struct IterbTftText : TFT_eSPI {
  IterbTftText(int16_t w, int16_t h) : TFT_eSPI(w, h) {}
  using TFT_eSPI::drawChar;
  int16_t drawChar(uint16_t uniCode, int32_t x, int32_t y, uint8_t font) override;
  void drawChar(int32_t x, int32_t y, uint16_t c, uint32_t color, uint32_t bg, uint8_t size) override;
#ifdef SMOOTH_FONT
  void drawGlyph(uint16_t code) override;
#endif
  static uint8_t depth;
  void open() { if (!depth++) { Frame('[').u32(surfaceKey(this)); } }
  bool outermost() { return --depth == 0; }
  void report(uint16_t code, int32_t x, int32_t y, int32_t width, int32_t height, uint8_t scale, uint8_t anchor, uint32_t color) {
    Frame('E').u32(surfaceKey(this)).u16(code).u16((uint16_t)(x + _xDatum)).u16((uint16_t)(y + _yDatum)).u16((uint16_t)width).u16((uint16_t)height)
      .u8(scale).u8(anchor).u16((uint16_t)color);
  }
  /* 自由字体里这个字的步进；不在字体范围内为 0（库不画） */
  int32_t gfxAdvance(uint16_t c) {
#ifdef LOAD_GFXFF
    if (!gfxFont || c < pgm_read_word(&gfxFont->first) || c > pgm_read_word(&gfxFont->last)) { return 0; }
    const GFXglyph *glyph = &(((GFXglyph *)pgm_read_dword(&gfxFont->glyph))[c - pgm_read_word(&gfxFont->first)]);
    return pgm_read_byte(&glyph->xAdvance);
#else
    (void)c; return 0;
#endif
  }
  bool freeFont() const {
#ifdef LOAD_GFXFF
    return gfxFont != nullptr;
#else
    return false;
#endif
  }
  int32_t freeFontLine() const {
#ifdef LOAD_GFXFF
    return gfxFont ? pgm_read_byte(&gfxFont->yAdvance) : 8;
#else
    return 8;
#endif
  }
};
uint8_t IterbTftText::depth = 0;
static_assert(sizeof(IterbTftText) == sizeof(TFT_eSPI), "the takeover subclass must keep TFT_eSPI's layout");

/* 内置字库：返回值就是这个字的宽度；字库 1 设了自由字体时 y 是基线，其余是左上角 */
int16_t IterbTftText::drawChar(uint16_t uniCode, int32_t x, int32_t y, uint8_t font) {
  open();
  int16_t w = TFT_eSPI::drawChar(uniCode, x, y, font);
  if (outermost() && w > 0) {
    bool free = font == 1 && freeFont();
    report(uniCode, x, y, w, fontHeight(font), textsize, free ? TFT_ANCHOR_BASELINE : TFT_ANCHOR_TOP_LEFT, textcolor);
  }
  return w;
}

/* GLCD（6×8）或自由字体的一个字形：print 用自由字体时直接走这里 */
void IterbTftText::drawChar(int32_t x, int32_t y, uint16_t c, uint32_t color, uint32_t bg, uint8_t size) {
  open();
  TFT_eSPI::drawChar(x, y, c, color, bg, size);
  if (outermost()) {
    if (freeFont()) {
      int32_t advance = gfxAdvance(c);
      if (advance > 0) { report(c, x, y, advance * size, freeFontLine() * size, size, TFT_ANCHOR_BASELINE, color); }
    } else {
      report(c, x, y, 6 * size, 8 * size, size, TFT_ANCHOR_TOP_LEFT, color);
    }
  }
}

#ifdef SMOOTH_FONT
/* 平滑字体：从光标画，画完光标移到字后（可能先折行）；字在光标终点往回一个步进处，行高 yAdvance。换行与字体里没有的字不报 */
void IterbTftText::drawGlyph(uint16_t code) {
  uint16_t index = 0;
  bool found = code > 0x20 && fontLoaded && getUnicodeIndex(code, &index);
  open();
  TFT_eSPI::drawGlyph(code);
  if (outermost()) {
    if (code == 0x20 && fontLoaded) {
      report(code, cursor_x - gFont.spaceWidth, cursor_y, gFont.spaceWidth, gFont.yAdvance, 1, TFT_ANCHOR_TOP_LEFT, textcolor);
    } else if (found) {
      report(code, cursor_x - gxAdvance[index], cursor_y, gxAdvance[index], gFont.yAdvance, 1, TFT_ANCHOR_TOP_LEFT, textcolor);
    }
  }
}
#endif

/* 被接管对象的虚表指针（Itanium ABI：动态类的虚表指针在对象首字）；用来认出一个 TFT_eSPI 指针是不是被接管的屏，不依赖 RTTI */
static const void *iterbTftVptr = nullptr;
static bool isTakenOver(const TFT_eSPI *self) { return iterbTftVptr && *reinterpret_cast<const void *const *>(self) == iterbTftVptr; }

extern "C" {
/* 完整对象构造：原位构造同布局子类（基类部分由 TFT_eSPI 的构造函数照常完成），原函数不再单独调用 */
void __wrap__ZN8TFT_eSPIC1Ess(void *self, int16_t w, int16_t h) {
  new (self) IterbTftText(w, h);
  iterbTftVptr = *reinterpret_cast<const void *const *>(self);
}

/* 清屏：只有被接管的屏才报（sprite 也继承 fillScreen，但它不是屏） */
void __real__ZN8TFT_eSPI10fillScreenEm(TFT_eSPI *self, uint32_t color);
void __wrap__ZN8TFT_eSPI10fillScreenEm(TFT_eSPI *self, uint32_t color) {
  __real__ZN8TFT_eSPI10fillScreenEm(self, color);
  if (isTakenOver(self)) { Frame('K').u32(surfaceKey(self)).u8(TEXT_LIB_TFT_ESPI); }
}
}  // extern "C"
#endif

/* ------------------------------------------------------------------ *
 *  射频事实：固件交给 Wi-Fi 驱动的凭据（esp_wifi_set_config）与驱动自己发出的连接结果（默认事件循环上的 WIFI_EVENT / IP_EVENT）。
 *  只上报，不改变任何调用；关联本身仍由模拟器的射频模型完成。V 帧：种类 + 字段
 *    0 凭据：接口（0 STA / 1 AP）、认证方式（STA 为门槛 threshold.authmode，AP 为 authmode）、SSID 长度、SSID、口令长度、口令、
 *      与驱动当前配置相同（1 = SSID 与口令都没变：WiFi.begin() 不带参数时把 NVS 里存的配置原样交回，就是这种）
 *    1 STA 启动 · 2 已关联：信道、认证方式、SSID 长度、SSID · 3 断开：原因（u16）、RSSI、SSID 长度、SSID · 4 拿到 IP：4 字节（网络序）
 *    5 软 AP 启动 · 6 有站点连上软 AP：MAC · 7 软 AP 停止
 *  只在固件用了 Arduino WiFi 库时编译（WiFi.h 在 include 路径里 = 库发现选中了它）：__real_ 引用会让链接器从归档里取出 Wi-Fi 驱动的成员，
 *  哪怕 __wrap_ 随后被 --gc-sections 去掉，取出的成员也会带进 FreeRTOS 定时器任务等（实测 esp_periph 固件多出 prvTimerTask、wifi_init.c），所以不用 Wi-Fi 的固件不能有这段。
 *  不经 Arduino WiFi 库直接调 esp_wifi_* 的固件没有这段，结果里 radio.wifi 如实 observable: false（链接审计看 __wrap_esp_wifi_set_config 在不在 ELF 里）。
 *  事件基址按名字比较（ESP_EVENT_DEFINE_BASE(x) 定义的就是字符串 "x"），不引用 WIFI_EVENT / IP_EVENT 符号
 * ------------------------------------------------------------------ */
#if __has_include(<WiFi.h>) && __has_include(<esp_wifi.h>) && __has_include(<esp_event.h>)
#include <esp_event.h>
#include <esp_netif_types.h>
#include <esp_wifi.h>
#include <esp_private/wifi.h>
extern "C" {
static const uint8_t RADIO_CREDENTIALS = 0, RADIO_STA_START = 1, RADIO_STA_CONNECTED = 2, RADIO_STA_DISCONNECTED = 3, RADIO_GOT_IP = 4, RADIO_AP_START = 5, RADIO_AP_STATION = 6, RADIO_AP_STOP = 7,
  RADIO_AP_STATION_LEFT = 8;
static void apPeerJoined(const uint8_t *mac, bool joined);

static void radioEvent(void *, esp_event_base_t base, int32_t id, void *data) {
  if (!strcmp(base, "WIFI_EVENT")) {
    if (id == WIFI_EVENT_STA_START) { Frame('V').u8(RADIO_STA_START); return; }
    if (id == WIFI_EVENT_AP_START) { Frame('V').u8(RADIO_AP_START); return; }
    if (id == WIFI_EVENT_AP_STOP) { Frame('V').u8(RADIO_AP_STOP); return; }
    if (id == WIFI_EVENT_STA_CONNECTED) {
      auto *e = static_cast<wifi_event_sta_connected_t *>(data);
      uint8_t n = e->ssid_len < 32 ? e->ssid_len : 32;
      Frame('V').u8(RADIO_STA_CONNECTED).u8(e->channel).u8(e->authmode).u8(n).bytes(e->ssid, n);
      return;
    }
    if (id == WIFI_EVENT_STA_DISCONNECTED) {
      auto *e = static_cast<wifi_event_sta_disconnected_t *>(data);
      uint8_t n = e->ssid_len < 32 ? e->ssid_len : 32;
      Frame('V').u8(RADIO_STA_DISCONNECTED).u16(e->reason).u8((uint8_t)e->rssi).u8(n).bytes(e->ssid, n);
      return;
    }
    if (id == WIFI_EVENT_AP_STACONNECTED) {
      const uint8_t *mac = static_cast<wifi_event_ap_staconnected_t *>(data)->mac;
      Frame('V').u8(RADIO_AP_STATION).bytes(mac, 6); apPeerJoined(mac, true);
    }
    if (id == WIFI_EVENT_AP_STADISCONNECTED) {
      const uint8_t *mac = static_cast<wifi_event_ap_stadisconnected_t *>(data)->mac;
      apPeerJoined(mac, false); Frame('V').u8(RADIO_AP_STATION_LEFT).bytes(mac, 6);
    }
    return;
  }
  if (!strcmp(base, "IP_EVENT") && id == IP_EVENT_STA_GOT_IP) Frame('V').u8(RADIO_GOT_IP).bytes(&static_cast<ip_event_got_ip_t *>(data)->ip_info.ip.addr, 4);
}

/* 默认事件循环建好就挂上观察者：Arduino 的 Network 库与 IDF 示例都经这里建循环；已存在（ESP_ERR_INVALID_STATE）时同样挂一次 */
esp_err_t __real_esp_event_loop_create_default(void);
esp_err_t __wrap_esp_event_loop_create_default(void) {
  static bool watching = false;
  esp_err_t err = __real_esp_event_loop_create_default();
  if (!watching && (err == ESP_OK || err == ESP_ERR_INVALID_STATE)) watching = esp_event_handler_register(ESP_EVENT_ANY_BASE, ESP_EVENT_ANY_ID, radioEvent, nullptr) == ESP_OK;
  return err;
}

esp_err_t __real_esp_wifi_set_config(wifi_interface_t iface, wifi_config_t *conf);
esp_err_t __wrap_esp_wifi_set_config(wifi_interface_t iface, wifi_config_t *conf) {
  if (conf && (iface == WIFI_IF_STA || iface == WIFI_IF_AP)) {
    bool sta = iface == WIFI_IF_STA;
    const uint8_t *ssid = sta ? conf->sta.ssid : conf->ap.ssid;
    const uint8_t *pass = sta ? conf->sta.password : conf->ap.password;
    uint8_t ssidLen = strnlen(reinterpret_cast<const char *>(ssid), 32);
    if (!sta && conf->ap.ssid_len) ssidLen = conf->ap.ssid_len < 32 ? conf->ap.ssid_len : 32;
    uint8_t passLen = strnlen(reinterpret_cast<const char *>(pass), 64);
    uint8_t auth = sta ? conf->sta.threshold.authmode : conf->ap.authmode;
    wifi_config_t current;
    bool unchanged = esp_wifi_get_config(iface, &current) == ESP_OK
      && !memcmp(sta ? current.sta.ssid : current.ap.ssid, ssid, 32) && !memcmp(sta ? current.sta.password : current.ap.password, pass, 64);
    Frame('V').u8(RADIO_CREDENTIALS).u8(sta ? 0 : 1).u8(auth).u8(ssidLen).bytes(ssid, ssidLen).u8(passLen).bytes(pass, passLen).u8(unchanged ? 1 : 0);
  }
  return __real_esp_wifi_set_config(iface, conf);
}

/* ---------------- 固件软 AP 的数据面（虚拟手机 wifi-client） ----------------
 *  关联、认证与四次握手是真的：esp-emu 1.1.0 的内建客户端在固件开软 AP 时以站点身份加入（口令取 set_wifi_auth 给的那份，错了握手失败），
 *  固件自己的认证者校验 PSK，成功后驱动才发 WIFI_EVENT_AP_STACONNECTED。
 *  FIXME（第三方缺口，临时缓解，不是最终形态）：esp-emu 1.1.0 的 WASM 版没有把这个客户端链路上的数据帧交给主机——wifi_tx_drain / wifi_rx_push 只走模拟器自己的软 AP，
 *    浏览器 NAT 的 net_tcp_connect 报“the guest has sent no frame yet”，客户端也不做 DHCP（实测：固件收不到 DISCOVER，没有 IP_EVENT_AP_STAIPASSIGNED）。
 *    触发条件：电路里有 wifi-client，固件开了软 AP。这里在驱动与 esp_netif 的边界接上数据面：固件 AP 接口发出的以太网帧（esp_wifi_internal_tx / _tx_by_ref，原样照发）
 *    抄一份交给主机（n 帧），主机给的帧经驱动注册的 AP 接收回调（esp_wifi_internal_reg_rxcb）进 lwIP，与驱动收到一帧已解密的数据帧走同一条路。
 *    只收源 MAC 是已完成握手的站点（AP_STACONNECTED 之后、AP_STADISCONNECTED 之前）的帧：没连上的客户端一帧也进不来，DHCP、ARP、TCP 全部由固件自己的协议栈应答。
 *    正确修复：esp-emu 的 WASM 接口给出客户端链路的帧（向 espressif/esp-emulator 的提案待提交），之后删掉这一段，数据帧走模拟器的 802.11 / CCMP 路径。
 *  主机侧没有虚拟手机时第一次轮询回 0，轮询任务退出，固件不再多做任何事。
 * ------------------------------------------------------------------ */
static const size_t AP_FRAME_MAX = 1600;
static const size_t AP_PEERS = 4;
static const size_t AP_INFLIGHT = 8;
static portMUX_TYPE apMux = portMUX_INITIALIZER_UNLOCKED;
static uint8_t apPeers[AP_PEERS][6]; static bool apPeerUsed[AP_PEERS];
static void *apInflight[AP_INFLIGHT];
static wifi_rxcb_t apRxcb = nullptr;
static volatile bool apHostPeer = false;
static bool apPumpStarted = false;

static void apPeerJoined(const uint8_t *mac, bool joined) {
  portENTER_CRITICAL(&apMux);
  int slot = -1;
  for (size_t i = 0; i < AP_PEERS; i++) {
    if (apPeerUsed[i] && !memcmp(apPeers[i], mac, 6)) { apPeerUsed[i] = joined; slot = -2; break; }
    if (!apPeerUsed[i] && slot == -1) slot = i;
  }
  if (joined && slot >= 0) { memcpy(apPeers[slot], mac, 6); apPeerUsed[slot] = true; }
  portEXIT_CRITICAL(&apMux);
}
static bool apPeerAdmitted(const uint8_t *mac) {
  bool ok = false;
  portENTER_CRITICAL(&apMux);
  for (size_t i = 0; i < AP_PEERS && !ok; i++) ok = apPeerUsed[i] && !memcmp(apPeers[i], mac, 6);
  portEXIT_CRITICAL(&apMux);
  return ok;
}
/* 交给驱动接收回调的缓冲由替身分配：lwIP 用完经 esp_wifi_internal_free_rx_buffer 归还，认出是替身的就自己释放 */
static bool apInflightPut(void *p) {
  bool ok = false;
  portENTER_CRITICAL(&apMux);
  for (size_t i = 0; i < AP_INFLIGHT && !ok; i++) if (!apInflight[i]) { apInflight[i] = p; ok = true; }
  portEXIT_CRITICAL(&apMux);
  return ok;
}
static bool apInflightTake(void *p) {
  bool ok = false;
  portENTER_CRITICAL(&apMux);
  for (size_t i = 0; i < AP_INFLIGHT && !ok; i++) if (apInflight[i] == p) { apInflight[i] = nullptr; ok = true; }
  portEXIT_CRITICAL(&apMux);
  return ok;
}

/* m 帧：取一帧给固件 AP 接口的以太网帧。回复首字节 0 = 主机没有虚拟手机（任务退出）、1 = 现在没有帧、2 = 后面是一帧 */
static void apNetPump(void *) {
  static uint8_t reply[1 + AP_FRAME_MAX];
  for (;;) {
    size_t n;
    { Call call; Frame('m'); n = awaitReply(reply, sizeof(reply)); }
    if (!n || reply[0] == 0) { apHostPeer = false; apPumpStarted = false; vTaskDelete(nullptr); }
    apHostPeer = true;
    if (reply[0] != 2 || n < 1 + 14) { vTaskDelay(1); continue; }
    size_t len = n - 1;
    wifi_rxcb_t cb = apRxcb;
    if (!cb || !apPeerAdmitted(reply + 1 + 6)) continue;
    uint8_t *buf = static_cast<uint8_t *>(malloc(len));
    if (!buf) continue;
    memcpy(buf, reply + 1, len);
    if (!apInflightPut(buf)) { free(buf); continue; }
    cb(buf, len, buf);
  }
}

/* 驱动给 AP 接口注册（或注销）接收回调：记下来；第一次注册时起轮询任务 */
esp_err_t __real_esp_wifi_internal_reg_rxcb(wifi_interface_t ifx, wifi_rxcb_t fn);
esp_err_t __wrap_esp_wifi_internal_reg_rxcb(wifi_interface_t ifx, wifi_rxcb_t fn) {
  esp_err_t err = __real_esp_wifi_internal_reg_rxcb(ifx, fn);
  if (ifx == WIFI_IF_AP && err == ESP_OK) {
    apRxcb = fn;
    if (fn && !apPumpStarted) { apPumpStarted = true; xTaskCreate(apNetPump, "iterb-apnet", 4096, nullptr, 18, nullptr); }
  }
  return err;
}
void __real_esp_wifi_internal_free_rx_buffer(void *buffer);
void __wrap_esp_wifi_internal_free_rx_buffer(void *buffer) {
  if (apInflightTake(buffer)) { free(buffer); return; }
  __real_esp_wifi_internal_free_rx_buffer(buffer);
}

/* 固件 AP 接口发出的帧：发给已握手站点或组播 / 广播的抄一份给主机（n 帧，分块，末块标志 1），发送本身原样交给驱动 */
static void apFrameToHost(const void *buffer, size_t len) {
  const uint8_t *p = static_cast<const uint8_t *>(buffer);
  if (!apHostPeer || len < 14 || len > AP_FRAME_MAX || !((p[0] & 1) || apPeerAdmitted(p))) return;
  Call call;
  for (size_t at = 0; at < len; at += CHUNK_BYTES) {
    size_t take = min(CHUNK_BYTES, len - at);
    Frame('n').u8(at + take >= len ? 1 : 0).bytes(p + at, take);
  }
}
int __real_esp_wifi_internal_tx(wifi_interface_t ifx, void *buffer, uint16_t len);
int __wrap_esp_wifi_internal_tx(wifi_interface_t ifx, void *buffer, uint16_t len) {
  if (ifx == WIFI_IF_AP) apFrameToHost(buffer, len);
  return __real_esp_wifi_internal_tx(ifx, buffer, len);
}
esp_err_t __real_esp_wifi_internal_tx_by_ref(wifi_interface_t ifx, void *buffer, size_t len, void *netstack_buf);
esp_err_t __wrap_esp_wifi_internal_tx_by_ref(wifi_interface_t ifx, void *buffer, size_t len, void *netstack_buf) {
  if (ifx == WIFI_IF_AP) apFrameToHost(buffer, len);
  return __real_esp_wifi_internal_tx_by_ref(ifx, buffer, len, netstack_buf);
}
}  // extern "C"
#endif

/* 摄像头按需替身单元（esp32_shim_camera.cpp）共用的 v 帧收发入口，复用替身主体的 UART0 帧锁与回复等待 */
extern "C" size_t iterb_cam_call(const uint8_t *req, size_t reqLen, uint8_t *resp, size_t respCap) {
  Call call;
  Frame('v').bytes(req, reqLen);
  return awaitReply(resp, respCap);
}
