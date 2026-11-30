/**
 * [INPUT]: 依赖 arduino-pico 的 Arduino.h、ARMv6-M 的 BKPT 指令（imm8），以及 ../../firmware/iterb_text_hooks.h 的家族无关文字接管（Adafruit GFX、SSD1306、U8g2）。
 * [OUTPUT]: 对外提供文字接管的 __wrap_* 符号（来自 iterb_text_hooks.h）与 __wrap_panic（把 pico-sdk panic 的格式化消息作为 '!' 帧报给主机，再调用原 panic）；每帧经 BKPT 0x5A 交给 rp2040js：r0 = 帧首地址，r1 = 字节数（操作码 + 载荷，与 ESP 行协议还原后的字节相同）。
 * [POS]: sim/rp2040/firmware 的 RP2040 替身；只在 iterb sim --circuit 的仿真变体里链接，设备构建不受影响。
 *        外设本来就由 rp2040js 的芯片模型真实承载（I2C/SPI/UART/GPIO），这里只补芯片看不见的库级事实：屏上文字。
 *        帧是同步送达的：BKPT 在 rp2040js 里由主机当场读走固件内存，然后从下一条指令继续，固件时间不变；括号与总线流量严格按指令顺序交错。
 *        这条 BKPT 在真机上没有调试器时会进 HardFault，所以只属于仿真变体。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
#include <Arduino.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>

static const size_t CHUNK_BYTES = 200;

/* 帧缓冲：最长的帧是 U8g2 的 Y 帧（18 字节头 + 至多 CHUNK_BYTES 字节文字）再加操作码 */
class Frame {
  uint8_t buf[CHUNK_BYTES + 32];
  size_t n = 0;
  void put(uint8_t v) { if (n < sizeof buf) buf[n++] = v; }
public:
  explicit Frame(char op) { put((uint8_t)op); }
  ~Frame() {
    __asm__ volatile("mov r0, %0\n\tmov r1, %1\n\tbkpt 0x5a" : : "r"(buf), "r"(n) : "r0", "r1", "memory");
  }
  Frame &u8(uint8_t v) { put(v); return *this; }
  Frame &u16(uint16_t v) { put(v); put(v >> 8); return *this; }
  Frame &u32(uint32_t v) { u16(v); u16(v >> 16); return *this; }
  Frame &bytes(const void *data, size_t len) {
    const uint8_t *p = static_cast<const uint8_t *>(data);
    for (size_t i = 0; i < len; i++) put(p[i]);
    return *this;
  }
};

#include "../../firmware/iterb_text_hooks.h"

/* panic：arduino-pico 的 Wire/SPI/Serial 引脚配错、栈溢出等都走 pico-sdk 的 panic()；它的文字写 stdout，默认不进 Serial，
 * 固件看起来只是“停了”。这里先把格式化后的消息报给主机（'!' 帧，截断到 CHUNK_BYTES），再原样调用 panic，行为不变。
 * --wrap 只换跨翻译单元的引用：panic.c 里 panic_unsupported 对 panic 的调用换不到。 */
extern "C" {
void __real_panic(const char *fmt, ...) __attribute__((noreturn));
void __wrap_panic(const char *fmt, ...) __attribute__((noreturn));
void __wrap_panic(const char *fmt, ...) {
  char message[CHUNK_BYTES];
  int n = 0;
  if (fmt) {
    va_list args;
    va_start(args, fmt);
    n = vsnprintf(message, sizeof message, fmt, args);
    va_end(args);
  }
  if (n < 0) n = 0;
  if ((size_t)n >= sizeof message) n = sizeof message - 1;
  message[n] = 0;
  Frame('!').bytes(message, (size_t)n);
  __real_panic("%s", message);
}
}
