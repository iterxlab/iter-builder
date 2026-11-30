// 批次 D（输出 / 显示 / 音频输出）人工复核的根因第一判断。
export default {
  'stepper-driver|s3': 'AccelStepper 的全局构造函数里 setAcceleration(float)（AccelStepper.cpp:289，addr2line 定位）执行第一条 FPU 指令，S3（Xtensa LX7，有 FPU）在 setup() 之前、调度器启动之前触发 Coprocessor exception，'
    + '之后每次重启同样崩溃（5 s 内 454 次）。不接电路（无替身）的无头运行同样在 PC 0x4200222d 报 Coprocessor exception，所以不是替身或 stepper-driver 模型的问题；C3（RISC-V 无 FPU）同一草图通过。'
    + '根因（agent/s3-fixes c8677c2 查清）：esp-emu 1.0.0 把 Xtensa CPENABLE 复位成 0，而硅片上 ROM、二级引导程序与调度器启动前的 IDF 都不写 CPENABLE，实物在调度器启动前照常执行 FPU 指令'
    + '（AccelStepper 全局对象是官方示例写法）；模拟器里第一条 FPU 指令触发协处理器异常，IDF 归不到任务而 panic。现在引擎以 SIM_UNSUPPORTED（gap xtensa-cpenable-reset，带出错 PC）结束，不再崩溃循环。'
    + '更正（原判断“替身的 panic 钩子在这条路径上自己也出错”有误）：panic 记录 pc 0x00000000 是因为 IDF 对伪异常（Coprocessor exception、Debug exception、中断看门狗、cache error）不填 panic_info_t.addr，'
    + '替身原先报的正是这个字段，现改读 IDF 每核记录的异常帧（与 IDF 寄存器转储同一个 PC）；"Panic handler entered multiple times" 是 esp-emu WASM 的 panic 拦截重复进入，不装替身、只加载 ELF 时同样出现，不是替身的错。'
    + '2026-11-17：esp-emu 1.1.0 把 CPENABLE 复位成 0xFF（与硅片相同，espressif/esp-emulator#60），引擎的 SIM_UNSUPPORTED 判定已删除，这个组合在 S3 上照常进 setup()；panic 拦截也已关掉（#61），不再有“entered multiple times”。',
  'ili9488|c3': 'GFX Library for Arduino 1.6.9 在 ESP32 上的缺省总线 Arduino_ESP32SPI（create_default_Arduino_DataBus 在 ESP32 上给的就是它）绕过 Arduino HAL，直接写 GPSPI2 寄存器：'
    + 'gfx->begin() 里第一次 writeCommand 执行 `_spi->dev->data_buf[0] = c`（Arduino_ESP32SPI.cpp:457，addr2line 定位 PC 0x420061fc）就 Store access fault，_spi 来自 HAL 的 spiStartBus，替身接管后返回的不是真实外设结构，'
    + '固件每 ~440 ms 崩溃重启一次（8 s 内 18 次），屏一个字节也没收到（madctl 0、仍在休眠）。链接审计表里没有 Arduino_ESP32SPI，所以没有在上电前以 DEVICE_DRIVER_BYPASSED 拒绝（README 只登记了 Arduino_HWSPI 直写 GPIO 的那条路径），'
    + '宿主看到的是崩溃循环而不是“驱动绕开替身”的诚实报错。模型本身没有被触达；UNO（Arduino_HWSPI）同一草图通过。',
  'ili9488|s3': '与 C3 同一现象：Arduino_ESP32SPI 直写 SPI 外设寄存器，gfx->begin() 中 StoreProhibited（core 1，PC 0x42006490，未单独 addr2line，按同一代码路径判断），8 s 内崩溃重启 18 次，链接审计未在上电前报 DEVICE_DRIVER_BYPASSED。',
};
