# audio/

> L2 | 父级: ../AGENTS.md

成员清单
amp.mjs: audio-amp（A 层模拟输入功放的控制脚）：PAM8403/PAM8406 SHDN、MUTE 低有效带片内上拉，PAM8406 MODE 选 D/AB 类且不能悬空，TPA2005D1 SHUTDOWN 低有效、9 ms 启动，LM4871 SHUTDOWN 高有效；无上下拉的脚不接线须 tied，驱动过又悬空计 unmodeled；on 与 switch-actuator 同一套时长，amp 事件发布 on/shutdown/muted。
speaker.mjs: PcmSink（电平按时间积分成 PCM，隔直）与 speaker 设备；高频 PWM 和低频方波是同一公式，静音块只计数不发布。 state 另有 active（与 EdgeMeter.active 同一判据，按读取时刻求值，时间窗逐采样点可用）与 SoundSpans 的一段段声音时长（world/duration 的 DurationMeter，与 LED、switch-actuator 同一套名字：onCount、onMs、lastOnMs、longestOnMs、totalOnMs、lastOnAtMs、lastOffAtMs、timing；从第一个上升沿到最后一个边沿，精度一个周期）。
i2s.mjs: i2s-amp、i2s-mic；i2s-amp 的 chip max98357a（MAX98357A 19-6779 Rev 16）：SD_MODE 片内下拉关断、高选 channel（left/right/mix 是板上电阻选的档）、tON 7 ms、8–96 kHz 外计 unmodeled，played/playedPeak/enabled/receiving 与总线事实 samples/peak 分开；PIO/位翻转的时钟走引脚解码，固件替身送来的硬件 I2S 样本走枢纽，两路汇入同一份数据（接收方共用 listenI2s，wm8960 的 DACDAT 也走它）；麦克风队列用游标消费，耗尽释放、追加时按需压缩，避免逐样本 shift。
dfplayer.mjs: DFPlayer Mini 串口 MP3 模块（dfplayer-mini，YX5200/MH2024K）与 Catalex YX5300（yx5300：另收 8 字节无校验和帧、500 ms 内 0x3F、曲目号 0 回错误 8、0x22 带音量播放，手册矛盾的 0x17 计 unmodeled）；型号差异是 MODELS 数据；帧/校验和/ACK/错误码/播完上报按 DFRobotDFPlayerMini 1.0.6 与真机取舍，BUSY 播放时低，播放进度按 trackMs 推进，不输出 PCM。
wm8960.mjs: Wolfson/Cirrus WM8960 编解码器（Rev 4.2）：I2C 0x1A 只写（读头不应答、第三字节不应答、单字节不生效计 ignored），7 位地址 + 9 位数据，寄存器表复位值、R15 复位、音量更新位成对锁存；state 解码电源、通路、音量（dB，静音为 null）、接口格式、时钟树（MCLK 参数 mclkHz 手册无缺省，不给则频率为 null；PLL f2 = MCLK/预分频 × (N + K/2^24)，输出 f2/4）；保留寄存器/保留取值/PLLN 越界计 unmodeled；可选 bclk/ws/din 收 DACDAT，只建 I2S 从模式，可出声的 DAC 路才计入 left/right（peak 为数字样本电平）；ADC 录音、ALC/3D 等数字处理与模拟输出不建模。
playback.mjs: 播放器公共部件 trackClock（曲目进度、暂停冻结剩余时长、BUSY 电平）与 busyLevels。
aa-player.mjs: jq-dy-player（JQ8400/JQ8900、DY-SV5W/DY-HV20T 的 AA CMD LEN DATA SM 协议）：模块不主动发、只有查询应答，音量 20、单曲停止起步，模式 00/01/02/07，BUSY 极性参数（JQ 播放高，DY 手册矛盾）；随机/目录/插播/路径等命令计 unmodeled。
trigger-player.mjs: trigger-player（DY-SV5W 的 I/O 独立 / 组合模式 × 按键 / 电平触发）：IO 低有效、内部上拉，组合按取反二进制选曲，电平保持 debounceMs 才算数，按住循环；busyActive 必填（DY 手册矛盾）。
syn6288.mjs: syn6288（宇音天下 TTS）：FD 长度 命令 参数 文本 XOR 帧、0x4A/0x41/0x45/0x4E/0x4F 回传、GB2312/GBK/BIG5/UNICODE 解码、[v][m][t][d] 标记、BUSY 高 = 忙、帧内 8 ms 间隔；朗读时长 charMs 是模型取舍。

[PROTOCOL]: 变更时更新此头部，然后检查 AGENTS.md
