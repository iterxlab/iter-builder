/**
 * [INPUT]: 依赖 node:url 定位随包的固件替身。GPIO 唤醒区分 IDF 5 和 6 的公共入口。
 * [OUTPUT]: 对外提供 espSimVariant(arch) → {extraSources, onDemandSources, properties}。
 * [POS]: sim/esp 的构建变体；ESP32 族唯一的 --wrap 清单（含射频事实的 esp_wifi_set_config、esp_event_loop_create_default，只观察不改调用；含硬件随机数的 esp_random、esp_fill_random、hal_random，换成由运行种子决定的序列；含时钟配置的 setCpuFrequencyMhz，支持快速 80 MHz 仿真档位；含生命周期：深睡与浅睡的入口、唤醒源配置（含浅睡专用的 GPIO / UART / Wi-Fi / BT / USB）、唤醒原因与复位原因、引脚保持、Arduino 核心的 panic 钩子，见 sleep.mjs 与 boot.mjs；含 UART0 中断源的分配 esp_intr_alloc / esp_intr_free，等回复时由 FIFO 满中断唤醒）。替身是独立翻译单元，经 build 的 extraSources 编入，属性进入构建目录身份，因此与普通构建互不干扰；
 *        新版 I2S 驱动的接管入口另成一个按需链接单元（onDemandSources → esp32_shim_i2s.cpp），只在固件引用了新版 I2S 驱动时链进来。
 * [PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
 */
import { fileURLToPath } from 'node:url';

/* C++ 修饰名来自 Adafruit DHT sensor library、Adafruit GFX Library、Adafruit SSD1306、TFT_eSPI 的公开方法（Itanium C++ ABI 修饰规则）：DHT 构造函数记引脚与型号、读取入口交给主机；GFX/SSD1306/U8g2/TFT_eSPI 的文字与刷新入口照常执行后上报 */
const ESP32_WRAPPED = [
  /* 启动事实：sketch 的 setup()（C++ 修饰名 _Z5setupv，由核心 main.cpp 的 loopTask 跨翻译单元调用，--wrap 换得到） */
  '_Z5setupv',
  /* 运行时时钟档位（b 帧 CAP_FAST_CLOCK_80MHZ）：仅拦截 Arduino app_main() 在 setup() 之前的默认升频调用，sketch 在 setup()/loop() 内显式调用原样穿透 */
  'setCpuFrequencyMhz',
  /* 硬件随机数换成由运行种子决定的序列：esp_fill_random 在 IDF 里与 esp_random 同一翻译单元（内部调用换不到），两个入口都接管；
   * hal_random 是 Wi-Fi MAC 库（libpp 的 hal_mac.o）里直接读随机数寄存器的函数，调用者（lmac.o、if_hwctrl.o 的 ic_get_random）都在别的目标文件里，换得到 */
  'esp_random', 'esp_fill_random', 'hal_random',
  /* 生命周期（esp/sleep.mjs）：深度睡眠的入口与唤醒源配置、唤醒后的原因、引脚保持、Arduino 核心的 panic 钩子（esp32-hal.h 的 set/get_arduino_panic_handler，替身挂自己的钩子并转调 sketch 的） */
  'esp_deep_sleep_start', 'esp_deep_sleep_try_to_start', 'esp_deep_sleep', 'esp_deep_sleep_try',
  'esp_sleep_enable_timer_wakeup', 'esp_sleep_disable_wakeup_source', 'esp_sleep_enable_ulp_wakeup', 'esp_sleep_enable_touchpad_wakeup',
  'esp_sleep_enable_ext0_wakeup', 'esp_sleep_enable_ext1_wakeup', 'esp_sleep_enable_ext1_wakeup_io', 'esp_sleep_disable_ext1_wakeup_io', 'esp_deep_sleep_enable_gpio_wakeup',
  'esp_sleep_enable_gpio_wakeup_on_hp_periph_powerdown',
  'esp_sleep_get_wakeup_cause', 'esp_sleep_get_wakeup_causes', 'esp_sleep_get_ext1_wakeup_status', 'esp_sleep_get_gpio_wakeup_status', 'esp_reset_reason',
  /* 浅睡：入口（替身报入睡与返回，睡眠本身交给模拟器）与只在浅睡里起作用的唤醒源配置 */
  'esp_light_sleep_start', 'esp_sleep_enable_gpio_wakeup', 'esp_sleep_enable_uart_wakeup', 'esp_sleep_enable_wifi_wakeup', 'esp_sleep_disable_wifi_wakeup',
  'esp_sleep_enable_wifi_beacon_wakeup', 'esp_sleep_disable_wifi_beacon_wakeup', 'esp_sleep_enable_bt_wakeup', 'esp_sleep_disable_bt_wakeup', 'esp_sleep_enable_usb_wakeup', 'esp_sleep_disable_usb_wakeup',
  'gpio_hold_en', 'gpio_hold_dis', 'rtc_gpio_hold_en', 'rtc_gpio_hold_dis', 'gpio_deep_sleep_hold_en', 'gpio_deep_sleep_hold_dis',
  'set_arduino_panic_handler', 'get_arduino_panic_handler', 'get_arduino_panic_handler_arg',
  'delay', 'delayMicroseconds', 'millis', 'micros', 'vTaskDelay',
  'uartBegin', 'uartAvailable', 'uartPeek', 'uartReadBytes', 'uartWrite', 'uartWriteBuf', 'uartFlush', 'uartFlushTxOnly', 'uartSetPins', 'uartSetBaudRate',
  'pinMode', 'gpio_set_level', 'gpio_get_level', 'pulseIn', 'pulseInLong',
  /* GPIO 中断服务的安装结果（Arduino 核心 esp32-hal-gpio.c 跨翻译单元调用）：只观察，装不上时报给主机 */
  'gpio_install_isr_service',
  /* UART0 中断源的分配（IDF uart 驱动跨目标文件调用 esp_intr_alloc_intrstatus 与 esp_intr_free；esp_intr_alloc 同样接管）：驱动的向量换成替身的分发函数，
   * 等主机回复时停在等中断、由 FIFO 满中断唤醒（见 firmware/esp32_shim.cpp）；其余中断源原样穿透 */
  'esp_intr_alloc', 'esp_intr_alloc_intrstatus', 'esp_intr_free',
  /* UART0 发送 FIFO 的别的写者与协议帧同锁（firmware/esp32_shim.cpp 的 __wrap_uart_hal_write_txfifo 上方）：IDF UART 驱动跨目标文件调用 hal 的 uart_hal_write_txfifo，
   * ROM putc1 经 ets_install_putc1 装进来（Arduino 的 log_x、ets_printf） */
  'uart_hal_write_txfifo', 'ets_install_putc1',
  '_ZN3DHTC1Ehhh', '_ZN3DHT4readEb', '_ZN3DHT15readTemperatureEbb', '_ZN3DHT12readHumidityEb', '_ZN3DHT16computeHeatIndexEb',
  /* OneWire 库（Paul Stoffregen，MIT）的公开方法：begin 记引脚，其余在主机有 ds18b20 模型时改走逻辑时隙，没有模型的引脚退回真实实现 */
  '_ZN7OneWire5beginEh', '_ZN7OneWire5resetEv', '_ZN7OneWire6selectEPKh', '_ZN7OneWire4skipEv', '_ZN7OneWire5writeEhh', '_ZN7OneWire11write_bytesEPKhtb',
  '_ZN7OneWire4readEv', '_ZN7OneWire10read_bytesEPht', '_ZN7OneWire9write_bitEh', '_ZN7OneWire8read_bitEv', '_ZN7OneWire7depowerEv',
  '_ZN7OneWire12reset_searchEv', '_ZN7OneWire13target_searchEh', '_ZN7OneWire6searchEPhb',
  'analogRead', 'analogReadMilliVolts', 'analogReadResolution', 'analogSetWidth', 'analogSetAttenuation', 'analogSetPinAttenuation',
  'ledcAttach', 'ledcAttachChannel', 'ledcWrite', 'ledcWriteChannel', 'ledcWriteTone', 'ledcWriteNote', 'ledcRead', 'ledcReadFreq', 'ledcDetach', 'ledcChangeFrequency',
  'analogWrite', 'analogWriteFrequency', 'analogWriteResolution',
  /* ESP-IDF 旧版 MCPWM（ESP32Servo 在 S3 上走它）：只在芯片有 MCPWM 时由替身定义，其余芯片上这些符号没人引用，--wrap 不生效 */
  'mcpwm_gpio_init', 'mcpwm_init', 'mcpwm_set_frequency', 'mcpwm_set_duty', 'mcpwm_set_duty_in_us', 'mcpwm_set_duty_type', 'mcpwm_start', 'mcpwm_stop',
  'rmtInit', 'rmtDeinit', 'rmtSetEOT', 'rmtSetCarrier', 'rmtTransmitCompleted', 'rmtWrite', 'rmtWriteAsync',
  'rmt_new_tx_channel', 'rmt_del_channel', 'rmt_enable', 'rmt_disable', 'rmt_tx_register_event_callbacks', 'rmt_transmit', 'rmt_tx_wait_all_done',
  'rmt_new_bytes_encoder', 'rmt_bytes_encoder_update_config', 'rmt_new_copy_encoder', 'rmt_del_encoder', 'rmt_encoder_reset',
  'i2cInit', 'i2cDeinit', 'i2cIsInit', 'i2cSetClock', 'i2cGetClock', 'i2cFlush', 'i2cWrite', 'i2cRead', 'i2cWriteReadNonStop',
  'spiStartBus', 'spiStopBus', 'spiAttachSCK', 'spiAttachMISO', 'spiAttachMOSI', 'spiDetachSCK', 'spiDetachMISO', 'spiDetachMOSI', 'spiAttachSS', 'spiDetachSS',
  'spiSSEnable', 'spiSSDisable', 'spiSSInvert', 'spiSetClockDiv', 'spiGetClockDiv', 'spiSetDataMode', 'spiSetBitOrder', 'spiTransaction', 'spiSimpleTransaction', 'spiEndTransaction',
  'spiWriteByte', 'spiWriteByteNL', 'spiWriteWord', 'spiWriteShortNL', 'spiWriteLong', 'spiWriteLongNL', 'spiWriteNL', 'spiWritePixelsNL',
  /* 新版 I2S 驱动：__wrap_ 定义在按需链接单元 esp32_shim_i2s.cpp（见那里：旧版驱动的冲突检查弱引用 i2s_del_channel，总在的 __wrap_ 会让它误判新驱动已链接） */
  'i2s_new_channel', 'i2s_channel_init_std_mode', 'i2s_channel_enable', 'i2s_channel_disable', 'i2s_del_channel', 'i2s_channel_write', 'i2s_channel_read',
  'esp_bt_controller_init', 'esp_bt_controller_deinit', 'esp_bt_controller_enable', 'esp_bt_controller_disable', 'esp_bt_controller_get_status',
  'esp_vhci_host_check_send_available', 'esp_vhci_host_send_packet', 'esp_vhci_host_register_callback',
  /* 射频事实：固件交给驱动的 Wi-Fi 凭据与默认事件循环（挂观察者看连接结果），调用本身原样穿透 */
  'esp_wifi_set_config', 'esp_event_loop_create_default',
  /* 固件软 AP 的数据面（虚拟手机 wifi-client，FIXME 见替身）：esp_netif 的 Wi-Fi 胶水层（wifi_netif.c）跨目标文件调用驱动的接收回调注册、接收缓冲释放与发送，换得到；发送原样穿透 */
  'esp_wifi_internal_reg_rxcb', 'esp_wifi_internal_free_rx_buffer', 'esp_wifi_internal_tx', 'esp_wifi_internal_tx_by_ref',
  /* 屏上文字：Adafruit_GFX::write(uint8_t) 与 fillScreen(uint16_t)（子类虚表引用）、Adafruit_SSD1306 的 begin/display/clearDisplay，U8g2 的 C 接口 */
  '_ZN12Adafruit_GFX5writeEh', '_ZN12Adafruit_GFX10fillScreenEt',
  /* 擦除：GFX 与 SPITFT 的 fillRect（子类虚表引用）、U8g2 的 DrawBox；只报矩形，绘制照常 */
  '_ZN12Adafruit_GFX8fillRectEsssst', '_ZN15Adafruit_SPITFT8fillRectEsssst', 'u8g2_DrawBox',
  '_ZN16Adafruit_SSD13065beginEhhbb', '_ZN16Adafruit_SSD13067displayEv', '_ZN16Adafruit_SSD130612clearDisplayEv',
  'u8g2_DrawGlyph', 'u8g2_DrawGlyphX2', 'u8g2_DrawStr', 'u8g2_DrawStrX2', 'u8g2_DrawUTF8', 'u8g2_DrawUTF8X2',
  'u8g2_ClearBuffer', 'u8g2_FirstPage', 'u8g2_NextPage', 'u8g2_SendBuffer', 'u8g2_UpdateDisplay', 'u8g2_UpdateDisplayArea',
  /* TFT_eSPI：完整对象构造函数 TFT_eSPI(int16_t, int16_t)（C1，sketch 引用；替身原位构造同布局子类接管画字虚函数）与 fillScreen(uint32_t) */
  '_ZN8TFT_eSPIC1Ess', '_ZN8TFT_eSPI10fillScreenEm',
  /* 摄像头按需替身（esp32_shim_camera.cpp）：经典 ESP32 经 v 帧协同主机 ov-camera 模型；S3 直通真实 esp32-camera + LCD_CAM DVP */
  'esp_camera_init', 'esp_camera_deinit', 'esp_camera_fb_get', 'esp_camera_fb_return', 'esp_camera_sensor_get', 'esp_camera_return_all', 'esp_camera_available_frames',
  'spiTransferByte', 'spiTransferByteNL', 'spiTransferWord', 'spiTransferShortNL', 'spiTransferLong', 'spiTransferLongNL', 'spiTransferBytes', 'spiTransferBytesNL', 'spiTransferBits', 'spiTransferBitsNL',
];

/** 只有 ESP32 族接得上行协议，才有变体；其余架构返回空，构建不变。 */
export function espSimVariant(arch) {
  if (arch !== 'esp32') return {};
  return {
    extraSources: [fileURLToPath(new URL('./firmware/esp32_shim.cpp', import.meta.url))],
    onDemandSources: [
      fileURLToPath(new URL('./firmware/esp32_shim_i2s.cpp', import.meta.url)),
      fileURLToPath(new URL('./firmware/esp32_shim_camera.cpp', import.meta.url)),
    ],
    properties: [`compiler.c.elf.extra_flags=${ESP32_WRAPPED.map((name) => `-Wl,--wrap=${name}`).join(' ')}`],
  };
}
