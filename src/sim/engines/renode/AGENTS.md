# renode/

2026-11-20：I2C 控制器换成桥里的 IterbStm32I2c（取自 Renode 1.17.0 STM32F1_I2C，MIT）：地址头（A）与每个写字节（W）同步问主机，设备模型 NACK 时置 SR1.AF，STM32duino twi 报 I2C_NACK_DATA（endTransmission 3）、读头 NACK 时 requestFrom 0；原版把写数据攒到 STOP 才交外设，外设的 NACK 到不了固件。同时修两处：SR1.AF 按手册 rc_w0（原版读清，HAL 事件中断读 SR1 先把它抹掉，Blue Pill 超时 4）；桥在等主机回复期间收到的定时 A 改到等完再排（原版可能在等待里触发 T 的同步调用、读走本次的 D 与 K，地址头应答丢失）。

> L2 | 父级: ../AGENTS.md

成员清单
bridge/IterbBridge.cs: 固件侧桥，由 Renode 运行时编译；GPIO、I2C、SPI、UART、ADC 的事实转给主机，并补 Renode 缺的 DWT、F1 RCC、F1 ADC，替换 STM32 v1 I2C 控制器（IterbStm32I2c：地址头与写数据逐字节由设备模型应答）。固件不用改。
stm32.mjs: STM32 系列数据（F4、F1）：外设复用引脚表、ADC 通道、时钟寄存器、GPIO 配置解码、平台描述生成（改时钟、补外设、连 DMA 请求线、去掉联网下载 SVD）。
session.mjs: 会话层；spawn Renode、TCP 行协议、McuPort 的 hw、内部上下拉、时钟探测、引脚监听掩码（有任意引脚监听即 observe "all" 时整组监听）；能力表 stm32Caps(series) 与 simCapabilities 共用；createPort（会话的 McuPort，引脚名按系列表的端口与板卡别名解析，芯片没有的引脚 SIM_PIN_UNKNOWN）导出给离线测试；运行中按同步行协议的虚拟时间发 simtime。

行协议（桥 → 主机）
大写同步，虚拟时间停到主机回 K：H 启动 · E 电平（被监听的脚）· P GPIO 配置寄存器写入 · I I2C（A 地址头 W/R、W 一个写字节，都回 D 1/0 应答；R n 读 n 字节回十六进制；F 停止）· U 串口（接了设备的）· T 定时到点。
小写异步：e 电平（没人听的脚）· u 串口（控制台）· s SPI 批量字节 · v 查询结果。
主机 → 桥（只在同步等待期间）：G 驱动输入 · M 监听掩码 · Y 同步串口掩码 · W 串口写入 · A 定时 · C ADC 取值 · F 寄存器监听过滤 · Q 符号值 · R 寄存器值 · D 回复数据 · K 结束。

架构决策
- 芯片行为全归 Renode 模型，所以 Arduino、HAL、FreeRTOS 写的固件都能跑，不需要 ESP 那样的 --wrap 替身。
- 时间只跟虚拟时钟：定时器由桥在虚拟时间上触发，同步消息期间虚拟时间停住，结果不依赖主机快慢。
- 时钟不靠板卡表：先跑一小段，从 SystemCoreClock 和 RCC 寄存器读出固件实际配置，再按它生成平台描述。
- Renode 模型和真实芯片不一致的地方在这层补，不改固件：DMA 重新启用时清偏移（ReceiveToIdle 依赖）、串口 DMA 发送置 DMAT 时补 TC（否则分段发送卡死）、F1 的 DMA 清半传输时保住完成标志、F4 ADC 按 CR1.RES 缩放、F1 的 RCC/ADC 由桥实现。
- F1 的上拉方向在 ODR，但 digitalWrite 也写 BSRR：监听按掩码过滤，只有带上下拉的输入脚才打断固件。
- 启动错误走 --console 输出，留在 SIM_BRIDGE_FAILED 的 details.log 里；--plain 会把它们丢到看不见的 telnet 监视器。
- 有设备或监视器的 I2C 控制器按总线索引连接主机，所有 7 位地址头都交给 `I2cBus`。设备模型按当时的地址和状态应答，空地址 NACK 也进 `i2c-monitor`。未接入电路的控制器沿用 Renode 外设查找。
- I2C ADDR 按 RM0008 的 SR1 后接 SR2 读取顺序清除；接收方从清除 ADDR 后开始接收，ACK/POS 决定首字节后能否再置 BTF。末字节收到即清除 CR1.STOP，数据保留到固件读 DR，下一次扫描必须真的把地址头送给主机。F1/F4 真实 Wire 固件覆盖读 1、2、3 字节后立刻探测。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
