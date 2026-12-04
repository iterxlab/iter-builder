# display/

> L2 | 父级: ../AGENTS.md

成员清单
ssd1306.mjs: SSD1306、SSD1315、SSD1309、SH1106 单色 OLED（I2C 与 SPI 两种接线）；控制器差异是数据（命令表与参数个数、列地址位宽、显存宽、默认列偏移），SSD13xx 的表外操作码与不渲染的效果计 unmodeled，SSD1309 的 FDh 命令锁按手册；面板是显存（SSD13xx 128 列、SH1106 132 列）里 xOffset 起的窗口；帧为面板坐标的 1 位行扫描；按显存/映射变化缓存像素编码，返回帧对象隔离调用方修改；帧事件带面板开关 on / inverted / allOn。
dcs.mjs: ST7789（chips：ST7789V、ST7789V2、ST7789V3）、ILI9341（默认 mount=flip-x）、ST7735、ST7735S、GC9A01（默认 mount=flip-x，对齐 MADCTL=0x48 圆形屏正向）、ILI9488（保持 normal）、ST7796S（320x480，默认 mount=flip-x）彩屏；同一个 DCS 模型，控制器差异是 CHIPS 里的一行数据（GM 引脚可选的显存几何 ram、默认面板、默认安装方向、四线 SPI 手册列出的 COLMOD、软件复位保留的寄存器）。面板窗口必须落在显存内（checkParams）。显存按物理坐标存 RGB565 大端，12 位与 3 位输入按位复制展开、18 位取高位，四线 SPI 不列的 COLMOD 不写显存，越出显存的地址丢弃；MADCTL 先交换行列再镜像物理 X/Y；RESX/上电回上电默认值，SWRESET 按手册 S/W Reset 行保留 MADCTL/COLMOD（ILI9488 除外）；mount 描述显存原点相对面板的安装方向，反色、BGR、休眠作为状态报告；帧事件带 on（显示开且不在休眠）/ sleep / inverted。
ili9225.mjs: ILITEK ILI9225/ILI9225B/ILI9225G 176x220 四线 SPI 彩屏；RS/DC=0 写寄存器索引（兼容单字节与 0x00+reg 两字节）、RS/DC=1 写 16 位大端寄存器值或 0x22 GRAM，按 0x03 Entry Mode（I/D、AM、BGR）与 0x36..0x39 窗口推进并输出 rgb565be 帧事件。
oled-ext.mjs: 扩展 OLED 控制器族：ssd1327/ssd1327-spi（128x128 4-bit 16 级灰阶 I2C/SPI，0xA0 重映射、0xFD 命令锁，rgb565be 输出）、ssd1331（96x64 RGB565/RGB332 SPI，DC=0 命令与参数、DC=1 像素流，支持 0x21/0x22/0x23/0x25/0x26 硬件绘图指令，rgb565be 输出）、ssd1322（256x64 4-bit 宽屏 SPI，480x128 显存按每列 2 字节/4 像素组织，默认 colOffset=28，DC=1 传参及 0x5C 显存写，rgb565be 输出）、ch1115/ch1115-spi（128x64 单色页寻址 I2C/SPI，132 列显存兼容 SH1106 风格 xOffset，mono1-msb-rows 输出）；导出 OLED_EXT_DEVICES。
epaper-ext.mjs: 多色 SPI 电子纸：uc8151（UC8151/IL0373 黑白红三色，0x10 DTM1 + 0x13 DTM2 + 0x12 DRF，0x50 CDI 极性、0x00 PSR、0x90..0x92 局部窗、低有效 BUSY）与 jd79667（黑白黄红四色 2-bit/pixel，0x10 DTM + 0x12 DRF，低有效 BUSY）；刷新后落到面板并输出 rgb565be 标准 frame 与 refresh 事件，掉电保留面板墨水；导出 EPAPER_EXT_DEVICES。
mono-lcd.mjs: 单色点阵液晶：st7920（128x64 3 线串行同步协议 0xF8/0xFA，支持流式半字节对、DDRAM 文本、扩展 0x36 GDRAM 上下半屏映射与原生高有效 rs / 可选低有效 cs）与 uc1701（JLX12864G / UC1701 128x64 四线 SPI，132x8 页显存、0xA0+0xC8 正向、0xE2 软复位留 RAM）；均输出 mono1-msb-rows 标准 frame；导出 MONO_LCD_DEVICES。
phase2-displays.mjs: Phase 2C 新增 12 款显示器汇总出口（PHASE2_DISPLAYS：st7796s、ili9225、ssd1327、ssd1327Spi、ssd1331、ssd1322、ch1115、ch1115Spi、uc8151、jd79667、st7920、uc1701）。
ili9486.mjs: ILITEK ILI9486/ILI9486L 320x480 四线 SPI 彩屏（含可选 Waveshare 16 位移位桥 spi16），输出 rgb565be 帧事件。
ht1621b.mjs: Holtek HT1621/HT1621B 及天微兼容型 TM1621/TM1621B 三线段码液晶驱动（32x4 RAM、可选 RD 读回）。
ht16k33.mjs: Holtek HT16K33/HT16K33A/VK16K33 16×8 I2C LED 点阵/数码管驱动（0x70..0x77，Rev. 1.20）；系统振荡器 0x20/0x21、显示开关与闪烁 0x80..0x87（常亮/2/1/0.5 Hz）、亮度调光 0xE0..0xEF（0..15）、ROW/INT 0xA0..0xAF、键扫/INT 读指针与 16 字节显示 RAM 0x00..0x0F 自动递增读写，导出帧摘要 frameSha256、mono1-msb-rows 16×8 frame 观测与 display 发布状态。
max7219.mjs: LED 驱动；级联就是一条移位寄存器，LOAD 上升沿每片锁存自己位置的 16 位；segments 事件每片带 on（显示测试越过关断）。
tm1637.mjs: 四位（1..6 位）七段数码管驱动；两线 CLK/DIO 只看边沿次序（CLK 高时 DIO 下降开始、上升结束，上升沿采样低位先行，第 8 个下降沿拉低应答、第 9 个下降沿释放），AVR 与 ESP 替身同一套逻辑；命令（数据 / 地址 / 显示控制）按手册表，地址 C6H 起丢弃；模块接线是参数（digits 位数、points 冒号 / 小数点 / 不接、pullups 板载上拉随模块供电）；segments 事件带显存原值、开关、亮度与译出的 glyphs / text。
tm1650.mjs: Titan Micro TM1650 V2.1；命令字节即 I2C 地址字节：48H 系统参数（亮度 / 七段 / 待机 / 开关）、68H..6EH 四位显存、0100_1XX1 读键码（P6 按下、行列码、初值 2EH）；只在开显示且非待机时扫键，七段模式 DP/KP 作按键标志；48H 之外的写命令与多余数据字节计 unmodeled。
ssd1680.mjs: 电子纸；写 RAM 不改变画面，激活刷新并等 BUSY 结束才按 0x21 的 RAM 选项（原样 / 置 0 / 反相）落到面板，面板内容掉电保留；没有显示开关。
hd44780.mjs: 字符屏（四线并口、PCF8574 I2C 背板）；上电默认 8 位接口，功能设置切 4 位后成对收半字节；P3 采用 NPN 高电平背光，读取基极负载电平，输出仍由写入锁存决定。

DCS 像素编码按实际显存变化缓存；SSD1680 的两层面板编码在完成刷新后失效，写 RAM、复位与掉电不擦面板缓存。状态和事件均返回独立帧对象。

PCF8574 端口读取以 [NXP 数据手册第 8.1 节](https://www.nxp.com/docs/en/data-sheet/PCF8574_PCF8574A.pdf)为依据：读回针脚电平，不能用写入锁存替代。当前背板只描述既有 NPN 高电平背光，不代表全部 LCD 商品背板。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
