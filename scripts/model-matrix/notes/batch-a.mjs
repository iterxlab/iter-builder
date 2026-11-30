// 批次 A（I2C/1-Wire 环境类传感器）试跑后人工复核的根因第一判断。键 "用例|板" 或 "用例"。
// 共性根因 ESP-DELAY：arduino-esp32 3.3.12 的 delay(ms) 是 vTaskDelay(ms / portTICK_PERIOD_MS)（cores/esp32/esp32-hal-misc.c:212），
// 1 kHz 节拍下实际等待落在 (ms−1, ms]；库按手册最大执行时间写 delay(n) 后立刻读，模型按手册最大值计忙（读头 NACK / 忙窗口内命令丢弃），
// 于是 ESP 上读头落进忙窗口；UNO 上 I2C 事务本身耗时把等待撑过了上限，所以同一库在 UNO 通过。真片典型执行时间远短于最大值，实物多半不出错——
// 这是“模型取最大执行时间 + ESP delay 少等不到 1 个节拍”的组合，修复方向（模型取典型值 / 忙判定的边界语义）另行安排。
const ESP_DELAY = 'ESP-DELAY：库在命令后 delay(n) 再读，ESP 的 delay(n)=vTaskDelay(n) 实际 <n ms，模型按手册最大执行时间计忙';
export default {
  'htu21d|c3': `${ESP_DELAY}：Adafruit HTU21DF begin() 发软复位 0xFE 后 delay(15) 就写 0xE7 读用户寄存器；模型软复位忙 15 ms（手册上限），窗口内的 0xE7 被丢弃（state.ignored=1），读头 NACK，begin() 返回 false。UNO 通过。`,
  'htu21d|s3': `${ESP_DELAY}：同 htu21d|c3（0xFE 后 delay(15)，0xE7 落进 15 ms 软复位窗口被丢弃）。`,
  'scd40|c3': `${ESP_DELAY}：Sensirion I2C SCD4x 1.1.0 readMeasurement() 发 0xEC05 后 delay(1) 读，模型 read_measurement 执行 1 ms 期间读头 NACK → 错误 527（与 README 记录的 C3 early-read error 同一现象）。UNO 通过。`,
  'scd40|s3': `${ESP_DELAY}：get_data_ready_status 0xE4B8 后 delay(1) 读，读头落在 1 ms 执行时间内 NACK，getDataReadyStatus 报错。`,
  'scd41|c3': `${ESP_DELAY}：同 scd40|c3（SCD41 与 SCD40 同一模型与库路径）。`,
  'scd41|s3': `${ESP_DELAY}：同 scd40|s3。`,
  'sgp30|c3': `${ESP_DELAY}：Adafruit SGP30 2.0.3 begin() 末尾 iaq_init 0x2003 后 delay(10)，紧接着 setHumidity 0x2061 写头落在 iaq_init 10 ms 执行窗口内被拒（与 README“Adafruit 2.0.3 在 C3 上可能在初始化忙时发下一条命令”一致）。`,
  'sgp30|s3': `${ESP_DELAY}：measure_iaq 0x2008 后 delay(12) 读，读头落在 12 ms 执行窗口内 NACK（state.pending=measure_iaq），IAQmeasure() 失败。`,
  'sht4x|c3': `${ESP_DELAY}：Adafruit SHT4x begin() 软复位 0x94 后 delay(1)，随后的读序列号 0x89 落进模型 1 ms 复位窗口被丢弃（state.ignored=1），读头 NACK，readSerial() 返回 0；温湿度读数本身正确。`,
  'sht4x|s3': `${ESP_DELAY}：同 sht4x|c3。`,
  sgp40: '库用了模型没实现的命令：Adafruit SGP40 1.1.4 begin() 在读序列号 0x3682 之后发 0x202F（get_feature_set，SGP30 家族命令，SGP40 手册 v1.2 表 8 未列出），模型不认这条命令只计 ignored（不发 unmodeled 事件），读头 NACK，begin() 返回 false——三块板都读不到。实物 SGP40 应答 0x202F（Adafruit 库与实物通用），模型缺这条“手册外但真片支持”的命令；另：模型把未知命令归 ignored 而不是 unmodeled，矩阵的 unmodeled 计数看不到它。',
  sht2x: '库本身的问题（三块板一致）：SHT2x 0.5.6 begin() = isConnected() + reset()，软复位 0xFE 之后不等待（手册 5.5 节软复位 <15 ms），官方 SHT2x_demo 也是 begin() 后立刻 read()；第一条测量命令 0xF3 落在模型 15 ms 复位窗口内被丢弃（state.ignored=1），随后读头一直 NACK，read() 失败。实物在复位期间同样不受理命令（手册没写是 NACK 还是丢弃），第一次读多半同样失败；模型对“忙时写头应答但丢弃”的取舍让库拿不到写失败，只能在读阶段失败。',
  'lm75|s3': 'S3 启动即崩（没进 setup()）：panic “Coprocessor exception”，PC 0，每 11 ms 重启一次。草图按库示例定义全局对象 TI_LM75 sensor; 其构造函数 Temperature_LM75_Derived() 调 setInternalTemperatureFracWidth() 做 float 除法（1.0/(float)(1<<w)），全局构造函数在 FreeRTOS 调度器启动前执行，Xtensa FPU 首次使用触发协处理器异常而此时没有任务可归属，IDF 报 panic。C3（RISC-V 无 FPU，软浮点）与 UNO 通过。更正（原判断“库在 Xtensa 芯片上的真实缺陷”有误，agent/s3-fixes c8677c2 查清）：硅片上调度器启动前 CPENABLE 保持复位值、FPU 可用，实物照常运行；是 esp-emu 1.0.0 把 CPENABLE 复位成 0，现以 SIM_UNSUPPORTED（gap xtensa-cpenable-reset）结束。PC 0x0 是 IDF 对伪异常不填 panic_info_t.addr（替身已改读异常帧），“Panic handler entered multiple times”是 esp-emu WASM 的 panic 拦截重复进入，与替身无关。'
    + '2026-11-17：esp-emu 1.1.0 起 CPENABLE 复位与硅片相同（espressif/esp-emulator#60），panic 拦截已关（#61），这几个 S3 组合不再崩溃。',
  'lm75a|s3': '同 lm75|s3：NXP_LM75A 全局构造函数里的 float 运算在调度器启动前触发 Xtensa 协处理器异常，固件反复重启。',
  'lm75b|s3': '同 lm75|s3。',
  'tmp75|s3': '同 lm75|s3（TI_TMP75 同一基类构造函数）。',
  'tmp275|s3': '同 lm75|s3（TI_TMP275 同一基类构造函数）。',
};
